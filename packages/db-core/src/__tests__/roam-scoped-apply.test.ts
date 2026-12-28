import { spawnSync } from "node:child_process";
import { accessSync, constants, copyFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { openDb, type Db } from "../db";
import { applyBatch, applyScopedExchange, assertScopedReadBack } from "../roam/apply";
import { createReplicaEffects } from "../roam/effects";
import { enqueueMemoryReplay, exportBatch } from "../roam/export";
import { readLocal } from "../roam/local-state";
import { encodeScopedFrame, validateScopedFrame } from "../roam/scoped-codec";
import { readScopedCursor, readScopedStoreIdentity, scopedChangeDigest, scopedHomeDigest } from "../roam/scoped-prefix";
import { readScopedReceipt } from "../roam/scoped-receipts";
import type { ScopedHome, ScopedIntent, ScopedParent } from "../roam/scoped-types";
import type { Change, RecordChange, ReplicaEffects } from "../roam/types";
import { A, B, C, NOW, SA, SB, SESSION, batch, clock, deleted, memory, replica, session, note } from "./roam-apply-fixture";
import type { ReplicaFixture } from "./roam-fixture";
import { verifyV14Archive } from "./fixtures/v14-archive";

const cap = 262144;
const moveId = `v0-${SA}`;
const running = { sessionId: SESSION, machineId: B, state: "running", destination: null, epoch: 3, moveId, updatedAt: 30 } satisfies ScopedHome;
const moving = { ...running, machineId: A, state: "moving", destination: B, epoch: 2, updatedAt: 20 } satisfies ScopedHome;
const options = { hubMachine: A, now: NOW, sessionHome: (_id: string) => moving, effects: createReplicaEffects(() => {}) };
const record = (seq: number, change: Change): RecordChange => ({ seq, ...change });

function parent(r: RecordChange, evidence: ScopedParent["evidence"] = "prefix"): ScopedParent {
  if (r.entity !== "sessions" && r.entity !== "runs") throw new Error("fixture expected a parent");
  return { entity: r.entity, rowKey: r.rowKey, originMachine: String(r.body?.origin_machine),
    changeId: r.changeId, sha256: scopedChangeDigest(r), evidence };
}
function envelope(home: ScopedHome | (Omit<ScopedHome, "moveId"> & { moveId: null })): Change {
  return { entity: "session_homes", changeId: `epoch-${home.epoch}`, rowKey: SESSION,
    op: "put", clock: clock(1000 + home.epoch), writerSession: null, writerEpoch: null, schema: 15,
    body: { session_id: SESSION, machine_id: home.machineId, state: home.state, destination: home.destination,
      epoch: home.epoch, move_id: home.moveId, updated_at: home.updatedAt } };
}
function intentFor(root: ReplicaFixture, role: ScopedIntent["role"], phase: ScopedIntent["phase"] = "push-destination",
  expectedHome: ScopedHome = moving, op = "2"): ScopedIntent {
  const receiver = readScopedStoreIdentity(root.db);
  const sender = { storeKey: root.storeKey, machineId: phase === "pull-source" ? B : A, stream: phase === "pull-source" ? SB : SA };
  const returning = phase === "mark-moving" || phase === "pull-source";
  return { phase, role, moveId, expectedHome, sessionId: SESSION, hubMachine: A,
    sourceMachine: returning ? B : A, destinationMachine: returning ? A : B,
    planDigest: "1".repeat(64), operationId: op.repeat(64), cursor: readScopedCursor(root.db, sender, receiver) };
}
function exchange(intent: ScopedIntent, records: readonly RecordChange[], parents: readonly ScopedParent[] = [],
  homePrefix: readonly RecordChange[] = [], cut = records.at(-1)?.seq ?? intent.cursor.after) {
  const prefix = { home: intent.role === "home" || intent.role === "outward-global" ? scopedHomeDigest(homePrefix) : null, parents };
  return validateScopedFrame(encodeScopedFrame({ version: 1, schema: 15, intent, cut, count: records.length, prefix }, records, cap), intent, cap);
}
function admit(db: Db, effects = options.effects) {
  return { ...options, receiver: readScopedStoreIdentity(db), assertCurrent() {}, effects };
}
async function legacy(root: ReplicaFixture, changes: readonly Change[], after = 0, stream = SA): Promise<void> {
  applyBatch(root.db, await batch(root, changes, { after, stream, id: `${stream}-${after}` }), options);
}
function normalState(db: Db) {
  return { cursors: db.prepare("SELECT * FROM roam_cursors ORDER BY peer_machine, peer_stream").all(),
    receipts: db.prepare("SELECT * FROM roam_receipts ORDER BY peer_machine, batch_id").all() };
}
function worktreeState(db: Db) {
  return { normal: normalState(db),
    run_events: db.prepare("SELECT * FROM run_events ORDER BY uuid").all(),
    runs: db.prepare("SELECT * FROM runs ORDER BY id").all(),
    events: db.prepare("SELECT * FROM run_events ORDER BY uuid").all(),
    changes: db.prepare("SELECT * FROM roam_changes ORDER BY seq").all(),
    versions: db.prepare("SELECT * FROM roam_versions ORDER BY entity,row_key").all() };
}
function saved(db: Db, op: string): unknown { return readScopedReceipt(db, op); }
function disturbProjection(db: Db, sql: string): void {
  db.raw.transaction(() => {
    db.exec("UPDATE roam_meta SET importing = 1");
    db.exec(sql);
    db.exec("UPDATE roam_meta SET importing = 0");
  }).immediate();
}
function history(db: Db, ids: readonly string[]): unknown[] {
  const read = db.prepare(`SELECT change_id AS changeId, entity, row_key AS rowKey, op, writer_session AS writerSession,
    writer_epoch AS writerEpoch, schema_version AS schema, coalesce(wire_json, body_json) AS body,
    hlc_ms AS ms, hlc_count AS count, origin_machine AS machine, origin_stream AS stream FROM roam_changes WHERE change_id = ?`);
  return ids.map(id => {
    const row = read.get(id) as (Omit<Change, "body" | "clock"> & { body: string | null } & Change["clock"]) | undefined;
    if (!row) return null;
    const { ms, count, machine, stream, body, ...change } = row;
    return { ...change, clock: { ms, count, machine, stream }, body: body === null ? null : JSON.parse(body) };
  });
}
function withoutSeq({ seq: _seq, ...change }: RecordChange): Change { return change; }
const oldNote = note("old", 1, "obsolete", clock(1003));
const newNote = note("new", 10, "durable scoped note", clock(1010));
const removed = deleted(oldNote, clock(1011), "delete-old");
const baseSession = session(clock(1001));
const baseRun: Change = { entity: "runs", rowKey: "run", changeId: "put-run", op: "put", clock: clock(1002),
  writerSession: SESSION, writerEpoch: 1, schema: 15,
  body: { id: "run", session_id: SESSION, parent_run_id: null, agent: "fixture", role: null, name: null, status: "running",
    phase: null, model: null, task: null, thinking: null, started_at: 1, ended_at: null, step_count: 0, token_count: 0, result: null,
    child_mode: "print", origin_machine: A } };
const event: Change = { entity: "run_events", rowKey: "event", changeId: "put-event", op: "put", clock: clock(1012),
  writerSession: SESSION, writerEpoch: 1, schema: 15,
  body: { uuid: "event", session_id: SESSION, run_id: "run", ts: 1, type: "log", tool: null, summary: null, payload: null } };

async function worktree(run: Change = baseRun) {
  const root = replica("worktree", B);
  await legacy(root, [baseSession, run, oldNote, ...[2, 3, 4, 5].map(seq => note(`seed-${seq}`, seq, "baseline", clock(1002 + seq)))]);
  return { root, intent: intentFor(root, "worktree"), sessionProof: parent(record(1, baseSession)), runProof: parent(record(2, baseRun)) };
}
async function globalStore(returning = false) {
  const root = replica("global", B);
  const initial = envelope({ ...running, machineId: returning ? B : A, moveId: null, epoch: 1, updatedAt: 10 });
  const expected = returning ? { ...moving, machineId: B, destination: A } : moving;
  await legacy(root, [initial]);
  const intent = intentFor(root, returning ? "home" : "outward-global", returning ? "mark-moving" : "push-destination", expected);
  const transition = envelope(expected);
  return { root, intent, initial, transition, frame: exchange(intent, [record(2, transition)], [], [record(1, initial)]) };
}
function readHome(db: Db): unknown {
  return db.prepare("SELECT machine_id AS machineId, session_id AS sessionId, epoch, move_id AS moveId, updated_at AS updatedAt, state, destination FROM session_homes WHERE session_id = ?").get(SESSION);
}
function ledgerIds(db: Db): string[] { return db.prepare("SELECT change_id FROM roam_changes ORDER BY seq").pluck().all() as string[]; }

it("commits rows and receipt without changing normal sync state", async () => {
  const { root, intent, sessionProof } = await worktree();
  disturbProjection(root.db, "UPDATE runs SET pid=123, host_pid=456, pid_start_time='past', intercom_session='foreign' WHERE id='run'");
  const changedRun = { ...baseRun, changeId: "run-update", clock: clock(1012), body: { ...baseRun.body, status: "done" } };
  const delta = [record(8, newNote), record(10, removed), record(11, changedRun)];
  const value = exchange(intent, delta, [sessionProof]);
  const before = normalState(root.db);
  const admission = admit(root.db);
  const receipt = applyScopedExchange(root.db, value, admission);
  const file = root.db.raw.name;
  root.db.close();
  const db = openDb(file, { fileMustExist: true });
  try {
    expect(db.prepare("SELECT summary FROM run_events WHERE uuid = 'new'").pluck().get()).toBe("durable scoped note");
    expect(db.prepare("SELECT summary FROM run_events WHERE uuid = 'old'").get()).toBeUndefined();
    expect(db.prepare("SELECT change_id, deleted FROM roam_versions WHERE entity = 'run_events' AND row_key = 'old'").get())
      .toEqual({ change_id: removed.changeId, deleted: 1 });
    expect(history(db, delta.map(row => row.changeId))).toEqual(delta.map(withoutSeq));
    expect(db.prepare("SELECT pid, host_pid, pid_start_time, intercom_session, status FROM runs WHERE id = 'run'").get())
      .toEqual({ pid: null, host_pid: null, pid_start_time: null, intercom_session: null, status: "done" });
    expect(normalState(db).cursors).toEqual(before.cursors);
    expect(normalState(db).receipts).toEqual(before.receipts);
    const expected = { intent, receiver: admission.receiver, cut: 11, sha256: value.sha256 };
    expect(receipt).toEqual(expected);
    expect(saved(db, intent.operationId)).toEqual(expected);
    expect(() => assertScopedReadBack(db, value, admission)).not.toThrow();
    disturbProjection(db, "UPDATE run_events SET summary = 'different projection' WHERE uuid = 'new'");
    expect(() => assertScopedReadBack(db, value, admission)).toThrow();
  } finally { db.close(); }
});

it("receipts a scoped rewrite without replacing a local child event body", async () => {
  const { root, sessionProof } = await worktree();
  const original = { ...note("child-event", 1, "local summary", clock(1020)), body: {
    uuid: "child-event", run_id: null, session_id: SESSION, ts: 1, type: "child_transcript",
    tool: "local tool", summary: "local summary", payload: '{"version":1,"directory":"/private"}',
  } };
  await legacy(root, [original], 7);
  const intent = intentFor(root, "worktree");
  const rewritten = { ...original, changeId: "portable-child", clock: clock(1030), body: {
    ...original.body, tool: null, summary: null, payload: '{"version":1}',
  } };
  const value = exchange(intent, [record(9, rewritten)], [sessionProof]);
  const admission = admit(root.db);
  expect(() => applyScopedExchange(root.db, value, admission)).not.toThrow();
  expect(root.db.prepare("SELECT tool,summary,payload FROM run_events WHERE uuid='child-event'").get())
    .toEqual({ tool: "local tool", summary: "local summary", payload: '{"version":1,"directory":"/private"}' });
  expect(() => assertScopedReadBack(root.db, value, admission)).not.toThrow();
  disturbProjection(root.db, "UPDATE run_events SET payload='tampered' WHERE uuid='child-event'");
  expect(() => assertScopedReadBack(root.db, value, admission)).toThrow();
  disturbProjection(root.db, "UPDATE run_events SET payload='{\"version\":1,\"directory\":\"/private\"}' WHERE uuid='child-event'");
  disturbProjection(root.db, "UPDATE run_events SET ts=999 WHERE uuid='child-event'");
  expect(() => assertScopedReadBack(root.db, value, admission)).toThrow();
});

it("does not leave a receipt when a later row fails", async () => {
  const { root, intent, sessionProof } = await worktree();
  const delta = [record(8, newNote), record(11, removed)];
  const value = exchange(intent, delta, [sessionProof]);
  const before = worktreeState(root.db);
  const effects: ReplicaEffects = { ...options.effects, begin(db) {
    const actual = options.effects.begin(db);
    let rows = 0;
    return { winning(before, after, change) {
      actual.winning(before, after, change);
      if (++rows === 2) throw new Error("fixture second write fault");
    } };
  } };
  expect(() => applyScopedExchange(root.db, value, admit(root.db, effects))).toThrow("fixture second write fault");
  const file = root.db.raw.name;
  root.db.close();
  const db = openDb(file, { fileMustExist: true });
  try {
    expect(worktreeState(db)).toEqual(before);
    expect(readScopedReceipt(db, intent.operationId)).toBeNull();
    const admission = admit(db);
    const applied = applyScopedExchange(db, value, admission);
    const committed = worktreeState(db);
    expect(applyScopedExchange(db, value, admission)).toEqual(applied);
    expect(() => applyScopedExchange(db, exchange(intent, delta, [sessionProof], [], 12), admission)).toThrow(/receipt/);
    const different = exchange(intent, [record(8, { ...newNote, body: { ...newNote.body, summary: "changed bytes" } }), delta[1]], [sessionProof]);
    expect(() => applyScopedExchange(db, different, admission)).toThrow(/receipt/);
    expect(worktreeState(db)).toEqual(committed);
  } finally { db.close(); }
});

it("accepts same-stream cursor advance and rejects a lower cursor", async () => {
  for (const observed of ["ahead", "lower", "different stream"]) {
    const { root, intent, sessionProof } = await worktree();
    expect(intent.cursor.after).toBe(7);
    const value = exchange(intent, [record(8, newNote), record(11, removed)], [sessionProof]);
    if (observed === "ahead") await legacy(root, [newNote, note("nine", 11, "normal", clock(1011))], 7);
    else if (observed === "lower") root.db.prepare("UPDATE roam_cursors SET last_seq = 6 WHERE peer_machine = ? AND peer_stream = ?").run(A, SA);
    else root.db.prepare("UPDATE roam_cursors SET peer_stream = ?, last_seq = 9 WHERE peer_machine = ? AND peer_stream = ?").run(SB, A, SA);
    const before = worktreeState(root.db);
    const admission = admit(root.db);
    if (observed === "ahead") {
      expect(applyScopedExchange(root.db, value, admission).cut).toBe(11);
      expect(normalState(root.db).cursors).toEqual([{ peer_machine: A, peer_stream: SA, last_seq: 9 }]);
      expect(ledgerIds(root.db).filter(id => id === newNote.changeId)).toHaveLength(1);
      expect(ledgerIds(root.db)).toContain(removed.changeId);
    } else {
      expect(() => applyScopedExchange(root.db, value, admission)).toThrow(/cursor/);
      expect(worktreeState(root.db)).toEqual(before);
      expect(saved(root.db, intent.operationId)).toBeNull();
    }
  }
});

it("rejects a replaced store with the same stream and cursor", async () => {
  const { root, intent, sessionProof } = await worktree();
  const value = exchange(intent, [record(8, newNote)], [sessionProof]);
  const admission = admit(root.db);
  const before = worktreeState(root.db);
  const file = root.db.raw.name, original = `${file}.original`, replacement = `${file}.replacement`;
  root.db.close();
  copyFileSync(file, replacement);
  renameSync(file, original);
  renameSync(replacement, file);
  for (const name of [file, original]) {
    const db = openDb(name, { fileMustExist: true });
    try {
      expect(readScopedStoreIdentity(db).store).toEqual(admission.receiver.store);
      expect(normalState(db)).toEqual(before.normal);
      expect(() => applyScopedExchange(db, value, admission)).toThrow(/identity/);
      expect(saved(db, intent.operationId)).toBeNull();
      expect(worktreeState(db)).toEqual(before);
    } finally { db.close(); }
  }
});

it("rejects a covered cursor with a missing run dependency", async () => {
  for (const fault of ["none", "missing", "wrong-origin", "wrong-live-origin", "historic only", "tombstone with stale row", "omitted proof"]) {
    const wrongRun = { ...baseRun, changeId: "wrong-run", body: { ...baseRun.body, origin_machine: C } };
    const { root, intent, sessionProof, runProof } = await worktree(fault === "wrong-origin" ? wrongRun : baseRun);
    expect(intent.cursor.after).toBe(7);
    if (fault === "wrong-live-origin") disturbProjection(root.db, `
      CREATE TEMP TABLE saved_run AS SELECT * FROM runs WHERE id='run';
      DELETE FROM runs WHERE id='run';
      UPDATE saved_run SET origin_machine='${C}';
      INSERT INTO runs SELECT * FROM saved_run;
      DROP TABLE saved_run;
    `);
    if (fault === "wrong-live-origin") {
      expect(root.db.prepare("SELECT origin_machine FROM runs WHERE id='run'").pluck().get()).toBe(C);
      expect(history(root.db, [baseRun.changeId])).toEqual([baseRun]);
    }
    if (fault === "missing" || fault === "historic only") disturbProjection(root.db, "DELETE FROM runs WHERE id='run'");
    if (fault === "missing") root.db.exec("DELETE FROM roam_changes WHERE change_id='put-run'");
    if (fault === "tombstone with stale row") root.db.exec("UPDATE roam_versions SET deleted=1 WHERE entity='runs' AND row_key='run'");
    const value = exchange(intent, [record(8, event)], fault === "omitted proof" ? [sessionProof] : [sessionProof, runProof]);
    const before = worktreeState(root.db);
    const apply = () => applyScopedExchange(root.db, value, admit(root.db));
    if (fault === "none") {
      expect(apply().cut).toBe(8);
      expect(root.db.prepare("SELECT run_id FROM run_events WHERE uuid='event'").pluck().get()).toBe("run");
    } else {
      expect(apply, fault).toThrow(/parent/);
      expect(worktreeState(root.db)).toEqual(before);
      expect(saved(root.db, intent.operationId)).toBeNull();
    }
  }
});

it("rejects a home prefix that omits an older epoch", async () => {
  for (const fault of ["missing", "changed", "none"]) {
    const { root, intent, initial, transition, frame } = await globalStore();
    const before = readHome(root.db);
    if (fault === "missing") root.db.exec("DELETE FROM roam_changes WHERE change_id = 'epoch-1'");
    if (fault === "changed") root.db.exec("UPDATE roam_changes SET body_json=json_set(body_json,'$.updated_at',9) WHERE change_id = 'epoch-1'");
    if (fault !== "none") {
      expect(() => applyScopedExchange(root.db, frame, admit(root.db))).toThrow(/home prefix/);
      expect(readHome(root.db)).toEqual(before);
      expect(saved(root.db, intent.operationId)).toBeNull();
      continue;
    }
    applyScopedExchange(root.db, frame, admit(root.db));
    expect(readHome(root.db)).toEqual(moving);
    const finalIntent = intentFor(root, "home", "commit-home", running, "3");
    const final = envelope(running);
    const finalFrame = exchange(finalIntent, [record(2, transition), record(3, final)], [], [record(1, initial)]);
    applyScopedExchange(root.db, finalFrame, admit(root.db));
    expect(readHome(root.db)).toEqual(running);
    expect(ledgerIds(root.db)).toEqual(["epoch-1", "epoch-2", "epoch-3"]);
    expect(history(root.db, ledgerIds(root.db))).toEqual([initial, transition, final]);
  }
});

it("does not regress a newer home on delayed replay", async () => {
  const { root, intent, initial, transition, frame } = await globalStore(true);
  await legacy(root, [transition], 1);
  const admission = admit(root.db);
  expect(applyScopedExchange(root.db, frame, admission).cut).toBe(2);
  expect(readHome(root.db)).toEqual(intent.expectedHome);
  const restored = { ...running, updatedAt: 31 };
  await legacy(root, [envelope(restored)], 2);
  for (const withReceipt of [true, false]) {
    if (!withReceipt) root.db.prepare("DELETE FROM roam_scoped_receipts WHERE operation_id = ?").run(intent.operationId);
    expect(() => applyScopedExchange(root.db, frame, admission)).toThrow();
    expect(readHome(root.db)).toEqual(restored);
    expect(history(root.db, ledgerIds(root.db))).toEqual([initial, transition, envelope(restored)]);
  }
});

it("rolls back a delete targeting another session", async () => {
  for (const tombstone of [false, true]) {
    const { root, intent, sessionProof } = await worktree();
    const seed = note("foreign-key", 1, "other session", clock(1000, 0, A, SB));
    const foreign = { ...seed, writerSession: "unrelated", body: { ...seed.body, session_id: "unrelated" } };
    await legacy(root, tombstone ? [foreign, deleted(foreign, clock(1010, 0, A, SB), "foreign-tombstone")] : [foreign], 0, SB);
    const forgedDelete = record(9, { ...removed, rowKey: foreign.rowKey });
    const value = exchange(intent, [record(8, newNote), forgedDelete], [sessionProof]);
    const before = worktreeState(root.db);
    expect(() => applyScopedExchange(root.db, value, admit(root.db))).toThrow(/ownership/);
    expect(worktreeState(root.db)).toEqual(before);
    expect(saved(root.db, intent.operationId)).toBeNull();
  }
});

it("uses a relayed return row only as existing evidence", async () => {
  const root = replica("worktree", A);
  await legacy(root, [baseSession]);
  const intent = intentFor(root, "worktree", "pull-source", { ...moving, machineId: B, destination: A });
  const relayed = record(1, baseSession);
  const proof = parent(relayed, "delta");
  const admission = { ...admit(root.db), sessionHome: () => intent.expectedHome };
  const before = worktreeState(root.db);
  const bad = exchange(intent, [relayed, record(2, newNote)], [proof]);
  expect(() => applyScopedExchange(root.db, bad, admission)).toThrow(/relayed/);
  expect(worktreeState(root.db)).toEqual(before);
  expect(saved(root.db, intent.operationId)).toBeNull();
  const good = exchange(intent, [relayed], [proof]);
  expect(applyScopedExchange(root.db, good, admission).cut).toBe(1);
  expect(saved(root.db, intent.operationId)).not.toBeNull();
  expect(worktreeState(root.db)).toEqual(before);
});

it("keeps a peer deletion of unseen memory and accepts only a newer later version", async () => {
  const root = replica("repo", A);
  const original = memory("unseen", "Older note", clock(1000, 0, C, SA));
  const tombstone = deleted(original, clock(1001, 0, B, SB), "delete-unseen");
  applyBatch(root.db, await batch(root, [tombstone], { sender: B, stream: SB }), options);
  applyBatch(root.db, await batch(root, [original], { sender: C, stream: SA }), options);
  expect(root.db.prepare("SELECT content FROM memory WHERE uuid='unseen'").get()).toBeUndefined();
  expect(root.db.prepare("SELECT deleted FROM roam_versions WHERE entity='memory' AND row_key='unseen'").get()).toEqual({ deleted: 1 });
  const newer = memory("unseen", "Newer note", clock(1002, 0, C, SA), "put-newer");
  applyBatch(root.db, await batch(root, [newer], { sender: C, stream: SA, after: 1, id: "later" }), options);
  expect(root.db.prepare("SELECT content FROM memory WHERE uuid='unseen'").get()).toEqual({ content: "Newer note" });
});

const replayOriginal = memory("replayed", "Accepted memory", clock(1000, 0, B, SB));
const stagedOriginal = { ...replayOriginal, body: { ...replayOriginal.body, status: "staged" } };
const replayAlias = { ...replayOriginal, changeId: "memory-replay-v1:put-replayed" };
const memoryStatus = (db: Db) => db.prepare("SELECT status FROM memory WHERE uuid='replayed'").pluck().get();
const memoryExport = (root: ReplicaFixture, after: number) => exportBatch(root.db,
  { after, targetBytes: 16_384, batchId: `memory-${after}` }, { encode: (_entity, body) => body });

it("ties only proved repo starts", async () => {
  const start = { ...replayOriginal, changeId: "memory-replay-v1:repo-cut-v1:put-replayed" };
  for (const [first, second] of [[replayOriginal, start], [replayAlias, start], [start, replayOriginal], [start, replayAlias]]) {
    for (const historical of first === start ? [false] : [false, true]) {
      const root = replica("repo", B);
      await legacy(root, [first]);
      if (historical) root.db.prepare("UPDATE roam_changes SET schema_version=14 WHERE change_id=?").run(first.changeId);
      const before = root.db.prepare("SELECT * FROM roam_versions WHERE entity='memory'").all();
      await legacy(root, [second], 1);
      expect(memoryStatus(root.db)).toBe("active");
      expect(root.db.prepare("SELECT * FROM roam_versions WHERE entity='memory'").all()).toEqual(before);
      expect(ledgerIds(root.db)).toEqual([first.changeId, second.changeId]);
      const frame = exchange(intentFor(root, "outward-repo"), [record(3, second)]);
      const admission = admit(root.db);
      applyScopedExchange(root.db, frame, admission);
      expect(() => assertScopedReadBack(root.db, frame, admission)).not.toThrow();
    }
  }
  for (const [first, second] of [
    [replayOriginal, { ...start, body: { ...start.body, content: "different" } }],
    [replayOriginal, { ...start, changeId: "memory-replay-v1:repo-cut-v1:other" }],
    [{ ...replayOriginal, changeId: "repo-cut-v1:put-replayed" }, start],
    [replayOriginal, { ...start, changeId: "memory-replay-v1:repo-cut-v1:memory-replay-v1:put-replayed" }],
    [replayAlias, { ...start, changeId: "memory-replay-v1:repo-cut-v1:memory-replay-v1:put-replayed" }],
    [{ ...replayOriginal, changeId: "repo-cut-v1:put-replayed" },
      { ...start, changeId: "memory-replay-v1:repo-cut-v1:repo-cut-v1:put-replayed" }],
    [replayOriginal, { ...start, changeId: "memory-replay-v1:repo-cut-v1:" }],
  ] as const) {
    const root = replica("repo", C);
    await legacy(root, [first]);
    const incoming = await batch(root, [second], { after: 1, id: "near-miss" });
    expect(() => applyBatch(root.db, incoming, options)).toThrow(/Equal roaming clocks conflict/);
    expect(ledgerIds(root.db)).toEqual([first.changeId]);
  }
  const hub = replica("repo", A);
  const peerStart = { ...start, clock: clock(1000, 0, B, SB) };
  const forged = await batch(hub, [peerStart], { sender: B, stream: SB });
  expect(() => applyBatch(hub.db, forged, options)).toThrow(/repo|start|publication/i);
  expect(ledgerIds(hub.db)).toEqual([]);
  await legacy(hub, [peerStart]);
  expect(() => applyBatch(hub.db, forged, options)).not.toThrow();
  expect(ledgerIds(hub.db)).toEqual([peerStart.changeId]);
  const wrongOrigin = await batch(hub, [{ ...peerStart, clock: clock(1000, 0, B, SA) }], { sender: B, stream: SB, after: 1, id: "wrong-origin" });
  expect(() => applyBatch(hub.db, wrongOrigin, options)).toThrow(/repository memory start/);

  const global = replica("global", B);
  const { session_id: _session, ...globalBody } = replayOriginal.body!;
  const globalOriginal: Change = { ...replayOriginal, entity: "global_memory", changeId: "put-replayed",
    body: { ...globalBody, scope: "global" } };
  await legacy(global, [globalOriginal]);
  const wrongEntity = await batch(global, [{ ...globalOriginal, changeId: start.changeId }], { after: 1, id: "wrong-entity" });
  expect(() => applyBatch(global.db, wrongEntity, options)).toThrow(/Equal roaming clocks conflict/);

  const target = replica("repo", B);
  for (const id of ["active", "archived", "staged", "rejected", "removed"]) {
    target.db.prepare("INSERT INTO vector_map(owner_kind,owner_id,model,dim) VALUES ('memory',?,'fixture',1)").run(id);
    target.db.prepare("INSERT INTO memory_fts(uuid,content) VALUES (?,'stale')").run(id);
    target.db.prepare("INSERT INTO embed_queue(owner_kind,owner_id,text,enqueued_at,tries) VALUES ('memory',?,'stale',1,0)").run(id);
  }
  const statusRows = ["active", "archived", "staged", "rejected"].map(status => {
    const row = memory(status, `${status} content`, clock(1000, 0, A, SA));
    return { ...row, changeId: `memory-replay-v1:repo-cut-v1:put-${status}`,
      body: { ...row.body, status, link: "https://example.invalid" } };
  });
  const old = memory("removed", "stale", clock(999, 0, A, SA));
  const tombstone = { ...deleted(old, clock(1000, 0, A, SA), "delete-removed"),
    changeId: "memory-replay-v1:repo-cut-v1:delete-removed" };
  await legacy(target, [...statusRows, tombstone]);
  expect(target.db.prepare("SELECT uuid,status,link FROM memory ORDER BY uuid").all()).toEqual([
    { uuid: "active", status: "active", link: "https://example.invalid" },
    { uuid: "archived", status: "archived", link: "https://example.invalid" },
    { uuid: "rejected", status: "rejected", link: "https://example.invalid" },
    { uuid: "staged", status: "staged", link: "https://example.invalid" },
  ]);
  expect(target.db.prepare("SELECT uuid FROM memory_fts ORDER BY uuid").pluck().all()).toEqual(["active"]);
  expect(target.db.prepare("SELECT owner_id FROM embed_queue WHERE owner_kind='memory' ORDER BY owner_id").pluck().all()).toEqual(["active", "staged"]);
  expect(target.db.prepare("SELECT owner_id FROM vector_map").all()).toEqual([]);
  const queue = target.db.prepare("SELECT * FROM embed_queue ORDER BY owner_id").all();
  const active = { ...statusRows[0], changeId: "put-active" };
  await legacy(target, [active], 5);
  expect(target.db.prepare("SELECT * FROM embed_queue ORDER BY owner_id").all()).toEqual(queue);
  expect(target.db.prepare("SELECT uuid FROM memory_fts ORDER BY uuid").pluck().all()).toEqual(["active"]);
  await legacy(target, [old], 6);
  expect(target.db.prepare("SELECT uuid FROM memory WHERE uuid='removed'").get()).toBeUndefined();
  expect(target.db.prepare("SELECT deleted FROM roam_versions WHERE entity='memory' AND row_key='removed'").pluck().get()).toBe(1);
});

it.each(["exact", "older", "historical"])("receipts the %s replay without republishing it from the hub", async kind => {
  const root = replica("repo", A);
  await legacy(root, [replayOriginal]);
  const newer = memory("replayed", "A newer edit", clock(1001), "newer-edit");
  if (kind === "older") await legacy(root, [newer], 1);
  const before = (await memoryExport(root, 0)).header.through;
  if (kind === "historical") root.db.exec("UPDATE roam_changes SET schema_version=14");
  const incoming = await batch(root, [replayAlias], { sender: B, stream: SB });
  expect(applyBatch(root.db, incoming, options).through).toBe(1);
  expect(ledgerIds(root.db)).toEqual(kind !== "older" ? ["put-replayed"] : ["put-replayed", "newer-edit"]);
  expect((await memoryExport(root, before)).header.count).toBe(0);
});

it("finishes enqueue when one replay already arrived from the hub", async () => {
  const root = replica("repo", B);
  const other = memory("other", "Also accepted", clock(1001, 0, B, SB));
  await legacy(root, [replayOriginal, other, replayAlias]);
  const { stream } = readScopedStoreIdentity(root.db).store;
  expect(readLocal(root.db, "memory-replay-v1", stream)).toBeUndefined();
  enqueueMemoryReplay(root.db, 2);
  expect(readLocal(root.db, "memory-replay-v1", stream)).toBe(true);
  enqueueMemoryReplay(root.db, 2);
  expect(ledgerIds(root.db)).toEqual(["put-replayed", "put-other", "memory-replay-v1:put-replayed", "memory-replay-v1:put-other"]);
  expect((await memoryExport(root, 2)).header).toMatchObject({ count: 2, through: 4 });
});

it("repairs a stored staged envelope when the box resends the original in normal sync", async () => {
  const root = replica("repo", A);
  applyBatch(root.db, await batch(root, [stagedOriginal], { sender: B, stream: SB }), options);
  const incoming = await batch(root, [replayOriginal], { sender: B, stream: SB, after: 1, id: "resend" });
  const receipt = applyBatch(root.db, incoming, options);
  expect(memoryStatus(root.db)).toBe("active");
  expect(ledgerIds(root.db)).toEqual(["put-replayed", "memory-replay-v1:put-replayed"]);
  expect(applyBatch(root.db, incoming, options)).toMatchObject({ through: receipt.through, sha256: receipt.sha256 });
  expect(ledgerIds(root.db)).toEqual(["put-replayed", "memory-replay-v1:put-replayed"]);
  expect((await memoryExport(root, 1)).memoryReplay).toBe(true);
});

it("proves a repaired staged envelope in a session move without advancing normal sync", async () => {
  const root = replica("repo", B);
  const author = clock(1000, 0, C, SB);
  await legacy(root, [{ ...stagedOriginal, clock: author }]);
  const before = normalState(root.db);
  const value = exchange(intentFor(root, "outward-repo"), [record(2, { ...replayOriginal, clock: author })]);
  const admission = admit(root.db);
  const receipt = applyScopedExchange(root.db, value, admission);
  expect(receipt.cut).toBe(2);
  expect(memoryStatus(root.db)).toBe("active");
  expect(ledgerIds(root.db)).toEqual(["put-replayed", "memory-replay-v1:put-replayed"]);
  expect(normalState(root.db)).toEqual(before);
  expect(applyScopedExchange(root.db, value, admission)).toEqual(receipt);
});

it("records the original arriving after a replay without replacing the active winner", async () => {
  const root = replica("repo", C);
  await legacy(root, [replayAlias]);
  await legacy(root, [replayOriginal], 1);
  expect(memoryStatus(root.db)).toBe("active");
  expect(ledgerIds(root.db)).toEqual(["memory-replay-v1:put-replayed", "put-replayed"]);
  expect(root.db.prepare("SELECT change_id FROM roam_versions WHERE row_key='replayed'").pluck().get())
    .toBe("memory-replay-v1:put-replayed");
});

it("rejects a staged resend from the box without advancing its cursor", async () => {
  const root = replica("repo", A);
  applyBatch(root.db, await batch(root, [replayOriginal], { sender: B, stream: SB }), options);
  const before = normalState(root.db);
  const incoming = await batch(root, [stagedOriginal], { sender: B, stream: SB, after: 1, id: "staged-resend" });
  expect(() => applyBatch(root.db, incoming, options)).toThrow(/different envelope/);
  expect(normalState(root.db)).toEqual(before);
  expect(memoryStatus(root.db)).toBe("active");
});

const archive = process.env.ROAM_V14_SOURCE;
it("the archived schema 14 opener refuses a current receipted store", async () => {
  verifyV14Archive(archive, "ROAM_V14_SOURCE", 86, "625fc49d7c362db15208b14ebe7579c4001efa10ec748bdae53306cb55d014a6");
  accessSync(join(archive!, "packages/db-core/src/registry.ts"), constants.R_OK);
  accessSync(join(archive!, "packages/db-core/src/roam/layout.ts"), constants.R_OK);
  const global = await globalStore();
  const tree = await worktree();
  const repo = replica("repo", B);
  const repoIntent = intentFor(repo, "outward-repo");
  global.root.db.exec("INSERT INTO global_memory(uuid,category,content,scope,status,source,created_at) VALUES ('ordinary','insight','ordinary global','global','active','user',1)");
  repo.db.exec("INSERT INTO memory(uuid,category,content,status,source,created_at) VALUES ('ordinary','insight','ordinary repo','active','user',1)");
  const fixtures = [
    { scope: "global", root: global.root, value: global.frame, known: "ordinary global" },
    { scope: "repo", root: repo, value: exchange(repoIntent, [record(1, memory("received", "scoped row"))]), known: "ordinary repo" },
    { scope: "worktree", root: tree.root, value: exchange(tree.intent, [record(8, newNote)], [tree.sessionProof]), known: "portable" },
  ];
  const fixture = fileURLToPath(new URL("./fixtures/roam-v14-open.mjs", import.meta.url));
  for (const { scope, root, value } of fixtures) {
    const op = value.header.intent.operationId;
    const applied = applyScopedExchange(root.db, value, admit(root.db));
    expect(readScopedReceipt(root.db, op), `${scope}: real receipt needed before old open`).not.toBeNull();
    const file = root.db.raw.name;
    root.db.close();
    const openOld = (dbFile: string) => spawnSync(process.execPath, [fixture, archive!, dbFile, scope, root.root], { encoding: "utf8" });
    const old = openOld(file);
    expect(old.status).toBe(1);
    expect(old.stderr).toContain("Cannot open future core schema 15");
    const reopen = openDb(file, { fileMustExist: true });
    try { expect(readScopedReceipt(reopen, op)).toEqual(applied); } finally { reopen.close(); }
  }
});
