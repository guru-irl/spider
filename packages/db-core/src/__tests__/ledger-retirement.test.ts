import { readScopedStoreIdentity, portableEnvelope, type ScopedLedgerRow } from "../roam/scoped-prefix";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { openDb, type Db } from "../db";
import { installLedgerSchema } from "../ledger-schema";
import { installLedgerPublicationSchema } from "../ledger-publication-schema";
import { installLedgerReviewSchema } from "../ledger-review-schema";
import { installLedgerSnapshotSchema } from "../ledger-snapshot-schema";
import { WORKTREE_SCHEMA, WORKTREE_SCHEMA_V15 } from "../schema";
import { scratchDbPath } from "../testutil";
import { batchRecord, HARD_BATCH_BYTES, validateBatch } from "../roam/codec";
import { createExportPolicy } from "../roam/event-policy";
import { ensureScopedStartupIndex, exportBatch, exportScopedExchange } from "../roam/export";
import { seedSession } from "../roam/seed";
import { installInitialUpgrade } from "../roam/upgrade-state";
import { SESSION_ROW_ENTITIES, sessionRowKeyIndex } from "../session-row-keys";
import { GENERATED_V15_SESSION_ROW_TRIGGERS, GENERATED_V15_TRIGGERS } from "../roam/generate";
import { GENERATED_TRIGGERS } from "../roam/generated";
import { inspectRoamLayoutV15 } from "../roam/ledger-layout";
import { addRoamSchema, addRoamSchemaV15 } from "../roam/schema";
import { validateScopedFrame } from "../roam/scoped-codec";
import type { ScopedIntent } from "../roam/scoped-types";

const project = "worktree:example:main";
const session = 'owner"α';
const machine = "00000000-0000-4000-8000-000000000001";
const destination = "00000000-0000-4000-8000-000000000002";
const stream = "00000000-0000-4000-8000-000000000003";
const moveId = `v0-${stream}`;
const digest = "a".repeat(64);
const intent: ScopedIntent = {
  phase: "push-destination", role: "worktree", planDigest: digest, operationId: digest, sessionId: session, moveId,
  expectedHome: { sessionId: session, machineId: machine, epoch: 7, moveId, updatedAt: 1, state: "moving", destination },
  hubMachine: machine, sourceMachine: machine, destinationMachine: destination,
  cursor: { sender: { storeKey: project, machineId: machine, stream }, after: 0,
    receiver: { kind: "present", store: { storeKey: project, machineId: destination, stream }, instance: digest } },
};
const expected = { storeKey: project, senderMachine: machine, senderStream: stream, now: Number.MAX_SAFE_INTEGER } as const;

const policy = createExportPolicy((_, machineId) => ({ machineId, reference: "history" }));
const request = { after: 0, batchId: "batch", targetBytes: HARD_BATCH_BYTES };

function fixture(schema: 14 | 15): Db {
  const root = mkdtempSync(join(dirname(scratchDbPath("ledger-retirement")), "ledger-retirement-"));
  let db: Db | undefined;
  onTestFinished(() => {
    try { db?.close(); } finally { rmSync(root, { recursive: true, force: true }); }
  });
  db = openDb(join(root, "source.db"));
  if (schema === 14) {
    db.exec(WORKTREE_SCHEMA);
    addRoamSchema(db, "worktree", machine);
  } else {
    db.exec(WORKTREE_SCHEMA_V15);
    addRoamSchemaV15(db, "worktree", machine);
  }
  db.prepare("UPDATE roam_meta SET stream_id=?").run(stream);
  db.exec(`INSERT INTO sessions(id,started_at,origin_machine,summary) VALUES ('${session}',1,'${machine}','Original');`);
  if (schema === 14) {
    db.exec(`INSERT INTO todos(uuid,session_id,seq,text,created_at) VALUES ('old','${session}',1,'Historical',1)`);
    for (const trigger of GENERATED_TRIGGERS.worktree) db.exec(trigger.sql);
    db.exec("PRAGMA user_version=14");
    return db;
  }
  installLedgerSchema(db);
  installLedgerReviewSchema(db);
  installLedgerSnapshotSchema(db);
  installLedgerPublicationSchema(db);
  for (const trigger of GENERATED_V15_TRIGGERS.worktree) db.exec(trigger.sql);
  db.raw.transaction(() => installInitialUpgrade(db!, "worktree", "fresh"))();
  db.exec("PRAGMA user_version=15");
  return db;
}

const seed = (db: Db) => seedSession(db, session, 6, project, HARD_BATCH_BYTES);
const scoped = (db: Db, scope = intent) => validateScopedFrame(
  exportScopedExchange(db, scope, policy, HARD_BATCH_BYTES), scope, HARD_BATCH_BYTES);

it("reads schema 14 checklist puts, updates and deletes from the historical generated stream", async () => {
  const db = fixture(14);
  db.exec(`UPDATE roam_meta SET capture_enabled=1;
    INSERT INTO roam_sessions(session_id,epoch,state) VALUES ('${session}',6,'active');
    UPDATE todos SET done=0, text='Past'; UPDATE todos SET done=1; DELETE FROM todos`);
  const rows = db.prepare(`SELECT seq,change_id,entity,row_key,op,hlc_ms,hlc_count,origin_machine,origin_stream,
    writer_session,writer_epoch,schema_version,body_json AS portable_json FROM roam_changes ORDER BY seq`).all()
    .map(row => portableEnvelope(row as ScopedLedgerRow, project));
  expect(rows).toMatchObject([
    { schema: 14, entity: "todos", op: "put", body: { text: "Past", done: 0 } },
    { schema: 14, entity: "todos", op: "put", body: { done: 1 } },
    { schema: 14, entity: "todos", op: "delete", body: null },
  ]);
});

