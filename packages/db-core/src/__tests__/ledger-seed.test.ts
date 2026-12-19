import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { openDb, type Db } from "../db";
import { installLedgerPublicationSchema } from "../ledger-publication-schema";
import { installLedgerReviewSchema } from "../ledger-review-schema";
import { installLedgerSchema } from "../ledger-schema";
import { installLedgerSnapshotSchema } from "../ledger-snapshot-schema";
import { GENERATED_V15_TRIGGERS } from "../roam/generated-v15";
import { ledgerSeedPage, nativeLedgerDigest } from "../roam/ledger-seed";
import type { Sha } from "../roam/upgrade-contracts";
import { seedConvertedWork } from "../roam/seed";
import { addRoamSchemaV15 } from "../roam/schema";
import { WORKTREE_SCHEMA_V15 } from "../schema";
import { scratchDbPath } from "../testutil";

const project = "worktree:example:main";
const owner = { project, sessionId: "a", epoch: 7 } as const;
const budget = 1024 * 1024;

function fixture(): Db {
  const root = mkdtempSync(join(dirname(scratchDbPath("ledger-seed")), "ledger-seed-"));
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
  db.exec(`UPDATE roam_meta SET store_key='${project}', capture_enabled=1;
    INSERT INTO roam_sessions(session_id,epoch,state) VALUES ('a',7,'active'),('b',7,'active');`);
  return db;
}

function populate(db: Db, id: "a" | "b"): void {
  const scope = `'${project}','${id}'`;
  // Put resolutions and corrections before their prerequisites in physical row order.
  const earlier = id === "a" ? -1 : -2;
  db.exec(`
    INSERT INTO ledger_owners VALUES (${scope},3,2);
    INSERT INTO ledger_work(id,project,session_id,display_number,goal,normalized_goal,done_when,state,
      revision,owner_revision,created_at,updated_at) VALUES ('w${id}',${scope},1,'Vérifier','vérifier','Done','ongoing',1,1,'t','t');
    INSERT INTO ledger_steps VALUES ('s${id}','w${id}',1,'verify','pending',NULL,NULL);
    INSERT INTO ledger_assignments VALUES ('current${id}','w${id}','s${id}','run','stage',2,'worker','t',NULL);
    INSERT INTO ledger_assignments VALUES ('old${id}','w${id}','s${id}','prior',NULL,1,'worker','t','end');
    INSERT INTO ledger_events VALUES ('e${id}',${scope},'w${id}','s${id}',1,1,'actor','source',0,'t','phase',
      'decision','why','proof','done','','{}');
    INSERT INTO ledger_references VALUES ('r${id}','w${id}','e${id}','dependency','link','destination','label',NULL,'a','reply');
    INSERT INTO ledger_operations VALUES (${scope},'op/"','digest','{}','[]');
    INSERT INTO ledger_reviews VALUES (${scope},'x/y','z','archive',1,'digest',1,2,'start','d','t','pending-review','why',NULL);
    INSERT INTO ledger_reviews(rowid,project,session_id,source,original,archive_id,source_version,source_digest,
      revision,owner_revision,operation_id,input_digest,time,disposition,reason,work_id)
      VALUES (${earlier},${scope},'x/y','z','archive',1,'digest',2,3,'finish','d','t','completed','done',NULL);
    INSERT INTO ledger_pending VALUES (${scope},'group${id}',1,3,1,'private${id}');
    INSERT INTO ledger_report_causes VALUES (${scope},'cause/1','group${id}');
    INSERT INTO ledger_snapshot_leases VALUES ('private${id}','group${id}','run','home',3,NULL,NULL,0);
    INSERT INTO ledger_snapshot_sources VALUES ('private${id}','w${id}',1);
    INSERT INTO ledger_draft_parts VALUES ('private${id}','part','{}');
    INSERT INTO ledger_publications VALUES ('z${id}',${scope},1,'old',1,'t','Published',1,0,NULL);
    INSERT INTO ledger_publications(rowid,publication_id,project,session_id,version,group_id,covered_revision,
      published_at,headline,unresolved,paused_count,corrects) VALUES (${earlier},'c${id}',${scope},2,'new',2,'t','Correction',0,0,'z${id}');
    INSERT INTO ledger_report_sections VALUES ('c${id}',0,'overview','{}');
    INSERT INTO ledger_notice_intents VALUES ('c${id}','ack');
  `);
}

