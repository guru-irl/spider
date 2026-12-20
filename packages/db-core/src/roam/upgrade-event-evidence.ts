import { createHash } from "node:crypto";
import { TextDecoder } from "node:util";
import type { Db } from "../db";
import { canonicalScopedJson } from "./scoped-prefix";
import { estimateEvidenceTables } from "./upgrade-budget";

export type EvidenceFormat = 1 | 2;
export interface EventProjection {
  kind: "locators-v1";
  total: number;
  allRowsSha256: string;
  owners: null | Array<[uuid: string, sessionId: string]>;
}

export type EventTable = { columns: string[]; rows: Record<string, unknown>[]; projection: EventProjection };

const OWNER_BYTES = 1024 * 1024;
const ROW_BYTES = 8 * 1024 * 1024;
const CANONICAL_ROW_BYTES = 16 * 1024 * 1024;
const LOCATOR_BYTES = 64 * 1024 * 1024;
const LOCATOR_COUNT = 100000;
const EVENT_COUNT = 10000000;
const REQUIRED = ["id", "uuid", "run_id", "session_id", "type", "payload"];

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function text(value: unknown): value is string {
  return typeof value === "string" && !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(value);
}

function eventValue(value: unknown): boolean {
  if (value === null || text(value)) return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const blob = value as Record<string, unknown>;
  if (!exactKeys(blob, ["blobBase64"]) || typeof blob.blobBase64 !== "string" ||
      blob.blobBase64.length > 4 * Math.ceil(ROW_BYTES / 3)) return false;
  return Buffer.from(blob.blobBase64, "base64").toString("base64") === blob.blobBase64;
}

export function isEventProjection(value: unknown): value is EventProjection {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const item = value as Record<string, unknown>;
  if (!exactKeys(item, ["kind", "total", "allRowsSha256", "owners"]) || item.kind !== "locators-v1" ||
      typeof item.total !== "number" || !Number.isSafeInteger(item.total) || item.total < 0 || item.total > EVENT_COUNT ||
      typeof item.allRowsSha256 !== "string" || !/^[0-9a-f]{64}$/.test(item.allRowsSha256)) return false;
  if (item.owners === null) return true;
  if (!Array.isArray(item.owners) || item.owners.length > item.total) return false;
  let bytes = 2;
  for (const [index, pair] of item.owners.entries()) {
    if (!Array.isArray(pair) || pair.length !== 2 || !text(pair[0]) || !text(pair[1]) ||
        Buffer.byteLength(pair[0]) + Buffer.byteLength(pair[1]) > OWNER_BYTES) return false;
    bytes += Buffer.byteLength(JSON.stringify(pair)) + (index ? 1 : 0);
    if (bytes > OWNER_BYTES) return false;
  }
  return true;
}

/** Validate an untrusted table before treating omitted rows as covered. */
export function isEventTable(value: unknown): value is EventTable {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const table = value as Record<string, unknown>;
  if (!Array.isArray(table.columns)) return false;
  const columns = table.columns;
  if (!exactKeys(table, ["columns", "rows", "projection"]) ||
      columns.length > 256 || !columns.every(column => text(column) && Buffer.byteLength(column) <= ROW_BYTES) ||
      new Set(columns.map(column => column.toLowerCase())).size !== columns.length ||
      !REQUIRED.every(column => columns.includes(column)) || !Array.isArray(table.rows) ||
      !isEventProjection(table.projection) || table.rows.length > LOCATOR_COUNT || table.rows.length > table.projection.total ||
      table.projection.owners !== null && table.projection.owners.length + table.rows.length !== table.projection.total) return false;
  let last: number | undefined, bytes = 2;
  for (const row of table.rows) {
    if (!row || typeof row !== "object" || Array.isArray(row) || !exactKeys(row, columns) ||
        typeof row.id !== "number" || !Number.isSafeInteger(row.id) || last !== undefined && row.id <= last ||
        row.type !== "child_transcript") return false;
    let raw = 0;
    for (const column of columns) {
      const value = (row as Record<string, unknown>)[column];
      if (!eventValue(value)) return false;
      if (typeof value === "string") raw += Buffer.byteLength(value);
      else if (value && typeof value === "object") {
        const encoded = (value as { blobBase64: string }).blobBase64;
        raw += encoded.length / 4 * 3 - (encoded.endsWith("==") ? 2 : encoded.endsWith("=") ? 1 : 0);
      } else if (value !== null) raw += 8;
      if (raw > ROW_BYTES) return false;
    }
    last = row.id;
    const encoded = Buffer.byteLength(canonicalScopedJson(row));
    if (encoded > CANONICAL_ROW_BYTES) return false;
    bytes += encoded + 1;
    if (bytes > LOCATOR_BYTES) return false;
  }
  return true;
}

