import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, expect, it, onTestFinished, vi } from "vitest";
import { openDb } from "../db";
import { installLedgerSchema } from "../ledger-schema";
import { installLedgerPublicationSchema } from "../ledger-publication-schema";
import { installLedgerReviewSchema } from "../ledger-review-schema";
import { installLedgerSnapshotSchema } from "../ledger-snapshot-schema";
import { WORKTREE_SCHEMA_V15 } from "../schema";
import { scratchDbPath } from "../testutil";
import { applyBatch, applyMappingBatch, applyScopedExchange } from "../roam/apply";
import { HARD_BATCH_BYTES, validateBatch, writePrivateBatch } from "../roam/codec";
import { createExportPolicy } from "../roam/event-policy";
import { exportBatch, exportScopedExchange } from "../roam/export";
import { createReplicaEffects } from "../roam/effects";
import { GENERATED_V15_TRIGGERS } from "../roam/generate";
import { addRoamSchemaV15 } from "../roam/schema";
import { installInitialUpgrade } from "../roam/upgrade-state";
import { validateScopedFrame } from "../roam/scoped-codec";
import { readScopedStoreIdentity } from "../roam/scoped-prefix";
import { readScopedReceipt } from "../roam/scoped-receipts";
import type { ScopedIntent } from "../roam/scoped-types";
import type { RecordChange, ReplicationHome } from "../roam/types";
import { replica } from "./roam-apply-fixture";

const probe = vi.hoisted(() => vi.fn(() => { throw new Error("Unexpected Git discovery"); }));
vi.mock("node:child_process", () => ({ execFileSync: probe }));
afterAll(() => { expect(probe).not.toHaveBeenCalled(); });

const receiverStream = "00000000-0000-4000-8000-000000000004";
const project = "worktree:example:main";
const session = 'owner/"α';
const machine = "00000000-0000-4000-8000-000000000001";
const destination = "00000000-0000-4000-8000-000000000002";
const stream = "00000000-0000-4000-8000-000000000003";
const moveId = `v0-${stream}`;
const digest = "a".repeat(64);
const home = { sessionId: session, machineId: machine, epoch: 7, moveId: null, updatedAt: 1 };
const moving = { ...home, epoch: 8, moveId, state: "moving", destination } as const;
const options = { hubMachine: machine, now: Date.now(), sessionHome: () => home, effects: createReplicaEffects(() => {}) };
const hash = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");

