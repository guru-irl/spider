import { userDataDirectory, userDataFile } from "./user-data-integrity";
import { isBoxParticipant, pendingMoveHolds, readDepartures } from "./ledger-upgrade-moves";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { closeSync, constants, fstatSync, linkSync, lstatSync, mkdtempSync, openSync, readdirSync, readSync, realpathSync, rmSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { tmpdir } from "node:os";
import type Database from "better-sqlite3";
import { CONVERSATIONS_SCHEMA, DECISIONS_SCHEMA, openSqliteRaw, type Db } from "@spider/db-core";
import { isRoamUuid, parseJournalJson, parseRoamJson } from "@spider/db-core/roam/codec";
import { canonicalScopedJson } from "@spider/db-core/roam/scoped-prefix";
import { LEDGER_ENTITIES } from "@spider/db-core/roam/ledger-descriptors";
import { GENERATED_LEDGER_LAYOUT } from "@spider/db-core/roam/ledger-layout";
import { LEDGER_WRITER_INDEX, LEDGER_WRITER_INDEX_ON } from "@spider/db-core/roam/schema";
import { parseLocationStores } from "@spider/db-core/roam/catalog";
import { matchesSavedInodeAtSamePath } from "@spider/db-core/roam/store-links";
import { validUnicode } from "@spider/db-core/roam/hlc";
import { collectChildBindings, fileImpact, inspectLegacyFile, legacyTables, retiredNativeCopy, verifyInputs, type ChildBinding, type CohortEvidence, type EvidenceReference, type LegacyInventory, type ReplayPart } from "@spider/db-core/roam/upgrade-input";
import { isEventTable } from "@spider/db-core/roam/upgrade-event-evidence";
import { EVIDENCE_PART_LIMIT, estimateEvidenceTables } from "@spider/db-core/roam/upgrade-budget";
import type { Scope } from "@spider/db-core/roam/types";
import { parseConfig, withoutWorkspaceLimit } from "./config";
import { parsePlacement } from "./relocate/journal";

// Limits are refusals, not truncation. No source database is opened by SQLite.
const JSON_LIMIT = 4 * 1024 * 1024;
export const EVIDENCE_BUNDLE_LIMIT: number = 512 * 1024 * 1024;
export const EVIDENCE_COMPACT_BUNDLE_LIMIT: number = 256 * 1024 * 1024;
const DB_LIMIT = 4 * 1024 * 1024 * 1024;
// A completed image may grow after conversion. Bound its file and scratch
// independently of the legacy evidence and JSON budgets.
const COMMITTED_DB_LIMIT = 4 * 1024 * 1024 * 1024;
const COMMITTED_SCRATCH_LIMIT = 4 * 1024 * 1024 * 1024;
// The catalog is inspected before the collector can safely create snapshots.
const CATALOG_LIMIT = 256 * 1024 * 1024;
const TOTAL_DB_LIMIT = 16 * 1024 * 1024 * 1024;
const HEADER_LIMIT = 64 * 1024;
const TRANSCRIPT_LINE_LIMIT = 128 * 1024 * 1024;
const ENTRY_LIMIT = 10000;
const TRANSCRIPT_LIMIT = 250000;
const ROW_LIMIT = 2000000;
const require = createRequire(import.meta.url);
export class VectorExtensionError extends Error {
  constructor(cause: unknown) { super("Unable to load sqlite-vec extension", { cause }); }
}
function loadVecExtension(db: Database.Database): void {
  try {
    const sqliteVec = require("sqlite-vec") as { getLoadablePath(): string };
    db.loadExtension(sqliteVec.getLoadablePath());
  } catch (error) { throw new VectorExtensionError(error); }
}

const hash = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
export const partSha256 = (content: unknown): string => hash(`${canonicalScopedJson(content)}\n`);
const order = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const inside = (root: string, path: string) => { const rel = relative(root, path); return rel === "" || !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`); };
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const text = (v: unknown): v is string => validUnicode(v) && v.length > 0 && v.length <= 4096 && !/[\u0000-\u001f\u007f]/.test(v);
function absolute(v: unknown): v is string { return text(v) && isAbsolute(v) && resolve(v) === v; }
function keys(v: Record<string, unknown>, allowed: readonly string[]): void {
  if (Object.keys(v).some(k => !allowed.includes(k))) throw new Error("Unknown source list field");
}
function pathValue(v: unknown): string { if (!absolute(v)) throw new Error("Expected a normalized absolute path"); return v; }

type ProjectFile = { path: string; project: string };
type AdditionalFile = { path: string; scope: Scope; project?: string };
export type SourceList = { version: 1; machine: string; globalRoot: string; projects: ProjectFile[]; repos: ProjectFile[]; transcriptRoots: string[]; additional: AdditionalFile[] };
type Issue = { code: string; path?: string; detail?: string };
type FileEntry = { path: string; scope: Scope | "unknown"; project: string | null; origins: string[]; expectedKeys: string[];
  kind: "present" | "missing" | "refused"; inventory?: LegacyInventory;
  projectIdentity?: { path: string; dev: string; ino: string }; cutoverDigest?: string;
  changeRefs?: { seq: number; changeId: string; row: number; sha256: string }[]; errors: Issue[] };
type Header = { path: string; id: string; cwd: string; version: number; timestamp: string; sha256: string; contentSha256?: string; defect?: string };
type TranscriptDefect = { path: string; detail: string; contentSha256: string };
type JournalProjection = { kind: "moves-v1"; operations: { total: number; omittedComplete: number };
  actions: { total: number; omitted: number }; locationIds: string[]; mentioned: string[] };
export type ManifestPart = { version: 1 | 2; cohort: string; machine: string; sources: SourceList; files: FileEntry[];
  catalog: { path: string; sha256: string; tables: Tables } | null;
  journal: { path: string; sha256: string; tables: Tables; projection?: JournalProjection } | null;
  machineDirectory: { path: string; kind: "missing" | "present" | "refused"; entries?: string[]; sha256?: string };
  configuration: Array<{ path: string; kind: "missing" | "present" | "refused"; sha256?: string; facts?: unknown }>;
  headers: Header[]; childBindings: ChildBinding[]; errors: Issue[];
  transcriptDefects?: TranscriptDefect[]; transcriptDiscovery?: { skippedNonSessions: number } };
type Tables = Record<string, { columns: string[]; rows: Record<string, unknown>[] } | null>;

class EvidenceSizeLimitError extends Error {
  constructor() { super("Evidence part size exceeds limit"); }
}

/** Bound canonical bytes before making another whole-part string. */
export function assertEvidenceBudget(value: unknown, limit: number = EVIDENCE_PART_LIMIT): void {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("Invalid evidence limit");
  let used = 1; // The serialized part ends in a newline.
  const active = new Set<object>();
  const charge = (bytes: number) => {
    used += bytes;
    if (!Number.isSafeInteger(used) || used > limit) throw new EvidenceSizeLimitError();
  };
  const walk = (item: unknown, depth: number): void => {
    if (depth > 128) throw new Error("Evidence nesting exceeds limit");
    if (item === null || typeof item !== "object") {
      const encoded = JSON.stringify(item);
      if (encoded === undefined) throw new Error("Invalid evidence value");
      charge(Buffer.byteLength(encoded)); return;
    }
    if (active.has(item)) throw new Error("Cyclic evidence");
    active.add(item);
    if (Array.isArray(item)) {
      charge(2 + Math.max(0, item.length - 1));
      for (const entry of item) walk(entry === undefined ? null : entry, depth + 1);
    } else {
      const entries = Object.entries(item).filter(([, entry]) => entry !== undefined);
      charge(2 + Math.max(0, entries.length - 1));
      for (const [key, entry] of entries) { charge(Buffer.byteLength(JSON.stringify(key)) + 1); walk(entry, depth + 1); }
    }
    active.delete(item);
  };
  walk(value, 0);
}

export function parseSourceList(value: unknown): SourceList {
  if (!record(value)) throw new Error("Invalid source list");
  keys(value, ["version", "machine", "globalRoot", "projects", "repos", "transcriptRoots", "additional"]);
  if (value.version !== 1 || !isRoamUuid(value.machine) || !Array.isArray(value.projects) || !Array.isArray(value.repos) ||
      !Array.isArray(value.transcriptRoots) || !Array.isArray(value.additional) ||
      [value.projects, value.repos, value.transcriptRoots, value.additional].some(a => a.length > ENTRY_LIMIT)) throw new Error("Invalid source list");
  const projects = (input: unknown[]): ProjectFile[] => input.map(item => {
    if (!record(item)) throw new Error("Invalid project source");
    keys(item, ["path", "project"]); return { path: pathValue(item.path), project: pathValue(item.project) };
  });
  const additional: AdditionalFile[] = value.additional.map(item => {
    if (!record(item)) throw new Error("Invalid additional source");
    keys(item, ["path", "scope", "project"]);
    if (item.scope !== "global" && item.scope !== "worktree" && item.scope !== "repo") throw new Error("Invalid source scope");
    return { path: pathValue(item.path), scope: item.scope, ...(item.project === undefined ? {} : { project: pathValue(item.project) }) };
  });
  const sorted = <T>(input: T[]): T[] => {
    const result = input.map(item => ({ item, key: canonicalScopedJson(item) })).sort((a, b) => order(a.key, b.key));
    if (result.some((entry, index) => index > 0 && entry.key === result[index - 1].key)) throw new Error("Duplicate source list entry");
    return result.map(entry => entry.item);
  };
  return { version: 1, machine: value.machine, globalRoot: pathValue(value.globalRoot), projects: sorted(projects(value.projects)),
    repos: sorted(projects(value.repos)), transcriptRoots: [...new Set(value.transcriptRoots.map(pathValue))].sort(order), additional: sorted(additional) };
}

function assertDirectory(path: string): void {
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink() || realpathSync(path) !== path) throw new Error("Unsafe directory");
}
function assertDataDirectory(path: string): void {
  if (!userDataDirectory(lstatSync(path)) || realpathSync(path) !== path) throw new Error("Unsafe directory");
}
function sameStat(a: ReturnType<typeof fstatSync>, b: ReturnType<typeof fstatSync>): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs && a.uid === b.uid && a.mode === b.mode && b.nlink === 1;
}
function missing(path: string): boolean {
  try { assertDataDirectory(dirname(path)); return !lstatSync(path, { throwIfNoEntry: false }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return true; throw error; }
}
function readBounded(path: string, limit: number, privateFile = false): Buffer {
  assertDataDirectory(dirname(path));
  const initial = lstatSync(path);
  if (!userDataFile(initial) || realpathSync(path) !== path ||
      privateFile && process.platform !== "win32" && (initial.mode & 0o077) !== 0) throw new Error("Unsafe file");
  if (!Number.isSafeInteger(initial.size) || initial.size < 0 || initial.size > limit) throw new Error("Oversized file");
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd);
    if (!sameStat(initial, before)) throw new Error("Changed file");
    const bytes = Buffer.alloc(before.size); let used = 0;
    while (used < bytes.length) {
      const count = readSync(fd, bytes, used, bytes.length - used, used);
      if (!count) throw new Error("Changed file");
      used += count;
    }
    if (!sameStat(before, fstatSync(fd)) || !sameStat(before, lstatSync(path)) || realpathSync(path) !== path) throw new Error("Changed file");
    return bytes;
  } finally { closeSync(fd); }
}
function json(bytes: Buffer): unknown {
  return parseRoamJson(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
}

function sidecars(path: string): void {
  assertDataDirectory(dirname(path));
  const name = basename(path);
  if (readdirSync(dirname(path)).some(n => n === `${name}-wal` || n === `${name}-shm` || n === `${name}-journal` || n.startsWith(`${name}-mj`))) {
    throw new Error("Unaccounted SQLite sidecar");
  }
}
export function databaseBytes(path: string, limit: number = DB_LIMIT): Buffer {
  sidecars(path);
  if (limit === CATALOG_LIMIT && lstatSync(path).size > limit) throw new Error("Evidence catalog snapshot size exceeds limit");
  const bytes = readBounded(path, limit);
  sidecars(path);
  return bytes;
}
type DatabaseSnapshot = { sha256: string; size: number; bytes?: Buffer; file?: string };

// Keep source databases closed to SQLite. Copy and hash through a verified
// descriptor; SQLite opens only the private snapshot under scratch.
function copyDatabase(path: string, destination?: string, limit = DB_LIMIT): DatabaseSnapshot {
  sidecars(path);
  const initial = lstatSync(path, { bigint: true });
  if (!userDataFile(initial) || realpathSync(path) !== path) throw new Error("Unsafe file");
  if (initial.size < 0n || initial.size > BigInt(limit)) throw new Error("Oversized file");
  const same = (a: typeof initial, b: typeof initial) => a.dev === b.dev && a.ino === b.ino && a.size === b.size &&
    a.mode === b.mode && a.uid === b.uid && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs && b.nlink === 1n;
  const input = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let output: number | undefined;
  try {
    const before = fstatSync(input, { bigint: true });
    if (!same(initial, before)) throw new Error("Changed file");
    const total = Number(before.size);
    if (destination) output = openSync(destination, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    const digest = createHash("sha256"), buffer = Buffer.allocUnsafe(128 * 1024);
    let position = 0;
    while (position < total) {
      const count = readSync(input, buffer, 0, Math.min(buffer.length, total - position), position);
      if (!count) throw new Error("Changed file");
      digest.update(buffer.subarray(0, count));
      if (output !== undefined) {
        let written = 0;
        while (written < count) {
          const n = writeSync(output, buffer, written, count - written, position + written);
          if (!n) throw new Error("Short snapshot write");
          written += n;
        }
      }
      position += count;
    }
    if (!same(before, fstatSync(input, { bigint: true })) || !same(before, lstatSync(path, { bigint: true })) || realpathSync(path) !== path) throw new Error("Changed file");
    sidecars(path);
    return { sha256: digest.digest("hex"), size: total, ...(destination ? { file: destination } : {}) };
  } finally { if (output !== undefined) closeSync(output); closeSync(input); }
}
/** Hash a cold database through the same identity and sidecar checks as collection. */
export function coldDatabaseDigest(path: string): string { return copyDatabase(path).sha256; }

/** Copy a cold committed store to an exclusive private file, never to a buffer. */
export function copyCommittedDatabase(path: string, destination: string,
  limits: { database: number; scratch: number } = { database: COMMITTED_DB_LIMIT, scratch: COMMITTED_SCRATCH_LIMIT }): { sha256: string; size: number } {
  if (!Number.isSafeInteger(limits.database) || limits.database < 1 || limits.database > COMMITTED_DB_LIMIT ||
      !Number.isSafeInteger(limits.scratch) || limits.scratch < 1 || limits.scratch > COMMITTED_SCRATCH_LIMIT) throw new Error("Invalid committed size limit");
  const parent = dirname(destination); assertDirectory(parent);
  const stat = lstatSync(parent);
  if (typeof process.getuid === "function" && stat.uid !== process.getuid() ||
      process.platform !== "win32" && (stat.mode & 0o077) !== 0) throw new Error("Unsafe snapshot directory");
  const snapshot = copyDatabase(path, destination, Math.min(limits.database, limits.scratch));
  return { sha256: snapshot.sha256, size: snapshot.size };
}
function value(v: unknown): unknown {
  if (typeof v === "bigint") { const n = Number(v); if (!Number.isSafeInteger(n)) throw new Error("Unsafe database integer"); return n; }
  if (Buffer.isBuffer(v)) return { blobBase64: v.toString("base64") };
  if (v === null || typeof v === "string" || typeof v === "number" && Number.isFinite(v)) return v;
  throw new Error("Unsupported database value");
}
function tableSnapshot(db: Database.Database, names: readonly string[]): Tables {
  const tables: Tables = {};
  const available = new Set((db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all() as { name: string }[]).map(row => row.name));
  for (const name of names) {
    if (!available.has(name)) { tables[name] = null; continue; }
    if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name)) throw new Error("Invalid table name");
    const columns = (db.prepare(`PRAGMA table_info("${name}")`).all() as { name: string }[]).map(column => column.name);
    const rows: { key: string; row: Record<string, unknown> }[] = [];
    for (const raw of db.prepare(`SELECT * FROM "${name}" LIMIT ${ROW_LIMIT + 1}`).safeIntegers().iterate() as Iterable<Record<string, unknown>>) {
      if (rows.length === ROW_LIMIT) throw new Error("Evidence table exceeds limit");
      const row = Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, value(v)]));
      rows.push({ key: canonicalScopedJson(row), row });
    }
    rows.sort((a, b) => order(a.key, b.key));
    tables[name] = { columns, rows: rows.map(item => item.row) };
  }
  return tables;
}
function openMemorySnapshot(bytes: Buffer): Database.Database {
  // SQLite's deserializer otherwise tries to open a WAL for a memory database.
  // The source is accepted only with no sidecars, so its main file is the full
  // closed snapshot. Change only the private buffer's SQLite format flags.
  const copy = Buffer.from(bytes);
  if (copy.length < 100 || copy.subarray(0, 16).toString("binary") !== "SQLite format 3\0") throw new Error("Invalid SQLite file");
  if (copy[18] === 2 && copy[19] === 2) { copy[18] = 1; copy[19] = 1; }
  else if (copy[18] !== 1 || copy[19] !== 1) throw new Error("Unsupported SQLite format");
  return openSqliteRaw(copy, { readonly: true });
}
function openSnapshot(snapshot: DatabaseSnapshot): Database.Database {
  if (snapshot.bytes) return openMemorySnapshot(snapshot.bytes);
  if (!snapshot.file) throw new Error("Missing SQLite snapshot");
  const initial = lstatSync(snapshot.file);
  if (!initial.isFile() || initial.nlink !== 1 || realpathSync(snapshot.file) !== snapshot.file ||
      typeof process.getuid === "function" && initial.uid !== process.getuid()) throw new Error("Unsafe SQLite snapshot");
  const fd = openSync(snapshot.file, constants.O_RDWR | constants.O_NOFOLLOW);
  try {
    if (!sameStat(initial, fstatSync(fd))) throw new Error("Changed SQLite snapshot");
    const bytes = Buffer.alloc(100), count = readSync(fd, bytes, 0, bytes.length, 0);
    if (count < 100 || bytes.subarray(0, 16).toString("binary") !== "SQLite format 3\0") throw new Error("Invalid SQLite file");
    if (bytes[18] === 2 && bytes[19] === 2) {
      if (writeSync(fd, Buffer.from([1, 1]), 0, 2, 18) !== 2) throw new Error("Short snapshot write");
    } else if (bytes[18] !== 1 || bytes[19] !== 1) throw new Error("Unsupported SQLite format");
  } finally { closeSync(fd); }
  return openSqliteRaw(snapshot.file, { readonly: true, fileMustExist: true });
}
function snapshotTables(snapshot: DatabaseSnapshot, names?: readonly string[], limit = EVIDENCE_PART_LIMIT): { tables: Tables; size: number } {
  const db = openSnapshot(snapshot);
  try {
    const namesToRead = names ?? (db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[]).map(row => row.name);
    const size = estimateEvidenceTables(db, namesToRead, limit);
    if (db.pragma("quick_check", { simple: true }) !== "ok") throw new Error("Inconsistent SQLite snapshot");
    return { tables: tableSnapshot(db, namesToRead), size };
  } finally { db.close(); }
}
// Stream every journal row, including discarded rows, from the verified copy.
// A byte-length query precedes transferring any row into JavaScript.
function journalSnapshot(snapshot: DatabaseSnapshot, locationIds: string[], limit: number, path: string):
  { tables: Tables; projection: JournalProjection; size: number; issues: Issue[] } {
  const db = openSnapshot(snapshot);
  try {
    if (db.pragma("quick_check", { simple: true }) !== "ok") throw new Error("Inconsistent SQLite snapshot");
    const names = (db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[]).map(row => row.name);
    if (names.length > ENTRY_LIMIT || names.some(name => !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name))) throw new Error("Invalid journal table names");
    const compact = new Set(["roam_operations", "roam_operation_actions"]);
    const tables: Tables = {}, issues: Issue[] = [], reported = new Set<string>();
    const projection: JournalProjection = { kind: "moves-v1", operations: { total: 0, omittedComplete: 0 },
      actions: { total: 0, omitted: 0 }, locationIds, mentioned: [] };
    const unmatched = new Set(locationIds), hits = new Set<string>();
    let size = Buffer.byteLength(canonicalScopedJson(projection)) + 128;
    const charge = (bytes: number) => {
      size += bytes;
      if (!Number.isSafeInteger(size) || size > limit) throw new Error("Evidence table size exceeds limit");
    };
    let minimumRetained = 0;
    const scanned = names.map(name => {
      const columns = (db.prepare(`PRAGMA table_info("${name}")`).all() as { name: string }[]).map(column => column.name);
      if (!columns.length || new Set(columns).size !== columns.length) throw new Error("Invalid journal columns");
      const quoted = columns.map(column => `"${column.replaceAll('"', '""')}"`);
      const count = (db.prepare(`SELECT count(*) AS n FROM (SELECT 1 FROM "${name}" LIMIT ${ROW_LIMIT + 1})`).get() as { n: number }).n;
      if (count > ROW_LIMIT) throw new Error("Evidence table row count exceeds limit");
      const bytes = quoted.map(column => `coalesce(length(CAST(${column} AS BLOB)),0)`).join("+");
      if (db.prepare(`SELECT 1 FROM "${name}" WHERE (${bytes}) > ? LIMIT 1`).get(8 * 1024 * 1024)) {
        throw new Error("Evidence row size exceeds limit");
      }
      if (!compact.has(name)) {
        // Preflight an encoded-byte lower bound on the same snapshot. Text
        // uses SQLite's JSON escaping; numbers use one byte so formatting
        // differences cannot create a false hold. Exact bytes are charged
        // below before each row is retained.
        const keys = 2 + Math.max(0, columns.length - 1) + columns.reduce((n, column) => n + Buffer.byteLength(JSON.stringify(column)) + 1, 0);
        const cells = quoted.map(column => `CASE typeof(${column}) WHEN 'blob' THEN 17 + 4 * ((length(${column}) + 2) / 3)
          WHEN 'integer' THEN 1 WHEN 'real' THEN 1 ELSE length(CAST(json_quote(${column}) AS BLOB)) END`).join("+");
        const total = (db.prepare(`SELECT total(${keys}+${cells}) AS n FROM "${name}"`).get() as { n: number }).n;
        minimumRetained += total;
        if (!Number.isSafeInteger(minimumRetained) || minimumRetained > limit) throw new Error("Evidence table size exceeds limit");
      }
      charge(Buffer.byteLength(canonicalScopedJson({ [name]: { columns, rows: [] } })) + 1);
      return { name, columns, count };
    });
    for (const { name, columns, count } of scanned) {
      const retained: { key: string; row: Record<string, unknown> }[] = [];
      if (name === "roam_operations") projection.operations.total = count;
      if (name === "roam_operation_actions") projection.actions.total = count;
      for (const raw of db.prepare(`SELECT * FROM "${name}"`).safeIntegers().iterate() as Iterable<Record<string, unknown>>) {
        const row = Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, value(v)]));
        const encoded = canonicalScopedJson(row), encodedBytes = Buffer.byteLength(encoded);
        if (encodedBytes > 16 * 1024 * 1024) throw new Error("Evidence row size exceeds limit");
        for (const id of unmatched) if (encoded.includes(id)) { unmatched.delete(id); hits.add(id); }
        let parsedResult: unknown = undefined;
        for (const [column, data] of Object.entries(row)) {
          if (!column.endsWith("_json") || data === null) continue;
          try {
            if (typeof data !== "string") throw new Error("Invalid JSON");
            const parsed = parseJournalJson(data);
            if (column === "result_json") parsedResult = parsed;
          } catch {
            const detail = `${name}.${column}`;
            if (!reported.has(detail)) { issues.push({ code: "journal-invalid-json", path, detail }); reported.add(detail); }
          }
        }
        const move = typeof row.operation_id === "string" && row.operation_id.startsWith("v0-") && isRoamUuid(row.operation_id.slice(3));
        if (name === "roam_operations" && !move && typeof row.result_json === "string" && parsedResult !== null && parsedResult !== undefined) {
          projection.operations.omittedComplete++; continue;
        }
        if (name === "roam_operation_actions" && !move) { projection.actions.omitted++; continue; }
        charge(encodedBytes + 1);
        retained.push({ key: encoded, row });
      }
      retained.sort((a, b) => order(a.key, b.key));
      tables[name] = { columns, rows: retained.map(item => item.row) };
    }
    projection.mentioned = [...hits].sort(order);
    charge(Buffer.byteLength(canonicalScopedJson(projection)));
    return { tables, projection, size, issues };
  } finally { db.close(); }
}
// The normal inventory intentionally projects only migration-relevant tables.
// A retired-copy proof also needs to account for every other table without
// retaining their contents. The input is a verified private snapshot.
export function cutoverDigest(snapshot: Buffer | DatabaseSnapshot | Database.Database, key: string): string {
  let db: Database.Database, owned = true;
  if (Buffer.isBuffer(snapshot)) db = openMemorySnapshot(snapshot);
  else if ("prepare" in snapshot) { db = snapshot; owned = false; }
  else db = openSnapshot(snapshot);
  const digest = createHash("sha256").update("spider-cutover-content-v1\n");
  try {
    loadVecExtension(db);
    const schema = db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name").all() as Record<string, unknown>[];
    digest.update(canonicalScopedJson(schema));
    const tableList = db.prepare("PRAGMA table_list").all() as { schema: string; name: string; wr: number }[];
    const tables = schema.filter(row => row.type === "table" && typeof row.name === "string").map(row => row.name as string);
    const atom = (value: unknown): unknown => {
      if (value === null) return ["null"];
      if (typeof value === "bigint") return ["integer", String(value)];
      if (typeof value === "number" && Number.isFinite(value)) return ["real", value];
      if (typeof value === "string") return ["text", value];
      if (Buffer.isBuffer(value)) return ["blob", value.toString("base64")];
      throw new Error("Unsupported cutover table value");
    };
    for (const name of tables) {
      const quoted = `"${name.replaceAll('"', '""')}"`;
      const columnInfo = db.prepare(`PRAGMA table_info(${quoted})`).all() as { name: string; pk: number }[];
      const columns = columnInfo.map(column => column.name);
      const info = tableList.filter(table => table.schema === "main" && table.name === name);
      if (info.length !== 1 || (info[0].wr !== 0 && info[0].wr !== 1)) throw new Error("Unknown cutover table layout");
      const hasRowid = info[0].wr === 0;
      const extended = db.prepare(`PRAGMA table_xinfo(${quoted})`).all() as { name: string }[];
      const columnNames = new Set(extended.map(column => column.name.toLowerCase()));
      const rowid = ["_rowid_", "rowid", "oid"].find(candidate => !columnNames.has(candidate));
      if (hasRowid && !rowid) throw new Error("Hidden row identity is unavailable");
      const primary = columnInfo.filter(column => column.pk > 0).sort((a, b) => a.pk - b.pk);
      if (!hasRowid && !primary.length) throw new Error("Primary key is unavailable");
      const sorted = hasRowid ? `"${rowid}"` : primary.map(column => `"${column.name.replaceAll('"', '""')}" COLLATE BINARY`).join(",");
      const sql = `SELECT ${hasRowid ? `"${rowid}",` : ""}* FROM ${quoted} ORDER BY ${sorted}`;
      digest.update(`${canonicalScopedJson({ name, columns, hasRowid })}\n`);
      let count = 0;
      for (const row of db.prepare(sql).safeIntegers().raw().iterate() as Iterable<unknown[]>) {
        const offset = hasRowid ? 1 : 0;
        const machine = row[offset + columns.indexOf("peer_machine")], stream = row[offset + columns.indexOf("peer_stream")];
        if (name === "roam_cursors" && machine === "" && typeof stream === "string") {
          if (stream === "mapping-fence") continue;
          let omitted = false;
          for (const kind of ["mapping-fence-target", "context-cutover-source"]) {
            const prefix = `spider-local:${kind}:`;
            if (!stream.startsWith(prefix)) continue;
            const local: unknown = parseRoamJson(stream.slice(prefix.length));
            if (!Array.isArray(local) || local.length !== 2 || typeof local[0] !== "string") throw new Error("Invalid cutover record");
            if (local[0] === key) omitted = true;
          }
          if (omitted) continue;
        }
        digest.update(`${hash(canonicalScopedJson(row.map(atom)))}\n`);
        count++;
      }
      digest.update(`${canonicalScopedJson({ count })}\n`);
    }
    return digest.digest("hex");
  } finally { if (owned) db.close(); }
}
/** Inspect a cold backup using the collector's bounded, sidecar-free reader. */
export function cutoverFileDigest(path: string, key: string): string {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "spider-cutover-")));
  try {
    const snapshot = copyDatabase(path, join(directory, "backup.db"));
    const digest = cutoverDigest(snapshot, key);
    if (copyDatabase(path).sha256 !== snapshot.sha256) throw new Error("Changed cutover source");
    return digest;
  } finally { rmSync(directory, { recursive: true, force: true }); }
}