it("rejects checklist writes while capturing session metadata on schema 15", () => {
  const db = fixture(15);
  seed(db);
  const before = db.prepare("SELECT max(seq) FROM roam_changes").pluck().get();
  expect(() => db.exec(`INSERT INTO todos(uuid,session_id,seq,text,created_at) VALUES ('old','${session}',1,'Historical',1)`))
    .toThrow(/no such table: todos$/);
  expect(() => db.exec("UPDATE todos SET done=1")).toThrow(/no such table: todos$/);
  expect(() => db.exec("DELETE FROM todos")).toThrow(/no such table: todos$/);
  expect(() => db.exec("INSERT INTO todos_fts(rowid,text) VALUES (1,'Historical')")).toThrow(/no such table: todos_fts$/);
  db.exec("UPDATE sessions SET summary='Edited'");
  expect(db.prepare("SELECT entity FROM roam_changes WHERE seq > ?").pluck().all(before)).toEqual(["sessions"]);
  expect(db.prepare("SELECT name FROM sqlite_schema WHERE type='trigger' AND tbl_name='todos'").all()).toEqual([]);
});

it("seeds and exports optional metadata and Ledger rows without the retired checklist", async () => {
  const db = fixture(15);
  for (const entity of SESSION_ROW_ENTITIES) db.exec(`CREATE UNIQUE INDEX ${sessionRowKeyIndex(entity)} ON ${entity}(roam_key)`);
  for (const trigger of GENERATED_V15_SESSION_ROW_TRIGGERS) db.exec(trigger.sql);
  db.exec(`INSERT INTO status_reports VALUES ('${session}',1,'{"headline":"Ready","done":[],"now":[],"next":[]}',1);
    INSERT INTO ledger_owners VALUES ('${project}','${session}',1,1)`);
  seed(db);
  expect(seed(db)).toEqual({ complete: true, through: 3 });
  expect(db.prepare("SELECT entity FROM roam_seed_progress WHERE entity='todos'").all()).toEqual([]);
  expect(db.prepare("SELECT name FROM sqlite_schema WHERE name IN ('todos','todos_fts')").all()).toEqual([]);
  const batch = await validateBatch(await exportBatch(db, request, policy), expected);
  const rows = readFileSync(batch.file, "utf8").trimEnd().split("\n").slice(1).map(line => JSON.parse(line));
  expect(rows).toMatchObject([{ entity: "sessions", body: { summary: "Original" } }, { entity: "status_reports" }, { entity: "ledger_owners" }]);
  expect(scoped(db).records).toEqual(rows);
  ensureScopedStartupIndex(db);
  const startup = { version: 2, through: 3, sourceInstance: readScopedStoreIdentity(db).instance, capture: digest } as const;
  expect(scoped(db, { ...intent, startup }).records).toEqual(rows);
});

it("does not require checklist storage in the staged layout or either seed pass", () => {
  const db = fixture(15);
  expect(db.prepare(`SELECT name FROM sqlite_schema WHERE lower(name) IN ('todos','todos_fts','idx_todos_uuid','idx_todos_session_seq')
    OR lower(name) GLOB 'todos_fts_*' OR lower(tbl_name)='todos'`).all()).toEqual([]);
  expect(inspectRoamLayoutV15(db, "worktree").captureSafe).toBe(true);
  expect(seed(db)).toEqual({ complete: true, through: 1 });
  expect(seed(db)).toEqual({ complete: true, through: 1 });
});

it.each(["put", "delete"])("rejects a checklist %s in both schema 15 readers", op => {
  const db = fixture(15);
  seed(db);
  const { header, records } = scoped(db);
  const body = op === "delete" ? null : { uuid: "old", session_id: session, seq: 1, text: "Past", done: 0, created_at: 1, updated_at: null };
  const row = { ...records[0], seq: 2, changeId: "other", entity: "todos", rowKey: "old", op, body };
  const bytes = Buffer.from([{ ...header, count: 2, cut: 2 }, ...records, row].map(value => JSON.stringify(value) + "\n").join(""));
  const frame = { bytes, byteLength: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
  expect.soft(() => batchRecord(row, project)).toThrow();
  expect(() => validateScopedFrame(frame, intent, HARD_BATCH_BYTES)).toThrow();
});

it("refuses a contaminated stream even outside the selected session or behind a relay reference", async () => {
  const db = fixture(15);
  seed(db);
  db.exec(`INSERT INTO roam_changes(change_id,entity,row_key,op,hlc_ms,hlc_count,origin_machine,origin_stream,writer_session,writer_epoch,schema_version)
    VALUES ('retired','todos','old','delete',1,0,'${destination}','${stream}','other',6,15)`);
  expect(scoped(db).records).toHaveLength(1);
  await expect(exportBatch(db, { ...request, relayRefs: true }, policy)).rejects.toThrow();
});

it.each(["version", "progress"])("ignores historical checklist %s when enrolling a session", kind => {
  const db = fixture(15);
  db.exec(kind === "version"
    ? `INSERT INTO roam_versions VALUES ('todos','old','retired',1,0,'${machine}','${stream}',1)`
    : `INSERT INTO roam_seed_progress VALUES ('${session}','todos','old',1)`);
  expect(seed(db).complete).toBe(true);
  expect(db.prepare("SELECT * FROM roam_sessions").all()).toHaveLength(1);
});
