import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import type { Db } from "../db";
import { isSessionRowEntity, SESSION_ROW_ENTITIES, SESSION_ROW_KEYS, sessionRowKeyIndex, type SessionRowEntity } from "../session-row-keys";
import { DESCRIPTORS } from "./descriptors";
import { GENERATED_SESSION_ROW_TRIGGERS, GENERATED_TRIGGERS, type GeneratedTrigger } from "./generated";
import { assertRecordChange, HARD_BATCH_BYTES, isRoamUuid, parseRoamJson, storeScope } from "./codec";
import { FENCE_MACHINE, FENCE_STREAM } from "./apply";
import type { BatchHeader, Json, MachineId, RecordChange, Scope, StoreKey } from "./types";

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

export function namedSchemaObject(db: Db, name: string): { name: string; sql: string | null } | undefined {
  return db.prepare(`SELECT name, sql FROM main.sqlite_schema
    WHERE name = ? COLLATE NOCASE AND type IN ('index', 'table', 'view')`).get(name) as
    { name: string; sql: string | null } | undefined;
}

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
const OPTIONAL_SESSION_ROW_SQL = new Map(GENERATED_SESSION_ROW_TRIGGERS.map(triggerSql));

function sessionRowTriggers(db: Db): [string, string][] {
  return db.prepare(`SELECT name, sql FROM main.sqlite_schema WHERE type = 'trigger'
    AND tbl_name IN (${SESSION_ROW_ENTITIES.map(() => "?").join(", ")}) ORDER BY name`).raw().all(...SESSION_ROW_ENTITIES) as [string, string][];
}

function exactSessionRowGroup(triggers: readonly [string, string][]): boolean {
  return triggers.length === OPTIONAL_SESSION_ROW_SQL.size && triggers.every(([name, sql]) => OPTIONAL_SESSION_ROW_SQL.get(name) === sql);
}

/** The exact installed group is the activation marker, not a separate flag. */
export function sessionRowsActive(db: Db): boolean {
  return exactSessionRowGroup(sessionRowTriggers(db));
}

export const LEGACY_STARTUP_ENTITIES = ["sessions", "runs", "todos"] as const;
function startupDefinition(name: string, entities: readonly string[]) {
  const predicate = `entity IN ('${entities.join("', '")}')`;
  return { name, predicate, definition: `${name} ON roam_changes(writer_session, seq) WHERE ${predicate}` };
}
const LEGACY_STARTUP_INDEX = startupDefinition("idx_roam_changes_startup_session", LEGACY_STARTUP_ENTITIES);
const SESSION_ROWS_STARTUP_INDEX = startupDefinition("idx_roam_changes_startup_session_rows", [...LEGACY_STARTUP_ENTITIES, ...SESSION_ROW_ENTITIES]);
export function startupIndex(optionalActive: boolean): { name: string; predicate: string; definition: string } {
  return optionalActive ? SESSION_ROWS_STARTUP_INDEX : LEGACY_STARTUP_INDEX;
}

type LayoutStatus = { captureSafe: boolean; diagnostic: string | null };

