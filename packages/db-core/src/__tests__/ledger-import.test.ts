import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { openDb, type Db } from "../db";
import { installLedgerSchema } from "../ledger-schema";
import { installLedgerPublicationSchema } from "../ledger-publication-schema";
import { installLedgerReviewSchema } from "../ledger-review-schema";
import { installLedgerSnapshotSchema } from "../ledger-snapshot-schema";
import { WORKTREE_SCHEMA_V15 } from "../schema";
import { scratchDbPath } from "../testutil";
import { applyBatch, applyMappingBatch, applyScopedExchange, assertScopedReadBack } from "../roam/apply";
import { HARD_BATCH_BYTES, validateBatch, writePrivateBatch } from "../roam/codec";
import { createExportPolicy } from "../roam/event-policy";
import { ensureScopedStartupIndex, exportBatch, exportScopedExchange } from "../roam/export";
import { seedSession } from "../roam/seed";
import { createReplicaEffects } from "../roam/effects";
import { GENERATED_V15_TRIGGERS } from "../roam/generated-v15";
import { addRoamSchemaV15 } from "../roam/schema";
import { installInitialUpgrade } from "../roam/upgrade-state";
import { encodeScopedFrame, validateScopedFrame } from "../roam/scoped-codec";
import { readScopedCursor, readScopedStoreIdentity, scopedChangeDigest } from "../roam/scoped-prefix";
import { readScopedReceipt } from "../roam/scoped-receipts";
import type { ScopedIntent } from "../roam/scoped-types";
import type { RecordChange } from "../roam/types";

const project = "worktree:example:main";
const session = 'owner/"α';
const machine = "00000000-0000-4000-8000-000000000001";
const destination = "00000000-0000-4000-8000-000000000002";
const stream = "00000000-0000-4000-8000-000000000003";
const moveId = `v0-${stream}`;
const digest = "a".repeat(64);
const time = "2026-12-01T12:00:00.000Z";
const home = { sessionId: session, machineId: machine, epoch: 7, moveId: null, updatedAt: 1 };
const moving = { ...home, epoch: 8, moveId, state: "moving", destination } as const;
const options = { hubMachine: machine, now: Date.now(), sessionHome: () => home, effects: createReplicaEffects(() => {}) };
const hash = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");

function directory() {
  const root = mkdtempSync(join(dirname(scratchDbPath("ledger-import")), "ledger-import-"));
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
    expect(db.prepare(`SELECT type, name, tbl_name FROM sqlite_schema
      WHERE lower(name) LIKE '%todos%' OR lower(tbl_name) LIKE '%todos%'
         OR lower(coalesce(sql, '')) LIKE '%todos%' ORDER BY type, name`).all()).toEqual([]);
    db.prepare("UPDATE roam_meta SET store_key=?,stream_id=?,capture_enabled=1").run(project, stream);
    installInitialUpgrade(db, "worktree", "fresh");
    db.pragma("user_version=15");
  })();
  return db;
}

function capture(remove = false) {
  const db = store(machine);
  db.transaction(() => {
    db.prepare("INSERT INTO roam_sessions(session_id,epoch,state) VALUES (?,7,'active')").run(session);
    db.exec(`
      INSERT INTO sessions(id,started_at,origin_machine) VALUES ('${session}',1,'${machine}');
      INSERT INTO ledger_owners VALUES ('${project}','${session}',2,2);
      INSERT INTO ledger_work(id,project,session_id,display_number,goal,normalized_goal,done_when,state,next,
        revision,owner_revision,created_at,updated_at) VALUES ('w','${project}','${session}',1,'Ship','Ship','Done','next','Test',1,1,'${time}','${time}');
      INSERT INTO ledger_steps VALUES ('s','w',0,'verify','pending',NULL,NULL);
      INSERT INTO ledger_pending VALUES ('${project}','${session}','group',1,2,1,NULL);
    `);
    if (remove) db.exec("DELETE FROM ledger_steps");
  })();
  return records(db);
}

