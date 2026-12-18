import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { expect } from "vitest";
import { bindSession, migrate, openDb, paths, repoRoot, type Db } from "@spider/db-core";
import { scratchDbPath } from "@spider/db-core/testutil";
import { applyBatch, assertScopedReadBack } from "@spider/db-core/roam/apply";
import { catalogReplica } from "@spider/db-core/roam/catalog";
import { validateBatch } from "@spider/db-core/roam/codec";
import { DESCRIPTORS } from "@spider/db-core/roam/descriptors";
import { createReplicaEffects } from "@spider/db-core/roam/effects";
import { exportBatch } from "@spider/db-core/roam/export";
import { openRoamPathReadOnly, roamStorePath } from "@spider/db-core/roam/reads";
import { validateScopedFrame } from "@spider/db-core/roam/scoped-codec";
import { canonicalScopedJson, portableEnvelope, readScopedCursor, readScopedStoreIdentity, type ScopedLedgerRow } from "@spider/db-core/roam/scoped-prefix";
import { readScopedReceipt, type ScopedReceipt } from "@spider/db-core/roam/scoped-receipts";
import type { ScopedIntent, ScopedRole } from "@spider/db-core/roam/scoped-types";
import { enableMemoryCapture, seedSession } from "@spider/db-core/roam/seed";
import { readSessionState } from "@spider/db-core/roam/state";
import type { Change, Entity, ExportPolicy, Scope, StoreKey } from "@spider/db-core/roam/types";
import { openJournal } from "../../journal";
import type { ScopedRelocatePorts } from "../../relocate/adapters";
import { sameManagedHome } from "../../relocate/home";
import { assertScopedMemoryStores, prepareScopedTransfer, receiveScopedTransfer, type PreparedScopedTransfer,
  type ScopedTransferRequest, type ScopedTransferResult } from "../../relocate/scoped-transfer";
import type { MovingHome, RelocateHome, RelocateId, LegacyRelocatePlan as RelocatePlan, RunningHome, SessionId, LegacySessionPlacement as SessionPlacement } from "../../relocate/types";
import { inspectSession, installSession, stageSession } from "../../session-file";

const hub = "11111111-1111-4111-8111-111111111111";
const box = "22222222-2222-4222-8222-222222222222";
const defaultId = "33333333-3333-4333-8333-333333333333" as SessionId;
const moveId = "v0-cccccccc-cccc-4ccc-8ccc-cccccccccccc" as RelocateId;
const other = "unrelated-session";
const now = 1_800_000_000_000;
const ordinaryPolicy: ExportPolicy = { encode: (_entity, body) => body };
const hash = (value: unknown) => createHash("sha256").update(canonicalScopedJson(value)).digest("hex");
const gitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "Fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid", GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  GIT_AUTHOR_DATE: "2020-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2020-01-01T00:00:00Z" };
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, env: gitEnv, stdio: "pipe" });

export const transferTiers = ["global", "worktree", "repo"] as const;
export type ComparisonTier = (typeof transferTiers)[number];
export interface ComparisonSide {
  root: string;
  placement: SessionPlacement;
  global: Db;
  worktree: Db;
  repo: Db;
  reopen(): void;
  close(): void;
}
type ComparisonPhase = "push-destination" | "pull-source" | "mark-moving";
type Fault = { tier: ComparisonTier; boundary: "before" | "reply" | "missing-receipt" };
interface Layout { plan: RelocatePlan; full: SessionPlacement }
interface ComparisonOptions { oldEvents?: number; phase?: ComparisonPhase; placements?: Layout }
export interface ScopedComparison {
  source: ComparisonSide;
  scoped: ComparisonSide;
  full: ComparisonSide;
  plan: RelocatePlan;
  moving: MovingHome;
  prepared: PreparedScopedTransfer | null;
  baseline(): Promise<void>;
  publish(options?: { oversize?: boolean }): void;
  prepare(maxBytes?: number): Promise<ScopedTransferResult<PreparedScopedTransfer>>;
  deliver(fault?: Fault): Promise<ScopedTransferResult<readonly ScopedReceipt[]>>;
  sync(side: ComparisonSide, tier?: ComparisonTier, one?: boolean): Promise<void>;
  proveReadBack(): void;
  reconcile(): Promise<void>;
  receipt(side: ComparisonSide, tier: ComparisonTier): ScopedReceipt | null;
  undoAtHub(): RunningHome;
  hubAcknowledges(receipt: ScopedReceipt): boolean;
  bindLinkedCheckouts(): void;
  bindDifferentRepos(): void;
  installPromptTranscript(side: ComparisonSide): Promise<SessionPlacement>;
  close(): void;
}

