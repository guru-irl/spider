import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { openDb, type Db } from "../db";
import { installLedgerSchema } from "../ledger-schema";
import { installLedgerPublicationSchema } from "../ledger-publication-schema";
import { installLedgerReviewSchema } from "../ledger-review-schema";
import { installLedgerSnapshotSchema } from "../ledger-snapshot-schema";
import { applyLedgerWinner, type LedgerChange } from "../roam/ledger-apply";
import { LEDGER_DESCRIPTORS, LEDGER_ENTITIES, type LedgerEntity } from "../roam/ledger-descriptors";
import { GENERATED_V15_TRIGGERS } from "../roam/generated-v15";
import { addRoamSchemaV15 } from "../roam/schema";
import type { JsonObject } from "../roam/types";
import { WORKTREE_SCHEMA_V15 } from "../schema";
import { scratchDbPath } from "../testutil";

const project = "worktree:example:main";
const session = "parent/a";
const owner = { sessionId: session, epoch: 7 };
const time = "2026-01-01T00:00:00.000Z";

function fixture(): Db {
  const root = mkdtempSync(join(dirname(scratchDbPath("ledger-apply")), "ledger-apply-"));
  let db: Db | undefined;
  onTestFinished(() => {
    try { db?.close(); } finally { rmSync(root, { recursive: true, force: true }); }
  });
  db = openDb(join(root, "fixture.db"));
  db.exec(WORKTREE_SCHEMA_V15);
  addRoamSchemaV15(db, "worktree", "00000000-0000-4000-8000-000000000001");
  installLedgerSchema(db);
  installLedgerReviewSchema(db);
  installLedgerSnapshotSchema(db);
  installLedgerPublicationSchema(db);
  for (const { sql } of GENERATED_V15_TRIGGERS.worktree) db.exec(sql);
  expect(db.prepare(`SELECT type, name, tbl_name FROM sqlite_schema
    WHERE lower(name) LIKE '%todos%' OR lower(tbl_name) LIKE '%todos%'
       OR lower(coalesce(sql, '')) LIKE '%todos%' ORDER BY type, name`).all()).toEqual([]);
  db.exec(`INSERT INTO runs(id,session_id,agent,status,name) VALUES
    ('run','${session}','worker','done','worker'), ('next','${session}','worker','queued','worker'),
    ('foreign','someone','worker','queued','worker')`);
  db.exec(`INSERT INTO run_events(uuid,run_id,session_id,ts,type,payload) VALUES
    ('one','run','${session}',1,'status','{"status":"done"}'), ('two','next','${session}',1,'status','{"status":"done"}')`);
  db.prepare("UPDATE roam_meta SET store_key=?,capture_enabled=1").run(project);
  db.prepare("INSERT INTO roam_sessions(session_id,epoch,state) VALUES (?,7,'active')").run(session);
  return db;
}

function populate(db: Db): void {
  db.exec(`
    INSERT INTO ledger_owners VALUES ('${project}','${session}',2,2);
    INSERT INTO ledger_work(id,project,session_id,display_number,goal,normalized_goal,done_when,state,
      revision,owner_revision,created_at,updated_at) VALUES ('w','${project}','${session}',1,'Ship','ship','Done','next',1,1,'${time}','${time}');
    INSERT INTO ledger_steps VALUES ('s','w',1,'verify','pending',NULL,NULL);
    INSERT INTO ledger_assignments VALUES ('a','w','s','run','single',1,'worker','${time}',NULL);
    INSERT INTO ledger_events VALUES ('e','${project}','${session}','w','s',1,1,'${session}','parent:op',0,'${time}','add',
      'decision','why','[]','done','','{}');
    INSERT INTO ledger_references VALUES ('r','w','e','dependency','link','destination','label',NULL,'other','reply');
    INSERT INTO ledger_operations VALUES ('${project}','${session}','op/"','digest','{"id":"w","displayNumber":1,"revision":1,"ownerRevision":1}',NULL);
    INSERT INTO ledger_reviews VALUES ('${project}','${session}','x/y','z','archive',1,'digest',1,2,'start','d','${time}','pending-review','why',NULL);
    INSERT INTO ledger_pending VALUES ('${project}','${session}','group',1,2,1,'private');
    INSERT INTO ledger_report_causes VALUES ('${project}','${session}','cause/1','group');
    INSERT INTO ledger_publications VALUES ('pub','${project}','${session}',1,'old',1,'${time}','Released',1,0,NULL);
    INSERT INTO ledger_report_sections VALUES ('pub',0,'overview','{}');
    INSERT INTO ledger_notice_intents VALUES ('pub',NULL);
  `);
}