/** Null means absence is unproved; a partial owner index is never returned. */
export function eventOwnerRows(value: unknown): Array<{ uuid: unknown; session_id: unknown }> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const table = value as Record<string, unknown>;
  if (!Array.isArray(table.columns) || !table.columns.includes("uuid") || !table.columns.includes("session_id") ||
      !Array.isArray(table.rows) || table.rows.some(row => !row || typeof row !== "object" || Array.isArray(row) ||
        !Object.hasOwn(row, "uuid") || !Object.hasOwn(row, "session_id"))) return null;
  if (Object.hasOwn(table, "projection")) {
    if (!isEventTable(value) || value.projection.owners === null) return null;
    return [...value.rows.map(row => ({ uuid: row.uuid, session_id: row.session_id })),
      ...value.projection.owners.map(([uuid, session_id]) => ({ uuid, session_id }))];
  }
  return table.rows.map(row => ({ uuid: row.uuid, session_id: row.session_id }));
}

/** An incomplete member disqualifies every event identity, including peer-only UUIDs. */
export function applyEventOwnerEvidence(identities: ReadonlyMap<string, { session: string | null; safe: boolean; seen: boolean }>,
  tables: readonly unknown[]): void {
  for (const table of tables) {
    const rows = eventOwnerRows(table);
    if (rows === null) {
      for (const identity of identities.values()) identity.safe = false;
      continue;
    }
    for (const row of rows) {
      const identity = typeof row.uuid === "string" ? identities.get(row.uuid) : undefined;
      if (!identity) continue;
      identity.seen = true;
      if (row.session_id !== identity.session) identity.safe = false;
    }
  }
}

function quote(name: string): string { return `"${name.replaceAll('"', '""')}"`; }