// These rows represent a converted todo: one owner, work, add event and receipt.
function convertedTodo(db: Db, session: "a" | "b"): void {
  db.exec(`UPDATE roam_meta SET importing=1;
    INSERT INTO ledger_owners(project,session_id,revision,next_number) VALUES ('${project}','${session}',1,2);
    INSERT INTO ledger_work(id,project,session_id,display_number,goal,normalized_goal,done_when,state,
      next,revision,owner_revision,created_at,updated_at)
      VALUES ('w${session}','${project}','${session}',1,'Goal ${session}','Goal ${session}','Done','next','Goal ${session}',1,1,'t','t');
    INSERT INTO ledger_events(id,project,session_id,work_id,revision,owner_revision,actor,source_event_id,
      time,phase,decision,reason,evidence,result,change_json)
      VALUES ('e${session}','${project}','${session}','w${session}',1,1,'${session}','source${session}','t','add','Goal','','[]','next','{}');
    INSERT INTO ledger_operations(project,session_id,operation_id,digest,receipt_json)
      VALUES ('${project}','${session}','op${session}','digest','{}');
    UPDATE roam_meta SET importing=0;`);
}

it("digests the full portable native snapshot and an explicit empty root", () => {
  const db = fixture();
  convertedTodo(db, "a");
  const binding = { project, root: "a", input: "0".repeat(64) as Sha };
  const rows = [
    { entity: "ledger_events", key: "ea", body: { id: "ea", project, session_id: "a", work_id: "wa", step_id: null,
      revision: 1, owner_revision: 1, actor: "a", source_event_id: "sourcea", late: 0, time: "t", phase: "add",
      decision: "Goal", reason: "", evidence: "[]", result: "next", step_facts: "", change_json: "{}" } },
    { entity: "ledger_operations", key: JSON.stringify([project, "a", "opa"]), body: {
      roam_key: JSON.stringify([project, "a", "opa"]), project, session_id: "a", operation_id: "opa", digest: "digest",
      receipt_json: "{}", review_json: null } },
    { entity: "ledger_owners", key: JSON.stringify([project, "a"]), body: {
      roam_key: JSON.stringify([project, "a"]), project, session_id: "a", revision: 1, next_number: 2 } },
    { entity: "ledger_work", key: "wa", body: { id: "wa", project, session_id: "a", display_number: 1, created_at: "t",
      goal: "Goal a", normalized_goal: "Goal a", done_when: "Done", state: "next", next: "Goal a", checkpoint: null,
      reason: null, waiting_for: null, resume_when: null, outcome: null, warning: null, revision: 1, owner_revision: 1, updated_at: "t" } },
  ];
  // Build the expected canonical bytes from the literal portable records above.
  const canonical = JSON.stringify(rows, (_key, value) => value && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value);
  const expected = createHash("sha256").update(canonical).digest("hex");
  const read = db.raw.transaction(() => nativeLedgerDigest(db, binding));
  expect(read()).toBe(expected);
  expect(db.raw.transaction(() => nativeLedgerDigest(db, { ...binding, root: "b" }))())
    .toBe(createHash("sha256").update("[]").digest("hex"));
  expect(() => nativeLedgerDigest(db, binding)).toThrow(/transaction/i);
});

