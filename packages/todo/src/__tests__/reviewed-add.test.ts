import { join } from "node:path";
import { openDb, setGlobalDbPathForTests } from "@spider/db-core";
import { createReplica } from "@spider/db-core/testutil";
import { expect, it, onTestFinished, vi } from "vitest";
import { reviewedAddTodo, type TodoAddOutcome, type TodoReviewOptions } from "../reviewed-add";
import type { TodoProposal } from "../review-verdict";
import { addTodo, listTodos, toggleTodo } from "../store";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

const local = "11111111-1111-4111-8111-111111111111";
const text = "Check the manifest";
const add = { verdict: "add", reason: "new task" };
const sources = ["tool", "learner"] as const;

function fixture() {
  const worktree = createReplica("worktree", local);
  const global = createReplica("global", local);
  setGlobalDbPathForTests(join(global.root, "store.db"));
  const controller = new AbortController();
  const pending: Promise<unknown>[] = [];
  const release: Array<() => void> = [];
  const close: Array<() => void> = [];
  onTestFinished(async () => {
    controller.abort();
    for (const done of release) done();
    await Promise.allSettled(pending);
    for (const done of close) done();
    vi.useRealTimers();
    setGlobalDbPathForTests(null);
    worktree.close();
    global.close();
  });
  function gate() {
    const started = deferred<AbortSignal>();
    const reply = deferred<unknown>();
    release.push(() => reply.resolve(add));
    return {
      reviewer: vi.fn((_request, _entries, signal: AbortSignal) => {
        started.resolve(signal);
        return reply.promise;
      }),
      reply,
      wait: (operation: Promise<TodoAddOutcome>) => Promise.race([
        started.promise,
        operation.then(result => { throw new Error(`Settled before review: ${result.status}`); }),
      ]),
    };
  }
  function rival() {
    const db = openDb(join(worktree.root, "store.db"), { busyTimeoutMs: 0 });
    close.push(() => db.close());
    return db;
  }
  function propose(source: TodoProposal["source"], opts: TodoReviewOptions = {}, candidate = text, db = worktree.db) {
    const operation = reviewedAddTodo(db, { source, sessionId: "current", text: candidate }, { signal: controller.signal, ...opts });
    pending.push(operation);
    return operation;
  }
  return { db: worktree.db, propose, gate, rival, controller };
}

it("exact_or_empty_ledger", async () => {
  const { db, propose } = fixture();
  const candidate = "Check the Cafe\u0301\nmanifest";
  const reviewer = vi.fn(async () => add);
  expect(await propose("tool", { reviewer }, candidate)).toEqual({ status: "added", sessionId: "current", todo: { seq: 1, done: false, text: candidate } });
  expect(reviewer).toHaveBeenCalledExactlyOnceWith({ source: "tool", sessionId: "current", text: candidate }, [], expect.any(AbortSignal));
  reviewer.mockClear();
  expect(await propose("tool", { reviewer }, " Check the Café\tmanifest ")).toMatchObject({ status: "duplicate", todo: { text: candidate } });
  expect(reviewer).not.toHaveBeenCalled();
  const long = "x".repeat(8_001);
  addTodo(db, "other", long);
  expect(await propose("tool", { skipReason: "reviewer disabled" }, long)).toMatchObject({ status: "duplicate", sessionId: "other", todo: { text: long } });
  expect(listTodos(db, "current")).toHaveLength(1);
});

const failures = [
  ["disabled", { skipReason: "reviewer disabled" }, "reviewer disabled", text],
  ["missing", {}, "reviewer unavailable", text],
  ["sync throw", { reviewer: () => { throw new Error("private provider error"); } }, "reviewer unavailable", text],
  ["rejection", { reviewer: async () => { throw new Error("private provider error"); } }, "reviewer unavailable", text],
  ["bad JSON", { reviewer: async () => "private malformed reply" }, "invalid reviewer verdict", text],
  ["unknown target", { reviewer: async () => ({ verdict: "duplicate", session_id: "other", seq: 1, reason: "same" }) }, "invalid reviewer verdict", text],
  ["overlong", {}, "candidate too long to review", "y".repeat(8_001)],
] satisfies Array<[string, TodoReviewOptions, string, string]>;

it.each(failures)("review_failures_split_by_caller: %s", async (_name, opts, reason, candidate) => {
  const { db, propose } = fixture();
  expect(await propose("learner", opts, candidate)).toEqual({ status: "dropped", reviewSkipped: reason });
  expect(listTodos(db, "current")).toEqual([]);
  const todo = { seq: 1, done: false, text: candidate };
  expect(await propose("tool", opts, candidate)).toEqual({ status: "review_skipped", reviewSkipped: reason, sessionId: "current", todo });
  expect(listTodos(db, "current")).toEqual([todo]);
});

