import { isDeepStrictEqual } from "node:util";
import type { Db } from "../db";
import { CONVERSATION_PAGE_BYTES } from "./conversation-feed-limits";
import { validUnicode } from "./hlc";

const PAGE_ROWS = 256;

// null denotes repository scope; an empty session ID is never valid.
export type ConversationScope = string | null;
export interface ConversationFeedHead { generation: string; head: number }
export interface ConversationFeedIdentity extends ConversationFeedHead {
  sourceStream: string;
  targetStream: string;
  scope: ConversationScope;
}
export interface ConversationFeedPosition { cursor: number; head: number; collision: { seq: number; through: number } | null }

type Message = { type: "message"; seq: number; row_key: string; session_id: string; entry_at: string; entry_id: string;
  part: number; kind: "user" | "assistant" | "tool" | "message"; label: string | null; text: string };
type Session = { type: "session"; session_id: string; rev: number; started_at: string; name: string | null; first_words: string | null };
type Change = Message | Session;
interface ConversationPage { after: number; through: number; rows: Change[] }

const messageFields = "seq,row_key,session_id,entry_at,entry_id,part,kind,label";
const messageColumns = `${messageFields},text`;
const sessionColumns = "session_id,rev,started_at,name,first_words";
const sequence = (row: Change): number => row.type === "message" ? row.seq : row.rev;
const scopeFilter = (scope: ConversationScope) => scope === null ? "" : " AND session_id = @scope";
const counter = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
export const isConversationGeneration = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{32}$/.test(value);
const hasReceiptTable = (db: Db) => !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='conversation_feed'").get();
const key = (scope: ConversationScope) => scope ?? "";

export function conversationFeedHead(db: Db, scope: ConversationScope): ConversationFeedHead {
  const filter = scopeFilter(scope);
  const value = db.prepare(`SELECT generation, max(
    coalesce((SELECT max(seq) FROM conversation_messages WHERE 1${filter}), 0),
    coalesce((SELECT max(rev) FROM conversation_sessions WHERE 1${filter}), 0)
  ) AS head FROM conversation_meta WHERE id=1`).get({ scope }) as ConversationFeedHead | undefined;
  if (!value || !isConversationGeneration(value.generation) || !counter(value.head)) throw new Error("Invalid conversation feed head");
  return value;
}

export class ConversationRowTooLarge extends Error {
  constructor() { super("Conversation row exceeds the page byte limit"); }
}

/** Merge the two ordered streams. Advancing past a superseded session revision is safe. */
export function exportConversationPage(db: Db, offer: ConversationFeedIdentity, after: number): { bytes: Buffer; through: number } {
  return db.raw.transaction(() => {
    const current = conversationFeedHead(db, offer.scope);
    if (current.generation !== offer.generation || current.head < offer.head || !counter(after) || after >= offer.head)
      throw new Error("Conversation feed changed before export");
    const params = { scope: offer.scope, after, head: offer.head, limit: PAGE_ROWS + 1, maxBytes: CONVERSATION_PAGE_BYTES };
    const filter = scopeFilter(offer.scope);
    // Guard a legacy oversized row before projecting it into JavaScript, not after reading a page of bodies.
    const messages = db.prepare(`SELECT 'message' AS type,${messageFields},
      CASE WHEN length(CAST(text AS BLOB)) <= @maxBytes THEN text END AS text
      FROM conversation_messages WHERE seq > @after AND seq <= @head${filter} ORDER BY seq LIMIT @limit`)
      .iterate(params) as IterableIterator<Message>;
    const sessions = db.prepare(`SELECT 'session' AS type,${sessionColumns}
      FROM conversation_sessions WHERE rev > @after AND rev <= @head${filter} ORDER BY rev LIMIT @limit`)
      .iterate(params) as IterableIterator<Session>;
    try {
      const rows: string[] = [];
      let bytes = 0, through = after, message = messages.next(), session = sessions.next();
      // The header contains only two safe integers. Reserve the length with the largest possible through value.
      const framing = Buffer.byteLength(`{"after":${after},"through":${offer.head},"rows":[]}`);
      while (!message.done || !session.done) {
        const takeMessage = session.done || !message.done && message.value.seq < session.value.rev;
        const change: Change = takeMessage ? message.value : session.value;
        const seq = sequence(change);
        if (!counter(seq) || seq <= through) throw new Error("Conversation feed sequence is not unique");
        const encoded = JSON.stringify(change);
        const size = Buffer.byteLength(encoded) + (rows.length ? 1 : 0);
        if (rows.length === PAGE_ROWS || (change.type === "message" && change.text === null) || framing + bytes + size > CONVERSATION_PAGE_BYTES) {
          if (!rows.length) throw new ConversationRowTooLarge();
          break;
        }
        rows.push(encoded); bytes += size; through = seq;
        if (takeMessage) message = messages.next(); else session = sessions.next();
      }
      if (message.done && session.done) through = offer.head;
      return { bytes: Buffer.from(`{"after":${after},"through":${through},"rows":[${rows.join(",")}]}`), through };
    } finally { messages.return?.(); sessions.return?.(); }
  }).deferred();
}

