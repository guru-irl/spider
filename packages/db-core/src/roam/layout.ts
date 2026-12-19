import { SCHEMA_VERSION } from "../schema-version";
import type { Db } from "../db";
import { isSessionRowEntity, SESSION_ROW_ENTITIES, SESSION_ROW_KEYS, sessionRowKeyIndex } from "../session-row-keys";
import { DESCRIPTORS, ordinaryDescriptors } from "./descriptors";
import type { GeneratedTrigger } from "./generated";
import { GENERATED_V15_SESSION_ROW_TRIGGERS, GENERATED_V15_TRIGGERS } from "./generated-v15";
import { worktreeTriggers, checkLedger } from "./ledger-layout";
import { hasRetiredStorageV15 } from "./ledger-retired";
import { isRoamUuid, storeScope } from "./codec";
import { FENCE_MACHINE, FENCE_STREAM } from "./apply";
import type { MachineId, Scope, StoreKey } from "./types";

const COMMON_COLUMNS: Record<string, readonly string[]> = {
  roam_meta: ["id", "machine_id", "stream_id", "store_key", "hlc_ms", "hlc_count", "capture_enabled", "importing", "roamable", "problem"],
  roam_changes: ["seq", "change_id", "entity", "row_key", "op", "hlc_ms", "hlc_count", "origin_machine", "origin_stream", "writer_session", "writer_epoch", "schema_version", "body_json", "wire_json"],
  roam_versions: ["entity", "row_key", "change_id", "hlc_ms", "hlc_count", "origin_machine", "origin_stream", "deleted"],
  roam_cursors: ["peer_machine", "peer_stream", "last_seq"],
  roam_receipts: ["peer_machine", "batch_id", "peer_stream", "after_seq", "through_seq", "sha256", "applied_at"],
};

const LOCAL_COLUMNS: Record<Scope, Record<string, readonly string[]>> = {
  global: {
    global_memory: ["id"],
    roam_repo_maps: ["repo_key", "path", "origin_fingerprint", "root_fingerprint", "worktree_command_json"],
    roam_workspace_maps: ["repo_key", "workspace_id", "path", "snapshot_json"],
    roam_locations: ["session_id", "stores_json", "home_json", "file", "cwd"],
    roam_home_actions: ["move_id", "session_id", "expected_epoch", "args_digest", "cancelled", "committed_home_json"],
  },
  repo: { memory: ["id"] },
  worktree: {
    sessions: ["imported_from"],
    todos: ["id"],
    runs: ["pid", "host_pid", "intercom_session", "pid_start_time"],
    run_events: ["id"],
    roam_sessions: ["session_id", "epoch", "state", "move_id", "freeze_seq"],
    roam_seed_progress: ["session_id", "entity", "last_key", "complete"],
  },
};

const SESSION_ROW_LOCAL_COLUMNS = {
  decisions: ["seen_revision"], status_reports: [], status_pull_requests: ["title", "state", "last_attempt", "rate_limited"],
} as const;

const PRIMARY_KEYS: Record<string, readonly string[]> = {
  roam_meta: ["id"], roam_changes: ["seq"], roam_versions: ["entity", "row_key"],
  roam_cursors: ["peer_machine", "peer_stream"], roam_receipts: ["peer_machine", "batch_id"],
  global_memory: ["id"], session_homes: ["session_id"], roam_repo_maps: ["repo_key"],
  roam_workspace_maps: ["repo_key", "workspace_id"], roam_locations: ["session_id"],
  roam_home_actions: ["move_id"], memory: ["id"], sessions: ["id"], todos: ["id"],
  runs: ["id"], run_events: ["id"], roam_sessions: ["session_id"],
  roam_seed_progress: ["session_id", "entity"],
};

const COMMON_UNIQUE: ReadonlyArray<readonly [string, readonly string[]]> = [
  ["roam_meta", ["stream_id"]], ["roam_changes", ["change_id"]],
];
const LOCAL_UNIQUE: Record<Scope, ReadonlyArray<readonly [string, readonly string[]]>> = {
  global: [["global_memory", ["uuid"]], ["roam_repo_maps", ["path"]], ["roam_workspace_maps", ["path"]]],
  repo: [["memory", ["uuid"]]],
  worktree: [],
};

