import { existsSync, realpathSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { openDb, openDbReadOnly, openSqliteRaw, type Db } from "@spider/db-core";
import { USAGE_SCHEMA, USAGE_SCHEMA_V2, USAGE_SCHEMA_VERSION, USAGE_SCHEMA_LAYOUT, USAGE_LEASE_SCHEMA, USAGE_LEASE_COLUMNS, upgradeReportedCostSchema } from "./schema.js";

import { USAGE_SCHEMA_V3 } from "./schema-v3.js";
import { USAGE_SCHEMA_V4 } from "./schema-v4.js";
import { USAGE_SCHEMA_V6 } from "./schema-v6.js";
import { USAGE_SCHEMA_V7 } from "./schema-v7.js";
import { USAGE_SCHEMA_V8 } from "./schema-v8.js";
import { USAGE_SCHEMA_V9, USAGE_EXPORT_TRIGGERS_V9 } from "./schema-v9.js";
import { USAGE_IMPORT_SCHEMA } from "./usage-import-schema.js";
import { USAGE_PROJECTION_SCHEMA } from "./usage-projection-schema.js";
import { USAGE_V10_QUERY_INDEXES } from "./schema-v10-query-indexes.js";
import { USAGE_UPGRADE_MESSAGE } from "./web/upgrade-instructions.js";

// Never rewrite shipped migration SQL. Append additive versions here.
export const USAGE_MIGRATIONS: readonly { version: number; sql: string; apply?: typeof upgradeReportedCostSchema }[] = [
  { version: 1, sql: USAGE_SCHEMA },
  { version: 2, sql: USAGE_SCHEMA_V2 },
  { version: 3, sql: USAGE_SCHEMA_V3 },
  { version: 4, sql: USAGE_SCHEMA_V4 },
  { version: 5, sql: "-- v5: preserve calls and dependencies while allowing reported-cost component nulls", apply: upgradeReportedCostSchema },
  { version: 6, sql: USAGE_SCHEMA_V6 },
  { version: 7, sql: USAGE_SCHEMA_V7 },
  { version: 8, sql: USAGE_SCHEMA_V8 },
  { version: 9, sql: USAGE_SCHEMA_V9 },
  { version: 10, sql: USAGE_IMPORT_SCHEMA + USAGE_PROJECTION_SCHEMA + USAGE_V10_QUERY_INDEXES },
];

const normalizedDdl = (sql: string) => sql
  .replace(/'[^']*(?:''[^']*)*'|\s+/g, token => token.startsWith("'") ? token : "")
  .replace(/;$/, "");
type SchemaObject = { type: string; name: string; tbl_name: string; sql: string | null };
const durableSql = "SELECT type,name,tbl_name,sql FROM sqlite_master WHERE tbl_name != 'leases' AND name NOT LIKE 'sqlite_stat%' ORDER BY type,name";
const normalizedObjects = (rows: SchemaObject[]) => rows.map(row => ({ ...row, sql: row.sql === null ? null : normalizedDdl(row.sql) }));
const shippedObjects = new Map<string, SchemaObject[]>();
function expectedObjects(version: number, capture: boolean): SchemaObject[] {
  const key = `${version}:${capture}`;
  let objects = shippedObjects.get(key);
  if (!objects) {
    // Use the same SQLite engine to expand views, triggers and implicit indexes.
    // This connection is strictly in-memory, never a user file or configuration.
    const reference = openSqliteRaw(":memory:");
    try {
      for (const migration of USAGE_MIGRATIONS) {
        if (migration.version <= version) { reference.exec(migration.sql); migration.apply?.(reference); }
      }
      if (capture) reference.exec(USAGE_EXPORT_TRIGGERS_V9);
      objects = normalizedObjects(reference.prepare(durableSql).all() as SchemaObject[]);
      shippedObjects.set(key, objects);
    } finally { reference.close(); }
  }
  return objects;
}

export function assertUsageSchemaVersion(db: Db): void {
  const version = db.pragma("user_version") as number;
  if (version > USAGE_SCHEMA_VERSION) {
    throw new Error(`Unsupported future usage schema ${version}; supported version is ${USAGE_SCHEMA_VERSION}`);
  }
  if (version === 0 && db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' LIMIT 1").get()) {
    throw new Error("Unsupported usage schema 0 layout");
  }
  if (version > 0) {
    const metadata = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ledger_metadata'").get();
    const layout = metadata ? db.prepare("SELECT value FROM ledger_metadata WHERE key='schema-layout'").get() as { value: string } | undefined : undefined;
    if (layout?.value !== USAGE_SCHEMA_LAYOUT) {
      throw new Error(`Unsupported usage schema ${version} layout marker`);
    }
    // ALL durable objects must match, including added objects and SQL-less
    // implicit indexes. SQLite-managed statistics are excluded; only leases
    // retain Phase 1's transient repair exception.
    const objects = normalizedObjects(db.prepare(durableSql).all() as SchemaObject[]);
    const capture = version >= 9 ? db.prepare("SELECT enabled FROM usage_export_state WHERE id=1").pluck().get() : 0;
    if ((capture !== 0 && capture !== 1) || JSON.stringify(objects) !== JSON.stringify(expectedObjects(version, capture === 1))) {
      throw new Error(`Unsupported usage schema ${version} durable layout`);
    }
  }
}

export class UsageUpgradeRequiredError extends Error {
  constructor() { super(USAGE_UPGRADE_MESSAGE); }
}

/** An old ledger must only be opened by the explicit upgrade step. */
export function assertUsageCurrent(db: Db): void {
  assertUsageSchemaVersion(db);
  if (Number(db.pragma("user_version")) < USAGE_SCHEMA_VERSION) throw new UsageUpgradeRequiredError();
}

export type UsageUpgradeResult =
  | { status: "missing" }
  | { status: "current" }
  | { status: "upgraded"; from: number; to: number; seconds: number; checked: true }
  | { status: "failed"; reason: "locked" | "open-check-unavailable" | "open-check-failed" | "disk-full" | "unsupported-version" | "invalid-layout" | "check-failed" | "checkpoint-failed" | "io-error" | "failed" };

type UpgradeFailure = Extract<UsageUpgradeResult, { status: "failed" }>;
function upgradeFailure(error: unknown, fallback: UpgradeFailure["reason"] = "failed"): UpgradeFailure {
  const code = (error as { code?: unknown } | null)?.code;
  const message = error instanceof Error ? error.message : "";
  const reason = typeof code === "string" && /^SQLITE_(BUSY|LOCKED)/.test(code) ? "locked"
    : typeof code === "string" && /^(ENOSPC|SQLITE_FULL(?:_|$))/.test(code) ? "disk-full"
    : message === "usage-upgrade-check-failed" || (typeof code === "string" && /^SQLITE_(CORRUPT|NOTADB)/.test(code)) ? "check-failed"
    : message.startsWith("Unsupported usage schema") ? "invalid-layout"
    : typeof code === "string" && (/^SQLITE_(IOERR|CANTOPEN|READONLY)/.test(code) || /^E[A-Z0-9]+$/.test(code)) ? "io-error"
    : fallback;
  return { status: "failed", reason };
}

/** Upgrade an offline ledger. The caller must stop writers and back it up first. */
export function upgradeUsage(file: string): UsageUpgradeResult {
  const started = performance.now();
  // SQLite keeps -wal and -shm beside the real file, not beside a symlink.
  try { file = realpathSync(file); }
  catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? { status: "missing" } : upgradeFailure(error, "io-error");
  }
  // An idle file descriptor need not hold any SQLite lock. Check it before
  // opening our own connection; the exclusive lock protects the actual work.
  // The caller must still stop all writers so none can start after this check.
  const lsof = ["/usr/sbin/lsof", "/usr/bin/lsof"].find(existsSync);
  if (!lsof) return { status: "failed", reason: "open-check-unavailable" };
  const paths = [file, ...[`${file}-wal`, `${file}-shm`].filter(existsSync)];
  let holders: ReturnType<typeof spawnSync>;
  try { holders = spawnSync(lsof, ["-w", "-n", "-t", "-f", "--", ...paths], { encoding: "utf8", timeout: 15000 }); }
  catch { return { status: "failed", reason: "open-check-failed" }; }
  if ((holders.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return { status: "failed", reason: "open-check-unavailable" };
  if (holders.error || ![0, 1].includes(holders.status ?? -1) || String(holders.stderr).trim()) return { status: "failed", reason: "open-check-failed" };
  const pids = String(holders.stdout).trim();
  if (pids && !/^\d+(?:\s+\d+)*$/.test(pids)) return { status: "failed", reason: "open-check-failed" };
  if (pids) return { status: "failed", reason: "locked" };
  let db: Db | undefined;
  try {
    const snapshot = openDbReadOnly(file, { busyTimeoutMs: 0 });
    if (!snapshot) return { status: "missing" };
    try {
      const version = Number(snapshot.pragma("user_version"));
      if (version === 0) {
        assertUsageSchemaVersion(snapshot);
        return { status: "missing" };
      }
      if (version < 0 || version > USAGE_SCHEMA_VERSION) return { status: "failed", reason: "unsupported-version" };
    } finally { snapshot.close(); }
    db = openDb(file, { fileMustExist: true, busyTimeoutMs: 0, checkpointOnClose: false });
    db.pragma("locking_mode = EXCLUSIVE");
    const result = db.raw.transaction((): UsageUpgradeResult => {
      const from = Number(db!.pragma("user_version"));
      if (from < 1 || from > USAGE_SCHEMA_VERSION) return { status: "failed", reason: "unsupported-version" };
      assertUsageSchemaVersion(db!);
      if (from === USAGE_SCHEMA_VERSION) return { status: "current" };
      const count = (table: string) => Number(db!.prepare(`SELECT count(*) FROM ${table}`).pluck().get());
      const calls = count("calls"), readings = count("counter_snapshots");
      applyUsageMigrations(db!, from);
      assertUsageSchemaVersion(db!);
      if (Number(db!.pragma("user_version")) !== USAGE_SCHEMA_VERSION || calls !== count("calls") || readings !== count("counter_snapshots")) {
        throw new Error("usage-upgrade-check-failed");
      }
      return { status: "upgraded", from, to: USAGE_SCHEMA_VERSION, seconds: 0, checked: true };
    }).exclusive();
    db.close(); db = undefined;
    if (result.status === "upgraded" || result.status === "current") {
      try {
        if (statSync(`${file}-wal`).size !== 0) return { status: "failed", reason: "checkpoint-failed" };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    return result.status === "upgraded" ? { ...result, seconds: (performance.now() - started) / 1000 } : result;
  } catch (error) {
    return upgradeFailure(error);
  } finally { try { db?.close(); } catch { /* Do not expose native errors or paths. */ } }
}

export function migrateUsageLedger(db: Db, initializeOnly = false): void {
  // IMMEDIATE serializes concurrent openers before either reads user_version.
  // No afterCommit effects are used by this isolated store.
  db.raw.transaction(() => {
    assertUsageSchemaVersion(db);
    const version = db.pragma("user_version") as number;
    if (initializeOnly && version > 0 && version < USAGE_SCHEMA_VERSION) throw new UsageUpgradeRequiredError();
    applyUsageMigrations(db, version);
  }).immediate();
}

/** The caller has validated the schema under its transaction lock. */
function applyUsageMigrations(db: Db, version: number): void {
    for (const migration of USAGE_MIGRATIONS) {
      if (migration.version <= version) continue;
      db.exec(migration.sql);
      migration.apply?.(db.raw);
      db.pragma(`user_version = ${migration.version}`);
    }
    let columns = db.prepare("PRAGMA table_info(leases)").all() as { name: string; type: string; notnull: number; pk: number; dflt_value: unknown }[];
    const indexes = db.prepare("PRAGMA index_list(leases)").all() as { name: string; unique: number; origin: string; partial: number }[];
    const keys = indexes.filter(index => index.unique || index.origin === "pk");
    const keyColumns = keys.length === 1
      ? db.prepare(`PRAGMA index_info("${keys[0].name.replaceAll('"', '""')}")`).all() as { name: string }[] : [];
    const ddl = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='leases'").get() as { sql: string } | undefined;
    const normalized = (sql: string) => sql.replace(/\bIF\s+NOT\s+EXISTS\b/gi, "").replace(/\s+/g, "").replace(/;$/, "").toLowerCase();
    // Upgrade the previous exact layout additively. A live owner's row must not
    // be deleted just because a newer worker learns PID/host recovery.
    const legacySql = USAGE_LEASE_SCHEMA.replace(",\n  owner_pid INTEGER, owner_host TEXT", "");
    if (ddl && normalized(ddl.sql) === normalized(legacySql) && columns.length === USAGE_LEASE_COLUMNS.length - 2) {
      db.exec("ALTER TABLE leases ADD COLUMN owner_pid INTEGER; ALTER TABLE leases ADD COLUMN owner_host TEXT");
      ddl.sql = USAGE_LEASE_SCHEMA;
      columns = db.prepare("PRAGMA table_info(leases)").all() as typeof columns;
    }
    const compatible = ddl !== undefined && normalized(ddl.sql) === normalized(USAGE_LEASE_SCHEMA) && columns.length === USAGE_LEASE_COLUMNS.length && columns.every((column, index) =>
      column.name === USAGE_LEASE_COLUMNS[index] &&
      column.type.toUpperCase() === (["acquired_at", "expires_at", "next_due_at", "notice_at", "owner_pid"].includes(column.name) ? "INTEGER" : "TEXT") &&
      column.notnull === (index === 0 ? 1 : 0) && column.pk === (index === 0 ? 1 : 0) && column.dflt_value === null) &&
      keys.length === 1 && keys[0].origin === "pk" && keys[0].unique === 1 && keys[0].partial === 0 &&
      keyColumns.length === 1 && keyColumns[0].name === "name";
    if (columns.length && !compatible) {
      db.exec("DROP TABLE leases");
    }
    db.exec(USAGE_LEASE_SCHEMA);
}
