import { lstatSync } from "node:fs";
import { copyOpenTodos } from "../../../db-core/src/ledger-v15-upgrade";
import { linkVerifiedStore } from "@spider/db-core/roam/store-links";
import { seedConvertedWork, seedSession } from "@spider/db-core/roam/seed";
import { describeSeed } from "@spider/db-core/roam/upgrade-readback";
import type { Db } from "@spider/db-core";
import { evidenceDigest } from "@spider/db-core/roam/upgrade-evidence";
import * as upgradeState from "@spider/db-core/roam/upgrade-state";
import { putPlan, putRoot, readAck, readRelease, readRoot, readUpgrade, saveAck, saveBinding, saveRelease } from "@spider/db-core/roam/upgrade-state";
import { proveStore, receiveProof } from "../ledger-upgrade-sync";
import { HUB as hub, BOX as box, network } from "./sync-fixture";
import { createStartCommand } from "../relocate/session-start";
import { createSessionOperations } from "../relocate/session-operations";
import { createSessionStopStore } from "../relocate/session-stop-store";
import { assignInitialHome, assignInitialHomeIfAbsent, markInitialConflict } from "../homes";
import type { MovingHome, RelocateId, RunningHome, SessionId, StoppedHome } from "../relocate/types";
import { createReplica } from "@spider/db-core/testutil";
import { canonicalScopedJson, portableEnvelope, readScopedStoreIdentity, scopedHomeDigest, type ScopedLedgerRow } from "@spider/db-core/roam/scoped-prefix";
import type { JsonObject } from "@spider/db-core/roam/types";
import type { Origin, Pin, HomeHistory, Release, RootProof, Sha, StoreAck } from "@spider/db-core/roam/upgrade-contracts";
import { assertLedgerArrival, createLedgerGate, moveRows, withLedgerOperation, type LedgerAccess } from "../relocate/ledger-gate";
import { createHomeStore } from "../relocate/home";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { ProofReply, VerifyLedger } from "../ledger-upgrade-contracts";
import { relocate } from "../relocate/relocate";
import { assertSafeHistories, destination, ok, placement, ports, request, running, sessionId, source, state } from "./relocate-fakes";

afterEach(assertSafeHistories);
const held = { ok: false, refusal: { code: "home-unavailable", message: "Ledger proof changed.", nextStep: "Run spider roam doctor." } } as const;

describe("no initialize or mark without Ledger proof", () => {
  it.each([source, destination])("checks before the resident fence and first home for %s", async destinationMachine => {
    const s = state();
    s.home = null;
    const p = ports(s);
    const fence = vi.spyOn(p, "fenceResident");
    const verifyLedger: VerifyLedger = async (_request, _home, stage) => {
      expect(s.locked).toBe(true);
      return stage === "initialize" ? held : ok(undefined);
    };
    expect(await relocate({ sessionId, destinationMachine }, { ...p, verifyLedger })).toMatchObject(held);
    expect(s.home).toBeNull();
    expect(fence).not.toHaveBeenCalled();
    expect(s.effects.some(e => e.startsWith("start-"))).toBe(false);
    expect(await relocate({ sessionId, destinationMachine }, ports(s))).toMatchObject({ ok: true });
  });

  it("does not allocate a move or fence a resident when entry is held", async () => {
    const s = state();
    s.home = null;
    const p = ports(s);
    const fence = vi.spyOn(p, "fenceResident");
    expect(await relocate(request, { ...p, verifyLedger: async () => held })).toMatchObject(held);
    expect(s.ids).toBe(0);
    expect(s.home).toBeNull();
    expect(fence).not.toHaveBeenCalled();
  });
});

const digest = (c: string) => c.repeat(64) as Sha;
const manifest = digest("a"), generation = digest("b");
function pin(db: Db): Pin {
  const { store, instance } = readScopedStoreIdentity(db);
  return { machine: store.machineId, key: store.storeKey, instance, stream: store.stream };
}
function cut(holder: Pin) { return { ...holder, through: 0, digest: evidenceDigest(holder) }; }

// Only fixture installation and intentional damage write raw evidence. All
// reads, release advances, receiver decisions and lineage checks are real.
function store(db: Db, parts: string[], proof: unknown) {
  db.prepare("INSERT OR REPLACE INTO roam_ledger_upgrade VALUES (?,?)").run(canonicalScopedJson(parts), canonicalScopedJson(proof));
}
function remove(db: Db, ...parts: string[]) {
  db.prepare("DELETE FROM roam_ledger_upgrade WHERE k=?").run(canonicalScopedJson(parts));
}
function install(db: Db, sender: Pin, native: boolean, roots: RootProof[] = []) {
  const local = pin(db);
  const proof = { ...readUpgrade(db), ...local, kind: native ? "native" : "upgrade", manifest, release: digest("3"),
    key: native && roots.length ? "/original" : local.key, inventory: digest("4"), roots: evidenceDigest(roots),
    backup: digest("6"), cut: native ? null : cut(local), dispositions: [] };
  store(db, ["store"], proof);
  db.raw.transaction(() => saveBinding(db, { generation, hub, ...(local.machine !== hub && { hubCut: cut(sender) }) })).immediate();
  if (native) store(db, ["native-readback"], { version: 1, digest: evidenceDigest(readUpgrade(db)) });
}

// Supply the already delivered replica at the transport boundary. Do not
// copy any local proofs, releases or receipts from the sending database.
function deliver(source: Db, target: Db, tables: string[]) {
  target.exec("UPDATE roam_meta SET capture_enabled=0");
  target.prepare("ATTACH DATABASE ? AS replica").run(source.raw.name);
  try {
    for (const table of tables) {
      const columns = table === "ledger_owners" ? "project,session_id,revision,next_number"
        : table === "ledger_operations" ? "project,session_id,operation_id,digest,receipt_json,review_json" : "*";
      target.exec(`INSERT OR REPLACE INTO main.${table} SELECT ${columns} FROM replica.${table}`);
    }
  } finally { target.exec("DETACH DATABASE replica"); }
  const through = source.prepare("SELECT max(seq) FROM roam_changes").pluck().get();
  if (through) {
    const { machine, stream } = pin(source);
    target.prepare("INSERT OR REPLACE INTO roam_cursors VALUES (?,?,?)").run(machine, stream, through);
    target.prepare("INSERT OR REPLACE INTO roam_receipts VALUES (?,'delivery',?,0,?,?,1)").run(machine, stream, through, digest("d"));
  }
}

function converted(db: Db, origin: Origin, withTodo: boolean) {
  const { home: { key: project }, root, epoch } = origin;
  const source = { instance: digest("9"), id: 1, session: root, uuid: "a".repeat(32), seq: 1, text: "Ship", created: 1, updated: null };
  const rows = withTodo ? [{ ...source, digest: evidenceDigest(source) }] : [];
  const selected = { ...origin, kind: "home" as const, rows };
  const range = db.raw.transaction(() => {
    if (!withTodo) return { after: 0, through: 0, ids: [] };
    copyOpenTodos(db, [selected]);
    db.prepare("INSERT INTO roam_sessions(session_id,epoch,state) VALUES (?,1,'active')").run(root);
    db.exec("UPDATE roam_meta SET capture_enabled=1");
    return seedConvertedWork(db, { project, sessionId: root, epoch });
  }).immediate();
  const mapping = rows.map(({ instance, id, session, uuid, digest }) => ({ instance, id, session, uuid, digest,
    workId: `work:${JSON.stringify(["todo", session, uuid])}`, number: 1 }));
  return { value: describeSeed(db, selected, range), mapping };
}

