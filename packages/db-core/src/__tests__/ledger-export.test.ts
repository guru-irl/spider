import { readScopedStoreIdentity } from "../roam/scoped-prefix";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { openDb, type Db } from "../db";
import { installLedgerSchema } from "../ledger-schema";
import { installLedgerPublicationSchema } from "../ledger-publication-schema";
import { installLedgerReviewSchema } from "../ledger-review-schema";
import { installLedgerSnapshotSchema } from "../ledger-snapshot-schema";
import { WORKTREE_SCHEMA_V15 } from "../schema";
import { scratchDbPath } from "../testutil";
import { HARD_BATCH_BYTES, validateBatch } from "../roam/codec";
import { createExportPolicy } from "../roam/event-policy";
import { ensureScopedStartupIndex, exportBatch, exportScopedExchange } from "../roam/export";
import { seedSession } from "../roam/seed";
import { installInitialUpgrade } from "../roam/upgrade-state";
import { SESSION_ROW_ENTITIES, sessionRowKeyIndex } from "../session-row-keys";
import { GENERATED_V15_SESSION_ROW_TRIGGERS, GENERATED_V15_TRIGGERS } from "../roam/generate";
import { LEDGER_ENTITIES } from "../roam/ledger-descriptors";
import { addRoamSchemaV15 } from "../roam/schema";
import { validateScopedFrame } from "../roam/scoped-codec";
import type { ScopedIntent } from "../roam/scoped-types";
import type { RecordChange } from "../roam/types";

const project = "worktree:example:main";
const session = 'owner"α';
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
const expected = { storeKey: project, senderMachine: machine, senderStream: stream, now: Number.MAX_SAFE_INTEGER } as const;

const policy = createExportPolicy((_, machineId) => ({ machineId, reference: "history" }));
const request = { after: 0, batchId: "batch", targetBytes: HARD_BATCH_BYTES };

function fixture(): Db {
  const root = mkdtempSync(join(dirname(scratchDbPath("ledger-export")), "ledger-export-"));
  let db: Db | undefined;
  onTestFinished(() => {
    try { db?.close(); } finally { rmSync(root, { recursive: true, force: true }); }
  });
  db = openDb(join(root, "source.db"));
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
  db.prepare("UPDATE roam_meta SET stream_id=?").run(stream);
  db.raw.transaction(() => installInitialUpgrade(db!, "worktree", "fresh"))();
  db.exec(`PRAGMA user_version=15;
    BEGIN;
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
    COMMIT;`);
  return db;
}

function addRun(db: Db) {
  db.exec(`INSERT INTO runs(id,session_id,agent,status,origin_machine) VALUES ('run','${session}','worker','done','${machine}')`);
}

const seed = (db: Db, limit = HARD_BATCH_BYTES) => seedSession(db, session, 6, project, limit);
const scoped = (db: Db, scope = intent) => validateScopedFrame(
  exportScopedExchange(db, scope, policy, HARD_BATCH_BYTES), scope, HARD_BATCH_BYTES);

it("pages ordinary and Ledger seeds once, then exports a contiguous validated stream with captured changes", async () => {
  const db = fixture();
  addRun(db);
  const kinds = ["sessions", "runs", ...LEDGER_ENTITIES];
  for (let through = 1; through <= kinds.length; through++) {
    expect(seed(db, 1)).toEqual({ through, complete: through === kinds.length });
  }
  expect(seed(db)).toEqual({ through: kinds.length, complete: true });
  db.exec("DELETE FROM ledger_notice_intents; UPDATE sessions SET started_at=2");
  const rows: RecordChange[] = [];
  for (const targetBytes of [1, HARD_BATCH_BYTES]) {
    const artifact = await exportBatch(db, { ...request, after: rows.length, targetBytes }, policy);
    const batch = await validateBatch(artifact, expected);
    expect(batch.header.schema).toBe(15);
    if (targetBytes === 1) expect(batch.header.through).toBe(1);
    rows.push(...readFileSync(batch.file, "utf8").trimEnd().split("\n").slice(1).map(line => JSON.parse(line)));
  }
  expect(rows.map(r => r.entity)).toEqual([...kinds, "ledger_notice_intents", "sessions"]);
  expect(rows.every(r => r.writerSession === session && r.writerEpoch === 6 && r.schema === 15)).toBe(true);
  expect(rows.at(-2)).toMatchObject({ op: "delete", body: null });
  expect(rows.find(r => r.entity === "ledger_pending")!.body).not.toHaveProperty("lease_id");
  expect(scoped(db).records).toEqual(rows);
});

