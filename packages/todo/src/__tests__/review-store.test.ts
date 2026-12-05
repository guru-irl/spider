import { join } from "node:path";
import { setGlobalDbPathForTests, type Db } from "@spider/db-core";
import { createReplica } from "@spider/db-core/testutil";
import { expect, it, onTestFinished, vi } from "vitest";
import { readTodoReviewContext } from "../review-context";
import { addTodo, commitTodoReview, listTodos, removeTodo, toggleTodo } from "../store";

const LOCAL = "11111111-1111-4111-8111-111111111111";
const FOREIGN = "22222222-2222-4222-8222-222222222222";
const original = "Check the manifest";
const detail = "Validate trailers";
const candidate = `${original}. ${detail}`;

function fixture() {
  const worktree = createReplica("worktree", LOCAL);
  onTestFinished(worktree.close);
  const global = createReplica("global", LOCAL);
  onTestFinished(() => {
    setGlobalDbPathForTests(null);
    global.close();
  });
  setGlobalDbPathForTests(join(global.root, "store.db"));
  const clock = vi.spyOn(Date, "now").mockReturnValue(10);
  onTestFinished(() => clock.mockRestore());
  const setHome = (session: string, machine: string) => {
    worktree.db.prepare("INSERT OR IGNORE INTO roam_sessions (session_id, epoch, state) VALUES (?, 1, 'active')").run(session);
    worktree.db.exec("UPDATE roam_meta SET capture_enabled = 1");
    global.db.prepare(`INSERT INTO session_homes (session_id, machine_id, epoch, updated_at) VALUES (?, ?, 1, 1)
      ON CONFLICT(session_id) DO UPDATE SET machine_id = excluded.machine_id`).run(session, machine);
  };
  return { db: worktree.db, clock, setHome };
}

function row(db: Db, session: string) {
  return db.prepare("SELECT * FROM todos WHERE session_id = ? AND seq = 1").get(session) as {
    id: number; uuid: string; session_id: string; seq: number; done: number; text: string;
    created_at: number; updated_at: number | null;
  };
}

function search(db: Db, term: string) {
  return db.prepare("SELECT rowid AS id FROM todos_fts WHERE todos_fts MATCH ?").all(term);
}

function shortlist(db: Db, text: string) {
  const result = readTodoReviewContext(db, "current", text);
  if (result.kind !== "shortlist") throw new Error("Fixture should offer a shortlist");
  return result.entries;
}

function snapshot(db: Db) {
  const target = shortlist(db, candidate).find(entry => entry.sessionId === "other" && entry.seq === 1);
  if (!target) throw new Error("Fixture should have an open target");
  return target;
}

it("merge_preserves_row_and_updates_search", () => {
  const { db, clock, setHome } = fixture();
  setHome("other", LOCAL);
  addTodo(db, "current", "Check the package notes");
  addTodo(db, "other", original);
  const before = row(db, "other");
  const target = snapshot(db);
  const lastChange = db.prepare("SELECT MAX(seq) AS seq FROM roam_changes").get() as { seq: number };
  clock.mockReturnValue(20);
  expect(commitTodoReview(db, "current", candidate, { kind: "merge", target, detail })).toEqual({
    status: "updated", sessionId: "other", todo: { seq: 1, done: false, text: "Check the manifest\n\nValidate trailers" },
  });
  expect(row(db, "other")).toEqual({ ...before, updated_at: 20, text: "Check the manifest\n\nValidate trailers" });
  expect(listTodos(db, "current")).toEqual([{ seq: 1, text: "Check the package notes", done: false }]);
  expect(listTodos(db, "other")).toHaveLength(1);
  expect(search(db, "trailers")).toEqual([{ id: before.id }]);
  expect(db.prepare("SELECT entity, row_key FROM roam_changes WHERE seq > ?").all(lastChange.seq)).toEqual([
    { entity: "todos", row_key: before.uuid },
  ]);
});

it("merge_rollback_preserves_index", () => {
  const { db } = fixture();
  addTodo(db, "other", original);
  const before = row(db, "other");
  const target = snapshot(db);
  db.exec(`CREATE TRIGGER reject_merge BEFORE UPDATE OF text ON todos
    BEGIN SELECT RAISE(ABORT, 'fixture refuses text update'); END`);
  expect(() => commitTodoReview(db, "current", candidate, { kind: "merge", target, detail }))
    .toThrow("fixture refuses text update");
  expect(row(db, "other")).toEqual(before);
  expect(search(db, "manifest")).toEqual([{ id: before.id }]);
  expect(search(db, "trailers")).toEqual([]);
});

