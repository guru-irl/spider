import { afterEach, describe, expect, it } from "vitest";
import { makeTodoDb } from "./helpers/tmpdb";
import { makeTodo } from "../actions";
import { addTodo, toggleTodo } from "../store";
import { toToolResult } from "../../../host/src/result";

let ctx: ReturnType<typeof makeTodoDb>;
afterEach(() => ctx?.cleanup());

function setup() {
  ctx = makeTodoDb();
  return makeTodo({ projectDb: ctx.db, getSessionId: () => "current" });
}

/** Adds a todo to `session` and marks it done when `finished` is set. */
function add(session: string, text: string, finished = false) {
  const todo = addTodo(ctx.db, session, text);
  if (finished) toggleTodo(ctx.db, session, todo.seq);
  return todo;
}

/** The text a model reads back from the tool call. */
const modelText = (result: unknown) => toToolResult(result).content[0].text;

type Groups = Array<{ session: string; todos: Array<{ text: string }>; done: number }>;
const summary = (groups: unknown) =>
  (groups as Groups).map(g => [g.session, g.todos.map(t => t.text), g.done]).sort((a, b) => String(a[0]).localeCompare(String(b[0])));

describe("todo list shows open work only", () => {
  it("leaves completed todos out of the result and says how many it left out", async () => {
    const action = setup();
    add("current", "write the plan");
    add("current", "ship the release", true);
    add("current", "review the diff");
    add("other", "belongs to another session");
    const result = await action({ op: "list" }, {});
    expect(result.details).toEqual({
      todos: [{ seq: 1, text: "write the plan", done: false }, { seq: 3, text: "review the diff", done: false }],
      done: 1,
    });
    const read = modelText(result);
    expect(read).toContain("write the plan");
    expect(read).toContain("review the diff");
    expect(read).not.toContain("ship the release");
    expect(JSON.parse(read)).toEqual(result.details);
  });

  it("keeps each todo's own number, so an open todo can still be toggled by id", async () => {
    const action = setup();
    add("current", "already finished", true);
    add("current", "still to do");
    const listed = await action({ op: "list" }, {});
    expect(listed.details).toMatchObject({ todos: [{ seq: 2, text: "still to do" }] });
    const toggled = await action({ op: "toggle", id: 2 }, {});
    expect(toggled.details).toMatchObject({ seq: 2, text: "still to do", done: true });
    expect((await action({ op: "list" }, {})).details).toEqual({ todos: [], done: 2 });
  });

  it("shows nothing but the count when every todo is done", async () => {
    const action = setup();
    add("current", "first thing", true);
    add("current", "second thing", true);
    const result = await action({ op: "list" }, {});
    expect(result.details).toEqual({ todos: [], done: 2 });
    expect(modelText(result)).not.toMatch(/first thing|second thing/);
  });

  it("shows an empty session as empty", async () => {
    const action = setup();
    expect((await action({ op: "list" }, {})).details).toEqual({ todos: [], done: 0 });
  });
});

describe("todo view shows open work only", () => {
  it("lists the open todos of each session and skips sessions with nothing open", async () => {
    const action = setup();
    add("current", "open here");
    add("current", "done here", true);
    add("other", "open there");
    add("finished", "all done", true);
    const result = await action({ op: "view" }, {});
    expect(summary(result.details)).toEqual([["current", ["open here"], 1], ["other", ["open there"], 0]]);
    expect(modelText(result)).not.toMatch(/done here|all done/);
    expect(JSON.parse(modelText(result))).toEqual(result.details);
  });

  it("shows no sessions when nothing is open anywhere", async () => {
    const action = setup();
    add("current", "done here", true);
    add("other", "done there", true);
    expect((await action({ op: "view", session: "all" }, {})).details).toEqual([]);
  });

  it("shows a named session even when all of its todos are done", async () => {
    const action = setup();
    add("finished", "all done", true);
    add("other", "open there");
    const result = await action({ op: "view", session: "finished" }, {});
    expect(toToolResult(result).isError).toBe(false);
    expect(summary(result.details)).toEqual([["finished", [], 1]]);
    expect(modelText(result)).not.toContain("all done");
  });

  it("shows only the open todos of a named session", async () => {
    const action = setup();
    add("other", "open there");
    add("other", "done there", true);
    const result = await action({ op: "view", session: "other" }, {});
    expect(summary(result.details)).toEqual([["other", ["open there"], 1]]);
    expect(modelText(result)).not.toContain("done there");
  });
});