function object(value: unknown, columns: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid conversation page object");
  const fields = columns.split(",");
  if (fields.length !== Object.keys(value).length || !fields.every(field => Object.hasOwn(value, field)))
    throw new Error("Invalid conversation page fields");
  return value as Record<string, unknown>;
}
const nonempty = (value: unknown) => validUnicode(value) && value.length > 0;
const nullableText = (value: unknown) => value === null || validUnicode(value);

export function decodeConversationPage(raw: Buffer, offer: ConversationFeedIdentity, after: number): ConversationPage {
  if (raw.length < 1 || raw.length > CONVERSATION_PAGE_BYTES) throw new Error("Invalid conversation page size");
  const page = object(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw)), "after,through,rows");
  if (page.after !== after || !counter(page.through) || page.through <= after || page.through > offer.head ||
      !Array.isArray(page.rows) || page.rows.length > PAGE_ROWS) throw new Error("Invalid conversation page range");
  let previous = after;
  for (const value of page.rows) {
    const type = value?.type;
    if (type !== "message" && type !== "session") throw new Error("Invalid conversation change type");
    const row = object(value, `type,${type === "message" ? messageColumns : sessionColumns}`);
    const seq = type === "message" ? row.seq : row.rev;
    if (!counter(seq) || seq <= previous || seq > page.through || !nonempty(row.session_id) ||
        (offer.scope !== null && row.session_id !== offer.scope)) throw new Error("Invalid conversation change scope or sequence");
    if (type === "message") {
      if (!nonempty(row.row_key) || !nonempty(row.entry_at) || !nonempty(row.entry_id) || !counter(row.part) ||
          row.row_key !== `${row.entry_at}:${row.entry_id}:${row.part}` ||
          !["user", "assistant", "tool", "message"].includes(row.kind as string) || !nullableText(row.label) || !nonempty(row.text))
        throw new Error("Invalid conversation message");
    } else if (!nonempty(row.started_at) || !nullableText(row.name) || !nullableText(row.first_words)) {
      throw new Error("Invalid conversation session");
    }
    previous = seq;
  }
  if (page.through !== offer.head && previous !== page.through) throw new Error("Conversation page skips a range");
  return page as unknown as ConversationPage;
}

// Local-only receipts. Install lazily on the receiving box's background path, never during a move.
const RECEIPT_SCHEMA = `CREATE TABLE IF NOT EXISTS conversation_feed (
  scope TEXT PRIMARY KEY NOT NULL, source_stream TEXT NOT NULL, target_stream TEXT NOT NULL, generation TEXT NOT NULL,
  cursor INTEGER NOT NULL, head INTEGER NOT NULL, collision INTEGER, blocked_through INTEGER, active INTEGER NOT NULL
)`;
const receiptColumns = `source_stream AS sourceStream,target_stream AS targetStream,generation,cursor,head,collision,blocked_through AS blockedThrough,active`;
type Receipt = Omit<ConversationFeedPosition, "collision"> & {
  sourceStream: string; targetStream: string; generation: string; collision: number | null; blockedThrough: number | null; active: 0 | 1;
};
function position({ cursor, head, collision, blockedThrough }: Receipt): ConversationFeedPosition {
  if (collision !== null && blockedThrough === null) throw new Error("Conversation receipt is missing its blocked range");
  return { cursor, head, collision: collision !== null && blockedThrough !== null ? { seq: collision, through: blockedThrough } : null };
}
function receipt(db: Db, scope: ConversationScope, activeOnly = true): Receipt | undefined {
  return db.prepare(`SELECT ${receiptColumns} FROM conversation_feed WHERE scope=?${activeOnly ? " AND active=1" : ""}`)
    .get(key(scope)) as Receipt | undefined;
}
function sameFeed(saved: Receipt | undefined, offer: ConversationFeedIdentity): saved is Receipt {
  return !!saved && saved.sourceStream === offer.sourceStream && saved.targetStream === offer.targetStream && saved.generation === offer.generation;
}

