import { join } from "node:path";
import { setGlobalDbPathForTests } from "@spider/db-core";
import { createReplica } from "@spider/db-core/testutil";
import { describe, it, expect, onTestFinished, vi } from "vitest";
import { makeTodo, registerTodo, type TodoPiApi } from "../index";

function fixture() {
  const local = "11111111-1111-4111-8111-111111111111";
  const worktree = createReplica("worktree", local);
  const global = createReplica("global", local);
  onTestFinished(() => {
    setGlobalDbPathForTests(null);
    worktree.close();
    global.close();
  });
  setGlobalDbPathForTests(join(global.root, "store.db"));
  return worktree.db;
}

const verdictAdd = async () => ({ verdict: "add", reason: "new task" });

describe("todo action", () => {
  it("add then list round-trips through the action", async () => {
    const db = fixture();
    const actions: Record<string, Parameters<TodoPiApi["registerAction"]>[1]> = {};
    registerTodo({ registerAction: (name, handler) => { actions[name] = handler; } }, { projectDb: db, getSessionId: () => "s1" });
    const args = { action: "todo", op: "add", text: "write plan" };
    const receipt = "Stored #1 (review skipped: reviewer unavailable): write plan";
    expect(await actions.todo(args, {})).toMatchObject({ text: receipt, display: receipt, details: { status: "review_skipped", reviewSkipped: "reviewer unavailable" } });
    const duplicate = await actions.todo(args, {});
    expect(duplicate.text).toBe("Rejected as a duplicate of #1: write plan");
    expect(duplicate.details).toEqual({ status: "duplicate", seq: 1, text: "write plan", done: false, current: true, session: "s1" });
    expect(duplicate.isError).not.toBe(true);
    expect((await actions.todo({ action: "todo", op: "list" }, {})).details).toEqual([{ seq: 1, text: "write plan", done: false }]);
  });

  it("reports a reviewed add and a cross-session merge using the affected row", async () => {
    const db = fixture();
    const todo = makeTodo();
    const text = "Check the manifest";
    const added = await todo({ op: "add", text }, { db, sessionId: "other", todoReview: () => ({ reviewer: verdictAdd }) });
    expect(added).toMatchObject({ text: "Added #1: Check the manifest", display: "Added #1: Check the manifest" });
    expect(added.details).toEqual({ status: "added", seq: 1, text, done: false, current: true, session: "other" });
    const detail = "Validate trailers";
    const merged = await todo({ op: "add", text: `Inspect the manifest. ${detail}` }, {
      db, sessionId: "s1", todoReview: () => ({ reviewer: async () => ({ verdict: "update", reason: "new condition", session_id: "other", seq: 1, detail }) }),
    });
    const receipt = "Merged into #1 in another session: Check the manifest\n\nValidate trailers";
    expect(merged).toMatchObject({ text: receipt, display: receipt });
    expect(merged.details).toEqual({ status: "updated", seq: 1, text: `${text}\n\n${detail}`, done: false, current: false, session: "other" });
    expect((await todo({ op: "list" }, { db, sessionId: "s1" })).details).toEqual([]);
  });

  it("does not resolve the port for invalid text", async () => {
    const db = fixture();
    const todoReview = vi.fn(() => ({ reviewer: verdictAdd }));
    expect(await makeTodo()({ op: "add", text: " \n" }, { db, sessionId: "s1", todoReview })).toMatchObject({ isError: true });
    expect(todoReview).not.toHaveBeenCalled();
  });
});