const DUPLICATE = "Duplicate todo sequence for row IDs ";
const TRIGGER_DRIFT = "Roaming trigger layout drift";
const PRE_V0_HOME_DRIFT = `${TRIGGER_DRIFT}: roam_session_homes_capture_ai, roam_session_homes_capture_au`;

interface Meta {
  id: number; machine_id: string; stream_id: string; store_key: string | null;
  hlc_ms: number; hlc_count: number; capture_enabled: number; importing: number;
  roamable: number; problem: string | null;
}
interface Index { name: string; unique: number; partial: number }
interface IndexColumn { name: string | null; coll: string; desc: number }
interface Trigger { name: string; sql: string; tbl_name: string }

function columns(db: Db, table: string, required: readonly string[]): void {
  const pragma = isSessionRowEntity(table) ? "table_xinfo" : "table_info";
  const actual = db.prepare(`PRAGMA ${pragma}(${table})`).all() as Array<{ name: string; pk: number }>;
  const names = new Set(actual.map(column => column.name));
  for (const column of required) {
    if (!names.has(column)) throw new Error(`Missing core data column ${table}.${column}`);
  }
  const expectedKey = isSessionRowEntity(table) ? ["session_id", SESSION_ROW_KEYS[table]] : PRIMARY_KEYS[table];
  if (expectedKey) {
    const key = actual.filter(column => column.pk > 0).sort((a, b) => a.pk - b.pk).map(column => column.name);
    if (key.length !== expectedKey.length || key.some((name, i) => name !== expectedKey[i])) {
      throw new Error(`Invalid core primary key ${table}`);
    }
  }
}

function indexColumnsMatch(db: Db, name: string, expected: readonly string[]): boolean {
  const actual = db.prepare('SELECT name, coll, "desc" FROM pragma_index_xinfo(?) WHERE "key" = 1 ORDER BY seqno').all(name) as IndexColumn[];
  return actual.length === expected.length && actual.every((column, i) =>
    column.name === expected[i] && column.coll === "BINARY" && column.desc === 0);
}

function indexesFor(db: Db, table: string): Index[] {
  return db.prepare("SELECT name, \"unique\", partial FROM pragma_index_list(?)").all(table) as Index[];
}

export function indexPresent(db: Db, table: string, name: string, expected?: readonly string[]): boolean {
  const index = indexesFor(db, table).find(item => item.name === name);
  if (!index) return false;
  // An optional performance index must not prevent a store from opening.
  if (expected && (index.unique !== 1 || index.partial !== 0 || !indexColumnsMatch(db, name, expected))) {
    throw new Error(`Invalid core index ${name}`);
  }
  return true;
}

function requireUnique(db: Db, table: string, expected: readonly string[]): void {
  if (!indexesFor(db, table).some(index => index.unique === 1 && index.partial === 0 && indexColumnsMatch(db, index.name, expected))) {
    throw new Error(`Missing core unique index ${table}(${expected.join(", ")})`);
  }
}

function requireIndex(db: Db, table: string, name: string, expected: readonly string[]): void {
  if (!indexPresent(db, table, name, expected)) throw new Error(`Missing core index ${name}`);
}

function triggerSql(trigger: GeneratedTrigger): readonly [string, string] {
  return [trigger.name, trigger.sql.trim().replace(/;$/, "")];
}
const OPTIONAL_SESSION_ROW_SQL = new Map(GENERATED_V15_SESSION_ROW_TRIGGERS.map(triggerSql));

/** The exact installed group is the activation marker, not a separate flag. */
export function sessionRowsActive(db: Db): boolean {
  const actual = db.prepare(`SELECT name, sql FROM sqlite_master WHERE type = 'trigger'
    AND tbl_name IN (${SESSION_ROW_ENTITIES.map(() => "?").join(", ")})`).all(...SESSION_ROW_ENTITIES) as Trigger[];
  return actual.length === OPTIONAL_SESSION_ROW_SQL.size && actual.every(trigger => OPTIONAL_SESSION_ROW_SQL.get(trigger.name) === trigger.sql);
}