/** Validate replicated data on open without repairing indexes or triggers. */
export function validateRoamLayout(db: Db, scope: Scope): LayoutStatus;
export function validateRoamLayout(db: Db, scope: Scope, mode: "inspect"): LayoutStatus & { needsWrite: boolean; triggerDrift: readonly string[] };
export function validateRoamLayout(db: Db, scope: Scope, mode?: "inspect"): LayoutStatus & { needsWrite?: boolean; triggerDrift?: readonly string[] } {
  for (const [table, required] of Object.entries(COMMON_COLUMNS)) columns(db, table, required);
  for (const [table, required] of Object.entries(LOCAL_COLUMNS[scope])) columns(db, table, required);
  for (const descriptor of Object.values(DESCRIPTORS)) {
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
    requireIndex(db, "todos", "idx_todos_uuid", ["uuid"]);
    requireIndex(db, "run_events", "idx_run_events_uuid", ["uuid"]);
    if (!indexPresent(db, "todos", "idx_todos_session_seq", ["session_id", "seq"]) &&
        !(meta.roamable === 0 && meta.problem?.startsWith(DUPLICATE))) {
      throw new Error("Missing core index idx_todos_session_seq");
    }
  }

  const actual = db.prepare("SELECT name, sql, tbl_name FROM sqlite_master WHERE type = 'trigger' ORDER BY name").all() as Trigger[];
  const expected = new Map(GENERATED_TRIGGERS[scope].map(triggerSql));
  const found = new Map(actual.map(trigger => [trigger.name, trigger.sql]));
  const hasSessionRows = scope === "worktree" && [...OPTIONAL_SESSION_ROW_SQL.keys()].some(name => found.has(name));
  if (hasSessionRows) for (const [name, sql] of OPTIONAL_SESSION_ROW_SQL) expected.set(name, sql);
  const drift = new Set<string>();
  for (const [name, sql] of expected) if (found.get(name) !== sql) drift.add(name);
  for (const { name } of actual) if (!expected.has(name)) drift.add(name);
  // An inactive pre-O store can still be inspected before the additive migration.
  let missingKeyIndex: string | undefined;
  if (scope === "worktree" && drift.size === 0) {
    for (const entity of SESSION_ROW_ENTITIES) {
      const descriptor = DESCRIPTORS[entity];
      if (hasSessionRows) columns(db, entity, [...descriptor.columns, ...SESSION_ROW_LOCAL_COLUMNS[entity]]);
      const name = sessionRowKeyIndex(entity);
      if (!indexPresent(db, entity, name, [descriptor.key])) {
        if (namedSchemaObject(db, name)) throw new Error(`Invalid core index ${name}`);
        missingKeyIndex ??= name;
      }
    }
  }
  let diagnostic = meta.problem;
  let needsWrite = missingKeyIndex !== undefined;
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
  // A missing active key index blocks use until migration repairs it. It is not
  // trigger drift, so do not persist a diagnostic or change the capture flag.
  if (hasSessionRows && missingKeyIndex) diagnostic ??= `Missing core index ${missingKeyIndex}`;
  const status = { captureSafe: meta.roamable === 1 && !diagnostic, diagnostic };
  return mode === "inspect" ? { ...status, needsWrite, triggerDrift: [...drift].sort() } : status;
}

export type SessionRowStore = { machineId: MachineId; storeKey: Exclude<StoreKey, "global">; streamId: string };
export type SessionRowPin = SessionRowStore & { instanceDigest: string };
export type SessionRowStep = { workId: string; index: number; previousReceiptDigest: string | null };

/** The release adapter validates the request, then supplies the fenced linked store and guard. */
export type PrepareStoreRequest = {
  version: 1;
  hubMachineId: MachineId;
  manifestDigest: string;
  releaseId: string;
  target: SessionRowPin;
  request: { action: "prepare-store"; phase: "apply" | "admit"; activationDigest: string; step: SessionRowStep };
  requestDigest: string;
};

export type DeactivateStoreRequest = Omit<PrepareStoreRequest, "request"> & {
  request: { action: "deactivate-store"; activationDigest: string; prepareReceiptDigest: string; step: SessionRowStep };
};

export type PrepareStoreOptions = {
  /** Local budget in milliseconds. Supply a lower limit if the owner uses a shorter busy wait. */
  lockBudgetMs?: number;
};

type LayoutAction = "prepare-store" | "deactivate-store";
type LayoutBase<A extends LayoutAction> = { version: 1; action: A; releaseId: string; requestDigest: string };
type StartupIndexDigests = { legacyStartupIndexDigest: string; sessionRowsStartupIndexDigest: string };
type LayoutProof<G extends string | null> = StartupIndexDigests & { layoutDigest: string; optionalGroupDigest: G };
export type SessionRowHoldCode = "authority-stale" | "store-changed" | "home-changed" | "cut-changed" | "step-conflict" |
  "layout-drift" | "not-prepared" | "nonportable-row" | "limit-exceeded" | "busy" | "resource-hold";