const retiredTodoTables = new Set(["todos", "todos_fts", "todos_fts_config", "todos_fts_content", "todos_fts_data", "todos_fts_docsize", "todos_fts_idx"]);
const newLedgerTables = ["ledger_assignments", "ledger_draft_parts", "ledger_events", "ledger_notice_intents", "ledger_operations",
  "ledger_owners", "ledger_pending", "ledger_publications", "ledger_references", "ledger_report_causes", "ledger_report_sections",
  "ledger_reviews", "ledger_snapshot_leases", "ledger_snapshot_sources", "ledger_steps", "ledger_work"];
const newSearchTables = ["ledger_event_fts", "ledger_reference_fts", "ledger_status_fts", "ledger_work_fts", "conversation_fts"]
  .flatMap(name => [name, ...["config", "content", "data", "docsize", "idx"].map(suffix => `${name}_${suffix}`)]);
const migratedTables = new Set(["roam_ledger_upgrade", "decisions", "status_reports", "status_pull_requests",
  "conversation_meta", "conversation_sessions", "conversation_messages", "conversation_progress", "conversation_lease",
  ...newLedgerTables, ...newSearchTables]);

function sqliteAtom(value: unknown): unknown {
  if (value === null) return ["null"];
  if (typeof value === "bigint") return ["integer", String(value)];
  if (typeof value === "number" && Number.isFinite(value)) return ["real", value];
  if (typeof value === "string") return ["text", value];
  if (Buffer.isBuffer(value)) return ["blob", value.toString("base64")];
  throw new Error("Unsupported retained table value");
}
const encodedRow = (row: unknown[]) => canonicalScopedJson(row.map(sqliteAtom));
const quotedName = (name: string) => `"${name.replaceAll('"', '""')}"`;

/** Digest all rows, including implicit rowids, in one existing table. */
function retainedTableDigest(db: Database.Database, name: string, projection: readonly string[]): string {
  const quoted = quotedName(name);
  const tables = (db.prepare("PRAGMA table_list").all() as { schema: string; name: string; wr: number }[])
    .filter(table => table.schema === "main" && table.name === name);
  const columns = db.prepare(`PRAGMA table_info(${quoted})`).all() as { name: string; pk: number }[];
  const extended = db.prepare(`PRAGMA table_xinfo(${quoted})`).all() as { name: string }[];
  if (tables.length !== 1 || (tables[0].wr !== 0 && tables[0].wr !== 1)) throw new Error("Unknown retained table layout");
  const hasRowid = tables[0].wr === 0, names = new Set(extended.map(column => column.name.toLowerCase()));
  const rowid = ["_rowid_", "rowid", "oid"].find(candidate => !names.has(candidate));
  const primary = columns.filter(column => column.pk > 0).sort((a, b) => a.pk - b.pk);
  if (hasRowid && !rowid || !hasRowid && !primary.length) throw new Error("Missing retained row identity");
  const orderBy = hasRowid ? quotedName(rowid!) : primary.map(column => `${quotedName(column.name)} COLLATE BINARY`).join(",");
  const digest = createHash("sha256").update(canonicalScopedJson({ projection, hasRowid }));
  const sql = `SELECT ${hasRowid ? `${quotedName(rowid!)},` : ""}${projection.map(quotedName).join(",")} FROM ${quoted} ORDER BY ${orderBy}`;
  for (const row of db.prepare(sql).safeIntegers().raw().iterate() as Iterable<unknown[]>) digest.update(`${encodedRow(row)}\n`);
  return digest.digest("hex");
}

