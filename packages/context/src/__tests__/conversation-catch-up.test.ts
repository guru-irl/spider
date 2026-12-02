import { appendFileSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openDbAt } from "@spider/db-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { catchUpFile, type CatchUpOptions } from "../conversations/catch-up.js";
import { deleteProgress, readProgress } from "../conversations/store.js";
import { appendLines, headerLine, sessionDir, stored, userEntry, writeLines } from "./helpers/sessions.js";
import { makeContentDb } from "./helpers/tmpdb.js";

const startedAt = "2026-01-01T00:00:00.000Z";
const entryAt = "2026-01-01T00:01:00.000Z";
const sessionId = "original";

function entries(first: number, last: number): object[] {
  return Array.from({ length: last - first + 1 }, (_, index) => {
    const n = first + index;
    return userEntry(`e${n}`, `message ${n}`, entryAt);
  });
}

describe("conversation catch-up", () => {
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
    header = headerLine(sessionId, cwd, startedAt);
  });

  afterEach(() => {
    fixture.cleanup();
    rmSync(dir, { recursive: true, force: true });
  });

  const member = (candidate: string) => candidate === cwd;
  const catchUp = (options?: Partial<CatchUpOptions>) => catchUpFile(fixture.repoDb, file, { isMember: member, ...options });
  const rows = () => stored(fixture.repoDb);
  const progress = () => readProgress(fixture.repoDb, sessionId);
  const session = () => fixture.repoDb.prepare(
    "SELECT name, first_words, rev, started_at FROM conversation_sessions WHERE session_id = ?",
  ).get(sessionId) as { name: string | null; first_words: string | null; rev: number; started_at: string };

  it("stores messages and continues after an append", async () => {
    writeLines(file, [header, userEntry("e1", "an apple", entryAt), userEntry("e2", "a pear", entryAt), userEntry("e3", "a plum", entryAt)]);
    expect(await catchUp()).toMatchObject({ status: "indexed", inserted: 3 });
    expect(rows()).toHaveLength(3);
    expect(fixture.repoDb.prepare(`
      SELECT m.text FROM conversation_fts AS f
      JOIN conversation_messages AS m ON m.id = f.rowid
      WHERE conversation_fts MATCH ?
    `).all("pear")).toEqual([{ text: "a pear" }]);

    appendLines(file, entries(4, 5));
    expect(await catchUp()).toMatchObject({ inserted: 2, rewritten: false });
    const result = rows();
    expect(result.map(row => row.text)).toEqual(["an apple", "a pear", "a plum", "message 4", "message 5"]);
    expect(result.slice(1).every((row, i) => row.seq > result[i]!.seq)).toBe(true);
    expect(await catchUp()).toMatchObject({ inserted: 0, rewritten: false });
  });

  it("leaves a torn last line for the next read", async () => {
    const last = JSON.stringify(userEntry("e3", "third", entryAt));
    const cut = Math.floor(last.length / 2);
    writeLines(file, [header, ...entries(1, 2)], last.slice(0, cut));
    expect(await catchUp()).toMatchObject({ inserted: 2, badLines: 0 });
    expect(progress()?.readBytes).toBe(statSync(file).size - cut);
    appendFileSync(file, `${last.slice(cut)}\n`);
    expect(await catchUp()).toMatchObject({ inserted: 1, badLines: 0 });
    expect(rows()).toHaveLength(3);
    expect(progress()?.readBytes).toBe(statSync(file).size);
  });

  it("re-reads a shorter rewritten file and keeps earlier rows", async () => {
    writeLines(file, [header, ...entries(1, 4)]);
    expect(await catchUp()).toMatchObject({ inserted: 4 });
    writeLines(file, [header, ...entries(5, 6)]);
    expect(await catchUp()).toMatchObject({ inserted: 2, rewritten: true });
    expect(rows().map(row => row.text)).toEqual([
      "message 1", "message 2", "message 3", "message 4", "message 5", "message 6",
    ]);
  });

  it("re-reads a same-length rewrite with different bytes", async () => {
    writeLines(file, [header, ...entries(1, 2)]);
    await catchUp();
    const size = statSync(file).size;
    writeLines(file, [header, userEntry("e9", "message 1", entryAt), ...entries(2, 2)]);
    expect(statSync(file).size).toBe(size);
    expect(await catchUp()).toMatchObject({ inserted: 1, rewritten: true });
    expect(rows().map(row => row.row_key)).toEqual([`${entryAt}:e1:0`, `${entryAt}:e2:0`, `${entryAt}:e9:0`]);
  });

  it("continues after a whole-file replacement that keeps the earlier bytes", async () => {
    writeLines(file, [header, ...entries(1, 3)]);
    await catchUp();
    const replacement = join(dir, "replacement.jsonl");
    writeFileSync(replacement, readFileSync(file));
    appendLines(replacement, entries(4, 5));
    renameSync(replacement, file);
    expect(await catchUp()).toMatchObject({ inserted: 2, rewritten: false });
    expect(rows()).toHaveLength(5);
  });

  it("skips invalid JSON and lines over the limit", async () => {
    writeLines(file, [header, ...entries(1, 1)], 'invalid JSON\n');
    appendLines(file, ["x".repeat(1_998), ...entries(2, 2)]);
    expect(await catchUp({ chunkBytes: 127, maxLineBytes: 1024 })).toMatchObject({ inserted: 2, badLines: 2 });
    expect(rows().map(row => row.text)).toEqual(["message 1", "message 2"]);
    expect(progress()?.readBytes).toBe(statSync(file).size);
  });

  it("counts a line with malformed UTF-8 as bad JSON", async () => {
    writeLines(file, [header, userEntry("e1", "replace-this-byte", entryAt), ...entries(2, 2)]);
    const bytes = readFileSync(file);
    bytes[bytes.indexOf("replace-this-byte")] = 0xff;
    writeFileSync(file, bytes);
    expect(await catchUp()).toMatchObject({ inserted: 1, badLines: 1 });
    expect(rows().map(row => row.text)).toEqual(["message 2"]);
  });

  it("keeps multibyte characters across chunk boundaries", async () => {
    const text = "naïve 漢字 🙂 done";
    writeLines(file, [header]);
    await catchUp();
    appendLines(file, [userEntry("e1xx", text, entryAt)]);
    expect(await catchUp({ chunkBytes: 7 })).toMatchObject({ inserted: 1, badLines: 0 });
    expect(rows().map(row => row.text)).toEqual([text]);
  });

  it("stores entries on branches left with /tree", async () => {
    writeLines(file, [header, ...entries(1, 1), userEntry("e2", "left", entryAt, "e1"), userEntry("e3", "right", entryAt, "e1")]);
    expect(await catchUp()).toMatchObject({ inserted: 3 });
    expect(rows().map(row => row.text)).toEqual(["message 1", "left", "right"]);
  });

  it("stores a fork's copied entries once, under the session read first", async () => {
    writeLines(file, [header, ...entries(1, 2)]);
    await catchUp();
    const fork = join(dir, "fork.jsonl");
    writeLines(fork, [{ ...headerLine("fork", cwd), parentSession: file }, ...entries(1, 3)]);
    expect(await catchUpFile(fixture.repoDb, fork, { isMember: member })).toMatchObject({ inserted: 1 });
    expect(rows().map(({ session_id, text }) => [session_id, text])).toEqual([
      [sessionId, "message 1"], [sessionId, "message 2"], ["fork", "message 3"],
    ]);
  });

  it("never reuses a counter value when a file returns after its reading position was dropped", async () => {
    writeLines(file, [header, ...entries(1, 3)]);
    await catchUp();
    const before = rows();
    const maxEarlier = Math.max(session().rev, ...before.map(row => row.seq));
    deleteProgress(fixture.repoDb, sessionId);
    expect(progress()).toBeUndefined();
    appendLines(file, entries(4, 4));
    expect(await catchUp()).toMatchObject({ inserted: 1 });
    const after = rows();
    expect(after).toHaveLength(4);
    expect(after.slice(0, 3)).toEqual(before);
    expect(after[3]?.text).toBe("message 4");
    expect(after[3]!.seq).toBeGreaterThan(maxEarlier);
    const counter = fixture.repoDb.prepare("SELECT next_seq FROM conversation_meta WHERE id = 1").get() as { next_seq: number };
    expect(counter.next_seq).toBeGreaterThan(Math.max(session().rev, ...after.map(row => row.seq)));
  });

  it("the losing writer reads again and stores nothing twice", async () => {
    writeLines(file, [header, ...entries(1, 5)]);
    const other = openDbAt(fixture.repoDb.raw.name, "repo");
    try {
      let ranOther = false;
      const result = await catchUp({ batchRows: 2, pause: async () => {
        if (ranOther) return;
        ranOther = true;
        expect(await catchUpFile(other, file, { batchRows: 2, isMember: member })).toMatchObject({ inserted: 3 });
      } });
      expect(result).toMatchObject({ status: "indexed", inserted: 2 });
      expect(result.conflicts).toBeGreaterThanOrEqual(1);
      expect(rows().map(row => row.text)).toEqual(["message 1", "message 2", "message 3", "message 4", "message 5"]);
    } finally {
      other.close();
    }
  });

  it("commits at most 500 rows per transaction and resumes after cancellation", async () => {
    writeLines(file, [header, ...entries(1, 1200)]);
    const controller = new AbortController();
    expect(await catchUp({ signal: controller.signal, pause: async () => controller.abort() }))
      .toMatchObject({ status: "cancelled", inserted: 500 });
    expect(rows()).toHaveLength(500);
    expect(await catchUp()).toMatchObject({ status: "indexed", inserted: 700 });
    expect(rows()).toHaveLength(1200);
  });

  it("skips a file whose header cwd isn't in the repository", async () => {
    writeLines(file, [headerLine(sessionId, join(dir, "outsider")), ...entries(1, 1)]);
    expect(await catchUp()).toMatchObject({ status: "skipped", reason: "not-member", inserted: 0 });
    expect(rows()).toEqual([]);
    expect(progress()).toBeUndefined();
  });

  it("follows a session to a new path", async () => {
    writeLines(file, [header, ...entries(1, 3)]);
    await catchUp();
    const moved = join(dir, "moved.jsonl");
    renameSync(file, moved);
    appendLines(moved, entries(4, 5));
    expect(await catchUpFile(fixture.repoDb, moved, { isMember: member })).toMatchObject({ inserted: 2, rewritten: false });
    expect(progress()?.path).toBe(moved);
    expect(rows()).toHaveLength(5);
  });

  it("does not split an emoji at the first words cut", async () => {
    const prefix = "a".repeat(59);
    const text = `${prefix}🙂b`;
    writeLines(file, [header, userEntry("e1", text, entryAt)]);
    await catchUp();
    expect(session().first_words).toBe(prefix);
    expect(rows()[0]?.text).toBe(text);
  });

  it("keeps the session's name, first words and revision current", async () => {
    const text = "Here are some first words that continue past the stored first sixty characters.";
    const info = (id: string, name?: string) => ({ type: "session_info", id, timestamp: entryAt, parentId: "e1", name });
    writeLines(file, [header, info("n1", "Initial")]);
    await catchUp();
    const initial = session();
    expect(initial).toMatchObject({ name: "Initial", first_words: null, started_at: startedAt });

    appendLines(file, [userEntry("e1", text, entryAt), ...entries(2, 2)]);
    await catchUp();
    const withFirstWords = session();
    expect(withFirstWords.first_words).toBe("Here are some first words that continue past the stored firs");
    expect(withFirstWords.rev).toBeGreaterThan(initial.rev);

    appendLines(file, [info("n2", "Intermediate"), info("n3", "Latest")]);
    await catchUp();
    const renamed = session();
    expect(renamed.name).toBe("Latest");
    expect(renamed.rev).toBeGreaterThan(withFirstWords.rev);

    appendLines(file, [info("n4", "Latest"), ...entries(3, 3)]);
    await catchUp();
    expect(session()).toEqual(renamed);
    appendLines(file, [info("n5")]);
    await catchUp();
    expect(session().name).toBeNull();
    expect(session().rev).toBeGreaterThan(renamed.rev);
  });

  it("distinguishes an unreadable file from a file with an invalid header", async () => {
    expect(await catchUp()).toMatchObject({ status: "skipped", reason: "unreadable" });
    writeLines(file, [{ ...header, cwd: null }, ...entries(1, 1)]);
    expect(await catchUp()).toMatchObject({ status: "skipped", reason: "header" });
    expect(rows()).toEqual([]);
    expect(progress()).toBeUndefined();
  });

  it("advances past complete lines that produce no rows", async () => {
    writeLines(file, [header]);
    expect(await catchUp()).toMatchObject({ status: "indexed", inserted: 0 });
    appendLines(file, [{ type: "model_change", id: "model", timestamp: entryAt }]);
    expect(await catchUp()).toMatchObject({ status: "indexed", inserted: 0 });
    expect(progress()?.readBytes).toBe(statSync(file).size);
  });

  it("transfers a reused path to the new session without deleting its earlier messages", async () => {
    writeLines(file, [header, ...entries(1, 1)]);
    await catchUp();
    writeLines(file, [headerLine("new-session", cwd), ...entries(2, 2)]);
    expect(await catchUp()).toMatchObject({ status: "indexed", inserted: 1 });
    expect(progress()).toBeUndefined();
    expect(readProgress(fixture.repoDb, "new-session")?.path).toBe(file);
    expect(rows().map(row => row.session_id)).toEqual([sessionId, "new-session"]);
  });

  it("resumes an entry that produces more than one batch of rows", async () => {
    const toolCalls = Array.from({ length: 501 }, (_, n) => ({
      type: "toolCall", name: "read", arguments: { path: `part-${n}` },
    }));
    writeLines(file, [header, {
      type: "message", id: "wide", parentId: null, timestamp: entryAt,
      message: { role: "assistant", content: toolCalls },
    }]);
    const controller = new AbortController();
    expect(await catchUp({ signal: controller.signal, pause: async () => controller.abort() }))
      .toMatchObject({ status: "cancelled", inserted: 500 });
    expect(progress()?.readBytes).toBe(Buffer.byteLength(JSON.stringify(header)) + 1);
    expect(await catchUp()).toMatchObject({ status: "indexed", inserted: 1 });
    expect(rows()).toHaveLength(501);
    expect(progress()?.readBytes).toBe(statSync(file).size);
  });
});