function admitted(mode: "native" | "homed" | "seeded" | "zero" = "homed") {
  const native = mode === "native";
  const net = network();
  onTestFinished(net.close);
  const remote = net.remotes.get(box)!;
  const db = net.global.db, key = remote.worktree.storeKey, root = sessionId;
  const local = createReplica("worktree", hub);
  onTestFinished(local.close);
  local.storeKey = key;
  local.db.prepare("UPDATE roam_meta SET store_key=?").run(key);
  const sender = pin(local.db), receiver = pin(remote.worktree.db);
  const stat = lstatSync(local.db.raw.name, { bigint: true });
  linkVerifiedStore(db, { key, file: local.db.raw.name, storage: "native", machineId: hub,
    streamId: sender.stream, dev: String(stat.dev), ino: String(stat.ino) });
  const targetStat = lstatSync(remote.worktree.db.raw.name, { bigint: true });
  linkVerifiedStore(remote.global.db, { key, file: remote.worktree.db.raw.name, storage: "native", machineId: box,
    streamId: receiver.stream, dev: String(targetStat.dev), ino: String(targetStat.ino) });
  const holders = native ? [pin(db), sender] : [pin(db), pin(remote.global.db), sender, receiver];
  const plan = { hub, digest: generation, holders };
  const home = { ...running(), machineId: hub };
  if (!native && mode !== "zero") db.prepare("INSERT INTO session_homes(session_id,machine_id,epoch,updated_at,state) VALUES (?,?,1,?,'running')").run(root,hub,home.updatedAt);
  db.exec("UPDATE roam_changes SET schema_version=14 WHERE entity='session_homes'");
  const changes = db.prepare("SELECT *,body_json AS portable_json FROM roam_changes WHERE entity='session_homes' ORDER BY seq").all() as ScopedLedgerRow[];
  const history = scopedHomeDigest(changes.map(row => portableEnvelope(row, "global"))) as HomeHistory;
  const origin = { home: cut(sender), epoch: 1, history, input: digest("e"), project: key, root };
  const { value, mapping } = converted(local.db, origin, mode === "seeded");
  if (mode === "seeded") {
    local.db.exec("UPDATE roam_meta SET capture_enabled=1; UPDATE ledger_owners SET revision=2; UPDATE roam_meta SET capture_enabled=0");
    deliver(local.db, remote.worktree.db, ["ledger_owners", "ledger_work", "ledger_events", "ledger_operations", "roam_changes", "roam_versions"]);
  }
  const original = { kind: "native" as const, owner: { project: "/original", root, input: value.input }, mapping: [], rows: digest("7"), enrollment: null };
  const link = { version: 1, native: evidenceDigest(original), project: "/original", enrollment: value };
  const record: RootProof = native ? original : { kind: "home", value, mapping };
  install(db, pin(db), native);
  install(local.db, sender, native, [record]);
  db.raw.transaction(() => putPlan(db, plan)).immediate();
  local.db.raw.transaction(() => putRoot(local.db, native ? "/original" : key, root, record)).immediate();
  if (native) store(local.db, ["root", key, root], link);
  const copies = native ? [local.db] : [local.db, remote.worktree.db];
  if (!native) {
    install(remote.global.db, pin(db), false);
    const waiting: RootProof = { kind: "waiting", origin, expected: null };
    install(remote.worktree.db, sender, false, [waiting]);
    remote.worktree.db.raw.transaction(() => putRoot(remote.worktree.db, key, root, { ...waiting, expected: value })).immediate();
  }
  const receipts = copies.map(copy => {
    copy.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES (?,1,?)").run(root, hub);
    const ack: StoreAck = { manifest, generation, receiver: readScopedStoreIdentity(copy), cuts: [value.home],
      entries: [{ kind: "verified", root, rows: value.rows, result: value.result }] };
    for (const target of [copy, db]) target.raw.transaction(() => saveAck(target, ack)).immediate();
    return { receiver: ack.receiver, cuts: ack.cuts, entry: ack.entries[0] };
  });
  expect(seedSession(local.db, root, 1, key, 65_536, db).complete).toBe(true);
  if (!native) deliver(local.db, remote.worktree.db, ["sessions", "roam_changes", "roam_versions"]);
  const release: Release = { root, result: value.result, generation, receipts: evidenceDigest(receipts), tip: history };
  db.raw.transaction(() => saveRelease(db, key, release)).immediate();
  const journal: { id: string; action: string; result: JsonObject }[] = [];
  const access: LedgerAccess = {
    movement: () => ({ source: home, destination: box, startedAt: home.updatedAt, installed: true, compareRows: true,
      capture: [{ key, sender: hub, streamId: sender.stream, through: 0 }] }),
    journal: {
      read: id => journal.filter(row => row.id === id),
      record: (id, action, result) => { journal.push({ id, action, result: structuredClone(result) }); },
    },
    syncGlobal: async () => deliver(db, remote.global.db, ["session_homes", "roam_changes", "roam_versions"]),
    open: () => local.db,
    peer: () => net.peers[0],
    async exchange(peer, storeKey, step) {
      return receiveProof(remote.ports, { id: step.operation, kind: "ledger-proof", machineId: peer.machineId, expectedEpoch: null,
        args: { storeKey, step } as unknown as JsonObject }) as unknown as ProofReply;
    },
  };
  const move = { sessionId, destinationMachine: box };
  const gate = createLedgerGate(db, access);
  return { db, local, key, remote, move, home, gate, access, release, value, plan, journal, original, link };
}

it("moves without consulting a third holder's receipt", async () => {
  const f = admitted(), third = "33333333-3333-4333-8333-333333333333";
  const original = readAck(f.db, f.key, box)!;
  const originalPin = f.plan.holders.find(pin => pin.key === f.key && pin.machine === box)!;
  const thirdPin = { ...originalPin, machine: third, stream: "44444444-4444-4444-8444-444444444444", instance: digest("9") };
  f.plan.holders.push(thirdPin);
  store(f.db, ["plan"], { version: 1, value: f.plan });
  const thirdAck: StoreAck = { ...original, receiver: { kind: "present", instance: thirdPin.instance,
    store: { machineId: third, storeKey: f.key, stream: thirdPin.stream } } };
  f.db.raw.transaction(() => saveAck(f.db, thirdAck)).immediate();
  const receipts = [hub, box, third].map(machine => {
    const ack = readAck(f.db, f.key, machine)!;
    return { receiver: ack.receiver, cuts: ack.cuts, entry: ack.entries.find(entry => entry.root === sessionId) };
  });
  store(f.db, ["release", f.key, sessionId], { version: 1, value: { ...f.release, receipts: evidenceDigest(receipts) } });
  expect(await f.gate(f.move, f.home, "mark")).toEqual(ok(undefined));
  remove(f.db, "ack", f.key, third);
  expect(await f.gate(f.move, f.home, "mark")).toEqual(ok(undefined));
});

it("holds a local conflict after a verified receipt at both mark and launch", async () => {
  const { db, move, home, gate, local, value, release } = admitted();
  const arrive = () => assertLedgerArrival(db, local.db, hub, home);
  const mark = () => gate(move, home, "mark");
  expect(await mark()).toEqual(ok(undefined));
  expect(arrive).not.toThrow();
  const { key, instance, stream } = value.home;
  const conflict = (root: string) => local.db.prepare("INSERT INTO roam_ledger_upgrade VALUES (?,?)").run(
    canonicalScopedJson(["conflict", key, hub, root]), canonicalScopedJson({ version: 1, key, receiver: hub, root,
      instance, stream, generation: release.generation, result: value.result, rows: value.rows,
      presented: value.result, observed: digest("7"), reason: "Changed rows" }));
  conflict("sibling");
  expect(await mark()).toEqual(ok(undefined));
  conflict(value.root);
  expect(await mark()).toEqual({ ok: false, refusal: { code: "home-unavailable",
    message: "The Ledger home or store proof is incomplete or changed.",
    nextStep: "Run spider roam doctor on the hub and restore the verified stores before retrying." } });
  expect(arrive).toThrow();
  expect(readAck(db, key, hub)!.entries[0].kind).toBe("verified");
});