/** Compare a committed v15 target to its verified v14 backup, not to a self-reported target digest. */
export function assertPreservedCutover(backup: Buffer | string, current: Buffer | string | Database.Database, windows: readonly { after: number; ids: readonly string[] }[],
  conversationGeneration: string, scope: Scope): void {
  // A string names an exclusive private snapshot, never the source backup.
  const old = typeof backup === "string" ? openSnapshot({ file: backup, sha256: "", size: 0 }) : openMemorySnapshot(backup);
  let live: Database.Database;
  try { live = typeof current === "string" ? openSqliteRaw(current, { readonly: true, fileMustExist: true }) :
    Buffer.isBuffer(current) ? openMemorySnapshot(current) : current; }
  catch (error) { old.close(); throw error; }
  try {
    loadVecExtension(old);
    loadVecExtension(live);
    const schema = (db: Database.Database) => db.prepare("SELECT name,sql FROM sqlite_schema WHERE type='table' ORDER BY name")
      .all() as { name: string; sql: string | null }[];
    const before = schema(old), after = schema(live), prior = new Map(before.map(table => [table.name, table.sql]));
    const now = new Map(after.map(table => [table.name, table.sql]));
    const emptyConversationMeta = scope === "repo" && prior.has("conversation_meta") &&
      Number(old.prepare("SELECT count(*) FROM conversation_meta").pluck().get()) === 0;
    const sessionTables = ["decisions", "status_reports", "status_pull_requests"];
    const template = openSqliteRaw(":memory:");
    try {
      template.exec(CONVERSATIONS_SCHEMA);
      template.exec(DECISIONS_SCHEMA);
      for (const table of sessionTables) template.exec(`CREATE UNIQUE INDEX idx_${table}_roam_key ON ${table}(roam_key)`);
      template.exec("CREATE TABLE main.roam_ledger_upgrade(k TEXT PRIMARY KEY, proof TEXT NOT NULL) WITHOUT ROWID");
      const expected = new Map(schema(template).map(table => [table.name, table.sql]));
      for (const table of after) if (!prior.has(table.name)) {
        if (!migratedTables.has(table.name)) throw new Error("Unexpected table after cutover");
        if ((table.name.startsWith("conversation_") || table.name === "roam_ledger_upgrade" || sessionTables.includes(table.name)) &&
            table.sql !== expected.get(table.name)) throw new Error("Changed new table schema");
      }
      const indexesFor = (db: Database.Database, table: string) => db.prepare(
        "SELECT name,sql FROM sqlite_schema WHERE type='index' AND tbl_name=? ORDER BY name").all(table);
      for (const table of sessionTables) if (scope === "worktree" && !prior.has(table)) {
        if (!now.has(table) || canonicalScopedJson(indexesFor(live, table)) !== canonicalScopedJson(indexesFor(template, table)) ||
            Number(live.prepare(`SELECT count(*) FROM ${quotedName(table)}`).pluck().get()) !== 0) {
          throw new Error("Unproved newly introduced session table");
        }
      }
    } finally { template.close(); }
    const indexes = (db: Database.Database) => db.prepare("SELECT name,tbl_name,sql FROM sqlite_schema WHERE type='index' ORDER BY name")
      .all() as { name: string; tbl_name: string; sql: string | null }[];
    const oldIndexes = indexes(old), liveIndexes = indexes(live), oldIndexByName = new Map(oldIndexes.map(index => [index.name, index]));
    const liveIndexByName = new Map(liveIndexes.map(index => [index.name, index]));
    for (const index of oldIndexes) if (!retiredTodoTables.has(index.tbl_name) &&
        canonicalScopedJson(liveIndexByName.get(index.name) ?? null) !== canonicalScopedJson(index)) {
      throw new Error("Retained index changed");
    }
    const addedIndexes = new Map([
      ["idx_run_events_run_id", "CREATE INDEX idx_run_events_run_id ON run_events(run_id, id)"],
      [LEDGER_WRITER_INDEX, `CREATE INDEX ${LEDGER_WRITER_INDEX} ${LEDGER_WRITER_INDEX_ON}`],
      ["idx_events_notifications", "CREATE INDEX idx_events_notifications ON events(session_id, ts) WHERE phase='after' AND tool='notify'"],
      ["idx_vector_map_owner", "CREATE INDEX idx_vector_map_owner ON vector_map(owner_kind, owner_id)"],
      ["idx_embed_queue_owner", "CREATE INDEX idx_embed_queue_owner ON embed_queue(owner_kind, owner_id)"],
      ["idx_decisions_session_answer_seq", "CREATE UNIQUE INDEX idx_decisions_session_answer_seq\n  ON decisions (session_id, answer_seq) WHERE answer_seq IS NOT NULL"],
      ...["decisions", "status_reports", "status_pull_requests"].map(table =>
        [`idx_${table}_roam_key`, `CREATE UNIQUE INDEX idx_${table}_roam_key ON ${table}(roam_key)`] as [string, string]),
      ["conversation_messages_by_session", "CREATE INDEX conversation_messages_by_session\n  ON conversation_messages (session_id, seq)"],
    ]);
    const ledgerIndexes = new Map(GENERATED_LEDGER_LAYOUT.filter(item => item.type === "index").map(item => [item.name, item.sql]));
    for (const index of liveIndexes) if (!oldIndexByName.has(index.name)) {
      if (prior.has(index.tbl_name) && addedIndexes.get(index.name) !== index.sql) throw new Error("Unexpected retained-table index");
      if (!prior.has(index.tbl_name) && index.sql !== null && index.tbl_name.startsWith("ledger_") &&
          ledgerIndexes.get(index.name) !== index.sql) throw new Error("Unexpected ledger index");
      if (!prior.has(index.tbl_name) && index.sql !== null && index.tbl_name.startsWith("conversation_") &&
          addedIndexes.get(index.name) !== index.sql) throw new Error("Unexpected conversation index");
    }
    for (const table of before) {
      if (retiredTodoTables.has(table.name)) {
        if (now.has(table.name)) throw new Error("Retired todo table remains");
        continue;
      }
      const keyColumns: Record<string, string> = { decisions: "number", status_reports: "version", status_pull_requests: "key" };
      let expectedSchema = table.sql;
      const currentSchema = now.get(table.name);
      if (table.sql && currentSchema && currentSchema !== table.sql && Object.hasOwn(keyColumns, table.name)) {
        const addition = `, roam_key TEXT GENERATED ALWAYS AS (session_id || '/' || ${keyColumns[table.name]}) VIRTUAL NOT NULL`;
        const pieces = currentSchema.split(addition);
        if (pieces.length === 2 && pieces.join("") === table.sql) expectedSchema = currentSchema;
      }
      if (!now.has(table.name) || currentSchema !== expectedSchema) throw new Error("Retained table schema changed");
      if (["roam_changes", "roam_versions", "roam_meta", "sqlite_sequence"].includes(table.name) ||
          table.name === "conversation_meta" && emptyConversationMeta) continue;
      const info = old.prepare(`PRAGMA table_xinfo(${quotedName(table.name)})`).all() as { name: string; hidden: number }[];
      const projection = info.filter(column => column.hidden !== 1).map(column => column.name);
      if (!projection.length || retainedTableDigest(old, table.name, projection) !== retainedTableDigest(live, table.name, projection)) {
        throw new Error("Retained table history changed");
      }
    }
    const columns = (db: Database.Database, table: string) => (db.prepare(`PRAGMA table_info(${quotedName(table)})`).all() as { name: string }[]).map(row => row.name);
    const changeColumns = columns(old, "roam_changes"), seqIndex = changeColumns.indexOf("seq"), idIndex = changeColumns.indexOf("change_id");
    if (seqIndex < 0 || idIndex < 0 || canonicalScopedJson(changeColumns) !== canonicalScopedJson(columns(live, "roam_changes"))) {
      throw new Error("Changed retained history columns");
    }
    const expected = new Map<number, string>(), ids = new Set<string>();
    let lastSeed = 0;
    for (const window of windows) for (const [index, id] of window.ids.entries()) {
      const seq = window.after + index + 1;
      if (!Number.isSafeInteger(seq) || expected.has(seq) || ids.has(id)) throw new Error("Invalid committed seed range");
      expected.set(seq, id); ids.add(id); lastSeed = Math.max(lastSeed, seq);
    }
    const changes = (db: Database.Database) => db.prepare("SELECT * FROM roam_changes ORDER BY seq").safeIntegers().raw().iterate() as IterableIterator<unknown[]>;
    const previous = changes(old), actual = changes(live);
    for (const row of previous) {
      const next = actual.next();
      if (next.done || encodedRow(row) !== encodedRow(next.value)) throw new Error("Original change history differs");
    }
    const added = new Map<string, Record<string, unknown>>();
    for (const row of actual) {
      const seq = Number(row[seqIndex]), id = row[idIndex];
      if (!Number.isSafeInteger(seq) || typeof id !== "string" || expected.get(seq) !== id || added.has(id)) throw new Error("Unproved new change");
      added.set(id, Object.fromEntries(changeColumns.map((name, index) => [name, row[index]])));
    }
    if (added.size !== expected.size) throw new Error("Missing committed seed change");
    for (const table of newLedgerTables) {
      if (prior.has(table) || !now.has(table)) continue;
      const expectedRows = LEDGER_ENTITIES.some(entity => entity === table)
        ? [...added.values()].filter(change => change.entity === table && change.op === "put").length : 0;
      if (Number(live.prepare(`SELECT count(*) FROM ${quotedName(table)}`).pluck().get()) !== expectedRows) {
        throw new Error("Unproved post-upgrade ledger rows");
      }
    }
    for (const table of ["ledger_status_fts", "conversation_sessions", "conversation_messages", "conversation_progress", "conversation_lease"]) {
      if (!prior.has(table) && now.has(table) && Number(live.prepare(`SELECT count(*) FROM ${quotedName(table)}`).pluck().get()) !== 0) {
        throw new Error("Unproved post-upgrade rows");
      }
    }
    if ((!prior.has("conversation_meta") || emptyConversationMeta) && now.has("conversation_meta")) {
      const meta = live.prepare("SELECT * FROM conversation_meta").all() as Record<string, unknown>[];
      const next = live.prepare(`SELECT 1 + max(coalesce((SELECT max(seq) FROM conversation_messages),0),
        coalesce((SELECT max(rev) FROM conversation_sessions),0))`).pluck().get();
      if (meta.length !== 1 || canonicalScopedJson(meta[0]) !== canonicalScopedJson({ id: 1, next_seq: next, generation: conversationGeneration })) {
        throw new Error("Unproved conversation metadata");
      }
    }
    for (const [table, index, fields] of [
      ["ledger_work", "ledger_work_fts", ["goal", "state", "next", "reason", "waiting_for"]],
      ["ledger_events", "ledger_event_fts", ["decision", "reason", "result", "step_facts"]],
      ["ledger_references", "ledger_reference_fts", ["label"]],
    ] as const) {
      if (!now.has(index) || prior.has(index)) continue;
      const columns = ["rowid", ...fields].map(quotedName).join(",");
      const rows = `SELECT ${columns} FROM ${quotedName(table)}`, indexed = `SELECT ${columns} FROM ${quotedName(index)}`;
      const mismatch = live.prepare(`SELECT EXISTS(SELECT * FROM (${rows} EXCEPT ${indexed})) OR EXISTS(SELECT * FROM (${indexed} EXCEPT ${rows}))`).pluck().get();
      if (mismatch) throw new Error("Changed ledger search projection");
    }
    const versionColumns = columns(old, "roam_versions"), versionFields = ["entity", "row_key", "change_id", "hlc_ms", "hlc_count", "origin_machine", "origin_stream"];
    if (canonicalScopedJson(versionColumns) !== canonicalScopedJson(columns(live, "roam_versions")) ||
        ![...versionFields, "deleted"].every(name => versionColumns.includes(name))) throw new Error("Changed retained version columns");
    const entityIndex = versionColumns.indexOf("entity"), keyIndex = versionColumns.indexOf("row_key"), changeIndex = versionColumns.indexOf("change_id");
    const lookup = live.prepare("SELECT * FROM roam_versions WHERE entity=? AND row_key=?").safeIntegers().raw();
    let count = 0;
    for (const row of old.prepare("SELECT * FROM roam_versions").safeIntegers().raw().iterate() as Iterable<unknown[]>) {
      const actualRow = lookup.get(row[entityIndex], row[keyIndex]) as unknown[] | undefined;
      if (!actualRow || encodedRow(row) !== encodedRow(actualRow)) throw new Error("Original version history differs");
      count++;
    }
    const allVersions = live.prepare("SELECT * FROM roam_versions").safeIntegers().raw().iterate() as Iterable<unknown[]>;
    let extra = 0;
    for (const row of allVersions) {
      const id = row[changeIndex], change = typeof id === "string" ? added.get(id) : undefined;
      if (!change) continue;
      if (versionFields.some(name => encodedRow([row[versionColumns.indexOf(name)]]) !== encodedRow([change[name]])) ||
          row[versionColumns.indexOf("deleted")] !== 0n) throw new Error("Unproved new version");
      extra++;
    }
    const total = Number(live.prepare("SELECT count(*) FROM roam_versions").pluck().get());
    if (extra !== expected.size || total !== count + extra) throw new Error("Unexpected new version");
    const metaColumns = columns(old, "roam_meta"), oldMeta = old.prepare("SELECT * FROM roam_meta").safeIntegers().raw().all() as unknown[][];
    const newMeta = live.prepare("SELECT * FROM roam_meta").safeIntegers().raw().all() as unknown[][];
    if (oldMeta.length !== 1 || newMeta.length !== 1 || canonicalScopedJson(metaColumns) !== canonicalScopedJson(columns(live, "roam_meta"))) {
      throw new Error("Changed retained metadata");
    }
    const last = expected.size ? added.get(expected.get(lastSeed)!) : undefined;
    for (const [index, name] of metaColumns.entries()) {
      const wanted = last && (name === "hlc_ms" || name === "hlc_count") ? last[name] : oldMeta[0][index];
      if (encodedRow([wanted]) !== encodedRow([newMeta[0][index]])) throw new Error("Changed retained metadata");
    }
    if (prior.has("sqlite_sequence")) {
      const rows = old.prepare("SELECT name,seq FROM sqlite_sequence").safeIntegers().all() as { name: string; seq: bigint }[];
      const find = live.prepare("SELECT seq FROM sqlite_sequence WHERE name=?").safeIntegers().pluck();
      for (const row of rows) {
        if (retiredTodoTables.has(row.name)) continue;
        const lastSeq = row.name === "roam_changes" && expected.size ? BigInt(lastSeed) : row.seq;
        if (find.get(row.name) !== lastSeq) throw new Error("Changed retained sequence");
      }
    }
  } finally { old.close(); if (typeof current === "string" || Buffer.isBuffer(current)) live.close(); }
}

const CATALOG_TABLES = ["projects", "session_bindings", "roam_store_links", "roam_folder_associations", "roam_repo_maps", "roam_workspace_maps", "roam_locations", "session_homes", "roam_home_actions", "roam_cursors", "run_routes"];