function capture(db: Db): LedgerChange[] {
  const rows = db.prepare(`SELECT entity,row_key AS rowKey,op,writer_session AS writerSession,
    writer_epoch AS writerEpoch,body_json FROM roam_changes WHERE entity GLOB 'ledger_*' ORDER BY seq`)
    .all() as (Omit<LedgerChange, "body"> & { body_json: string | null })[];
  return rows.map(({ body_json, ...change }) => ({ ...change, body: body_json === null ? null : JSON.parse(body_json) }));
}

function apply(db: Db, changes: LedgerChange[], current = owner): void {
  db.transaction(() => {
    db.exec("UPDATE roam_meta SET importing=1");
    for (const change of changes) applyLedgerWinner(db, change, project, current);
    db.exec("UPDATE roam_meta SET importing=0");
  })();
}

function pair() {
  const source = fixture();
  const target = fixture();
  populate(source);
  const changes = capture(source);
  function put(entity: LedgerEntity, fields = {}): LedgerChange {
    const row = changes.find(change => change.entity === entity)!;
    return { ...row, body: { ...row.body, ...fields } };
  }
  return { source, target, changes, put };
}

function draft(db: Db): void {
  db.exec(`UPDATE ledger_pending SET lease_id='local';
    INSERT INTO ledger_snapshot_leases VALUES ('local','group','reporter','home',2,NULL,NULL,1);
    INSERT INTO ledger_snapshot_sources VALUES ('local','w',1);
    INSERT INTO ledger_draft_parts VALUES ('local','overview','{}');`);
}

function count(db: Db, table: string): number {
  return db.prepare(`SELECT count(*) FROM ${table}`).pluck().get() as number;
}

it("applies and replays all portable rows and indexes them once without capturing replica writes", () => {
  const { source, target, changes } = pair();
  expect(changes.map(row => row.entity)).toEqual(LEDGER_ENTITIES);
  apply(target, changes);
  apply(target, changes);
  for (const entity of LEDGER_ENTITIES) {
    const columns = LEDGER_DESCRIPTORS[entity].columns.join(",");
    const query = `SELECT ${columns} FROM ${entity}`;
    expect(target.prepare(query).all()).toEqual(source.prepare(query).all());
  }
  expect(target.prepare("SELECT lease_id FROM ledger_pending").pluck().get()).toBeNull();
  expect(target.prepare("SELECT report_id FROM ledger_status_fts WHERE ledger_status_fts MATCH 'Released'").pluck().all()).toEqual(["pub"]);
  for (const name of ["work", "event", "reference"]) expect(count(target, `ledger_${name}_fts`)).toBe(1);
  expect(capture(target)).toEqual([]);
});

it("rejects malformed keys, body shapes, store and writer mismatches before mutating", () => {
  const { target, put } = pair();
  const row = put("ledger_owners");
  for (const invalid of [
    { ...row, writerEpoch: 6 }, { ...row, writerSession: null }, { ...row, body: null },
    { ...row, rowKey: "other" }, put("ledger_owners", { project: "other" }),
    put("ledger_owners", { session_id: "other" }), put("ledger_owners", { extra: 1 }),
    { ...row, body: { roam_key: row.rowKey, project, session_id: session, next_number: 2 } },
    { ...row, op: "delete" as const },
  ]) expect(() => apply(target, [invalid])).toThrow();
  expect(() => applyLedgerWinner(target, row, project, owner)).toThrow();
  expect(() => apply(target, [row], { ...owner, epoch: 8 })).toThrow();
  target.exec("UPDATE roam_meta SET store_key='worktree:other:main'");
  expect(() => apply(target, [row])).toThrow();
  expect(count(target, "ledger_owners")).toBe(0);
});