describe("hub Ledger readback", () => {
  it("explains why a session without a release cannot move", async () => {
    const { move, home, gate, db, key, access } = admitted();
    expect(await gate(move, home, "enter")).toEqual(ok(undefined));
    remove(db, "release", key, sessionId);
    const open = vi.spyOn(access, "open");
    const result = await gate(move, home, "enter");
    expect(result.ok).toBe(false);
    if (result.ok) throw Error("Expected a move refusal");
    expect(result.refusal.code).toBe("home-unavailable");
    expect(result.refusal.message).toBe("This session can't move yet.");
    expect(result.refusal.nextStep).toContain("store proof");
    expect(result.refusal.nextStep).toContain("spider roam doctor");
    expect(result.refusal.nextStep).not.toContain("upgrade");
    expect(open).not.toHaveBeenCalled();
  });

  it("checks the receiver's own root proof instead of its hub receipt", async () => {
    const { move, home, gate, db, key, remote, local } = admitted();
    expect(await gate(move, home, "enter")).toEqual(ok(undefined));
    expect(moveRows(remote.worktree.db, key, sessionId)).toEqual(moveRows(local.db, key, sessionId));
    remove(db, "ack", key, box);
    expect(await gate(move, home, "enter")).toEqual(ok(undefined));
    remove(remote.worktree.db, "ack", key, box);
    expect(() => moveRows(remote.worktree.db, key, sessionId)).toThrow();
  });
  it("holds an unhomed roaming root rather than inferring authority from the local rows", async () => {
    const { move, db, gate } = admitted();
    db.prepare("DELETE FROM session_homes WHERE session_id=?").run(sessionId);
    expect(await gate(move, null, "enter")).toMatchObject({ ok: false });
  });
  it("requires a native enrollment and local self receipt before a first home", async () => {
    const { move, home, gate, local, link, key } = admitted("native");
    expect(await gate(move, home, "initialize")).toEqual(ok(undefined));
    expect(await gate(move, home, "mark")).toMatchObject({ ok: false });
    remove(local.db, "root", key, sessionId);
    expect(await gate(move, home, "initialize")).toMatchObject({ ok: false });
    store(local.db, ["root", key, sessionId], link);
    remove(local.db, "ack", key, hub);
    expect(await gate(move, home, "initialize")).toMatchObject({ ok: false });
  });
  it("uses the enrollment receipt, not the native conversion digest, before the first home", async () => {
    const { move, home, gate, value, db, local, original } = admitted("native");
    expect(original.rows).not.toBe(value.rows);
    expect(await gate(move, home, "initialize")).toEqual(ok(undefined));
    const tuple = ["root", "/original", sessionId];
    store(local.db, tuple, { version: 1, value: { ...original, owner: { ...original.owner, input: digest("8") } } });
    expect(await gate(move, home, "initialize")).toMatchObject({ ok: false });
    store(local.db, tuple, { version: 1, value: original });
    db.prepare("INSERT INTO session_homes(session_id,machine_id,epoch,updated_at,state) VALUES (?,?,1,1,'running')").run(sessionId, hub);
    db.prepare("DELETE FROM session_homes WHERE session_id=?").run(sessionId);
    expect(await gate(move, home, "initialize")).toMatchObject({ ok: false });
  });
  it("rejects a receiver missing the original seed even when the latest edit agrees", async () => {
    const { gate, move, home, remote, value, key, local } = admitted("seeded");
    expect(await gate(move, home, "enter")).toEqual(ok(undefined));
    const copy = remote.worktree.db;
    expect(moveRows(copy, key, sessionId)).toEqual(moveRows(local.db, key, sessionId));
    // The current owner is revision two. Lose only the superseded seed.
    expect(copy.prepare("DELETE FROM roam_changes WHERE entity='ledger_owners' AND change_id=?").run(value.ids[0]).changes).toBe(1);
    expect(copy.prepare("SELECT revision FROM ledger_owners").pluck().get()).toBe(2);
    expect(() => moveRows(copy, key, sessionId)).toThrow();
  });
});

it("will not initialize from a stale native receipt inside the home transaction", async () => {
  const { db, gate, move, home, key, local } = admitted("native");
  const options = { db, hubMachineId: hub, localMachineId: hub };
  const homes = createHomeStore(options);
  const original = readAck(local.db, key, hub)!;
  await withLedgerOperation(async () => {
    expect(await gate(move, home, "initialize")).toEqual(ok(undefined));
    remove(local.db, "ack", key, hub);
    await expect(homes.initialize(sessionId, hub)).rejects.toThrow();
    expect(await homes.read(sessionId)).toBeNull();
  });
  local.db.raw.transaction(() => saveAck(local.db, original)).immediate();
  await expect(homes.initialize(sessionId, hub)).rejects.toThrow();
  await withLedgerOperation(async () => {
    expect(await gate(move, home, "initialize")).toEqual(ok(undefined));
    expect(await homes.initialize(sessionId, hub)).toMatchObject({ machineId: hub, epoch: 1 });
  });
});

describe("force cannot override the move gate", () => {
  it.each(["running", "stopped"] as const)("refuses before marking a %s home when the check invalidates proof", async status => {
    const s = state();
    s.home = { ...running(), state: status };
    if (status === "stopped") s.processes.clear();
    const p = ports(s);
    const verifyLedger: VerifyLedger = async (_request, _home, stage) => stage === "mark" && s.effects.includes("check") ? held : ok(undefined);
    const result = await relocate(request, { ...p, verifyLedger, stoppedPlacements: {
      verifyStoppedSource: async () => ok(undefined), commitStopped: p.homes.compareAndSwap,
      installDestination: async () => held,
    } });
    expect(result).toMatchObject(held);
    expect(s.homesWritten).toEqual([]);
    expect(s.attempts).not.toContain("stop-source");
  });
  it("checks the marked generation again before stopping the writer", async () => {
    const s = state();
    const verifyLedger: VerifyLedger = async (_request, home, stage) => stage === "mark" && home?.state === "moving" ? held : ok(undefined);
    expect(await relocate(request, { ...ports(s), verifyLedger })).toMatchObject(held);
    expect(s.home?.state).toBe("moving");
    expect(s.attempts).not.toContain("stop-source");
  });
  it("does not allow legacy discovery or conflict insertion to create an unproved home", () => {
    const { db } = admitted();
    db.prepare("DELETE FROM session_homes WHERE session_id=?").run(sessionId);
    expect(() => assignInitialHome(db, sessionId, hub, hub)).toThrow();
    expect(() => assignInitialHomeIfAbsent(db, sessionId, hub, hub)).toThrow();
    expect(() => markInitialConflict(db, sessionId, hub)).toThrow();
    expect(db.prepare("SELECT * FROM session_homes").all()).toEqual([]);
  });
  it("rechecks receipts at mark and on already applied returns", async () => {
    const { db, move, home, key, gate, local } = admitted();
    const homes = createHomeStore({ db, hubMachineId: hub, localMachineId: hub });
    const next: MovingHome = { ...home, state: "moving", epoch: 2, destination: box, moveId: "v0-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" as RelocateId };
    await withLedgerOperation(async () => {
      expect(await gate(move, home, "mark")).toEqual(ok(undefined));
      remove(local.db, "ack", key, hub);
      await expect(homes.compareAndSwap(home, next)).rejects.toThrow();
      expect(await homes.read(sessionId)).toEqual(home);
    });
    db.prepare("UPDATE session_homes SET state='moving', epoch=2, destination=?, move_id=?").run(box, next.moveId);
    await expect(homes.compareAndSwap(home, next)).rejects.toThrow();
  });
});

