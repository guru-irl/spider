import { openDbAt } from "@spider/db-core";
import { rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { catchUpFile, type CatchUpOptions } from "../conversations/catch-up.js";
import { readProgress } from "../conversations/store.js";
import { appendLines, headerLine, sessionDir, stored, userEntry, writeLines } from "./helpers/sessions.js";
import { makeContentDb } from "./helpers/tmpdb.js";

const sessionId = "original";
const entryAt = "2026-01-01T00:01:00.000Z";
let fixture: ReturnType<typeof makeContentDb>;
let dir: string;
let file: string;
let cwd: string;
let header: object;

beforeEach(() => {
  fixture = makeContentDb();
  dir = sessionDir();
  file = join(dir, "original.jsonl");
  cwd = join(dir, "member");
  header = headerLine(sessionId, cwd);
});

afterEach(() => {
  fixture.cleanup();
  rmSync(dir, { recursive: true, force: true });
});

const isMember = (candidate: string) => candidate === cwd;
const catchUp = (options?: Partial<CatchUpOptions>) => catchUpFile(fixture.repoDb, file, { isMember, ...options });
const progress = () => readProgress(fixture.repoDb, sessionId);

function assistantEntry(id: string, text: string, toolCount: number) {
  return {
    type: "message", id, timestamp: entryAt,
    message: { role: "assistant", content: [{ type: "text", text }, ...Array.from({ length: toolCount }, (_, n) => ({
      type: "toolCall", name: "read", arguments: { path: `part-${n}` },
    }))] },
  };
}

it.each([
  { missing: "table", corrupt: "DROP TABLE conversation_meta", later: userEntry("later", "later message", entryAt) },
  { missing: "row", corrupt: "DELETE FROM conversation_meta", later: { type: "session_info", id: "rename", timestamp: entryAt, name: "New name" } },
])("stores new rows above the old high-water mark after reopening with a missing counter $missing", async ({ corrupt, later }) => {
  const db = fixture.repoDb;
  writeLines(file, [header, userEntry("first", "first message", entryAt)]);
  expect(await catchUp()).toMatchObject({ inserted: 1 });
  appendLines(file, [later]);
  await catchUp();
  const before = stored(db);
  const rev = db.prepare("SELECT rev FROM conversation_sessions WHERE session_id = ?").pluck().get(sessionId) as number;
  const highWater = Math.max(rev, ...before.map(row => row.seq));
  db.exec(corrupt);

  const reopened = openDbAt(db.raw.name, "repo");
  try {
    appendLines(file, [userEntry("next", "next message", entryAt), userEntry("last", "last message", entryAt)]);
    expect(await catchUpFile(reopened, file, { isMember })).toMatchObject({ status: "indexed", inserted: 2 });
    const after = stored(reopened);
    expect(after.slice(0, before.length)).toEqual(before);
    expect(after.slice(before.length).map(({ seq, text }) => [seq, text])).toEqual([
      [highWater + 1, "next message"], [highWater + 2, "last message"],
    ]);
  } finally { reopened.close(); }
});

it("rolls back a failed batch without advancing the reading position", async () => {
  const db = fixture.repoDb;
  writeLines(file, [header, userEntry("first", "first message", entryAt)]);
  expect(await catchUp()).toMatchObject({ inserted: 1 });
  const before = stored(db);
  const checkpoint = progress();
  db.exec(`
    CREATE TRIGGER fail_second_message BEFORE INSERT ON conversation_messages
    WHEN NEW.entry_id = 'fail' AND EXISTS (
      SELECT 1 FROM conversation_messages WHERE entry_id = 'next'
    )
    BEGIN SELECT RAISE(ABORT, 'forced batch failure'); END
  `);
  appendLines(file, [userEntry("next", "next message", entryAt), userEntry("fail", "failed message", entryAt)]);

  await expect(catchUp()).rejects.toMatchObject({ code: "SQLITE_CONSTRAINT_TRIGGER", message: "forced batch failure" });
  expect(stored(db)).toEqual(before);
  expect(progress()).toEqual(checkpoint);
});

it("flushes at 4 MiB of row text and replays a partially committed line on restart", async () => {
  // 64 rows capped at 65,536 characters fill the batch. The last of those
  // rows shares a line with tool calls that must still be read on restart.
  const text = "long message ".repeat(5_100);
  const earlier = Array.from({ length: 63 }, (_, n) => userEntry(`large-${n}`, text, entryAt));
  writeLines(file, [header, ...earlier]);
  const boundary = statSync(file).size;
  appendLines(file, [assistantEntry("wide", text, 2)]);
  const controller = new AbortController();

  expect(await catchUp({ signal: controller.signal, pause: async () => controller.abort() }))
    .toMatchObject({ status: "cancelled", inserted: 64 });
  expect(progress()?.readBytes).toBe(boundary);

  expect(await catchUp()).toMatchObject({ status: "indexed", inserted: 2 });
  const rows = stored(fixture.repoDb);
  expect(rows).toHaveLength(66);
  expect(rows.slice(-3).map(row => row.row_key)).toEqual([`${entryAt}:wide:0`, `${entryAt}:wide:1`, `${entryAt}:wide:2`]);
  expect(progress()?.readBytes).toBe(statSync(file).size);
});

it("stops after five compare-and-set conflicts without duplicating rows", async () => {
  writeLines(file, [header, assistantEntry("wide", "assistant message", 2)]);
  const other = openDbAt(fixture.repoDb.raw.name, "repo");
  try {
    const bump = other.prepare("UPDATE conversation_progress SET read_bytes = read_bytes + 1 WHERE session_id = ?");
    let pauses = 0;
    const result = await catchUp({ batchRows: 1, async pause() {
      expect(++pauses).toBeLessThanOrEqual(5);
      bump.run(sessionId);
    } });
    expect(result).toMatchObject({ status: "skipped", reason: "busy", conflicts: 5, inserted: 1 });
    expect(stored(fixture.repoDb).map(row => row.row_key)).toEqual([`${entryAt}:wide:0`]);
  } finally { other.close(); }
});

it("follows a longer copy of a session even when the previous path still exists", async () => {
  const first = userEntry("first", "first message", entryAt);
  writeLines(file, [header, first]);
  expect(await catchUp()).toMatchObject({ inserted: 1 });

  const longer = join(dir, "longer.jsonl");
  writeLines(longer, [header, first, userEntry("next", "next message", entryAt)]);
  expect(await catchUpFile(fixture.repoDb, longer, { isMember })).toMatchObject({ status: "indexed", inserted: 1 });
  expect(progress()?.path).toBe(longer);
});

it("follows a session whose previous path now has a different header", async () => {
  const first = userEntry("first", "first message", entryAt);
  writeLines(file, [header, first]);
  expect(await catchUp()).toMatchObject({ inserted: 1 });

  writeLines(file, [headerLine("replacement", cwd), userEntry("other", "replacement text ".repeat(300), entryAt)]);
  const moved = join(dir, "moved.jsonl");
  writeLines(moved, [header, first, userEntry("next", "next message", entryAt)]);
  expect(await catchUpFile(fixture.repoDb, moved, { isMember })).toMatchObject({ status: "indexed", inserted: 1 });
  expect(progress()?.path).toBe(moved);
});

function paddedHeader(bytes: number): object {
  const empty = { ...header, padding: "" };
  return { ...empty, padding: "x".repeat(bytes - Buffer.byteLength(JSON.stringify(empty))) };
}

it("parses a 6,000-byte header across reads", async () => {
  writeLines(file, [paddedHeader(6_000), userEntry("first", "first message", entryAt)]);
  expect(await catchUp()).toMatchObject({ status: "indexed", inserted: 1 });
});

it("rejects a header over 1 MiB", async () => {
  writeLines(file, [paddedHeader(1024 * 1024 + 1), userEntry("first", "first message", entryAt)]);
  expect(await catchUp()).toMatchObject({ status: "skipped", reason: "header", inserted: 0 });
  expect(progress()).toBeUndefined();
});

it("reads lines appended after opening the file on the next catch-up", async () => {
  writeLines(file, [header, userEntry("first", "first message", entryAt)]);
  const boundary = statSync(file).size;
  let appended = false;
  const first = await catchUp({ batchRows: 1, pause: async () => {
    if (!appended) appendLines(file, [userEntry("next", "next message", entryAt)]);
    appended = true;
  } });
  expect(first).toMatchObject({ status: "indexed", inserted: 1 });
  expect(progress()?.readBytes).toBe(boundary);
  expect(await catchUp()).toMatchObject({ status: "indexed", inserted: 1 });
  expect(stored(fixture.repoDb).map(row => row.text)).toEqual(["first message", "next message"]);
});
