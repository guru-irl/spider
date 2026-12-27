import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { openDb } from "../db";
import { installLedgerSchema } from "../ledger-schema";
import { installLedgerPublicationSchema } from "../ledger-publication-schema";
import { installLedgerReviewSchema } from "../ledger-review-schema";
import { installLedgerSnapshotSchema } from "../ledger-snapshot-schema";
import { WORKTREE_SCHEMA_V15 } from "../schema";
import { scratchDbPath } from "../testutil";
import { assertStoredRecord, batchRecord, batchRecordValidator, HARD_BATCH_BYTES, validateBatch, writePrivateBatch } from "../roam/codec";
import { GENERATED_V15_TRIGGERS } from "../roam/generate";
import { LEDGER_ENTITIES, type LedgerEntity } from "../roam/ledger-descriptors";
import { addRoamSchemaV15 } from "../roam/schema";
import { encodeScopedFrame, validateScopedFrame } from "../roam/scoped-codec";
import type { ScopedIntent } from "../roam/scoped-types";
import type { RecordChange } from "../roam/types";
import { commitChange } from "../../../ledger/src/store";

const project = "worktree:example:main";
const session = 'owner/"α';
const machine = "00000000-0000-4000-8000-000000000001";
const destination = "00000000-0000-4000-8000-000000000002";
const stream = "00000000-0000-4000-8000-000000000003";
const moveId = `v0-${stream}`;
const digest = "a".repeat(64);
const time = "2026-12-01T12:00:00.000Z";
const intent: ScopedIntent = {
  phase: "push-destination", role: "worktree", planDigest: digest, operationId: digest, sessionId: session, moveId,
  expectedHome: { sessionId: session, machineId: machine, epoch: 7, moveId, updatedAt: 1, state: "moving", destination },
  hubMachine: machine, sourceMachine: machine, destinationMachine: destination,
  cursor: { sender: { storeKey: project, machineId: machine, stream }, after: 0,
    receiver: { kind: "present", store: { storeKey: project, machineId: destination, stream }, instance: digest } },
};
const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const header = (count: number) => ({ protocol: 1, schema: 15, batchId: "batch", senderMachine: machine,
  senderStream: stream, storeKey: project, after: 0, through: count, count } as const);
const scoped = (count: number) => ({ version: 1, schema: 15, intent, cut: count, count, prefix: { home: null, parents: [] } } as const);
const expected = { storeKey: project, senderMachine: machine, senderStream: stream, now: Number.MAX_SAFE_INTEGER } as const;