type LayoutReceipt<A extends LayoutAction, G extends string | null> = LayoutBase<A> & {
  status: "complete"; target: SessionRowPin; workId: string; index: 0;
  previousReceiptDigest: null; proof: LayoutProof<G>; receiptDigest: string;
};
type LayoutHold<A extends LayoutAction> = LayoutBase<A> & {
  status: "held"; target: SessionRowStore; code: SessionRowHoldCode; lastReceiptDigest: null; feed: null;
};
export type PrepareStoreResult = LayoutReceipt<"prepare-store", string> | LayoutHold<"prepare-store">;
export type DeactivateStoreResult = LayoutReceipt<"deactivate-store", null> | LayoutHold<"deactivate-store">;

export class SessionRowHold extends Error {
  readonly code: SessionRowHoldCode;
  constructor(code: SessionRowHoldCode) {
    super(code);
    this.code = code;
  }
}

function sqliteBusy(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && (code.startsWith("SQLITE_BUSY") || code.startsWith("SQLITE_LOCKED"));
}

export function sessionRowHoldCode(error: unknown): SessionRowHoldCode {
  if (error instanceof SessionRowHold) return error.code;
  if (sqliteBusy(error)) return "busy";
  // An unknown database failure requires reconciliation, not a no-effect claim.
  throw error;
}

export const SESSION_ROW_AUDIT_ROWS: number = 65_536;
export const SESSION_ROW_AUDIT_BYTES: number = 128 * 1024 * 1024;
const RELEASE_DEADLINE_MS = 30_000;
const DEFAULT_PREPARE_LOCK_BUDGET_MS = 5_000;
// Keep prepare strictly below the normal owner busy timeout (db.ts).
const MAX_PREPARE_LOCK_BUDGET_MS = 29_999;

const MAX_SEQ = Number.MAX_SAFE_INTEGER;
export function releaseBatchHeaderBytes(target: SessionRowStore): number {
  // Reserve normal framing at the widest safe sequence and count. The sync
  // caller uses a UUID batch ID and capture uses a 32-hex change ID.
  const header: BatchHeader = { protocol: 1, schema: 14, batchId: target.streamId, senderMachine: target.machineId,
    senderStream: target.streamId, storeKey: target.storeKey, after: MAX_SEQ - 1, through: MAX_SEQ, count: 1 };
  return Buffer.byteLength(JSON.stringify(header)) + 1;
}