function records(db: Db) {
  return db.prepare(`SELECT seq,change_id AS changeId,entity,row_key AS rowKey,op,writer_session AS writerSession,
    writer_epoch AS writerEpoch,schema_version AS schema,body_json,
    json_object('ms',hlc_ms,'count',hlc_count,'machine',origin_machine,'stream',origin_stream) AS clock_json
    FROM roam_changes ORDER BY seq`).all().map(raw => {
    const { clock_json, body_json, ...row } = raw as Record<string, string>;
    return { ...row, body: body_json === null ? null : JSON.parse(body_json), clock: JSON.parse(clock_json) } as RecordChange;
  });
}

async function batch(rows: RecordChange[]) {
  const after = rows[0].seq - 1;
  const header = { protocol: 1, schema: 15, batchId: `batch-${after}`, senderMachine: machine,
    senderStream: stream, storeKey: project, after, through: after + rows.length, count: rows.length } as const;
  const bytes = Buffer.from([header, ...rows].map(row => JSON.stringify(row)).join("\n") + "\n");
  return validateBatch({ file: writePrivateBatch(directory(), bytes), byteLength: bytes.length, sha256: hash(bytes), header },
    { ...header, now: options.now });
}

function scope(db: Db) {
  const receiver = readScopedStoreIdentity(db);
  const intent: ScopedIntent = {
    phase: "push-destination", role: "worktree", planDigest: digest, operationId: digest, sessionId: session, moveId,
    expectedHome: moving, hubMachine: machine, sourceMachine: machine, destinationMachine: destination,
    cursor: { sender: { storeKey: project, machineId: machine, stream }, after: 0, receiver },
  };
  return { intent, admission: { ...options, sessionHome: () => moving, receiver, assertCurrent: () => {} } };
}

function scoped(db: Db, rows: RecordChange[], proof?: string) {
  const { intent, admission } = scope(db);
  const parent = rows[0];
  const header = { version: 1, schema: 15, intent, cut: rows.length, count: rows.length, prefix: { home: null, parents: [{
    entity: "sessions", rowKey: session, originMachine: machine, changeId: parent.changeId, evidence: "delta",
    sha256: proof ?? scopedChangeDigest(parent),
  }] } } as const;
  const frame = encodeScopedFrame(header, rows, HARD_BATCH_BYTES);
  return { exchange: validateScopedFrame(frame, intent, HARD_BATCH_BYTES), admission };
}

function empty(db: Db) {
  for (const table of ["roam_changes", "roam_versions", "roam_cursors", "roam_receipts", "sessions", "ledger_work"]) {
    expect(db.prepare(`SELECT count(*) FROM ${table}`).pluck().get()).toBe(0);
  }
  expect(db.prepare("SELECT importing,hlc_ms FROM roam_meta").get()).toEqual({ importing: 0, hlc_ms: 0 });
  expect(readScopedReceipt(db, digest)).toBeNull();
}

it("imports a mixed stream once, keeping schema, log, winners and cursor together", async () => {
  const db = store(), rows = capture(), checked = await batch(rows);
  expect(applyBatch(db, checked, options).through).toBe(rows.length);
  expect(applyBatch(db, checked, options).applyMs).toBeNull();
  expect(records(db)).toEqual(rows);
  expect(db.prepare("SELECT change_id FROM roam_versions ORDER BY rowid").pluck().all()).toEqual(rows.map(r => r.changeId));
  expect(db.prepare("SELECT last_seq FROM roam_cursors").pluck().get()).toBe(rows.length);
  expect(db.prepare("SELECT required_result FROM ledger_steps").pluck().get()).toBe("verify");
  expect(db.prepare("SELECT importing FROM roam_meta").pluck().get()).toBe(0);
});

it("stages a mapping without publishing its key, and refuses a mismatched home", async () => {
  const db = store(), rows = capture(), checked = await batch(rows);
  db.exec("UPDATE roam_meta SET store_key=NULL");
  expect(() => applyMappingBatch(db, checked, { ...options, sessionHome: () => null })).toThrow(/home/i);
  empty(db);
  applyMappingBatch(db, checked, options);
  expect(db.prepare("SELECT store_key FROM roam_meta").pluck().get()).toBeNull();
  expect(records(db)).toEqual(rows);
});