it("reused_seq_is_stale", () => {
  const { db } = fixture();
  addTodo(db, "other", original);
  const target = snapshot(db);
  removeTodo(db, "other", 1);
  addTodo(db, "other", original);
  const replacement = snapshot(db);
  expect(replacement.uuid).not.toBe(target.uuid);
  expect(replacement).toEqual({ ...target, uuid: replacement.uuid });
  expect(commitTodoReview(db, "current", candidate, { kind: "merge", target, detail })).toEqual({ status: "stale" });
  expect(listTodos(db, "other")).toEqual([{ seq: 1, done: false, text: original }]);
  toggleTodo(db, "other", 1);
  expect(commitTodoReview(db, "current", candidate, { kind: "merge", target: replacement, detail })).toEqual({ status: "stale" });
  expect(listTodos(db, "other")).toEqual([{ seq: 1, done: true, text: original }]);
});

it("fenced_home_refuses_merge", () => {
  const { db, setHome } = fixture();
  setHome("other", LOCAL);
  addTodo(db, "other", original);
  addTodo(db, "current", "Check the package notes");
  const before = row(db, "other");
  const target = snapshot(db);
  setHome("other", FOREIGN);
  expect(() => commitTodoReview(db, "current", candidate, { kind: "merge", target, detail })).toThrow(/home/i);
  expect(row(db, "other")).toEqual(before);
  expect(listTodos(db, "current")).toEqual([{ seq: 1, text: "Check the package notes", done: false }]);
});

it("commit_rechecks_exact_and_context", () => {
  const { db } = fixture();
  const expected = shortlist(db, original);
  addTodo(db, "other", "Check manifest notes");
  expect(commitTodoReview(db, "current", original, { kind: "insert", expected })).toEqual({ status: "stale" });
  expect(listTodos(db, "current")).toEqual([]);
  addTodo(db, "other", "Check\tthe manifest");
  const duplicate = { status: "duplicate", sessionId: "other", todo: { seq: 2, text: "Check\tthe manifest", done: false } };
  expect(commitTodoReview(db, "current", original, { kind: "insert", expected })).toEqual(duplicate);
  expect(commitTodoReview(db, "current", original, { kind: "insert" })).toEqual(duplicate);
  expect(listTodos(db, "current")).toEqual([]);
});

it("checks the calling session and the supplied write fence before mutating", () => {
  const { db, setHome } = fixture();
  addTodo(db, "other", original);
  const target = snapshot(db);
  expect(() => commitTodoReview(db, "current", candidate, { kind: "merge", target, detail }, () => {
    throw new Error("fixture lost write admission");
  })).toThrow("fixture lost write admission");
  setHome("current", FOREIGN);
  expect(() => commitTodoReview(db, "current", candidate, { kind: "merge", target, detail })).toThrow(/home/i);
  expect(listTodos(db, "other")).toEqual([{ seq: 1, text: original, done: false }]);
  expect(listTodos(db, "current")).toEqual([]);
});

it("accepts a fresh insert and rejects a cited duplicate without writing", () => {
  const { db, clock } = fixture();
  addTodo(db, "other", original);
  const target = snapshot(db);
  const cite = { kind: "duplicate", target } as const;
  expect(commitTodoReview(db, "current", candidate, cite)).toEqual({
    status: "duplicate", sessionId: "other", todo: { seq: 1, done: false, text: original },
  });
  expect(listTodos(db, "current")).toEqual([]);
  clock.mockReturnValue(20);
  toggleTodo(db, "other", 1);
  toggleTodo(db, "other", 1);
  expect(commitTodoReview(db, "current", candidate, cite)).toEqual({ status: "stale" });
  const expected = shortlist(db, candidate);
  addTodo(db, "other", "Schedule lunch");
  expect(commitTodoReview(db, "current", candidate, { kind: "insert", expected })).toEqual({
    status: "added", sessionId: "current", todo: { seq: 1, done: false, text: candidate },
  });
});