type OwnerAudit = { sessionId: string; visit: (entity: SessionRowEntity, record: RecordChange, bodyBytes: Buffer, wireBytes: number) => void };
export function auditSessionRows(db: Db, target: SessionRowStore, checkDeadline: () => void, owner?: OwnerAudit): void {
  const utf8 = new TextDecoder("utf-8", { fatal: true });
  let rows = 0, bytes = 0;
  const headerBytes = releaseBatchHeaderBytes(target);
  const max = MAX_SEQ;
  for (const entity of SESSION_ROW_ENTITIES) {
    const { columns, key } = DESCRIPTORS[entity];
    const fields = columns.filter(column => column !== key);
    const size = (column: string) => `coalesce(octet_length(${column}), 0)`;
    // Check bytes via SQLite before reading text or building the JSON projection.
    // The virtual key repeats two fields already on the row, separated by '/'.
    const rawBytes = [...fields, "session_id", SESSION_ROW_KEYS[entity]].map(size).join(" + ");
    const blob = fields.map(column => `typeof(${column}) = 'blob'`).join(" OR ");
    const scan = db.prepare(`SELECT rowid, ${rawBytes} + 1 AS bytes, (${blob}) AS has_blob
      FROM main.${entity} ${owner ? `WHERE session_id = ? ORDER BY ${SESSION_ROW_KEYS[entity]}` : ""} LIMIT ?`).safeIntegers();
    const projection = columns.map(column => `'${column}', ${column}`).join(", ");
    const readBody = db.prepare(`WITH body(json) AS MATERIALIZED (
      SELECT json_object(${projection}) FROM main.${entity} WHERE rowid = ?
    ) SELECT CASE WHEN octet_length(json) <= ? THEN CAST(json AS BLOB) END FROM body`).pluck();
    const limit = SESSION_ROW_AUDIT_ROWS - rows + 1;
    const scanParams = owner ? [owner.sessionId, limit] : [limit];
    for (const row of scan.iterate(...scanParams) as IterableIterator<{ rowid: bigint; bytes: bigint; has_blob: bigint }>) {
      checkDeadline();
      if (++rows > SESSION_ROW_AUDIT_ROWS || row.bytes > HARD_BATCH_BYTES || row.bytes > SESSION_ROW_AUDIT_BYTES - bytes) {
        throw new SessionRowHold("limit-exceeded");
      }
      if (row.has_blob) throw new SessionRowHold("nonportable-row");
      const payload = readBody.get(row.rowid, Math.min(HARD_BATCH_BYTES - headerBytes, SESSION_ROW_AUDIT_BYTES - bytes)) as Buffer | null;
      if (payload === null) throw new SessionRowHold("limit-exceeded");
      bytes += payload.length;
      let record: unknown;
      try {
        const body = parseRoamJson(utf8.decode(payload)) as Record<string, unknown>;
        record = { seq: max, entity, rowKey: body[key], changeId: "0".repeat(32), op: "put", body,
          clock: { ms: max, count: max, machine: target.machineId, stream: target.streamId }, writerSession: body.session_id,
          writerEpoch: max, schema: 14 };
        assertRecordChange(record, target.storeKey);
      } catch {
        throw new SessionRowHold("nonportable-row");
      }
      const wireBytes = Buffer.byteLength(JSON.stringify(record)) + 1;
      if (headerBytes + wireBytes > HARD_BATCH_BYTES) throw new SessionRowHold("limit-exceeded");
      owner?.visit(entity, record, payload, wireBytes);
    }
  }
}

function checkSessionRowStore(db: Db, target: SessionRowStore): void {
  try {
    const layout = validateRoamLayout(db, "worktree", "inspect");
    if (!layout.captureSafe || layout.needsWrite) throw new SessionRowHold("layout-drift");
    if (!sessionRowsActive(db)) {
      for (const entity of SESSION_ROW_ENTITIES) columns(db, entity, [...DESCRIPTORS[entity].columns, ...SESSION_ROW_LOCAL_COLUMNS[entity]]);
    }
  } catch (error) {
    if (sqliteBusy(error)) throw error;
    throw new SessionRowHold("layout-drift");
  }
  const meta = db.prepare("SELECT machine_id, store_key, stream_id, importing FROM main.roam_meta WHERE id = 1").get() as Meta;
  if (meta.machine_id !== target.machineId || meta.store_key !== target.storeKey || meta.stream_id !== target.streamId || meta.importing !== 0 ||
      db.prepare("SELECT 1 FROM main.roam_cursors WHERE peer_machine=? AND peer_stream=?").get(FENCE_MACHINE, FENCE_STREAM)) {
    throw new SessionRowHold("store-changed");
  }
}