function issue(path: string, error: unknown): Issue {
  const e = error as NodeJS.ErrnoException;
  const message = error instanceof Error ? error.message : "";
  return { path, code: e?.code === "ENOENT" ? "missing" : /sidecar/i.test(message) ? "sqlite-sidecar"
    : /oversized/i.test(message) ? "source-too-large" : /aggregate limit|evidence.*limit/i.test(message) ? "evidence-limit"
    : /unsafe|symlink/i.test(message) ? "unsafe-source" : /changed/i.test(message) ? "changed-source" : "unreadable-source",
    ...(message ? { detail: message } : {}) };
}
function entries(path: string): string[] {
  try { assertDirectory(dirname(path)); assertDirectory(path); const names = readdirSync(path).sort(order); if (names.length > ENTRY_LIMIT) throw new Error("Directory exceeds limit"); return names; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
}
function machineDirectory(path: string): ManifestPart["machineDirectory"] {
  try {
    assertDirectory(dirname(path));
    const before = lstatSync(path, { throwIfNoEntry: false });
    if (!before) return { path, kind: "missing" };
    assertDirectory(path);
    const names = entries(path);
    const after = lstatSync(path);
    if (before.dev !== after.dev || before.ino !== after.ino || before.mtimeMs !== after.mtimeMs ||
        before.ctimeMs !== after.ctimeMs || realpathSync(path) !== path) throw new Error("Changed directory");
    return { path, kind: "present", entries: names, sha256: hash(canonicalScopedJson(names)) };
  } catch { return { path, kind: "refused" }; }
}
// A JSONL file is not necessarily a Pi transcript. Only apply the strict
// evidence parser after identifying a session header; terminal captures contain
// arbitrary numbers and other JSON objects.
class TranscriptFormatError extends Error {}

function header(path: string, expected: boolean): Header | TranscriptDefect | null {
  let fd: number | undefined, identified = false;
  // An untrusted input is not evidence of an unrelated non-session file.
  assertDataDirectory(dirname(path));
  const before = lstatSync(path);
  if (!userDataFile(before) || realpathSync(path) !== path) throw new Error("Unsafe transcript");
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    if (!sameStat(before, fstatSync(fd))) throw new Error("Changed transcript");
    const bytes = Buffer.alloc(Math.min(HEADER_LIMIT, before.size)); let used = 0, end = -1;
    while (used < bytes.length && end < 0) { const n = readSync(fd, bytes, used, bytes.length - used, used); if (!n) break; used += n; end = bytes.indexOf(10); }
    const terminated = end >= 0 && end < used;
    if (!terminated && (before.size === 0 || used < before.size)) {
      if (expected) throw new TranscriptFormatError(before.size ? "Incomplete transcript header" : "Empty transcript");
      return null;
    }
    if (!terminated) end = used;
    const line = bytes.subarray(0, end + (terminated ? 1 : 0));
    let decoded: string, probe: unknown;
    try { decoded = new TextDecoder("utf-8", { fatal: true }).decode(terminated ? line.subarray(0, -1) : line); probe = JSON.parse(decoded); }
    catch { if (expected) throw new TranscriptFormatError("Malformed transcript header"); return null; }
    if (!record(probe) || probe.type !== "session") {
      if (expected) throw new TranscriptFormatError("Invalid transcript header");
      return null;
    }
    identified = true;
    let parsed: unknown;
    try { parsed = parseJournalJson(decoded, ["version"]); }
    catch (error) { throw new TranscriptFormatError(error instanceof Error && /duplicate/i.test(error.message) ? "Duplicate transcript header field" : "Invalid transcript header"); }
    if (!record(parsed)) throw new TranscriptFormatError("Invalid transcript header");
    // Pi's original session format omitted version; its loader treats it as v1.
    const version = parsed.version === undefined ? 1 : parsed.version;
    if (!Number.isSafeInteger(version) || !text(parsed.id) || !absolute(parsed.cwd) ||
        !text(parsed.timestamp) || !Number.isFinite(Date.parse(parsed.timestamp))) throw new TranscriptFormatError("Invalid transcript header");

    const digest = createHash("sha256").update(line), decoder = new TextDecoder("utf-8", { fatal: true });
    const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, before.size - line.length)), ids = new Set<string>();
    let position = line.length, pending: Buffer[] = [], length = 0, defect: string | undefined;
    const append = (bytes: Buffer) => {
      if (defect) return;
      length += bytes.length;
      if (length > TRANSCRIPT_LINE_LIMIT) { defect = "Transcript entry exceeds size limit"; pending = []; length = 0; return; }
      if (bytes.length) pending.push(Buffer.from(bytes));
    };
    const consume = () => {
      if (defect) return;
      let body: string;
      try { body = decoder.decode(pending.length === 1 ? pending[0] : Buffer.concat(pending, length)); }
      catch { defect = "Invalid transcript UTF-8"; return; }
      if (!body.trim()) return;
      let entry: unknown;
      try { entry = parseJournalJson(body); }
      catch (error) { defect = error instanceof Error && /duplicate/i.test(error.message) ? "Duplicate transcript entry field" : "Malformed transcript entry"; return; }
      if (!record(entry)) { defect = "Invalid transcript entry"; return; }
      if (Number(version) >= 2) {
        if (!text(entry.type) || entry.type === "session" || !text(entry.id) || !text(entry.timestamp) ||
            !Number.isFinite(Date.parse(entry.timestamp)) || !(entry.parentId === null || text(entry.parentId)) ||
            ids.has(entry.id) || entry.parentId !== null && !ids.has(entry.parentId as string)) { defect = "Invalid transcript ancestry"; return; }
        ids.add(entry.id);
      }
    };
    while (position < before.size) {
      const count = readSync(fd, chunk, 0, Math.min(chunk.length, before.size - position), position);
      if (!count) throw new Error("Changed transcript");
      const part = chunk.subarray(0, count); digest.update(part);
      let start = 0;
      while (start < part.length) {
        const newline = part.indexOf(10, start);
        if (newline < 0) { append(part.subarray(start)); break; }
        append(part.subarray(start, newline));
        consume();
        pending = []; length = 0; start = newline + 1;
      }
      position += count;
    }
    // Pi also parses a complete final line without a trailing newline.
    if (length) consume();
    if (!sameStat(before, fstatSync(fd)) || !sameStat(before, lstatSync(path)) || realpathSync(path) !== path) throw new Error("Changed transcript");
    const contentSha256 = digest.digest("hex");
    return { path, id: parsed.id, cwd: parsed.cwd, version: version as number, timestamp: parsed.timestamp,
      sha256: hash(line), contentSha256, ...(defect ? { defect } : {}) };
  } catch (error) {
    if (error instanceof TranscriptFormatError && fd !== undefined) {
      const digest = createHash("sha256"), chunk = Buffer.allocUnsafe(64 * 1024);
      let position = 0;
      while (position < before.size) {
        const count = readSync(fd, chunk, 0, Math.min(chunk.length, before.size - position), position);
        if (!count) throw new Error("Changed transcript");
        digest.update(chunk.subarray(0, count)); position += count;
      }
      if (!sameStat(before, fstatSync(fd)) || !sameStat(before, lstatSync(path)) || realpathSync(path) !== path) throw new Error("Changed transcript");
      return { path, detail: error.message, contentSha256: digest.digest("hex") };
    }
    if (!expected && !identified) return null;
    throw error;
  } finally { if (fd !== undefined) closeSync(fd); }
}

function transcriptHeaders(roots: string[], placedFiles: string[], errors: Issue[], limit: number): { headers: Header[]; defects: TranscriptDefect[]; skippedNonSessions: number } {
  const headers: Header[] = [], defects: TranscriptDefect[] = [], seen = new Set<string>(), placed = new Set(placedFiles);
  let candidates = 0, skippedNonSessions = 0;
  const plausible = (name: string) => /^(?:\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z_.+|[0-9a-f]{8}-[0-9a-f-]{27,})\.jsonl$/i.test(name);
  function file(path: string, expected: boolean, replayCandidate: boolean): void {
    if (seen.has(path)) return;
    seen.add(path);
    try {
      const found = header(path, expected);
      if (!found) { skippedNonSessions++; return; }
      if (!replayCandidate && ("detail" in found || found.defect)) { skippedNonSessions++; return; }
      if (++candidates > limit) throw new Error("Transcript discovery limit exceeded");
      if ("detail" in found) { defects.push(found); if (found.detail === "Empty transcript") skippedNonSessions++; }
      else headers.push(found);
    } catch (error) {
      if (error instanceof Error && error.message === "Transcript discovery limit exceeded") throw error;
      if (++candidates > limit) throw new Error("Transcript discovery limit exceeded");
      errors.push({ ...issue(path, error), code: "transcript-unreadable" });
    }
  }
  function visit(dir: string, mode: "root" | "project" | "children" | "child"): void {
    assertDataDirectory(dir);
    const names = readdirSync(dir, { withFileTypes: true }).sort((a, b) => order(a.name, b.name));
    for (const entry of names) {
      const path = join(dir, entry.name);
      const next = mode === "root" && entry.name === "subagent-sessions" ? "children" :
        mode === "root" && basename(dir) === "sessions" ? "project" : mode === "children" ? "child" : null;
      if (entry.isSymbolicLink()) {
        const candidate = next || placed.has(path) || mode !== "children" && entry.name.endsWith(".jsonl");
        if (candidate && !seen.has(path)) {
          seen.add(path);
          errors.push({ code: "unsafe-transcript", path, detail: "Unproved transcript symlink" });
        }
        continue;
      }
      if (next && entry.isDirectory()) { visit(path, next); continue; }
      if (mode === "children" || !entry.name.endsWith(".jsonl")) continue;
      if (entry.isFile()) {
        const native = mode === "project" && /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z_.+\.jsonl$/.test(entry.name);
        const run = basename(dir), suffix = `_${run}.jsonl`;
        const child = mode === "child" && (entry.name === `${run}.jsonl` || entry.name.endsWith(suffix) &&
          /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/.test(entry.name.slice(0, -suffix.length)));
        file(path, plausible(entry.name) || placed.has(path), native || child || placed.has(path));
      }
    }
  }
  for (const root of roots) {
    try { visit(root, "root"); } catch (error) { errors.push({ ...issue(root, error), code: "transcript-root-unreadable" }); }
  }
  for (const path of placedFiles) {
    if (!roots.some(root => inside(root, path)) || seen.has(path)) continue;
    try { file(path, true, true); } catch (error) { errors.push({ ...issue(path, error), code: "transcript-unreadable" }); }
  }
  headers.sort((a, b) => order(a.path, b.path));
  defects.sort((a, b) => order(a.path, b.path));
  return { headers, defects, skippedNonSessions };
}
function sqliteWrapper(snapshot: DatabaseSnapshot, path: string): Db {
  const raw = openSnapshot(snapshot);
  // The buffer is the verified snapshot of this path. T03 uses name only to
  // bind an unnamed native store to its original source, not to open it.
  const named = new Proxy(raw, { get(target, key) { if (key === "name") return path; const v = Reflect.get(target, key, target); return typeof v === "function" ? v.bind(target) : v; } });
  const readonly = (): never => { throw new Error("read-only snapshot"); };
  return { raw: named, prepare: sql => raw.prepare(sql), exec: readonly, transaction: readonly, afterCommit: readonly,
    pragma: sql => raw.pragma(sql, { simple: true }), loadVec: readonly, withRetry: fn => fn(), close: () => raw.close() };
}

export type RecoverySource = { inventory: LegacyInventory; path: string; sha256: string };

type CollectOptions = { cohort: string; scratchRoot: string; transcriptLimit?: number;
  recovery?: ReadonlyMap<string, RecoverySource>; format?: 1 | 2 };