type LayoutStatus = { captureSafe: boolean; diagnostic: string | null };

/** Shared structural checks. Only the version-specific caller chooses a trigger set and handles drift. */
export function checkRoamStructure(db: Db, scope: Scope, triggers: readonly GeneratedTrigger[],
  optional: readonly GeneratedTrigger[], schema: 14 | 15 = SCHEMA_VERSION): {
  meta: Meta; actual: Trigger[]; drift: Set<string>; hasSessionRows: boolean;
} {
  for (const [table, required] of Object.entries(COMMON_COLUMNS)) columns(db, table, required);
  const descriptors = ordinaryDescriptors(schema);
  for (const [table, required] of Object.entries(LOCAL_COLUMNS[scope])) {
    if (Object.hasOwn(DESCRIPTORS, table) && !Object.hasOwn(descriptors, table)) continue;
    columns(db, table, required);
  }
  for (const descriptor of Object.values(descriptors)) {
    if (descriptor.scope === scope && !isSessionRowEntity(descriptor.table)) columns(db, descriptor.table, descriptor.columns);
  }
  for (const [table, key] of [...COMMON_UNIQUE, ...LOCAL_UNIQUE[scope]]) requireUnique(db, table, key);
  const rows = db.prepare("SELECT id, machine_id, stream_id, store_key, hlc_ms, hlc_count, capture_enabled, importing, roamable, problem FROM roam_meta").all() as Meta[];
  if (rows.length === 0) throw new Error("Missing core roaming metadata row");
  const meta = rows[0];
  if (rows.length !== 1 || meta.id !== 1 || typeof meta.machine_id !== "string" || !meta.machine_id ||
      typeof meta.stream_id !== "string" || !meta.stream_id ||
      (meta.store_key !== null && typeof meta.store_key !== "string") ||
      (meta.problem !== null && typeof meta.problem !== "string") ||
      ![meta.capture_enabled, meta.importing, meta.roamable].every(value => value === 0 || value === 1) ||
      ![meta.hlc_ms, meta.hlc_count].every(value => Number.isSafeInteger(value) && value >= 0)) {
    throw new Error("Invalid core roaming metadata");
  }
  if (scope === "worktree") {
    if (schema === 14) requireIndex(db, "todos", "idx_todos_uuid", ["uuid"]);
    requireIndex(db, "run_events", "idx_run_events_uuid", ["uuid"]);
    if (schema === 14 && !indexPresent(db, "todos", "idx_todos_session_seq", ["session_id", "seq"]) &&
        !(meta.roamable === 0 && meta.problem?.startsWith(DUPLICATE))) {
      throw new Error("Missing core index idx_todos_session_seq");
    }
  }

  const actual = db.prepare("SELECT name, sql, tbl_name FROM sqlite_master WHERE type = 'trigger' ORDER BY name").all() as Trigger[];
  const expected = new Map(triggers.map(triggerSql));
  const optionalSql = new Map(optional.map(triggerSql));
  const found = new Map(actual.map(trigger => [trigger.name, trigger.sql]));
  const hasSessionRows = scope === "worktree" && [...optionalSql.keys()].some(name => found.has(name));
  if (hasSessionRows) for (const [name, sql] of optionalSql) expected.set(name, sql);
  const drift = new Set<string>();
  for (const [name, sql] of expected) if (found.get(name) !== sql) drift.add(name);
  for (const { name } of actual) if (!expected.has(name)) drift.add(name);
  // Read-only inspections may precede the additive migration on an inactive store.
  if (hasSessionRows && drift.size === 0) {
    for (const entity of SESSION_ROW_ENTITIES) {
      const descriptor = DESCRIPTORS[entity];
      columns(db, entity, [...descriptor.columns, ...SESSION_ROW_LOCAL_COLUMNS[entity]]);
      requireIndex(db, entity, sessionRowKeyIndex(entity), [descriptor.key]);
    }
  }
  return { meta, actual, drift, hasSessionRows };
}