type SessionRowEffectChecks = { checkDeadline: () => void; recheck: () => void };
export function withSessionRowEffect<T>(db: Db, target: SessionRowStore, guard: () => void,
  effect: (checks: SessionRowEffectChecks) => T, lockBudgetMs?: number): T {
  if (storeScope(target.storeKey) !== "worktree" || !db.raw.name || db.raw.name === ":memory:") throw new SessionRowHold("store-changed");
  if (db.raw.readonly) throw new SessionRowHold("resource-hold");
  // A savepoint is not a durable effect boundary.
  if (db.raw.inTransaction) throw new SessionRowHold("busy");
  const deadline = performance.now() + (lockBudgetMs ?? RELEASE_DEADLINE_MS);
  const checkDeadline = () => { if (performance.now() >= deadline) throw new SessionRowHold("resource-hold"); };
  const recheck = () => {
    checkDeadline();
    try { guard(); } catch (error) {
      if (sqliteBusy(error)) throw error;
      throw new SessionRowHold("authority-stale");
    }
    checkDeadline();
  };
  const run = () => db.raw.transaction(() => {
    recheck();
    if (db.pragma("user_version") !== 14) throw new SessionRowHold("layout-drift");
    checkSessionRowStore(db, target);
    const result = effect({ checkDeadline, recheck });
    recheck();
    return result;
  }).immediate();
  if (lockBudgetMs === undefined) return run();
  // A native busy wait cannot see the monotonic deadline. Let the owner win
  // contention and never carry the no-wait setting into later use of the handle.
  const busyTimeout = db.raw.pragma("busy_timeout", { simple: true }) as number;
  db.raw.pragma("busy_timeout = 0");
  try { return run(); }
  finally { db.raw.pragma(`busy_timeout = ${busyTimeout}`); }
}

function checkStartupIndex(db: Db, index: ReturnType<typeof startupIndex>): string | null {
  const actual = namedSchemaObject(db, index.name);
  if (!actual) return null;
  if (actual.name !== index.name || actual.sql !== `CREATE INDEX ${index.definition}`) throw new SessionRowHold("layout-drift");
  return actual.sql;
}

