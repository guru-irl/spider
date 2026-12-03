// packages/db-core/src/__tests__/schema-migration-parity.test.ts
//
// Guards the defect class that broke every existing install:
// `session_bindings` was added to GLOBAL_SCHEMA (used only for user_version === 0)
// with no corresponding GLOBAL_MIGRATIONS step. Fresh installs got the table;
// every EXISTING db did not, and `resolveProject -> getBinding` throws
// "no such table: session_bindings" on the hot path, so EVERY spider action died.
//
// The whole suite missed it because every other test builds a fresh db, which
// takes the `user_version === 0` branch and therefore always has every table.
//
// These tests take the OTHER branch on purpose: start a db at an old version and
// migrate it forward, then require its table set to match a fresh db's. Any future
// table added to a *_SCHEMA without a migration step fails here, by name.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { openDbAt } from "../registry";
import { openDb } from "../db";
import { migrate, SCHEMA_VERSION } from "../migrate";
import { validateRoamLayout } from "../roam/layout";
import { V10, V11, V12, V13 } from "./fixtures/historical-schemas";
import { migrate as migrateV13 } from "./fixtures/historical-v13-migrate";
import DatabaseConstructor from "better-sqlite3";

const scratchRoot = join(dirname(fileURLToPath(import.meta.url)), "..", ".spider", "scratch");
let scratch: string;

beforeEach(() => {
  mkdirSync(scratchRoot, { recursive: true });
  scratch = mkdtempSync(join(scratchRoot, "parity-"));
});
afterEach(() => {
  rmSync(scratch, { recursive: true, force: true });
});

/** Real user tables, ignoring sqlite/fts/vec internals we do not own. */
function tablesOf(dbPath: string): string[] {
  const raw = new DatabaseConstructor(dbPath, { readonly: true });
  const rows = raw
    .prepare(
      `SELECT name FROM sqlite_master
       WHERE type='table'
         AND name NOT LIKE 'sqlite_%'
         AND name NOT LIKE '%_fts_%'
         AND name NOT LIKE 'vectors%'
       ORDER BY name`,
    )
    .all() as Array<{ name: string }>;
  raw.close();
  return rows.map((r) => r.name);
}

const TIERS = ["global", "repo", "worktree"] as const;

function schemaShape(db: ReturnType<typeof openDbAt>) {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as Array<{ name: string }>;
  return tables.map(({ name }) => ({ name, columns: db.prepare(`PRAGMA table_info(${name})`).all() }));
}

// These schemas are captured from the matching deployed revisions.
const MAIN_SCHEMAS = { 11: V11, 12: V12 } as const;