it("rejects future epochs, foreign authors and changed identity even on losing rows", async () => {
  const db = store(), rows = capture();
  const step = rows.find(r => r.entity === "ledger_steps")!;
  if (step.entity !== "ledger_steps" || !step.body) throw new Error("missing step");
  const older = { ...step, seq: rows.length + 1, clock: { ...step.clock, ms: 1 }, changeId: "older" };
  for (const invalid of [{ ...older, writerEpoch: 8 }, { ...older, clock: { ...older.clock, machine: destination } },
    { ...older, body: { ...step.body, position: 3 } }]) {
    const checked = await batch([...rows, invalid]);
    expect(() => applyBatch(db, checked, options)).toThrow(/Ledger/);
    empty(db);
  }
  applyBatch(db, await batch([...rows, older]), options);
  expect(records(db).at(-1)).toEqual(older);
  expect(db.prepare("SELECT change_id FROM roam_versions WHERE entity='ledger_steps'").pluck().get()).toBe(step.changeId);
});

it("proves scoped tombstones on commit and replay without advancing the ordinary cursor", () => {
  const db = store(), rows = capture(true), { exchange, admission } = scoped(db, rows);
  const receipt = applyScopedExchange(db, exchange, admission);
  expect(readScopedReceipt(db, digest)).toEqual(receipt);
  expect(applyScopedExchange(db, exchange, admission)).toEqual(receipt);
  expect(records(db)).toEqual(rows);
  expect(db.prepare("SELECT * FROM ledger_steps").all()).toEqual([]);
  expect(db.prepare("SELECT * FROM roam_cursors").all()).toEqual([]);
  db.exec("UPDATE roam_meta SET importing=1; UPDATE ledger_work SET goal='Changed'; UPDATE roam_meta SET importing=0");
  expect(() => assertScopedReadBack(db, exchange, admission)).toThrow(/projection/);
  expect(() => applyScopedExchange(db, exchange, admission)).toThrow(/projection/);
});

it("refuses bad scoped proof and a writer outside the frozen generation", () => {
  const db = store(), rows = capture();
  const bad = scoped(db, rows, digest);
  expect(() => applyScopedExchange(db, bad.exchange, bad.admission)).toThrow(/parent/i);
  const stale = scoped(db, rows.map(r => r.entity === "ledger_pending" ? { ...r, writerEpoch: 6 } : r));
  expect(() => applyScopedExchange(db, stale.exchange, stale.admission)).toThrow(/Ledger/);
  empty(db);
});

it("discards the receiver draft at handoff even if normal sync already imported every row", async () => {
  const db = store(), rows = capture();
  applyBatch(db, await batch(rows), options);
  db.exec(`UPDATE roam_meta SET importing=1;
    UPDATE ledger_pending SET lease_id='local';
    INSERT INTO ledger_snapshot_leases VALUES ('local','group','reporter','home',2,NULL,NULL,1);
    INSERT INTO ledger_snapshot_sources VALUES ('local','w',1);
    INSERT INTO ledger_draft_parts VALUES ('local','overview','{}');
    UPDATE roam_meta SET importing=0`);
  const { exchange, admission } = scoped(db, rows);
  const stale = { ...admission, sessionHome: () => ({ ...moving, moveId: "other" }) };
  expect(() => applyScopedExchange(db, exchange, stale)).toThrow(/home/);
  expect(db.prepare("SELECT lease_id FROM ledger_pending").pluck().get()).toBe("local");
  applyScopedExchange(db, exchange, admission);
  expect(db.prepare("SELECT lease_id FROM ledger_pending").pluck().get()).toBeNull();
  expect(db.prepare("SELECT * FROM ledger_draft_parts").all()).toEqual([]);
  expect(records(db)).toEqual(rows);
});