it("learner_not_actionable", async () => {
  const { db, propose } = fixture();
  const reviewer = vi.fn(async () => ({ verdict: "not_actionable", reason: "already running" }));
  const getRunningTasks = vi.fn(() => [text]);
  expect(await propose("learner", { reviewer, getRunningTasks })).toEqual({ status: "not_actionable" });
  expect(reviewer).toHaveBeenCalledExactlyOnceWith({ source: "learner", sessionId: "current", text, runningTasks: [text] }, [], expect.any(AbortSignal));
  expect(listTodos(db, "current")).toEqual([]);
  expect(await propose("tool", { reviewer, getRunningTasks })).toMatchObject({ status: "review_skipped", reviewSkipped: "invalid reviewer verdict", todo: { text } });
  expect(getRunningTasks).toHaveBeenCalledTimes(1);
});

it.each([[1_000, 1_000], [120_000, 120_000], [999, 45_000], [120_001, 45_000], [1_500.5, 45_000], [undefined, 45_000]] as const)(
  "deadline_and_abort_release_the_wait: %s uses %s ms", async (timeoutMs, ms) => {
    const { db, propose, gate } = fixture();
    vi.useFakeTimers();
    const call = gate();
    const operation = propose("tool", { reviewer: call.reviewer, timeoutMs });
    const signal = await call.wait(operation);
    let settled = false;
    void operation.then(() => { settled = true; }, () => { settled = true; });
    await vi.advanceTimersByTimeAsync(ms - 1);
    expect(signal.aborted).toBe(false);
    expect(listTodos(db, "current")).toEqual([]);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(signal.aborted).toBe(true);
    expect(settled).toBe(true);
    expect(await operation).toMatchObject({ status: "review_skipped", reviewSkipped: `timeout after ${ms} ms`, todo: { text } });
    expect(vi.getTimerCount()).toBe(0);
    call.reply.resolve(add);
    await vi.advanceTimersByTimeAsync(0);
    expect(listTodos(db, "current")).toEqual([{ seq: 1, text, done: false }]);
  },
);

it("pre-abort never invokes a reviewer", async () => {
  const { db, propose, controller } = fixture();
  controller.abort();
  const reviewer = vi.fn(async () => add);
  const getRunningTasks = vi.fn(() => [text]);
  expect(await propose("learner", { reviewer, getRunningTasks })).toEqual({ status: "dropped", reviewSkipped: "aborted" });
  expect(await propose("tool", { reviewer })).toMatchObject({ status: "review_skipped", reviewSkipped: "aborted" });
  expect(reviewer).not.toHaveBeenCalled();
  expect(getRunningTasks).not.toHaveBeenCalled();
  expect(listTodos(db, "current")).toHaveLength(1);
});

it.each(sources)("in-flight abort releases %s even if the reviewer rejects late", async source => {
  const { db, propose, gate, controller } = fixture();
  vi.useFakeTimers();
  const call = gate();
  const operation = propose(source, { reviewer: call.reviewer });
  const signal = await call.wait(operation);
  let settled = false;
  void operation.then(() => { settled = true; }, () => { settled = true; });
  controller.abort();
  await vi.advanceTimersByTimeAsync(0);
  expect(signal.aborted).toBe(true);
  expect(settled).toBe(true);
  expect(await operation).toMatchObject({ status: source === "tool" ? "review_skipped" : "dropped", reviewSkipped: "aborted" });
  expect(vi.getTimerCount()).toBe(0);
  call.reply.reject(new Error("late provider rejection"));
  await vi.advanceTimersByTimeAsync(0);
  expect(listTodos(db, "current")).toEqual(source === "tool" ? [{ seq: 1, text, done: false }] : []);
});

it("inflight_add_does_not_hold_a_db_lock", async () => {
  const { db, propose, gate, rival } = fixture();
  const secondDb = rival();
  const first = gate();
  const second = gate();
  const one = propose("tool", { reviewer: first.reviewer });
  await first.wait(one);
  expect(listTodos(secondDb, "current")).toEqual([]);
  addTodo(secondDb, "other", "Repair package banners");
  const two = propose("tool", { reviewer: second.reviewer }, "Check\tthe manifest", secondDb);
  await second.wait(two);
  first.reply.resolve(add);
  expect(await one).toMatchObject({ status: "added" });
  second.reply.resolve(add);
  expect(await two).toMatchObject({ status: "duplicate", todo: { text } });
  expect(listTodos(db, "current")).toEqual([{ seq: 1, text, done: false }]);
});

