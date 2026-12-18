import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { openDb, type Db } from "../db";
import { GLOBAL_SCHEMA, WORKTREE_SCHEMA_V15 } from "../schema";
import { scratchDbPath } from "../testutil";
import { addRoamSchemaV15 } from "../roam/schema";
import { encodeScopedFrame, validateScopedFrame, type ValidatedScopedExchange } from "../roam/scoped-codec";
import { portableEnvelope, proveCommittedScopedClosure, proveScopedPrefix, readScopedCursor, readScopedStoreIdentity, scopedChangeDigest, scopedHomeDigest, scopedRunRoots, type ScopedLedgerRow } from "../roam/scoped-prefix";
import { readScopedReceipt, writeScopedReceipt } from "../roam/scoped-receipts";
import type { ScopedIntent, ScopedParent, ScopedPrefix } from "../roam/scoped-types";
import type { RecordChange } from "../roam/types";

const a = "11111111-1111-4111-8111-111111111111", b = "22222222-2222-4222-8222-222222222222";
const stream = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const project = "worktree:example:main", sessionId = 'owner/"α', moveId = `v0-${stream}`;
const cap = 262144;
const sender = { storeKey: project, machineId: a, stream } as const;
const clock = { ms: 100, count: 0, machine: a, stream };
const owner = { schema: 15, op: "put", writerSession: sessionId, writerEpoch: 1, clock } as const;
const session: RecordChange = { ...owner, entity: "sessions", rowKey: sessionId, seq: 1, changeId: "session",
  body: { id: sessionId, parent_session_id: null, name: null, reason: null, started_at: 1, ended_at: null, summary: null, origin_machine: a } };
function run(id: string, ancestor: string | null, seq: number): RecordChange {
  return { ...owner, entity: "runs", rowKey: id, changeId: `run-${id}`, seq,
    body: { id, session_id: sessionId, parent_run_id: ancestor, agent: "worker", role: null, name: null, status: "running",
      phase: null, model: null, task: null, thinking: null, started_at: 1, ended_at: null, step_count: 0, token_count: 0,
      result: null, child_mode: "print", origin_machine: a } };
}
const assignment = { ...owner, entity: "ledger_assignments", rowKey: "binding", changeId: "assign", seq: 4,
  body: { id: "binding", work_id: "work", step_id: "step", run_id: "child", stage_id: null, generation: 1,
    worker_name: "worker", assigned_at: "2026-12-01T00:00:00.000Z", ended_at: null } } satisfies RecordChange;