function directory() {
  const root = mkdtempSync(join(dirname(scratchDbPath("ledger-epochs")), "ledger-epochs-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function store(id = destination) {
  const db = openDb(join(directory(), "fixture.db"));
  onTestFinished(() => db.close());
  db.transaction(() => {
    db.exec(WORKTREE_SCHEMA_V15);
    addRoamSchemaV15(db, "worktree", id);
    installLedgerSchema(db);
    installLedgerReviewSchema(db);
    installLedgerSnapshotSchema(db);
    installLedgerPublicationSchema(db);
    for (const trigger of GENERATED_V15_TRIGGERS.worktree) db.exec(trigger.sql);
    db.prepare("UPDATE roam_meta SET store_key=?,stream_id=?,capture_enabled=1").run(project, id === machine ? stream : receiverStream);
    installInitialUpgrade(db, "worktree", "fresh");
    db.pragma("user_version=15");
  })();
  return db;
}

function capture(epoch = 7) {
  const source = store(machine);
  function add(id: string) {
    source.prepare("INSERT INTO roam_sessions(session_id,epoch,state) VALUES (?,?,'active')").run(id, epoch);
    source.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES (?,1,?)").run(id, machine);
    source.prepare("INSERT INTO ledger_owners VALUES (?,?,2,2)").run(project, id);
  }
  add(session);
  source.prepare(`UPDATE roam_sessions SET state='frozen',move_id=?,freeze_seq=(SELECT max(seq) FROM roam_changes)
    WHERE session_id=?`).run(moveId, session);
  const target = store();
  const receiver = readScopedStoreIdentity(target);
  const intent: ScopedIntent = {
    phase: "push-destination", role: "worktree", planDigest: digest, operationId: digest, sessionId: session, moveId,
    expectedHome: { ...moving, epoch: epoch + 1 }, hubMachine: machine, sourceMachine: machine, destinationMachine: destination,
    cursor: { sender: { storeKey: project, machineId: machine, stream }, after: 0, receiver },
  };
  const policy = createExportPolicy((_, machineId) => ({ machineId, reference: "history" }));
  const frame = exportScopedExchange(source, intent, policy, HARD_BATCH_BYTES);
  const exchange = validateScopedFrame(frame, intent, HARD_BATCH_BYTES);
  function handoff() {
    const receipt = applyScopedExchange(target, exchange,
      { ...options, sessionHome: () => moving, receiver, assertCurrent: () => {} });
    expect(target.prepare("SELECT * FROM roam_cursors").all()).toEqual([]);
    expect(target.prepare("SELECT revision FROM ledger_owners").pluck().get()).toBe(2);
    return receipt;
  }
  async function pull() {
    const artifact = await exportBatch(source, { after: 0, batchId: "pull", targetBytes: HARD_BATCH_BYTES }, policy);
    return validateBatch(artifact, { storeKey: project, senderMachine: machine, senderStream: stream, now: options.now });
  }
  return { source, target, handoff, add, pull, rows: exchange.records };
}

const settled = { ...home, epoch: 9, machineId: destination, moveId };
const at = (current: ReplicationHome) => ({ ...options,
  sessionHome: (id: string) => id === session ? current : { ...home, sessionId: id },
});

it("receipts an all-duplicate first pull from the old home without activating the receiver", async () => {
  const { target, handoff, pull } = capture();
  handoff();
  const before = target.prepare("SELECT * FROM roam_changes ORDER BY seq").all();
  const page = await pull();
  expect(applyBatch(target, page, at(settled)).through).toBe(2);
  expect(target.prepare("SELECT * FROM roam_changes ORDER BY seq").all()).toEqual(before);
  expect(target.prepare("SELECT epoch,state FROM roam_sessions").all()).toEqual([{ epoch: 7, state: "retired" }]);
  expect(target.prepare("SELECT last_seq FROM roam_cursors").pluck().all()).toEqual([2]);
});

it("keeps the new winner and imports an unrelated owner after handoff", async () => {
  const { target, handoff, add, pull } = capture();
  const scoped = handoff();
  target.prepare("UPDATE roam_sessions SET state='active', epoch=9 WHERE session_id=?").run(session);
  target.prepare("UPDATE ledger_owners SET revision=3 WHERE session_id=?").run(session);
  const original = target.prepare("SELECT * FROM roam_changes WHERE writer_session=? ORDER BY seq");
  const before = original.all(session);
  add("other");
  const page = await pull();
  expect(applyBatch(target, page, at(settled)).through).toBe(4);
  expect(original.all(session)).toEqual(before);
  expect(target.prepare("SELECT revision FROM ledger_owners WHERE session_id=?").pluck().get(session)).toBe(3);
  expect(target.prepare(`SELECT writer_epoch FROM roam_versions v JOIN roam_changes c USING(change_id)
    WHERE v.entity='ledger_owners' AND c.writer_session=?`).pluck().get(session)).toBe(9);
  expect(readScopedReceipt(target, digest)).toEqual(scoped);
  expect(target.prepare("SELECT session_id FROM ledger_owners ORDER BY session_id").pluck().all()).toEqual(["other", session]);
  expect(target.prepare("SELECT last_seq FROM roam_cursors").pluck().all()).toEqual([4]);
  expect(target.prepare("SELECT after_seq,through_seq,sha256 FROM roam_receipts").all())
    .toEqual([{ after_seq: 0, through_seq: 4, sha256: page.sha256 }]);
  expect(applyBatch(target, page, at(settled)).applyMs).toBeNull();
});

it("requires a stable, later home for hub history", async () => {
  const { target, handoff, pull } = capture();
  handoff();
  const page = await pull();
  for (const current of [null, "unknown", "conflict", { ...moving, machineId: destination, destination: machine },
    { ...home, epoch: 6 }, { ...settled, epoch: 7 },
    { ...settled, sessionId: "other" }] as const) {
    expect(() => applyBatch(target, page, at(current))).toThrow(/Ledger/);
  }
  expect(target.prepare("SELECT * FROM roam_cursors").all()).toEqual([]);
  expect(target.prepare("SELECT * FROM roam_receipts").all()).toEqual([]);
  target.prepare("UPDATE roam_meta SET machine_id=?").run(machine);
  expect(applyMappingBatch(target, page, at(settled)).through).toBe(2);
});

it("receipts startup rows again without activating a stopped arrival", async () => {
  const { target, handoff, pull } = capture();
  handoff();
  target.prepare("UPDATE roam_sessions SET state='frozen',epoch=9,move_id=? WHERE session_id=?").run(moveId, session);
  expect(applyBatch(target, await pull(), at({ ...settled, state: "stopped" })).through).toBe(2);
  expect(target.prepare("SELECT state,epoch FROM roam_sessions").get()).toEqual({ state: "frozen", epoch: 9 });
  expect(target.prepare("SELECT count(*) FROM roam_changes").pluck().get()).toBe(2);
});

it("delivers unseen history to a third replica after the home moved", async () => {
  const { target, pull } = capture();
  const next = { ...settled, machineId: "00000000-0000-4000-8000-000000000006" };
  expect(applyBatch(target, await pull(), at(next)).through).toBe(2);
  expect(target.prepare("SELECT revision FROM ledger_owners").pluck().get()).toBe(2);
});

it("receipts the frozen old home's own rows when the hub sends them back", async () => {
  const { source, target, pull } = capture();
  applyBatch(target, await pull(), { ...options, hubMachine: destination });
  const policy = createExportPolicy((_, machineId) => ({ machineId, reference: "history" }));
  const artifact = await exportBatch(target, { after: 0, batchId: "echo", targetBytes: HARD_BATCH_BYTES }, policy);
  const echo = await validateBatch(artifact, { storeKey: project, senderMachine: destination, senderStream: receiverStream, now: options.now });
  expect(applyBatch(source, echo, { ...at(settled), hubMachine: destination }).through).toBe(2);
  expect(source.prepare("SELECT state,freeze_seq FROM roam_sessions").get()).toEqual({ state: "frozen", freeze_seq: 2 });
});

it("checks an unseen older loser against the current owner's newer version", async () => {
  const { target, pull, rows } = capture();
  const [parent, owner] = rows;
  if (owner.entity !== "ledger_owners" || !owner.body) throw new Error("Missing owner");
  const priorStream = "00000000-0000-4000-8000-000000000005";
  const newer = { ...owner, changeId: "newer", body: { ...owner.body, revision: 3 },
    clock: { ...owner.clock, count: owner.clock.count + 1, machine: destination }, writerEpoch: 9 };
  applyBatch(target, await pageOf([parent, newer], priorStream), at(settled));
  expect(applyBatch(target, await pull(), at(settled)).through).toBe(2);
  expect(target.prepare("SELECT revision FROM ledger_owners").pluck().get()).toBe(3);
  expect(target.prepare("SELECT count(*) FROM roam_changes WHERE entity='ledger_owners'").pluck().get()).toBe(2);
});

it("imports one-epoch-old work from the stopped peer but not other authors or epochs", async () => {
  const { target, pull } = capture();
  const page = await pull();
  const stopped = { ...home, epoch: 8, moveId, state: "stopped" as const, destination: null };
  const hub = { ...options, hubMachine: destination };
  for (const current of [
    { ...stopped, machineId: destination },
    { ...stopped, sessionId: "another-session" },
    { ...stopped, epoch: 10 },
    { ...stopped, state: "running" as const },
    { ...stopped, moveId: null },
  ]) {
    expect(() => applyBatch(target, page, { ...hub, sessionHome: () => current })).toThrow(/Ledger/);
    expect(target.prepare("SELECT * FROM roam_cursors").all()).toEqual([]);
    expect(target.prepare("SELECT * FROM ledger_owners").all()).toEqual([]);
  }
  expect(applyBatch(target, page, { ...hub, sessionHome: () => stopped }).through).toBe(2);
  expect(target.prepare("SELECT revision FROM ledger_owners WHERE session_id=?").pluck().get(session)).toBe(2);
});

it("does not let the former peer send unseen history to the hub", async () => {
  const { target, pull } = capture();
  const page = await pull();
  expect(() => applyBatch(target, page, { ...at(settled), hubMachine: destination })).toThrow(/Ledger/);
  expect(target.prepare("SELECT * FROM roam_cursors").all()).toEqual([]);
});

it.each(["stayed", "left", "returned", "missing transition", "stopped epoch"] as const)(
  "checks the hub's home history for unseen Ledger work: %s", async scenario => {
    const { target, pull, rows } = capture();
    const page = scenario === "stopped epoch" ? await pageOf(rows.map(row => ({ ...row, writerEpoch: 8 }))) : await pull();
    const { db: global } = replica("global", destination);
    global.exec("UPDATE roam_meta SET capture_enabled=1");
    const save = global.prepare(`INSERT INTO session_homes (session_id,machine_id,epoch,move_id,updated_at,state,destination)
      VALUES (?,?,?,?,?,?,?) ON CONFLICT(session_id) DO UPDATE SET machine_id=excluded.machine_id, epoch=excluded.epoch,
      move_id=excluded.move_id, updated_at=excluded.updated_at, state=excluded.state, destination=excluded.destination`);
    const write = (epoch: number, state: string, owner: string, move: string | null, towards: string | null = null) =>
      save.run(session, owner, epoch, move, epoch, state, towards);
    write(1, "running", destination, null);
    write(2, "moving", destination, moveId, machine);
    write(3, "running", machine, moveId);
    write(4, "stopped", machine, moveId);
    write(5, "running", machine, moveId);
    write(6, "stopped", machine, moveId);
    write(7, "running", machine, moveId);
    let owner = machine, lastMove = moveId;
    if (scenario === "left" || scenario === "returned") {
      lastMove = `v0-${receiverStream}`;
      write(8, "moving", machine, lastMove, destination);
      write(9, "running", destination, lastMove);
      owner = destination;
    } else {
      write(8, "stopped", machine, moveId);
      write(9, "running", machine, moveId);
    }
    if (scenario === "returned") {
      lastMove = "v0-00000000-0000-4000-8000-000000000005";
      write(10, "moving", destination, lastMove, machine);
      owner = machine;
    } else write(10, "stopped", owner, lastMove);
    write(11, "running", owner, lastMove);
    if (scenario === "missing transition")
      global.prepare("DELETE FROM roam_changes WHERE entity='session_homes' AND json_extract(body_json,'$.epoch')=8").run();
    const current = { ...home, machineId: owner, epoch: 11, moveId: lastMove, state: "running", destination: null, updatedAt: 11 };
    const settings = { ...at(current), hubMachine: destination, homeHistoryDb: () => global };
    if (scenario === "stayed") {
      expect(applyBatch(target, page, settings).through).toBe(2);
      expect(target.prepare("SELECT revision FROM ledger_owners").pluck().get()).toBe(2);
    } else {
      expect(() => applyBatch(target, page, settings)).toThrow(/Ledger|history/);
      expect(target.prepare("SELECT * FROM roam_cursors").all()).toEqual([]);
      expect(target.prepare("SELECT * FROM ledger_owners").all()).toEqual([]);
    }
  });

type HomeStep = [epoch: number, state: "running" | "stopped" | "moving", owner: string, move: string | null, towards?: string];

function recordedHomes(steps: HomeStep[]) {
  const { db } = replica("global", destination);
  db.exec("UPDATE roam_meta SET capture_enabled=1");
  const save = db.prepare(`INSERT INTO session_homes (session_id,machine_id,epoch,move_id,updated_at,state,destination)
    VALUES (?,?,?,?,?,?,?) ON CONFLICT(session_id) DO UPDATE SET machine_id=excluded.machine_id, epoch=excluded.epoch,
    move_id=excluded.move_id, updated_at=excluded.updated_at, state=excluded.state, destination=excluded.destination`);
  for (const [epoch, state, owner, move, towards] of steps) save.run(session, owner, epoch, move, epoch, state, towards ?? null);
  const [epoch, state, owner, move, towards] = steps[steps.length - 1];
  return { db, current: { sessionId: session, machineId: owner, epoch, moveId: move, updatedAt: epoch, state, destination: towards ?? null } };
}

const arrived: HomeStep[] = [
  [1, "running", destination, null], [2, "moving", destination, moveId, machine], [3, "running", machine, moveId],
];
const secondMove = `v0-${receiverStream}`;

it.each([
  { name: "home recorded before schema 15", epoch: 3, oldHome: true, steps: [
    ...arrived, [4, "stopped", machine, moveId], [5, "running", machine, moveId],
    [6, "stopped", machine, moveId], [7, "running", machine, moveId],
  ] as HomeStep[] },
  { name: "box-born home without a move ID", epoch: 1, oldHome: false, steps: [
    [1, "running", machine, null], [2, "stopped", machine, null], [3, "running", machine, null],
  ] as HomeStep[] },
  { name: "undone return followed by Stop and Start", epoch: 3, oldHome: false, steps: [
    ...arrived, [4, "moving", machine, secondMove, destination], [5, "running", machine, secondMove],
    [6, "stopped", machine, secondMove], [7, "running", machine, secondMove],
  ] as HomeStep[] },
])("imports delayed work from a current stay: $name", async ({ epoch, oldHome, steps }) => {
  const { source, target, pull } = capture(epoch);
  const { db, current } = recordedHomes(steps);
  if (oldHome) {
    db.prepare(`UPDATE roam_changes SET schema_version=14 WHERE entity='session_homes'
      AND json_extract(body_json,'$.epoch')<=3`).run();
    expect(db.prepare(`SELECT schema_version FROM roam_changes WHERE entity='session_homes'
      AND json_extract(body_json,'$.epoch')=3`).pluck().get()).toBe(14);
  }
  expect(source.prepare("SELECT writer_epoch,schema_version FROM roam_changes WHERE entity='ledger_owners'").get())
    .toEqual({ writer_epoch: epoch, schema_version: 15 });
  const receipt = applyBatch(target, await pull(), { ...at(current), hubMachine: destination, homeHistoryDb: () => db });
  expect(receipt.through).toBe(2);
  expect(target.prepare("SELECT revision FROM ledger_owners").pluck().get()).toBe(2);
  expect(target.prepare("SELECT last_seq FROM roam_cursors").pluck().get()).toBe(2);
});

it("refuses delayed box-born work without a complete home history", async () => {
  const { target, pull } = capture(1);
  const { db, current } = recordedHomes([
    [1, "running", machine, null], [2, "stopped", machine, null], [3, "running", machine, null],
  ]);
  const page = await pull();
  const settings = { ...at(current), hubMachine: destination };
  expect(() => applyBatch(target, page, settings)).toThrow(/Ledger/);
  db.prepare("DELETE FROM roam_changes WHERE entity='session_homes' AND json_extract(body_json,'$.epoch')=2").run();
  expect(() => applyBatch(target, page, { ...settings, homeHistoryDb: () => db })).toThrow(/history/);
  expect(target.prepare("SELECT * FROM roam_cursors").all()).toEqual([]);
  expect(target.prepare("SELECT * FROM ledger_owners").all()).toEqual([]);
});

it.each([
  { name: "forced away", epoch: 3, steps: [...arrived, [4, "running", destination, secondMove]] as HomeStep[] },
  { name: "forced away and moved back", epoch: 3, steps: [
    ...arrived, [4, "running", destination, secondMove], [5, "moving", destination, moveId, machine],
    [6, "running", machine, moveId], [7, "stopped", machine, moveId], [8, "running", machine, moveId],
  ] as HomeStep[] },
  { name: "previous stay after A-B-A with a reused move ID", epoch: 3, steps: [
    ...arrived, [4, "moving", machine, secondMove, destination], [5, "running", destination, secondMove],
    [6, "moving", destination, moveId, machine], [7, "running", machine, moveId],
    [8, "stopped", machine, moveId], [9, "running", machine, moveId],
  ] as HomeStep[] },
  { name: "moving epoch before an undo", epoch: 4, steps: [
    ...arrived, [4, "moving", machine, secondMove, destination], [5, "running", machine, secondMove],
    [6, "stopped", machine, secondMove], [7, "running", machine, secondMove],
    [8, "stopped", machine, secondMove], [9, "running", machine, secondMove],
  ] as HomeStep[] },
  { name: "future uncommitted epoch", epoch: 10, steps: [
    ...arrived, [4, "stopped", machine, moveId], [5, "running", machine, moveId],
    [6, "stopped", machine, moveId], [7, "running", machine, moveId],
  ] as HomeStep[] },
])("refuses work from outside a proved running home: $name", async ({ epoch, steps }) => {
  const { target, pull } = capture(epoch);
  const { db, current } = recordedHomes(steps);
  const page = await pull();
  expect(() => applyBatch(target, page, { ...at(current), hubMachine: destination, homeHistoryDb: () => db })).toThrow(/Ledger|history/);
  expect(target.prepare("SELECT * FROM roam_cursors").all()).toEqual([]);
  expect(target.prepare("SELECT * FROM ledger_owners").all()).toEqual([]);
});

it("keeps a newer winner when delayed same-stay work arrives", async () => {
  const { target, rows, pull } = capture(3);
  const [parent, owner] = rows;
  if (owner.entity !== "ledger_owners" || !owner.body) throw new Error("Missing owner");
  const { db, current } = recordedHomes([
    ...arrived, [4, "stopped", machine, moveId], [5, "running", machine, moveId],
    [6, "stopped", machine, moveId], [7, "running", machine, moveId],
  ]);
  const settings = { ...at(current), hubMachine: destination, homeHistoryDb: () => db };
  const newer = { ...owner, changeId: "newer-current-stay", body: { ...owner.body, revision: 3 },
    clock: { ...owner.clock, count: owner.clock.count + 1 }, writerEpoch: 7 };
  const priorStream = "00000000-0000-4000-8000-000000000005";
  applyBatch(target, await pageOf([parent, newer], priorStream), settings);
  expect(applyBatch(target, await pull(), settings).through).toBe(2);
  expect(target.prepare("SELECT revision FROM ledger_owners").pluck().get()).toBe(3);
  expect(target.prepare("SELECT count(*) FROM roam_changes WHERE entity='ledger_owners'").pluck().get()).toBe(2);
});

it("receipts an exact peer replay already imported before the move settled", async () => {
  const { target, rows, pull } = capture();
  const priorStream = "00000000-0000-4000-8000-000000000005";
  applyBatch(target, await pageOf(rows, priorStream), { ...options, hubMachine: destination });
  expect(applyBatch(target, await pull(), { ...at(settled), hubMachine: destination }).through).toBe(2);
  expect(target.prepare("SELECT count(*) FROM roam_changes").pluck().get()).toBe(2);
});

it("rejects missing and changed full relays without advancing the hub cursor", async () => {
  const { target, rows } = capture();
  const [parent, owner] = rows;
  if (owner.entity !== "ledger_owners" || !owner.body) throw new Error("Missing owner");
  const relay = { ...owner, clock: { ...owner.clock, machine: destination } };
  const hub = { ...options, hubMachine: destination };
  const absent = await pageOf([parent, relay]);
  expect(() => applyBatch(target, absent, hub)).toThrow(/Unproved relayed Ledger/);
  const copy = await pageOf([parent, owner], "00000000-0000-4000-8000-000000000005");
  applyBatch(target, copy, hub);
  expect(() => applyBatch(target, absent, hub)).toThrow(/Unproved relayed Ledger/);
  expect(target.prepare("SELECT * FROM roam_cursors WHERE peer_stream=?").all(stream)).toEqual([]);
});

it("advances a separate stream over exact history after a same-hub restart at eight", async () => {
  const { target, pull, rows } = capture();
  const priorStream = "00000000-0000-4000-8000-000000000005";
  applyBatch(target, await pageOf(rows, priorStream), options);
  const page = await pull();
  expect(applyBatch(target, page, at({ ...home, epoch: 8 })).through).toBe(2);
  expect(target.prepare("SELECT peer_stream,last_seq FROM roam_cursors ORDER BY peer_stream").all()).toEqual([
    { peer_stream: stream, last_seq: 2 }, { peer_stream: priorStream, last_seq: 2 },
  ]);
  expect(target.prepare("SELECT count(*) FROM roam_changes").pluck().get()).toBe(2);
});

it("receives unseen hub history after a same-machine restart", async () => {
  const { target, pull } = capture();
  expect(applyBatch(target, await pull(), at({ ...home, epoch: 8 })).through).toBe(2);
  expect(target.prepare("SELECT revision FROM ledger_owners").pluck().get()).toBe(2);
});

async function pageOf(rows: readonly RecordChange[], senderStream = stream) {
  const header = { protocol: 1, schema: 15, batchId: `pull-${senderStream}`, senderMachine: machine,
    senderStream, storeKey: project, after: 0, through: rows.length, count: rows.length } as const;
  const bytes = Buffer.from([header, ...rows].map(row => JSON.stringify(row)).join("\n") + "\n");
  return validateBatch({ file: writePrivateBatch(directory(), bytes), byteLength: bytes.length, sha256: hash(bytes), header },
    { ...header, now: options.now });
}

it("rejects changed duplicates and forged generations under the original change ID", async () => {
  const { target, handoff, rows } = capture();
  handoff();
  const [parent, owner] = rows;
  if (owner.entity !== "ledger_owners" || !owner.body) throw new Error("Missing owner");
  const before = target.prepare("SELECT * FROM roam_changes ORDER BY seq").all();
  for (const changes of [
    [parent, { ...owner, body: { ...owner.body, revision: 3 } }],
    [parent, { ...owner, writerEpoch: 8 }],
  ]) {
    const page = await pageOf(changes);
    expect(() => applyBatch(target, page, at(settled))).toThrow(/Ledger|envelope/);
    expect(target.prepare("SELECT * FROM roam_changes ORDER BY seq").all()).toEqual(before);
    expect(target.prepare("SELECT * FROM roam_cursors").all()).toEqual([]);
    expect(target.prepare("SELECT * FROM roam_receipts").all()).toEqual([]);
  }
});

it("does not accept ordinary Ledger writes at a moving home's epoch", async () => {
  const { target, pull } = capture();
  const page = await pull();
  const inFlight = { ...moving, epoch: home.epoch };
  expect(() => applyBatch(target, page, at(inFlight))).toThrow(/Ledger/);
  expect(target.prepare("SELECT * FROM roam_cursors").all()).toEqual([]);
});