function initialize(file: string, scope: Scope, key: StoreKey, machineId: string, globalRoot: string): Db {
  const db = openDb(file);
  try {
    migrate(db, scope, { machineId, globalRoot });
    db.prepare("UPDATE roam_meta SET store_key = ? WHERE id = 1").run(key);
    // Capture triggers use SQLite's clock, not the replica apply clock.
    db.raw.function("unixepoch", (_mode: string) => now / 1000);
    return db;
  } catch (error) { db.close(); throw error; }
}
function writeHome(db: Db, home: RelocateHome): void {
  db.prepare(`INSERT INTO session_homes (session_id,machine_id,epoch,move_id,updated_at,state,destination) VALUES(?,?,?,?,?,?,?)
    ON CONFLICT(session_id) DO UPDATE SET machine_id=excluded.machine_id,epoch=excluded.epoch,move_id=excluded.move_id,
    updated_at=excluded.updated_at,state=excluded.state,destination=excluded.destination`)
    .run(home.sessionId, home.machineId, home.epoch, home.moveId, home.updatedAt, home.state, home.destination);
}
export function homeOf(db: Db, id: string): RelocateHome | null {
  return db.prepare(`SELECT session_id AS sessionId, machine_id AS machineId, epoch, move_id AS moveId,
    updated_at AS updatedAt, state, destination FROM session_homes WHERE session_id=?`).get(id) as RelocateHome | undefined ?? null;
}
function putMemory(db: Db, tier: "global" | "repo", uuid: string, content: string, status = "active"): void {
  if (tier === "global") {
    db.prepare(`INSERT INTO global_memory(uuid,category,content,scope,status,source,created_at)
      VALUES(?, 'preference', ?, 'global', ?, 'user', 10)`).run(uuid, content, status);
  } else {
    db.prepare(`INSERT INTO memory(uuid,category,content,status,source,created_at)
      VALUES(?, 'preference', ?, ?, 'user', 10)`).run(uuid, content, status);
  }
}
function ledger(db: Db, condition = "1", ...args: string[]): Change[] {
  const rows = db.prepare(`SELECT *, coalesce(wire_json, body_json) AS portable_json FROM roam_changes WHERE ${condition} ORDER BY seq`)
    .all(...args) as ScopedLedgerRow[];
  const key = readScopedStoreIdentity(db).store.storeKey;
  return rows.map(row => {
    const record = portableEnvelope(row, key);
    if (record.schema !== 15) throw new Error("Unexpected historical row in current fixture");
    const { seq: _local, ...change } = record;
    return change;
  });
}
export function homeHistory(side: ComparisonSide, id: string): Change[] {
  return ledger(side.global, "entity = 'session_homes' AND row_key = ?", id);
}
export function ordinaryCursor(source: ComparisonSide, side: ComparisonSide, tier: ComparisonTier): number {
  return readScopedCursor(side[tier], readScopedStoreIdentity(source[tier]).store, readScopedStoreIdentity(side[tier])).after;
}
function stableRows(db: Db, entity: Entity, id: string): unknown[] {
  const d = DESCRIPTORS[entity];
  const column = d.sessionColumn ?? (entity === "session_homes" ? "session_id" : null);
  const args = column ? [id] : [];
  return db.prepare(`SELECT ${d.columns.join(", ")} FROM ${d.table} ${column ? `WHERE ${column} = ?` : ""} ORDER BY ${d.key}`).all(...args);
}
export function compareMovedState(scoped: ScopedComparison["scoped"], full: ScopedComparison["full"], sessionId: string): void {
  const snapshot = (side: ComparisonSide) => ({
    rows: (Object.keys(DESCRIPTORS) as Entity[]).filter(entity => entity !== "todos").map(entity => stableRows(side[DESCRIPTORS[entity].scope], entity, sessionId)),
    history: homeHistory(side, sessionId),
    stores: transferTiers.map(tier => ({
      tombstones: side[tier].prepare("SELECT * FROM roam_versions WHERE deleted=1 ORDER BY entity,row_key").all(),
      envelopes: ledger(side[tier]).sort((a, b) => a.changeId.localeCompare(b.changeId)),
    })),
  });
  expect(snapshot(scoped)).toEqual(snapshot(full));
}