function edit(f: ReturnType<typeof admitted>) {
  const { db, storeKey } = f.local;
  db.exec("UPDATE roam_meta SET capture_enabled=1");
  db.prepare("INSERT OR IGNORE INTO roam_sessions(session_id,epoch,state) VALUES (?,1,'active')").run(sessionId);
  db.prepare("INSERT INTO ledger_owners VALUES (?,?,2,2)").run(storeKey, sessionId);
  db.prepare("UPDATE ledger_owners SET revision=3 WHERE session_id=?").run(sessionId);
  deliver(db, f.remote.worktree.db, ["ledger_owners", "roam_changes", "roam_versions"]);
}

it("refuses a projected [15] instead of the original [14] even at the same home and cursor", async () => {
  const { db, gate, move, home } = admitted();
  expect(await gate(move, home, "mark")).toEqual(ok(undefined));
  db.exec("UPDATE roam_changes SET schema_version=15 WHERE entity='session_homes'");
  expect(await gate(move, home, "mark")).toMatchObject({ ok: false });
});

it("compares a later authorized edit, not just the original zero", async () => {
  const f = admitted();
  edit(f);
  expect(await f.gate(f.move, f.home, "mark")).toEqual(ok(undefined));
  expect(moveRows(f.local.db, f.key, sessionId)).toEqual(moveRows(f.remote.worktree.db, f.key, sessionId));
  f.remote.worktree.db.exec("UPDATE roam_meta SET capture_enabled=0; UPDATE ledger_owners SET revision=9");
  expect(moveRows(f.local.db, f.key, sessionId)).not.toEqual(moveRows(f.remote.worktree.db, f.key, sessionId));
});

it.each([
  ["wrong owner", "UPDATE roam_changes SET origin_machine='22222222-2222-4222-8222-222222222222' WHERE entity='ledger_owners'"],
  ["unproved epoch", "UPDATE roam_changes SET writer_epoch=99 WHERE entity='ledger_owners'"],
  ["older winner", "UPDATE roam_versions SET change_id=(SELECT min(change_id) FROM roam_changes WHERE entity='ledger_owners' AND json_extract(body_json,'$.revision')=2) WHERE entity='ledger_owners'"],
  ["different live row", "UPDATE roam_meta SET capture_enabled=0; UPDATE ledger_owners SET revision=9"],
])("rejects a substituted Ledger history: %s", async (_reason, sql) => {
  const f = admitted();
  edit(f);
  expect(await f.gate(f.move, f.home, "mark")).toEqual(ok(undefined));
  f.local.db.exec(sql);
  expect(await f.gate(f.move, f.home, "mark")).toMatchObject({ ok: false });
});

it("finds a source edit made after the last receiver sync", async () => {
  const f = admitted();
  edit(f);
  expect(moveRows(f.local.db, f.key, sessionId)).toEqual(moveRows(f.remote.worktree.db, f.key, sessionId));
  f.local.db.prepare("UPDATE ledger_owners SET revision=revision+1 WHERE session_id=?").run(sessionId);
  expect(moveRows(f.local.db, f.key, sessionId)).not.toEqual(moveRows(f.remote.worktree.db, f.key, sessionId));
  deliver(f.local.db, f.remote.worktree.db, ["ledger_owners", "roam_changes", "roam_versions"]);
  expect(moveRows(f.local.db, f.key, sessionId)).toEqual(moveRows(f.remote.worktree.db, f.key, sessionId));
});

describe("replaced destination on retry", () => {
  it.each(["cas-running", "start-destination"])('does not reuse a saved checkpoint after failure at %s', async failure => {
    const s = state();
    s.failBefore = failure;
    expect(await relocate(request, ports(s))).toMatchObject({ ok: false });
    const before = structuredClone(s.home);
    const verifyLedger: VerifyLedger = async (_request, _home, stage) => stage === "resume" ? held : ok(undefined);
    expect(await relocate(request, { ...ports(s), verifyLedger })).toMatchObject(held);
    expect(s.home).toEqual(before);
    expect(s.effects).not.toContain("start-destination");
    expect(await relocate(request, ports(s))).toMatchObject({ ok: true });
  });
  it("refuses undo with a stale source and keeps the marked epoch and journal", async () => {
    const s = state();
    s.failBefore = "push-destination";
    expect(await relocate(request, ports(s))).toMatchObject({ ok: false });
    const before = structuredClone(s.journal);
    const verifyLedger: VerifyLedger = async (req, _home, stage) => req.destinationMachine === source && stage === "resume" ? held : ok(undefined);
    const undo = { ...request, destinationMachine: source };
    expect(await relocate(undo, { ...ports(s), verifyLedger })).toMatchObject(held);
    expect(s.home).toMatchObject({ state: "moving", epoch: 2 });
    expect(s.effects).not.toContain("start-source");
    expect(s.journal).toEqual(before);
    expect(await relocate(undo, ports(s))).toMatchObject({ ok: true, value: { disposition: "undone", home: { epoch: 3 } } });
  });
  it("refuses a changed receiver instance at arrival", async () => {
    const f = admitted(), target = f.remote.worktree.db;
    const homes = createHomeStore({ db: f.db, hubMachineId: hub, localMachineId: hub });
    const moving: MovingHome = { ...f.home, state: "moving", epoch: 2, destination: box, moveId: "v0-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" as RelocateId };
    const arrival: RunningHome = { ...f.home, machineId: box, epoch: 3, moveId: moving.moveId };
    await withLedgerOperation(async () => {
      expect(await f.gate(f.move, f.home, "mark")).toEqual(ok(undefined));
      expect(await homes.compareAndSwap(f.home, moving)).toMatchObject({ kind: "applied" });
      expect(await f.gate(f.move, moving, "commit")).toEqual(ok(undefined));
      expect(await homes.compareAndSwap(moving, arrival)).toMatchObject({ kind: "applied" });
    });
    await f.access.syncGlobal(f.access.peer(box));
    const arrive = () => assertLedgerArrival(f.remote.global.db, target, hub, arrival);
    expect(arrive).not.toThrow();
    const proof = readUpgrade(target);
    store(target, ["store"], { ...proof, instance: digest("7") });
    expect(arrive).toThrow();
  });
});

it("advances the original release at mark and proved undo in the home transaction", async () => {
  const f = admitted();
  const { db, move, home, gate } = f;
  const homes = createHomeStore({ db, hubMachineId: hub, localMachineId: hub });
  const next: MovingHome = { ...home, state: "moving", epoch: 2, destination: box, moveId: "v0-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" as RelocateId };
  const undo = { ...home, epoch: 3, moveId: next.moveId };
  await withLedgerOperation(async () => {
    expect(await gate(move, home, "mark")).toEqual(ok(undefined));
    expect(await homes.compareAndSwap(home, next)).toMatchObject({ kind: "applied" });
    const read = () => db.prepare("SELECT proof FROM roam_ledger_upgrade WHERE k=?").pluck().get(canonicalScopedJson(["release", f.local.storeKey, sessionId]));
    const first = read();
    expect(first).toBeTypeOf("string");
    const marked = JSON.parse(String(first)).value as Release;
    expect(marked).toEqual({ ...f.release, tip: { count: 2, sha256: expect.any(String) } });
    expect(await gate({ ...move, destinationMachine: hub }, next, "commit")).toEqual(ok(undefined));
    expect(await homes.compareAndSwap(next, undo)).toMatchObject({ kind: "applied" });
    expect(JSON.parse(String(read())).value).toEqual({ ...f.release, tip: { count: 3, sha256: expect.any(String) } });
  });
});