function directory(): string {
  const root = mkdtempSync(join(dirname(scratchDbPath("ledger-codec")), "ledger-codec-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function captured(): RecordChange[] {
  const db = openDb(join(directory(), "source.db"));
  try {
    db.exec(WORKTREE_SCHEMA_V15);
    addRoamSchemaV15(db, "worktree", machine);
    installLedgerSchema(db);
    installLedgerReviewSchema(db);
    installLedgerSnapshotSchema(db);
    installLedgerPublicationSchema(db);
    for (const trigger of GENERATED_V15_TRIGGERS.worktree) db.exec(trigger.sql);
    expect(db.prepare(`SELECT type, name, tbl_name FROM sqlite_schema
      WHERE lower(name) LIKE '%todos%' OR lower(tbl_name) LIKE '%todos%'
         OR lower(coalesce(sql, '')) LIKE '%todos%' ORDER BY type, name`).all()).toEqual([]);
    db.transaction(() => {
      db.prepare("UPDATE roam_meta SET store_key=?,stream_id=?,capture_enabled=1").run(project, stream);
      db.prepare("INSERT INTO roam_sessions(session_id,epoch,state) VALUES (?,7,'active')").run(session);
      db.exec(`
        INSERT INTO sessions(id,started_at,origin_machine) VALUES ('${session}',1,'${machine}');
        INSERT INTO ledger_owners VALUES ('${project}','${session}',2,2);
        INSERT INTO ledger_work(id,project,session_id,display_number,goal,normalized_goal,done_when,state,next,
          revision,owner_revision,created_at,updated_at) VALUES ('w','${project}','${session}',1,'Ship','Ship','Done','next','Test',1,1,'${time}','${time}');
        INSERT INTO ledger_steps VALUES ('s','w',0,'verify','pending',NULL,NULL);
        INSERT INTO ledger_assignments VALUES ('a','w','s','run','step-1',1,'worker','${time}',NULL);
        INSERT INTO ledger_events VALUES ('e','${project}','${session}','w',NULL,1,1,'${session}','parent:op',0,'${time}','add',
          'Ship','','[]','next','','{"command":{"op":"add","operationId":"op","goal":"Ship","doneWhen":"Done","next":"Test"}}');
        INSERT INTO ledger_references VALUES ('r','w','e','dependency','link','destination','label',NULL,'other','reply');
        INSERT INTO ledger_operations VALUES ('${project}','${session}','op/"','${digest}',
          '{"id":"w","displayNumber":1,"revision":1,"ownerRevision":1}','{"kind":"add"}');
        INSERT INTO ledger_reviews VALUES ('${project}','${session}','x/y','uuid:z','${digest}',0,'${digest}',1,2,'start','${digest}',
          '${time}','pending-review','why',NULL);
        INSERT INTO ledger_pending VALUES ('${project}','${session}','group',1,2,1,NULL);
        INSERT INTO ledger_report_causes VALUES ('${project}','${session}','cause/1','group');
        INSERT INTO ledger_publications VALUES ('pub','${project}','${session}',1,'old',1,'${time}','Released',1,0,NULL);
        INSERT INTO ledger_report_sections VALUES ('pub',0,'overview','{"kind":"overview","text":"Released","version":1,
          "publishedAt":"${time}","coveredRevision":1,"unresolvedReviewCount":1,"pausedCount":0,"corrects":null}');
        INSERT INTO ledger_notice_intents VALUES ('pub',NULL);
      `);
      for (const table of [...LEDGER_ENTITIES].reverse()) db.exec(`DELETE FROM ${table}`);
    })();
    return db.prepare(`SELECT seq,change_id AS changeId,entity,row_key AS rowKey,op,writer_session AS writerSession,
      writer_epoch AS writerEpoch,schema_version AS schema,body_json,
      json_object('ms',hlc_ms,'count',hlc_count,'machine',origin_machine,'stream',origin_stream) AS clock_json
      FROM roam_changes ORDER BY seq`).all().map(raw => {
      const { clock_json, body_json, ...row } = raw as Record<string, string>;
      return { ...row, body: body_json === null ? null : JSON.parse(body_json), clock: JSON.parse(clock_json) } as RecordChange;
    });
  } finally { db.close(); }
}

function frame(head: unknown, ...rows: unknown[]) {
  const bytes = Buffer.from([head, ...rows].map(row => JSON.stringify(row)).join("\n") + "\n");
  return { bytes, byteLength: bytes.length, sha256: hash(bytes) };
}

it("round trips a mixed v15 stream with every generated Ledger put and tombstone", async () => {
  const rows = captured();
  expect(rows.map(r => r.entity)).toEqual(["sessions", ...LEDGER_ENTITIES, ...[...LEDGER_ENTITIES].reverse()]);
  const head = header(rows.length);
  const { bytes, ...manifest } = frame(head, ...rows);
  const artifact = { ...manifest, file: writePrivateBatch(directory(), bytes), header: head };
  const checked = await validateBatch(artifact, expected);
  expect(checked.header).toEqual(head);
  const reader = batchRecordValidator(checked.header, expected);
  expect(rows.map(row => reader.read(JSON.stringify(row)))).toEqual(rows);
  reader.finish();
  const encoded = encodeScopedFrame(scoped(rows.length), rows, HARD_BATCH_BYTES);
  expect(validateScopedFrame(encoded, intent, HARD_BATCH_BYTES).records).toEqual(rows);
  await expect(validateBatch({ ...artifact, byteLength: HARD_BATCH_BYTES + 1 }, expected)).rejects.toThrow(/size/);
});

const key = JSON.stringify([project, session]);
const owner = { seq: 1, changeId: "first", op: "put", entity: "ledger_owners", rowKey: key, writerSession: session,
  writerEpoch: 7, schema: 15, clock: { ms: 1, count: 0, machine, stream },
  body: { project, session_id: session, roam_key: key, revision: 1, next_number: 2 } } as const;

function reject(row: unknown): void {
  expect(() => batchRecord(row, project)).toThrow();
  expect(() => validateScopedFrame(frame(scoped(1), row), intent, HARD_BATCH_BYTES)).toThrow();
}

it("accepts a newly stored Ledger receipt without adding fields to the roaming format", () => {
  const db = openDb(join(directory(), "receipt.db"));
  let stored: string;
  try {
    db.exec(WORKTREE_SCHEMA_V15);
    addRoamSchemaV15(db, "worktree", machine);
    installLedgerSchema(db);
    db.prepare("UPDATE roam_meta SET store_key=?").run(project);
    db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES (?,1,?)").run(session, machine);
    commitChange(db, { project, sessionId: session }, { op: "add", operationId: "create", goal: "Ship the catalog",
      doneWhen: "Done", next: "Run checks", steps: ["Verify checkout"] });
    stored = db.prepare("SELECT receipt_json FROM ledger_operations WHERE operation_id='create'").pluck().get() as string;
  } finally { db.close(); }
  expect(Object.keys(JSON.parse(stored)).sort()).toEqual(["displayNumber", "id", "ownerRevision", "revision"]);
  const original = captured().find(row => row.entity === "ledger_operations" && row.op === "put")!;
  const row = { ...original, seq: 1, body: { ...original.body!, receipt_json: stored } };
  expect(batchRecord(row, project)).toEqual(row);
  expect(validateScopedFrame(frame(scoped(1), row), intent, HARD_BATCH_BYTES).records).toEqual([row]);
});

it("requires the current schema in both headers and rows", () => {
  expect(batchRecord(owner, project)).toEqual(owner);
  expect(() => batchRecord({ ...owner, schema: 14 }, project)).toThrow();
  const legacy = { ...owner, schema: 14, entity: "sessions", rowKey: session, op: "delete", body: null };
  expect(() => batchRecord(legacy, project)).toThrow();
  const historical = frame({ ...scoped(1), schema: 14 }, legacy);
  expect(() => validateScopedFrame(historical, intent, HARD_BATCH_BYTES)).toThrow();
  reject(legacy);
  reject({ ...owner, schema: 14 });
  reject({ ...owner, schema: 16 });
  expect(() => validateScopedFrame(frame({ ...scoped(1), schema: 14 }, owner), intent, HARD_BATCH_BYTES)).toThrow();
  expect(() => batchRecord(owner, "repo:example")).toThrow();
  expect(() => batchRecord(owner, "global")).toThrow();
  expect(() => batchRecord(owner, "worktree:else:main")).toThrow();
  for (const patch of [{ writerSession: "someone" }, { writerEpoch: 0 }, { writerEpoch: null }, { writerEpoch: 1.1 },
    { entity: "ledger_snapshot_leases" }, { op: "delete" }, { body: null }, { clock: { ...owner.clock, stream: "bad" } }]) reject({ ...owner, ...patch });
});

it("checks the advertised batch identity and keeps historical home normalization on v14", () => {
  const home = { ...owner, entity: "session_homes", writerSession: null, writerEpoch: null, rowKey: session,
    body: { session_id: session, machine_id: machine, epoch: 1, move_id: null, updated_at: 1 } };
  const historical = { ...home, schema: 14 };
  assertStoredRecord(historical, "global");
  expect(historical).toMatchObject({ body: { state: null, destination: null } });
  expect(() => batchRecord(home, "global")).toThrow();
  expect(() => batchRecordValidator(header(1), { ...expected, storeKey: "worktree:other:main" })).toThrow();
  expect(() => batchRecordValidator(header(1), { ...expected, senderMachine: destination })).toThrow();
  expect(() => batchRecordValidator(header(1), { ...expected, senderStream: destination })).toThrow();
});

it("binds exact tuple components on deletes, including numeric suffixes and opaque text", () => {
  for (const [entity, parts] of [
    ["ledger_reviews", [project, session, 'src/"', "z", 2]], ["ledger_report_sections", ["pub", 0]],
    ["ledger_operations", [project, session, "op/1"]], ["ledger_report_causes", [project, session, "cause/1"]],
    ["ledger_owners", [project, session]], ["ledger_pending", [project, session]],
  ] as const) {
    const row = { ...owner, entity, op: "delete", body: null, rowKey: JSON.stringify(parts) };
    expect(batchRecord(row, project)).toEqual(row);
    for (const rowKey of [row.rowKey + " ", "{}", JSON.stringify(parts.slice(1)), JSON.stringify([...parts, "x"]),
      ...[null, "", "\ud800", -1, typeof parts.at(-1) === "number" ? "1" : 1].map(v => JSON.stringify([...parts.slice(0, -1), v]))]) reject({ ...row, rowKey });
    if (entity !== "ledger_report_sections") reject({ ...row, writerSession: "other" });
  }
  reject({ ...owner, entity: "ledger_reviews", op: "delete", body: null, rowKey: JSON.stringify([project, session, "src", "z", 3]) });
  reject({ ...owner, entity: "ledger_reviews", op: "delete", body: null, rowKey: JSON.stringify([project, session, "s".repeat(769), "z", 1]) });
  reject({ ...owner, op: "delete", body: null, rowKey: JSON.stringify(["worktree:other:main", session]) });
  reject({ ...owner, entity: "ledger_report_sections", op: "delete", body: null, rowKey: '["pub",1.0]' });
});

it("checks exact columns, types and domain values for every generated projection", () => {
  const invalid: Record<LedgerEntity, Record<string, unknown>[]> = {
    ledger_owners: [{ revision: 0 }, { next_number: "2" }],
    ledger_work: [{ state: "open" }, { project: "other" }, { display_number: 0 }, { state: "blocked" }, { next: null }],
    ledger_steps: [{ position: -1 }, { disposition: "completed" }, { work_id: "" }],
    ledger_assignments: [{ generation: 0 }, { stage_id: "step-0" }, { ended_at: "yesterday" }],
    ledger_events: [{ late: 2 }, { evidence: "{}" }, { change_json: "null" }, { actor: null }],
    ledger_references: [{ dependency_owner: null }, { role: "unknown" }],
    ledger_operations: [{ digest: "x" }, { receipt_json: '{"id":"w","id":"w","displayNumber":1,"revision":1,"ownerRevision":1}' },
      { receipt_json: "{}" }, { review_json: "[]" }, { operation_id: "other" }, { review_json: '{"kind":"duplicate","id":"elsewhere"}' }],
    ledger_reviews: [{ revision: 2 }, { input_digest: "bad" }, { disposition: "carry" }, { original: "other" }, { source_version: -1 }],
    ledger_pending: [{ urgent: true }, { first_revision: 3 }, { lease_id: "local" }],
    ledger_report_causes: [{ event_id: "other" }, { group_id: "\ud800" }],
    ledger_publications: [{ version: 0 }, { unresolved: -1 }, { corrects: "pub" }],
    ledger_report_sections: [{ section_id: "wrong" }, { payload: "{" }, { payload: '{"kind":"overview","kind":"paused"}' }],
    ledger_notice_intents: [{ publication_id: "other" }, { acknowledged_at: 123 }],
  };
  const rows = captured();
  for (const entity of LEDGER_ENTITIES) {
    const row = { ...rows.find(r => r.entity === entity)!, seq: 1 };
    expect(batchRecord(row, project)).toEqual(row);
    const body = { ...row.body };
    for (const patch of invalid[entity]) reject({ ...row, body: { ...body, ...patch } });
    reject({ ...row, body: { ...body, local: null } });
    for (const column of Object.keys(body)) {
      const { [column]: omitted, ...partial } = body;
      reject({ ...row, body: partial });
      reject({ ...row, body: { ...body, [column]: false } });
    }
  }
});

it("binds worker results and published section payloads to their portable identities", () => {
  const assignment = { id: "a", workId: "w", stepId: "s", runId: "run", stageId: "parallel-0", generation: 2, workerName: "worker" };
  const event = { ...owner, entity: "ledger_events", rowKey: "e", body: {
    id: "e", project, session_id: session, work_id: "w", step_id: "s", revision: 2, owner_revision: 3, actor: "worker",
    source_event_id: "run-event:result", late: 1, time, phase: "result", decision: "Worker result: done", reason: "Assignment ended",
    evidence: JSON.stringify([{ role: "evidence", ref: { kind: "run-event", destination: "run-event:result", label: "Worker result: done" } }]),
    result: "done", step_facts: "", change_json: JSON.stringify({ assignment, result: "done" }),
  } };
  expect(batchRecord(event, project)).toEqual(event);
  reject({ ...event, body: { ...event.body, step_id: "other" } });
  reject({ ...event, body: { ...event.body, actor: "other" } });
  reject({ ...event, body: { ...event.body, result: "failed" } });
  const rowKey = JSON.stringify(["pub", 1]);
  const link = { id: "r", eventId: "e", revision: 2, kind: "link", role: "dependency", state: null, label: "Review",
    destination: "source", dependencyOwner: "peer", requiredOutcome: "approval" };
  const section = { kind: "section", id: "w", text: "Review pending", sourceRevision: 2, goal: "Ship", state: "blocked",
    nextAction: "Read comments", blocker: "Review", reason: "Review", waitingFor: "approval", resumeWhen: null, outcome: null,
    decisionIds: [], references: [link] };
  const published = (patch: object) => ({ ...owner, entity: "ledger_report_sections", rowKey, body: {
    roam_key: rowKey, publication_id: "pub", position: 1, section_id: "w", payload: JSON.stringify({ ...section, ...patch }),
  } });
  for (const row of [published({}), published({ kind: "paused", state: "paused", text: null, blocker: null,
    waitingFor: null, resumeWhen: "Friday" })]) {
    expect(batchRecord(row, project)).toEqual(row);
    expect(validateScopedFrame(frame(scoped(1), row), intent, HARD_BATCH_BYTES).records).toEqual([row]);
  }
  reject(published({ id: "other" }));
  reject(published({ references: [{ ...link, dependencyOwner: null }] }));
  reject(published({ leaseId: "local" }));
});

it("retains scoped writer, startup, sequence, duplicate, JSON and byte limits", () => {
  const encoded = frame(scoped(1), owner);
  expect(validateScopedFrame(encoded, intent, encoded.byteLength).records).toEqual([owner]);
  expect(() => validateScopedFrame(encoded, intent, encoded.byteLength - 1)).toThrow(/byte limit/);
  const startup: ScopedIntent = { ...intent, startup: { version: 1, through: 1, capture: digest, sourceInstance: digest } };
  const input = frame({ ...scoped(1), intent: startup }, owner);
  expect(() => validateScopedFrame(input, startup, HARD_BATCH_BYTES)).toThrow(/startup/);
  const other = { ...owner, entity: "ledger_steps", writerSession: "other", rowKey: "s", op: "delete", body: null };
  expect(batchRecord(other, project)).toEqual(other);
  expect(() => validateScopedFrame(frame(scoped(1), other), intent, HARD_BATCH_BYTES)).toThrow(/writer/);
  const outOfOrder = { ...owner, seq: 2 };
  expect(() => validateScopedFrame(frame(scoped(1), outOfOrder), intent, HARD_BATCH_BYTES)).toThrow(/sequence/);
  expect(() => batchRecordValidator(header(1), expected).read(JSON.stringify(outOfOrder))).toThrow(/sequence/);
  const duplicate = { ...owner, seq: 2 };
  expect(() => validateScopedFrame(frame(scoped(2), owner, duplicate), intent, HARD_BATCH_BYTES)).toThrow(/duplicate/);
  const reader = batchRecordValidator(header(2), expected);
  const line = JSON.stringify(owner);
  expect(() => reader.read(line.replace('"revision":1', '"revision":1.00000000000000001'))).toThrow();
  expect(() => reader.read(line.replace('"revision":1', '"revision":1,"revision":1'))).toThrow();
  expect(reader.read(line)).toEqual(owner);
  expect(() => reader.read(JSON.stringify(duplicate))).toThrow(/duplicate/);
});