it("rejects an older envelope if the local version belongs to a different row", async () => {
  const db = store(), rows = capture();
  applyBatch(db, await batch(rows), options);
  const step = rows.find(r => r.entity === "ledger_steps")!;
  db.prepare("UPDATE roam_versions SET change_id=? WHERE entity='ledger_steps'").run(rows[1].changeId);
  const older = { ...step, seq: rows.length + 1, clock: { ...step.clock, ms: 1 }, changeId: "older" };
  const checked = await batch([older]);
  expect(() => applyBatch(db, checked, options)).toThrow(/Ledger/);
  expect(records(db)).toEqual(rows);
  expect(db.prepare("SELECT last_seq FROM roam_cursors").pluck().get()).toBe(rows.length);
});

it("requires a healthy destination before accepting peer changes", async () => {
  const db = store(), rows = capture(), checked = await batch(rows);
  const peer = { ...options, hubMachine: destination };
  db.pragma("user_version=14");
  expect(() => applyBatch(db, checked, peer)).toThrow(/schema 15/);
  db.pragma("user_version=15");
  db.exec("UPDATE roam_meta SET machine_id='invalid'");
  expect(() => applyBatch(db, checked, peer)).toThrow(/identity/);
  db.prepare("UPDATE roam_meta SET machine_id=?").run(destination);
  expect(() => applyBatch(db, checked, { ...peer, sessionHome: () => ({ ...home, machineId: destination }) })).toThrow(/home/);
  empty(db);
  applyBatch(db, checked, peer);
  expect(records(db)).toEqual(rows);
});

it("does not let a recreated step prove its own identity after deletion", async () => {
  const db = store(), rows = capture(true);
  const step = rows.find(r => r.entity === "ledger_steps" && r.op === "put")!;
  if (step.entity !== "ledger_steps" || !step.body) throw new Error("missing step");
  const last = rows.at(-1)!;
  const recreate = { ...step, seq: rows.length + 1, changeId: "replacement", body: { ...step.body, position: 4 },
    clock: { ...last.clock, count: last.clock.count + 1 } };
  const checked = await batch([...rows, recreate]);
  expect(() => applyBatch(db, checked, options)).toThrow(/Ledger/);
  empty(db);
});

it("rolls back applied rows and the receipt if admission changes during scoped read-back", () => {
  const db = store(), rows = capture(), { exchange, admission } = scoped(db, rows);
  const assertCurrent = () => {
    if (db.prepare("SELECT 1 FROM ledger_pending").get()) throw new Error("placement changed");
  };
  expect(() => applyScopedExchange(db, exchange, { ...admission, assertCurrent })).toThrow(/placement changed/);
  empty(db);
  applyScopedExchange(db, exchange, admission);
  const conflict = scoped(db, rows.slice(0, -1));
  expect(() => applyScopedExchange(db, conflict.exchange, conflict.admission)).toThrow(/Conflicting scoped receipt/);
  expect(records(db)).toEqual(rows);
});

const policy = createExportPolicy((_, machineId) => ({ machineId, reference: "history" }));

const insertAssignment = `INSERT INTO ledger_assignments VALUES ('a','w','s','run','step-1',1,'worker','${time}',NULL)`;

function seeded(withAssignment = true) {
  const source = store(machine);
  source.exec(`UPDATE roam_meta SET capture_enabled=0;
    INSERT INTO sessions(id,started_at,origin_machine) VALUES ('${session}',1,'${machine}');
    INSERT INTO runs(id,session_id,agent,status,origin_machine) VALUES ('run','${session}','worker','done','${machine}');
    INSERT INTO run_events(uuid,run_id,session_id,ts,type,payload) VALUES
      ('result','run','${session}',1,'child_transcript','{"version":1,"directory":"local"}');
    INSERT INTO ledger_owners VALUES ('${project}','${session}',2,2);
    INSERT INTO ledger_work(id,project,session_id,display_number,goal,normalized_goal,done_when,state,next,
      revision,owner_revision,created_at,updated_at) VALUES ('w','${project}','${session}',1,'Ship','Ship','Done','next','Test',1,1,'${time}','${time}');
    INSERT INTO ledger_steps VALUES ('s','w',0,'verify','pending',NULL,NULL);`);
  if (withAssignment) source.exec(insertAssignment);
  for (let page = 0; page < 4; page++) {
    if (seedSession(source, session, home.epoch, project, HARD_BATCH_BYTES).complete) return source;
  }
  throw new Error("Seed did not finish");
}