/** Collect evidence only. Recovery entries must be verified against a committed target and its v14 backup. */
export function collectOffline(sources: SourceList, options: CollectOptions & { format: 2 }): ManifestPart & { version: 2 };
export function collectOffline(sources: SourceList, options: CollectOptions & { format?: 1 }): ManifestPart & { version: 1 };
export function collectOffline(sources: SourceList, options: CollectOptions): ManifestPart;
export function collectOffline(sources: SourceList, options: CollectOptions): ManifestPart {
  sources = parseSourceList(sources);
  const format = options.format ?? 1;
  if (format !== 1 && format !== 2) throw new Error("Invalid evidence format");
  if (!text(options.cohort) || options.cohort.length > 128) throw new Error("Invalid cohort");
  const transcriptLimit = options.transcriptLimit ?? TRANSCRIPT_LIMIT;
  if (!Number.isSafeInteger(transcriptLimit) || transcriptLimit < 1 || transcriptLimit > TRANSCRIPT_LIMIT) throw new Error("Invalid transcript limit");
  const scratch = pathValue(options.scratchRoot); assertDirectory(scratch);
  const errors: Issue[] = [], files = new Map<string, FileEntry>();
  const repoProjects = new Map<string, Set<string>>();
  const snapshots = new Map<string, DatabaseSnapshot>(), recoveredBytes = new Map<string, string>();
  let totalBytes = 0, evidenceBytes = 0, snapshotSequence = 0, snapshotDir: string | undefined;
  const retain = (path: string): DatabaseSnapshot => {
    const existing = snapshots.get(path);
    if (existing) return existing;
    sidecars(path);
    const stat = lstatSync(path);
    if (stat.size > DB_LIMIT) throw new Error("Oversized file");
    if (stat.size > TOTAL_DB_LIMIT - totalBytes) throw new Error("Source aggregate limit exceeded");
    // The catalog must be decoded before its discovered paths can be checked
    // against scratch. No temporary file is created until that check succeeds.
    const restored = options.recovery?.get(path);
    let snapshot: DatabaseSnapshot;
    if (restored) {
      recoveredBytes.set(path, copyDatabase(path).sha256);
      if (snapshotDir) snapshot = copyDatabase(restored.path, join(snapshotDir, `${snapshotSequence++}.db`));
      else {
        // The global catalog is needed before scratch overlap can be ruled out.
        sidecars(restored.path);
        const bytes = readBounded(restored.path, CATALOG_LIMIT, true);
        sidecars(restored.path);
        snapshot = { bytes, sha256: hash(bytes), size: bytes.length };
      }
      if (snapshot.sha256 !== restored.sha256) throw new Error("Changed recovered backup");
    } else {
      snapshot = snapshotDir ? copyDatabase(path, join(snapshotDir, `${snapshotSequence++}.db`)) : (() => {
        const bytes = databaseBytes(path, CATALOG_LIMIT); return { bytes, sha256: hash(bytes), size: bytes.length };
      })();
    }
    if (snapshot.size > DB_LIMIT || snapshot.size > TOTAL_DB_LIMIT - totalBytes) throw new Error("Source aggregate limit exceeded");
    snapshots.set(path, snapshot); totalBytes += snapshot.size;
    return snapshot;
  };
  const add = (path: string, scope: Scope | "unknown", origin: string, project: string | null = null, key?: string) => {
    if (!absolute(path)) { errors.push({ code: "invalid-discovered-path", detail: origin }); return; }
    let entry = files.get(path);
    if (!entry) { entry = { path, scope, project, origins: [], expectedKeys: [], kind: "refused", errors: [] }; files.set(path, entry); }
    else {
      if (scope !== "unknown" && entry.scope !== "unknown" && entry.scope !== scope) entry.errors.push({ code: "conflicting-scope" });
      if (entry.scope === "unknown") entry.scope = scope;
      if (project && entry.project && project !== entry.project && entry.scope !== "repo") entry.errors.push({ code: "conflicting-project" });
      if (!entry.project) entry.project = project;
    }
    if (entry.scope === "repo" && project) {
      const owners = repoProjects.get(path) ?? new Set<string>();
      owners.add(project); repoProjects.set(path, owners);
    }
    if (!entry.origins.includes(origin)) entry.origins.push(origin);
    if (key && !entry.expectedKeys.includes(key)) entry.expectedKeys.push(key);
  };
  const global = join(sources.globalRoot, "spider.db");
  add(global, "global", "declared");
  for (const row of sources.projects) add(row.path, "worktree", "declared", row.project);
  for (const row of sources.repos) add(row.path, "repo", "declared", row.project);
  for (const row of sources.additional) add(row.path, row.scope, "declared", row.project ?? null);
  let catalog: ManifestPart["catalog"] = null, catalogLimit: Issue | undefined;
  try {
    const snapshot = retain(global), captured = snapshotTables(snapshot, CATALOG_TABLES, EVIDENCE_PART_LIMIT - evidenceBytes);
    evidenceBytes += captured.size;
    catalog = { path: global, sha256: snapshot.sha256, tables: captured.tables };
    const rows = (name: string) => catalog!.tables[name]?.rows ?? [];
    for (const row of rows("projects")) {
      if (!absolute(row.real_path) || !absolute(row.project_key) || !absolute(row.db_path) || !inside(row.project_key, row.real_path)) {
        errors.push({ code: "invalid-registration" });
        if (absolute(row.db_path)) add(row.db_path, "worktree", "catalog");
        continue;
      }
      add(row.db_path, "worktree", "catalog", row.project_key);
      const folders = rows("roam_folder_associations").filter(folder => folder.path === row.project_key &&
        typeof row.repo_key === "string" && folder.repo_key === `repo:${row.repo_key}`);
      const links = rows("roam_store_links"), folder = folders[0];
      const work = folder && links.filter(link => link.store_key === folder.worktree_key);
      const repo = folder && links.filter(link => link.store_key === folder.repo_key);
      const privatePair = folders.length === 1 && work?.length === 1 && repo?.length === 1 &&
        work[0].file === row.db_path && work[0].storage === "private" && repo[0].storage === "private";
      // Identity and folder inode checks run below on the retained snapshots.
      if (privatePair) continue;
      if (row.db_path !== join(row.project_key, ".spider", "project.db")) {
        files.get(row.db_path)!.errors.push({ code: "repo-location-unproved" });
        continue;
      }
      if (row.git_common_dir !== null && row.git_common_dir !== undefined) {
        if (absolute(row.git_common_dir)) add(join(row.git_common_dir, "spider", "repo.db"), "repo", "catalog", row.project_key);
        else errors.push({ code: "invalid-registration", path: row.db_path });
      } else if (row.real_path === row.project_key && row.db_path === join(row.project_key, ".spider", "project.db")) {
        add(join(row.project_key, ".spider", "repo.db"), "repo", "catalog", row.project_key);
      } else {
        files.get(row.db_path)!.errors.push({ code: "repo-location-unproved" });
      }
    }
    for (const row of rows("roam_store_links")) {
      const key = row.store_key;
      if (!absolute(row.file) || !text(key) || !(key.startsWith("worktree:") || key.startsWith("repo:"))) { errors.push({ code: "invalid-store-link" }); continue; }
      add(row.file, key.startsWith("worktree:") ? "worktree" : "repo", "link", null, key);
    }
    for (const folder of rows("roam_folder_associations")) {
      if (!absolute(folder.path) || !text(folder.worktree_key) || !text(folder.repo_key)) { errors.push({ code: "invalid-folder-association" }); continue; }
      const work = rows("roam_store_links").filter(link => link.store_key === folder.worktree_key);
      const repo = rows("roam_store_links").filter(link => link.store_key === folder.repo_key);
      if (work.length !== 1 || repo.length !== 1 || !absolute(work[0].file) || !absolute(repo[0].file) ||
          !folder.worktree_key.startsWith("worktree:") || !folder.repo_key.startsWith("repo:") || work[0].storage !== repo[0].storage) {
        errors.push({ code: "unresolved-folder-association", path: folder.path }); continue;
      }
      add(work[0].file, "worktree", "association", folder.path, folder.worktree_key);
      add(repo[0].file, "repo", "association", null, folder.repo_key);
    }
    for (const row of rows("roam_workspace_maps")) {
      if (!text(row.repo_key) || !text(row.workspace_id) || !absolute(row.path)) { errors.push({ code: "invalid-workspace-map" }); continue; }
      const key = `worktree:${row.repo_key}:${row.workspace_id}`;
      if (![...files.values()].some(file => file.expectedKeys.includes(key))) add(join(row.path, ".spider", "project.db"), "worktree", "map", row.path, key);
    }
    for (const row of rows("roam_repo_maps")) {
      if (!text(row.repo_key) || !absolute(row.path)) { errors.push({ code: "invalid-repo-map" }); continue; }
      const key = `repo:${row.repo_key}`;
      if (![...files.values()].some(file => file.expectedKeys.includes(key))) {
        const registration = rows("projects").find(project => (project.project_key === row.path || project.real_path === row.path) && absolute(project.git_common_dir));
        if (registration && absolute(registration.git_common_dir)) add(join(registration.git_common_dir, "spider", "repo.db"), "repo", "map", row.path, key);
        else errors.push({ code: "unresolved-repo-map", path: row.path, detail: key });
      }
    }
    for (const row of rows("roam_cursors")) {
      if (row.peer_machine !== "" || typeof row.peer_stream !== "string") continue;
      const intent = "spider-local:mapping-intent:", redirect = "spider-local:mapping-redirect:";
      const prefix = row.peer_stream.startsWith(intent) ? intent : row.peer_stream.startsWith(redirect) ? redirect : null;
      if (!prefix) continue;
      try {
        const parsed = json(Buffer.from(row.peer_stream.slice(prefix.length), "utf8"));
        if (!Array.isArray(parsed) || parsed.length !== 2 || !text(parsed[0])) throw new Error("Invalid mapping state");
        if (prefix === intent) {
          errors.push({ code: "pending-mapping", detail: row.peer_stream });
          const state = parsed[1];
          if (!record(state) || !text(state.store_key) || !absolute(state.target_path) ||
              !(state.store_key.startsWith("worktree:") || state.store_key.startsWith("repo:"))) throw new Error("Invalid mapping intent");
          add(state.target_path, state.store_key.startsWith("repo:") ? "repo" : "worktree", "pending", null, state.store_key);
        } else {
          const key = parsed[0];
          if (!absolute(parsed[1]) || !(key.startsWith("worktree:") || key.startsWith("repo:"))) throw new Error("Invalid mapping redirect");
          add(parsed[1], key.startsWith("repo:") ? "repo" : "worktree", "redirect", null, key);
        }
      } catch { errors.push({ code: "invalid-mapping-state", detail: row.peer_stream }); }
    }
  } catch (error) {
    const problem = issue(global, error);
    if (problem.code === "evidence-limit") catalogLimit = problem;
    errors.push({ ...problem, code: "catalog-unavailable" });
  }

  const privateDir = join(sources.globalRoot, "roam", "stores");
  let privateNames: string[] = [], privateProblem: Issue | undefined;
  try {
    privateNames = entries(privateDir);
    for (const name of privateNames.filter(name => name.endsWith(".db"))) add(join(privateDir, name), "unknown", "private");
  } catch (error) { privateProblem = issue(privateDir, error); errors.push({ ...privateProblem, code: "private-stores-unreadable" }); }

  // A shared native repo is named by every registration's same Git common directory.
  for (const [path, projects] of repoProjects) if (projects.size > 1) {
    const rows = catalog?.tables.projects?.rows ?? [];
    const registrations = [...projects].map(project => rows.filter(row => row.project_key === project));
    const common = registrations[0]?.[0]?.git_common_dir, repoKey = registrations[0]?.[0]?.repo_key;
    if (!absolute(common) || join(common, "spider", "repo.db") !== path || registrations.some(matches => matches.length !== 1 ||
        matches[0].git_common_dir !== common || matches[0].repo_key !== repoKey)) {
      files.get(path)!.errors.push({ code: "conflicting-project" });
    }
  }

  // All known source directories must be outside scratch before F01 creates a copy.
  const sourceRoots = [sources.globalRoot, ...sources.transcriptRoots, ...sources.projects.map(p => p.project), ...sources.repos.map(p => p.project),
    ...sources.additional.flatMap(p => p.project ? [p.project] : []), ...[...files.values()].map(file => dirname(file.path))];
  if (sourceRoots.some(root => inside(root, scratch))) throw new Error("Scratch must be outside every source directory");
  snapshotDir = mkdtempSync(join(scratch, "spider-collector-"));
  try {
  for (const name of privateNames.filter(name => name.endsWith(".db"))) {
    const path = join(privateDir, name); let scope: Scope | "unknown" = "unknown", key: string | undefined, failure: Issue | undefined;
    try {
      const snapshot = retain(path);
      const meta = snapshotTables(snapshot, ["roam_meta"]).tables.roam_meta?.rows.find(row => row.id === 1);
      if (typeof meta?.store_key === "string") { key = meta.store_key; if (key.startsWith("worktree:")) scope = "worktree"; else if (key.startsWith("repo:")) scope = "repo"; }
    } catch (error) { failure = issue(path, error); }
    add(path, scope, "private", null, key);
    if (failure) files.get(path)!.errors.push(failure);
  }
  const fileList = [...files.values()].sort((a, b) => order(a.path, b.path));
  const physicalPaths = new Map<string, FileEntry>();
  for (const file of fileList) {
    try {
      assertDirectory(dirname(file.path));
      const stat = lstatSync(file.path, { bigint: true });
      if (!stat.isFile() || stat.isSymbolicLink()) continue;
      const identity = `${stat.dev}:${stat.ino}`, previous = physicalPaths.get(identity);
      if (previous) { previous.errors.push({ code: "duplicate-instance" }); file.errors.push({ code: "duplicate-instance" }); }
      else physicalPaths.set(identity, file);
    } catch { /* Missing and unsafe entries are reported by the reader. */ }
  }
  for (const file of fileList) {
    file.origins.sort(order); file.expectedKeys.sort(order);
    if (!file.origins.includes("declared")) file.errors.push({ code: "not-declared" });
    if (file.expectedKeys.length > 1) file.errors.push({ code: "conflicting-keys" });
    if (file.scope === "unknown") { file.errors.push({ code: "unknown-scope" }); continue; }
    if (file.path === global && catalogLimit) { file.errors.push(catalogLimit); continue; }
    try {
      if (missing(file.path)) { file.kind = "missing"; file.errors.push({ code: "missing" }); continue; }
      const snapshot = retain(file.path), db = openSnapshot(snapshot);
      let size: number;
      try {
        const compact = format === 2 && file.scope === "worktree" && db.pragma("user_version", { simple: true }) === 14;
        size = estimateEvidenceTables(db, compact ? legacyTables.filter(name => name !== "run_events") : legacyTables,
          EVIDENCE_PART_LIMIT - evidenceBytes);
      } finally { db.close(); }
      const restored = options.recovery?.get(file.path);
      if (restored) {
        if (restored.inventory.file.path !== file.path || restored.inventory.scope !== file.scope) throw new Error("Invalid recovered source");
        if (format === 2) checkTables(restored.inventory.tables, file.scope === "worktree" && restored.inventory.version === 14);
        const { digest: _digest, ...body } = restored.inventory;
        const observed = { ...body, nativeProject: file.project };
        file.inventory = { ...observed, digest: hash(canonicalScopedJson(observed)) };
      } else {
        const inspected = inspectLegacyFile(file.path, file.scope, { scratchRoot: scratch, format, evidenceBudget: true,
          remainingBytes: EVIDENCE_PART_LIMIT - evidenceBytes, ...(file.project ? { nativeProject: file.project } : {}) });
        if (inspected.kind === "missing" || snapshot.sha256 !== inspected.inventory.file.sha256) throw new Error("Changed source");
        file.inventory = inspected.inventory;
      }
      if (format === 2 && file.inventory.tables.run_events?.projection) {
        size += Buffer.byteLength(canonicalScopedJson(file.inventory.tables.run_events));
        if (size > EVIDENCE_PART_LIMIT - evidenceBytes) throw new Error("Event evidence exceeds part byte budget");
      }
      evidenceBytes += size;
      file.kind = "present";
      file.changeRefs = (file.inventory.tables.roam_changes?.rows ?? []).map((row, index) => {
        if (typeof row.seq !== "number" || typeof row.change_id !== "string") throw new Error("Invalid change identity");
        return { seq: row.seq, changeId: row.change_id, row: index, sha256: hash(canonicalScopedJson(row)) };
      });
      if (file.inventory.machine !== null && file.inventory.machine !== sources.machine) file.errors.push({ code: "machine-mismatch" });
      if (file.expectedKeys.some(key => key !== file.inventory!.storeKey)) file.errors.push({ code: "key-mismatch" });
      if (file.origins.includes("private") && (!file.inventory.storeKey || file.path !== join(privateDir, `${hash(file.inventory.storeKey)}.db`))) {
        file.errors.push({ code: "private-name-mismatch" });
      }
      for (const link of catalog?.tables.roam_store_links?.rows.filter(row => row.file === file.path) ?? []) {
        const identity = file.inventory.file;
        const privateFile = join(sources.globalRoot, "roam", "stores", `${hash(String(link.store_key))}.db`);
        if (typeof link.dev !== "string" || typeof link.ino !== "string" ||
            !matchesSavedInodeAtSamePath({ dev: link.dev, ino: link.ino }, identity) ||
            link.machine_id !== sources.machine || link.machine_id !== file.inventory.machine || link.stream_id !== file.inventory.stream ||
            link.storage !== "native" && link.storage !== "private" ||
            link.storage === "private" && file.path !== privateFile || link.storage === "native" && inside(join(sources.globalRoot, "roam", "stores"), file.path)) {
          file.errors.push({ code: "link-identity-mismatch" });
        }
      }
    } catch (error) { file.kind = "refused"; delete file.inventory; delete file.changeRefs; file.errors.push(issue(file.path, error)); }
  }
  const instances = new Map<string, FileEntry>();
  for (const file of fileList) if (file.inventory) {
    const prior = instances.get(file.inventory.file.instance);
    if (prior) { file.errors.push({ code: "duplicate-instance" }); prior.errors.push({ code: "duplicate-instance" }); }
    else instances.set(file.inventory.file.instance, file);
  }
  for (const link of catalog?.tables.roam_store_links?.rows ?? []) {
    if (link.storage !== "private" || !text(link.store_key) || !absolute(link.file)) continue;
    const target = fileList.find(file => file.path === link.file && file.inventory?.storeKey === link.store_key);
    const candidates = fileList.filter(file => file.inventory?.storeKey === link.store_key && !inside(privateDir, file.path));
    if (!target || !candidates.length) continue;
    for (const file of [target, ...candidates]) {
      const snapshot = snapshots.get(file.path);
      if (!snapshot) continue;
      try { file.cutoverDigest = cutoverDigest(snapshot, link.store_key); }
      catch (error) {
        file.errors.push({ code: "cutover-digest-unavailable", detail: error instanceof VectorExtensionError
          ? "Unable to load sqlite-vec extension" : "Unable to compute cutover digest" });
      }
    }
  }
  const proofPart = { version: format, machine: sources.machine, sources, files: fileList, catalog };
  const retired = (file: FileEntry) => retiredNativeCopy(proofPart, file);
  const markAliases = () => {
    const keyOwners = new Map<string, FileEntry>();
    const flag = (file: FileEntry) => {
      if (!file.errors.some(error => error.code === "alias-different-identity")) file.errors.push({ code: "alias-different-identity" });
    };
    for (const file of fileList) if (file.inventory?.storeKey && !retired(file)) {
      const prior = keyOwners.get(file.inventory.storeKey);
      if (prior && prior.inventory?.file.instance !== file.inventory.file.instance) { flag(file); flag(prior); }
      else keyOwners.set(file.inventory.storeKey, file);
    }
  };
  markAliases();

  for (const file of fileList) if (file.kind === "present" && file.scope === "worktree" && file.project && file.inventory) {
    const registrations = catalog?.tables.projects?.rows.filter(row => row.project_key === file.project && row.db_path === file.path &&
      absolute(row.real_path) && inside(file.project!, row.real_path)) ?? [];
    try {
      assertDirectory(file.project);
      const stat = lstatSync(file.project, { bigint: true });
      if (typeof process.getuid === "function" && stat.uid !== BigInt(process.getuid()) || stat.ino === 0n) throw new Error("Unsafe project root");
      file.projectIdentity = { path: file.project, dev: String(stat.dev), ino: String(stat.ino) };
      const associations = (catalog?.tables.roam_folder_associations?.rows ?? []).filter(row => row.path === file.project &&
        row.worktree_key === file.inventory!.storeKey && typeof row.dev === "string" && typeof row.ino === "string" &&
        matchesSavedInodeAtSamePath({ dev: row.dev, ino: row.ino }, stat));
      const validAssociation = associations.some(association => {
        const links = catalog?.tables.roam_store_links?.rows ?? [];
        const work = links.find(link => link.store_key === association.worktree_key && link.file === file.path);
        const repo = links.find(link => link.store_key === association.repo_key);
        const repoFile = fileList.find(candidate => candidate.path === repo?.file);
        const invalid = ["key-mismatch", "machine-mismatch", "link-identity-mismatch", "private-name-mismatch", "duplicate-instance", "alias-different-identity"];
        return !!work && !!repo && work.storage === repo.storage && !!repoFile && repoFile.kind === "present" &&
          !file.errors.some(error => invalid.includes(error.code)) && !repoFile.errors.some(error => invalid.includes(error.code));
      });
      if (inside(privateDir, file.path) ? !validAssociation : registrations.length !== 1 && !validAssociation) {
        file.errors.push({ code: "unverified-project" });
      }
    } catch { file.errors.push({ code: "unverified-project" }); }
  }
  // Old box cutovers can precede folder associations. Their fenced source and
  // published copy still identify the original project's child transcripts.
  const cutoverOrigins = new Map<FileEntry, FileEntry>();
  for (const source of fileList) {
    if (source.scope !== "worktree" || !source.project || !source.projectIdentity || !retired(source)) continue;
    const link = catalog?.tables.roam_store_links?.rows.find(row => row.store_key === source.inventory?.storeKey);
    const target = fileList.find(file => file.path === link?.file);
    if (!target || target.project || (catalog?.tables.roam_folder_associations?.rows ?? []).some(folder =>
      folder.path === source.project && folder.worktree_key !== source.inventory?.storeKey)) continue;
    const registration = catalog?.tables.projects?.rows.filter(row => row.project_key === source.project && row.db_path === source.path) ?? [];
    if (registration.length !== 1) continue;
    target.project = source.project;
    target.projectIdentity = { ...source.projectIdentity };
    const { digest: _digest, ...observed } = target.inventory!;
    const withProject = { ...observed, nativeProject: source.project };
    target.inventory = { ...withProject, digest: hash(canonicalScopedJson(withProject)) };
    cutoverOrigins.set(target, source);
  }
  markAliases();

  const roamingDirectory = machineDirectory(join(sources.globalRoot, "roam"));
  if (roamingDirectory.kind === "refused") errors.push({ code: "machine-directory-unreadable", path: roamingDirectory.path });
  const configuration: ManifestPart["configuration"] = [];
  const aliases = new Map<string, string>();
  const observeAlias = (alias: unknown, machine: unknown, path: string) => {
    if (!text(alias) || !isRoamUuid(machine)) { errors.push({ code: "invalid-peer", path }); return; }
    const normalized = alias.toLowerCase(), prior = aliases.get(normalized);
    if (prior && prior !== machine) errors.push({ code: "alias-conflict", path });
    aliases.set(normalized, machine);
  };
  for (const path of [join(sources.globalRoot, "roam", "machine.json"), join(sources.globalRoot, "roam", "config.json")]) {
    let bytes: Buffer;
    try { bytes = readBounded(path, JSON_LIMIT, true); }
    catch (error) {
      const problem = issue(path, error);
      configuration.push({ path, kind: problem.code === "missing" ? "missing" : "refused" });
      if (problem.code !== "missing") errors.push(problem);
      continue;
    }
    let decoded = false;
    try {
      const data = json(bytes); decoded = true;
      if (!record(data)) throw new Error("Invalid configuration");
      if (path.endsWith(`${sep}machine.json`)) {
        if (!isRoamUuid(data.machineId) || Object.keys(data).length !== 1) throw new Error("Invalid machine identity");
        configuration.push({ path, kind: "present", sha256: hash(bytes), facts: { machineId: data.machineId } });
        if (data.machineId !== sources.machine) errors.push({ code: "machine-mismatch", path });
      } else {
        if (Array.isArray(data.peers)) for (const peer of data.peers) {
          if (record(peer)) observeAlias(peer.alias, peer.machineId, path);
        }
        const parsed = parseConfig(withoutWorkspaceLimit(data));
        const routes = parsed.intercom.routes.map(route => {
          observeAlias(route.peer.alias, route.peer.machineId, path);
          return { kind: route.kind, peer: { machineId: route.peer.machineId },
            ...(route.kind === "relay" ? { via: route.via } : {}) };
        });
        configuration.push({ path, kind: "present", sha256: hash(bytes), facts: {
          machineId: parsed.machineId, hubMachineId: parsed.hubMachineId, role: parsed.role,
          peers: parsed.peers.map(peer => ({ machineId: peer.machineId })), intercom: { routes },
        } });
        if (parsed.machineId !== sources.machine) errors.push({ code: "machine-mismatch", path });
      }
    } catch {
      configuration.push({ path, kind: decoded ? "present" : "refused", sha256: hash(bytes) });
      errors.push({ code: path.endsWith(`${sep}machine.json`) ? "invalid-machine-identity" : "invalid-config", path });
    }
  }
  const routePath = join(sources.globalRoot, "roam", "intercom-v0.json");
  let routeBytes: Buffer | undefined;
  try { routeBytes = readBounded(routePath, JSON_LIMIT, true); }
  catch (error) {
    const problem = issue(routePath, error);
    configuration.push({ path: routePath, kind: problem.code === "missing" ? "missing" : "refused" });
    if (problem.code !== "missing") errors.push({ ...problem, code: "routes-unavailable" });
  }
  let routeDecoded = false;
  if (routeBytes) try {
    const data = json(routeBytes); routeDecoded = true;
    if (!record(data) || (data.version !== 1 && data.version !== 2) || !Array.isArray(data.sendTo) || !Array.isArray(data.acceptFrom) ||
        data.sendTo.length > ENTRY_LIMIT || data.acceptFrom.length > ENTRY_LIMIT) throw new Error("Invalid routes");
    keys(data, ["version", "sendTo", "acceptFrom", ...(data.version === 2 ? ["relays", "linkTo"] : [])]);
    const routePeer = (peer: unknown) => {
      if (!record(peer) || !text(peer.alias) || !isRoamUuid(peer.machineId)) throw new Error("Invalid route peer");
      observeAlias(peer.alias, peer.machineId, routePath);
      return { machineId: peer.machineId };
    };
    const sendTo = data.sendTo.map(routePeer), acceptFrom = data.acceptFrom.map(routePeer);
    for (const name of ["relays", "linkTo"]) if (data[name] !== undefined &&
        (!Array.isArray(data[name]) || (data[name] as unknown[]).length > ENTRY_LIMIT || !(data[name] as unknown[]).every(isRoamUuid))) throw new Error("Invalid route list");
    configuration.push({ path: routePath, kind: "present", sha256: hash(routeBytes), facts: { sendTo, acceptFrom,
      relays: data.relays ?? [], linkTo: data.linkTo ?? [] } });
  } catch {
    configuration.push({ path: routePath, kind: routeDecoded ? "present" : "refused", sha256: hash(routeBytes) });
    errors.push({ code: "routes-unavailable", path: routePath });
  }
  const journalPath = join(sources.globalRoot, "roam", "journal.db");
  let journal: ManifestPart["journal"] = null, journalMissing = false;
  try {
    const snapshot = retain(journalPath);
    if (format === 2) {
      const locationIds = [...new Set((catalog?.tables.roam_locations?.rows ?? [])
        .filter(row => text(row.session_id) && row.file != null).map(row => row.session_id as string))].sort(order);
      if (locationIds.length > ENTRY_LIMIT) throw new Error("Evidence journal location scope exceeds limit");
      // Compact journal rows have their own budget; the final canonical part
      // is checked separately, without charging project estimates a second time.
      const captured = journalSnapshot(snapshot, locationIds, EVIDENCE_PART_LIMIT, journalPath);
      journal = { path: journalPath, sha256: snapshot.sha256, tables: captured.tables, projection: captured.projection };
      errors.push(...captured.issues);
    } else {
      const captured = snapshotTables(snapshot, undefined, EVIDENCE_PART_LIMIT - evidenceBytes);
      evidenceBytes += captured.size;
      journal = { path: journalPath, sha256: snapshot.sha256, tables: captured.tables };
    }
  }
  catch (error) {
    const problem = issue(journalPath, error); journalMissing = problem.code === "missing";
    if (!journalMissing) errors.push({ ...problem, code: "journal-unavailable",
      ...(format === 1 && problem.code === "evidence-limit"
        ? { detail: `${problem.detail} Collect with --format 2 for large histories.` } : {}) });
  }
  if (configuration.some(item => item.path.endsWith(`${sep}config.json`) && item.kind === "present")) {
    if (journalMissing) errors.push({ code: "journal-missing", path: journalPath });
    if (configuration.some(item => item.path.endsWith(`${sep}machine.json`) && item.kind === "missing")) errors.push({ code: "machine-identity-missing" });
  }
  for (const row of journal?.tables.roam_peer_reservations?.rows ?? []) observeAlias(row.alias_key, row.machine_id, journalPath);
  const config = configuration.find(item => item.path === join(sources.globalRoot, "roam", "config.json"))?.facts;
  for (const row of journal?.tables.roam_operations?.rows ?? []) {
    // A box never writes the hub result. Defer only its participant rows to the cohort proof below.
    if (record(config) && config.role === "box" && config.machineId === sources.machine &&
        isBoxParticipant(row, sources.machine, config.hubMachineId)) continue;
    if (row.result_json === null || !Object.hasOwn(row, "result_json") || format === 2 &&
        typeof row.result_json === "string" && (() => { try { return parseJournalJson(row.result_json) === null; } catch { return false; } })()) errors.push({ code: "pending-operation", path: journalPath,
      ...(text(row.operation_id) ? { detail: row.operation_id } : {}) });
  }
  for (const row of journal?.tables.freeze_journal?.rows ?? []) {
    if (row.state !== "complete" && row.state !== "aborted") errors.push({ code: "pending-freeze", path: journalPath,
      ...(text(row.session_id) ? { detail: row.session_id } : {}) });
  }
  for (const [table, contents] of Object.entries(format === 1 ? journal?.tables ?? {} : {})) {
    for (const row of contents?.rows ?? []) for (const [column, data] of Object.entries(row)) {
      if (!column.endsWith("_json") || data === null) continue;
      try {
        if (typeof data !== "string") throw new Error("Invalid JSON");
        parseJournalJson(data);
      } catch { errors.push({ code: "journal-invalid-json", path: journalPath, detail: `${table}.${column}` }); }
    }
  }
  // A saved local placement may be outside Pi's normal sessions layout.
  const placedFiles: string[] = [];
  for (const row of catalog?.tables.roam_cursors?.rows ?? []) {
    const prefix = "spider-local:relocate-managed:";
    if (row.peer_machine !== "" || typeof row.peer_stream !== "string" || !row.peer_stream.startsWith(prefix)) continue;
    try {
      const parsed = json(Buffer.from(row.peer_stream.slice(prefix.length), "utf8"));
      if (!Array.isArray(parsed) || parsed.length !== 2) continue;
      const placement = parsePlacement(parsed[1]);
      if (placement.machineId === sources.machine && placement.historyMachine === sources.machine) placedFiles.push(placement.file);
    } catch { /* The placement check below reports malformed evidence. */ }
  }
  const headerErrors: Issue[] = [];
  const discovery = transcriptHeaders(sources.transcriptRoots, placedFiles, headerErrors, transcriptLimit);
  const headers = discovery.headers;
  errors.push(...headerErrors);
  const managed = new Map<string, ReturnType<typeof parsePlacement>>();
  for (const row of catalog?.tables.roam_cursors?.rows ?? []) {
    const prefix = "spider-local:relocate-managed:";
    if (row.peer_machine !== "" || typeof row.peer_stream !== "string" || !row.peer_stream.startsWith(prefix)) continue;
    try {
      const parsed = json(Buffer.from(row.peer_stream.slice(prefix.length), "utf8"));
      if (!Array.isArray(parsed) || parsed.length !== 2 || !text(parsed[0])) throw new Error("Invalid placement");
      const placement = parsePlacement(parsed[1]);
      if (placement.sessionId !== parsed[0] || managed.has(parsed[0])) throw new Error("Conflicting placement");
      managed.set(parsed[0], placement);
      if (placement.machineId !== sources.machine) { errors.push({ code: "foreign-placement", detail: parsed[0] }); continue; }
      if (placement.historyMachine !== sources.machine) continue;
      if (!sources.transcriptRoots.some(root => inside(root, placement.file))) {
        errors.push({ code: "unlisted-placement", path: placement.file, detail: parsed[0] });
      } else if (!headers.some(item => item.path === placement.file) && !discovery.defects.some(item => item.path === placement.file)) {
        errors.push({ code: "placement-header-unavailable", path: placement.file, detail: parsed[0] });
      }
    } catch { errors.push({ code: "invalid-placement" }); }
  }
  const projectPaths = new Set([...(catalog?.tables.projects?.rows ?? []).map(row => row.project_key),
    ...(catalog?.tables.roam_folder_associations?.rows ?? []).map(row => row.path),
    ...(catalog?.tables.roam_workspace_maps?.rows ?? []).map(row => row.path)]);
  for (const row of catalog?.tables.session_bindings?.rows ?? []) {
    if (!text(row.session_id) || !absolute(row.worktree_root) || !projectPaths.has(row.worktree_root)) {
      errors.push({ code: "unverified-session-binding", ...(text(row.session_id) ? { detail: row.session_id } : {}) });
    }
  }
  // A box also seeds ordinary local Pi sessions, without a managed launch.
  // Accept that origin only when the cold evidence excludes a prior move; this
  // does not establish a home or grant migration authority.
  const localOrigin = (row: Record<string, unknown>): boolean => {
    if (!catalog || !journal || !text(row.session_id) || !absolute(row.file) || !absolute(row.cwd) || row.home_json !== null ||
        typeof row.stores_json !== "string") return false;
    const id = row.session_id;
    const requiredCatalog = ["session_homes", "roam_home_actions", "roam_cursors"];
    const requiredJournal = ["roam_operations", "roam_operation_actions", "roam_journal_sweep", "freeze_journal", "freeze_store_rosters"];
    if (requiredCatalog.some(name => !catalog!.tables[name]) || requiredJournal.some(name => !journal!.tables[name])) return false;
    // Pruning removes completed operations, not homes, freeze records or store state.
    // Those independent checks below must still rule out a move for this session.
    if (catalog.tables.session_homes!.rows.some(home => home.session_id === id) ||
        catalog.tables.roam_home_actions!.rows.some(action => action.session_id === id)) return false;
    const globalFile = fileList.find(file => file.path === global && file.kind === "present");
    const changes = globalFile?.inventory?.tables.roam_changes, versions = globalFile?.inventory?.tables.roam_versions;
    if (globalFile?.scope !== "global" || globalFile.errors.length || globalFile.inventory?.machine !== sources.machine ||
        globalFile.inventory.storeKey !== "global" || !changes || !versions || [changes, versions].some(table => table.rows.some(change =>
      change.entity === "session_homes" && change.row_key === id))) return false;
    // Any saved session-specific local state other than a matching local-origin
    // record is evidence to inspect, not proof of an untouched local launch.
    for (const cursor of catalog.tables.roam_cursors!.rows) {
      if (cursor.peer_machine !== "" || typeof cursor.peer_stream !== "string" || !cursor.peer_stream.includes(id)) continue;
      const prefix = "spider-local:participant-origin:";
      if (!cursor.peer_stream.startsWith(prefix)) return false;
      try {
        const value = json(Buffer.from(cursor.peer_stream.slice(prefix.length), "utf8"));
        if (!Array.isArray(value) || value.length !== 2 || value[0] !== id || !record(value[1]) ||
            value[1].kind !== "box-local" || value[1].machineId !== sources.machine || value[1].epoch !== 1 ||
            value[1].file !== row.file || value[1].cwd !== row.cwd) return false;
      } catch { return false; }
    }
    // A freeze is retained after completion; an operation or other journal
    // record mentioning the session is also a reason not to infer no move.
    if (format === 2 ? !journal.projection || !journal.projection.locationIds.includes(id) || journal.projection.mentioned.includes(id) :
        Object.values(journal.tables).some(table => table?.rows.some(entry => canonicalScopedJson(entry).includes(id))) ) return false;
    const nativePath = (file: string) => sources.transcriptRoots.some(root => {
      if (basename(root) !== "sessions" || !inside(root, file)) return false;
      const parts = relative(root, file).split(sep), suffix = `_${id}.jsonl`;
      return parts.length === 2 && parts[1].endsWith(suffix) &&
        /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/.test(parts[1].slice(0, -suffix.length));
    });
    const matches = headers.filter(header => nativePath(header.path));
    // Defective session evidence is deferred to replay, never used to prove a root.
    const deferred = matches.some(header => header.defect) || discovery.defects.some(item => nativePath(item.path));
    if (!nativePath(row.file) || !deferred && (matches.length !== 1 || matches[0].id !== id || matches[0].path !== row.file ||
        matches[0].cwd !== row.cwd || matches[0].version !== 3)) return false;
    let keys: ReturnType<typeof parseLocationStores>;
    try { keys = parseLocationStores(json(Buffer.from(row.stores_json, "utf8"))); } catch { return false; }
    const worktrees = fileList.filter(file => (file.scope === "worktree" || file.scope === "unknown") && !retired(file));
    if (worktrees.some(file => file.scope !== "worktree" || file.kind !== "present" || !file.inventory ||
        !file.inventory.tables.sessions || !file.inventory.tables.roam_sessions)) return false;
    const owners = worktrees.flatMap(file => (file.inventory!.tables.sessions!.rows.filter(session => session.id === id)).map(session => ({ file, session })));
    if (owners.length !== 1) return false;
    const { file, session } = owners[0], inventory = file.inventory!;
    if (inventory.machine !== sources.machine || session.origin_machine !== sources.machine || session.parent_session_id !== null || !inventory.storeKey ||
        !keys.some(key => key === inventory.storeKey) || keys.filter(key => key.startsWith("worktree:")).length !== 1 ||
        !file.project || !file.projectIdentity || file.projectIdentity.path !== file.project ||
        file.errors.some(error => ["unverified-project", "conflicting-project", "conflicting-scope", "key-mismatch", "machine-mismatch",
          "link-identity-mismatch", "private-name-mismatch", "alias-different-identity", "duplicate-instance"].includes(error.code))) return false;
    const registration = catalog.tables.projects?.rows.some(project => project.db_path === (cutoverOrigins.get(file)?.path ?? file.path) &&
      project.project_key === file.project && (project.project_key === row.cwd || project.real_path === row.cwd));
    const association = catalog.tables.roam_folder_associations?.rows.some(folder => folder.path === file.project && folder.path === row.cwd &&
      folder.worktree_key === inventory.storeKey && typeof folder.dev === "string" && typeof folder.ino === "string" &&
      matchesSavedInodeAtSamePath({ dev: folder.dev, ino: folder.ino }, file.projectIdentity!));
    if (!registration && !association) return false;
    const states = worktrees.flatMap(work => work.inventory!.tables.roam_sessions!.rows.filter(state => state.session_id === id));
    return states.length === 1 && states[0].epoch === 1 && states[0].state === "active" && states[0].move_id === null && states[0].freeze_seq === null;
  };
  for (const row of catalog?.tables.roam_locations?.rows ?? []) {
    if (!text(row.session_id) || row.file === null) continue;
    if (!absolute(row.file)) { errors.push({ code: "invalid-location", detail: row.session_id }); continue; }
    if (!managed.has(row.session_id) && !localOrigin(row)) errors.push({ code: "location-origin-unproved", path: row.file, detail: row.session_id });
  }

  const childBindings: ChildBinding[] = [];
  const open = new Map<string, Db>();
  const worktrees = fileList.filter(file => file.kind === "present" && file.scope === "worktree" && file.project && snapshots.has(file.path) && !retired(file));
  const dispatches = fileList.filter(file => file.kind === "present" && file.scope === "worktree" && !retired(file) &&
    (!!file.inventory?.tables.runs?.rows.length || !!file.inventory?.tables.run_events?.rows.some(row => row.type === "child_transcript")));
  const incompleteStores = fileList.some(file => !retired(file) && (file.scope === "worktree" || file.scope === "unknown") &&
    (file.kind !== "present" || !file.project || file.errors.some(error => ["unverified-project", "conflicting-project", "conflicting-scope",
      "key-mismatch", "machine-mismatch", "link-identity-mismatch", "private-name-mismatch", "alias-different-identity", "duplicate-instance"].includes(error.code))));
  try {
    const stores = (incompleteStores ? [] : worktrees).flatMap(file => {
      const db = sqliteWrapper(snapshots.get(file.path)!, file.path); open.set(file.path, db);
      const cwds = new Set([file.project!]);
      for (const row of catalog?.tables.projects?.rows ?? []) {
        const registeredFile = cutoverOrigins.get(file)?.path ?? file.path;
        if (row.db_path !== registeredFile || row.project_key !== file.project || !absolute(row.real_path) || !inside(file.project!, row.real_path)) continue;
        try { assertDirectory(row.real_path); cwds.add(row.real_path); } catch { file.errors.push({ code: "unverified-project" }); }
      }
      return [...cwds].sort(order).map(cwd => ({ store: file.inventory?.storeKey ?? file.path, cwd, db }));
    });
    for (const file of dispatches) {
      if (incompleteStores) { file.errors.push({ code: "child-evidence", detail: "Origin worktree or project binding is incomplete" }); continue; }
      try { childBindings.push(...collectChildBindings(open.get(file.path)!, { machine: sources.machine,
        dispatchStore: file.inventory?.storeKey ?? file.path, transcriptRoots: sources.transcriptRoots, stores, remote: [] }, { format, evidenceBudget: true })); }
      catch (error) { file.errors.push({ code: "child-evidence", detail: error instanceof Error ? error.message : "Child evidence unavailable" }); }
    }
  } finally { for (const db of open.values()) db.close(); }
  childBindings.sort((a, b) => order(canonicalScopedJson(a), canonicalScopedJson(b)));

  // Repeat the cold file observation after all other evidence has been gathered.
  for (const file of fileList) if (file.kind === "present" && file.inventory && file.scope !== "unknown") {
    try {
      const recovered = recoveredBytes.get(file.path);
      if (recovered !== undefined) {
        if (copyDatabase(file.path).sha256 !== recovered) throw new Error("Changed recovered source");
      } else {
        const again = inspectLegacyFile(file.path, file.scope, { scratchRoot: scratch, format, evidenceBudget: true, ...(file.project ? { nativeProject: file.project } : {}) });
        if (again.kind !== "present" || canonicalScopedJson(again.inventory) !== canonicalScopedJson(file.inventory)) throw new Error("Changed source");
      }
    } catch { throw new Error(`Source changed during collection: ${file.path}`); }
  }
  for (const file of fileList) {
    if (file.kind === "missing" && !missing(file.path)) throw new Error("Missing source appeared during collection");
    if (file.projectIdentity) {
      assertDirectory(file.projectIdentity.path);
      const stat = lstatSync(file.projectIdentity.path, { bigint: true });
      if (String(stat.dev) !== file.projectIdentity.dev || String(stat.ino) !== file.projectIdentity.ino) throw new Error("Project identity changed during collection");
    }
  }
  if (catalog && copyDatabase(global).sha256 !== (recoveredBytes.get(global) ?? catalog.sha256)) throw new Error("Catalog changed during collection");
  if (journal && copyDatabase(journalPath).sha256 !== journal.sha256) throw new Error("Journal changed during collection");
  if (journalMissing && !missing(journalPath)) throw new Error("Journal appeared during collection");
  try {
    const again = entries(privateDir);
    if (privateProblem || canonicalScopedJson(again) !== canonicalScopedJson(privateNames)) throw new Error("Private stores changed during collection");
  } catch (error) {
    if (!privateProblem || canonicalScopedJson(issue(privateDir, error)) !== canonicalScopedJson(privateProblem)) throw new Error("Private stores changed during collection");
  }
  for (const config of configuration) {
    if (config.kind === "present" && hash(readBounded(config.path, JSON_LIMIT, true)) !== config.sha256) throw new Error("Configuration changed during collection");
    if (config.kind === "missing" && !missing(config.path)) throw new Error("Configuration appeared during collection");
  }
  if (canonicalScopedJson(machineDirectory(roamingDirectory.path)) !== canonicalScopedJson(roamingDirectory)) {
    throw new Error("Machine directory changed during collection");
  }
  const recheckedHeaderErrors: Issue[] = [];
  const rechecked = transcriptHeaders(sources.transcriptRoots, placedFiles, recheckedHeaderErrors, transcriptLimit);
  if (canonicalScopedJson(headers) !== canonicalScopedJson(rechecked.headers) ||
      canonicalScopedJson(discovery.defects) !== canonicalScopedJson(rechecked.defects) ||
      canonicalScopedJson(headerErrors) !== canonicalScopedJson(recheckedHeaderErrors)) throw new Error("Transcript tree changed during collection");
  for (const file of fileList) file.errors.sort((a, b) => order(canonicalScopedJson(a), canonicalScopedJson(b)));
  errors.sort((a, b) => order(canonicalScopedJson(a), canonicalScopedJson(b)));
  const part: ManifestPart = { version: format, cohort: options.cohort, machine: sources.machine, sources, files: fileList, catalog, journal,
    machineDirectory: roamingDirectory, configuration, headers, childBindings, errors,
    transcriptDefects: discovery.defects, transcriptDiscovery: { skippedNonSessions: discovery.skippedNonSessions } };
  if (format === 2) assertEvidenceBudget(part);
  return part;
  } finally { rmSync(snapshotDir, { recursive: true, force: true }); }
}

