import type { Db } from "@spider/db-core";

export function seedConversation(db: Db, input: {
  sessionId: string;
  startedAt: string;
  name?: string;
  firstWords?: string;
  messages: Array<{ entryAt: string; entryId: string; part: number; kind: "user" | "assistant" | "tool" | "message"; label?: string; text: string }>;
}): void {
  db.raw.transaction(() => {
    let next = (db.prepare("SELECT next_seq FROM conversation_meta WHERE id = 1").get() as { next_seq: number }).next_seq;
    db.prepare("INSERT INTO conversation_sessions (session_id, rev, started_at, name, first_words) VALUES (?, ?, ?, ?, ?)")
      .run(input.sessionId, next++, input.startedAt, input.name ?? null, input.firstWords ?? null);
    const insert = db.prepare("INSERT INTO conversation_messages (seq, row_key, session_id, entry_at, entry_id, part, kind, label, text) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
    const index = db.prepare("INSERT INTO conversation_fts (rowid, text) VALUES (?, ?)");
    for (const message of input.messages) {
      const result = insert.run(next++, `${message.entryAt}:${message.entryId}:${message.part}`, input.sessionId, message.entryAt, message.entryId, message.part, message.kind, message.label ?? null, message.text);
      index.run(result.lastInsertRowid, message.text);
    }
    db.prepare("UPDATE conversation_meta SET next_seq = ? WHERE id = 1").run(next);
  })();
}