it("rolls back the home if advancing the verified lineage fails", async () => {
  const { db, move, home, gate } = admitted();
  const homes = createHomeStore({ db, hubMachineId: hub, localMachineId: hub });
  const next: MovingHome = { ...home, state: "moving", epoch: 2, destination: box, moveId: "v0-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" as RelocateId };
  await withLedgerOperation(async () => {
    expect(await gate(move, home, "mark")).toEqual(ok(undefined));
    // Fail only the release write, after the home and capture trigger ran.
    db.exec(`CREATE TEMP TRIGGER fail_tip BEFORE UPDATE ON roam_ledger_upgrade
      WHEN json_extract(NEW.k,'$[0]')='release' BEGIN SELECT RAISE(ABORT,'Cannot write the tip'); END`);
    await expect(homes.compareAndSwap(home, next)).rejects.toThrow();
    expect(await homes.read(sessionId)).toEqual(home);
    expect(db.prepare("SELECT count(*) FROM roam_changes WHERE entity='session_homes'").pluck().get()).toBe(1);
  });
});

describe("arrival rechecks", () => {
  it.each(["install-destination", "publish-destination-running", "activate-destination"])("retains fences on a proof change after %s", async effect => {
    const s = state();
    const verifyLedger: VerifyLedger = async () => s.effects.includes(effect) ? held : ok(undefined);
    expect(await relocate(request, { ...ports(s), verifyLedger })).toMatchObject(held);
    expect(s.effects).not.toContain("start-destination");
    if (effect === "install-destination") expect(s.home?.state).toBe("moving");
    if (effect === "publish-destination-running") expect(s.effects).not.toContain("activate-destination");
    expect(s.journal.size).toBe(1);
  });

  it("rechecks a committed stopped arrival before returning a checkpoint success", async () => {
    const s = state();
    s.processes.clear();
    s.home = { ...running(), state: "stopped", epoch: 3, machineId: destination, moveId: "v0-committed" as RelocateId };
    const verifyLedger: VerifyLedger = async (_request, _home, stage) => stage === "resume" ? held : ok(undefined);
    expect(await relocate(request, { ...ports(s), verifyLedger })).toMatchObject(held);
    expect(s.effects).toEqual([]);
  });

  it("does not launch a journal backed Start after a changed file", async () => {
    const f = admitted();
    const store = createSessionStopStore(f.db);
    const binding = { sessionId, machineId: hub, homeEpoch: 1, operationId: "saved-start" };
    store.write({ action: "start", operationId: binding.operationId, expected: f.home, committed: f.home, observedAt: null, contactReason: null },
      { action: "start", request: binding, committed: f.home });
    const start = vi.fn(async () => ok({ terminal: "term" }));
    const homes = createHomeStore({ db: f.db, hubMachineId: hub, localMachineId: hub });
    const command = createStartCommand({ homes: { ...homes, verifyLedger: f.gate }, store, operations: createSessionOperations(), enabled: () => true,
      withSession: async (_id, run) => withLedgerOperation(run), localMachineId: hub,
      clock: { now: () => 10_000, later: () => () => {} }, readyMs: 1000,
      checkStart: async () => ok(placement(hub)), observe: async () => held, ownerFree: async () => true,
      locate: async () => ok(placement(hub)), publishHome: async () => ok(undefined), start,
      activate: async () => { remove(f.local.db, "ack", f.key, hub); return ok(undefined); },
      confirm: async () => ok({ terminal: "term" }) });
    try {
      await command(binding);
      expect(start).not.toHaveBeenCalled();
      expect(store.current(sessionId)).toMatchObject({ observedAt: null, contactReason: expect.stringContaining("spider roam doctor") });
    } finally { await command.close(); }
  });
});

it("keeps a local stop available and links its exact home history", async () => {
  const f = admitted();
  const homes = createHomeStore({ db: f.db, hubMachineId: hub, localMachineId: hub });
  const stopped = { ...f.home, epoch: 2, state: "stopped" as const };
  expect(await homes.compareAndSwap(f.home, stopped)).toMatchObject({ kind: "applied" });
  expect(readRelease(f.db, f.key, sessionId)).toEqual({ ...f.release, tip: { count: 2, sha256: expect.any(String) } });
});

it("does not advance an existing released home after its release record is lost", async () => {
  const f = admitted();
  const homes = createHomeStore({ db: f.db, hubMachineId: hub, localMachineId: hub });
  remove(f.db, "release", f.key, sessionId);
  await expect(homes.compareAndSwap(f.home, { ...f.home, epoch: 2, state: "stopped" })).rejects.toThrow();
  expect(await homes.read(sessionId)).toEqual(f.home);
});

it("advances the hub tip without republishing a release and permits the next move", async () => {
  const f = admitted();
  const { db, home, gate, move, access } = f;
  const homes = createHomeStore({ db, hubMachineId: hub, localMachineId: hub });
  const moving: MovingHome = { ...home, state: "moving", epoch: 2, destination: box, moveId: "v0-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" as RelocateId };
  const stopped: StoppedHome = { ...home, machineId: box, epoch: 3, state: "stopped", moveId: moving.moveId };
  await withLedgerOperation(async () => {
    expect(await gate(move, home, "mark")).toEqual(ok(undefined));
    expect(await homes.compareAndSwap(home, moving)).toMatchObject({ kind: "applied" });
    expect(await gate(move, moving, "commit")).toEqual(ok(undefined));
    expect(await homes.compareAndSwap(moving, stopped)).toMatchObject({ kind: "applied" });
  });
  const exchange = vi.fn(async () => { throw new Error("No release exchange expected"); });
  access.exchange = exchange;
  expect(await gate(move, stopped, "resume")).toEqual(ok(undefined));
  expect(exchange).not.toHaveBeenCalled();
  expect(readRelease(db, f.key, sessionId)).toEqual({ ...f.release, tip: { count: 3, sha256: expect.any(String) } });
  const local = f.local.db;
  edit(f);
  const pin = f.plan.holders.find(pin => pin.machine === box && pin.key === f.key)!;
  local.prepare("UPDATE roam_changes SET writer_epoch=3, origin_machine=?, origin_stream=? WHERE entity='ledger_owners'").run(box, pin.stream);
  local.prepare("UPDATE roam_versions SET origin_machine=?, origin_stream=? WHERE entity='ledger_owners'").run(box, pin.stream);
  deliver(local, f.remote.worktree.db, ["ledger_owners", "roam_changes", "roam_versions"]);
  const back: MovingHome = { ...stopped, state: "moving", destination: hub, epoch: 4, moveId: "v0-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" as RelocateId };
  await withLedgerOperation(async () => {
    expect(await gate({ sessionId, destinationMachine: hub }, stopped, "mark")).toEqual(ok(undefined));
    expect(await homes.compareAndSwap(stopped, back)).toMatchObject({ kind: "applied", home: { epoch: 4 } });
  });
});

