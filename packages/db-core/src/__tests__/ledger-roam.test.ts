import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { openDb, type Db } from "../db";
import { installLedgerSchema } from "../ledger-schema";
import { installLedgerPublicationSchema } from "../ledger-publication-schema";
import { installLedgerReviewSchema } from "../ledger-review-schema";
import { installLedgerSnapshotSchema } from "../ledger-snapshot-schema";
import { SESSION_ROW_ENTITIES, sessionRowKeyIndex } from "../session-row-keys";
import { GENERATED_V15_TRIGGERS, GENERATED_V15_SESSION_ROW_TRIGGERS } from "../roam/generate";
import { LEDGER_DESCRIPTORS, LEDGER_ENTITIES, ledgerOwnerSql } from "../roam/ledger-descriptors";
import { inspectRoamLayoutV15 } from "../roam/ledger-layout";
import { captureSql, sessionRowsCaptureSql } from "../roam/generate";
import * as runtimeTriggers from "../roam/generate";
import { GENERATED_CAPTURE_SQL } from "../roam/generated";
import { validateRoamLayout } from "../roam/layout";
import { addRoamSchema, addRoamSchemaV15 } from "../roam/schema";
import { WORKTREE_SCHEMA, WORKTREE_SCHEMA_V15 } from "../schema";
import { scratchDbPath } from "../testutil";

const project = "worktree:example:main";
const session = "parent/a";
function fixture(schema: 14 | 15 = 15): Db {
  const root = mkdtempSync(join(dirname(scratchDbPath("ledger-roam")), "ledger-roam-"));
  let db: Db | undefined;
  onTestFinished(() => {
    try { db?.close(); } finally { rmSync(root, { recursive: true, force: true }); }
  });
  db = openDb(join(root, "fixture.db"));
  const machine = "00000000-0000-4000-8000-000000000001";
  if (schema === 14) {
    db.exec(WORKTREE_SCHEMA);
    addRoamSchema(db, "worktree", machine);
    db.exec(GENERATED_CAPTURE_SQL.worktree);
  } else {
    db.exec(WORKTREE_SCHEMA_V15);
    addRoamSchemaV15(db, "worktree", machine);
    installLedgerSchema(db);
    installLedgerReviewSchema(db);
    installLedgerSnapshotSchema(db);
    installLedgerPublicationSchema(db);
    for (const { sql } of GENERATED_V15_TRIGGERS.worktree) db.exec(sql);
  }
  db.prepare("UPDATE roam_meta SET store_key=?,capture_enabled=1").run(project);
  db.prepare("INSERT INTO roam_sessions(session_id,epoch,state) VALUES (?,7,'active')").run(session);
  return db;
}

function populate(db: Db): void {
  db.exec(`
    INSERT INTO ledger_owners VALUES ('${project}','${session}',2,2);
    INSERT INTO ledger_work(id,project,session_id,display_number,goal,normalized_goal,done_when,state,
      revision,owner_revision,created_at,updated_at) VALUES ('w','${project}','${session}',1,'Ship','ship','Done','next',1,1,'t','t');
    INSERT INTO ledger_steps VALUES ('s','w',1,'verify','pending',NULL,NULL);
    INSERT INTO ledger_assignments VALUES ('a','w','s','run','stage',1,'worker','t',NULL);
    INSERT INTO ledger_events VALUES ('e','${project}','${session}','w','s',1,1,'actor','source',0,'t','phase',
      'decision','why','proof','done','','{}');
    INSERT INTO ledger_references VALUES ('r','w','e','dependency','link','destination','label',NULL,'other','reply');
    INSERT INTO ledger_operations VALUES ('${project}','${session}','op/"','digest','{}','[]');
    INSERT INTO ledger_reviews VALUES ('${project}','${session}','x/y','z','archive',1,'digest',1,2,'start','d','t','pending-review','why',NULL);
    INSERT INTO ledger_pending VALUES ('${project}','${session}','group',1,2,1,'private');
    INSERT INTO ledger_report_causes VALUES ('${project}','${session}','cause/1','group');
    INSERT INTO ledger_publications VALUES ('pub','${project}','${session}',1,'old',1,'t','Released',1,0,NULL);
    INSERT INTO ledger_report_sections VALUES ('pub',0,'overview','{}');
    INSERT INTO ledger_notice_intents VALUES ('pub',NULL);
  `);
}