// B2 validates wire types; the values hashed here are fixed DTOs and checked
// SQLite definitions. Do not feed legacy text through this release encoder.
export function releaseJson(value: Json): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(releaseJson).join(",")}]`;
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${releaseJson(value[key])}`).join(",")}}`;
}

export function releaseDigest(domain: "index" | "triggers" | "layout" | "receipt" | "request" | "seed" | "seed-home", value: Json): string {
  return createHash("sha256").update(`spider/roam/release-p/v1/${domain}\n${releaseJson(value)}`).digest("hex");
}

function readStartupIndexDigests(db: Db): StartupIndexDigests {
  const legacy = checkStartupIndex(db, LEGACY_STARTUP_INDEX);
  const sessionRows = checkStartupIndex(db, SESSION_ROWS_STARTUP_INDEX);
  if (!legacy || !sessionRows) throw new SessionRowHold("layout-drift");
  return { legacyStartupIndexDigest: releaseDigest("index", legacy), sessionRowsStartupIndexDigest: releaseDigest("index", sessionRows) };
}

function layoutProof<G extends string | null>(indexes: StartupIndexDigests, optionalGroupDigest: G): LayoutProof<G> {
  const projection = { ...indexes, optionalGroupDigest };
  return { layoutDigest: releaseDigest("layout", projection), ...projection };
}

function readPreparedLayout(db: Db): LayoutProof<string> {
  const triggers = sessionRowTriggers(db);
  if (!exactSessionRowGroup(triggers)) throw new SessionRowHold("layout-drift");
  return layoutProof(readStartupIndexDigests(db), releaseDigest("triggers", triggers));
}

export const SESSION_ROW_RECEIPTS: string = "roam_session_row_receipts_v1";
const CREATE_SESSION_ROW_RECEIPTS = `CREATE TABLE ${SESSION_ROW_RECEIPTS} (
  release_id TEXT NOT NULL,
  action TEXT NOT NULL,
  work_id TEXT NOT NULL,
  step_index INTEGER NOT NULL,
  request_digest TEXT NOT NULL,
  receipt_digest TEXT NOT NULL UNIQUE,
  binding_json TEXT NOT NULL,
  receipt_json TEXT NOT NULL,
  PRIMARY KEY (release_id, action, work_id, step_index)
) STRICT, WITHOUT ROWID`;
export type StoredSessionRowReceipt = { request_digest: string; receipt_digest: string; binding_json: string; receipt_json: string };

function hasSessionRowReceiptTable(db: Db): boolean {
  const table = namedSchemaObject(db, SESSION_ROW_RECEIPTS);
  if (table && table.sql !== CREATE_SESSION_ROW_RECEIPTS) throw new SessionRowHold("layout-drift");
  return table !== undefined;
}

function layoutReceipt<A extends LayoutAction, G extends string | null>(base: LayoutBase<A>, target: SessionRowPin,
  workId: string, proof: LayoutProof<G>): LayoutReceipt<A, G> {
  const unsigned = { ...base, target, workId, index: 0, previousReceiptDigest: null, status: "complete", proof } as const;
  return { ...unsigned, receiptDigest: releaseDigest("receipt", unsigned) };
}

type LayoutStepKey = readonly [releaseId: string, action: LayoutAction, workId: string, index: 0];

function readLayoutReceipt(db: Db, key: LayoutStepKey): StoredSessionRowReceipt | undefined {
  return db.prepare(`SELECT request_digest, receipt_digest, binding_json, receipt_json FROM main.${SESSION_ROW_RECEIPTS}
    WHERE release_id=? AND action=? AND work_id=? AND step_index=?`).get(...key) as StoredSessionRowReceipt | undefined;
}

function saveOrVerifyLayoutReceipt(db: Db, key: LayoutStepKey, binding: string,
  receipt: LayoutReceipt<LayoutAction, string | null>, saved: StoredSessionRowReceipt | undefined): void {
  const { requestDigest, receiptDigest } = receipt;
  const json = releaseJson(receipt);
  if (!saved) {
    db.prepare(`INSERT INTO main.${SESSION_ROW_RECEIPTS}
      (release_id, action, work_id, step_index, request_digest, receipt_digest, binding_json, receipt_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(...key, requestDigest, receiptDigest, binding, json);
  }
  const observed = saved ?? readLayoutReceipt(db, key);
  if (!observed || observed.request_digest !== requestDigest || observed.binding_json !== binding ||
      observed.receipt_digest !== receiptDigest || observed.receipt_json !== json) throw new SessionRowHold("layout-drift");
}

type LayoutBinding = Pick<PrepareStoreRequest, "target" | "hubMachineId" | "manifestDigest">;

function verifyPrepareReceipt(db: Db, args: LayoutBinding, activationDigest: string, prepareReceiptDigest: string,
  proof: LayoutProof<string>): string {
  const saved = db.prepare(`SELECT release_id, work_id, request_digest, receipt_digest, binding_json, receipt_json
    FROM main.${SESSION_ROW_RECEIPTS} WHERE action='prepare-store' AND step_index=0 AND receipt_digest=?`)
    .get(prepareReceiptDigest) as (StoredSessionRowReceipt & { release_id: string; work_id: string }) | undefined;
  if (!saved || !isRoamUuid(saved.release_id) || !isRoamUuid(saved.work_id)) throw new SessionRowHold("not-prepared");
  const { target, hubMachineId, manifestDigest } = args;
  for (const phase of ["apply", "admit"] as const) {
    if (saved.binding_json !== releaseJson({ target, phase, activationDigest, hubMachineId, manifestDigest })) continue;
    const request = { version: 1, target, hubMachineId, manifestDigest, releaseId: saved.release_id, request: {
      action: "prepare-store", phase, activationDigest, step: { workId: saved.work_id, index: 0, previousReceiptDigest: null },
    } } as const;
    const requestDigest = releaseDigest("request", request);
    const receipt = layoutReceipt({ version: 1, action: "prepare-store", releaseId: saved.release_id, requestDigest }, target, saved.work_id, proof);
    if (saved.request_digest === requestDigest && receipt.receiptDigest === prepareReceiptDigest && saved.receipt_json === releaseJson(receipt)) {
      return saved.release_id;
    }
  }
  throw new SessionRowHold("not-prepared");
}