it("refuses an unresolved destination gap even when its live rows match", () => {
  const f = admitted("seeded"), target = f.remote.worktree.db;
  expect(moveRows(target, f.key, sessionId)).toEqual(moveRows(f.local.db, f.key, sessionId));
  const { stream } = pin(f.local.db);
  const gap = { version: 1, sender: hub, stream, seq: 100, id: "missing-predecessor", digest: digest("a"), root: sessionId, reason: "unresolved" };
  target.prepare("INSERT INTO roam_ledger_upgrade(k,proof) VALUES (?,?)")
    .run(canonicalScopedJson(["gap", hub, stream, 100]), canonicalScopedJson(gap));
  expect(() => moveRows(target, f.key, sessionId)).toThrow();
});

it("requires a local release, receiver identity and the actual global suffix before activation", () => {
  const f = admitted();
  const { db, home, local, release, key } = f;
  const arrive = () => assertLedgerArrival(db, local.db, hub, home);
  expect(arrive).not.toThrow();
  remove(db, "release", key, sessionId);
  expect(arrive).toThrow();
  store(db, ["release", key, sessionId], { version: 1, value: { ...release, tip: { ...release.tip, count: 2 } } });
  expect(arrive).toThrow();
  store(db, ["release", key, sessionId], { version: 1, value: release });
  expect(() => assertLedgerArrival(db, local.db, hub, { ...home, epoch: 2 })).toThrow();
  const ack = readAck(local.db, key, hub)!;
  store(local.db, ["ack", key, hub], { version: 1, value: { ...ack, receiver: { ...ack.receiver, instance: digest("c") } } });
  expect(arrive).not.toThrow(); // A receipt no longer grants launch authority.
  store(local.db, ["ack", key, hub], { version: 1, value: ack });
  const localProof = readUpgrade(local.db);
  store(local.db, ["store"], { ...localProof, instance: digest("c") });
  expect(arrive).toThrow();
  store(local.db, ["store"], localProof);
  db.exec("UPDATE roam_changes SET schema_version=15 WHERE entity='session_homes'");
  expect(arrive).toThrow();
});

it("allows a verified native root to start without a release", () => {
  const f = admitted("native");
  remove(f.db, "release", f.key, sessionId);
  f.db.prepare("INSERT INTO session_homes(session_id,machine_id,epoch,updated_at,state) VALUES (?,?,1,?,'running')")
    .run(sessionId, hub, f.home.updatedAt);
  expect(() => assertLedgerArrival(f.db, f.local.db, hub, f.home)).not.toThrow();
});

it("rechecks the release generation before writing the home", async () => {
  const f = admitted();
  const homes = createHomeStore({ db: f.db, hubMachineId: hub, localMachineId: hub });
  const moving: MovingHome = { ...f.home, state: "moving", epoch: 2, destination: box, moveId: "v0-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" as RelocateId };
  await withLedgerOperation(async () => {
    expect(await f.gate(f.move, f.home, "mark")).toEqual(ok(undefined));
    store(f.db, ["release", f.key, sessionId], { version: 1, value: { ...f.release, generation: digest("4") } });
    await expect(homes.compareAndSwap(f.home, moving)).rejects.toThrow();
    expect(await homes.read(sessionId)).toEqual(f.home);
  });
});

it("fences writes while frozen and captures the new epoch after undo", async () => {
  const f = admitted();
  const { db, home, gate, move } = f;
  const sourceDb = f.local.db, targetDb = f.remote.worktree.db;
  edit(f);
  const before = moveRows(sourceDb, f.key, sessionId);
  expect(moveRows(targetDb, f.key, sessionId)).toEqual(before);
  const homes = createHomeStore({ db, hubMachineId: hub, localMachineId: hub });
  const moving: MovingHome = { ...home, state: "moving", epoch: 2, destination: box, moveId: "v0-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" as RelocateId };
  const restored = { ...home, epoch: 3, moveId: moving.moveId };
  const write = () => sourceDb.prepare("UPDATE ledger_owners SET revision=revision+1 WHERE session_id=?").run(sessionId);
  await withLedgerOperation(async () => {
    expect(await gate(move, home, "mark")).toEqual(ok(undefined));
    expect(await homes.compareAndSwap(home, moving)).toMatchObject({ kind: "applied" });
    sourceDb.prepare("UPDATE roam_sessions SET state='frozen' WHERE session_id=?").run(sessionId);
    expect(write).toThrow();
    expect(moveRows(sourceDb, f.key, sessionId)).toEqual(before);
    expect(await gate({ ...move, destinationMachine: hub }, moving, "commit")).toEqual(ok(undefined));
    expect(await homes.compareAndSwap(moving, restored)).toMatchObject({ kind: "applied" });
  });
  sourceDb.prepare("UPDATE roam_sessions SET epoch=3, state='frozen' WHERE session_id=?").run(sessionId);
  expect(write).toThrow();
  expect(moveRows(sourceDb, f.key, sessionId)).toEqual(before);
  sourceDb.prepare("UPDATE roam_sessions SET state='active' WHERE session_id=?").run(sessionId);
  expect(write().changes).toBe(1);
  expect(sourceDb.prepare("SELECT writer_epoch FROM roam_changes WHERE entity='ledger_owners' ORDER BY seq DESC LIMIT 1").pluck().get()).toBe(3);
  deliver(sourceDb, targetDb, ["ledger_owners", "roam_changes", "roam_versions"]);
  expect(moveRows(targetDb, f.key, sessionId)).toEqual(moveRows(sourceDb, f.key, sessionId));
});

it("does not open a held sibling file to move a verified root", async () => {
  const f = admitted();
  const other = "worktree:fixture-repo:held";
  f.plan.holders.splice(2, 0, { ...f.plan.holders[2], key: other });
  store(f.db, ["plan"], { version: 1, value: f.plan });
  f.access.open = key => {
    if (key === other) throw new Error("Other file is held");
    return f.local.db;
  };
  expect(await f.gate(f.move, f.home, "mark")).toEqual(ok(undefined));
});

it("requires the exact source checkpoint on undo but not an uninstalled destination", async () => {
  const f = admitted();
  const homes = createHomeStore({ db: f.db, hubMachineId: hub, localMachineId: hub });
  const moving: MovingHome = { ...f.home, state: "moving", epoch: 2, destination: box, moveId: "v0-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" as RelocateId };
  await withLedgerOperation(async () => {
    expect(await f.gate(f.move, f.home, "mark")).toEqual(ok(undefined));
    expect(await homes.compareAndSwap(f.home, moving)).toMatchObject({ kind: "applied" });
  });
  f.access.movement = () => ({ source: { ...f.home, updatedAt: 9 }, destination: box, startedAt: moving.updatedAt, installed: false });
  const undo = { sessionId, destinationMachine: hub };
  expect(await f.gate(undo, moving, "commit")).toMatchObject({ ok: false });
  f.access.movement = () => ({ source: f.home, destination: box, startedAt: moving.updatedAt, installed: false });
  f.access.exchange = async () => { throw new Error("The destination was not installed"); };
  expect(await f.gate(undo, moving, "commit")).toEqual(ok(undefined));
});

it("refuses an edit beyond the final source cut even with unchanged installation evidence", async () => {
  const f = admitted();
  const homes = createHomeStore({ db: f.db, hubMachineId: hub, localMachineId: hub });
  const moving: MovingHome = { ...f.home, state: "moving", epoch: 2, destination: box, moveId: "v0-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" as RelocateId };
  await withLedgerOperation(async () => {
    expect(await f.gate(f.move, f.home, "mark")).toEqual(ok(undefined));
    expect(await homes.compareAndSwap(f.home, moving)).toMatchObject({ kind: "applied" });
  });
  edit(f);
  expect(await f.gate(f.move, moving, "commit")).toMatchObject({ ok: false });
  const final = f.local.db.prepare("SELECT max(seq) FROM roam_changes").pluck().get() as number;
  const sourceCut = { key: f.local.storeKey, sender: hub, streamId: f.value.home.stream, through: final };
  f.access.movement = () => ({ source: f.home, destination: box, startedAt: moving.updatedAt, installed: true, compareRows: true, capture: [sourceCut] });
  expect(await f.gate(f.move, moving, "commit")).toEqual(ok(undefined));
});