it("keeps the historical layout separate and writes one schema per stream", () => {
  for (const version of [14, 15] as const) {
    const db = fixture(version);
    expect(db.prepare("SELECT name FROM sqlite_schema WHERE name IN ('todos','todos_fts') ORDER BY name").pluck().all())
      .toEqual(version === 14 ? ["todos", "todos_fts"] : []);
    db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES (?,1,'origin')").run(session);
    expect(db.prepare("SELECT schema_version FROM roam_changes").pluck().all()).toEqual([version]);
    if (version === 14) {
      expect(() => validateRoamLayout(db, "worktree", "inspect")).toThrow(/Retired todo storage/);
    } else {
      expect(validateRoamLayout(db, "worktree", "inspect").captureSafe).toBe(true);
      expect(inspectRoamLayoutV15(db, "worktree").captureSafe).toBe(true);
    }
  }
  expect(captureSql("worktree")).toBe(captureSql("worktree", 15));
});

it("captures every durable identity with the parent generation, never a draft or FTS row", () => {
  const db = fixture();
  populate(db);
  const owner = [project, session];
  const key = (...suffix: (string | number)[]) => JSON.stringify([...owner, ...suffix]);
  const rows = db.prepare(`SELECT entity,row_key,writer_session,writer_epoch,schema_version,body_json
    FROM roam_changes ORDER BY seq`).all() as Array<{ entity: string; row_key: string; body_json: string }>;
  expect(rows.map(row => [row.entity, row.row_key])).toEqual([
    ["ledger_owners", key()], ["ledger_work", "w"], ["ledger_steps", "s"], ["ledger_assignments", "a"],
    ["ledger_events", "e"], ["ledger_references", "r"], ["ledger_operations", key('op/"')],
    ["ledger_reviews", key("x/y", "z", 1)], ["ledger_pending", key()], ["ledger_report_causes", key("cause/1")],
    ["ledger_publications", "pub"], ["ledger_report_sections", JSON.stringify(["pub", 0])], ["ledger_notice_intents", "pub"],
  ]);
  for (const row of rows) {
    expect(row).toMatchObject({ writer_session: session, writer_epoch: 7, schema_version: 15 });
    const source = db.prepare(`SELECT * FROM ${row.entity}`).get() as Record<string, unknown>;
    delete source.lease_id;
    expect(JSON.parse(row.body_json)).toEqual(source);
  }
  expect(db.prepare("SELECT count(*) FROM roam_versions").pluck().get()).toBe(13);
});

it("guards both indirect parents, immutable identities and historical records", () => {
  const db = fixture();
  populate(db);
  db.exec(`INSERT INTO ledger_owners VALUES ('${project}','native',1,2);
    INSERT INTO ledger_work(id,project,session_id,display_number,goal,normalized_goal,done_when,state,
      revision,owner_revision,created_at,updated_at) VALUES ('n','${project}','native',1,'Ship','ship','Done','next',1,1,'t','t');
    INSERT INTO ledger_steps VALUES ('native-step','n',1,'verify','pending',NULL,NULL)`);
  for (const state of ["frozen", "retired"]) {
    db.prepare("UPDATE roam_sessions SET state=?").run(state);
    for (const sql of [
      "INSERT INTO ledger_steps VALUES ('new','w',2,'test','pending',NULL,NULL)",
      "UPDATE ledger_steps SET work_id='w' WHERE id='native-step'",
      "UPDATE ledger_assignments SET ended_at='now'", "DELETE FROM ledger_references",
      "INSERT INTO ledger_report_sections VALUES ('pub',1,'w','{}')",
      "UPDATE ledger_notice_intents SET acknowledged_at='t'", "DELETE FROM ledger_pending",
    ]) expect(() => db.exec(sql)).toThrow(/frozen/);
  }
  db.exec("UPDATE roam_sessions SET state='active'");
  for (const sql of [
    "UPDATE ledger_work SET display_number=2 WHERE id='w'", "UPDATE ledger_steps SET work_id='n' WHERE id='s'",
    "UPDATE ledger_assignments SET generation=2", "UPDATE ledger_references SET id='new'",
    "UPDATE ledger_operations SET digest='new'", "UPDATE ledger_report_causes SET group_id='new'",
    "UPDATE ledger_events SET result='new'", "UPDATE ledger_reviews SET reason='new'",
    "UPDATE ledger_publications SET headline='new'", "UPDATE ledger_report_sections SET payload='[]'",
  ]) expect(() => db.exec(sql)).toThrow(/identity|immutable/);
  expect(db.prepare("SELECT count(*) FROM roam_changes").pluck().get()).toBe(13);
});