export function beginConversationFeed(db: Db, offer: ConversationFeedIdentity): ConversationFeedPosition {
  return db.raw.transaction(() => {
    db.exec(RECEIPT_SCHEMA);
    // Auto-select only the currently offered sharing mode. Keep inactive receipts for resume.
    const saved = receipt(db, offer.scope, false);
    const same = sameFeed(saved, offer);
    if (same && offer.head < saved.head) throw new Error("Conversation feed head went backwards");
    const next = same ? position({ ...saved, head: offer.head }) : { cursor: 0, head: offer.head, collision: null };
    if (offer.scope !== null) db.prepare("UPDATE conversation_feed SET active=0 WHERE scope='' AND active=1").run();
    if (same && saved.active === 1 && saved.head === offer.head) return next;
    db.prepare(`INSERT INTO conversation_feed VALUES(?,?,?,?,?,?,?,?,1) ON CONFLICT(scope) DO UPDATE SET
      source_stream=excluded.source_stream,target_stream=excluded.target_stream,generation=excluded.generation,
      cursor=excluded.cursor,head=excluded.head,collision=excluded.collision,blocked_through=excluded.blocked_through,active=1`)
      .run(key(offer.scope), offer.sourceStream, offer.targetStream, offer.generation, next.cursor, next.head,
        next.collision?.seq ?? null, next.collision?.through ?? null);
    return next;
  }).immediate();
}

class Collision extends Error {
  readonly seq: number;
  constructor(seq: number) {
    super("Conversation feed row collision");
    this.seq = seq;
  }
}

/** If a page collides, report only its sequence. The savepoint rolls back both rows and FTS. */
export function applyConversationPage(db: Db, offer: ConversationFeedIdentity, page: ConversationPage): ConversationFeedPosition {
  return db.raw.transaction(() => {
    const saved = receipt(db, offer.scope);
    if (!sameFeed(saved, offer) || saved.head !== offer.head) throw new Error("Conversation feed offer changed");
    if (page.through <= saved.cursor) return position(saved);
    if (page.after !== saved.cursor) throw new Error("Conversation feed cursor changed");
    const existing = db.prepare(`SELECT 'message' AS type,${messageColumns} FROM conversation_messages WHERE seq=? OR row_key=?`);
    const insert = db.prepare(`INSERT INTO conversation_messages(${messageColumns})
      VALUES(@seq,@row_key,@session_id,@entry_at,@entry_id,@part,@kind,@label,@text)`);
    const index = db.prepare("INSERT INTO conversation_fts(rowid,text) VALUES(?,?)");
    const metadata = db.prepare(`SELECT 'session' AS type,${sessionColumns} FROM conversation_sessions WHERE session_id=?`);
    const upsert = db.prepare(`INSERT INTO conversation_sessions(${sessionColumns}) VALUES(@session_id,@rev,@started_at,@name,@first_words)
      ON CONFLICT(session_id) DO UPDATE SET rev=excluded.rev,started_at=excluded.started_at,name=excluded.name,first_words=excluded.first_words`);
    let collision: ConversationFeedPosition["collision"] = null;
    try {
      db.raw.transaction(() => {
        for (const row of page.rows) {
          if (row.type === "message") {
            const matches = existing.all(row.seq, row.row_key);
            if (matches.length) {
              if (matches.length !== 1 || !isDeepStrictEqual(matches[0], row)) throw new Collision(row.seq);
              continue;
            }
            index.run(insert.run(row).lastInsertRowid, row.text);
          } else {
            const prior = metadata.get(row.session_id) as Session | undefined;
            if (prior?.rev === row.rev) {
              if (!isDeepStrictEqual(prior, row)) throw new Collision(row.rev);
              continue;
            }
            // Offers are serialized on the receiver. Its authoritative hub may
            // have restarted the generation with smaller revision numbers.
            upsert.run(row);
          }
        }
      })();
    } catch (error) { if (error instanceof Collision) collision = { seq: error.seq, through: page.through }; else throw error; }
    const cursor = collision === null ? page.through : saved.cursor;
    db.prepare("UPDATE conversation_feed SET cursor=?,collision=?,blocked_through=? WHERE scope=?")
      .run(cursor, collision?.seq ?? null, collision?.through ?? null, key(offer.scope));
    return { cursor, head: saved.head, collision };
  }).immediate();
}

/** Read-only on search and status paths. Repo scope, when active, covers every session. */
export function conversationFeedPosition(db: Db | undefined, sessionId?: string): ConversationFeedPosition | undefined {
  if (!db || !hasReceiptTable(db)) return;
  const targetStream = db.prepare("SELECT stream_id FROM roam_meta WHERE id=1").pluck().get();
  if (typeof targetStream !== "string") return;
  const repo = receipt(db, null);
  if (repo && repo.targetStream === targetStream) return position(repo);
  const row = sessionId === undefined
    ? db.prepare(`SELECT ${receiptColumns} FROM conversation_feed
      WHERE scope<>'' AND active=1 AND target_stream=? AND (cursor<head OR collision IS NOT NULL)
      ORDER BY collision IS NULL, scope LIMIT 1`).get(targetStream) as Receipt | undefined
    : receipt(db, sessionId);
  return row && row.targetStream === targetStream ? position(row) : undefined;
}