/** Validate replicated data on open without repairing indexes or triggers. */
export function validateRoamLayout(db: Db, scope: Scope): LayoutStatus;
export function validateRoamLayout(db: Db, scope: Scope, mode: "inspect"): LayoutStatus & { needsWrite: boolean; triggerDrift: readonly string[] };
export function validateRoamLayout(db: Db, scope: Scope, mode?: "inspect"): LayoutStatus & { needsWrite?: boolean; triggerDrift?: readonly string[] } {
  if (hasRetiredStorageV15(db.raw)) throw new Error("Retired todo storage in schema 15 layout");
  if (scope === "worktree") checkLedger(db);
  const triggers = scope === "worktree" ? worktreeTriggers : GENERATED_V15_TRIGGERS[scope];
  const { meta, actual, drift } = checkRoamStructure(db, scope, triggers, GENERATED_V15_SESSION_ROW_TRIGGERS);
  let diagnostic = meta.problem;
  let needsWrite = false;
  if (drift.size > 0) {
    const problem = `${TRIGGER_DRIFT}: ${[...drift].sort().join(", ")}`;
    if (!diagnostic?.includes(problem)) diagnostic = diagnostic ? `${diagnostic}; ${problem}` : problem;
    needsWrite = meta.capture_enabled !== 0 || diagnostic !== meta.problem;
    if (needsWrite && mode !== "inspect") {
      let changed: number;
      try {
        changed = db.prepare("UPDATE roam_meta SET capture_enabled = 0, problem = ? WHERE id = 1").run(diagnostic).changes;
      } catch (error) {
        if (actual.some(trigger => trigger.tbl_name === "roam_meta" && drift.has(trigger.name))) {
          throw new Error(`${problem}; capture could not be disabled: ${String(error)}`, { cause: error });
        }
        throw error;
      }
      const saved = db.prepare("SELECT capture_enabled, problem FROM roam_meta WHERE id = 1").get() as Pick<Meta, "capture_enabled" | "problem"> | undefined;
      if (changed !== 1 || saved?.capture_enabled !== 0 || saved.problem !== diagnostic) {
        throw new Error(`${problem}; capture could not be disabled`);
      }
    }
  } else if (scope === "global" && meta.roamable === 1 && meta.capture_enabled === 0 && diagnostic === PRE_V0_HOME_DRIFT) {
    // An old opener saw the two v0 capture triggers as different SQL. The live
    // layout now matches exactly. Clear only that diagnostic; enable owns capture.
    diagnostic = null;
    needsWrite = true;
    if (mode !== "inspect" && db.prepare("UPDATE roam_meta SET problem = NULL WHERE id = 1 AND capture_enabled = 0 AND problem = ?")
      .run(PRE_V0_HOME_DRIFT).changes !== 1) throw new Error("The roaming diagnostic changed before recovery");
  }
  const status = { captureSafe: meta.roamable === 1 && !diagnostic, diagnostic };
  return mode === "inspect" ? { ...status, needsWrite, triggerDrift: [...drift].sort() } : status;
}

/** Read a ready local store's identity without migrating or repairing it. */
export function inspectStoreIdentity(db: Db, scope: Scope, machineId: MachineId): { key: StoreKey | null; machineId: MachineId; streamId: string; captureEnabled: boolean } {
  const layout = validateRoamLayout(db, scope, "inspect");
  const meta = db.prepare("SELECT machine_id,stream_id,store_key,importing,capture_enabled FROM roam_meta WHERE id=1").get() as Meta;
  if (!layout.captureSafe || meta.machine_id !== machineId || meta.importing !== 0 || !isRoamUuid(meta.stream_id) ||
      meta.store_key !== null && (storeScope(meta.store_key) !== scope || meta.store_key.includes("\0")))
    throw new Error(`Local store identity or layout is not ready for roaming${layout.diagnostic ? `: ${layout.diagnostic}` : ""}`);
  if (db.prepare("SELECT 1 FROM roam_cursors WHERE peer_machine=? AND peer_stream=?").get(FENCE_MACHINE, FENCE_STREAM))
    throw new Error("Local store is fenced by a mapping");
  return { key: meta.store_key as StoreKey | null, machineId, streamId: meta.stream_id, captureEnabled: meta.capture_enabled === 1 };
}
