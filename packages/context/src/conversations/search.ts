import { sanitizeQuery, STOPWORDS, type Db } from "@spider/db-core";
import type { SearchResultRow } from "../search";

export const DEFAULT_CONVERSATION_HITS = 3;
const DEFAULT_REPOSITORY_RANK_CAP = 24_000;
const DEFAULT_SESSION_RANK_CAP = 6_000;
const SESSION_ROWID_SPAN = 512;
const SESSION_ROWID_GAP = 8;

type Message = {
  seq: number;
  session_id: string;
  entry_at: string;
  kind: "user" | "assistant" | "tool" | "message";
  label: string | null;
  text: string;
  name: string | null;
  first_words: string | null;
};

function hasTables(db: Db | undefined, names: string[]): db is Db {
  if (!db) return false;
  const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?");
  return names.every(name => Boolean(exists.get(name)));
}

export function formatLocalTime(iso: string): string {
  const date = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, "0");
  const offset = -date.getTimezoneOffset();
  const sign = offset < 0 ? "-" : "+";
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())} ${sign}${pad(Math.floor(Math.abs(offset) / 60))}:${pad(Math.abs(offset) % 60)}`;
}

function sessionTitle(row: Message): string {
  return row.name || row.first_words || row.session_id.slice(0, 8);
}

function speaker(row: Message): string {
  return row.kind === "user" ? "you" : row.kind === "assistant" ? "agent" : row.label ?? "";
}

function result(row: Message, snippet: string): SearchResultRow {
  return {
    key: `conversation:${row.session_id}:${row.seq}`,
    kind: "conversation",
    id: `conv:${row.session_id}:${row.seq}`,
    title: `${sessionTitle(row)} · ${formatLocalTime(row.entry_at)} · ${speaker(row)}`,
    snippet,
  };
}

function splitPhrases(db: Db, phrases: string[], cap: number) {
  // BM25 counts phrase hits across the whole index, even with a session filter.
  const probe = db.prepare(`SELECT count(*) AS hits FROM (
    SELECT rowid FROM conversation_fts WHERE conversation_fts MATCH ? LIMIT ?
  )`);
  const counts = phrases.map(phrase => (probe.get(phrase, cap + 1) as { hits: number }).hits);
  let remaining = cap - counts.reduce((total, count) => total + count, 0);
  if (remaining >= 0) return { ranked: phrases, common: [] };

  remaining = cap;
  const selected = new Set<number>();
  for (const i of counts.map((_, i) => i).sort((a, b) => counts[a] - counts[b])) {
    if (counts[i] > remaining) break;
    if (counts[i] === 0) continue;
    selected.add(i);
    remaining -= counts[i];
  }
  // Keep the original phrase order for BM25 and snippet selection.
  return {
    ranked: phrases.filter((_, i) => selected.has(i)),
    common: phrases.filter((_, i) => counts[i] > 0 && !selected.has(i)),
  };
}

type SnippetMessage = Message & { rowid: number; snippet: string };
const selectSnippets = `SELECT conversation_fts.rowid, m.seq, m.session_id, m.entry_at, m.kind, m.label, m.text, s.name, s.first_words,
    snippet(conversation_fts, 0, '', '', '…', 32) AS snippet
  FROM conversation_fts JOIN conversation_messages m ON m.id = conversation_fts.rowid
  LEFT JOIN conversation_sessions s ON s.session_id = m.session_id`;

function rankHits(db: Db, match: string, sessionId: string | null, limit: number): SnippetMessage[] {
  // Filter to the requested session before the limit, but fetch details only for the chosen hits.
  const scope = sessionId === null ? "" : " CROSS JOIN conversation_messages m ON m.id = conversation_fts.rowid";
  const filter = sessionId === null ? "" : " AND m.session_id = ?";
  const hits = db.prepare(`SELECT conversation_fts.rowid, snippet(conversation_fts, 0, '', '', '…', 32) AS snippet
    FROM conversation_fts${scope} WHERE conversation_fts MATCH ?${filter}
    ORDER BY bm25(conversation_fts) LIMIT ?`)
    .all(match, ...(sessionId === null ? [] : [sessionId]), limit) as Pick<SnippetMessage, "rowid" | "snippet">[];
  const details = db.prepare(`SELECT m.seq, m.session_id, m.entry_at, m.kind, m.label, m.text, s.name, s.first_words
    FROM conversation_messages m LEFT JOIN conversation_sessions s ON s.session_id = m.session_id WHERE m.id = ?`);
  return hits.map(hit => ({ ...details.get(hit.rowid) as Message, ...hit }));
}

function appendNewRows(first: SnippetMessage[], fill: SnippetMessage[], limit: number): SnippetMessage[] {
  const shown = new Set(first.map(row => row.rowid));
  const additional = fill.filter(row => !shown.has(row.rowid));
  return first.concat(limit < 0 ? additional : additional.slice(0, limit - first.length));
}

function newestInRepo(db: Db, match: string, limit: number, width?: number): SnippetMessage[] {
  return db.prepare(`${selectSnippets}
    WHERE conversation_fts MATCH ?${width === undefined ? "" : ` AND conversation_fts.rowid >= (
      SELECT max(id) - ? + 1 FROM conversation_messages
    )`} ORDER BY conversation_fts.rowid DESC LIMIT ?`)
    .all(match, ...(width === undefined ? [] : [width]), limit) as SnippetMessage[];
}

function newestInSession(db: Db, query: string, sessionId: string, limit: number, all?: { query: string; width: number }): SnippetMessage[] {
  const sessionRows = db.prepare(`SELECT id FROM conversation_messages
    WHERE session_id = ? ORDER BY seq DESC`);
  const lookup = db.prepare(`${selectSnippets}
    WHERE conversation_fts MATCH ? AND conversation_fts.rowid BETWEEN ? AND ? AND m.session_id = ?
    ORDER BY conversation_fts.rowid DESC LIMIT ?`);
  const rows: SnippetMessage[] = [];
  const allRows: SnippetMessage[] = [];
  let minAll: number | undefined;
  let high: number | undefined;
  let low = 0;
  const scan = (from: number, to: number) => {
    const allFrom = minAll === undefined ? undefined : Math.max(from, minAll);
    const checkAll = all && allFrom !== undefined && allFrom <= to;
    if (!checkAll && rows.length === limit) return true;
    // Once the OR list is full, one hit is enough to justify an AND lookup.
    const spanHits = lookup.all(query, from, to, sessionId, limit < 0 ? limit : Math.max(1, limit - rows.length)) as SnippetMessage[];
    if (rows.length !== limit) rows.push(...spanHits);
    if (checkAll && spanHits.length) {
      allRows.push(...lookup.all(all.query, allFrom, to, sessionId, limit < 0 ? limit : limit - allRows.length) as SnippetMessage[]);
    }
    return allRows.length === limit || (!checkAll && rows.length === limit);
  };
  // commitBatch inserts messages in seq and rowid order. Group nearby
  // session rows to share an FTS seek without scanning gaps in the session.
  for (const { id } of sessionRows.iterate(sessionId) as Iterable<{ id: number }>) {
    if (all) minAll ??= id - all.width + 1;
    if (high !== undefined && (high - id >= SESSION_ROWID_SPAN || low - id > SESSION_ROWID_GAP)) {
      if (scan(low, high)) return all ? appendNewRows(allRows, rows, limit) : rows;
      high = undefined;
    }
    high ??= id;
    low = id;
  }
  if (high !== undefined) scan(low, high);
  return all ? appendNewRows(allRows, rows, limit) : rows;
}

function newestReceivedHits(db: Db, match: string, sessionId: string | null, limit: number, width?: number): SnippetMessage[] {
  // Walk the sequence index in order. Each FTS lookup uses the corresponding local ID;
  // neither the chronological order nor the recent window depends on that ID.
  const session = sessionId === null ? "" : "m.session_id = @sessionId AND ";
  const window = width === undefined ? "" : `AND m.seq >= (
    SELECT max(seq) - @width + 1 FROM conversation_messages${sessionId === null ? "" : " WHERE session_id = @sessionId"}
  )`;
  return db.prepare(`SELECT m.id AS rowid, m.seq, m.session_id, m.entry_at, m.kind, m.label, m.text, s.name, s.first_words,
    snippet(conversation_fts, 0, '', '', '…', 32) AS snippet
    FROM conversation_messages m CROSS JOIN conversation_fts ON conversation_fts.rowid = m.id
    LEFT JOIN conversation_sessions s ON s.session_id = m.session_id
    WHERE ${session}conversation_fts MATCH @match ${window}
    ORDER BY m.seq DESC LIMIT @limit`).all({ match, sessionId, limit, width }) as SnippetMessage[];
}

export function conversationHits(db: Db | undefined, opts: { query: string; limit: number; sessionId?: string; cap?: number }): SearchResultRow[] {
  const query = sanitizeQuery(opts.query, "OR");
  const quoted = [...query.matchAll(/"([^"]+)"/g)];
  const terms = quoted.flatMap(match => match[1].match(/[\p{L}\p{N}\p{M}\p{Co}]+/gu) ?? []);
  if (!terms.some(term => !STOPWORDS.has(term.toLowerCase())) || !hasTables(db, ["conversation_messages", "conversation_sessions", "conversation_fts"])) return [];
  const { sessionId = null, limit, cap } = opts;
  if (limit === 0) return [];
  const defaultRankCap = sessionId === null ? DEFAULT_REPOSITORY_RANK_CAP : DEFAULT_SESSION_RANK_CAP;
  const rankCap = cap !== undefined && Number.isSafeInteger(cap) && cap > 0 ? cap : defaultRankCap;
  const rows = db.raw.transaction(() => {
    const { ranked, common } = splitPhrases(db, quoted.map(match => match[0]), rankCap);
    const anyCommon = common.join(" OR ");
    let rows: SnippetMessage[] = [];
    if (!common.length) {
      const match = ranked.join(" OR ");
      if (sessionId === null) return rankHits(db, match, null, limit);
      return db.prepare(`${selectSnippets}
        WHERE conversation_fts MATCH ? AND (? IS NULL OR m.session_id = ?)
        ORDER BY bm25(conversation_fts) LIMIT ?`)
        .all(match, sessionId, sessionId, limit) as SnippetMessage[];
    }
    // Only feed writes can insert older sequences under newer local row IDs.
    const fed = hasTables(db, ["conversation_feed"]);
    if (ranked.length) {
      rows = rankHits(db, ranked.join(" OR "), sessionId, limit);
    } else if (common.length > 1) {
      const all = { query: common.join(" AND "), width: 2 * rankCap };
      if (!fed && sessionId !== null) return newestInSession(db, anyCommon, sessionId, limit, all);
      rows = fed ? newestReceivedHits(db, all.query, sessionId, limit, all.width) : newestInRepo(db, all.query, limit, all.width);
    }
    if (rows.length === limit) return rows;
    // Fetch up to limit because some of the newest matches may already be shown.
    const fill = fed ? newestReceivedHits(db, anyCommon, sessionId, limit)
      : sessionId === null ? newestInRepo(db, anyCommon, limit) : newestInSession(db, anyCommon, sessionId, limit);
    return appendNewRows(rows, fill, limit);
  })();
  return rows.map(row => result(row, row.snippet));
}

export function readAround(db: Db | undefined, id: unknown, limit?: unknown): { text: string; details: SearchResultRow[] } {
  const missing = { text: `No conversation message ${String(id)} in this repository.`, details: [] };
  if (typeof id !== "string" || !id.startsWith("conv:")) return missing;
  const colon = id.lastIndexOf(":");
  const sessionId = id.slice(5, colon);
  const seqText = id.slice(colon + 1);
  const seq = Number(seqText);
  if (colon <= 5 || !/^\d+$/.test(seqText) || !Number.isSafeInteger(seq) || seq <= 0 || !hasTables(db, ["conversation_messages", "conversation_sessions"])) return missing;
  const select = `SELECT m.seq, m.session_id, m.entry_at, m.kind, m.label, m.text, s.name, s.first_words
    FROM conversation_messages m LEFT JOIN conversation_sessions s ON s.session_id = m.session_id`;
  const hit = db.prepare(`${select} WHERE m.session_id = ? AND m.seq = ?`).get(sessionId, seq) as Message | undefined;
  if (!hit) return missing;
  const size = typeof limit === "number" && Number.isInteger(limit) && limit > 0 ? Math.min(limit, 41) : 11;
  const before = db.prepare(`${select} WHERE m.session_id = ? AND m.seq < ? ORDER BY m.seq DESC LIMIT ?`).all(sessionId, seq, size - 1) as Message[];
  const after = db.prepare(`${select} WHERE m.session_id = ? AND m.seq > ? ORDER BY m.seq LIMIT ?`).all(sessionId, seq, size - 1) as Message[];
  let beforeCount = Math.min(before.length, Math.floor((size - 1) / 2));
  const afterCount = Math.min(after.length, size - 1 - beforeCount);
  beforeCount = Math.min(before.length, size - 1 - afterCount);
  const rows = [...before.slice(0, beforeCount).reverse(), hit, ...after.slice(0, afterCount)];
  const details = rows.map(row => result(row, row.text.replace(/\s+/g, " ").trim().slice(0, 2000)));
  const text = [`${sessionTitle(hit)} · ${sessionId}`, ...rows.map((row, i) =>
    `${row.seq === seq ? "> " : "  "}${formatLocalTime(row.entry_at)} · ${speaker(row)}: ${details[i].snippet}`,
  )].join("\n");
  return { text, details };
}
