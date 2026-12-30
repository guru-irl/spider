import { createHash } from "node:crypto";
import type { IntercomIntakeFence } from "@spider/intercom/protocol";
import { isIntercomIntakeFence } from "../../intercom/src/broker/protocol";
import { closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, parse, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { assertTestConfigPath, openDb, openDbReadOnly, SCHEMA_VERSION, withRetry } from "@spider/db-core";
import type { Db } from "@spider/db-core";
import { enforcePrivateSqliteMode, reserveSqliteFile } from "@spider/db-core/roam/sqlite-file";
import type { BatchHeader, JsonObject, StoreKey } from "@spider/db-core/roam/types";
import { assertBatchHeader, storeScope } from "@spider/db-core/roam/codec";
import type { Journal, JournalOperationState, Operation, RoamConfig } from "./contracts";
import { isMachineId } from "./machine-id";
import { openDiagnosticSnapshot } from "./diagnostic-snapshot";
import { isProvisionFailureReason, isProvisionSuccessReason, type ProvisionTerminalReceipt } from "./provision-contracts";
import { isAgentModeRepairs, isPermissionTighteningCount } from "./provision-permissions";

export const peerRemovalKind: "remove-peer" = "remove-peer";

function unsafe(): Error { return new Error("Unsafe journal path or symlink"); }

function checkOwned(stat: ReturnType<typeof fstatSync>, directory: boolean): void {
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  if ((directory ? !stat.isDirectory() : !stat.isFile()) ||
      (process.platform !== "win32" && uid !== undefined && stat.uid !== uid)) throw unsafe();
}

function makeDirectoryPrivate(path: string): void {
  const absolute = resolve(path);
  const root = parse(absolute).root;
  let current = root;
  for (const part of absolute.slice(root.length).split(/[\\/]+/).filter(Boolean)) {
    current = join(current, part);
    try { mkdirSync(current, { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    const stat = lstatSync(current);
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw unsafe();
  }
  const fd = openSync(absolute, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    checkOwned(stat, true);
    if (process.platform !== "win32" && (stat.mode & 0o7777) !== 0o700) fchmodSync(fd, 0o700);
  } finally { closeSync(fd); }
}

function checkSidecar(file: string, singleLink = false): boolean {
  let stat: ReturnType<typeof lstatSync>;
  try { stat = lstatSync(file); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
  if (stat.isSymbolicLink() || singleLink && stat.nlink !== 1) throw unsafe();
  checkOwned(stat, false);
  if (process.platform !== "win32" && (stat.mode & 0o7777) !== 0o600) throw unsafe();
  return true;
}

function prepareFile(file: string): void {
  if (!isAbsolute(file)) throw unsafe();
  // The shared fixture guard runs before this module creates any directories.
  assertTestConfigPath(file);
  makeDirectoryPrivate(dirname(file));
  const policy = { unsafe };
  const target = reserveSqliteFile(file, policy);
  if (process.platform !== "win32") enforcePrivateSqliteMode(file, target, policy);
  checkSidecar(`${file}-wal`);
  checkSidecar(`${file}-shm`);
}

function withDatabase<T>(file: string, fn: (db: Db) => T): T {
  prepareFile(file);
  const db = withRetry(() => openDb(file, { fileMustExist: true, checkpointOnClose: false }));
  try {
    db.pragma("synchronous = FULL");
    return fn(db);
  } finally { db.close(); }
}

function canonical(value: unknown, visiting: Set<object> = new Set()): string {
  if (value === null || typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number" && Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value))) return JSON.stringify(value);
  if (typeof value !== "object" || visiting.has(value)) throw new Error("Invalid operation arguments or result");
  if (!Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) {
    throw new Error("Invalid operation arguments or result");
  }
  visiting.add(value);
  try {
    if (Array.isArray(value)) return `[${Array.from(value, item => canonical(item, visiting)).join(",")}]`;
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map(key => `${JSON.stringify(key)}:${canonical(record[key], visiting)}`).join(",")}}`;
  } finally { visiting.delete(value); }
}

function objectJson(value: unknown): string {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid operation arguments or result");
  return canonical(value);
}

function digest(operation: Operation): string {
  if (!operation || typeof operation.id !== "string" || !operation.id ||
      !isMachineId(operation.machineId) ||
      typeof operation.kind !== "string" || !operation.kind ||
      !(operation.expectedEpoch === null || Number.isSafeInteger(operation.expectedEpoch) && operation.expectedEpoch > 0)) {
    throw new Error("Invalid operation arguments");
  }
  objectJson(operation.args);
  const input = canonical({ machineId: operation.machineId, expectedEpoch: operation.expectedEpoch, kind: operation.kind, args: operation.args });
  return createHash("sha256").update(input).digest("hex");
}

function checkPeerReservationDatabase(file: string): boolean {
  assertTestConfigPath(file);
  const exists = checkSidecar(file, true);
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    if (checkSidecar(file + suffix, true) && !exists) throw unsafe();
  }
  return exists;
}

/** Inspect a verified copy without opening or repairing the source database. */
export function openPrivateJournalSnapshot(file: string): Db | undefined {
  return checkPeerReservationDatabase(file) ? openDiagnosticSnapshot(file) : undefined;
}

/** Each reservation callback uses this checked, private journal connection. */
export function readPeerReservationDatabase<T>(file: string, read: (db: Db) => T, busyTimeoutMs?: number): T | undefined {
  if (!checkPeerReservationDatabase(file)) return undefined;
  const db = openDbReadOnly(file, { busyTimeoutMs });
  if (!db) throw unsafe();
  try { return db.raw.transaction(() => read(db)).deferred(); } finally { db.close(); }
}
export function withPeerReservationDatabase<T>(file: string, work: (db: Db) => T): T {
  checkPeerReservationDatabase(file);
  return withDatabase(file, work);
}

function parseResult(text: string): JsonObject {
  const value: unknown = JSON.parse(text);
  objectJson(value);
  return value as JsonObject;
}

type OperationRow = { digest: string; result_json: string | null };
type ProvisionRow = { operation_id: string; machine_id: string; kind: string; expected_epoch: number | null;
  result_json: string | null; completed_at: number | null };
const provisionId = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const sha256 = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const provisionColumns = "operation_id,machine_id,kind,expected_epoch,result_json,completed_at";

function provisionRow(db: Db, id: string): ProvisionRow | undefined {
  return db.prepare(`SELECT ${provisionColumns} FROM roam_operations WHERE operation_id=?`).get(id) as ProvisionRow | undefined;
}
function decodeProvisionEvidence(text: string): JsonObject | null {
  // The largest child proof is the bounded private-mode repair reply.
  if (text.length > 4 * 1024 * 1024) return null;
  try { return parseResult(text); } catch { return null; }
}
function provisionAction(db: Db, id: string, action: string): JsonObject | null | undefined {
  const rows = db.prepare("SELECT DISTINCT result_json FROM roam_operation_actions WHERE operation_id=? AND action=? LIMIT 2")
    .all(id, action) as { result_json: string }[];
  return rows.length === 0 ? undefined : rows.length === 1 ? decodeProvisionEvidence(rows[0].result_json) : null;
}
export interface ProvisionHistory {
  kind: string; machineId: string; expectedEpoch: number | null; result: JsonObject | null;
  actions: readonly { action: string; result: JsonObject }[];
}
/** Use the caller's transaction so the attempt and its actions have one snapshot. */
export function readProvisionHistory(db: Db, id: string): ProvisionHistory | null {
  const row = provisionRow(db, id);
  if (!row) return null;
  const invalid = () => new Error("provision-reservation-invalid");
  if (!isMachineId(row.machine_id)) throw invalid();
  const result = row.result_json === null ? null : decodeProvisionEvidence(row.result_json);
  const actions = (db.prepare("SELECT action,result_json FROM roam_operation_actions WHERE operation_id=? ORDER BY seq LIMIT 257")
    .all(id) as { action: string; result_json: string }[]).map(row => {
      const decoded = decodeProvisionEvidence(row.result_json);
      if (!decoded) throw invalid();
      return { action: row.action, result: decoded };
    });
  const done = actions.filter(item => item.action === "done");
  if (actions.length > 256 || row.result_json !== null && !result ||
      (result ? row.completed_at === null || done.length !== 1 || canonical(done[0].result) !== canonical(result) : done.length !== 0)) throw invalid();
  return { kind: row.kind, machineId: row.machine_id, expectedEpoch: row.expected_epoch, result, actions };
}
/** Look up a request without allowing a read-only preflight to begin or repair it. */
export function readBoundOperation(db: Db, operation: Operation): null | { kind: "mismatch" | "pending" } | { kind: "done"; result: JsonObject } {
  const row = db.prepare("SELECT digest FROM roam_operations WHERE operation_id=?").get(operation.id) as { digest: unknown } | undefined;
  if (!row) return null;
  if (row.digest !== digest(operation)) return { kind: "mismatch" };
  const history = readProvisionHistory(db, operation.id);
  if (!history || history.kind !== operation.kind || history.machineId !== operation.machineId || history.expectedEpoch !== operation.expectedEpoch ||
      history.result !== null && history.actions.at(-1)?.action !== "done") throw new Error("Invalid operation replay evidence");
  return history.result ? { kind: "done", result: history.result } : { kind: "pending" };
}

function provisionMarker(value: JsonObject | null | undefined, id: string):
    { installOperationId: string; releaseHash: string; contextDigest: string } | null {
  if (!value || Object.keys(value).length !== 3 || value.installOperationId !== `${id}-install` ||
      !sha256(value.releaseHash) || !sha256(value.contextDigest)) return null;
  return { installOperationId: value.installOperationId, releaseHash: value.releaseHash, contextDigest: value.contextDigest };
}
function provisionInstallResult(db: Db, outer: ProvisionRow): JsonObject | null | undefined {
  const id = `${outer.operation_id}-install`, child = provisionRow(db, id);
  if (!child) return undefined;
  if (child.kind !== "provision" || child.expected_epoch !== null || child.machine_id !== outer.machine_id ||
      child.completed_at === null || child.result_json === null) return null;
  const result = decodeProvisionEvidence(child.result_json), action = provisionAction(db, id, "done");
  if (!result || !action || canonical(action) !== canonical(result) || result.operationId !== id ||
      result.home !== null || result.epoch !== null || result.repairCommand !== null) return null;
  return result;
}
function provisionSuccess(db: Db, outer: ProvisionRow, marker: NonNullable<ReturnType<typeof provisionMarker>>):
    Extract<ProvisionTerminalReceipt, { code: 0 }> | null {
  const consent = provisionAction(db, outer.operation_id, "human-consent");
  if (!consent || consent.operationId !== outer.operation_id || consent.machineId !== outer.machine_id ||
      consent.releaseHash !== marker.releaseHash || (consent.consent !== "destination-auth" && consent.consent !== "copilot-auth") ||
      typeof consent.target !== "string" || !consent.target || /[\u0000-\u001f\u007f]/.test(consent.target)) return null;
  const child = provisionInstallResult(db, outer), value = child?.value;
  if (child?.code !== 0 || !isProvisionSuccessReason(child.reason) || !value || typeof value !== "object" || Array.isArray(value) ||
      value.hostingReady !== (child.reason === "installed") ||
      value.permissionTightenings != null && !isPermissionTighteningCount(value.permissionTightenings) ||
      value.privateModeRepairs !== undefined && !isAgentModeRepairs(value.privateModeRepairs)) return null;
  return { code: 0, reason: child.reason, ...marker };
}
/** Verify a marker-only historical success without changing the journal. */
export function verifiedHistoricalProvision(db: Db, id: string): Extract<ProvisionTerminalReceipt, { code: 0 }> | null {
  const row = provisionRow(db, id);
  if (!row || row.kind !== "provision-cli" || row.result_json !== null || row.completed_at !== null || row.expected_epoch !== null ||
      !provisionId.test(id) || !isMachineId(row.machine_id) || provisionAction(db, id, "done") !== undefined) return null;
  const marker = provisionMarker(provisionAction(db, id, "provision-completed"), id);
  return marker ? provisionSuccess(db, row, marker) : null;
}

function writeOperationDone(db: Db, id: string, encoded: string): void {
  db.prepare("INSERT INTO roam_operation_actions(operation_id,action,result_json) VALUES (?,'done',?)").run(id, encoded);
  db.prepare("UPDATE roam_operations SET result_json=?,completed_at=? WHERE operation_id=?").run(encoded, Date.now(), id);
}
function writeProvisionDone(db: Db, id: string, receipt: ProvisionTerminalReceipt): void {
  writeOperationDone(db, id, objectJson({ ...receipt, operationId: id }));
}

/** Complete removal on the same connection and transaction that retires the reservation. */
export function recordPeerRemovalDone(db: Db, operation: Operation, result: JsonObject): void {
  if (!db.raw.inTransaction || operation.kind !== peerRemovalKind || readBoundOperation(db, operation)?.kind !== "pending")
    throw new Error("Cannot complete unbound peer removal");
  writeOperationDone(db, operation.id, objectJson(result));
}
function repairCompletedProvisions(db: Db): void {
  const rows = db.prepare(`SELECT ${provisionColumns} FROM roam_operations o WHERE kind='provision-cli'
    AND result_json IS NULL AND completed_at IS NULL AND expected_epoch IS NULL
    AND EXISTS (SELECT 1 FROM roam_operation_actions a WHERE a.operation_id=o.operation_id AND action='provision-completed')
    AND NOT EXISTS (SELECT 1 FROM roam_operation_actions a WHERE a.operation_id=o.operation_id AND action='done')`).all() as ProvisionRow[];
  for (const row of rows) {
    const id = row.operation_id;
    const receipt = verifiedHistoricalProvision(db, id);
    if (receipt) writeProvisionDone(db, id, receipt);
  }
}

const artifactKinds = new Set(["export", "artifact-transfer", "artifact-pull", "sync-accept", "import", "move", "session-start"]);
const artifactKindFilter = `kind IN (${[...artifactKinds].map(() => "?").join(",")})`;
export function readOnlyOperation(kind: string): boolean { return ["stores", "inventory", "cursor", "receipt", "split"].includes(kind); }
function referenceTerms(value: string): string[] { return [value, basename(value).replace(/\.ndjson$/, "")]; }
function referenceHash(value: string): string { return createHash("sha256").update(value).digest("hex"); }
function resultReferences(value: unknown): string[] {
  const refs = new Set<string>();
  function visit(item: unknown): void {
    if (!item || typeof item !== "object") return;
    for (const [key, child] of Object.entries(item)) {
      if (["artifact", "artifactId", "id", "file", "batchId", "exportId"].includes(key) && typeof child === "string")
        for (const term of referenceTerms(child)) refs.add(term);
      else visit(child);
    }
  }
  visit(value); return [...refs];
}
export interface ArtifactJournal extends Journal {
  begin(operation: Operation, pinnedLook?: { digest: string; noSettings: boolean }): ReturnType<Journal["begin"]>;
  beginRelease(operation: Operation): ReturnType<Journal["begin"]> | null;
  lookupOperation(id: string): JournalOperationState | null;
  hasArtifactReference(value: string): boolean;
  referenceCheck(): (value: string) => boolean;
  releaseArtifact(value: string): void;
  cancel(id: string): void;
  finishProvision(id: string, receipt: ProvisionTerminalReceipt): void;
}
type ReferenceRow = { operation_id: string; machine_id: string; kind: string; result_json: string | null; references_json: string | null; released: number; completed_at: number | null };
function rowReferences(db: Db, row: ReferenceRow): Set<string> {
  const refs = new Set<string>(row.references_json === null ? [] : JSON.parse(row.references_json) as string[]);
  for (const action of db.prepare("SELECT result_json FROM roam_operation_actions WHERE operation_id=?").all(row.operation_id) as { result_json: string }[]) {
    if (action.result_json === row.result_json) continue;
    for (const value of resultReferences(parseResult(action.result_json))) refs.add(referenceHash(value));
  }
  if (row.result_json !== null) for (const value of resultReferences(parseResult(row.result_json))) refs.add(referenceHash(value));
  return refs;
}
export function releaseJournalArtifact(journal: Journal, value: string): void {
  (journal as Partial<ArtifactJournal>).releaseArtifact?.(value);
}

// A source can fail before it receives the capture plan that begins the move.
// Keep its diagnostic separate from authoritative operation state.
export const relocateStopCheckFailed = "relocate-stop-check-failed";

function migrateJournal(db: Db): void {
  db.exec(`
      CREATE TABLE IF NOT EXISTS roam_operations (
        operation_id TEXT PRIMARY KEY,
        machine_id TEXT NOT NULL,
        expected_epoch INTEGER,
        kind TEXT NOT NULL,
        digest TEXT NOT NULL,
        result_json TEXT
      );
      CREATE TABLE IF NOT EXISTS roam_operation_actions (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        operation_id TEXT NOT NULL REFERENCES roam_operations(operation_id),
        action TEXT NOT NULL,
        result_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS roam_operation_actions_id ON roam_operation_actions(operation_id, seq);
      CREATE TABLE IF NOT EXISTS roam_relocate_stop_checks (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        move_id TEXT NOT NULL,
        recorded_at INTEGER NOT NULL,
        result_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS roam_relocate_stop_checks_move ON roam_relocate_stop_checks(move_id, seq);
      CREATE INDEX IF NOT EXISTS roam_relocate_stop_checks_retention ON roam_relocate_stop_checks(recorded_at);
      CREATE TABLE IF NOT EXISTS roam_journal_sweep (
        id INTEGER PRIMARY KEY CHECK(id=1), completed_at INTEGER NOT NULL, operation_id TEXT NOT NULL
      );
    `);
  const columns = new Set((db.raw.pragma("table_info(roam_operations)") as { name: string }[]).map(row => row.name));
  for (const [name, ddl] of [["references_json", "TEXT"], ["released", "INTEGER NOT NULL DEFAULT 0"], ["completed_at", "INTEGER"]])
    if (!columns.has(name)) db.exec(`ALTER TABLE roam_operations ADD COLUMN ${name} ${ddl}`);
  db.prepare("UPDATE roam_operations SET completed_at=? WHERE result_json IS NOT NULL AND completed_at IS NULL").run(Date.now());
  db.exec("CREATE INDEX IF NOT EXISTS roam_operations_completed ON roam_operations(completed_at)");
  db.exec("CREATE INDEX IF NOT EXISTS roam_operations_retention ON roam_operations(completed_at,operation_id)");
  repairCompletedProvisions(db);
}

/** Set up reservation storage only for a hub writer, inside its short SQLite transaction. */
export function migratePeerReservationTables(db: Db): void {
  migrateJournal(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS roam_peer_reservations (
      alias_key TEXT PRIMARY KEY NOT NULL, machine_id TEXT NOT NULL UNIQUE,
      operation_id TEXT NOT NULL UNIQUE, reservation_json TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS roam_peer_reservation_import (
      id INTEGER PRIMARY KEY CHECK(id=1), hub_machine_id TEXT NOT NULL, legacy_digest TEXT
    );
    CREATE TABLE IF NOT EXISTS roam_provision_attempts (
      operation_id TEXT PRIMARY KEY NOT NULL, install_operation_id TEXT NOT NULL UNIQUE,
      alias TEXT NOT NULL, machine_id TEXT NOT NULL, mode TEXT NOT NULL CHECK(mode IN ('ordinary','enroll','rebind')),
      CHECK(install_operation_id=operation_id || '-install')
    );
  `);
}

type RetentionRow = { operation_id: string; machine_id: string; expected_epoch: number | null; kind: string; digest: string;
  released: number; completed_at: number; result_bytes: number; references_bytes: number | null };
type RetentionEvidence = { row: RetentionRow; result: JsonObject; actions: { action: string; result: JsonObject }[] };
const retentionBatch = 128, retentionActions = 256, retentionResultBytes = 1024 * 1024, retentionPageBytes = 2 * 1024 * 1024;
const retentionBudget = Symbol("retention budget");
function retentionBatchId(kind: string, id: string): string | null {
  if (kind === "export" || kind === "ledger-proof") return isMachineId(id) ? id : null;
  const prefix: Record<string, string> = { "artifact-pull": "pull-", "artifact-transfer": "send-", "sync-accept": "accept-", import: "import-", "release-export": "release-" };
  const start = prefix[kind];
  if (!start || !id.startsWith(start)) return null;
  const batch = id.slice(start.length);
  return isMachineId(batch) ? batch : null;
}
function retentionObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
export function assertStoredBatchHeader(value: unknown): asserts value is BatchHeader {
  if (!retentionObject(value) || typeof value.schema !== "number" || !Number.isInteger(value.schema) ||
      value.schema < 1 || value.schema > SCHEMA_VERSION) throw new Error("Invalid stored batch schema");
  assertBatchHeader({ ...value, schema: SCHEMA_VERSION });
}
function retentionExport(evidence: RetentionEvidence, id: string): { empty: boolean; sha256: string | null } | null {
  const value = evidence.result.value;
  if (!retentionObject(value)) return null;
  try { assertStoredBatchHeader(value.header); } catch { return null; }
  const header = value.header;
  if (header.batchId !== id || header.senderMachine !== evidence.row.machine_id) return null;
  const artifact = value.artifact;
  let sha256: string | null = null;
  if (header.count === 0) { if (artifact !== null) return null; }
  else {
    if (!retentionObject(artifact) || artifact.id !== id || !["batch", "bulk-batch"].includes(String(artifact.kind)) || !sha256Value(artifact.sha256)) return null;
    sha256 = artifact.sha256;
  }
  let snapshotsAbsent = true;
  for (const action of evidence.actions) {
    if (action.action !== "export-snapshot") continue;
    const snapshot = action.result;
    if (!isDeepStrictEqual(snapshot.header, header) || !sha256Value(snapshot.sha256) ||
        sha256 !== null && snapshot.sha256 !== sha256) snapshotsAbsent = false;
    if (typeof snapshot.file !== "string" || !isAbsolute(snapshot.file)) { snapshotsAbsent = false; continue; }
    try { if (lstatSync(snapshot.file, { throwIfNoEntry: false })) snapshotsAbsent = false; } catch { snapshotsAbsent = false; }
  }
  return snapshotsAbsent ? { empty: header.count === 0, sha256 } : null;
}
function sha256Value(value: unknown): value is string { return typeof value === "string" && /^[a-f0-9]{64}$/.test(value); }

function checkedRetentionJournal(file: string): boolean {
  if (!isAbsolute(file) || resolve(file) !== file) throw unsafe();
  const parent = dirname(file);
  try {
    const stat = lstatSync(parent);
    if (stat.isSymbolicLink() || realpathSync(parent) !== parent) throw unsafe();
    checkOwned(stat, true);
    if (process.platform !== "win32" && (stat.mode & 0o7777) !== 0o700) throw unsafe();
  } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
  return checkPeerReservationDatabase(file);
}

/** Expire only settled sync evidence. Missing, ambiguous or unreadable evidence stays. */
export async function pruneJournal(file: string, cutoff: number, role: RoamConfig["role"], pinned: ReadonlySet<string>, stopped: () => boolean, signal?: AbortSignal): Promise<number> {
  if (!Number.isSafeInteger(cutoff) || cutoff < 0 || !["hub", "box"].includes(role)) throw new Error("Invalid journal retention");
  if (!checkedRetentionJournal(file)) return 0;
  let removed = 0, busyAttempts = 0;
  const run = async () => {
    const db = openDb(file, { fileMustExist: true, busyTimeoutMs: 0, checkpointOnClose: false });
    let proofKept = false;
    try {
      db.pragma("synchronous = FULL");
      const metadata = `operation_id,machine_id,expected_epoch,kind,digest,released,completed_at,
        octet_length(result_json) AS result_bytes,octet_length(references_json) AS references_bytes`;
      const find = db.prepare(`SELECT ${metadata} FROM roam_operations WHERE operation_id=?`);
      const page = db.prepare(`SELECT ${metadata} FROM roam_operations INDEXED BY roam_operations_retention
        WHERE completed_at <= ? AND (completed_at,operation_id) > (?,?) ORDER BY completed_at,operation_id LIMIT ?`);
      const headers = db.prepare(`SELECT action,octet_length(result_json) AS bytes FROM roam_operation_actions
        WHERE operation_id=? ORDER BY seq LIMIT ?`);
      const values = db.prepare("SELECT action,result_json FROM roam_operation_actions WHERE operation_id=? ORDER BY seq LIMIT ?");
      const body = db.prepare("SELECT result_json,references_json FROM roam_operations WHERE operation_id=?");
      const reservation = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='roam_peer_reservations'").get()
        ? db.prepare("SELECT 1 FROM roam_peer_reservations WHERE machine_id=? AND operation_id IN (?,?)") : null;
      const deleteActions = db.prepare("DELETE FROM roam_operation_actions WHERE operation_id=?");
      const deleteOperation = db.prepare("DELETE FROM roam_operations WHERE operation_id=?");
      const deleteStops = db.prepare("DELETE FROM roam_relocate_stop_checks WHERE seq IN (SELECT seq FROM roam_relocate_stop_checks WHERE recorded_at <= ? ORDER BY recorded_at LIMIT 128)");
      const progress = db.prepare("SELECT completed_at,operation_id FROM roam_journal_sweep WHERE id=1").get() as { completed_at: number; operation_id: string } | undefined;
      if (progress && (!Number.isSafeInteger(progress.completed_at) || typeof progress.operation_id !== "string")) throw new Error("Invalid journal sweep cursor");
      let afterTime = progress?.completed_at ?? -1, afterId = progress?.operation_id ?? "";
      const walTooLarge = () => (lstatSync(`${file}-wal`, { throwIfNoEntry: false })?.size ?? 0) > 64 * 1024 * 1024;
      while (!stopped()) {
        // An open connection keeps the file at its largest size, so shrink it before giving up.
        if (walTooLarge()) db.pragma("wal_checkpoint(TRUNCATE)");
        if (walTooLarge()) {
          console.error("Roam journal cleanup stopped: WAL exceeds 64 MiB; continuing on the next pass.");
          break;
        }
        let exhausted = false, committed = 0;
        db.raw.transaction(() => {
          if (stopped()) return;
          const rows = page.all(cutoff, afterTime, afterId, retentionBatch) as RetentionRow[];
          if (!rows.length) {
            deleteStops.run(cutoff);
            db.prepare("DELETE FROM roam_journal_sweep WHERE id=1").run();
            exhausted = true; return;
          }
          let decoded = 0, last: RetentionRow | undefined;
          const started = performance.now();
          const inspect = (row: RetentionRow): RetentionEvidence | null | typeof retentionBudget => {
            const batch = retentionBatchId(row.kind, row.operation_id);
            if (!batch || pinned.has(batch) || !isMachineId(row.machine_id) || row.expected_epoch !== null || !sha256Value(row.digest) ||
                !Number.isSafeInteger(row.completed_at) || row.completed_at >= cutoff || ![0, 1].includes(row.released) ||
                !Number.isSafeInteger(row.result_bytes) ||
                !(row.references_bytes === null || Number.isSafeInteger(row.references_bytes) && row.references_bytes >= 0) ||
                row.kind !== "ledger-proof" && row.kind !== "release-export" && row.released !== 1 ||
                reservation?.get(row.machine_id, row.operation_id, `${row.operation_id}-install`)) return null;
            const actions = headers.all(row.operation_id, retentionActions + 1) as { action: string; bytes: number }[];
            const allowed: Record<string, readonly string[]> = { export: ["export-snapshot"], "sync-accept": ["staged"],
              "artifact-transfer": ["layout", "bulk-chunks"], import: ["validation-attempt"] };
            if (!actions.length || actions.length > retentionActions || actions.at(-1)?.action !== "done" ||
                actions.slice(0, -1).some(action => !allowed[row.kind]?.includes(action.action)) ||
                actions.some(action => !Number.isSafeInteger(action.bytes) || action.bytes < 2 || action.bytes > retentionResultBytes)) return null;
            const bytes = row.result_bytes + (row.references_bytes ?? 0) + actions.reduce((sum, action) => sum + action.bytes, 0);
            if (decoded + bytes > retentionPageBytes) return retentionBudget;
            decoded += bytes;
            const stored = body.get(row.operation_id) as { result_json: string; references_json: string | null } | undefined;
            const entries = values.all(row.operation_id, retentionActions + 1) as { action: string; result_json: string }[];
            if (!stored || entries.length !== actions.length || entries.at(-1)?.result_json !== stored.result_json) return null;
            try {
              if (stored.references_json !== null) {
                const refs: unknown = JSON.parse(stored.references_json);
                if (!Array.isArray(refs) || !refs.every(sha256Value)) return null;
              }
              const result = parseResult(stored.result_json);
              return { row, result, actions: entries.slice(0, -1).map(entry => ({ action: entry.action, result: parseResult(entry.result_json) })) };
            } catch { return null; }
          };
          for (const row of rows) {
            if (stopped() || last && performance.now() - started >= 8) break;
            const before = decoded, evidence = inspect(row);
            if (evidence === retentionBudget) { if (last) break; last = row; continue; }
            if (evidence) {
              const batch = retentionBatchId(row.kind, row.operation_id)!;
              let remove = true, pair: RetentionEvidence | undefined;
              if (row.kind === "ledger-proof") { if (!proofKept) { proofKept = true; remove = false; } }
              else if (row.kind === "export") {
                const exported = retentionExport(evidence, batch);
                if (!exported) remove = false;
                else {
                  const saved = find.get(`release-${batch}`) as RetentionRow | undefined;
                  if (exported.empty) { if (saved) remove = false; }
                  else if (!saved) remove = false;
                  else {
                    const checked = inspect(saved);
                    if (checked === retentionBudget) { if (before > 0) break; remove = false; }
                    else if (!checked || checked.row.machine_id !== row.machine_id ||
                      !retentionObject(checked.result.value) || !(role === "hub" && checked.result.value.released === null ||
                      checked.result.value.released === batch && checked.result.value.sha256 === exported.sha256)) remove = false;
                    else pair = checked;
                  }
                }
              } else if (row.kind === "release-export") {
                const value = evidence.result.value;
                if (role === "box" || find.get(batch) || !retentionObject(value) || value.released !== null) remove = false;
              }
              if (remove) {
                for (const id of pair ? [pair.row.operation_id, row.operation_id] : [row.operation_id]) {
                  deleteActions.run(id); committed += deleteOperation.run(id).changes;
                }
              }
            }
            last = row;
          }
          if (last) {
            afterTime = last.completed_at; afterId = last.operation_id;
            db.prepare("INSERT INTO roam_journal_sweep VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET completed_at=excluded.completed_at,operation_id=excluded.operation_id")
              .run(afterTime, afterId);
          }
          if (last && !stopped()) deleteStops.run(cutoff);
        }).immediate();
        removed += committed;
        if (exhausted || stopped()) break;
        await new Promise<void>(resolve => setImmediate(resolve));
      }
    } finally { db.close(); }
  };
  while (!stopped()) {
    try { await run(); return removed; }
    catch (error) {
      if (!/SQLITE_BUSY|SQLITE_LOCKED|database is locked/i.test(`${(error as { code?: string })?.code ?? ""} ${error instanceof Error ? error.message : ""}`)) throw error;
      if (++busyAttempts >= 60) {
        console.error("Roam journal cleanup is busy; continuing on the next pass.");
        return removed;
      }
    }
    if (stopped() || signal?.aborted) break;
    await new Promise<void>(resolve => {
      const done = () => { clearTimeout(timer); signal?.removeEventListener("abort", done); resolve(); };
      const timer = setTimeout(done, 1000);
      signal?.addEventListener("abort", done, { once: true });
      if (signal?.aborted) done();
    });
  }
  return removed;
}

/** A local operation journal. Each call closes its SQLite handle after commit. */
export function openJournal(file: string): ArtifactJournal {
  withDatabase(file, db => db.raw.transaction(() => migrateJournal(db)).immediate());
  const referenceCheck = (): ((value: string) => boolean) => withDatabase(file, db => {
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='freeze_journal'").get() &&
        db.prepare("SELECT 1 FROM freeze_journal WHERE state IS NULL OR state NOT IN ('complete','aborted') LIMIT 1").get()) return () => true;
    const references = new Set<string>();
    for (const row of db.prepare(`SELECT * FROM roam_operations WHERE ${artifactKindFilter} AND released=0`).iterate(...artifactKinds) as Iterable<ReferenceRow>) {
      if (row.result_json === null && row.references_json === null) return () => true;
      for (const ref of rowReferences(db, row)) references.add(ref);
    }
    return value => referenceTerms(value).some(term => references.has(referenceHash(term)));
  });
  const begin = (db: Db, operation: Operation, pinnedLook?: { digest: string; noSettings: boolean }): ReturnType<Journal["begin"]> => {
    const argumentsDigest = digest(operation);
    const row = db.prepare("SELECT digest, result_json FROM roam_operations WHERE operation_id = ?").get(operation.id) as OperationRow | undefined;
    if (row) {
      if (row.digest !== argumentsDigest) throw new Error("Operation ID already has different arguments");
      return row.result_json === null
        ? { kind: "pending", result: null }
        : { kind: "done", result: parseResult(row.result_json) };
    }
    const refs = resultReferences(operation.args);
    if (operation.kind === "export") refs.push(operation.id);
    db.prepare("INSERT INTO roam_operations(operation_id, machine_id, expected_epoch, kind, digest, references_json) VALUES (?, ?, ?, ?, ?, ?)")
      .run(operation.id, operation.machineId, operation.expectedEpoch, operation.kind, argumentsDigest, JSON.stringify([...new Set(refs.map(referenceHash))]));
    if (pinnedLook) db.prepare("INSERT INTO roam_operation_actions(operation_id, action, result_json) VALUES (?, ?, ?)")
      .run(operation.id, "provision-look-pinned", objectJson(pinnedLook));
    return { kind: "new", result: null };
  };
  return {
    begin(operation, pinnedLook) {
      return withDatabase(file, db => db.raw.transaction(() => begin(db, operation, pinnedLook)).immediate());
    },
    beginRelease(operation) {
      if (operation.kind !== "release-export" || typeof operation.args.exportId !== "string") throw new Error("Invalid release operation");
      return withDatabase(file, db => db.raw.transaction(() => {
        const row = db.prepare("SELECT machine_id,result_json FROM roam_operations WHERE operation_id=?").get(operation.args.exportId) as
          { machine_id: string; result_json: string | null } | undefined;
        if (!row) return null;
        if (row.machine_id !== operation.machineId || row.result_json === null) throw new Error("Release evidence is unavailable");
        return begin(db, operation);
      }).immediate());
    },
    lookupOperation(id) {
      if (typeof id !== "string" || !id) throw new Error("Invalid operation ID");
      return withDatabase(file, db => {
        const row = db.prepare("SELECT machine_id, result_json FROM roam_operations WHERE operation_id = ?").get(id) as
          { machine_id: string; result_json: string | null } | undefined;
        if (!row) return null;
        if (!isMachineId(row.machine_id)) throw new Error("Invalid journal operation machine");
        return { machineId: row.machine_id, state: row.result_json === null ? "pending" as const : "done" as const };
      });
    },
    record(id, action, result) {
      if (typeof id !== "string" || !id || typeof action !== "string" || !action) throw new Error("Invalid journal action");
      const encoded = objectJson(result);
      withDatabase(file, db => db.raw.transaction(() => {
        const row = db.prepare("SELECT digest, result_json FROM roam_operations WHERE operation_id = ?").get(id) as OperationRow | undefined;
        if (!row) {
          if (action !== relocateStopCheckFailed) throw new Error("Operation has not begun");
          db.prepare("INSERT INTO roam_relocate_stop_checks(move_id, recorded_at, result_json) VALUES (?, ?, ?)").run(id, Date.now(), encoded);
          return;
        }
        if (row.result_json !== null) {
          if (action === "done" && row.result_json === encoded) return;
          throw new Error("Operation already completed");
        }
        if (action === "done") writeOperationDone(db, id, encoded);
        else db.prepare("INSERT INTO roam_operation_actions(operation_id, action, result_json) VALUES (?, ?, ?)").run(id, action, encoded);
      }).immediate());
    },
    finishProvision(id, receipt) {
      const invalid = () => new Error("Invalid provision completion evidence");
      if (!provisionId.test(id) || receipt.installOperationId !== `${id}-install` ||
          !(receipt.code === 0 && isProvisionSuccessReason(receipt.reason) && sha256(receipt.releaseHash) && sha256(receipt.contextDigest) ||
            receipt.code === 1 && isProvisionFailureReason(receipt.reason))) throw invalid();
      withDatabase(file, db => db.raw.transaction(() => {
        const row = provisionRow(db, id);
        if (!row || row.kind !== "provision-cli" || row.expected_epoch !== null || !isMachineId(row.machine_id)) throw invalid();
        if (row.result_json !== null) {
          if (row.result_json !== objectJson({ ...receipt, operationId: id })) throw invalid();
          return;
        }
        if (row.completed_at !== null || provisionAction(db, id, "done") !== undefined) throw invalid();
        const existing = provisionAction(db, id, "provision-completed");
        if (receipt.code === 0) {
          const { installOperationId, releaseHash, contextDigest } = receipt, marker = { installOperationId, releaseHash, contextDigest };
          if (provisionSuccess(db, row, marker)?.reason !== receipt.reason ||
              existing !== undefined && (!existing || canonical(existing) !== canonical(marker))) throw invalid();
          if (existing === undefined) db.prepare("INSERT INTO roam_operation_actions(operation_id,action,result_json) VALUES (?,'provision-completed',?)")
            .run(id, objectJson(marker));
        } else {
          const child = provisionInstallResult(db, row);
          if (existing !== undefined || child !== undefined && (child?.code !== 1 || child.reason !== receipt.reason || child.value !== null)) throw invalid();
        }
        writeProvisionDone(db, id, receipt);
      }).immediate());
    },
    read(id) {
      return withDatabase(file, db => {
        const rows = db.prepare("SELECT action, result_json FROM roam_operation_actions WHERE operation_id = ? ORDER BY seq").all(id) as { action: string; result_json: string }[];
        return rows.map(row => ({ action: row.action, result: parseResult(row.result_json) }));
      });
    },
    referenceCheck,
    hasArtifactReference(value) {
      if (typeof value !== "string" || !value) throw new Error("Invalid artifact reference");
      return referenceCheck()(value);
    },
    releaseArtifact(value) {
      const terms = referenceTerms(value).map(referenceHash);
      withDatabase(file, db => db.raw.transaction(() => {
        for (const row of db.prepare(`SELECT * FROM roam_operations WHERE ${artifactKindFilter} AND result_json IS NOT NULL AND released=0`).all(...artifactKinds) as ReferenceRow[]) {
          const refs = rowReferences(db, row);
          if (terms.some(term => refs.has(term))) db.prepare("UPDATE roam_operations SET released=1 WHERE operation_id=?").run(row.operation_id);
        }
      }).immediate());
    },
    cancel(id) {
      withDatabase(file, db => db.raw.transaction(() => {
        const row = db.prepare("SELECT result_json FROM roam_operations WHERE operation_id=?").get(id) as { result_json: string | null } | undefined;
        if (!row || row.result_json !== null) return;
        const result = objectJson({ cancelled: true });
        db.prepare("INSERT INTO roam_operation_actions(operation_id,action,result_json) VALUES (?,'done',?)").run(id, result);
        db.prepare("UPDATE roam_operations SET result_json=?,completed_at=?,released=1 WHERE operation_id=?").run(result, Date.now(), id);
      }).immediate());
    },
  };
}

export type FreezeJournalState = "freezing" | "frozen" | "aborting" | "aborted" | "complete";
export interface FreezeProgress { sessionId: string; moveId: string; epoch: number; state: FreezeJournalState }
export interface FreezeJournal extends ArtifactJournal {
  beginFreeze(sessionId: string, moveId: string, epoch: number): FreezeProgress;
  readIntercomFence(sessionId: string, moveId: string): IntercomIntakeFence | null;
  bindIntercomFence(fence: IntercomIntakeFence): void;
  readFreeze(sessionId: string, moveId: string): FreezeProgress | null;
  readFreezeRoster(sessionId: string, moveId: string): readonly StoreKey[] | null;
  bindFreezeRoster(sessionId: string, moveId: string, epoch: number, stores: readonly StoreKey[]): void;
  advanceFreeze(sessionId: string, moveId: string, epoch: number, state: FreezeJournalState): FreezeProgress;
}

type FreezeRow = { session_id: string; move_id: string; epoch: number; state: string };
const freezeStates: readonly FreezeJournalState[] = ["freezing", "frozen", "aborting", "aborted", "complete"];
function freezeIdentity(sessionId: string, moveId: string, epoch?: number): void {
  const valid = (value: string) => typeof value === "string" && value.length > 0 && value.length <= 4096 && !/[\u0000-\u001f\u007f]/.test(value);
  if (!valid(sessionId) || !valid(moveId) || epoch !== undefined && (!Number.isSafeInteger(epoch) || epoch < 1))
    throw new Error("Invalid freeze identity");
}
function freezeProgress(row: FreezeRow): FreezeProgress {
  freezeIdentity(row.session_id, row.move_id, row.epoch);
  if (!freezeStates.includes(row.state as FreezeJournalState)) throw new Error("Invalid freeze progress");
  return { sessionId: row.session_id, moveId: row.move_id, epoch: row.epoch, state: row.state as FreezeJournalState };
}

function parseFreezeRoster(encoded: string): StoreKey[] {
  const value: unknown = JSON.parse(encoded);
  if (!Array.isArray(value) || !value.length || value.some(key => typeof key !== "string") || new Set(value).size !== value.length)
    throw new Error("Invalid freeze store roster");
  for (const key of value) storeScope(key as StoreKey);
  return [...value].sort() as StoreKey[];
}

/** This migration is separate from the operations and artifact journal migrations. */
function migrateFreezeJournal(db: Db): void {
  db.raw.transaction(() => {
    db.exec(`CREATE TABLE IF NOT EXISTS freeze_journal (
      session_id TEXT NOT NULL,
      move_id TEXT NOT NULL,
      epoch INTEGER NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('freezing','frozen','aborting','aborted','complete')),
      PRIMARY KEY(session_id, move_id)
    )`);
    db.exec(`CREATE TABLE IF NOT EXISTS freeze_store_rosters (
      session_id TEXT NOT NULL, move_id TEXT NOT NULL, stores_json TEXT NOT NULL,
      PRIMARY KEY(session_id, move_id)
    )`);
    const columns = db.raw.pragma("table_info(freeze_journal)") as { name: string; type: string; pk: number }[];
    const intake = columns.find(column => column.name === "intercom_json");
    if (!intake) db.exec("ALTER TABLE freeze_journal ADD COLUMN intercom_json TEXT");
    else if (intake.type.toUpperCase() !== "TEXT" || intake.pk !== 0) throw new Error("Invalid freeze intercom layout");
    for (const [name, type, pk] of [["session_id", "TEXT", 1], ["move_id", "TEXT", 2], ["epoch", "INTEGER", 0], ["state", "TEXT", 0]] as const) {
      if (!columns.some(column => column.name === name && column.type.toUpperCase() === type && column.pk === pk))
        throw new Error("Invalid freeze journal layout");
    }
  }).immediate();
}

/** Freeze and operation progress share the same private journal file. */
export function openFreezeJournal(file: string): FreezeJournal {
  const journal = openJournal(file);
  withDatabase(file, migrateFreezeJournal);
  return {
    ...journal,
    readIntercomFence(sessionId, moveId) {
      freezeIdentity(sessionId, moveId);
      return withDatabase(file, db => {
        const row = db.prepare("SELECT epoch,intercom_json FROM freeze_journal WHERE session_id=? AND move_id=?").get(sessionId, moveId) as { epoch: number; intercom_json: string | null } | undefined;
        if (!row?.intercom_json) return null;
        const value: unknown = JSON.parse(row.intercom_json);
        if (!isIntercomIntakeFence(value) || value.address.sessionId !== sessionId || value.moveId !== moveId || value.expectedEpoch !== row.epoch)
          throw new Error("Invalid freeze intercom fence");
        return value;
      });
    },
    bindIntercomFence(fence) {
      if (!isIntercomIntakeFence(fence)) throw new Error("Invalid freeze intercom fence");
      freezeIdentity(fence.address.sessionId, fence.moveId, fence.expectedEpoch);
      withDatabase(file, db => db.raw.transaction(() => {
        const row = db.prepare("SELECT epoch,state,intercom_json FROM freeze_journal WHERE session_id=? AND move_id=?").get(fence.address.sessionId, fence.moveId) as { epoch: number; state: string; intercom_json: string | null } | undefined;
        if (!row || row.epoch !== fence.expectedEpoch) throw new Error("Freeze intercom identity changed");
        const encoded = JSON.stringify({ address: { sessionId: fence.address.sessionId, scopeId: fence.address.scopeId }, moveId: fence.moveId, expectedEpoch: fence.expectedEpoch, generation: fence.generation });
        if (row.intercom_json !== null && row.intercom_json !== encoded) throw new Error("Freeze intercom generation changed");
        if (row.intercom_json === null) {
          if (row.state !== "freezing") throw new Error("Freeze intercom fence unavailable");
          db.prepare("UPDATE freeze_journal SET intercom_json=? WHERE session_id=? AND move_id=?").run(encoded, fence.address.sessionId, fence.moveId);
        }
      }).immediate());
    },
    readFreeze(sessionId, moveId) {
      freezeIdentity(sessionId, moveId);
      return withDatabase(file, db => {
        const row = db.prepare("SELECT session_id,move_id,epoch,state FROM freeze_journal WHERE session_id=? AND move_id=?").get(sessionId, moveId) as FreezeRow | undefined;
        return row ? freezeProgress(row) : null;
      });
    },
    readFreezeRoster(sessionId, moveId) {
      freezeIdentity(sessionId, moveId);
      return withDatabase(file, db => {
        const row = db.prepare("SELECT stores_json FROM freeze_store_rosters WHERE session_id=? AND move_id=?").get(sessionId, moveId) as { stores_json: string } | undefined;
        return row ? parseFreezeRoster(row.stores_json) : null;
      });
    },
    bindFreezeRoster(sessionId, moveId, epoch, stores) {
      freezeIdentity(sessionId, moveId, epoch);
      const encoded = JSON.stringify(parseFreezeRoster(JSON.stringify(stores)));
      withDatabase(file, db => db.raw.transaction(() => {
        const row = db.prepare("SELECT session_id,move_id,epoch,state FROM freeze_journal WHERE session_id=? AND move_id=?").get(sessionId, moveId) as FreezeRow | undefined;
        if (!row || row.epoch !== epoch) throw new Error("Freeze roster identity does not match");
        const existing = db.prepare("SELECT stores_json FROM freeze_store_rosters WHERE session_id=? AND move_id=?").get(sessionId, moveId) as { stores_json: string } | undefined;
        if (existing) {
          if (JSON.stringify(parseFreezeRoster(existing.stores_json)) !== encoded) throw new Error("Freeze store roster changed");
        } else {
          if (row.state !== "freezing") throw new Error("Freeze store roster unavailable");
          db.prepare("INSERT INTO freeze_store_rosters(session_id,move_id,stores_json) VALUES (?,?,?)").run(sessionId, moveId, encoded);
        }
      }).immediate());
    },
    beginFreeze(sessionId, moveId, epoch) {
      freezeIdentity(sessionId, moveId, epoch);
      return withDatabase(file, db => db.raw.transaction(() => {
        const rows = (db.prepare("SELECT session_id,move_id,epoch,state FROM freeze_journal WHERE session_id=?").all(sessionId) as FreezeRow[]).map(freezeProgress);
        const previous = rows.find(row => row.moveId === moveId);
        if (previous) {
          if (previous.epoch !== epoch) throw new Error("Freeze epoch does not match");
          if (previous.state === "aborted") throw new Error("Freeze was cancelled");
          if (previous.state === "complete" || previous.state === "aborting") throw new Error("Freeze is no longer active");
          return previous;
        }
        if (rows.some(row => row.state !== "aborted" && row.state !== "complete")) throw new Error("Another freeze is unfinished");
        if (rows.some(row => row.epoch > epoch)) throw new Error("Stale freeze epoch");
        db.prepare("INSERT INTO freeze_journal(session_id,move_id,epoch,state) VALUES(?,?,?,'freezing')").run(sessionId, moveId, epoch);
        return { sessionId, moveId, epoch, state: "freezing" as const };
      }).immediate());
    },
    advanceFreeze(sessionId, moveId, epoch, state) {
      freezeIdentity(sessionId, moveId, epoch);
      if (!freezeStates.includes(state)) throw new Error("Invalid freeze state");
      return withDatabase(file, db => db.raw.transaction(() => {
        const row = db.prepare("SELECT session_id,move_id,epoch,state FROM freeze_journal WHERE session_id=? AND move_id=?").get(sessionId, moveId) as FreezeRow | undefined;
        if (!row) throw new Error("Freeze is unavailable");
        const current = freezeProgress(row);
        if (current.epoch !== epoch) throw new Error("Freeze epoch does not match");
        const allowed = current.state === state || current.state === "freezing" && (state === "frozen" || state === "aborting") ||
          current.state === "frozen" && (state === "aborting" || state === "complete") || current.state === "aborting" && state === "aborted";
        if (!allowed) throw new Error("Invalid freeze transition");
        if (current.state !== state) db.prepare("UPDATE freeze_journal SET state=? WHERE session_id=? AND move_id=?").run(state, sessionId, moveId);
        return { ...current, state };
      }).immediate());
    },
  };
}