it("seeds only the selected home and returns its exact ordered range", () => {
  const db = fixture();
  convertedTodo(db, "a");
  convertedTodo(db, "b");
  const range = db.raw.transaction(() => seedConvertedWork(db, owner)).immediate();
  const changes = db.prepare(`SELECT seq,change_id,entity,writer_session,writer_epoch,schema_version
    FROM roam_changes ORDER BY seq`).all() as Array<{ seq: number; change_id: string; entity: string;
      writer_session: string; writer_epoch: number; schema_version: number }>;
  expect(changes.map(row => [row.seq, row.entity, row.writer_session, row.writer_epoch, row.schema_version])).toEqual([
    [1, "ledger_owners", "a", 7, 15], [2, "ledger_work", "a", 7, 15],
    [3, "ledger_events", "a", 7, 15], [4, "ledger_operations", "a", 7, 15],
  ]);
  expect(new Set(changes.map(row => row.change_id)).size).toBe(4);
  expect(range).toEqual({ after: 0, through: 4, ids: changes.map(row => row.change_id) });
  expect(db.prepare("SELECT count(*) FROM roam_versions").pluck().get()).toBe(4);
});

it("seeds all converted rows in a two item home", () => {
  const db = fixture();
  convertedTodo(db, "a");
  db.exec(`UPDATE roam_meta SET importing=1;
    UPDATE ledger_owners SET revision=2,next_number=3 WHERE project='${project}' AND session_id='a';
    INSERT INTO ledger_work(id,project,session_id,display_number,goal,normalized_goal,done_when,state,
      next,revision,owner_revision,created_at,updated_at)
      VALUES ('wa2','${project}','a',2,'Second','Second','Done','next','Second',1,2,'t','t');
    INSERT INTO ledger_events(id,project,session_id,work_id,revision,owner_revision,actor,source_event_id,
      time,phase,decision,reason,evidence,result,change_json)
      VALUES ('ea2','${project}','a','wa2',1,2,'a','sourcea2','t','add','Second','','[]','next','{}');
    INSERT INTO ledger_operations(project,session_id,operation_id,digest,receipt_json)
      VALUES ('${project}','a','opa2','digest','{}');
    UPDATE roam_meta SET importing=0;`);
  const range = db.raw.transaction(() => seedConvertedWork(db, owner)).immediate();
  const rows = db.prepare("SELECT seq,change_id,entity FROM roam_changes ORDER BY seq").all() as
    Array<{ seq: number; change_id: string; entity: string }>;
  expect(rows.map(row => row.entity)).toEqual([
    "ledger_owners", "ledger_work", "ledger_work", "ledger_events", "ledger_events", "ledger_operations", "ledger_operations",
  ]);
  expect(range).toEqual({ after: 0, through: 7, ids: rows.map(row => row.change_id) });
});

it("seeds all rows when a converted home spans multiple pages", () => {
  const db = fixture();
  db.exec(`UPDATE roam_meta SET importing=1;
    INSERT INTO ledger_owners(project,session_id,revision,next_number) VALUES ('${project}','a',86,87);
    WITH RECURSIVE nums(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM nums WHERE n<86)
      INSERT INTO ledger_work(id,project,session_id,display_number,goal,normalized_goal,done_when,state,
        revision,owner_revision,created_at,updated_at)
      SELECT 'w'||n,'${project}','a',n,'goal'||n,'goal'||n,'done','next',1,n,'t','t' FROM nums;
    INSERT INTO ledger_events(id,project,session_id,work_id,revision,owner_revision,actor,source_event_id,
      time,phase,decision,reason,evidence,result,change_json)
      SELECT 'e'||display_number,project,session_id,id,1,display_number,'a','source'||display_number,
        't','add',goal,'','[]','next','{}' FROM ledger_work;
    INSERT INTO ledger_operations(project,session_id,operation_id,digest,receipt_json)
      SELECT project,session_id,'op'||display_number,'digest','{}' FROM ledger_work;
    UPDATE roam_meta SET importing=0;`);
  const range = db.raw.transaction(() => seedConvertedWork(db, owner)).immediate();
  const changes = db.prepare("SELECT seq,change_id,entity FROM roam_changes ORDER BY seq").all() as
    Array<{ seq: number; change_id: string; entity: string }>;
  expect(range).toEqual({ after: 0, through: 259, ids: changes.map(row => row.change_id) });
  expect(changes.map(row => row.seq)).toEqual(Array.from({ length: 259 }, (_, index) => index + 1));
  expect(["ledger_owners", "ledger_work", "ledger_events", "ledger_operations"].map(entity =>
    changes.filter(row => row.entity === entity).length)).toEqual([1, 86, 86, 86]);
  expect(db.prepare("SELECT count(*) FROM roam_versions").pluck().get()).toBe(259);
});