it("keeps lease churn local, preserves requests and stamps indirect tombstones", () => {
  const db = fixture();
  populate(db);
  db.exec(`UPDATE ledger_pending SET lease_id='draft';
    INSERT INTO ledger_snapshot_leases VALUES ('draft','group','run','home',2,NULL,NULL,1);
    INSERT INTO ledger_snapshot_sources VALUES ('draft','w',1);
    INSERT INTO ledger_draft_parts VALUES ('draft','part','{}');
    UPDATE ledger_references SET label='changed';
    UPDATE ledger_pending SET requested_revision=3;
    UPDATE ledger_notice_intents SET acknowledged_at='now';
    DELETE FROM ledger_notice_intents;
    DELETE FROM ledger_report_sections;
    DELETE FROM ledger_references;
    DELETE FROM ledger_assignments;`);
  expect(db.prepare("SELECT count(*) FROM ledger_draft_parts").pluck().get()).toBe(0);
  const changes = db.prepare(`SELECT entity,row_key,op,json_extract(body_json,'$.acknowledged_at') AS ack
    FROM roam_changes WHERE seq>13 AND writer_session=? AND writer_epoch=7 ORDER BY seq`).all(session);
  expect(changes).toEqual([
    { entity: "ledger_references", row_key: "r", op: "put", ack: null },
    { entity: "ledger_pending", row_key: JSON.stringify([project, session]), op: "put", ack: null },
    { entity: "ledger_notice_intents", row_key: "pub", op: "put", ack: "now" },
    { entity: "ledger_notice_intents", row_key: "pub", op: "delete", ack: null },
    { entity: "ledger_report_sections", row_key: '["pub",0]', op: "delete", ack: null },
    { entity: "ledger_references", row_key: "r", op: "delete", ack: null },
    { entity: "ledger_assignments", row_key: "a", op: "delete", ack: null },
  ]);
  expect(db.prepare("SELECT count(*) FROM roam_changes WHERE body_json LIKE '%lease_id%'").pluck().get()).toBe(0);
  expect(db.prepare("SELECT count(*) FROM ledger_status_fts").pluck().get()).toBe(0);
});

it("indexes imported rows without echoing changes and keeps review revisions distinct", () => {
  const db = fixture();
  db.exec("UPDATE roam_meta SET importing=1; UPDATE roam_sessions SET state='retired'");
  populate(db);
  expect(db.prepare("SELECT count(*) FROM roam_changes").pluck().get()).toBe(0);
  expect(db.prepare("SELECT headline FROM ledger_status_fts WHERE ledger_status_fts MATCH 'Released'").pluck().get()).toBe("Released");
  expect(db.prepare("SELECT label FROM ledger_reference_fts WHERE ledger_reference_fts MATCH 'label'").pluck().get()).toBe("label");
  db.exec(`UPDATE roam_meta SET importing=0; UPDATE roam_sessions SET state='active';
    INSERT INTO ledger_reviews VALUES ('${project}','${session}','x/y','z','archive',1,'digest',2,3,'end','d','t','completed','done',NULL);
    INSERT INTO ledger_reviews VALUES ('${project}','${session}','x','y/z','archive',1,'digest',1,4,'other','d','t','pending-review','why',NULL)`);
  expect(db.prepare("SELECT row_key FROM roam_changes ORDER BY seq").pluck().all()).toEqual([
    JSON.stringify([project, session, "x/y", "z", 2]), JSON.stringify([project, session, "x", "y/z", 1]),
  ]);
});