export function makeScopedComparison(options: ComparisonOptions = {}): ScopedComparison {
  const root = mkdtempSync(join(dirname(scratchDbPath("scoped-compare")), "scoped-compare-"));
  const phase = options.phase ?? "push-destination";
  const returning = phase === "pull-source", mark = phase === "mark-moving";
  const id = options.placements?.plan.source.sessionId ?? defaultId;
  const localRepo = options.placements?.plan.sourcePlacement.repoKey ?? "fixture-repo";
  const workspaceId = options.placements?.plan.sourcePlacement.workspaceId ?? "fixture-workspace";
  const keys: Record<ComparisonTier, StoreKey> = { global: "global", worktree: `worktree:${localRepo}:${workspaceId}`, repo: `repo:${localRepo}` };
  const author = returning || mark ? box : hub;
  const physicalSource = returning ? box : hub;
  const physicalReceiver = returning ? hub : box;
  const fallbackRepos = new Map<ComparisonSide, Db>();
  const opened: ComparisonSide[] = [];

  function side(label: string, machineId: string, placement?: SessionPlacement, cloneFrom?: string): ComparisonSide {
    const member = join(root, label);
    mkdirSync(member, { mode: 0o700 });
    if (!placement) {
      const cwd = join(member, "checkout");
      if (cloneFrom) git(member, "clone", "-q", "--", cloneFrom, cwd);
      else {
        mkdirSync(cwd);
        git(cwd, "init", "-q", "-b", "main");
        writeFileSync(join(cwd, "fixture.txt"), "same Git input\n");
        git(cwd, "add", "fixture.txt"); git(cwd, "commit", "-qm", "fixture");
      }
      placement = { sessionId: id, machineId, cwd, repository: cwd, file: join(member, "session.jsonl"), repoKey: localRepo,
        workspaceId, historyMachine: author, stores: transferTiers.map(k => keys[k]) };
    }
    const project = paths.projectRoot(placement.cwd);
    const checkout = dirname(project);
    const files = { global: join(member, "spider.db"), repo: join(repoRoot(placement.cwd)!, "repo.db"), worktree: join(project, "project.db") };
    const store: ComparisonSide = {
      root: member, placement,
      global: initialize(files.global, "global", keys.global, machineId, member),
      worktree: initialize(files.worktree, "worktree", keys.worktree, machineId, member),
      repo: initialize(files.repo, "repo", keys.repo, machineId, member),
      close() { for (const tier of transferTiers) store[tier].close(); },
      reopen() {
        store.close();
        for (const tier of transferTiers) store[tier] = openDb(files[tier], { fileMustExist: true });
      },
    };
    opened.push(store);
    store.global.prepare("INSERT INTO roam_repo_maps(repo_key,path) VALUES (?,?)").run(localRepo, placement.repository);
    store.global.prepare("INSERT INTO roam_workspace_maps(repo_key,workspace_id,path) VALUES (?,?,?)").run(localRepo, workspaceId, checkout);
    return store;
  }

  function close() {
    for (const db of fallbackRepos.values()) db.close();
    for (const store of opened) store.close();
    rmSync(root, { recursive: true, force: true });
  }
  let source: ComparisonSide, scoped: ComparisonSide, full: ComparisonSide;
  try {
    source = side("sender", physicalSource, options.placements?.plan.sourcePlacement);
    scoped = side("scoped", physicalReceiver, options.placements?.plan.destinationPlacement, source.placement.repository);
    full = side("ordinary", physicalReceiver, options.placements?.full, source.placement.repository);
  } catch (error) { close(); throw error; }
  const plan: RelocatePlan = options.placements?.plan ?? {
    moveId, source: { sessionId: id, machineId: author, epoch: 1, moveId: null, updatedAt: 10, state: "running", destination: null },
    sourcePlacement: mark ? scoped.placement : source.placement, destinationPlacement: mark ? source.placement : scoped.placement,
    destinationPrerequisites: [], startedAt: 20,
  };
  const moving: MovingHome = { ...plan.source, state: "moving", moveId: plan.moveId, epoch: plan.source.epoch + 1,
    updatedAt: plan.startedAt, destination: plan.destinationPlacement.machineId };
  const activeRepo = (member: ComparisonSide) => fallbackRepos.get(member) ?? member.repo;
  const roster = returning ? ["worktree"] as const : mark ? ["global"] as const : transferTiers;
  const operation = (tier: ComparisonTier) => hash([plan.moveId, phase, keys[tier]]);
  const roles: Record<ComparisonTier, ScopedRole> = { global: mark ? "home" : "outward-global", worktree: "worktree", repo: "outward-repo" };
  const memoryPins = (store: ComparisonSide) => ({ global: readScopedStoreIdentity(store.global), repo: readScopedStoreIdentity(store.repo) });
  const sendingMemory = memoryPins(source), receivingMemory = memoryPins(scoped);
  let prepared: PreparedScopedTransfer | null = null, frozenRequest: ScopedTransferRequest | null = null;

  function effectFor(target: ComparisonSide, db: Db) {
    return createReplicaEffects(key => { if (key.startsWith("worktree:")) catalogReplica(target.global, key, db); });
  }
  async function sync(tgt: ComparisonSide, only?: ComparisonTier, one = false) {
    for (const tier of only ? [only] : transferTiers) {
      const from = tier === "repo" ? activeRepo(source) : source[tier];
      const to = tier === "repo" ? activeRepo(tgt) : tgt[tier];
      const sender = readScopedStoreIdentity(from).store;
      const receiver = readScopedStoreIdentity(to);
      let after = readScopedCursor(to, sender, receiver).after;
      for (;;) {
        const artifact = await exportBatch(from, { after, targetBytes: one ? 1 : 4 * 1024 * 1024, batchId: `normal-${sender.stream}-${after}` }, ordinaryPolicy);
        if (!artifact.header.count) break;
        try {
          const inbound = sender.machineId !== hub && tgt.placement.machineId === hub;
          const valid = await validateBatch(artifact, { storeKey: sender.storeKey, senderMachine: sender.machineId, senderStream: sender.stream, now, peerToHub: inbound });
          try { applyBatch(to, valid, { hubMachine: hub, effects: effectFor(tgt, to), now, sessionHome: id => homeOf(tgt.global, id) }); }
          finally { rmSync(valid.file, { force: true }); }
        } finally { rmSync(artifact.file, { force: true }); }
        after = artifact.header.through;
        if (one) break;
      }
    }
  }

  async function baseline() {
    enableMemoryCapture(source.global, keys.global);
    enableMemoryCapture(source.repo, keys.repo);
    if (returning) {
      for (const tgt of [scoped, full]) {
        enableMemoryCapture(tgt.global, keys.global);
        writeHome(tgt.global, plan.source);
        putMemory(tgt.global, "global", "hub-kept", "Hub keeps this fact");
      }
    } else writeHome(source.global, plan.source);
    putMemory(source.repo, "repo", "old-repo", "Delete this old fact");
    const tree = source.worktree;
    for (const [session, run] of [[id, "session-run"], [other, "unrelated-run"]]) {
      tree.prepare("INSERT INTO sessions(id,name,started_at,origin_machine) VALUES (?,?,10,?)").run(session, session, physicalSource);
      tree.prepare("INSERT INTO runs(id,session_id,agent,status,origin_machine) VALUES (?,?,'fixture','running',?)").run(run, session, physicalSource);
      seedSession(tree, session, plan.source.epoch, keys.worktree, 4096);
    }
    putRun("old-task", id, 1, "old moved row");
    tree.raw.transaction(() => {
      const insert = tree.prepare("INSERT INTO run_events(uuid,run_id,session_id,ts,type,summary) VALUES (?,?,?,10,'log','baseline')");
      for (let n = 0; n < (options.oldEvents ?? 0); n++) insert.run(`old-event-${n}`, n % 2 ? "unrelated-run" : "session-run", n % 2 ? other : id);
    }).immediate();
    await sync(scoped);
    await sync(full);
  }
  function putRun(uuid: string, session: string, seq: number, text: string) {
    source.worktree.prepare("INSERT INTO runs(id,session_id,started_at,task,agent,status) VALUES(?,?,?,?,'fixture','done')").run(uuid, session, seq, text);
  }
  function publish({ oversize = false } = {}) {
    if (returning) for (const tgt of [scoped, full]) writeHome(tgt.global, moving);
    else writeHome(source.global, moving);
    if (mark) return;
    const tree = source.worktree;
    tree.raw.transaction(() => {
      putRun("new-task", id, 2, "moved delta");
      putRun("unrelated-task", other, 1, "unrelated delta");
      tree.exec("DELETE FROM runs WHERE id='old-task'");
      const event = tree.prepare("INSERT INTO run_events(uuid,run_id,session_id,ts,type,summary) VALUES (?,?,?,20,'log',?)");
      event.run("new-event", "session-run", id, "moved event");
      event.run("unrelated-tail", "unrelated-run", other, "final unrelated event");
      tree.prepare("UPDATE roam_sessions SET state='frozen', move_id=?, freeze_seq=(SELECT max(seq) FROM roam_changes) WHERE session_id=?")
        .run(plan.moveId, id);
    }).immediate();
    putMemory(source.global, "global", "new-global", "New global fact");
    const repo = activeRepo(source);
    putMemory(repo, "repo", "new-repo", "New bound repo fact");
    repo.exec("DELETE FROM memory WHERE uuid='old-repo'");
    if (oversize) putMemory(repo, "repo", "oversize", "x".repeat(262145), "archived");
  }

  function intent(tier: ComparisonTier, request: ScopedTransferRequest): ScopedIntent {
    return { phase, role: roles[tier], planDigest: hash(plan), operationId: operation(tier), sessionId: id, moveId: plan.moveId,
      expectedHome: moving, hubMachine: hub, sourceMachine: plan.source.machineId, destinationMachine: plan.destinationPlacement.machineId,
      cursor: request.cursors.find(cursor => cursor.sender.storeKey === keys[tier])! };
  }
  function assertPhase(tier: ComparisonTier, stage: "inspect" | "write" | "read-back") {
    const home = homeOf(scoped.global, id);
    const exact = stage === "read-back" || stage === "write" && tier !== "global" || returning;
    if (!isDeepStrictEqual(home, moving) && (exact || !isDeepStrictEqual(home, plan.source))) throw new Error("Fixture phase home changed");
  }
  function ports(side: "prepare" | "receive", fault?: Fault): ScopedRelocatePorts {
    const savedFile = (op: string) => join(root, `${side}-${op}.ndjson`);
    return {
      hubMachine: hub, now: () => now,
      assertMemoryStores() {
        if (side === "prepare") assertScopedMemoryStores(source.global, source.placement, sendingMemory);
        assertScopedMemoryStores(scoped.global, scoped.placement, receivingMemory);
      },
      async saved(op) {
        const file = savedFile(op);
        if (!existsSync(file)) return null;
        const bytes = readFileSync(file);
        return { bytes, byteLength: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
      },
      async save(op, frame) { writeFileSync(savedFile(op), frame.bytes, { flag: "wx", mode: 0o600 }); },
      async inspect(request, expected) {
        const key = expected.cursor.sender.storeKey;
        const tier = roster.find(tier => keys[tier] === key)!;
        const sender = readScopedStoreIdentity(source[tier]).store;
        const pin = expected.cursor.receiver;
        if (pin.kind !== "present") throw new Error("Comparison only admits present replicas");
        const from = roamStorePath(source.global, key), to = roamStorePath(scoped.global, key);
        if (from !== source[tier].raw.name || to !== scoped[tier].raw.name) throw new Error("Fixture mapping differs");
        const assertMapped = () => {
          if (to !== roamStorePath(scoped.global, key)) throw new Error("Fixture mapping changed");
          const db = openRoamPathReadOnly(to);
          if (!db) throw new Error("Fixture receiver unavailable");
          try { if (readScopedCursor(db, sender, pin).after < expected.cursor.after) throw new Error("Fixture cursor regressed"); }
          finally { db.close(); }
        };
        return {
          sender,
          assertReady(stage) {
            assertMapped(); assertPhase(tier, stage);
            if (side === "prepare") {
              const authority = returning ? scoped.global : source.global;
              if (!isDeepStrictEqual(homeOf(authority, id), request.expectedHome)) throw new Error("Fixture sender home changed");
              if (!mark) {
                const membership = readSessionState(source.worktree, id);
                if (membership?.state !== "frozen" || membership.moveId !== request.plan.moveId ||
                  membership.epoch !== request.plan.source.epoch || membership.freezeSeq === null) throw new Error("Fixture source not frozen");
              }
            }
          },
          openSender() {
            const db = openDb(from, { fileMustExist: true });
            return { db, policy: ordinaryPolicy, close: () => db.close() };
          },
          openReceiver() {
            const db = openDb(to, { fileMustExist: true });
            const real = effectFor(scoped, db);
            return { db, receiver: pin,
              effects: {
                begin(db) {
                  const writer = real.begin(db);
                  return { winning(before, after, change) {
                    writer.winning(before, after, change);
                    if (fault?.tier === tier && fault.boundary === "before") throw new Error("Fixture lost store before commit");
                  } };
                },
                committed(storeKey) {
                  real.committed(storeKey);
                  if (fault?.tier === tier && fault.boundary === "reply") throw new Error("Fixture lost reply after commit");
                  if (fault?.tier === tier && fault.boundary === "missing-receipt") {
                    db.prepare("DELETE FROM roam_scoped_receipts WHERE operation_id=?").run(expected.operationId);
                  }
                },
              },
              sessionHome: id => homeOf(scoped.global, id), close: () => db.close(),
              assertCurrent() { assertMapped(); assertPhase(tier, "write"); },
            };
          },
        };
      },
    };
  }
  function proveReadBack() {
    if (!prepared || !frozenRequest) throw new Error("No saved comparison frame");
    const request = frozenRequest;
    for (const [index, tier] of roster.entries()) {
      const expected = intent(tier, request);
      assertScopedReadBack(scoped[tier], validateScopedFrame(prepared.frames[index], expected, request.maxBytes), {
        hubMachine: hub, sessionHome: () => moving, receiver: readScopedStoreIdentity(scoped[tier]), assertCurrent: () => assertPhase(tier, "read-back"),
      });
    }
  }
  function bindLinkedCheckouts() {
    for (const member of opened) {
      const cwd = join(member.root, "bound-worktree");
      git(member.placement.repository, "worktree", "add", "-q", "--detach", cwd);
      bindSession(member.global, id, cwd);
    }
  }
  function bindDifferentRepos() {
    for (const member of opened) {
      const cwd = join(member.root, "different-repo");
      git(member.root, "clone", "-q", "--", source.placement.repository, cwd);
      const db = initialize(join(repoRoot(cwd)!, "repo.db"), "repo", "repo:other-verified", member.placement.machineId, member.root);
      member.global.prepare("INSERT INTO roam_repo_maps(repo_key,path) VALUES ('other-verified', ?)").run(cwd);
      fallbackRepos.set(member, db);
      bindSession(member.global, id, cwd);
      if (member === source) enableMemoryCapture(db, "repo:other-verified");
      else putMemory(member.repo, "repo", "cwd-only", "Wrong cwd fact");
    }
  }
  async function installPromptTranscript(target: ComparisonSide) {
    const input = join(source.root, "prompt-source.jsonl");
    const timestamp = "2020-01-01T00:00:00Z";
    if (!existsSync(input)) writeFileSync(input, JSON.stringify({ type: "session", version: 3, id, cwd: source.placement.cwd, timestamp }) + "\n" +
      JSON.stringify({ type: "message", id: "parent", parentId: null, timestamp, message: { role: "user", content: [{ type: "text", text: "same transcript input" }] } }) + "\n", { mode: 0o600 });
    const captured = await inspectSession(input, id);
    const staged = await stageSession({ source: captured, destinationCwd: target.placement.cwd, destinationParent: null, preserveBody: true,
      segment: { version: 1, moveId: plan.moveId, epoch: 3, previousMachine: plan.source.machineId, nextMachine: target.placement.machineId,
        historyMachine: plan.sourcePlacement.historyMachine, parentRef: null } }, join(target.root, "prompt-staging"));
    const journal = openJournal(join(target.root, "prompt-journal.db"));
    journal.begin({ id: plan.moveId, machineId: hub, expectedEpoch: 1, kind: "relocate-v0", args: {} });
    await installSession(staged, target.placement.file, { journal, preserveBody: true, ownership: async () => ({ kind: "absent" }),
      withBothLocks: async (_id, run) => run() });
    return target.placement;
  }

  return {
    source, scoped, full, plan, moving, get prepared() { return prepared; }, baseline, publish, sync, proveReadBack,
    async prepare(maxBytes = 262144) {
      const cursors = roster.map(tier => readScopedCursor(scoped[tier], readScopedStoreIdentity(source[tier]).store, readScopedStoreIdentity(scoped[tier])));
      const request: ScopedTransferRequest = { plan, phase, expectedHome: moving, cursors, maxBytes };
      const result = await prepareScopedTransfer(request, ports("prepare"));
      if (result.kind === "verified") { prepared = result.value; frozenRequest = request; }
      return result;
    },
    async deliver(fault) {
      if (!prepared || !frozenRequest) return { kind: "full-sync-required", reason: "proof" };
      return receiveScopedTransfer(frozenRequest, prepared.frames, ports("receive", fault));
    },
    async reconcile() {
      await sync(scoped);
      proveReadBack();
    },
    receipt(side, tier) { return readScopedReceipt(side[tier], operation(tier)); },
    undoAtHub() {
      const restored: RunningHome = { ...plan.source, state: "running", epoch: plan.source.epoch + 2, moveId: plan.moveId,
        destination: null, updatedAt: plan.startedAt };
      writeHome(source.global, restored);
      return restored;
    },
    hubAcknowledges(receipt) {
      return isDeepStrictEqual(receipt.intent.expectedHome, moving) && sameManagedHome(homeOf(source.global, id), moving);
    },
    bindLinkedCheckouts, bindDifferentRepos, installPromptTranscript, close,
  };
}
