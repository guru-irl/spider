import { sanitizeQuery, STOPWORDS, type Db } from "@spider/db-core";
import type { SearchResultRow } from "../search";

export const DEFAULT_CONVERSATION_HITS = 3;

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

export function conversationHits(db: Db | undefined, opts: { query: string; limit: number; sessionId?: string }): SearchResultRow[] {
  const query = sanitizeQuery(opts.query, "OR");
  const terms = [...query.matchAll(/"([^"]+)"/g)].flatMap(match => match[1].match(/[\p{L}\p{N}\p{M}\p{Co}]+/gu) ?? []);
  if (!terms.some(term => !STOPWORDS.has(term.toLowerCase())) || !hasTables(db, ["conversation_messages", "conversation_sessions", "conversation_fts"])) return [];
  const rows = db.prepare(`SELECT m.seq, m.session_id, m.entry_at, m.kind, m.label, m.text, s.name, s.first_words,
      snippet(conversation_fts, 0, '', '', '…', 32) AS snippet
    FROM conversation_fts JOIN conversation_messages m ON m.id = conversation_fts.rowid
    LEFT JOIN conversation_sessions s ON s.session_id = m.session_id
    WHERE conversation_fts MATCH ? AND (? IS NULL OR m.session_id = ?)
    ORDER BY bm25(conversation_fts) LIMIT ?`)
    .all(query, opts.sessionId ?? null, opts.sessionId ?? null, opts.limit) as Array<Message & { snippet: string }>;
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