function store(scope: "worktree" | "global" = "worktree") {
  const root = mkdtempSync(join(dirname(scratchDbPath("ledger-prefix")), "ledger-prefix-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const db = openDb(join(root, "receiver.db"));
  onTestFinished(() => db.close());
  db.exec(scope === "global" ? GLOBAL_SCHEMA : WORKTREE_SCHEMA_V15);
  addRoamSchemaV15(db, scope, b);
  db.exec("PRAGMA user_version = 15");
  db.prepare("UPDATE roam_meta SET store_key=?").run(scope === "global" ? "global" : project);
  return db;
}

function intentFor(db: Db, after: number, role: "worktree" | "outward-global" = "worktree"): ScopedIntent {
  const receiver = readScopedStoreIdentity(db);
  return { phase: "push-destination", role, planDigest: "1".repeat(64), operationId: "2".repeat(64), sessionId, moveId,
    expectedHome: { sessionId, moveId, machineId: a, epoch: 2, updatedAt: 2, state: "moving", destination: b },
    hubMachine: a, sourceMachine: a, destinationMachine: b,
    cursor: { sender: { ...sender, storeKey: receiver.store.storeKey }, receiver, after } };
}
function exchange(intent: ScopedIntent, records: RecordChange[], prefix: ScopedPrefix) {
  const header = { version: 1, schema: 15, intent, cut: records.at(-1)?.seq ?? intent.cursor.after, count: records.length, prefix } as const;
  return validateScopedFrame(encodeScopedFrame(header, records, cap), intent, cap);
}
function parent(record: RecordChange, evidence: ScopedParent["evidence"] = "prefix"): ScopedParent {
  if (record.entity !== "sessions" && record.entity !== "runs") throw new Error("Expected a scoped parent");
  return { entity: record.entity, rowKey: record.rowKey, originMachine: a, changeId: record.changeId,
    sha256: scopedChangeDigest(record), evidence };
}
function persist(db: Db, record: RecordChange) {
  db.prepare(`INSERT INTO roam_changes(change_id,entity,row_key,op,hlc_ms,hlc_count,origin_machine,origin_stream,
    writer_session,writer_epoch,schema_version,body_json) VALUES (?,?,?,'put',100,0,?,?,?,?,15,?)`)
    .run(record.changeId, record.entity, record.rowKey, a, stream, record.writerSession, record.writerEpoch, JSON.stringify(record.body));
  db.prepare("INSERT INTO roam_versions VALUES (?,?,?,100,0,?,?,0)").run(record.entity, record.rowKey, record.changeId, a, stream);
  if (record.entity === "sessions") db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES (?,1,?)").run(sessionId, a);
  if (record.entity === "runs") db.prepare(`INSERT INTO runs(id,session_id,parent_run_id,agent,status,origin_machine)
    VALUES (?,?,?,'worker','running',?)`).run(record.rowKey, sessionId, record.body?.parent_run_id, a);
}

it("reads only the current store and binds the cursor to its file instance and peer stream", () => {
  const db = store();
  expect(db.prepare("SELECT name FROM sqlite_schema WHERE name IN ('todos','todos_fts')").all()).toEqual([]);
  const receiver = readScopedStoreIdentity(db);
  db.prepare("INSERT INTO roam_cursors VALUES (?,?,7)").run(a, stream);
  expect(readScopedCursor(db, sender, receiver)).toEqual({ sender, receiver, after: 7 });
  expect(() => readScopedCursor(db, sender, { ...receiver, instance: "0".repeat(64) })).toThrow();
  db.exec("PRAGMA user_version = 14");
  expect(() => readScopedStoreIdentity(db)).toThrow();
});

it("requires the assignment's live run until a winning tombstone removes the binding", () => {
  const deleted = { ...assignment, seq: 5, changeId: "end", clock: { ...clock, ms: 101 }, op: "delete", body: null } as const;
  expect(scopedRunRoots([assignment])).toEqual(new Set(["child"]));
  expect(scopedRunRoots([assignment, deleted])).toEqual(new Set());
  expect(scopedRunRoots([assignment, { ...deleted, clock: { ...clock, ms: 99 } }])).toEqual(new Set(["child"]));
});

it("proves the exact assignment run and ancestors across stored prefix, delta and committed replay", () => {
  const db = store(), intent = intentFor(db, 2);
  const root = run("root", null, 2), child = run("child", "root", 3);
  persist(db, session);
  persist(db, root);
  const parents = [parent(session), parent(child, "delta"), parent(root)];
  const make = (proofs: ScopedParent[]) => exchange(intent, [child, assignment], { home: null, parents: proofs });
  const frame = make(parents);
  proveScopedPrefix(db, frame);
  expect(() => proveScopedPrefix(db, make(parents.slice(0, 2)))).toThrow(/parent/);
  expect(() => proveScopedPrefix(db, make([parent(session), parent(root)]))).toThrow(/parent/);
  expect(() => proveCommittedScopedClosure(db, frame)).toThrow(/parent/);
  persist(db, child);
  proveCommittedScopedClosure(db, frame);
  db.exec("UPDATE runs SET session_id='another' WHERE id='child'");
  expect(() => proveCommittedScopedClosure(db, frame)).toThrow(/parent/);
});

it("accepts historical parent rows with a matching historical digest", () => {
  const db = store(), intent = intentFor(db, 1);
  persist(db, session);
  db.exec("UPDATE roam_changes SET schema_version=14");
  const historical = { ...session, schema: 14 } as const;
  const frame = exchange(intent, [], { home: null, parents: [{ ...parent(session), sha256: scopedChangeDigest(historical) }] });
  proveScopedPrefix(db, frame);
});

it("decodes exact portable Ledger projections without relabelling historical records", () => {
  const row: ScopedLedgerRow = { seq: 4, change_id: "assign", entity: "ledger_assignments", row_key: "binding", op: "put",
    hlc_ms: 100, hlc_count: 0, origin_machine: a, origin_stream: stream, writer_session: sessionId, writer_epoch: 1,
    schema_version: 15, portable_json: JSON.stringify(assignment.body) };
  expect(portableEnvelope(row, project)).toEqual(assignment);
  expect(() => portableEnvelope({ ...row, schema_version: 14 }, project)).toThrow();
  expect(() => portableEnvelope({ ...row, row_key: "other" }, project)).toThrow();
  expect(() => portableEnvelope({ ...row, entity: "runs" }, project)).toThrow();
});

it("checks the home prefix, exact suffix and durable home without upgrading five-column projections", () => {
  const db = store("global"), intent = intentFor(db, 1, "outward-global");
  const base = { session_id: sessionId, machine_id: a, epoch: 1, move_id: null, updated_at: 1 };
  const first = { schema: 15, entity: "session_homes", rowKey: sessionId, seq: 1, changeId: "initial", op: "put",
    clock, writerSession: null, writerEpoch: null, body: { ...base, state: null, destination: null } } as const;
  const last = { ...first, seq: 2, changeId: "moving", body: { ...base, epoch: 2, move_id: moveId, updated_at: 2,
    state: "moving", destination: b } };
  expect(scopedHomeDigest([{ ...first, schema: 14 }, last]).count).toBe(2);
  persist(db, first);
  const frame = exchange(intent, [last], { home: scopedHomeDigest([first]), parents: [] });
  proveScopedPrefix(db, frame);
  expect(() => proveCommittedScopedClosure(db, frame)).toThrow(/suffix/);
  db.exec("DELETE FROM roam_versions");
  persist(db, last);
  db.prepare("INSERT INTO session_homes VALUES (?,?,2,?,2,'moving',?)").run(sessionId, a, moveId, b);
  proveCommittedScopedClosure(db, frame);
  db.exec("UPDATE session_homes SET updated_at=3");
  expect(() => proveCommittedScopedClosure(db, frame)).toThrow(/durable home/);
  db.prepare("UPDATE roam_changes SET wire_json=? WHERE seq=1").run(JSON.stringify(base));
  expect(() => proveScopedPrefix(db, frame)).toThrow();
});

it("keeps a single transactional receipt bound to the receiver and versioned frame, even without records", () => {
  const db = store(), intent = intentFor(db, 1), receiver = readScopedStoreIdentity(db);
  const prefix = { home: null, parents: [parent(session)] };
  const frame = exchange(intent, [], prefix);
  const receipt = { intent, receiver, cut: 1, sha256: frame.sha256 };
  expect(() => writeScopedReceipt(db, receipt)).toThrow(/transaction/);
  expect(db.transaction(() => { writeScopedReceipt(db, receipt); throw new Error("rollback"); })).toThrow(/rollback/);
  expect(readScopedReceipt(db, intent.operationId)).toBeNull();
  db.transaction(() => writeScopedReceipt(db, receipt))();
  expect(() => db.transaction(() => writeScopedReceipt(db, { ...receipt, sha256: "0".repeat(64) }))()).toThrow();
  expect(readScopedReceipt(db, intent.operationId)).toEqual(receipt);
});

it("accepts a later local parent winner only with the same ownership", () => {
  const db = store(), intent = intentFor(db, 1);
  persist(db, session);
  const frame = exchange(intent, [], { home: null, parents: [parent(session)] });
  db.exec(`INSERT INTO roam_changes(change_id,entity,row_key,op,hlc_ms,hlc_count,origin_machine,origin_stream,
    writer_session,writer_epoch,schema_version,body_json)
    SELECT 'later',entity,row_key,op,101,hlc_count,origin_machine,origin_stream,writer_session,writer_epoch,schema_version,
      json_set(body_json,'$.name','new') FROM roam_changes WHERE change_id='session';
    UPDATE roam_versions SET change_id='later',hlc_ms=101;
    UPDATE sessions SET name='new'`);
  proveCommittedScopedClosure(db, frame);
  db.exec("UPDATE roam_changes SET schema_version=14 WHERE change_id='later'");
  proveCommittedScopedClosure(db, frame);
  db.exec("UPDATE roam_changes SET schema_version=15,writer_session='other' WHERE change_id='later'");
  expect(() => proveScopedPrefix(db, frame)).toThrow();
});

it("requires a live run proof for a late result when its assignment was delivered earlier", () => {
  const db = store(), intent = intentFor(db, 4);
  const child = run("child", null, 2);
  persist(db, session);
  persist(db, child);
  const binding = { id: "binding", workId: "work", stepId: "step", runId: "child", stageId: "single", generation: 1, workerName: "worker" };
  const result = { ...owner, entity: "ledger_events", rowKey: "fact", seq: 5, changeId: "result", body: {
    id: "fact", project, session_id: sessionId, work_id: "work", step_id: "step", revision: 2, owner_revision: 3, actor: "worker",
    source_event_id: "run-event:result", late: 1, time: assignment.body.assigned_at, phase: "result", decision: "Done", reason: "Ended",
    evidence: "[]", result: "done", step_facts: "", change_json: JSON.stringify({ assignment: binding, result: "done" }),
  } } satisfies RecordChange;
  const make = (parents: ScopedParent[]) => exchange(intent, [result], { home: null, parents });
  const missing = make([parent(session)]);
  expect(() => proveScopedPrefix(db, missing)).toThrow(/parent/);
  proveScopedPrefix(db, make([parent(session), parent(child)]));
});

it("refuses mixed schemas when collecting run dependencies", () => {
  const historical = { ...session, schema: 14 } as const;
  expect(() => scopedRunRoots([historical, assignment] as unknown as RecordChange[])).toThrow();
});
