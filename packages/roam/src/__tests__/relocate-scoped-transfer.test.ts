import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { bindSession, migrate, openDb, type Db } from "@spider/db-core";
import { scratchDbPath } from "@spider/db-core/testutil";
import { applyBatch, fenceReplicaForMapping } from "@spider/db-core/roam/apply";
import { catalogReplica } from "@spider/db-core/roam/catalog";
import { validateBatch } from "@spider/db-core/roam/codec";
import { createReplicaEffects } from "@spider/db-core/roam/effects";
import { exportBatch } from "@spider/db-core/roam/export";
import { writeLocal } from "@spider/db-core/roam/local-state";
import { openRoamPathReadOnly, roamStorePath } from "@spider/db-core/roam/reads";
import { readScopedCursor, readScopedStoreIdentity, canonicalScopedJson } from "@spider/db-core/roam/scoped-prefix";
import { readScopedReceipt } from "@spider/db-core/roam/scoped-receipts";
import { enableMemoryCapture, seedSession } from "@spider/db-core/roam/seed";
import { readSessionState } from "@spider/db-core/roam/state";
import type { ScopedFrame, ScopedHome, ScopedIntent, ScopedPresentReceiver } from "@spider/db-core/roam/scoped-types";
import type { Scope, StoreKey } from "@spider/db-core/roam/types";
import type { ScopedRelocatePorts } from "../relocate/adapters";
import { assertScopedMemoryStores, prepareScopedTransfer, receiveScopedTransfer, type ScopedTransferRequest, type ScopedTransferResult } from "../relocate/scoped-transfer";
import type { RelocateId, LegacyRelocatePlan, SessionId, LegacySessionPlacement } from "../relocate/types";

const hub = "11111111-1111-4111-8111-111111111111";
const box = "22222222-2222-4222-8222-222222222222";
const id = "session-1" as SessionId;
const repoKey = "fixture-repo", workspaceId = "fixture-workspace";
const globalKey = "global", treeKey = `worktree:${repoKey}:${workspaceId}` as const, repoStoreKey = `repo:${repoKey}` as const;
const keys = [globalKey, treeKey, repoStoreKey] as const;
const policy = { encode: (_: string, body: import("@spider/db-core/roam/types").JsonObject) => body };
const digest = (value: unknown) => createHash("sha256").update(canonicalScopedJson(value)).digest("hex");
const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

function initialize(file: string, scope: Scope, machine: string, key: StoreKey, root: string): Db {
  const db = openDb(file);
  try {
    migrate(db, scope, { machineId: machine, globalRoot: root });
    db.prepare("UPDATE roam_meta SET store_key = ? WHERE id = 1").run(key);
    return db;
  } catch (error) { db.close(); throw error; }
}
function checkout(parent: string): string {
  mkdirSync(parent, { recursive: true });
  execFileSync("git", ["init", "-q", parent]);
  mkdirSync(join(parent, ".spider"), { recursive: true });
  return parent;
}
function verified<T>(result: ScopedTransferResult<T>): T {
  expect(result.kind).toBe("verified");
  if (result.kind !== "verified") throw new Error(JSON.stringify(result));
  return result.value;
}
function dbState(db: Db, table: string) {
  return [table, "roam_changes", "roam_versions", "roam_cursors", "roam_receipts"].map(name => db.prepare(`SELECT * FROM ${name} ORDER BY rowid`).all());
}
function withRead<T>(file: string, run: (db: Db) => T): T {
  const db = openRoamPathReadOnly(file);
  if (!db) throw new Error("fixture expected an existing store");
  try { return run(db); } finally { db.close(); }
}
function currentHome(db: Db): unknown {
  return db.prepare(`SELECT session_id AS sessionId, machine_id AS machineId, epoch, move_id AS moveId,
    updated_at AS updatedAt, state, destination FROM session_homes WHERE session_id = ?`).get(id);
}
function updateHome(db: Db, home: ScopedHome | LegacyRelocatePlan["source"]) {
  db.prepare(`INSERT INTO session_homes(session_id,machine_id,epoch,move_id,updated_at,state,destination) VALUES(?,?,?,?,?,?,?)
    ON CONFLICT(session_id) DO UPDATE SET machine_id=excluded.machine_id,epoch=excluded.epoch,move_id=excluded.move_id,
    updated_at=excluded.updated_at,state=excluded.state,destination=excluded.destination`)
    .run(home.sessionId, home.machineId, home.epoch, home.moveId, home.updatedAt, home.state, home.destination);
}