async function syncSeed(source: Db, full: Db) {
  const artifact = await exportBatch(source, { after: 0, batchId: "seed", targetBytes: HARD_BATCH_BYTES }, policy);
  const checked = await validateBatch(artifact, { storeKey: project, senderMachine: machine, senderStream: stream, now: options.now });
  applyBatch(full, checked, options);
}

it("applies the same seeded assignment through the full and scoped exporters", async () => {
  const source = seeded(), full = store(), target = store();
  await syncSeed(source, full);
  const { intent, admission } = scope(target);
  const frame = exportScopedExchange(source, intent, policy, HARD_BATCH_BYTES);
  const exchange = validateScopedFrame(frame, intent, HARD_BATCH_BYTES);
  applyScopedExchange(target, exchange, admission);
  expect(records(target)).toEqual(records(full));
  expect(target.prepare("SELECT run_id FROM ledger_assignments").pluck().get()).toBe("run");
  expect(JSON.parse(String(target.prepare("SELECT payload FROM run_events").pluck().get())))
    .toEqual({ version: 1, history: { machineId: machine, reference: "history" } });
});

it("requires the run proof for an assignment even when the frame carries no run event", () => {
  const target = store(), rows = records(seeded()).filter(row => row.entity !== "run_events");
  const { exchange, admission } = scoped(target, rows.map((row, index) => ({ ...row, seq: index + 1 })));
  expect(() => applyScopedExchange(target, exchange, admission)).toThrow(/parent proof/);
  empty(target);
});

for (const startup of [false, true]) {
  it.each(["ledger_assignments", "ledger_events"] as const)(`proves a lone %s row on ${startup ? "startup" : "scoped sync"}`, async entity => {
    const source = seeded(entity === "ledger_events"), target = store();
    await syncSeed(source, target);
    const { intent, admission } = scope(target);
    const cursor = readScopedCursor(target, intent.cursor.sender, admission.receiver);
    // A result needs its durable run event, which startup does not send.
    expect(target.prepare("SELECT uuid FROM run_events").pluck().get()).toBe("result");
    if (entity === "ledger_assignments") source.exec(insertAssignment);
    else {
      const assignment = { id: "a", workId: "w", stepId: "s", runId: "run", stageId: "step-1", generation: 1, workerName: "worker" };
      source.prepare(`INSERT INTO ledger_events VALUES ('fact',?,?,'w','s',1,1,'worker','run-event:result',0,?,'result',
        'Done','Ended','[]','done','',?)`).run(project, session, time, JSON.stringify({ assignment, result: "done" }));
    }
    const request: ScopedIntent = { ...intent, cursor };
    if (startup) {
      ensureScopedStartupIndex(source);
      request.startup = { version: 2, through: cursor.after + 1, sourceInstance: readScopedStoreIdentity(source).instance, capture: digest };
    }
    const frame = exportScopedExchange(source, request, policy, HARD_BATCH_BYTES);
    const exchange = validateScopedFrame(frame, request, HARD_BATCH_BYTES);
    expect(exchange.records.map(row => row.entity)).toEqual([entity]);
    const { header, records } = exchange;
    const parents = header.prefix.parents.filter(parent => parent.entity !== "runs");
    const stripped = encodeScopedFrame({ ...header, prefix: { ...header.prefix, parents } }, records, HARD_BATCH_BYTES);
    const missing = validateScopedFrame(stripped, request, HARD_BATCH_BYTES);
    expect(() => applyScopedExchange(target, missing, admission)).toThrow(/Missing required scoped parent proof/);
    applyScopedExchange(target, exchange, admission);
    assertScopedReadBack(target, exchange, admission);
    expect(header.prefix.parents).toMatchObject([{ rowKey: session, evidence: "prefix" }, { rowKey: "run", evidence: "prefix" }]);
    expect(target.prepare(`SELECT id FROM ${entity}`).pluck().get()).toBe(entity === "ledger_assignments" ? "a" : "fact");
  });
}