it.each(["already captured", "unexpected dependent"] as const)("refuses %s instead of emitting a partial seed", issue => {
  const db = fixture();
  convertedTodo(db, "a");
  if (issue === "already captured") {
    // Capture one body and version through the real v15 trigger.
    db.exec("UPDATE ledger_work SET goal='Edited' WHERE id='wa'");
  } else {
    db.exec("UPDATE roam_meta SET importing=1; INSERT INTO ledger_steps VALUES ('sa','wa',1,'Check','pending',NULL,NULL); UPDATE roam_meta SET importing=0");
  }
  const before = db.prepare("SELECT * FROM roam_changes ORDER BY seq").all();
  expect(() => db.raw.transaction(() => {
    seedConvertedWork(db, owner);
  }).immediate()).toThrow(/seed|convert/i);
  expect(db.prepare("SELECT * FROM roam_changes ORDER BY seq").all()).toEqual(before);
});

it("records a zero seed at the current cut without creating an owner or a batch", () => {
  const db = fixture();
  convertedTodo(db, "b");
  db.raw.transaction(() => {
    seedConvertedWork(db, { ...owner, sessionId: "b" });
  }).immediate();
  const range = db.raw.transaction(() => seedConvertedWork(db, owner)).immediate();
  expect(range).toEqual({ after: 4, through: 4, ids: [] });
  expect(db.prepare("SELECT count(*) FROM ledger_owners WHERE session_id='a'").pluck().get()).toBe(0);
  expect(db.prepare("SELECT count(*) FROM roam_changes").pluck().get()).toBe(4);
});

it("refuses zero when an absent item has existing Ledger history", () => {
  const db = fixture();
  convertedTodo(db, "a");
  db.exec(`UPDATE ledger_work SET goal='Edited' WHERE id='wa';
    UPDATE roam_meta SET importing=1;
    DELETE FROM ledger_events WHERE id='ea';
    DELETE FROM ledger_operations WHERE session_id='a';
    DELETE FROM ledger_work WHERE id='wa';
    DELETE FROM ledger_owners WHERE session_id='a';
    UPDATE roam_meta SET importing=0;`);
  expect(db.prepare("SELECT count(*) FROM ledger_work").pluck().get()).toBe(0);
  const before = db.prepare("SELECT * FROM roam_changes ORDER BY seq").all();
  expect(before).toHaveLength(1);
  expect(() => db.raw.transaction(() => seedConvertedWork(db, owner)).immediate()).toThrow(/seed|convert/i);
  expect(db.prepare("SELECT * FROM roam_changes ORDER BY seq").all()).toEqual(before);
});

it("refuses an untraceable Ledger version instead of certifying zero", () => {
  const db = fixture();
  db.exec(`INSERT INTO roam_versions(entity,row_key,change_id,hlc_ms,hlc_count,origin_machine,origin_stream,deleted)
    VALUES ('ledger_work','missing','missing-change',0,0,'origin','stream',0)`);
  expect(() => db.raw.transaction(() => seedConvertedWork(db, owner)).immediate()).toThrow(/seed|convert/i);
  expect(db.prepare("SELECT count(*) FROM roam_changes").pluck().get()).toBe(0);
  expect(db.prepare("SELECT row_key FROM roam_versions").pluck().all()).toEqual(["missing"]);
});

it("rolls back the first failed seed insert and leaves the converted rows intact", () => {
  const db = fixture();
  convertedTodo(db, "a");
  db.exec("CREATE TRIGGER fail_seed BEFORE INSERT ON roam_changes BEGIN SELECT RAISE(ABORT, 'seed fault'); END");
  expect(() => db.raw.transaction(() => {
    seedConvertedWork(db, owner);
  }).immediate()).toThrow("seed fault");
  expect(db.prepare("SELECT count(*) FROM roam_changes").pluck().get()).toBe(0);
  expect(db.prepare("SELECT count(*) FROM roam_versions").pluck().get()).toBe(0);
  expect(db.prepare("SELECT id FROM ledger_work").pluck().all()).toEqual(["wa"]);
});