/** Parse and publish one private part. The output is an exclusive atomic link. */
export function collectToFile(cohort: string, sourceFile: string, output: string, format: 1 | 2 = 1): { sha256: string; files: number; holds: number } {
  pathValue(sourceFile); pathValue(output); assertDirectory(dirname(output));
  const input = readBounded(sourceFile, JSON_LIMIT, true), sources = parseSourceList(json(input));
  const scratch = dirname(sourceFile);
  let part: ManifestPart;
  try { part = collectOffline(sources, { cohort, scratchRoot: scratch, format }); }
  catch (error) {
    if (error instanceof EvidenceSizeLimitError) throw new Error(`${error.message}: ${output}`, { cause: error });
    throw error;
  }
  const sourceRoots = [sources.globalRoot, ...sources.transcriptRoots, ...sources.projects.map(p => p.project), ...sources.repos.map(p => p.project),
    ...sources.additional.flatMap(p => p.project ? [p.project] : []), ...part.files.map(f => dirname(f.path))];
  if (sourceRoots.some(root => inside(root, output) || inside(root, dirname(output)))) throw new Error("Output must be outside every source directory");
  if (hash(readBounded(sourceFile, JSON_LIMIT, true)) !== hash(input)) throw new Error("Source list changed during collection");
  const body = Buffer.from(`${canonicalScopedJson(part)}\n`, "utf8");
  const directory = mkdtempSync(join(dirname(output), ".spider-collection-"));
  const temporary = join(directory, "part");
  try {
    writeFileSync(temporary, body, { flag: "wx", mode: 0o600 });
    linkSync(temporary, output);
    unlinkSync(temporary);
  } finally { rmSync(directory, { recursive: true, force: true }); }
  return { sha256: hash(body), files: part.files.length, holds: part.errors.length + part.files.reduce((n, file) => n + file.errors.length, 0) };
}