it("refuses to commit if the verified rollback journal disappears before the write", async () => {
  const f = admitted();
  const homes = createHomeStore({ db: f.db, hubMachineId: hub, localMachineId: hub });
  const moving: MovingHome = { ...f.home, state: "moving", epoch: 2, destination: box, moveId: "v0-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" as RelocateId };
  f.access.journal.record(moving.moveId, "relocate-checkpoint", {});
  const movement = f.access.movement;
  f.access.movement = id => {
    if (!f.access.journal.read(id).some(row => row.action === "relocate-checkpoint")) throw new Error("Missing checkpoint");
    return movement(id);
  };
  await withLedgerOperation(async () => {
    expect(await f.gate(f.move, f.home, "mark")).toEqual(ok(undefined));
    expect(await homes.compareAndSwap(f.home, moving)).toMatchObject({ kind: "applied" });
    expect(await f.gate({ sessionId, destinationMachine: hub }, moving, "commit")).toEqual(ok(undefined));
    f.journal.splice(0);
    await expect(homes.compareAndSwap(moving, { ...f.home, moveId: moving.moveId, epoch: 3 })).rejects.toThrow();
    expect(await homes.read(sessionId)).toEqual(moving);
  });
});

it("accepts a verified already applied mark but not a replaced receipt on replay", async () => {
  const f = admitted();
  const homes = createHomeStore({ db: f.db, hubMachineId: hub, localMachineId: hub });
  const moving: MovingHome = { ...f.home, state: "moving", epoch: 2, destination: box, moveId: "v0-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" as RelocateId };
  // Count committed writes, not calls into the release implementation.
  f.db.exec(`CREATE TEMP TABLE advances(tip INTEGER);
    CREATE TEMP TRIGGER count_tip AFTER UPDATE ON roam_ledger_upgrade WHEN json_extract(NEW.k,'$[0]')='release'
    BEGIN INSERT INTO advances VALUES(json_extract(NEW.proof,'$.value.tip.count')); END`);
  await withLedgerOperation(async () => {
    expect(await f.gate(f.move, f.home, "mark")).toEqual(ok(undefined));
    expect(await homes.compareAndSwap(f.home, moving)).toMatchObject({ kind: "applied" });
    expect(await f.gate(f.move, moving, "resume")).toEqual(ok(undefined));
    expect(await homes.compareAndSwap(f.home, moving)).toMatchObject({ kind: "already-applied" });
    remove(f.local.db, "ack", f.key, hub);
    await expect(homes.compareAndSwap(f.home, moving)).rejects.toThrow();
    expect(f.db.prepare("SELECT tip FROM advances").pluck().all()).toEqual([2]);
    expect(readRelease(f.db, f.key, sessionId)).toEqual({ ...f.release, tip: { count: 2, sha256: expect.any(String) } });
  });
});

it("refuses a missing persisted winner on the next move", async () => {
  const f = admitted();
  edit(f);
  expect(await f.gate(f.move, f.home, "mark")).toEqual(ok(undefined));
  f.local.db.exec("UPDATE roam_meta SET capture_enabled=0; DELETE FROM ledger_owners");
  expect(await f.gate(f.move, f.home, "mark")).toMatchObject({ ok: false });
  f.local.db.exec("DELETE FROM roam_changes WHERE entity='ledger_owners' AND op='put'");
  expect(await f.gate(f.move, f.home, "mark")).toMatchObject({ ok: false });
});

it("does not trust the home projection independently of its retained chain", async () => {
  const f = admitted();
  f.db.exec("UPDATE roam_meta SET capture_enabled=0; UPDATE session_homes SET epoch=99");
  expect(await f.gate(f.move, { ...f.home, epoch: 99 }, "mark")).toMatchObject({ ok: false });
});

it("keeps an unrelated held receipt out of this root decision", async () => {
  const f = admitted();
  const ack = readAck(f.db, f.key, box)!;
  f.db.raw.transaction(() => saveAck(f.db, { ...ack, entries: [{ kind: "held", root: "other", result: digest("9"), reason: "missing predecessor" }] })).immediate();
  expect(await f.gate(f.move, f.home, "mark")).toEqual(ok(undefined));
});

it("refuses a peer route naming a different destination machine", async () => {
  const f = admitted();
  expect(await f.gate(f.move, f.home, "mark")).toEqual(ok(undefined));
  const peer = f.access.peer(box);
  f.access.peer = () => ({ ...peer, machineId: hub });
  expect(await f.gate(f.move, f.home, "mark")).toMatchObject({ ok: false });
});

it("allows a positively identified fresh store without consulting a migration plan", async () => {
  const global = createReplica("global", hub);
  onTestFinished(global.close);
  // Observe calls without overriding the reader or providing a plan.
  const readPlan = vi.spyOn(upgradeState, "readPlan");
  onTestFinished(() => { readPlan.mockRestore(); });
  expect(readUpgrade(global.db).kind).toBe("fresh");
  expect(await createLedgerGate(global.db)(request, running(), "enter")).toEqual(ok(undefined));
  expect(readPlan).not.toHaveBeenCalled();
  expect(global.db.prepare(`SELECT 1 FROM roam_ledger_upgrade WHERE k='["plan"]'`).get()).toBeUndefined();
});


it.each(["another move", "Stop and Start"])("accepts box arrival without a new release after %s", async reason => {
  const { db, home, access, gate, remote, local, key } = admitted();
  const homes = createHomeStore({ db, hubMachineId: hub, localMachineId: hub });
  const transfer = async (from: RunningHome, destinationMachine: string, id: string): Promise<RunningHome> => {
    const move = { sessionId, destinationMachine };
    const moving: MovingHome = { ...from, state: "moving", destination: destinationMachine,
      moveId: `v0-${id.repeat(8)}-aaaa-4aaa-8aaa-aaaaaaaaaaaa` as RelocateId, epoch: from.epoch + 1 };
    const arrived = { ...from, machineId: destinationMachine, epoch: from.epoch + 2, moveId: moving.moveId };
    const streamId = pin(from.machineId === hub ? local.db : remote.worktree.db).stream;
    access.movement = () => ({ source: from, destination: destinationMachine, startedAt: moving.updatedAt, installed: true, compareRows: true,
      capture: [{ key, sender: from.machineId, streamId, through: 0 }] });
    await withLedgerOperation(async () => {
      expect(await gate(move, from, "mark")).toEqual(ok(undefined));
      expect(await homes.compareAndSwap(from, moving)).toMatchObject({ kind: "applied" });
      expect(await gate(move, moving, "commit")).toEqual(ok(undefined));
      expect(await homes.compareAndSwap(moving, arrived)).toMatchObject({ kind: "applied" });
    });
    return arrived;
  };
  const resume = async (arrival: RunningHome) => {
    const result = await gate({ sessionId, destinationMachine: box }, arrival, "resume");
    expect(result).toEqual(ok(undefined));
    await access.syncGlobal(access.peer(box));
    expect(readRelease(remote.worktree.db, key, sessionId)).toBeUndefined();
    expect(() => assertLedgerArrival(remote.global.db, remote.worktree.db, hub, arrival)).not.toThrow();
  };
  const first = await transfer(home, box, "a");
  await resume(first);
  if (reason === "another move") {
    const returned = await transfer(first, hub, "b");
    expect(() => assertLedgerArrival(db, local.db, hub, returned)).not.toThrow();
    await resume(await transfer(returned, box, "c"));
  } else {
    const stopped: StoppedHome = { ...first, epoch: 4, state: "stopped" };
    const restarted = { ...first, epoch: 5 };
    expect(await homes.compareAndSwap(first, stopped)).toMatchObject({ kind: "applied" });
    await withLedgerOperation(async () => {
      expect(await gate({ sessionId, destinationMachine: box }, stopped, "commit")).toEqual(ok(undefined));
      expect(await homes.compareAndSwap(stopped, restarted)).toMatchObject({ kind: "applied" });
    });
    await resume(restarted);
  }
});