/** Read back the prepare proof for this exact pin and accepted activation. */
export function assertPreparedSessionRows(db: Db, args: LayoutBinding, activationDigest: string, prepareReceiptDigest: string): void {
  if (!hasSessionRowReceiptTable(db)) throw new SessionRowHold("not-prepared");
  verifyPrepareReceipt(db, args, activationDigest, prepareReceiptDigest, readPreparedLayout(db));
}

/** Prepare one already-admitted worktree. The caller keeps traffic fenced and admits native index builds separately. */
export function prepareStore(db: Db, args: PrepareStoreRequest, guard: () => void,
  { lockBudgetMs = DEFAULT_PREPARE_LOCK_BUDGET_MS }: PrepareStoreOptions = {}): PrepareStoreResult {
  const { target, request: { phase, activationDigest, step }, releaseId, requestDigest, hubMachineId, manifestDigest } = args;
  const { instanceDigest: _instance, ...store } = target;
  const base = { version: 1, action: "prepare-store", releaseId, requestDigest } as const;
  const held = (code: SessionRowHoldCode): PrepareStoreResult =>
    ({ ...base, status: "held", target: store, code, lastReceiptDigest: null, feed: null });
  if (step.index !== 0 || step.previousReceiptDigest !== null) return held("step-conflict");
  if (!Number.isSafeInteger(lockBudgetMs) || lockBudgetMs < 1) return held("resource-hold");
  try {
    return withSessionRowEffect(db, store, guard, ({ checkDeadline, recheck }) => {
      // A running native DDL statement cannot be interrupted by this check.
      const writeLayout = (sql: string) => { checkDeadline(); db.exec(sql); };
      const active = sessionRowsActive(db);
      const legacy = checkStartupIndex(db, LEGACY_STARTUP_INDEX);
      const sessionRows = checkStartupIndex(db, SESSION_ROWS_STARTUP_INDEX);
      const table = hasSessionRowReceiptTable(db);
      const key = [releaseId, base.action, step.workId, 0] as const;
      const saved = table ? readLayoutReceipt(db, key) : undefined;
      const binding = releaseJson({ target, phase, activationDigest, hubMachineId, manifestDigest });
      if (saved && (saved.request_digest !== requestDigest || saved.binding_json !== binding)) throw new SessionRowHold("step-conflict");
      if (active !== Boolean(saved)) throw new SessionRowHold("layout-drift");
      if (!saved) {
        // An absent group with prior prepare records needs reconciliation. Do
        // not silently prepare a store where an earlier effect has gone missing.
        if (table && db.prepare(`SELECT 1 FROM main.${SESSION_ROW_RECEIPTS} LIMIT 1`).get()) throw new SessionRowHold("layout-drift");
        auditSessionRows(db, store, checkDeadline);
        recheck();
        if (!legacy) writeLayout(`CREATE INDEX ${LEGACY_STARTUP_INDEX.definition}`);
        if (!sessionRows) writeLayout(`CREATE INDEX ${SESSION_ROWS_STARTUP_INDEX.definition}`);
        for (const trigger of GENERATED_SESSION_ROW_TRIGGERS) writeLayout(trigger.sql);
        checkDeadline();
        checkSessionRowStore(db, store);
      }
      const receipt = layoutReceipt(base, target, step.workId, readPreparedLayout(db));
      if (!table) writeLayout(CREATE_SESSION_ROW_RECEIPTS);
      checkDeadline();
      saveOrVerifyLayoutReceipt(db, key, binding, receipt, saved);
      return receipt;
    }, Math.min(lockBudgetMs, MAX_PREPARE_LOCK_BUDGET_MS));
  } catch (error) {
    return held(sessionRowHoldCode(error));
  }
}