it("keeps a startup cut, excludes other writers and proves the session across a sparse cursor", () => {
  const db = fixture();
  addRun(db);
  db.exec(`INSERT INTO runs(id,session_id,agent,status,origin_machine) VALUES ('root','${session}','parent','done','${machine}');
    UPDATE runs SET parent_run_id='root' WHERE id='run'`);
  expect(seed(db)).toEqual({ complete: false, through: 1 });
  expect(seed(db)).toEqual({ complete: true, through: 16 });
  db.exec(`INSERT INTO roam_sessions(session_id,epoch,state) VALUES ('other',6,'active');
    INSERT INTO ledger_owners VALUES ('${project}','other',1,1);
    DELETE FROM ledger_notice_intents`);
  ensureScopedStartupIndex(db);
  const startup = { version: 1, through: 17, sourceInstance: readScopedStoreIdentity(db).instance, capture: digest } as const;
  const delta = { ...intent, cursor: { ...intent.cursor, after: 3 } };
  const frame = scoped(db, { ...delta, startup });
  expect(frame.header.cut).toBe(17);
  expect(frame.header.prefix.parents).toMatchObject([
    { entity: "sessions", evidence: "prefix" }, { entity: "runs", rowKey: "run", evidence: "prefix" },
    { entity: "runs", rowKey: "root", evidence: "prefix" },
  ]);
  expect(frame.records.map(r => r.entity)).toEqual(LEDGER_ENTITIES);
  expect(scoped(db, delta).records.map(r => r.seq)).toEqual([...frame.records.map(r => r.seq), 18]);
  expect(() => exportScopedExchange(db, delta, policy, 1)).toThrow();
});

it("rejects historical stores, trigger drift and old changes without relabeling", async () => {
  const db = fixture();
  db.exec("PRAGMA user_version=14");
  expect(() => seed(db)).toThrow();
  db.exec("PRAGMA user_version=15");
  seed(db);
  db.exec("UPDATE roam_changes SET schema_version=14 WHERE seq=2");
  await expect(exportBatch(db, request, policy)).rejects.toThrow();
  expect(() => scoped(db)).toThrow();
  expect(seed(db).complete).toBe(true);
  expect(db.prepare("SELECT schema_version FROM roam_changes WHERE seq=2").pluck().get()).toBe(14);
  db.exec(`UPDATE roam_changes SET schema_version=15 WHERE seq=2; DROP TRIGGER ${GENERATED_V15_TRIGGERS.worktree[0].name}`);
  expect(() => seed(db)).toThrow();
  expect(() => scoped(db)).toThrow();
});

it("orders terminal runs before their Ledger bindings and includes optional session rows in both scoped paths", async () => {
  const db = fixture();
  for (const entity of SESSION_ROW_ENTITIES) db.exec(`CREATE UNIQUE INDEX ${sessionRowKeyIndex(entity)} ON ${entity}(roam_key)`);
  for (const trigger of GENERATED_V15_SESSION_ROW_TRIGGERS) db.exec(trigger.sql);
  addRun(db);
  db.exec(`INSERT INTO run_events(uuid,run_id,session_id,ts,type,payload) VALUES
      ('result','run','${session}',1,'child_transcript','{"version":1,"directory":"local"}');
    INSERT INTO status_reports VALUES ('${session}',1,'{"headline":"Ready","done":[],"now":[],"next":[]}',1)`);
  expect(seed(db)).toEqual({ complete: false, through: 2 });
  expect(seed(db, 1)).toEqual({ complete: false, through: 3 });
  expect(seed(db)).toEqual({ complete: true, through: 17 });
  const frame = scoped(db);
  expect(frame.records.map(r => r.entity)).toEqual(["sessions", "status_reports", "runs", "run_events", ...LEDGER_ENTITIES]);
  expect(JSON.parse(String(frame.records[3].body?.payload))).toEqual({ version: 1, history: { machineId: machine, reference: "history" } });
  expect(frame.header.prefix.parents.map(r => r.rowKey)).toEqual([session, "run"]);
  ensureScopedStartupIndex(db);
  const startup = { version: 2, through: 17, sourceInstance: readScopedStoreIdentity(db).instance, capture: digest } as const;
  const initial = scoped(db, { ...intent, startup });
  expect(initial.records).toEqual(frame.records.filter(r => r.entity !== "run_events"));
  expect(initial.header.prefix.parents).toEqual(frame.header.prefix.parents);
  const batch = await exportBatch(db, request, policy);
  const checked = await validateBatch(batch, expected);
  expect(checked.header.count).toBe(17);
  expect(JSON.parse(readFileSync(checked.file, "utf8").split("\n")[4])).toEqual(frame.records[3]);
});

it("checks ownership before committing a partial seed and rolls back a failed Ledger page", () => {
  const db = fixture();
  expect(() => seedSession(db, session, 6, "worktree:another:main", 1)).toThrow();
  expect(db.prepare("SELECT store_key FROM roam_meta").pluck().get()).toBeNull();
  db.exec(`CREATE TEMP TRIGGER fault BEFORE INSERT ON roam_changes WHEN NEW.entity='ledger_steps'
    BEGIN SELECT RAISE(ABORT,'interrupted append'); END`);
  expect(() => seed(db)).toThrow(/interrupted append/);
  for (const table of ["roam_versions", "roam_seed_progress", "roam_sessions", "roam_changes"]) {
    expect(db.prepare(`SELECT count(*) FROM ${table}`).pluck().get()).toBe(0);
  }
  db.exec("DROP TRIGGER temp.fault");
  expect(seed(db)).toEqual({ complete: true, through: 14 });
});

it("refuses a sparse cut across a missing sequence even when its session proof survives", () => {
  const db = fixture();
  seed(db);
  db.exec("DELETE FROM roam_changes WHERE seq=5");
  expect(() => scoped(db)).toThrow(/gap/);
});

it("refuses a scoped assignment without its owned run", () => {
  const db = fixture();
  expect(seed(db).complete).toBe(true);
  expect(() => scoped(db)).toThrow(/Missing or out-of-scope scoped parent/);
});
