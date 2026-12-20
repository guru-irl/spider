import type Database from "better-sqlite3";

// The bundle also contains paths, headers and multiple parts. Leave room for
// those and for JSON escaping instead of approaching V8's string-size limit.
export const EVIDENCE_PART_LIMIT: number = 128 * 1024 * 1024;
const EVIDENCE_ROW_LIMIT = 200000;

/** Estimate a worst-case JSON projection from private SQLite snapshots. */
export function estimateEvidenceTables(db: Database.Database, names: readonly string[], limit: number = EVIDENCE_PART_LIMIT): number {
  const size = ["type", "name", "tbl_name", "sql"].map(column => `coalesce(length(CAST(${column} AS BLOB)),0)`).join("+");
  const schema = db.prepare(`SELECT count(*) AS n,coalesce(sum(6*(${size})+128),0) AS bytes,
    coalesce(max(${size}),0) AS maxRow FROM sqlite_schema`).get() as { n: number; bytes: number; maxRow: number };
  if (!Number.isSafeInteger(limit) || limit < 0 || !Number.isSafeInteger(schema.n) || schema.n > EVIDENCE_ROW_LIMIT ||
      !Number.isSafeInteger(schema.bytes) || !Number.isSafeInteger(schema.maxRow) || schema.maxRow > 8 * 1024 * 1024 ||
      6 * schema.maxRow + 128 > 16 * 1024 * 1024 || schema.bytes > limit) {
    throw new Error("Evidence schema exceeds byte or row budget");
  }
  const available = new Set(Array.from(db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").iterate() as Iterable<{ name: string }>, row => row.name));
  let stat: Database.Statement | undefined;
  try { stat = db.prepare("SELECT payload FROM dbstat WHERE aggregate=TRUE AND name=?"); }
  catch { /* Older SQLite builds can conservatively charge the entire database. */ }
  let total = schema.bytes;
  for (const name of names) {
    if (!available.has(name)) continue;
    const quoted = `"${name.replaceAll('"', '""')}"`;
    const row = db.prepare(`SELECT count(*) AS count FROM (SELECT 1 FROM ${quoted} LIMIT ${EVIDENCE_ROW_LIMIT + 1})`).get() as { count: number };
    if (row.count > EVIDENCE_ROW_LIMIT) throw new Error("Evidence table row count exceeds limit");
    const columns = Array.from(db.prepare(`PRAGMA table_info(${quoted})`).iterate() as Iterable<{ name: string }>);
    let payload: number;
    if (stat) {
      const page = stat.get(name) as { payload: number } | undefined;
      if (!page || !Number.isSafeInteger(page.payload) || page.payload < 0) throw new Error("Evidence table size is unavailable");
      payload = page.payload;
    } else {
      payload = Number(db.pragma("page_count", { simple: true })) * Number(db.pragma("page_size", { simple: true }));
    }
    // SQLite payload includes record headers. Six times its bytes bounds JSON
    // control-character escaping; per-column overhead covers keys and numbers.
    const perRow = 32 + columns.reduce((sum, column) => sum + 24 + 6 * Buffer.byteLength(column.name), 0);
    total += 6 * payload + row.count * perRow;
    if (!Number.isSafeInteger(total) || total > limit) throw new Error("Evidence table size exceeds limit");
  }
  return total;
}