it("rolls back earlier seed rows when a later insertion fails", () => {
  const db = fixture();
  convertedTodo(db, "a");
  db.exec(`CREATE TEMP TRIGGER fail_later BEFORE INSERT ON main.roam_changes
    WHEN (SELECT count(*) FROM main.roam_changes)>=2 BEGIN SELECT RAISE(ABORT, 'later seed fault'); END`);
  expect(() => db.raw.transaction(() => seedConvertedWork(db, owner)).immediate()).toThrow("later seed fault");
  expect(db.prepare("SELECT * FROM roam_changes").all()).toEqual([]);
  expect(db.prepare("SELECT * FROM roam_versions").all()).toEqual([]);
  expect(db.prepare("SELECT id FROM ledger_work").pluck().all()).toEqual(["wa"]);
});

it("matches portable capture for just the authorized owner, in replay order, without writing", () => {
  const db = fixture();
  expect(db.prepare("SELECT name FROM sqlite_schema WHERE name IN ('todos','todos_fts')").all()).toEqual([]);
  db.transaction(() => {
    populate(db, "b");
    populate(db, "a");
    // Keep capture as an independent body oracle but simulate a store awaiting its first seed.
    db.exec("DELETE FROM roam_versions");
    const changes = db.prepare("SELECT total_changes()").pluck();
    const before = changes.get();
    const page = ledgerSeedPage(db, owner, budget);
    expect(changes.get()).toBe(before);
    expect(page.complete).toBe(true);
    const key = (...suffix: (string | number)[]) => JSON.stringify([project, "a", ...suffix]);
    expect(page.rows.map(row => [row.entity, row.row_key])).toEqual([
      ["ledger_owners", key()], ["ledger_work", "wa"], ["ledger_steps", "sa"],
      ["ledger_assignments", "olda"], ["ledger_assignments", "currenta"], ["ledger_events", "ea"],
      ["ledger_references", "ra"], ["ledger_operations", key('op/"')],
      ["ledger_reviews", key("x/y", "z", 1)], ["ledger_reviews", key("x/y", "z", 2)],
      ["ledger_pending", key()], ["ledger_report_causes", key("cause/1")],
      ["ledger_publications", "za"], ["ledger_publications", "ca"],
      ["ledger_report_sections", '["ca",0]'], ["ledger_notice_intents", "ca"],
    ]);
    const captured = db.prepare(`SELECT body_json FROM roam_changes WHERE writer_session='a' AND writer_epoch=7
      AND schema_version=15 AND entity=? AND row_key=?`).pluck();
    for (const row of page.rows) {
      expect(row.body_json).toBe(captured.get(row.entity, row.row_key));
      expect(row.bytes).toBe(Buffer.byteLength(row.body_json));
      expect(row.body_json).not.toContain("lease_id");
    }
    expect(JSON.parse(page.rows.at(-1)!.body_json).acknowledged_at).toBe("ack");
  })();
});

it("refuses an unstable snapshot, the wrong store, stale membership and invalid budgets", () => {
  const db = fixture();
  expect(() => ledgerSeedPage(db, owner, budget)).toThrow(/transaction/i);
  db.transaction(() => {
    populate(db, "a");
    expect(() => ledgerSeedPage(db, { ...owner, project: "worktree:example:other" }, budget)).toThrow(/owner|store/i);
    expect(() => ledgerSeedPage(db, { ...owner, epoch: 6 }, budget)).toThrow(/owner|active/i);
    expect(() => ledgerSeedPage(db, { ...owner, sessionId: "absent" }, budget)).toThrow(/owner|active/i);
    for (const limit of [0, -1, 1.5, Infinity]) expect(() => ledgerSeedPage(db, owner, limit)).toThrow();
    db.exec("UPDATE roam_meta SET store_key='worktree:example:other'");
    expect(() => ledgerSeedPage(db, { ...owner, project: "worktree:example:other" }, budget)).toThrow(/owner|store/i);
    db.exec(`UPDATE roam_meta SET store_key='${project}',capture_enabled=0`);
    expect(() => ledgerSeedPage(db, owner, budget)).toThrow(/owner|active/i);
    db.exec("UPDATE roam_meta SET capture_enabled=1; UPDATE roam_sessions SET state='frozen' WHERE session_id='a'");
    expect(() => ledgerSeedPage(db, owner, budget)).toThrow(/owner|active/i);
  })();
});

