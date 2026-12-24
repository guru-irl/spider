// packages/db-core/src/__tests__/migrate.test.ts
import { describe, it, expect, afterEach } from "vitest";
import { openDb } from "../db";
import { migrate, SCHEMA_VERSION } from "../migrate";
import { scratchDbPath, cleanupScratch } from "../testutil";
import { V1, V4, V5, V10, V11, V13_CHILD_COLUMNS } from "./fixtures/historical-schemas";
import type { Db } from "../db";

function historical(db: Db, schema: string, version: number): void {
  db.exec(schema);
  db.raw.pragma(`user_version = ${version}`);
}

const opened: { close(): void }[] = [];
afterEach(() => { for (const d of opened) d.close(); opened.length = 0; cleanupScratch(); });

function tables(db: { prepare(sql: string): { all(): unknown[] } }): string[] {
  return (db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table') ORDER BY name").all() as { name: string }[]).map(r => r.name);
}

describe("migrate", () => {
  it("creates all global tables and stamps user_version", () => {
    const db = openDb(scratchDbPath("global")); opened.push(db);
    migrate(db, "global");
    const t = tables(db);
    for (const name of ["projects", "global_memory", "upstream_refs", "message_mirror", "insights"]) {
      expect(t).toContain(name);
    }
    expect(Number(db.pragma("user_version"))).toBe(SCHEMA_VERSION);
  });

  it("creates all worktree/project tables including fts + runs/run_events/events", () => {
    const db = openDb(scratchDbPath("worktree")); opened.push(db);
    migrate(db, "worktree");
    const t = tables(db);
    for (const name of ["sessions", "content", "ledger_work", "ledger_work_fts", "runs", "run_events", "events", "vector_map", "embed_queue"]) {
      expect(t).toContain(name);
    }
    // fts5 virtual tables register as tables too
    expect(t).toContain("content_fts");
    expect(t).not.toContain("memory"); // memory is repo-tier
  });

  it("seeks one writer's Ledger changes after opening an existing worktree store", () => {
    const db = openDb(scratchDbPath("ledger-writer-seek")); opened.push(db);
    migrate(db, "worktree");
    // Reproduce an existing store with the original indexes and some history.
    db.exec("DROP INDEX IF EXISTS idx_roam_changes_ledger_writer");
    const insert = db.prepare(`INSERT INTO roam_changes(change_id,entity,row_key,op,hlc_ms,hlc_count,
      origin_machine,origin_stream,writer_session,writer_epoch,schema_version,body_json)
      VALUES (?,?,?,'put',0,0,'machine','stream',?,1,15,'{}')`);
    insert.run("ordinary", "run_events", "a", "root");
    insert.run("first", "ledger_work", "b", "root");
    insert.run("other", "ledger_work", "c", "sibling");
    insert.run("second", "ledger_steps", "d", "root");
    const version = db.pragma("user_version");
    migrate(db, "worktree");

    const query = "SELECT change_id FROM roam_changes WHERE writer_session=? AND entity LIKE 'ledger_%' ORDER BY seq";
    const plan = db.prepare(`EXPLAIN QUERY PLAN ${query}`).all("root") as { detail: string }[];
    // Assert a lookup, not an index name or an elapsed-time threshold.
    expect(plan.some(row => row.detail.includes("SEARCH roam_changes") && row.detail.includes("writer_session=?"))).toBe(true);
    expect(db.prepare(query).pluck().all("root")).toEqual(["first", "second"]);
    expect(db.pragma("user_version")).toBe(version);
  });

  it("is idempotent (second run is a no-op)", () => {
    const db = openDb(scratchDbPath("idem")); opened.push(db);
    migrate(db, "project");
    expect(() => migrate(db, "project")).not.toThrow();
    expect(Number(db.pragma("user_version"))).toBe(SCHEMA_VERSION);
  });

  it("repo memory row round-trips with default status/source", () => {
    const db = openDb(scratchDbPath("mem")); opened.push(db);
    migrate(db, "repo");
    db.prepare("INSERT INTO memory (uuid, category, content, created_at) VALUES (?,?,?,?)").run("u1", "insight", "hi", Date.now());
    const row = db.prepare("SELECT status, source FROM memory WHERE uuid = ?").get("u1") as { status: string; source: string };
    expect(row).toEqual({ status: "active", source: "user" });
  });
});

describe("migrate v13 child routes", () => {
  it("keeps pre-upgrade runs print-only without inventing an intercom target", () => {
    const db = openDb(scratchDbPath("v11-runs")); opened.push(db);
    historical(db, V11.worktree, 11);
    db.exec("INSERT INTO runs (id, session_id, agent, status) VALUES ('legacy', 'owner', 'worker', 'running')");
    migrate(db, "worktree");
    expect(db.prepare("SELECT child_mode,intercom_session,pid_start_time,status FROM runs WHERE id='legacy'").get())
      .toEqual({ child_mode: "print", intercom_session: null, pid_start_time: null, status: "running" });
    expect(() => migrate(db, "worktree")).not.toThrow();
  });
  it("adds the locator to an existing global database without copying run contents", () => {
    const db = openDb(scratchDbPath("v11-routes")); opened.push(db);
    historical(db, V11.global, 11);
    migrate(db, "global");
    db.prepare("INSERT INTO run_routes (run_id,session_id,db_path) VALUES ('r','owner','fixture.db')").run();
    expect(db.prepare("SELECT session_id,db_path FROM run_routes WHERE run_id='r'").get()).toEqual({ session_id: "owner", db_path: "fixture.db" });
  });
});

describe("v13 ladder replay", () => {
  it.each([[], ["child_mode"], ["child_mode", "intercom_session"], ["child_mode", "intercom_session", "pid_start_time"]].map(fields => ({fields})))("conditionally adds missing columns without changing existing values ($fields)", ({fields}) => {
    const db = openDb(scratchDbPath("partial-v13")); opened.push(db);
    historical(db, V11.worktree, 11);
    // Fault-inject partial application of the exact v13 column definitions.
    for (const [field, definition] of V13_CHILD_COLUMNS) {
      if (fields.includes(field)) db.exec(`ALTER TABLE runs ADD COLUMN ${field} ${definition}`);
    }
    db.prepare("INSERT INTO runs (id,session_id,agent,status) VALUES ('live','owner','worker','running')").run();
    if (fields.includes("child_mode")) db.prepare("UPDATE runs SET child_mode='rpc'").run();
    db.raw.pragma("user_version = 11");
    expect(() => migrate(db, "worktree")).not.toThrow();
    expect(db.prepare("SELECT child_mode,intercom_session,pid_start_time,status FROM runs").get()).toEqual({child_mode:fields.includes("child_mode") ? "rpc" : "print",intercom_session:null,pid_start_time:null,status:"running"});
    expect(() => migrate(db, "worktree")).not.toThrow();
  });
  it("replays global routes safely and retains its existing locators", () => {
    const db = openDb(scratchDbPath("replay-routes")); opened.push(db);
    historical(db, V11.global, 11);
    db.exec("CREATE TABLE run_routes(run_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, db_path TEXT NOT NULL)");
    db.prepare("INSERT INTO run_routes VALUES ('run','owner','fixture.db')").run();
    expect(() => migrate(db,"global")).not.toThrow();
    expect(db.prepare("SELECT * FROM run_routes").all()).toEqual([{run_id:"run",session_id:"owner",db_path:"fixture.db"}]);
  });
});

describe("migrate — v11 provenance columns", () => {
  for (const scope of ["global", "repo"] as const) {
    const table = scope === "global" ? "global_memory" : "memory";
    it(`${scope} upgrades a v10 table with data to the fresh v11 column definition`, () => {
      const fresh = openDb(scratchDbPath(`v11-${scope}-fresh`)); opened.push(fresh);
      migrate(fresh, scope);
      const expected = fresh.raw.prepare(`PRAGMA table_info(${table})`).all();

      const old = openDb(scratchDbPath(`v10-${scope}`)); opened.push(old);
      historical(old, V10[scope], 10);
      old.prepare(`INSERT INTO ${table} (uuid, category, content, created_at) VALUES ('old', 'insight', 'existing rule', 1)`).run();
      migrate(old, scope);
      expect(old.raw.prepare(`PRAGMA table_info(${table})`).all()).toEqual(expected);
      expect(old.prepare(`SELECT content, justification, evidence FROM ${table} WHERE uuid='old'`).get())
        .toEqual({ content: "existing rule", justification: null, evidence: null });
    });

    it(`${scope} repairs a pre-existing v0 memory table missing the provenance columns`, () => {
      const old = openDb(scratchDbPath(`v0-${scope}`)); opened.push(old);
      // Preserve the unversioned-layout repair case using the actual pre-provenance schema.
      historical(old, V10[scope], 0);
      migrate(old, scope);
      const columns = old.raw.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
      expect(columns.slice(-3, -1).map(c => c.name)).toEqual(["justification", "evidence"]);
      expect(columns.at(-1)?.name).toBe("machine_id");
    });
  }
});

describe("migrate — thinking column (v1\u2192v2)", () => {
  it("adds runs.thinking to an existing v1 db without the column", () => {
    const db = openDb(scratchDbPath("mig-v1")); opened.push(db);
    historical(db, V1.worktree, 1);
    migrate(db, "project");
    const cols = (db.raw.prepare("PRAGMA table_info(runs)").all() as { name: string }[]).map((c) => c.name);
    expect(cols).toContain("thinking");
    expect(Number(db.pragma("user_version"))).toBe(SCHEMA_VERSION);
  });

  it("a fresh db gets thinking via the full schema", () => {
    const db = openDb(scratchDbPath("mig-fresh")); opened.push(db);
    migrate(db, "project");
    const cols = (db.raw.prepare("PRAGMA table_info(runs)").all() as { name: string }[]).map((c) => c.name);
    expect(cols).toContain("thinking");
  });
});

describe("migrate — schema v5 global/project", () => {
  // Mutation: revert scope selection to `scope === "project" ? ... : []` — global steps never run.
  it("v4 global db migrates to v5, gains delivered_at and read_at columns, preserves existing rows", () => {
    const db = openDb(scratchDbPath("mig-v4-global")); opened.push(db);
    historical(db, V4.global, 4);
    db.prepare("INSERT INTO message_mirror (from_session, to_session, kind, body, created_at) VALUES (?, ?, ?, ?, ?)").run(
      "s1", "s2", "request", "test", Date.now()
    );
    db.raw.pragma("user_version = 4");
    migrate(db, "global");
    const cols = (db.raw.prepare("PRAGMA table_info(message_mirror)").all() as { name: string }[]).map((c) => c.name);
    expect(cols).toContain("delivered_at");
    expect(cols).toContain("read_at");
    const count = (db.prepare("SELECT COUNT(*) as c FROM message_mirror").get() as { c: number }).c;
    expect(count).toBe(1);
    expect(Number(db.pragma("user_version"))).toBe(SCHEMA_VERSION);
  });

  // Mutation: drop the v5 step in PROJECT_MIGRATIONS — project v4→v5 fails.
  it("v4 project db migrates to v5 without error", () => {
    const db = openDb(scratchDbPath("mig-v4-project")); opened.push(db);
    historical(db, V4.worktree, 4);
    expect(() => migrate(db, "project")).not.toThrow();
    expect(Number(db.pragma("user_version"))).toBe(SCHEMA_VERSION);
  });

  // Mutation: change fresh schema to NOT include delivered_at/read_at → fresh != migrated.
  it("fresh global db has same message_mirror columns as migrated v4 global db", () => {
    const fresh = openDb(scratchDbPath("mig-fresh-global")); opened.push(fresh);
    migrate(fresh, "global");
    const freshCols = (fresh.raw.prepare("PRAGMA table_info(message_mirror)").all() as { name: string }[]).map((c) => c.name).sort();

    const migrated = openDb(scratchDbPath("mig-v4-parity")); opened.push(migrated);
    historical(migrated, V4.global, 4);
    migrate(migrated, "global");
    const migratedCols = (migrated.raw.prepare("PRAGMA table_info(message_mirror)").all() as { name: string }[]).map((c) => c.name).sort();

    expect(freshCols).toEqual(migratedCols);
  });

  // Mutation: make migration throw on repeat → idempotency test fails.
  it("global migration is idempotent (opening twice is a no-op)", () => {
    const db = openDb(scratchDbPath("mig-idem-global")); opened.push(db);
    migrate(db, "global");
    expect(() => migrate(db, "global")).not.toThrow();
    expect(Number(db.pragma("user_version"))).toBe(SCHEMA_VERSION);
  });
});

describe("migrate — schema v6 global repo_key", () => {
  // Mutation: remove v6 step from GLOBAL_MIGRATIONS → this test fails.
  it("v5 global db migrates to v6, gains repo_key column, preserves existing rows", () => {
    const db = openDb(scratchDbPath("mig-v5-global")); opened.push(db);
    historical(db, V5.global, 5);
    db.prepare(`INSERT INTO projects (project_key, real_path, db_path, created_at, last_seen_at)
      VALUES (?, ?, ?, ?, ?)`).run(
      "/test/key", "/test/path", "/test/path/.spider/project.db", Date.now(), Date.now()
    );
    db.raw.pragma("user_version = 5");
    migrate(db, "global");
    const cols = (db.raw.prepare("PRAGMA table_info(projects)").all() as { name: string }[]).map((c) => c.name);
    expect(cols).toContain("repo_key");
    const count = (db.prepare("SELECT COUNT(*) as c FROM projects").get() as { c: number }).c;
    expect(count).toBe(1);
    expect(Number(db.pragma("user_version"))).toBe(SCHEMA_VERSION);
  });

  // Mutation: change fresh schema to NOT include repo_key → fresh != migrated.
  it("fresh global db has same projects columns as migrated v5 global db", () => {
    const fresh = openDb(scratchDbPath("mig-fresh-v6-global")); opened.push(fresh);
    migrate(fresh, "global");
    const freshCols = (fresh.raw.prepare("PRAGMA table_info(projects)").all() as { name: string }[]).map((c) => c.name).sort();

    const migrated = openDb(scratchDbPath("mig-v5-parity")); opened.push(migrated);
    historical(migrated, V5.global, 5);
    migrate(migrated, "global");
    const migratedCols = (migrated.raw.prepare("PRAGMA table_info(projects)").all() as { name: string }[]).map((c) => c.name).sort();

    expect(freshCols).toEqual(migratedCols);
  });

  // Mutation: drop v6 from PROJECT_MIGRATIONS → project v5→v6 fails.
  it("v5 project db migrates to v6 without error", () => {
    const db = openDb(scratchDbPath("mig-v5-project")); opened.push(db);
    historical(db, V5.worktree, 5);
    expect(() => migrate(db, "project")).not.toThrow();
    expect(Number(db.pragma("user_version"))).toBe(SCHEMA_VERSION);
  });
});
