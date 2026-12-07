import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { openDbAt, type Db } from "@spider/db-core";
import { expect, it, onTestFinished } from "vitest";
import { commitBatch, type Batch } from "../conversations/store.js";
import type { ConversationRow } from "../conversations/rows.js";

const entryAt = "2026-01-01T00:01:00.000Z";
const session = { id: "session", startedAt: "2026-01-01T00:00:00.000Z" };
const row = (entryId: string, text: string): ConversationRow => ({ entryAt, entryId, part: 0, kind: "user", label: null, text });
const batch = (rows: ConversationRow[], expect: number | null, readBytes: number): Batch => ({
  session, rows, expect,
  progress: { sessionId: session.id, path: "/synthetic/session.jsonl", headerSha256: "header", readBytes, tailSha256: "tail" },
});

function fixture(): { db: Db; path: string; close(): void } {
  const root = join(process.cwd(), ".spider", "scratch");
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, "conversation-seq-"));
  let db: Db | undefined;
  const close = () => { db?.close(); db = undefined; };
  onTestFinished(() => {
    close();
    rmSync(dir, { recursive: true, force: true });
  });
  const path = join(dir, "repo.db");
  db = openDbAt(path, "repo");
  return { db, path, close };
}

function importMessage(db: Db, seq: number, entryId: string, text: string): void {
  db.prepare(`INSERT INTO conversation_messages
    (seq, row_key, session_id, entry_at, entry_id, part, kind, label, text)
    VALUES (?, ?, ?, ?, ?, 0, 'user', NULL, ?)`)
    .run(seq, `${entryAt}:${entryId}:0`, session.id, entryAt, entryId, text);
}

it("allocates above imported messages without renumbering or duplicating keys", () => {
  const { db, path, close } = fixture();
  importMessage(db, 1, "old", "original");
  importMessage(db, 10, "high", "imported");
  expect(commitBatch(db, batch([row("old", "changed"), row("new1", "first"), row("new2", "second")], null, 1)))
    .toEqual({ inserted: 2 });
  expect(db.prepare("SELECT seq, entry_id, text FROM conversation_messages ORDER BY seq").all()).toEqual([
    { seq: 1, entry_id: "old", text: "original" },
    { seq: 10, entry_id: "high", text: "imported" },
    { seq: 11, entry_id: "new1", text: "first" },
    { seq: 12, entry_id: "new2", text: "second" },
  ]);
  expect(db.prepare("SELECT rev FROM conversation_sessions WHERE session_id = ?").get(session.id)).toEqual({ rev: 13 });
  close();
  const reopened = openDbAt(path, "repo");
  try {
    expect(reopened.prepare("SELECT next_seq FROM conversation_meta WHERE id = 1").get()).toEqual({ next_seq: 14 });
    expect(commitBatch(reopened, batch([row("new1", "different"), row("new3", "third")], 1, 2)))
      .toEqual({ inserted: 1 });
    expect(reopened.prepare("SELECT seq, text FROM conversation_messages WHERE entry_id = 'new3'").get())
      .toEqual({ seq: 14, text: "third" });
  } finally {
    reopened.close();
  }
});

it("allocates messages and revisions above an imported session revision across reopen", () => {
  const { db, path, close } = fixture();
  importMessage(db, 10, "imported", "existing message");
  db.prepare("INSERT INTO conversation_sessions (session_id, rev, started_at) VALUES (?, ?, ?)")
    .run("imported-session", 50, session.startedAt);

  expect(commitBatch(db, batch([row("new", "new message")], null, 1))).toEqual({ inserted: 1 });
  expect(db.prepare("SELECT seq FROM conversation_messages WHERE entry_id = 'new'").get()).toEqual({ seq: 51 });
  expect(db.prepare("SELECT rev FROM conversation_sessions WHERE session_id = ?").get(session.id)).toEqual({ rev: 52 });
  close();
  const reopened = openDbAt(path, "repo");
  try {
    expect(reopened.prepare("SELECT next_seq FROM conversation_meta WHERE id = 1").get()).toEqual({ next_seq: 53 });
    expect(commitBatch(reopened, batch([row("later", "later message")], 1, 2))).toEqual({ inserted: 1 });
    expect(reopened.prepare("SELECT seq FROM conversation_messages WHERE entry_id = 'later'").get()).toEqual({ seq: 53 });
  } finally {
    reopened.close();
  }
});

it("persists the imported revision floor when a batch inserts nothing", () => {
  const { db, path, close } = fixture();
  expect(commitBatch(db, batch([row("old", "original")], null, 1))).toEqual({ inserted: 1 });
  db.prepare("INSERT INTO conversation_sessions (session_id, rev, started_at) VALUES (?, ?, ?)")
    .run("imported-session", 50, session.startedAt);
  expect(commitBatch(db, batch([row("old", "changed")], 1, 2))).toEqual({ inserted: 0 });
  close();
  const reopened = openDbAt(path, "repo");
  try {
    expect(reopened.prepare("SELECT next_seq FROM conversation_meta WHERE id = 1").get()).toEqual({ next_seq: 51 });
  } finally {
    reopened.close();
  }
});

it("persists the raised floor when a batch only repeats an existing key", () => {
  const { db } = fixture();
  expect(commitBatch(db, batch([], null, 1))).toEqual({ inserted: 0 });
  importMessage(db, 20, "old", "original");
  expect(commitBatch(db, batch([row("old", "changed")], 1, 2))).toEqual({ inserted: 0 });
  expect(db.prepare("SELECT next_seq FROM conversation_meta WHERE id = 1").get()).toEqual({ next_seq: 21 });
  expect(db.prepare("SELECT seq, text FROM conversation_messages").all()).toEqual([{ seq: 20, text: "original" }]);
});

it("starts an empty store at one and honors a counter above the message maximum", () => {
  const { db } = fixture();
  expect(commitBatch(db, batch([row("one", "first")], null, 1))).toEqual({ inserted: 1 });
  expect(db.prepare("SELECT seq FROM conversation_messages").get()).toEqual({ seq: 1 });
  expect(db.prepare("SELECT rev FROM conversation_sessions").get()).toEqual({ rev: 2 });
  db.prepare("UPDATE conversation_meta SET next_seq = 30 WHERE id = 1").run();
  expect(commitBatch(db, batch([row("two", "second")], 1, 2))).toEqual({ inserted: 1 });
  expect(db.prepare("SELECT seq FROM conversation_messages WHERE entry_id = 'two'").get()).toEqual({ seq: 30 });
  expect(db.prepare("SELECT next_seq FROM conversation_meta WHERE id = 1").get()).toEqual({ next_seq: 31 });
});

it("uses the unique sequence index to find the message maximum", () => {
  const { db } = fixture();
  const indexes = db.prepare("PRAGMA index_list('conversation_messages')").all() as { name: string; unique: number }[];
  const seqIndex = indexes.find(index => index.unique === 1 &&
    (db.prepare(`PRAGMA index_info('${index.name}')`).all() as { name: string }[]).map(column => column.name).join(",") === "seq");
  expect(seqIndex).toBeDefined();
  const plan = db.prepare("EXPLAIN QUERY PLAN SELECT coalesce(max(seq), 0) + 1 AS floor FROM conversation_messages").all() as { detail: string }[];
  expect(plan.some(step => step.detail.includes(`USING COVERING INDEX ${seqIndex!.name}`))).toBe(true);
});