it("checks the incoming parent on first insert and the existing owner before update or delete", () => {
  const { target, changes, put } = pair();
  apply(target, changes);
  const foreign = { sessionId: "someone", epoch: 7 };
  for (const entity of ["ledger_steps", "ledger_assignments", "ledger_references", "ledger_report_sections", "ledger_notice_intents"] as const) {
    const row = { ...put(entity), writerSession: foreign.sessionId };
    expect(() => apply(target, [row], foreign)).toThrow();
    expect(() => apply(target, [{ ...row, op: "delete", body: null }], foreign)).toThrow();
    expect(count(target, entity)).toBe(1);
  }
  const step = put("ledger_steps", { id: "new", position: 2 });
  expect(() => apply(target, [{ ...step, rowKey: "new", writerSession: foreign.sessionId }], foreign)).toThrow();
  expect(() => apply(target, [put("ledger_references", { event_id: "missing" })])).toThrow();
  expect(() => apply(target, [put("ledger_assignments", { work_id: "missing" })])).toThrow();
});

it("does not overwrite history, receipts, or identity and rolls back earlier winners and their index changes", () => {
  const { target, changes, put } = pair();
  apply(target, changes);
  for (const conflict of [
    put("ledger_work", { display_number: 3 }), put("ledger_steps", { required_result: "different" }),
    put("ledger_events", { result: "different" }), put("ledger_operations", { digest: "different" }),
    put("ledger_operations", { receipt_json: "{}" }), put("ledger_operations", { review_json: "{}" }),
    put("ledger_reviews", { reason: "changed" }), put("ledger_report_causes", { group_id: "changed" }),
    put("ledger_publications", { headline: "changed" }), put("ledger_report_sections", { payload: '{"text":"changed"}' }),
  ]) expect(() => apply(target, [put("ledger_references", { label: "Changed" }), conflict])).toThrow();
  expect(target.prepare("SELECT label FROM ledger_reference_fts").pluck().all()).toEqual(["label"]);
  expect(target.prepare("SELECT digest FROM ledger_operations").pluck().get()).toBe("digest");
  expect(target.prepare("SELECT importing FROM roam_meta").pluck().get()).toBe(0);
});

it("binds assignments to owned runs and preserves prior generations and acknowledgements", () => {
  const { source, target, changes, put } = pair();
  apply(target, changes);
  source.exec(`UPDATE ledger_assignments SET ended_at='${time}';
    INSERT INTO ledger_assignments VALUES ('b','w','s','next','step-1',2,'worker','${time}',NULL);
    UPDATE ledger_notice_intents SET acknowledged_at='${time}';`);
  const updates = capture(source).slice(changes.length);
  const [ended, replacement] = updates;
  apply(target, [ended]);
  const invalidFields: JsonObject[] = [{ run_id: "foreign" }, { run_id: "absent" }, { run_id: "run" }, { generation: 1 }];
  for (const fields of invalidFields) {
    expect(() => apply(target, [{ ...replacement, body: { ...replacement.body, ...fields } }])).toThrow();
  }
  apply(target, updates);
  for (const row of [put("ledger_assignments"), put("ledger_assignments", { stage_id: "parallel-0", ended_at: time }),
    put("ledger_notice_intents"), put("ledger_notice_intents", { acknowledged_at: "other" })]) {
    expect(() => apply(target, [row])).toThrow();
  }
  expect(target.prepare("SELECT run_id,ended_at FROM ledger_assignments ORDER BY generation").all())
    .toEqual([{ run_id: "run", ended_at: time }, { run_id: "next", ended_at: null }]);
  expect(target.prepare("SELECT acknowledged_at FROM ledger_notice_intents").pluck().get()).toBe(time);
});

