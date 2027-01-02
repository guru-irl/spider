import type { Db } from "@spider/db-core";
import { rowKey, type ConversationRow } from "./rows.js";

export interface Progress {
  sessionId: string;
  path: string;
  headerSha256: string;
  readBytes: number;
  tailSha256: string;
}

export function readProgress(db: Db, sessionId: string): Progress | undefined {
  return db.prepare(`
    SELECT session_id AS sessionId, path, header_sha256 AS headerSha256,
           read_bytes AS readBytes, tail_sha256 AS tailSha256
    FROM conversation_progress WHERE session_id = ?
  `).get(sessionId) as Progress | undefined;
}

export function deleteProgress(db: Db, sessionId: string): void {
  db.withRetry(() => db.prepare("DELETE FROM conversation_progress WHERE session_id = ?").run(sessionId));
}

export function takeLease(db: Db, name: string, owner: string, now: number, ttlMs: number): boolean {
  return db.withRetry(() => db.prepare(`
    INSERT INTO conversation_lease (name, owner, expires_at) VALUES (?, ?, ?)
    ON CONFLICT(name) DO UPDATE SET owner = excluded.owner, expires_at = excluded.expires_at
    WHERE conversation_lease.owner = excluded.owner
       OR conversation_lease.expires_at <= ?
       OR conversation_lease.expires_at > excluded.expires_at
  `).run(name, owner, now + ttlMs, now).changes > 0);
}

export function releaseLease(db: Db, name: string, owner: string): void {
  db.withRetry(() => db.prepare("DELETE FROM conversation_lease WHERE name = ? AND owner = ?").run(name, owner));
}

export const CONVERSATION_FLOOR_SQL = `
  SELECT 1 + max(
    coalesce((SELECT max(seq) FROM conversation_messages), 0),
    coalesce((SELECT max(rev) FROM conversation_sessions), 0)
  ) AS floor
`;

export interface Batch {
  session: { id: string; startedAt: string };
  rows: ConversationRow[];
  name?: string | null;
  firstWords?: string;
  expect: number | null;
  progress: Progress;
}

export function commitBatch(db: Db, batch: Batch): { inserted: number } | "conflict" {
  db.openForWrite?.();
  const { session, rows, progress } = batch;
  return db.withRetry(db.raw.transaction((): { inserted: number } | "conflict" => {
    const current = readProgress(db, session.id);
    if ((current?.readBytes ?? null) !== batch.expect) return "conflict";

    db.prepare("DELETE FROM conversation_progress WHERE path = ? AND session_id != ?").run(progress.path, session.id);
    const counter = db.prepare("SELECT next_seq FROM conversation_meta WHERE id = 1").get() as { next_seq: number };
    const floor = db.prepare(CONVERSATION_FLOOR_SQL).get() as { floor: number };
    let next = Math.max(counter.next_seq, floor.floor);
    let inserted = 0;
    if (rows.length) {
      const message = db.prepare(`
        INSERT INTO conversation_messages (seq, row_key, session_id, entry_at, entry_id, part, kind, label, text)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(row_key) DO NOTHING
      `);
      const fts = db.prepare("INSERT INTO conversation_fts (rowid, text) VALUES (?, ?)");
      for (const row of rows) {
        const result = message.run(next, rowKey(row), session.id, row.entryAt, row.entryId, row.part, row.kind, row.label, row.text);
        if (!result.changes) continue;
        fts.run(result.lastInsertRowid, row.text);
        next++;
        inserted++;
      }
    }

    const old = db.prepare("SELECT name, first_words FROM conversation_sessions WHERE session_id = ?")
      .get(session.id) as { name: string | null; first_words: string | null } | undefined;
    const name = batch.name !== undefined ? batch.name : old?.name ?? null;
    const firstWords = old?.first_words ?? batch.firstWords ?? null;
    if (!old || old.name !== name || old.first_words !== firstWords) {
      db.prepare(`
        INSERT INTO conversation_sessions (session_id, rev, started_at, name, first_words) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(session_id) DO UPDATE SET rev = excluded.rev, name = excluded.name, first_words = excluded.first_words
      `).run(session.id, next++, session.startedAt, name, firstWords);
    }

    if (next !== counter.next_seq) db.prepare("UPDATE conversation_meta SET next_seq = ? WHERE id = 1").run(next);
    db.prepare(`
      INSERT INTO conversation_progress (session_id, path, header_sha256, read_bytes, tail_sha256, indexed_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET path = excluded.path, header_sha256 = excluded.header_sha256,
        read_bytes = excluded.read_bytes, tail_sha256 = excluded.tail_sha256, indexed_at = excluded.indexed_at
    `).run(session.id, progress.path, progress.headerSha256, progress.readBytes, progress.tailSha256, Date.now());
    return { inserted };
  }).immediate);
}