it.each(sources)("stale_reply_is_not_applied: %s", async source => {
  const { db, propose, gate } = fixture();
  addTodo(db, "other", text);
  const candidate = `${text}\nValidate trailers`;
  const call = gate();
  const operation = propose(source, { reviewer: call.reviewer }, candidate);
  await call.wait(operation);
  expect(call.reviewer.mock.calls[0][1]).toEqual([{ sessionId: "other", seq: 1, text }]);
  toggleTodo(db, "other", 1);
  call.reply.resolve({ verdict: "update", session_id: "other", seq: 1, detail: "Validate trailers", reason: "new fact" });
  expect(await operation).toMatchObject({ status: source === "tool" ? "review_skipped" : "dropped", reviewSkipped: "review context changed" });
  expect(listTodos(db, "other")).toEqual([{ seq: 1, text, done: true }]);
  expect(listTodos(db, "current")).toEqual(source === "tool" ? [{ seq: 1, text: candidate, done: false }] : []);
});

it.each([
  ["tool", "duplicate"], ["tool", "update"],
  ["learner", "duplicate"], ["learner", "update"],
] as const)("keeps unrelated work when the reviewer tells %s to %s it", async (source, verdict) => {
  const { db, propose } = fixture();
  const existing = "Draft the lesson plan for the summer workshop in Room A and post the agenda.";
  const detail = "Bring a spare HDMI cable.";
  const candidate = `Check the projector and audio for the summer workshop in Room A. ${detail}`;
  addTodo(db, "other", existing);
  const reviewer = async () => ({
    verdict, session_id: "other", seq: 1, reason: "same workshop",
    ...(verdict === "update" ? { detail } : {}),
  });

  const todo = { seq: 1, text: candidate, done: false };
  expect(await propose(source, { reviewer }, candidate)).toEqual({ status: "added", sessionId: "current", todo, targetRejected: true });
  expect(listTodos(db, "current")).toEqual([todo]);
  expect(listTodos(db, "other")).toEqual([{ seq: 1, text: existing, done: false }]);
});

it("adds a separate todo instead of appending to a target with the same opening", async () => {
  const { db, propose } = fixture();
  const existing = "Fix flaky roam test";
  const candidate = "Fix flaky herdr snapshot test";
  addTodo(db, "other", existing);
  const reviewer = async () => ({
    verdict: "update", session_id: "other", seq: 1, detail: "herdr snapshot test", reason: "same test",
  });

  expect(await propose("tool", { reviewer }, candidate)).toMatchObject({ status: "added" });
  expect(listTodos(db, "current")).toEqual([{ seq: 1, text: candidate, done: false }]);
  expect(listTodos(db, "other")).toEqual([{ seq: 1, text: existing, done: false }]);
});

it("keeps a learner proposal even if the unrelated target changes during review", async () => {
  const { db, propose, gate } = fixture();
  const existing = "Repair the projector in the west hall";
  const candidate = "Hang the curtains in the west hall";
  addTodo(db, "other", existing);
  const call = gate();
  const operation = propose("learner", { reviewer: call.reviewer }, candidate);
  await call.wait(operation);
  toggleTodo(db, "other", 1);
  call.reply.resolve({ verdict: "duplicate", session_id: "other", seq: 1, reason: "same hall" });

  const todo = { seq: 1, text: candidate, done: false };
  expect(await operation).toEqual({ status: "added", sessionId: "current", todo, targetRejected: true });
  expect(listTodos(db, "current")).toEqual([todo]);
  expect(listTodos(db, "other")).toEqual([{ seq: 1, text: existing, done: true }]);
});

it("fallback_rechecks_exact", async () => {
  const { db, propose, gate, rival } = fixture();
  const other = rival();
  const call = gate();
  const operation = propose("tool", { reviewer: call.reviewer });
  await call.wait(operation);
  addTodo(other, "current", text);
  call.reply.reject(new Error("provider rejected"));
  expect(await operation).toMatchObject({ status: "duplicate", todo: { text } });
  expect(listTodos(db, "current")).toHaveLength(1);
});

it("write refusal is not a review failure", async () => {
  const { db, propose } = fixture();
  const assertCanWrite = vi.fn(() => { throw new Error("no longer owns this session"); });
  await expect(propose("tool", { reviewer: async () => add, assertCanWrite })).rejects.toThrow("no longer owns this session");
  expect(assertCanWrite).toHaveBeenCalledTimes(1);
  expect(listTodos(db, "current")).toEqual([]);
});