it("refuses to stamp a registered writer's change with another project's identity", () => {
  const db = fixture();
  expect(() => db.prepare("INSERT INTO ledger_owners VALUES ('wrong',?,1,1)").run(session)).toThrow(/project/);
  populate(db);
  db.exec("UPDATE roam_meta SET store_key='other'");
  expect(() => db.exec("UPDATE ledger_assignments SET ended_at='now'")).toThrow(/project/);
  expect(() => db.exec("DELETE FROM ledger_notice_intents")).toThrow(/project/);
  expect(db.prepare("SELECT count(*) FROM roam_changes").pluck().get()).toBe(13);
});

it("pins the schema 15 trigger bytes already installed on disk", () => {
  expect(runtimeTriggers.GENERATED_V15_TRIGGERS).toBeDefined();
  const hash = (value: string) => createHash("sha256").update(value).digest("hex");
  const expected = {
    global: "a519071ade06829047a3b1ac895cbfc73e224d336124ed707a8c92695e519eb4",
    repo: "5a6a755ff5ba539d6a710203e7ca642dcad1a7d152a245639437c1b03bca5524",
    worktree: "8daeffab0fc13a7e27ff1ab250532a8d1046de34631abde6bcb8021d45d7b9af",
  };
  for (const scope of ["global", "repo", "worktree"] as const) {
    expect(hash(runtimeTriggers.GENERATED_V15_TRIGGERS[scope].map(trigger => trigger.sql).join("\n"))).toBe(expected[scope]);
  }
  expect(hash(runtimeTriggers.GENERATED_V15_SESSION_ROW_TRIGGERS.map(trigger => trigger.sql).join("\n")))
    .toBe("23d1e0254b497a3278ab2460b49cf4878ff9d22216e1f1e3cc57ea3b75be151f");
  expect(hash(JSON.stringify(runtimeTriggers.GENERATED_V15_TRIGGERS)))
    .toBe("a5bb676c4ae40dedbab43edb898d191b56dac6d8d02c5df126030880866e2973");
});

it("generates one consistent v15 stream across scopes and the optional session rows", () => {
  for (const scope of ["worktree", "global", "repo"] as const) {
    expect(GENERATED_V15_TRIGGERS[scope].map(t => t.sql).join("\n")).toBe(captureSql(scope, 15));
    expect(GENERATED_CAPTURE_SQL[scope]).toBe(captureSql(scope, 14));
    expect(GENERATED_CAPTURE_SQL[scope]).not.toContain("ledger_");
  }
  expect(GENERATED_V15_SESSION_ROW_TRIGGERS.map(t => t.sql).join("\n")).toBe(sessionRowsCaptureSql(15));
  const db = fixture();
  expect(inspectRoamLayoutV15(db, "worktree")).toMatchObject({ captureSafe: true, sessionRowsActive: false });
  for (const entity of SESSION_ROW_ENTITIES) db.exec(`CREATE UNIQUE INDEX ${sessionRowKeyIndex(entity)} ON ${entity}(roam_key)`);
  for (const { sql } of GENERATED_V15_SESSION_ROW_TRIGGERS) db.exec(sql);
  db.prepare("INSERT INTO status_reports(session_id,version,report_json,created_at) VALUES (?,1,'{}',1)").run(session);
  expect(db.prepare("SELECT schema_version FROM roam_changes").pluck().all()).toEqual([15]);
  expect(inspectRoamLayoutV15(db, "worktree")).toMatchObject({ captureSafe: true, sessionRowsActive: true });
  db.exec("DROP TRIGGER roam_status_reports_capture_ad");
  expect(inspectRoamLayoutV15(db, "worktree")).toMatchObject({ captureSafe: false, triggerDrift: ["roam_status_reports_capture_ad"] });
});

it("checks local, immutable and capture triggers exactly without changing the inspected store", () => {
  const db = fixture();
  expect(inspectRoamLayoutV15(db, "worktree").captureSafe).toBe(true);
  db.exec(`DROP TRIGGER ledger_work_fts_insert;
    DROP TRIGGER ledger_reviews_immutable;
    CREATE TRIGGER ledger_reviews_immutable BEFORE UPDATE ON ledger_reviews BEGIN SELECT 1; END;
    DROP TRIGGER ledger_discard_snapshot;
    DROP TRIGGER ledger_report_sections_remove;
    DROP TRIGGER roam_ledger_steps_capture_ad;
    CREATE TRIGGER ledger_extra AFTER DELETE ON ledger_pending BEGIN SELECT 1; END;`);
  expect(inspectRoamLayoutV15(db, "worktree")).toMatchObject({ captureSafe: false, triggerDrift: [
    "ledger_discard_snapshot", "ledger_extra", "ledger_report_sections_remove", "ledger_reviews_immutable",
    "ledger_work_fts_insert", "roam_ledger_steps_capture_ad",
  ] });
  expect(db.prepare("SELECT capture_enabled,problem FROM roam_meta").get()).toEqual({ capture_enabled: 1, problem: null });
});