/** The caller supplies one stable snapshot or a locked SQLite transaction. */
export function projectRunEvents(db: Db, retainedBudget: number = LOCATOR_BYTES + OWNER_BYTES + 1024 * 1024): EventTable {
  if (!db.raw.inTransaction) throw new Error("Event projection requires a SQLite snapshot");
  estimateEvidenceTables(db.raw, []);
  if (db.raw.pragma("encoding", { simple: true }) !== "UTF-8") throw new Error("Unsupported SQLite text encoding for event evidence");
  const info = Array.from(db.prepare("PRAGMA main.table_xinfo(run_events)").iterate() as
    Iterable<{ name: string; type: string; pk: number; hidden: number }>);
  const columns = info.map(column => column.name);
  const indexes = Array.from(db.prepare("PRAGMA main.index_list(run_events)").iterate() as Iterable<{ origin: string }>);
  const id = info.filter(column => column.name === "id");
  if (!columns.length || columns.length > 256 || new Set(columns.map(column => column.toLowerCase())).size !== columns.length ||
      !REQUIRED.every(column => columns.includes(column)) || info.some(column => column.hidden !== 0) ||
      id.length !== 1 || id[0].type.toUpperCase() !== "INTEGER" || id[0].pk !== 1 ||
      info.some(column => column.name !== "id" && column.pk !== 0) || indexes.some(index => index.origin === "pk")) {
    throw new Error("Unsupported run_events layout");
  }
  const quoted = columns.map(quote);
  // Check byte sizes inside SQLite before transferring even the first row to JS.
  // Sixfold expansion conservatively bounds JSON control-character escaping.
  const sizes = quoted.map(column => `(CASE typeof(${column}) WHEN 'text' THEN length(CAST(${column} AS BLOB)) WHEN 'blob' THEN length(${column}) WHEN 'null' THEN 0 ELSE 8 END)`);
  const raw = sizes.join(" + ");
  const overhead = 256 + columns.reduce((sum, column) => sum + 64 + 6 * Buffer.byteLength(column), 0);
  if (db.prepare(`SELECT 1 FROM main.run_events WHERE (${raw}) > ${ROW_BYTES} OR 6 * (${raw}) + ${overhead} > ${CANONICAL_ROW_BYTES} LIMIT 1`).get()) {
    throw new Error("Event row exceeds evidence byte budget");
  }
  const count = db.prepare(`SELECT count(*) AS n FROM (SELECT 1 FROM main.run_events LIMIT ${EVENT_COUNT + 1})`).get() as { n: number };
  if (!Number.isSafeInteger(count.n) || count.n > EVENT_COUNT) throw new Error("Event row count exceeds evidence budget");
  const metadataBytes = OWNER_BYTES + 1024 + columns.reduce((sum, column) => sum + 16 + 6 * Buffer.byteLength(column), 0);
  const locatorBudget = Math.min(LOCATOR_BYTES, retainedBudget - metadataBytes);
  if (!Number.isSafeInteger(retainedBudget) || locatorBudget < 0) throw new Error("Event evidence exceeds part byte budget");
  const retained = db.prepare(`SELECT count(*) AS n,coalesce(sum(6 * (${raw}) + ${overhead}),0) AS bytes FROM main.run_events WHERE type='child_transcript'`).get() as { n: number; bytes: number };
  if (!Number.isSafeInteger(retained.n) || !Number.isSafeInteger(retained.bytes) ||
      retained.n > LOCATOR_COUNT || retained.bytes > locatorBudget) throw new Error("Child locator evidence exceeds byte budget");
  const expressions = quoted.map(column => `CASE WHEN typeof(${column})='text' THEN CAST(${column} AS BLOB) ELSE ${column} END`);
  const sql = `SELECT ${expressions.join(",")},${quoted.map(column => `typeof(${column})`).join(",")},CASE WHEN type='child_transcript' THEN 1 ELSE 0 END FROM main.run_events ORDER BY id`;
  const iterator = db.prepare(sql).safeIntegers().raw().iterate() as Iterable<unknown[]>;
  // Decode strictly, but retain an initial BOM as part of the stored value.
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  // Wire commitment: domain line, canonical columns line, one canonical array
  // of [SQLite storage class, normalized value] per row, then a tagged count.
  const hash = createHash("sha256").update("spider:run-events:locators-v1\n").update(canonicalScopedJson(columns)).update("\n");
  const rows: Record<string, unknown>[] = [];
  let owners: EventProjection["owners"] = [], ownerBytes = 2, locatorBytes = 2, total = 0, last: number | undefined;
  for (const values of iterator) {
    const row: Record<string, unknown> = Object.create(null), tagged: unknown[] = [];
    for (let i = 0; i < columns.length; i++) {
      const tag = values[columns.length + i], rawValue = values[i];
      let value: unknown;
      if (tag === "null" && rawValue === null) value = null;
      else if (tag === "text" && Buffer.isBuffer(rawValue)) value = decoder.decode(rawValue);
      else if (tag === "blob" && Buffer.isBuffer(rawValue)) value = { blobBase64: rawValue.toString("base64") };
      else if (tag === "integer" && typeof rawValue === "bigint") {
        value = Number(rawValue);
        if (!Number.isSafeInteger(value)) throw new Error("Unsafe integer in event evidence");
      } else if (tag === "real" && typeof rawValue === "number" && Number.isFinite(rawValue)) value = rawValue;
      else throw new Error("Unsupported value in event evidence");
      row[columns[i]] = value;
      tagged.push([tag, typeof value === "number" && Object.is(value, -0) ? "-0" : value]);
    }
    if (typeof row.id !== "number" || !Number.isSafeInteger(row.id) || last !== undefined && row.id <= last) {
      throw new Error("Invalid event ID ordering");
    }
    last = row.id;
    const locator = row.type === "child_transcript";
    if ((values[columns.length * 2] === 1n) !== locator) throw new Error("Unsupported event type collation");
    const canonical = canonicalScopedJson(tagged);
    if (Buffer.byteLength(canonical) > CANONICAL_ROW_BYTES) throw new Error("Event row exceeds canonical byte budget");
    hash.update(canonical).update("\n");
    total++;
    if (locator) {
      locatorBytes += Buffer.byteLength(canonicalScopedJson(row)) + 1;
      if (rows.length >= LOCATOR_COUNT || locatorBytes > locatorBudget) throw new Error("Child locator evidence exceeds budget");
      rows.push(row);
    } else if (owners !== null) {
      if (typeof row.uuid !== "string" || typeof row.session_id !== "string") owners = null;
      else {
        const pair: [string, string] = [row.uuid, row.session_id];
        ownerBytes += Buffer.byteLength(JSON.stringify(pair)) + (owners.length ? 1 : 0);
        if (ownerBytes > OWNER_BYTES) owners = null;
        else owners.push(pair);
      }
    }
  }
  if (total !== count.n) throw new Error("Incomplete event scan");
  hash.update(`count:${total}\n`);
  return { columns, rows, projection: { kind: "locators-v1", total, allRowsSha256: hash.digest("hex"), owners } };
}