const digestText = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
function shape(value: unknown, required: readonly string[], optional: readonly string[] = []): asserts value is Record<string, unknown> {
  if (!record(value) || required.some(key => !Object.hasOwn(value, key)) ||
      Object.keys(value).some(key => !required.includes(key) && !optional.includes(key))) throw new Error("Invalid evidence fields");
}
function list(value: unknown): asserts value is unknown[] {
  if (!Array.isArray(value) || value.length > ENTRY_LIMIT) throw new Error("Invalid evidence list");
}
function strings(value: unknown): asserts value is string[] {
  list(value);
  if (!value.every(text) || new Set(value).size !== value.length) throw new Error("Invalid or duplicate evidence values");
}
function checkIssue(value: unknown): void {
  shape(value, ["code"], ["path", "detail"]);
  if (!text(value.code) || value.path !== undefined && !absolute(value.path) || value.detail !== undefined && !text(value.detail)) {
    throw new Error("Invalid collector issue");
  }
}
function checkTables(value: unknown, compactEvents = false): void {
  if (!record(value) || Object.keys(value).length > ENTRY_LIMIT) throw new Error("Invalid evidence tables");
  if (compactEvents) {
    const table = value.run_events;
    if (!isEventTable(table) || table.projection.owners?.some(pair => !pair.every(text))) {
      throw new Error("Invalid event projection");
    }
    strings(table.columns);
  }
  for (const [name, table] of Object.entries(value)) {
    if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name)) throw new Error("Invalid evidence table name");
    if (table === null || compactEvents && name === "run_events") continue;
    shape(table, ["columns", "rows"]); strings(table.columns);
    if (!Array.isArray(table.rows) || table.rows.length > ROW_LIMIT) throw new Error("Evidence table exceeds limit");
    const columns = table.columns;
    for (const row of table.rows) {
      if (!record(row) || Object.keys(row).length !== columns.length ||
          columns.some(column => !Object.hasOwn(row, column))) throw new Error("Invalid evidence row");
    }
  }
}
export class UnsupportedConversationMetadataError extends Error {
  constructor() { super("Unsupported conversation metadata layout"); }
}
let conversationMetaSchema: string | undefined;
function expectedConversationMetaSchema(): string {
  if (conversationMetaSchema === undefined) {
    const template = openSqliteRaw(":memory:");
    try {
      template.exec(CONVERSATIONS_SCHEMA);
      conversationMetaSchema = (template.prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name='conversation_meta'")
        .get() as { sql: string }).sql;
    } finally { template.close(); }
  }
  return conversationMetaSchema;
}
function checkInventory(value: unknown, path: string, scope: string, format: 1 | 2): asserts value is LegacyInventory {
  shape(value, ["version", "scope", "file", "machine", "stream", "storeKey", "nativeProject", "head", "digest", "schema", "tables"]);
  if (!Number.isSafeInteger(value.version) || Number(value.version) < 0 || Number(value.version) > 14 || value.scope !== scope ||
      !(value.machine === null || isRoamUuid(value.machine)) || !(value.stream === null || isRoamUuid(value.stream)) ||
      !(value.storeKey === null || text(value.storeKey)) || !(value.nativeProject === null || absolute(value.nativeProject)) ||
      !(value.head === null || Number.isSafeInteger(value.head) && Number(value.head) >= 0) || !digestText(value.digest)) {
    throw new Error("Invalid legacy inventory");
  }
  shape(value.file, ["path", "dev", "ino", "birthtimeNs", "instance", "sha256"]);
  if (value.file.path !== path || typeof value.file.dev !== "string" || !/^\d+$/.test(value.file.dev) ||
      typeof value.file.ino !== "string" || !/^[1-9]\d*$/.test(value.file.ino) ||
      !(value.file.birthtimeNs === null || typeof value.file.birthtimeNs === "string" && /^\d+$/.test(value.file.birthtimeNs)) ||
      !digestText(value.file.instance) || !digestText(value.file.sha256)) throw new Error("Invalid file identity");
  const fields = [value.file.path, value.file.dev, value.file.ino];
  if (value.file.birthtimeNs !== null) fields.push(value.file.birthtimeNs);
  if (hash(JSON.stringify(fields)) !== value.file.instance) throw new Error("File identity digest mismatch");
  list(value.schema);
  for (const row of value.schema) {
    shape(row, ["type", "name", "tbl_name", "sql"]);
    if (!text(row.type) || !text(row.name) || !text(row.tbl_name) || !(row.sql === null || typeof row.sql === "string")) throw new Error("Invalid schema evidence");
  }
  if (scope === "repo") {
    const metadata = value.schema.filter(record).filter(row => row.type === "table" && typeof row.name === "string" && row.name.toLowerCase() === "conversation_meta");
    if (metadata.length && (metadata.length !== 1 || metadata[0].sql !== expectedConversationMetaSchema())) {
      throw new UnsupportedConversationMetadataError();
    }
  }
  checkTables(value.tables, format === 2 && scope === "worktree" && value.version === 14);
  const { digest, ...body } = value;
  if (hash(canonicalScopedJson(body)) !== digest) throw new Error("Inventory digest mismatch");
}
function checkSnapshot(value: unknown): asserts value is ManifestPart["catalog"] {
  if (value === null) return;
  shape(value, ["path", "sha256", "tables"]);
  if (!absolute(value.path) || !digestText(value.sha256)) throw new Error("Invalid database evidence");
  checkTables(value.tables);
}
function checkJournal(value: unknown, catalog: ManifestPart["catalog"], format: 1 | 2, issues: unknown[], machine: string,
  configuration: unknown): asserts value is ManifestPart["journal"] {
  if (value === null) return;
  if (format === 1) { checkSnapshot(value); return; }
  shape(value, ["path", "sha256", "tables", "projection"]);
  if (!absolute(value.path) || !digestText(value.sha256)) throw new Error("Invalid journal evidence");
  checkTables(value.tables);
  const p = value.projection;
  shape(p, ["kind", "operations", "actions", "locationIds", "mentioned"]);
  if (p.kind !== "moves-v1") throw new Error("Invalid journal projection");
  shape(p.operations, ["total", "omittedComplete"]); shape(p.actions, ["total", "omitted"]);
  const count = (n: unknown) => Number.isSafeInteger(n) && Number(n) >= 0 && Number(n) <= ROW_LIMIT;
  if (![p.operations.total, p.operations.omittedComplete, p.actions.total, p.actions.omitted].every(count)) throw new Error("Invalid journal counts");
  strings(p.locationIds); strings(p.mentioned);
  const sorted = (ids: string[]) => ids.every((id, i) => !i || order(ids[i - 1], id) < 0);
  const scope = new Set(p.locationIds), hits = new Set(p.mentioned);
  if (!sorted(p.locationIds) || !sorted(p.mentioned) || p.mentioned.some(id => !scope.has(id))) {
    throw new Error("Invalid journal mention scope");
  }
  const expected = [...new Set((catalog?.tables.roam_locations?.rows ?? []).filter(row => text(row.session_id) && row.file != null)
    .map(row => row.session_id as string))].sort(order);
  if (canonicalScopedJson(expected) !== canonicalScopedJson(p.locationIds)) throw new Error("Journal scope differs from catalog");
  const tables = value.tables as Tables;
  const ops = tables.roam_operations?.rows ?? [], actions = tables.roam_operation_actions?.rows ?? [];
  if (!tables.roam_operations && p.operations.total !== 0 || !tables.roam_operation_actions && p.actions.total !== 0 ||
      ops.length + Number(p.operations.omittedComplete) !== p.operations.total ||
      actions.length + Number(p.actions.omitted) !== p.actions.total) throw new Error("Invalid journal totals");
  const move = (row: Record<string, unknown>) => typeof row.operation_id === "string" && row.operation_id.startsWith("v0-") && isRoamUuid(row.operation_id.slice(3));
  const config = Array.isArray(configuration) ? configuration.find(item => record(item) && typeof item.path === "string" && item.path.endsWith(`${sep}config.json`)) : undefined;
  const facts = record(config) && record(config.facts) ? config.facts : undefined;
  const hasIssue = (code: string, detail?: string) => issues.some(issue => record(issue) && issue.code === code && issue.path === value.path &&
    (detail === undefined || issue.detail === detail));
  for (const row of ops) {
    let complete = false, parsedNull = row.result_json == null;
    if (typeof row.result_json === "string") {
      try { parsedNull = parseJournalJson(row.result_json) === null; complete = !parsedNull; } catch { /* Invalid JSON must carry an issue below. */ }
    }
    if (!move(row) && complete) throw new Error("Unexpected completed journal row");
    const deferred = facts?.role === "box" && facts.machineId === machine && isBoxParticipant(row, machine, facts.hubMachineId);
    if (parsedNull && !deferred && !hasIssue("pending-operation", text(row.operation_id) ? row.operation_id : undefined)) {
      throw new Error("Missing pending-operation hold");
    }
  }
  if (actions.some(row => !move(row))) throw new Error("Unexpected non-move action");
  for (const row of tables.freeze_journal?.rows ?? []) if (row.state !== "complete" && row.state !== "aborted" &&
      !hasIssue("pending-freeze", text(row.session_id) ? row.session_id : undefined)) throw new Error("Missing pending-freeze hold");
  for (const [tableName, table] of Object.entries(tables)) for (const row of table?.rows ?? []) for (const [column, data] of Object.entries(row)) {
    if (!column.endsWith("_json") || data === null) continue;
    try { if (typeof data !== "string") throw new Error("Invalid JSON"); parseJournalJson(data); }
    catch { if (!hasIssue("journal-invalid-json", `${tableName}.${column}`)) throw new Error("Missing invalid journal JSON hold"); }
  }
  // Retained rows must not contradict a claimed absence. Hits in omitted rows
  // are origin-attested and checked again by local collection before writing.
  for (const table of Object.values(tables)) {
    let previous: string | undefined;
    for (const row of table?.rows ?? []) {
      const encoded = canonicalScopedJson(row);
      if (previous !== undefined && order(previous, encoded) > 0) throw new Error("Unsorted journal rows");
      if (p.locationIds.some(id => encoded.includes(id) && !hits.has(id))) throw new Error("Missing journal mention");
      previous = encoded;
    }
  }
}
function checkConfigFacts(value: unknown, file: "machine" | "config" | "route"): void {
  try {
    const peer = (input: unknown) => {
      shape(input, ["machineId"]);
      if (!isRoamUuid(input.machineId)) throw new Error("Invalid peer identity");
    };
    const peers = (input: unknown) => { list(input); for (const item of input) peer(item); };
    if (file === "machine") {
      shape(value, ["machineId"]);
      if (!isRoamUuid(value.machineId)) throw new Error("Invalid machine identity");
      return;
    }
    if (file === "route") {
      shape(value, ["sendTo", "acceptFrom", "relays", "linkTo"]);
      peers(value.sendTo); peers(value.acceptFrom);
      list(value.relays); list(value.linkTo);
      if (![...value.relays, ...value.linkTo].every(isRoamUuid)) throw new Error("Invalid route identity");
      return;
    }
    shape(value, ["machineId", "hubMachineId", "role", "peers", "intercom"]);
    if (!isRoamUuid(value.machineId) || !isRoamUuid(value.hubMachineId) ||
        !(value.role === "hub" && value.machineId === value.hubMachineId || value.role === "box" && value.machineId !== value.hubMachineId)) {
      throw new Error("Invalid identity facts");
    }
    peers(value.peers);
    shape(value.intercom, ["routes"]); list(value.intercom.routes);
    for (const route of value.intercom.routes) {
      shape(route, ["kind", "peer"], ["via"]); peer(route.peer);
      if (!(route.kind === "direct" && route.via === undefined || route.kind === "relay" && isRoamUuid(route.via))) {
        throw new Error("Invalid intercom route");
      }
    }
  } catch { throw new Error("Invalid configuration facts"); }
}
export function checkPart(value: unknown, cohort: string): asserts value is ManifestPart {
  shape(value, ["version", "cohort", "machine", "sources", "files", "catalog", "journal", "headers", "childBindings", "errors"],
    ["machineDirectory", "configuration", "transcriptDiscovery", "transcriptDefects"]);
  if (value.version !== 1 && value.version !== 2 || value.cohort !== cohort || !isRoamUuid(value.machine)) throw new Error("Invalid part identity");
  if (value.version === 2) assertEvidenceBudget(value);
  if (value.version === 2 && (value.machineDirectory === undefined || !Array.isArray(value.configuration) || value.configuration.length !== 3 ||
      !Array.isArray(value.headers) || value.headers.some(header => !record(header) || !digestText(header.contentSha256)))) {
    throw new Error("Incomplete compact source evidence");
  }
  const sources = parseSourceList(value.sources);
  if (sources.machine !== value.machine || canonicalScopedJson(sources) !== canonicalScopedJson(value.sources)) throw new Error("Invalid part sources");
  list(value.errors); value.errors.forEach(checkIssue);
  list(value.files);
  const paths = new Set<string>(), instances = new Set<string>();
  for (const file of value.files) {
    shape(file, ["path", "scope", "project", "origins", "expectedKeys", "kind", "errors"], ["inventory", "projectIdentity", "changeRefs", "cutoverDigest"]);
    if (!absolute(file.path) || paths.has(file.path) || !["global", "worktree", "repo", "unknown"].includes(String(file.scope)) ||
        !(file.project === null || absolute(file.project)) || !["present", "missing", "refused"].includes(String(file.kind))) throw new Error("Invalid or duplicate source file");
    paths.add(file.path); strings(file.origins); strings(file.expectedKeys); list(file.errors); file.errors.forEach(checkIssue);
    if (file.cutoverDigest !== undefined && (!digestText(file.cutoverDigest) || file.kind !== "present" || file.scope === "global")) {
      throw new Error("Invalid cutover comparison digest");
    }
    if (file.kind === "present") {
      if (!Object.hasOwn(file, "inventory") || file.scope === "unknown") throw new Error("Missing present inventory");
      checkInventory(file.inventory, file.path, String(file.scope), value.version as 1 | 2);
      if (instances.has(file.inventory.file.instance)) throw new Error("Duplicate file instance");
      instances.add(file.inventory.file.instance);
      if (!Array.isArray(file.changeRefs) || file.changeRefs.length > ROW_LIMIT) throw new Error("Invalid change references");
      const changes = file.inventory.tables.roam_changes?.rows ?? [];
      if (file.changeRefs.length !== changes.length) throw new Error("Missing change references");
      const seen = new Set<number>();
      for (const ref of file.changeRefs) {
        shape(ref, ["seq", "changeId", "row", "sha256"]);
        if (!Number.isSafeInteger(ref.row) || Number(ref.row) < 0 || Number(ref.row) >= changes.length || seen.has(Number(ref.row)) ||
            !Number.isSafeInteger(ref.seq) || !text(ref.changeId) || !digestText(ref.sha256)) throw new Error("Invalid change reference");
        seen.add(Number(ref.row));
        const row = changes[Number(ref.row)];
        if (row.seq !== ref.seq || row.change_id !== ref.changeId || hash(canonicalScopedJson(row)) !== ref.sha256) throw new Error("Change digest mismatch");
      }
    } else if (file.inventory !== undefined || file.changeRefs !== undefined) throw new Error("Unexpected refused inventory");
    if (value.version === 2 && file.kind !== "present" && file.errors.length === 0) throw new Error("Unexplained incomplete source");
    if (file.projectIdentity !== undefined) {
      shape(file.projectIdentity, ["path", "dev", "ino"]);
      if (file.projectIdentity.path !== file.project || typeof file.projectIdentity.dev !== "string" || !/^\d+$/.test(file.projectIdentity.dev) ||
          typeof file.projectIdentity.ino !== "string" || !/^[1-9]\d*$/.test(file.projectIdentity.ino)) throw new Error("Invalid project identity");
    }
  }
  checkSnapshot(value.catalog); checkJournal(value.journal, value.catalog, value.version as 1 | 2, value.errors, value.machine as string, value.configuration);
  if (value.catalog !== null && value.catalog.path !== join(sources.globalRoot, "spider.db")) throw new Error("Catalog path mismatch");
  if (value.journal !== null && value.journal.path !== join(sources.globalRoot, "roam", "journal.db")) throw new Error("Journal path mismatch");
  if (value.machineDirectory !== undefined) {
    const directory = value.machineDirectory;
    shape(directory, ["path", "kind"], ["entries", "sha256"]);
    if (directory.path !== join(sources.globalRoot, "roam") || !["present", "missing", "refused"].includes(String(directory.kind))) throw new Error("Invalid machine directory");
    if (directory.kind === "present") {
      strings(directory.entries);
      const names = directory.entries;
      if (!digestText(directory.sha256) || hash(canonicalScopedJson(names)) !== directory.sha256 ||
          names.some((name, index) => name === "." || name === ".." || name.includes(sep) || index > 0 && order(names[index - 1], name) >= 0)) {
        throw new Error("Machine directory digest mismatch");
      }
    } else if (directory.entries !== undefined || directory.sha256 !== undefined) throw new Error("Invalid machine directory evidence");
  }
  if (value.configuration !== undefined) {
    list(value.configuration);
    const expected = new Set(["machine.json", "config.json", "intercom-v0.json"].map(name => join(sources.globalRoot, "roam", name)));
    for (const config of value.configuration) {
      shape(config, ["path", "kind"], ["sha256", "facts"]);
      if (!absolute(config.path) || !expected.delete(config.path) || !["present", "missing", "refused"].includes(String(config.kind))) throw new Error("Invalid configuration evidence");
      if (config.kind === "present") {
        if (!digestText(config.sha256)) throw new Error("Invalid configuration digest");
        const name = basename(config.path), kind = name === "machine.json" ? "machine" : name === "config.json" ? "config" : "route";
        if (config.facts === undefined) {
          const code = kind === "machine" ? "invalid-machine-identity" : kind === "config" ? "invalid-config" : "routes-unavailable";
          if (!value.errors.some(issue => record(issue) && issue.path === config.path && issue.code === code)) throw new Error("Missing configuration facts");
        } else checkConfigFacts(config.facts, kind);
      } else if (config.facts !== undefined || config.sha256 !== undefined &&
          (config.kind !== "refused" || !digestText(config.sha256))) throw new Error("Invalid absent configuration");
    }
    // A prior collector may lack the route observation. The verifier holds it.
  }
  if (value.transcriptDiscovery !== undefined) {
    shape(value.transcriptDiscovery, ["skippedNonSessions"]);
    if (!Number.isSafeInteger(value.transcriptDiscovery.skippedNonSessions) || Number(value.transcriptDiscovery.skippedNonSessions) < 0) {
      throw new Error("Invalid transcript discovery count");
    }
  }
  if (!Array.isArray(value.headers) || value.headers.length > TRANSCRIPT_LIMIT) throw new Error("Invalid transcript evidence list");
  const headerPaths = new Set<string>();
  for (const header of value.headers) {
    shape(header, ["path", "id", "cwd", "version", "timestamp", "sha256"], ["contentSha256", "defect"]);
    if (!absolute(header.path) || headerPaths.has(header.path) || !text(header.id) || !absolute(header.cwd) ||
        !Number.isSafeInteger(header.version) || !text(header.timestamp) || !Number.isFinite(Date.parse(header.timestamp)) || !digestText(header.sha256) ||
        header.contentSha256 !== undefined && !digestText(header.contentSha256) || header.defect !== undefined && !text(header.defect) ||
        !sources.transcriptRoots.some(root => inside(root, header.path as string))) throw new Error("Invalid transcript evidence");
    headerPaths.add(header.path);
  }
  if (value.transcriptDefects !== undefined) {
    if (!Array.isArray(value.transcriptDefects) || value.transcriptDefects.length > TRANSCRIPT_LIMIT) throw new Error("Invalid transcript defect list");
    for (const defect of value.transcriptDefects) {
      shape(defect, ["path", "detail", "contentSha256"]);
      if (!absolute(defect.path) || headerPaths.has(defect.path) || !text(defect.detail) || !digestText(defect.contentSha256) ||
          !sources.transcriptRoots.some(root => inside(root, defect.path as string))) throw new Error("Invalid transcript defect");
      headerPaths.add(defect.path);
    }
  }
  list(value.childBindings);
  const bindingIds = new Set<string>();
  for (const binding of value.childBindings) {
    shape(binding, ["child", "parent", "run", "dispatchStore", "childStore", "origin", "headerDigest", "eventUuid"]);
    if (![binding.child, binding.parent, binding.dispatchStore, binding.childStore, binding.eventUuid].every(text) ||
        !isRoamUuid(binding.run) || !isRoamUuid(binding.origin) || !digestText(binding.headerDigest) ||
        bindingIds.has(canonicalScopedJson(binding))) throw new Error("Invalid child binding");
    bindingIds.add(canonicalScopedJson(binding));
  }
}