/** Remove only a receipted optional group after the caller drains and fences traffic. */
export function deactivateStore(db: Db, args: DeactivateStoreRequest, guard: () => void): DeactivateStoreResult {
  const { target, request: { activationDigest, prepareReceiptDigest, step }, releaseId, requestDigest, hubMachineId, manifestDigest } = args;
  const { instanceDigest: _instance, ...store } = target;
  const base = { version: 1, action: "deactivate-store", releaseId, requestDigest } as const;
  const held = (code: SessionRowHoldCode): DeactivateStoreResult =>
    ({ ...base, status: "held", target: store, code, lastReceiptDigest: null, feed: null });
  if (step.index !== 0 || step.previousReceiptDigest !== null) return held("step-conflict");
  try {
    return withSessionRowEffect(db, store, guard, ({ checkDeadline, recheck }) => {
      if (!hasSessionRowReceiptTable(db)) throw new SessionRowHold("not-prepared");
      const key = [releaseId, base.action, step.workId, 0] as const;
      const saved = readLayoutReceipt(db, key);
      const binding = releaseJson({ target, activationDigest, prepareReceiptDigest, hubMachineId, manifestDigest });
      if (saved && (saved.request_digest !== requestDigest || saved.binding_json !== binding)) throw new SessionRowHold("step-conflict");
      const triggers = sessionRowTriggers(db);
      if (saved ? triggers.length !== 0 : !exactSessionRowGroup(triggers)) throw new SessionRowHold("layout-drift");
      const indexes = readStartupIndexDigests(db);
      // On replay the group is gone. Rebuild the original proof from the exact
      // compiled group and the two indexes still present, not from receipt JSON.
      const prepared = saved ? [...OPTIONAL_SESSION_ROW_SQL].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0) : triggers;
      const prepareRelease = verifyPrepareReceipt(db, args, activationDigest, prepareReceiptDigest,
        layoutProof(indexes, releaseDigest("triggers", prepared)));
      if (releaseId === prepareRelease) throw new SessionRowHold("step-conflict");
      if (!saved) {
        recheck();
        for (const { name } of GENERATED_SESSION_ROW_TRIGGERS) {
          checkDeadline();
          db.exec(`DROP TRIGGER main.${name}`);
        }
        if (sessionRowTriggers(db).length !== 0) throw new SessionRowHold("layout-drift");
      }
      const proof = layoutProof(saved ? indexes : readStartupIndexDigests(db), null);
      const receipt = layoutReceipt(base, target, step.workId, proof);
      saveOrVerifyLayoutReceipt(db, key, binding, receipt, saved);
      return receipt;
    });
  } catch (error) {
    return held(sessionRowHoldCode(error));
  }
}

/** Called explicitly after duplicate todo sequences have been repaired. */
export function repairTodoSequenceIndex(db: Db): void {
  db.raw.transaction(() => {
    const meta = db.prepare("SELECT capture_enabled, roamable, problem FROM roam_meta WHERE id = 1").get() as Pick<Meta, "capture_enabled" | "roamable" | "problem"> | undefined;
    if (!meta) throw new Error("Missing core roaming metadata row");
    const exists = indexPresent(db, "todos", "idx_todos_session_seq", ["session_id", "seq"]);
    if (!exists) {
      if (meta.roamable !== 0 || !meta.problem?.startsWith(DUPLICATE)) {
        throw new Error("Missing core index idx_todos_session_seq without a duplicate diagnosis");
      }
      db.exec("CREATE UNIQUE INDEX idx_todos_session_seq ON todos(session_id, seq)");
    }
    if (meta.problem?.startsWith(DUPLICATE)) {
      const separator = meta.problem.indexOf("; ");
      const remaining = separator === -1 ? null : meta.problem.slice(separator + 2);
      db.prepare("UPDATE roam_meta SET roamable = 1, problem = ? WHERE id = 1").run(remaining);
    }
  }).immediate();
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