it("does not certify a missing tuple index, changed partial uniqueness or broken projection", () => {
  const db = fixture();
  for (const sql of [
    "DROP INDEX idx_ledger_reviews_roam_key; CREATE INDEX idx_ledger_reviews_roam_key ON ledger_reviews(roam_key)",
    "DROP INDEX ledger_current_assignment; CREATE UNIQUE INDEX ledger_current_assignment ON ledger_assignments(step_id)",
    "DROP VIEW ledger_status_projection; CREATE VIEW ledger_status_projection AS SELECT 1",
    "DROP TABLE ledger_reference_fts",
  ]) {
    db.exec("SAVEPOINT drift");
    db.exec(sql);
    expect(() => inspectRoamLayoutV15(db, "worktree")).toThrow(/ledger_/);
    db.exec("ROLLBACK TO drift; RELEASE drift");
  }
  expect(inspectRoamLayoutV15(db, "worktree").captureSafe).toBe(true);
});

it("rejects unresolved child changes rather than silently dropping them with deferred foreign keys", () => {
  const db = fixture();
  populate(db);
  db.exec("BEGIN; PRAGMA defer_foreign_keys=ON");
  try {
    expect(() => db.exec("INSERT INTO ledger_steps VALUES ('lost','missing',1,'verify','pending',NULL,NULL)")).toThrow(/owner/);
    db.exec("DELETE FROM ledger_publications");
    expect(() => db.exec("DELETE FROM ledger_report_sections")).toThrow(/owner/);
    expect(() => db.exec("DELETE FROM ledger_notice_intents")).toThrow(/owner/);
  } finally {
    db.exec("ROLLBACK");
  }
  expect(db.prepare("SELECT count(*) FROM roam_changes").pluck().get()).toBe(13);
});

it("can insert each portable projection in dependency order and remove it in reverse", () => {
  const from = fixture();
  populate(from);
  const to = fixture();
  to.exec("UPDATE roam_meta SET importing=1");
  for (const entity of LEDGER_ENTITIES) {
    const { table, key, columns, generatedKey, owner } = LEDGER_DESCRIPTORS[entity];
    const row = from.prepare("SELECT row_key,body_json FROM roam_changes WHERE entity=?").get(entity) as { row_key: string; body_json: string };
    const portable = JSON.parse(row.body_json);
    const writable = columns.filter(name => !generatedKey || name !== key);
    to.prepare(`INSERT INTO ${table}(${writable.join()}) VALUES (${writable.map(() => "?").join()})`).run(...writable.map(name => portable[name]));
    expect(to.prepare(`SELECT ${columns.join()} FROM ${table} AS source WHERE source.${key}=?
      AND ${ledgerOwnerSql(owner, "source", "project")}=? AND ${ledgerOwnerSql(owner, "source", "session_id")}=?`)
      .get(row.row_key, project, session)).toEqual(portable);
  }
  expect(to.prepare("SELECT lease_id FROM ledger_pending").pluck().get()).toBeNull();
  expect(to.prepare("SELECT headline FROM ledger_status_fts").pluck().get()).toBe("Released");
  expect(to.prepare("SELECT count(*) FROM roam_changes").pluck().get()).toBe(0);
  to.exec("UPDATE roam_meta SET importing=0");
  for (const entity of [...LEDGER_ENTITIES].reverse()) to.exec(`DELETE FROM ${entity}`);
  expect(to.prepare("SELECT entity FROM roam_changes WHERE op='delete' AND writer_session=? AND writer_epoch=7 ORDER BY seq DESC")
    .pluck().all(session)).toEqual(LEDGER_ENTITIES);
});
