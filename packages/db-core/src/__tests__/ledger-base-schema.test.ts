import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { openDb, type Db } from "../db";
import * as roam from "../roam/schema";
import type { Scope } from "../roam/types";
import * as schema from "../schema";

const machine = "00000000-0000-4000-8000-000000000001";
const base = { global: schema.GLOBAL_SCHEMA, repo: schema.REPO_SCHEMA, worktree: schema.WORKTREE_SCHEMA };
// SHA-256 of the original SQL calls and sqlite_schema rows in creation order.
const original = {
  worktree: "18e4e5216ea9a0b3e5bab23a1b6949fe2d77510e76f3a82f437ed66fb15561da",
  repo: "ef838400cb1ead4e2393258d282c3725f6110b8ed059123a573ecc906130cf14",
  global: "9cf523f6cde5f946444e8dcdeb32119c59c03d485925e4769dba66da79b2f198",
};
const retired = new Set([
  "todos", "todos_fts", "todos_fts_data", "todos_fts_idx", "todos_fts_docsize", "todos_fts_config",
  "idx_todos_uuid", "idx_todos_session_seq",
]);

function fixture() {
  const dir = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, "base-"));
  let db: Db | undefined;
  onTestFinished(() => {
    try { db?.close(); } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  db = openDb(join(dir, "empty.db"));
  return db;
}

function layout(db: Db) {
  return db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY rowid").all() as { name: string }[];
}

function build(scope: Scope, sql: string, install: typeof roam.addRoamSchema) {
  const db = fixture();
  // Observe SQLite inputs, including reads and objects that might be dropped before inspection.
  const calls = [vi.spyOn(db.raw, "exec"), vi.spyOn(db.raw, "prepare"), vi.spyOn(db.raw, "pragma")];
  db.exec(sql);
  install(db, scope, machine);
  const statements = calls.flatMap(({ mock }) => mock.calls.map(([text], i) => ({ text, order: mock.invocationCallOrder[i] })))
    .sort((a, b) => a.order - b.order).map(call => call.text);
  for (const spy of calls) spy.mockRestore();
  expect(db.pragma("user_version")).toBe(0);
  expect(db.prepare("SELECT * FROM roam_meta").all()).toEqual([{
    id: 1, machine_id: machine, stream_id: expect.stringMatching(/^[0-9a-f-]{36}$/), store_key: null,
    hlc_ms: 0, hlc_count: 0, capture_enabled: 0, importing: 0, roamable: 1, problem: null,
  }]);
  return { db, statements, rows: layout(db) };
}

for (const scope of ["worktree", "repo", "global"] as const) {
  it(`preserves the original v14 ${scope} SQL and ordered layout`, () => {
    const { statements, rows } = build(scope, base[scope], roam.addRoamSchema);
    expect(createHash("sha256").update(JSON.stringify([statements, rows])).digest("hex")).toBe(original[scope]);
    if (scope === "worktree") {
      expect(new Set(rows.map(row => row.name).filter(name => name.includes("todos")))).toEqual(retired);
      expect(statements.join("\n")).toContain("PRAGMA table_info(todos)");
    }
  });

  it(`builds the same empty v15 ${scope} without sending any todo SQL to SQLite`, () => {
    expect.soft(schema).toHaveProperty("WORKTREE_SCHEMA_V15");
    expect(roam).toHaveProperty("addRoamSchemaV15");
    const previous = build(scope, base[scope], roam.addRoamSchema);
    const fresh = build(scope, scope === "worktree" ? schema.WORKTREE_SCHEMA_V15 : base[scope], roam.addRoamSchemaV15);
    expect(fresh.statements.join("\n")).not.toMatch(/todo/i);
    expect(fresh.rows).toEqual(previous.rows.filter(row => !retired.has(row.name)));
  });
}

it("keeps historical backfills and duplicate sequence diagnosis on v14", () => {
  const db = fixture();
  db.exec(schema.WORKTREE_SCHEMA);
  db.exec(`INSERT INTO todos(session_id,seq,text,created_at) VALUES ('s',1,'a',1), ('s',1,'b',2);
    INSERT INTO sessions(id,started_at) VALUES ('s',1);
    INSERT INTO runs(id,session_id,agent,status) VALUES ('r','s','worker','complete');
    INSERT INTO run_events(run_id,session_id,ts,type) VALUES ('r','s',1,'done')`);
  roam.addRoamSchema(db, "worktree", machine);
  expect(db.prepare("SELECT roamable,problem FROM roam_meta").get()).toEqual({
    roamable: 0, problem: "Duplicate todo sequence for row IDs 1,2",
  });
  expect(db.prepare("SELECT name FROM sqlite_schema WHERE name='idx_todos_session_seq'").get()).toBeUndefined();
  expect(db.prepare("SELECT count(DISTINCT uuid) FROM todos WHERE length(uuid)=32").pluck().get()).toBe(2);
  expect(db.prepare("SELECT uuid FROM run_events").pluck().get()).toMatch(/^[0-9a-f]{32}$/);
  for (const table of ["runs", "sessions"]) {
    expect(db.prepare(`SELECT origin_machine FROM ${table}`).pluck().get()).toBe(machine);
  }
});

it("supports the caller's optional session keys and run, vector and queue indexes on v15", () => {
  expect(schema).toHaveProperty("WORKTREE_SCHEMA_V15");
  const { db } = build("worktree", schema.WORKTREE_SCHEMA_V15, roam.addRoamSchemaV15);
  db.exec(`CREATE INDEX idx_run_events_run_id ON run_events(run_id, id);
    CREATE INDEX idx_vector_map_owner ON vector_map(owner_kind, owner_id);
    CREATE INDEX idx_embed_queue_owner ON embed_queue(owner_kind, owner_id);
    INSERT INTO decisions(session_id,number,title,why,question,options_json,created_at,updated_at)
      VALUES ('s',3,'title','why','question','[]',1,1);
    INSERT INTO status_reports(session_id,version,report_json,created_at) VALUES ('s',4,'{}',1);
    INSERT INTO status_pull_requests(session_id,key,url,generation) VALUES ('s','p','url','g')`);
  for (const [table, key] of Object.entries({ decisions: "s/3", status_reports: "s/4", status_pull_requests: "s/p" })) {
    const index = `idx_${table}_roam_key`;
    db.exec(`CREATE UNIQUE INDEX ${index} ON ${table}(roam_key)`);
    expect(db.prepare(`SELECT roam_key FROM ${table} INDEXED BY ${index}`).pluck().all()).toEqual([key]);
  }
});