it("updates mutable fields and discards even an unchanged pending group's local snapshot", () => {
  const { source, target, changes, put } = pair();
  apply(target, changes);
  draft(target);
  apply(target, [put("ledger_pending")]);
  expect(count(target, "ledger_draft_parts")).toBe(0);
  draft(target);
  source.exec(`UPDATE ledger_pending SET group_id='later',lease_id=NULL;
    UPDATE ledger_owners SET revision=3;
    UPDATE ledger_work SET goal='Deliver',normalized_goal='deliver',revision=2,owner_revision=3;
    UPDATE ledger_steps SET disposition='completed',result='verified';
    UPDATE ledger_references SET label='Evidence',destination='new';`);
  apply(target, capture(source).slice(changes.length));
  expect(target.prepare("SELECT group_id,lease_id FROM ledger_pending").get()).toEqual({ group_id: "later", lease_id: null });
  for (const table of ["ledger_snapshot_sources", "ledger_snapshot_leases", "ledger_draft_parts"]) expect(count(target, table)).toBe(0);
  expect(target.prepare("SELECT goal FROM ledger_work_fts").pluck().all()).toEqual(["Deliver"]);
  expect(target.prepare("SELECT label FROM ledger_reference_fts").pluck().all()).toEqual(["Evidence"]);
  expect(target.prepare("SELECT result FROM ledger_steps").pluck().get()).toBe("verified");
  for (const entity of ["ledger_work", "ledger_owners", "ledger_steps"] as const) expect(() => apply(target, [put(entity)])).toThrow();
  expect(capture(target)).toEqual([]);
});

it("applies child-first tombstones and removes only the local projections and draft", () => {
  const { source, target, changes } = pair();
  apply(target, changes);
  draft(target);
  for (const entity of [...LEDGER_ENTITIES].reverse()) source.exec(`DELETE FROM ${entity}`);
  const deletes = capture(source).slice(changes.length);
  expect(deletes).toHaveLength(13);
  apply(target, deletes);
  for (const entity of LEDGER_ENTITIES) expect(count(target, entity)).toBe(0);
  for (const name of ["work", "event", "reference", "status"]) expect(count(target, `ledger_${name}_fts`)).toBe(0);
  expect(count(target, "ledger_snapshot_leases")).toBe(0);
  expect(capture(target)).toEqual([]);
});

it("requires proof for absent tombstones and keeps ownership and immutable identity after removal", () => {
  const { source, target, put } = pair();
  source.exec("DELETE FROM ledger_references");
  const deletion = capture(source).at(-1)!;
  expect(() => apply(target, [deletion])).toThrow();
  apply(source, [deletion]);
  expect(() => apply(source, [{ ...deletion, writerSession: "other" }], { ...owner, sessionId: "other" })).toThrow();
  const tuple = { ...put("ledger_operations"), body: null, op: "delete" as const };
  expect(() => apply(target, [{ ...tuple, rowKey: JSON.stringify([project, "other", "op"]) }])).toThrow();
  source.exec("DELETE FROM ledger_operations");
  expect(() => apply(source, [put("ledger_operations", { digest: "conflicting" })])).toThrow();
});

it("checks owned evidence, decisions and corrections even with deferred foreign keys", () => {
  const { target, changes, put } = pair();
  apply(target, changes.filter(row => row.entity !== "ledger_operations"));
  apply(target, [put("ledger_owners", { revision: 3 })]);
  const event = put("ledger_events", { id: "assign", source_event_id: "assign:run", phase: "assign",
    change_json: JSON.stringify({ assignment: { id: "a", runId: "run", stageId: "single", generation: 2,
      workerName: "worker", workId: "w", stepId: "s" } }) });
  const publication = put("ledger_publications", { publication_id: "new", version: 2, group_id: "new", corrects: "new" });
  const reviewKey = JSON.stringify([project, session, "x/y", "z", 2]);
  const review = put("ledger_reviews", { roam_key: reviewKey, revision: 2, owner_revision: 3, operation_id: "resolve",
    disposition: "completed", source_digest: "unrelated" });
  for (const bad of [
    { ...event, rowKey: "assign" }, { ...publication, rowKey: "new" }, { ...review, rowKey: reviewKey },
    put("ledger_operations", { receipt_json: '{"id":"absent","revision":1,"ownerRevision":1,"displayNumber":1}' }),
  ]) {
    expect(() => target.transaction(() => {
      target.exec("PRAGMA defer_foreign_keys=ON");
      apply(target, [bad]);
    })()).toThrow();
  }
});