describe("v13 fresh and deployed-main migration parity", () => {
  it.each(TIERS)("fresh %s DB is v13", scope => {
    const prior = openDb(join(scratch, `v13-fresh-${scope}.db`));
    try {
      migrateV13(prior, scope);
      expect(Number(prior.pragma("user_version"))).toBe(13);
    } finally { prior.close(); }
    const current = openDbAt(join(scratch, `v14-fresh-${scope}.db`), scope);
    try { expect(Number(current.pragma("user_version"))).toBe(14); }
    finally { current.close(); }
  });

  it.each(TIERS.flatMap(scope => ([11, 12] as const).map(version => ({ scope, version }))))(
    "$scope main v$version reaches v13 with fresh schema and a no-op second migration", ({ scope, version }) => {
      const freshV13 = openDb(join(scratch, `fresh-v13-${scope}-${version}.db`));
      migrateV13(freshV13, scope);
      const expected = schemaShape(freshV13); freshV13.close();
      const freshV14 = openDbAt(join(scratch, `fresh-v14-${scope}-${version}.db`), scope);
      const expectedV14 = schemaShape(freshV14); freshV14.close();
      const p = join(scratch, `main-${scope}-${version}.db`);
      const raw = new DatabaseConstructor(p);
      raw.exec(MAIN_SCHEMAS[version][scope]);
      if (scope === "worktree") raw.exec("INSERT INTO runs (id, session_id, agent, status) VALUES ('legacy', 'owner', 'worker', 'running')");
      if (scope === "global") expect(raw.prepare("SELECT name FROM sqlite_master WHERE name='run_routes'").get()).toBeUndefined();
      if (scope === "worktree") expect((raw.prepare("PRAGMA table_info(runs)").all() as Array<{name:string}>).map(c => c.name)).not.toContain("child_mode");
      raw.pragma(`user_version = ${version}`); raw.close();
      const db = openDb(p);
      try {
        migrateV13(db, scope);
        expect(schemaShape(db)).toEqual(expected);
        expect(Number(db.pragma("user_version"))).toBe(13);
        if (scope === "worktree") expect(db.prepare("SELECT status, child_mode, intercom_session, pid_start_time FROM runs WHERE id='legacy'").get()).toEqual({ status: "running", child_mode: "print", intercom_session: null, pid_start_time: null });
        const before = { changes: db.prepare("SELECT total_changes() AS count").get(), schemaVersion: db.pragma("schema_version") };
        migrateV13(db, scope);
        expect(schemaShape(db)).toEqual(expected);
        expect({ changes: db.prepare("SELECT total_changes() AS count").get(), schemaVersion: db.pragma("schema_version") }).toEqual(before);
        migrate(db, scope);
        expect(Number(db.pragma("user_version"))).toBe(14);
        expect(schemaShape(db)).toEqual(expectedV14);
      } finally { db.close(); }
    },
  );
});

function fullSchemaShape(raw: DatabaseConstructor.Database) {
  const objects = raw.prepare("SELECT type, name, sql FROM sqlite_master ORDER BY type, name").all() as Array<{type: string; name: string; sql: string | null}>;
  return objects.map(({type, name, sql}) => type === "table"
    ? { type, name, columns: raw.prepare(`PRAGMA table_xinfo(${name})`).all() }
    : type === "index" ? { type, name, sql, columns: raw.prepare(`PRAGMA index_xinfo(${name})`).all() }
    : { type, name, sql });
}

function featureTables(db: ReturnType<typeof openDb>) {
  return db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('decisions', 'status_pull_requests', 'status_reports') ORDER BY name")
    .pluck().all();
}

it("adds the decision and status tables and the partial answer index in a single v13 worktree migration", () => {
  const db = openDb(join(scratch, "deployed-v13-worktree.db"));
  try {
    db.exec(V13.worktree);
    db.raw.pragma("user_version = 13");
    expect(featureTables(db)).toEqual([]);

    migrate(db, "worktree");

    // Inspect the same connection. A second open would repair missing v14 objects.
    expect(db.pragma("user_version")).toBe(14);
    expect(featureTables(db)).toEqual(["decisions", "status_pull_requests", "status_reports"]);
    expect(db.prepare("SELECT name, [unique], partial FROM pragma_index_list('decisions')").all())
      .toContainEqual({ name: "idx_decisions_session_answer_seq", unique: 1, partial: 1 });
    expect(db.prepare("SELECT name FROM pragma_index_info('idx_decisions_session_answer_seq') ORDER BY seqno").pluck().all())
      .toEqual(["session_id", "answer_seq"]);
    expect(db.prepare("SELECT sql FROM sqlite_master WHERE name = 'idx_decisions_session_answer_seq'").pluck().get())
      .toMatch(/\bWHERE\s+answer_seq\s+IS\s+NOT\s+NULL\b/i);
  } finally { db.close(); }
});