/** Read only the private bundle; all origin files were captured by collection. */
export function inspectBundleFile(file: string, options: { compactBytes?: number; onFormat?: (format: 1 | 2) => void } = {}):
  { sha256: string; verdicts: ReturnType<typeof verifyInputs>; impacts: ReturnType<typeof fileImpact> } {
  pathValue(file);
  const compactLimit = options.compactBytes ?? EVIDENCE_COMPACT_BUNDLE_LIMIT;
  if (!Number.isSafeInteger(compactLimit) || compactLimit < 1 || compactLimit > EVIDENCE_COMPACT_BUNDLE_LIMIT) throw new Error("Invalid bundle limit");
  const bytes = readBounded(file, EVIDENCE_BUNDLE_LIMIT, true);
  const raw = json(bytes);
  shape(raw, ["version", "cohort", "parts", "writers", "stores", "holders", "resolutions"]);
  if (raw.version !== 1 || !text(raw.cohort) || raw.cohort.length > 128) throw new Error("Invalid cohort bundle");
  list(raw.parts); list(raw.writers); list(raw.stores); list(raw.holders); list(raw.resolutions);
  if (bytes.length > compactLimit && raw.parts.some(entry => record(entry) && record(entry.content) && entry.content.version === 2)) {
    throw new Error("Compact bundle exceeds limit");
  }
  if (raw.resolutions.length) throw new Error("Resolutions are not available at this stage");
  const parts: CohortEvidence["parts"] = [], rawParts: { sha256: string; content: unknown }[] = [];
  const digests = new Set<string>(), machines = new Set<string>(), observations = new Map<string, string>();
  let format: 1 | 2 | undefined;
  const observe = (machine: string, path: string, digest: string) => {
    const key = canonicalScopedJson([machine, path]), previous = observations.get(key);
    if (previous !== undefined && previous !== digest) throw new Error("Conflicting source digest observations");
    observations.set(key, digest);
  };
  for (const entry of raw.parts) {
    shape(entry, ["sha256", "content"]);
    if (record(entry.content) && entry.content.version === 2) {
      try { assertEvidenceBudget(entry.content); }
      catch (error) {
        if (error instanceof EvidenceSizeLimitError) throw new Error(`${error.message}: ${file}`, { cause: error });
        throw error;
      }
    }
    if (!digestText(entry.sha256) || digests.has(entry.sha256) || hash(`${canonicalScopedJson(entry.content)}\n`) !== entry.sha256) throw new Error("Part digest mismatch or duplicate");
    checkPart(entry.content, raw.cohort);
    if (format !== undefined && format !== entry.content.version) throw new Error("Mixed evidence formats");
    format = entry.content.version;
    if (machines.has(entry.content.machine)) throw new Error("Duplicate machine part");
    machines.add(entry.content.machine); digests.add(entry.sha256);
    const machine = entry.content.machine;
    for (const file of entry.content.files) if (file.inventory) observe(machine, file.path, file.inventory.file.sha256);
    for (const snapshot of [entry.content.catalog, entry.content.journal]) if (snapshot) observe(machine, snapshot.path, snapshot.sha256);
    for (const config of entry.content.configuration ?? []) if (config.sha256) observe(machine, config.path, config.sha256);
    for (const header of entry.content.headers) observe(machine, header.path, header.sha256);
    for (const defect of entry.content.transcriptDefects ?? []) observe(machine, defect.path, defect.contentSha256);
    rawParts.push({ sha256: entry.sha256, content: entry.content });
    // Older parts are retained but cannot prove a native or roaming candidate.
    const missingDirectory = { path: join(entry.content.sources.globalRoot, "roam"), kind: "refused" as const };
    const complete = !!entry.content.machineDirectory && entry.content.configuration?.length === 3 &&
      entry.content.headers.every(header => digestText(header.contentSha256));
    const content = { ...entry.content, machineDirectory: entry.content.machineDirectory ?? missingDirectory,
      configuration: entry.content.configuration ?? [],
      errors: complete ? entry.content.errors : [...entry.content.errors, { code: "legacy-part-incomplete" }] };
    parts.push({ sha256: entry.sha256, content: content as unknown as ReplayPart });
  }
  for (const part of parts) for (const binding of part.content.childBindings) {
    const origin = parts.find(candidate => candidate.content.machine === binding.origin);
    const headers = origin?.content.headers.filter(header => header.id === binding.child) ?? [];
    if (headers.length && !headers.some(header => header.sha256 === binding.headerDigest)) {
      throw new Error("Conflicting child header digest observations");
    }
  }
  const refs = (value: unknown[]): EvidenceReference[] => {
    const result: EvidenceReference[] = [], seen = new Set<string>();
    for (const ref of value) {
      shape(ref, ["part", "file"]);
      if (!digestText(ref.part) || !absolute(ref.file)) throw new Error("Invalid evidence reference");
      const part = parts.find(item => item.sha256 === ref.part), key = canonicalScopedJson(ref);
      if (seen.has(key) || !part || part.content.files.filter(item => item.path === ref.file).length !== 1) throw new Error("Duplicate or missing evidence reference");
      seen.add(key); result.push({ part: ref.part, file: ref.file });
    }
    return result;
  };
  const writers = refs(raw.writers), stores = refs(raw.stores), holders: CohortEvidence["holders"] = [], keys = new Set<string>();
  for (const holder of raw.holders) {
    shape(holder, ["key", "parts"]);
    if (!text(holder.key) || keys.has(holder.key)) throw new Error("Invalid holder key");
    keys.add(holder.key); strings(holder.parts);
    if (!holder.parts.every(digest => digestText(digest) && parts.some(part => part.sha256 === digest &&
        part.content.files.some(item => item.inventory?.storeKey === holder.key)))) throw new Error("Unknown holder evidence");
    holders.push({ key: holder.key, parts: holder.parts });
  }
  const compare = (left: unknown, right: unknown) => order(canonicalScopedJson(left), canonicalScopedJson(right));
  rawParts.sort((a, b) => order(a.sha256, b.sha256));
  parts.sort((a, b) => order(a.sha256, b.sha256));
  writers.sort(compare); stores.sort(compare);
  for (const holder of holders) holder.parts.sort(order);
  holders.sort((a, b) => order(a.key, b.key));
  const evidence: CohortEvidence = { cohort: raw.cohort, parts, writers, stores, holders };
  const canonical = { version: 1, cohort: raw.cohort, parts: rawParts, writers, stores, holders, resolutions: raw.resolutions };
  // Bundle hashing has no trailing newline; the budget helper charges one.
  if (format === 2) assertEvidenceBudget(canonical, compactLimit + 1);
  // Only departures reached from an ordered home chain can discharge a participant operation.
  const pending = new Set(parts.flatMap(({ content }) => (content.journal?.tables.roam_operations?.rows ?? [])
    .filter(row => row.result_json == null).map(row => canonicalScopedJson([content.machine, row.operation_id ?? null]))));
  const initialHolds = pendingMoveHolds(parts.map(part => part.content), pending);
  const isolated = new Set(initialHolds.unknown ? [] : [...initialHolds.roots].filter(([, reason]) =>
    reason === "Hub move record missing or pruned").map(([key]) => key));
  const verdicts = verifyInputs(evidence, readDepartures(parts.map(part => part.content), pending), isolated);
  if (pending.size) {
    const holds = pendingMoveHolds(parts.map(part => part.content), pending);
    for (const verdict of verdicts) {
      const part = parts.find(item => item.content.machine === verdict.machine)?.content;
      const key = part?.files.find(file => file.path === verdict.file)?.inventory?.storeKey;
      const reason = holds.unknown ? "Unidentified participant operation" :
        holds.roots.get(canonicalScopedJson([verdict.root, key]));
      if (!reason) continue;
      const wasCandidate = verdict.candidate;
      verdict.candidate = false;
      if (wasCandidate) verdict.reasons = [];
      if (reason === "Hub move record missing or pruned") {
        verdict.unresolved = verdict.unresolved.filter(item => item !== "Missing move checkpoint");
      }
      if ((wasCandidate || reason === "Hub move record missing or pruned" ||
          holds.unknown && verdict.unresolved.includes("Missing move checkpoint")) && !verdict.unresolved.includes(reason)) {
        verdict.unresolved.push(reason);
      }
    }
  }
  options.onFormat?.(format ?? 1);
  return { sha256: hash(canonicalScopedJson(canonical)), verdicts, impacts: fileImpact(verdicts) };
}