it("does not conflate an invalid session ID with a stored replacement character", () => {
  const db = fixture();
  db.transaction(() => {
    db.prepare("INSERT INTO roam_sessions(session_id,epoch,state) VALUES (?,7,'active')").run("\uFFFD");
    expect(() => ledgerSeedPage(db, { ...owner, sessionId: "\uD800" }, budget)).toThrow(/owner|session/i);
  })();
});

it("honors UTF-8 byte boundaries, allows one large first row and skips captured versions", () => {
  const db = fixture();
  db.transaction(() => {
    populate(db, "a");
    expect(ledgerSeedPage(db, owner, budget)).toEqual({ rows: [], complete: true });
    db.exec("DELETE FROM roam_versions WHERE entity IN ('ledger_owners','ledger_work')");
    const bytes = db.prepare(`SELECT sum(length(CAST(body_json AS BLOB))) FROM roam_changes
      WHERE entity IN ('ledger_owners','ledger_work')`).pluck().get() as number;
    for (const limit of [1, bytes - 1]) {
      const page = ledgerSeedPage(db, owner, limit);
      expect(page.rows.map(row => row.entity)).toEqual(["ledger_owners"]);
      expect(page.complete).toBe(false);
    }
    const exact = ledgerSeedPage(db, owner, bytes);
    expect(exact.rows.map(row => row.entity)).toEqual(["ledger_owners", "ledger_work"]);
    expect(exact.complete).toBe(true);
  })();
});

it("resumes past crowded parents, events and children using only committed versions", () => {
  const db = fixture();
  db.transaction(() => {
    populate(db, "b");
    populate(db, "a");
    db.exec(`WITH RECURSIVE numbers(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM numbers WHERE n<257)
      INSERT INTO ledger_work(id,project,session_id,display_number,goal,normalized_goal,done_when,state,
        revision,owner_revision,created_at,updated_at)
        SELECT 'item'||n,'${project}','a',n+1,'goal'||n,'goal'||n,'done','next',1,n+3,'t','t' FROM numbers;
      INSERT INTO ledger_events SELECT 'extra'||id,project,session_id,id,NULL,1,owner_revision,'actor','src'||id,0,'t',
        'phase','decision','why','proof','done','','{}' FROM ledger_work WHERE id LIKE 'item%';
      INSERT INTO ledger_references SELECT 'ref'||id,work_id,id,'dependency','link','destination','label',NULL,'b','reply'
        FROM ledger_events WHERE id LIKE 'extra%';
      DELETE FROM roam_versions;`);
  })();
  const mark = db.prepare(`INSERT INTO roam_versions SELECT entity,row_key,change_id,hlc_ms,hlc_count,origin_machine,origin_stream,0
    FROM roam_changes WHERE writer_session='a' AND entity=? AND row_key=?`);
  const next = db.transaction(() => {
    const page = ledgerSeedPage(db, owner, budget);
    for (const row of page.rows) expect(mark.run(row.entity, row.row_key).changes).toBe(1);
    return page;
  });
  const pages = [next(), next(), next(), next()];
  expect(pages.map(page => [page.rows.length, page.complete])).toEqual([
    [256, false], [256, false], [256, false], [19, true],
  ]);
  const rows = pages.flatMap(page => page.rows);
  expect(rows.filter(row => row.entity === "ledger_work")).toHaveLength(258);
  expect(rows.filter(row => row.entity === "ledger_events")).toHaveLength(258);
  expect(rows.filter(row => row.entity === "ledger_references")).toHaveLength(258);
  expect(rows.at(-1)?.row_key).toBe("ca");
  expect(next()).toEqual({ rows: [], complete: true });
});