it("expires the draft before deleting a referenced work item while its request survives", () => {
  const { target, changes } = pair();
  apply(target, changes.filter(row => row.entity === "ledger_owners" || row.entity === "ledger_work" || row.entity === "ledger_pending"));
  draft(target);
  apply(target, [{ ...changes[1], op: "delete", body: null }]);
  expect(target.prepare("SELECT lease_id FROM ledger_pending").pluck().get()).toBeNull();
  expect(count(target, "ledger_draft_parts")).toBe(0);
});

it("keeps decisions paired with their source and corrections paired with an earlier publication", () => {
  const { source, target, changes } = pair();
  apply(target, changes);
  source.exec(`UPDATE ledger_owners SET revision=3;
    INSERT INTO ledger_reviews VALUES ('${project}','${session}','x/y','z','archive',1,'digest',2,3,'resolve','d','${time}','completed','done',NULL);
    INSERT INTO ledger_publications VALUES ('second','${project}','${session}',2,'group',3,'${time}','Correction',0,0,'pub');`);
  const updates = capture(source).slice(changes.length);
  apply(target, updates);
  apply(target, updates);
  expect(target.prepare("SELECT disposition FROM ledger_current_reviews").pluck().all()).toEqual(["completed"]);
  expect(target.prepare("SELECT corrects FROM ledger_publications ORDER BY version").pluck().all()).toEqual([null, "pub"]);
  const first = changes.find(row => row.entity === "ledger_reviews")!;
  expect(() => apply(target, [{ ...first, op: "delete", body: null }])).toThrow();
});

it("rejects rows beyond the owner's revision or allocated display numbers", () => {
  const { target, changes, put } = pair();
  apply(target, [changes[0]]);
  for (const row of [put("ledger_work", { owner_revision: 3 }), put("ledger_work", { display_number: 2 }),
    put("ledger_pending", { requested_revision: 3 }), put("ledger_publications", { covered_revision: 3 }),
    put("ledger_reviews", { owner_revision: 3 })]) expect(() => apply(target, [row])).toThrow();
});

it("keeps worker evidence tied to the exact assignment and result source", () => {
  const { source, target, changes } = pair();
  apply(target, changes);
  const assignment = { id: "a", runId: "run", stageId: "single", generation: 1, workerName: "worker", workId: "w", stepId: "s" };
  source.exec(`UPDATE ledger_owners SET revision=3;
    UPDATE ledger_work SET revision=2,owner_revision=3;
    INSERT INTO ledger_events VALUES ('fact','${project}','${session}','w','s',2,3,'worker','run-event:one',0,'${time}',
      'result','Worker result: done','','[]','done','','${JSON.stringify({ assignment, result: "done" })}');
    INSERT INTO ledger_references(id,work_id,event_id,role,kind,destination,label)
      VALUES ('link','w','fact','evidence','run-event','run-event:one','Worker result: done');`);
  const updates = capture(source).slice(changes.length);
  const fact = updates[2];
  for (const source_event_id of ["run-event:two", "run-event:missing"]) {
    expect(() => apply(target, [...updates.slice(0, 2), { ...fact, body: { ...fact.body, source_event_id } }])).toThrow();
  }
  apply(target, updates);
  const link = updates.at(-1)!;
  expect(() => apply(target, [{ ...link, body: { ...link.body, destination: "run-event:two" } }])).toThrow();
  expect(target.prepare("SELECT destination FROM ledger_references WHERE id='link'").pluck().get()).toBe("run-event:one");
});