it("initializes an explicit zero only on its verified first owner", async () => {
  const { db, gate, move, home, key, release } = admitted("zero");
  const homes = createHomeStore({ db, hubMachineId: hub, localMachineId: hub });
  await withLedgerOperation(async () => {
    expect(await gate(move, null, "enter")).toEqual(ok(undefined));
    expect(await gate(move, { ...home, machineId: box }, "initialize")).toMatchObject({ ok: false });
    expect(await gate(move, { ...home, epoch: 2 }, "initialize")).toMatchObject({ ok: false });
    expect(await gate(move, home, "initialize")).toEqual(ok(undefined));
    remove(db, "release", key, sessionId);
    await expect(homes.initialize(sessionId, hub)).rejects.toThrow();
    expect(await homes.read(sessionId)).toBeNull();
    db.raw.transaction(() => saveRelease(db, key, release)).immediate();
    expect(await gate(move, home, "initialize")).toEqual(ok(undefined));
    expect(await homes.initialize(sessionId, hub)).toMatchObject({ machineId: hub, epoch: 1 });
    expect(readRelease(db, key, sessionId)).toEqual({ ...release, tip: { count: 1, sha256: expect.any(String) } });
  });
});

async function newSession(origin: string) {
  const { db, gate, local, key, remote, plan, access } = admitted();
  const id = "new-session" as SessionId;
  const move = { sessionId: id, destinationMachine: box };
  const candidate = { ...running(), sessionId: id, machineId: origin, updatedAt: 0 };
  const homes = createHomeStore({ db, hubMachineId: hub, localMachineId: hub });
  // Only the old session was present at conversion. Both frozen inventories
  // predate the new root. Prove the existing set before adding the new one.
  for (const holder of [local.db, remote.worktree.db]) {
    const record = readRoot(holder, key, sessionId);
    const roots = [record.kind === "waiting" ? { ...record, expected: null } : record];
    const sessions = [sessionId];
    store(holder, ["store"], { ...readUpgrade(holder), sessions, roots: evidenceDigest({ roots, sessions }) });
  }
  const prove = () => proveStore({ globalDb: db, open: access.open, exchange: step => access.exchange(access.peer(box), key, step),
    transfer: async () => { /* Neither store has a Ledger row to transfer. */ } }, plan, key);
  remove(db, "release", key, sessionId);
  await prove();
  for (const holder of [local.db, remote.worktree.db]) {
    holder.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES (?,2,?)").run(id, origin);
  }
  return { db, gate, local, key, remote, access, id, move, candidate, homes, prove };
}

it("verifies a new session on both holders before its first hub home and first box arrival", async () => {
  const { db, gate, local, key, remote, access, id, move, candidate, homes, prove } = await newSession(hub);
  expect(readRoot(local.db, key, id)).toMatchObject({ kind: "home", value: { count: 0, history: scopedHomeDigest([]) } });
  expect(await gate(move, null, "enter")).toMatchObject({ ok: false });
  expect(await homes.read(id)).toBeNull();
  await prove();
  expect(readRoot(remote.worktree.db, key, id)).toMatchObject({ kind: "waiting", expected: { count: 0 } });
  expect(readRelease(db, key, id)?.tip).toEqual(scopedHomeDigest([]));
  expect(seedSession(local.db, id, 1, key, 65_536, db).complete).toBe(true);
  deliver(local.db, remote.worktree.db, ["sessions", "roam_changes", "roam_versions"]);
  await withLedgerOperation(async () => {
    expect(await gate(move, null, "enter")).toEqual(ok(undefined));
    expect(await gate(move, candidate, "initialize")).toEqual(ok(undefined));
    const first = await homes.initialize(id, hub);
    expect(first).toMatchObject({ machineId: hub, epoch: 1 });
    expect(() => assertLedgerArrival(db, local.db, hub, first)).not.toThrow();
    const moving: MovingHome = { ...first, epoch: 2, state: "moving", destination: box,
      moveId: "v0-dddddddd-aaaa-4aaa-8aaa-aaaaaaaaaaaa" as RelocateId };
    const arrival = { ...first, machineId: box, moveId: moving.moveId, epoch: 3 };
    access.movement = () => ({ source: candidate, destination: box, startedAt: moving.updatedAt, installed: true, compareRows: true,
      capture: [{ key, sender: hub, streamId: pin(local.db).stream, through: 0 }] });
    expect(await gate(move, first, "mark")).toEqual(ok(undefined));
    expect(await homes.compareAndSwap(first, moving)).toMatchObject({ kind: "applied" });
    expect(await gate(move, moving, "commit")).toEqual(ok(undefined));
    expect(await homes.compareAndSwap(moving, arrival)).toMatchObject({ kind: "applied" });
    expect(await gate(move, arrival, "resume")).toEqual(ok(undefined));
    await access.syncGlobal(access.peer(box));
    expect(() => assertLedgerArrival(remote.global.db, remote.worktree.db, hub, arrival)).not.toThrow();
  });
});

it("initializes a new box session only after its hub assignment and releases the running tip", async () => {
  const { db, gate, local, remote, key, access, id, move, candidate, homes, prove } = await newSession(box);
  expect(await gate(move, null, "enter")).toMatchObject({ ok: false });
  expect(readRelease(db, key, id)).toBeUndefined();
  // The hub assignment precedes managed initialization. The box cannot
  // create its own home by presenting local session rows.
  db.prepare("INSERT INTO session_homes(session_id,machine_id,epoch,updated_at) VALUES (?,?,1,1)").run(id, box);
  await access.syncGlobal(access.peer(box));
  await prove();
  expect(readRoot(remote.worktree.db, key, id)).toMatchObject({ kind: "home", value: { count: 0, epoch: 1 } });
  expect(readRelease(remote.worktree.db, key, id)?.tip.count).toBe(1);
  expect(seedSession(remote.worktree.db, id, 1, key, 65_536, remote.global.db).complete).toBe(true);
  deliver(remote.worktree.db, local.db, ["sessions", "roam_changes", "roam_versions"]);
  local.db.exec("UPDATE roam_meta SET capture_enabled=1");
  await withLedgerOperation(async () => {
    expect(await gate(move, null, "enter")).toEqual(ok(undefined));
    expect(await gate(move, candidate, "initialize")).toEqual(ok(undefined));
    const first = await homes.initialize(id, box);
    expect(first).toMatchObject({ machineId: box, epoch: 1, state: "running", moveId: null });
    expect(readRelease(db, key, id)?.tip.count).toBe(2);
    expect(await gate(move, first, "resume")).toEqual(ok(undefined));
    // Arrival accepts the existing release as a prefix, without republishing it.
    await access.syncGlobal(access.peer(box));
    expect(readRelease(remote.worktree.db, key, id)?.tip.count).toBe(1);
    expect(await gate(move, first, "resume")).toEqual(ok(undefined));
    expect(() => assertLedgerArrival(remote.global.db, remote.worktree.db, hub, first)).not.toThrow();
  });
});