async function scenario(opts: { returning?: boolean; absent?: boolean } = {}) {
  const scratch = mkdtempSync(join(dirname(scratchDbPath("scoped-transfer")), "scoped-transfer-"));
  cleanups.push(() => rmSync(scratch, { recursive: true, force: true }));
  const returning = opts.returning ?? false;
  const makeSide = (label: string, machineId: string, absent = false) => {
    const root = join(scratch, label), work = checkout(join(root, "checkout"));
    const paths = { global: join(root, "spider.db"), repo: join(work, ".git", "spider", "repo.db"), tree: join(work, ".spider", "project.db") };
    const global = initialize(paths.global, "global", machineId, globalKey, root);
    cleanups.push(() => global.close());
    initialize(paths.repo, "repo", machineId, repoStoreKey, root).close();
    if (!absent) initialize(paths.tree, "worktree", machineId, treeKey, root).close();
    global.prepare("INSERT INTO roam_repo_maps(repo_key,path,origin_fingerprint,root_fingerprint) VALUES(?,?,?,?)").run(repoKey, work, "origin", "root");
    if (!absent) global.prepare("INSERT INTO roam_workspace_maps(repo_key,workspace_id,path) VALUES(?,?,?)").run(repoKey, workspaceId, work);
    const placement: LegacySessionPlacement = { sessionId: id, machineId, repoKey, workspaceId, repository: work, cwd: work,
      file: join(root, "session.jsonl"), stores: keys, historyMachine: returning ? box : hub };
    return { root, work, paths, global, placement };
  };
  const source = makeSide("from", returning ? box : hub);
  const receiver = makeSide("to", returning ? hub : box, opts.absent);
  const hubSide = returning ? receiver : source;
  const moveId = `v0-${randomUUID()}` as RelocateId;
  const plan: LegacyRelocatePlan = { moveId, sourcePlacement: source.placement, destinationPlacement: receiver.placement,
    source: { sessionId: id, epoch: 1, machineId: source.placement.machineId, moveId: null, updatedAt: 10, state: "running", destination: null },
    destinationPrerequisites: [], startedAt: 20 };
  let incoming = opts.absent ? digest(plan) : undefined;
  const moving: ScopedHome = { ...plan.source, moveId, epoch: 2, state: "moving", destination: receiver.placement.machineId, updatedAt: 20 };
  const syncFromHub = async () => {
    const dest = returning ? source : receiver;
    const sender = readScopedStoreIdentity(hubSide.global).store;
    const cursor = readScopedCursor(dest.global, sender, readScopedStoreIdentity(dest.global));
    const ordinary = await exportBatch(hubSide.global, { after: cursor.after, targetBytes: 262144, batchId: `normal-${cursor.after}` }, policy);
    applyBatch(dest.global, await validateBatch(ordinary, { storeKey: globalKey, senderMachine: hub, senderStream: sender.stream, now: Date.now() }), {
      hubMachine: hub, now: Date.now(), effects: createReplicaEffects(() => {}), sessionHome: () => moving,
    });
  };
  enableMemoryCapture(hubSide.global, globalKey);
  updateHome(hubSide.global, plan.source);
  await syncFromHub();
  updateHome(hubSide.global, moving);
  if (returning) await syncFromHub();
  else addGlobalFact("global fact");
  function addGlobalFact(text: string) {
    hubSide.global.prepare(`INSERT INTO global_memory(uuid,category,content,scope,status,source,created_at)
      VALUES(?, 'insight', ?, 'global', 'active', 'user', 1)`).run(text, text);
  }
  const tree = openDb(source.paths.tree, { fileMustExist: true });
  try {
    tree.prepare("INSERT INTO sessions(id,name,started_at,origin_machine) VALUES(?,?,1,?)").run(id, "moved", source.placement.machineId);
    seedSession(tree, id, plan.source.epoch, treeKey, 4096);
    tree.prepare("INSERT INTO runs(id,session_id,started_at,task,agent,status) VALUES('moved-task', ?, 1, 'moved row','fixture','done')").run(id);
    tree.prepare("UPDATE roam_sessions SET state='frozen', move_id=?, freeze_seq=(SELECT max(seq) FROM roam_changes) WHERE session_id=?").run(moveId, id);
  } finally { tree.close(); }
  if (!returning) {
    const repo = openDb(source.paths.repo, { fileMustExist: true });
    try {
      enableMemoryCapture(repo, repoStoreKey);
      repo.exec("INSERT INTO memory(uuid,category,content,status,source,created_at) VALUES ('repo-fact','insight','repo fact','active','user',1)");
    } finally { repo.close(); }
  }
  const memoryPins = (side: typeof source) => ({ global: readScopedStoreIdentity(side.global), repo: withRead(side.paths.repo, readScopedStoreIdentity) });
  const sourceMemory = memoryPins(source), receiverMemory = memoryPins(receiver);
  const targetFile = (key: StoreKey, expected: LegacyRelocatePlan) => {
    if (key !== treeKey) return roamStorePath(receiver.global, key);
    if (receiver.global.prepare("SELECT 1 FROM roam_workspace_maps WHERE repo_key=? AND workspace_id=?").get(repoKey, workspaceId)) {
      return roamStorePath(receiver.global, key);
    }
    if (incoming !== digest(expected)) throw new Error("fixture incoming plan changed");
    return receiver.paths.tree;
  };
  const operationFile = (op: string) => join(receiver.root, `receiver-${op}.json`);
  const readPin = (op: string) => existsSync(operationFile(op)) ? JSON.parse(readFileSync(operationFile(op), "utf8")) as ScopedPresentReceiver : null;
  const operation = (k: StoreKey, p = plan) => digest([p.moveId, returning ? "pull-source" : "push-destination", k]);
  function request(p = plan): ScopedTransferRequest {
    const wanted = returning ? [treeKey] : keys;
    const cursors = wanted.map(storeKey => {
      const sender = withRead(roamStorePath(source.global, storeKey), readScopedStoreIdentity).store;
      const file = targetFile(storeKey, p);
      const present = openRoamPathReadOnly(file);
      if (!present) {
        expect(incoming).toBe(digest(p));
        return { sender, receiver: { kind: "absent" as const, machineId: p.destinationPlacement.machineId, storeKey,
          placement: digest(p.destinationPlacement) }, after: 0 };
      }
      try { return readScopedCursor(present, sender, readScopedStoreIdentity(present)); }
      finally { present.close(); }
    });
    return { plan: p, phase: returning ? "pull-source" : "push-destination", expectedHome: {
      ...p.source, moveId: p.moveId, epoch: p.source.epoch + 1, updatedAt: p.startedAt, state: "moving", destination: p.destinationPlacement.machineId,
    }, cursors, maxBytes: 262144 };
  }
  let writableOpens = 0;
  type Fault = { opening?(intent: ScopedIntent, db: Db, index: number): void; closed?(intent: ScopedIntent, index: number): void;
    committed?(intent: ScopedIntent): void };
  function ports(side: "prepare" | "receive", fault: Fault = {}): ScopedRelocatePorts {
    const framePath = (op: string) => join(scratch, `${side}-${op}.frame`);
    return {
      hubMachine: hub, now: Date.now,
      assertMemoryStores() {
        if (side === "prepare") assertScopedMemoryStores(source.global, source.placement, sourceMemory);
        assertScopedMemoryStores(receiver.global, receiver.placement, receiverMemory);
      },
      async saved(op) {
        const path = framePath(op);
        if (!existsSync(path)) return null;
        const bytes = readFileSync(path);
        return { bytes, byteLength: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
      },
      async save(op, frame) { writeFileSync(framePath(op), frame.bytes, { flag: "wx", mode: 0o600 }); },
      async inspect(r, intent) {
        const key = intent.cursor.sender.storeKey;
        const sourceFile = roamStorePath(source.global, key), file = targetFile(key, r.plan);
        const sender = withRead(sourceFile, readScopedStoreIdentity).store;
        const pin = intent.cursor.receiver.kind === "present" ? intent.cursor.receiver : readPin(intent.operationId);
        const assertMapped = (admitted = pin) => {
          if (file !== targetFile(key, r.plan)) throw new Error("fixture mapping changed");
          const db = openRoamPathReadOnly(file);
          if (!db && !admitted && intent.cursor.receiver.kind === "absent") return;
          if (!db) throw new Error("fixture store unavailable");
          try {
            if (!admitted) throw new Error("fixture absent store was replaced");
            if (readScopedCursor(db, sender, admitted).after < intent.cursor.after) throw new Error("fixture cursor regressed");
          } finally { db.close(); }
        };
        const assertHome = (exact: boolean) => {
          const actual = currentHome(receiver.global);
          if (canonicalScopedJson(actual) === canonicalScopedJson(r.expectedHome)) return;
          if (!exact && canonicalScopedJson(actual) === canonicalScopedJson(r.plan.source)) return;
          throw new Error("fixture home changed");
        };
        return {
          sender,
          assertReady(stage) {
            assertMapped(pin ?? readPin(intent.operationId));
            assertHome(stage === "read-back" || stage === "write" && key !== globalKey);
            if (side === "prepare") withRead(source.paths.tree, db => {
              const state = readSessionState(db, id);
              if (state?.state !== "frozen" || state.epoch !== r.plan.source.epoch || state.moveId !== r.plan.moveId || state.freezeSeq === null)
                throw new Error("fixture stop or membership proof missing");
            });
          },
          openSender() {
            const db = openDb(sourceFile, { fileMustExist: true });
            return { db, policy, close: () => db.close() };
          },
          openReceiver() {
            let admitted = pin ?? readPin(intent.operationId);
            assertMapped(admitted);
            if (!admitted) writeFileSync(file, "", { flag: "wx", mode: 0o600 });
            const db = admitted ? openDb(file, { fileMustExist: true }) : initialize(file, "worktree", receiver.placement.machineId, treeKey, receiver.root);
            const index = ++writableOpens;
            try {
              if (!admitted) {
                expect(db.prepare("SELECT count(*) FROM sessions").pluck().get()).toBe(0);
                expect(db.prepare("SELECT count(*) FROM roam_changes").pluck().get()).toBe(0);
                admitted = readScopedStoreIdentity(db);
                writeFileSync(operationFile(intent.operationId), JSON.stringify(admitted), { flag: "wx", mode: 0o600 });
              }
              const receiverPin = admitted;
              fault.opening?.(intent, db, index);
              return {
                db, receiver: receiverPin,
                effects: createReplicaEffects(() => { fault.committed?.(intent); if (returning) catalogReplica(receiver.global, key, db); }),
                sessionHome: () => r.expectedHome,
                assertCurrent() { assertMapped(receiverPin); assertHome(key !== globalKey); },
                close() { db.close(); fault.closed?.(intent, index); },
              };
            } catch (error) { db.close(); throw error; }
          },
        };
      },
    };
  }
  const rowViews = () => [dbState(receiver.global, "session_homes"), withRead(receiver.paths.repo, db => dbState(db, "memory")),
    existsSync(receiver.paths.tree) ? withRead(receiver.paths.tree, db => dbState(db, "sessions")) : null];
  return { source, receiver, plan, moving, scratch, ports, request, rowViews, syncFromHub, addGlobalFact, operation,
    opens: () => writableOpens, replaceIncoming: () => { incoming = "changed"; } };
}

it("keeps frozen frame bytes across repeated preparation", async () => {
  const s = await scenario();
  const request = s.request();
  const first = verified(await prepareScopedTransfer(request, s.ports("prepare")));
  s.addGlobalFact("written after the cut");
  await s.syncFromHub();
  const replay = verified(await prepareScopedTransfer(request, s.ports("prepare")));
  expect(replay.frames.map(f => f.sha256)).toEqual(first.frames.map(f => f.sha256));
  expect(replay.frames.map(f => f.bytes)).toEqual(first.frames.map(f => f.bytes));
  expect(s.request().cursors[0].after).toBeGreaterThan(request.cursors[0].after);
  expect(await prepareScopedTransfer(s.request(), s.ports("prepare"))).toMatchObject({ kind: "full-sync-required", reason: "proof" });
  const boxPorts = s.ports("receive");
  const receipts = verified(await receiveScopedTransfer(request, first.frames, boxPorts));
  const frame = first.frames[0];
  const [line, ...suffix] = frame.bytes.toString().split("\n");
  for (const mutate of [(h: { cut: number }) => { h.cut++; }, (h: { prefix: { home: { sha256: string } } }) => { h.prefix.home.sha256 = "f".repeat(64); }]) {
    const draft = JSON.parse(line);
    mutate(draft);
    const bytes = Buffer.from([JSON.stringify(draft), ...suffix].join("\n"));
    const changed: ScopedFrame = { bytes, byteLength: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
    expect(await receiveScopedTransfer(request, [changed, ...first.frames.slice(1)], boxPorts)).toMatchObject({ kind: "full-sync-required" });
    expect(readScopedReceipt(s.receiver.global, s.operation(globalKey))).toEqual(receipts[0]);
  }
  const next = { ...s.plan, moveId: `v0-${randomUUID()}` as RelocateId, source: { ...s.plan.source, epoch: 3, moveId: s.plan.moveId, updatedAt: 30 }, startedAt: 40 };
  updateHome(s.source.global, next.source);
  await s.syncFromHub();
  const fresh = s.request(next);
  updateHome(s.source.global, fresh.expectedHome);
  const tree = openDb(s.source.paths.tree, { fileMustExist: true });
  try { tree.prepare("UPDATE roam_sessions SET epoch=3, move_id=? WHERE session_id=?").run(next.moveId, id); }
  finally { tree.close(); }
  expect(fresh.cursors[0].after).toBeGreaterThan(request.cursors[0].after);
  expect(verified(await prepareScopedTransfer(fresh, s.ports("prepare"))).frames[0].sha256).not.toBe(first.frames[0].sha256);
});

it("rejects a bad final frame before any store is written", async () => {
  const s = await scenario();
  const request = s.request();
  const { frames } = verified(await prepareScopedTransfer(request, s.ports("prepare")));
  const before = s.rowViews();
  const corrupt = { ...frames[2], sha256: "f".repeat(64) };
  expect(await receiveScopedTransfer(request, [frames[0], frames[1], corrupt], s.ports("receive"))).toMatchObject({ kind: "full-sync-required" });
  expect(s.opens()).toBe(0);
  expect(s.rowViews()).toEqual(before);
  expect(await receiveScopedTransfer({ ...request, maxBytes: frames.reduce((n, frame) => n + frame.byteLength, 0) - 1 }, frames, s.ports("receive")))
    .toEqual({ kind: "full-sync-required", reason: "bounds" });
  const repo = openDb(s.receiver.paths.repo, { fileMustExist: true });
  try {
    repo.exec("UPDATE roam_meta SET roamable=0, problem='required quarantine'");
    expect(await receiveScopedTransfer(request, frames, s.ports("receive"))).toMatchObject({ kind: "full-sync-required" });
    expect(s.opens()).toBe(0);
    expect(s.rowViews()).toEqual(before);
    for (const [file, key] of [[s.receiver.paths.global, globalKey], [s.receiver.paths.tree, treeKey], [s.receiver.paths.repo, repoStoreKey]] as const) {
      expect(withRead(file, db => readScopedReceipt(db, s.operation(key)))).toBeNull();
    }
    repo.exec("UPDATE roam_meta SET roamable=1, problem=NULL");
  } finally { repo.close(); }
  const unrelated = initialize(join(s.receiver.root, "other.db"), "repo", box, "repo:unrelated", s.receiver.root);
  try { unrelated.exec("UPDATE roam_meta SET roamable=0, problem='unrelated quarantine'"); }
  finally { unrelated.close(); }
  expect(verified(await receiveScopedTransfer(request, frames, s.ports("receive")))).toHaveLength(3);
  expect(s.rowViews()).not.toEqual(before);
});

it("reopens once on a mapping fence and refuses a different target", async () => {
  for (const change of ["same", "new file", "different incoming plan", "second fence"]) {
    const s = await scenario({ absent: change === "different incoming plan" });
    const request = s.request();
    const { frames } = verified(await prepareScopedTransfer(request, s.ports("prepare")));
    const replacement = join(s.receiver.root, "replacement.db");
    initialize(replacement, "worktree", box, treeKey, s.receiver.root).close();
    let attempts = 0;
    const result = await receiveScopedTransfer(request, frames, s.ports("receive", {
      opening(intent, db) {
        if (intent.role === "worktree" && (++attempts === 1 || change === "second fence")) fenceReplicaForMapping(db, treeKey);
      },
      closed(intent) {
        if (intent.role !== "worktree" || attempts !== 1) return;
        const db = openDb(s.receiver.paths.tree, { fileMustExist: true });
        try { db.exec("DELETE FROM roam_cursors WHERE peer_machine='' AND peer_stream='mapping-fence'"); } finally { db.close(); }
        if (change === "new file") writeLocal(s.receiver.global, "mapping-redirect", treeKey, replacement);
        if (change === "different incoming plan") s.replaceIncoming();
      },
    }));
    const tree = withRead(s.receiver.paths.tree, db => ({ receipt: readScopedReceipt(db, s.operation(treeKey)),
      task: db.prepare("SELECT task FROM runs WHERE id='moved-task'").pluck().get() }));
    if (change === "same") {
      expect(verified(result)).toHaveLength(3);
      expect(attempts).toBe(2);
      expect(tree.receipt).not.toBeNull();
      expect(tree.task).toBe("moved row");
    } else {
      expect(result.kind).toBe("uncertain");
      expect(tree).toEqual({ receipt: null, task: undefined });
    }
    expect(withRead(replacement, db => db.prepare("SELECT id FROM sessions").all())).toEqual([]);
    expect(withRead(replacement, db => readScopedReceipt(db, s.operation(treeKey)))).toBeNull();
  }
});

it("requires full sync when the effective repo binding changes", async () => {
  const s = await scenario();
  const request = s.request();
  const { frames } = verified(await prepareScopedTransfer(request, s.ports("prepare")));
  const different = checkout(join(s.receiver.root, "different"));
  const file = join(different, ".git", "spider", "repo.db");
  initialize(file, "repo", box, "repo:other", s.receiver.root).close();
  s.receiver.global.prepare("INSERT INTO roam_repo_maps(repo_key,path,origin_fingerprint,root_fingerprint) VALUES('other',?,'origin','root')").run(different);
  const before = s.rowViews();
  for (const binding of [different, join(different, "unavailable")]) {
    bindSession(s.receiver.global, id, binding);
    expect(await receiveScopedTransfer(request, frames, s.ports("receive")))
      .toEqual({ kind: "full-sync-required", reason: "memory-binding" });
    expect(s.opens()).toBe(0);
    expect(s.rowViews()).toEqual(before);
  }
});

it("does not create a store during absent cursor observation", async () => {
  const s = await scenario({ absent: true });
  const request = s.request();
  expect(request.cursors[1]).toMatchObject({ after: 0, receiver: { kind: "absent" } });
  const { frames } = verified(await prepareScopedTransfer(request, s.ports("prepare")));
  expect(existsSync(s.receiver.paths.tree)).toBe(false);
  mkdirSync(s.receiver.paths.tree);
  try {
    expect(lstatSync(s.receiver.paths.tree).isDirectory()).toBe(true);
    expect(() => s.request()).toThrow();
  } finally { rmSync(s.receiver.paths.tree, { recursive: true }); }
  const db = initialize(s.receiver.paths.tree, "worktree", box, treeKey, s.receiver.root);
  try {
    const before = dbState(db, "sessions");
    expect(await receiveScopedTransfer(request, frames, s.ports("receive"))).toMatchObject({ kind: "full-sync-required" });
    expect(s.opens()).toBe(0);
    expect(readScopedReceipt(db, s.operation(treeKey))).toBeNull();
    expect(dbState(db, "sessions")).toEqual(before);
  } finally { db.close(); }
  const valid = await scenario({ absent: true });
  const clean = valid.request();
  const prepared = verified(await prepareScopedTransfer(clean, valid.ports("prepare")));
  const receipts = verified(await receiveScopedTransfer(clean, prepared.frames, valid.ports("receive")));
  expect(existsSync(valid.receiver.paths.tree)).toBe(true);
  expect(verified(await receiveScopedTransfer(clean, prepared.frames, valid.ports("receive")))).toEqual(receipts);
});

it("refreshes the hub catalog after a durable worktree receipt", async () => {
  const s = await scenario({ returning: true });
  const request = s.request();
  const { frames } = verified(await prepareScopedTransfer(request, s.ports("prepare")));
  const before = s.receiver.global.prepare("SELECT * FROM roam_cursors ORDER BY peer_machine,peer_stream").all();
  const failed = await receiveScopedTransfer(request, frames, s.ports("receive", { committed() { throw new Error("fixture lost committed effect"); } }));
  expect(failed).toEqual({ kind: "uncertain", reason: "apply" });
  expect(withRead(s.receiver.paths.tree, db => readScopedReceipt(db, s.operation(treeKey)))).not.toBeNull();
  expect(withRead(s.receiver.paths.tree, db => db.prepare("SELECT task FROM runs WHERE id='moved-task'").pluck().get())).toBe("moved row");
  expect(s.receiver.global.prepare("SELECT stores_json FROM roam_locations WHERE session_id = ?").get(id)).toBeUndefined();
  expect(verified(await receiveScopedTransfer(request, frames, s.ports("receive")))).toHaveLength(1);
  expect(s.receiver.global.prepare("SELECT stores_json FROM roam_locations WHERE session_id = ?").pluck().get(id)).toBe(JSON.stringify([treeKey]));
  expect(s.receiver.global.prepare("SELECT * FROM roam_cursors ORDER BY peer_machine,peer_stream").all()).toEqual(before);
  expect(withRead(s.receiver.paths.tree, db => db.prepare("SELECT * FROM roam_cursors").all())).toEqual([]);
});