it("adds decisions to a deployed worktree v14 without a new wire version", () => {
  const path = join(scratch, "deployed.db");
  const original = openDbAt(path, "worktree");
  try {
    original.exec(`DROP TABLE IF EXISTS decisions; DROP TABLE IF EXISTS status_reports; DROP TABLE IF EXISTS status_pull_requests;
      INSERT INTO todos (session_id, seq, text, created_at, uuid)
      VALUES ('native-session', 1, 'Keep the existing todo', 123, 'legacy-todo')`);
  } finally { original.close(); }

  const fresh = openDbAt(join(scratch, "fresh-decisions.db"), "worktree");
  const repo = openDbAt(join(scratch, "repo-decisions.db"), "repo");
  const global = openDbAt(join(scratch, "global-decisions.db"), "global");
  const repaired = openDbAt(path, "worktree");
  let schemaVersion: unknown;
  try {
    expect(featureTables(repaired)).toEqual(["decisions", "status_pull_requests", "status_reports"]);
    expect(featureTables(fresh)).toEqual(["decisions", "status_pull_requests", "status_reports"]);
    expect(repaired.pragma("user_version")).toBe(14);
    expect(repaired.prepare("SELECT text FROM todos").pluck().get()).toBe("Keep the existing todo");
    expect(fullSchemaShape(repaired.raw)).toEqual(fullSchemaShape(fresh.raw));
    expect(featureTables(repo)).toEqual([]);
    expect(featureTables(global)).toEqual([]);
    expect(repaired.prepare("SELECT name, [unique], partial FROM pragma_index_list('decisions')").all())
      .toContainEqual({ name: "idx_decisions_session_answer_seq", unique: 1, partial: 1 });
    schemaVersion = repaired.pragma("schema_version");
  } finally {
    repaired.close(); fresh.close(); repo.close(); global.close();
  }
  const reopened = openDbAt(path, "worktree");
  try {
    expect(reopened.pragma("schema_version")).toBe(schemaVersion);
    reopened.exec("DROP TABLE status_pull_requests");
    migrate(reopened, "worktree");
    expect(featureTables(reopened)).toEqual(["decisions", "status_pull_requests", "status_reports"]);
    reopened.exec("DROP INDEX idx_decisions_session_answer_seq");
    migrate(reopened, "worktree");
    expect(reopened.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_decisions_session_answer_seq'").get())
      .toEqual({ name: "idx_decisions_session_answer_seq" });
  } finally { reopened.close(); }
});

it("keeps roam capture on with the decision tables", () => {
  for (const deployed of [false, true]) {
    const path = join(scratch, `capture-${deployed}.db`);
    const original = openDbAt(path, "worktree");
    try {
      if (deployed) original.exec("DROP TABLE IF EXISTS decisions; DROP TABLE IF EXISTS status_reports; DROP TABLE IF EXISTS status_pull_requests");
      // Capture is opt-in. Model an enabled worktree without changing the shipped default.
      original.exec("UPDATE roam_meta SET capture_enabled = 1 WHERE id = 1");
    } finally { original.close(); }
    const reopened = openDbAt(path, "worktree");
    try {
      expect(featureTables(reopened)).toEqual(["decisions", "status_pull_requests", "status_reports"]);
      expect(validateRoamLayout(reopened, "worktree", "inspect").triggerDrift).toEqual([]);
      expect(reopened.prepare("SELECT capture_enabled FROM roam_meta WHERE id = 1").pluck().get()).toBe(1);
      expect(reopened.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name IN ('decisions', 'status_pull_requests', 'status_reports')").all()).toEqual([]);
    } finally { reopened.close(); }
  }
});

it.each([false, true])("repo stamped v12 repairs branch omissions without changing healthy main DBs (healthy=%s)", healthy => {
  const fresh = openDb(join(scratch, `repo-v13-${healthy}.db`));
  migrateV13(fresh, "repo");
  const expected = fullSchemaShape(fresh.raw); fresh.close();
  const freshV14 = openDbAt(join(scratch, `repo-v14-${healthy}.db`), "repo");
  const expectedV14 = fullSchemaShape(freshV14.raw); freshV14.close();
  const path = join(scratch, `repo-v12-${healthy}.db`);
  const raw = new DatabaseConstructor(path);
  // The earlier branch stamped the v11 repo layout as v12 before the review tables landed.
  raw.exec(healthy ? V12.repo : V11.repo);
  raw.exec("INSERT INTO skills (name, created_at) VALUES ('legacy-skill', 123)");
  if (healthy) {
    raw.exec("UPDATE skills SET review_reason='retained'; INSERT INTO skill_review_queue (name, body, origin, created_at) VALUES ('pending', 'body', 'agent', 456)");
  }
  raw.pragma("user_version = 12");
  const beforeShape = fullSchemaShape(raw);
  const beforeSchemaVersion = raw.pragma("schema_version", {simple: true});
  const beforeSkills = raw.prepare("SELECT name, created_at FROM skills").all();
  raw.close();
  const db = openDb(path);
  try {
    migrateV13(db, "repo");
    expect(Number(db.pragma("user_version"))).toBe(13);
    expect(fullSchemaShape(db.raw)).toEqual(expected);
    expect(db.prepare("SELECT name, created_at FROM skills").all()).toEqual(beforeSkills);
    if (healthy) {
      expect(fullSchemaShape(db.raw)).toEqual(beforeShape);
      expect(db.raw.pragma("schema_version", {simple: true})).toBe(beforeSchemaVersion);
      expect(db.prepare("SELECT total_changes() AS n").get()).toEqual({ n: 0 });
      expect(db.prepare("SELECT review_reason FROM skills").get()).toEqual({ review_reason: "retained" });
      expect(db.prepare("SELECT name, body, origin, created_at FROM skill_review_queue").all()).toEqual([{name: "pending", body: "body", origin: "agent", created_at: 456}]);
    }
    const before = { changes: db.prepare("SELECT total_changes() AS n").get(), schema: db.pragma("schema_version") };
    migrateV13(db, "repo");
    migrateV13(db, "repo");
    expect(fullSchemaShape(db.raw)).toEqual(expected);
    expect({ changes: db.prepare("SELECT total_changes() AS n").get(), schema: db.pragma("schema_version") }).toEqual(before);
    migrate(db, "repo");
    expect(Number(db.pragma("user_version"))).toBe(14);
    expect(fullSchemaShape(db.raw)).toEqual(expectedV14);
  } finally { db.close(); }
});

// Tables that predate the migration ladder. They are only ever created by the
// `user_version === 0` full-schema branch, which is correct for them because any
// db old enough to lack them does not exist in the wild.
//
// This list is a GATE, not a record: if you add a table to GLOBAL_SCHEMA /
// REPO_SCHEMA / WORKTREE_SCHEMA, the parity test below fails until you either add
// a migration step for it or add it here deliberately. `session_bindings` is
// absent on purpose — it is exactly the table that shipped without a migration and
// broke every existing install, and it now has one.
const GRANDFATHERED = new Set([
  "content", "content_fts", "embed_queue", "events", "global_memory", "insights",
  "memory", "message_mirror", "model_stats", "projects", "run_events", "runs",
  "sessions", "sessions_fts", "todos", "todos_fts", "upstream_refs", "vector_map",
]);

// Real migration tests cover these shared-DDL tables without copying their
// definitions into the source scan.
const CHECKED_BY_WORKTREE_MIGRATIONS = new Set(["decisions", "status_pull_requests", "status_reports"]);
const CHECKED_BY_REPO_MIGRATIONS = new Set([
  "conversation_meta", "conversation_sessions", "conversation_messages",
  "conversation_fts", "conversation_progress", "conversation_lease",
]);

function createdTableNames(src: string): string[] {
  return [
    ...new Set(
      [...src.matchAll(/CREATE\s+(?:VIRTUAL\s+)?TABLE\s+(?:IF NOT EXISTS\s+)?`?([a-z_]+)/gi)].map(
        (m) => m[1],
      ),
    ),
  ].sort();
}

describe("fresh vs migrated schema parity", () => {
  // Mutation this catches: remove the GLOBAL_MIGRATIONS[9] session_bindings step
  // -> fails naming `session_bindings`.
  it("every table in a schema is also creatable on an EXISTING db via a migration", () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const schemaSrc = readFileSync(join(here, "..", "schema.ts"), "utf8");
    const migrateSrc = readFileSync(join(here, "..", "migrate.ts"), "utf8");

    const schemaTables = createdTableNames(schemaSrc);
    const migrationTables = new Set(createdTableNames(migrateSrc));

    const unreachable = schemaTables.filter(
      (t) => !migrationTables.has(t) && !GRANDFATHERED.has(t) && !CHECKED_BY_WORKTREE_MIGRATIONS.has(t) && !CHECKED_BY_REPO_MIGRATIONS.has(t),
    );

    expect(
      unreachable,
      `These tables exist in a *_SCHEMA but no migration step creates them: ` +
        `${unreachable.join(", ")}. Fresh installs will work and every EXISTING install ` +
        `will throw "no such table" at runtime. Add a migration step keyed ABOVE the ` +
        `version existing dbs are stuck at, or grandfather it explicitly.`,
    ).toEqual([]);
  });

  // The specific production failure, pinned so it cannot silently return.
  it("global: an existing db already stamped at the old SCHEMA_VERSION still gets session_bindings", () => {
    // The real-world shape: user_version was already 8 while the table was absent,
    // so a migration keyed at 8 would be skipped by the `current >= SCHEMA_VERSION`
    // early return and the db would stay broken forever. The step must be keyed
    // ABOVE the version such dbs are stuck at.
    const p = join(scratch, "stamped-old.db");
    const raw = new DatabaseConstructor(p);
    raw.pragma("user_version = 8");
    raw.exec(`CREATE TABLE IF NOT EXISTS projects (
      key TEXT PRIMARY KEY, db_path TEXT, repo_key TEXT, created_at INTEGER
    )`);
    raw.close();

    const db = openDbAt(p, "global");
    db.close();

    expect(tablesOf(p)).toContain("session_bindings");
    expect(Number(new DatabaseConstructor(p, { readonly: true }).pragma("user_version", { simple: true }))).toBe(
      SCHEMA_VERSION,
    );
  });

  it.each(["global", "repo"] as const)("%s v10 migration has the same memory column definitions as fresh v11", scope => {
    const table = scope === "global" ? "global_memory" : "memory";
    const fresh = openDbAt(join(scratch, `fresh-${scope}.db`), scope);
    const expected = fresh.raw.prepare(`PRAGMA table_info(${table})`).all();
    fresh.close();
    const old = openDb(join(scratch, `old-${scope}.db`));
    old.exec(V10[scope]);
    old.raw.pragma("user_version = 10");
    old.close();
    const migrated = openDbAt(join(scratch, `old-${scope}.db`), scope);
    expect(migrated.raw.prepare(`PRAGMA table_info(${table})`).all()).toEqual(expected);
    migrated.close();
  });

  it("migration is idempotent: opening an already-current db twice is a no-op", () => {
    const p = join(scratch, "idem.db");
    const a = openDbAt(p, "global");
    a.close();
    const before = tablesOf(p);

    const b = openDbAt(p, "global");
    b.close();

    expect(tablesOf(p)).toEqual(before);
  });
});

it("repo v11 skills and queue column definitions match fresh v13", () => {
  mkdirSync(scratch, { recursive: true });
  const fresh = openDbAt(join(scratch, "fresh-skills.db"), "repo");
  const expectedSkills = fresh.prepare("PRAGMA table_info(skills)").all();
  const expectedQueue = fresh.prepare("PRAGMA table_info(skill_review_queue)").all();
  expect(expectedQueue.length).toBeGreaterThan(0);
  fresh.close();
  const old = openDb(join(scratch, "old-skills.db"));
  old.raw.exec(V11.repo);
  old.raw.pragma("user_version = 11"); old.close();
  const migrated = openDbAt(join(scratch, "old-skills.db"), "repo");
  expect(migrated.prepare("PRAGMA table_info(skills)").all()).toEqual(expectedSkills);
  expect(migrated.prepare("PRAGMA table_info(skill_review_queue)").all()).toEqual(expectedQueue);
  migrated.close();
});
