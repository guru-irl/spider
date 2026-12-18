import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { openDb, type Db } from "../db";
import { installLedgerPublicationSchema } from "../ledger-publication-schema";
import { installLedgerReviewSchema } from "../ledger-review-schema";
import { installLedgerSchema } from "../ledger-schema";
import { installLedgerSnapshotSchema } from "../ledger-snapshot-schema";
import { GENERATED_V15_TRIGGERS } from "../roam/generated-v15";
import { ledgerSeedPage } from "../roam/ledger-seed";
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
