import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { openDbAt, paths } from "@spider/db-core";
import { listTodos, type TodoReviewer } from "@spider/todo";
import { ORGANISM_DEFAULTS } from "../config.js";
import { CURATOR_DEFAULTS } from "../curator.js";
import { readLastDrainReport } from "../diagnostics.js";
import { OrganismWorker } from "../worker.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

const verdict = { verdict: "add", reason: "New follow-up" };

function fixture(reviewer: TodoReviewer, child = false, output = Promise.resolve(JSON.stringify({
  memory: [], skills: [], todos: [{ text: "Check the manifest" }, { text: "Update the changelog" }],
})), release?: () => void) {
  let root: string | undefined;
  let activeWorker: OrganismWorker | undefined;
  const close: Array<() => void> = [];
  onTestFinished(async () => {
    release?.();
    try { await activeWorker?.pause(); } finally {
      for (const done of close.reverse()) done();
      if (root) rmSync(root, { recursive: true, force: true });
      vi.useRealTimers();
      vi.unstubAllEnvs();
    }
  });
  vi.stubEnv("PI_SUBAGENT_CHILD", child ? "1" : "0");
  vi.useFakeTimers();
  const scratch = paths.scratch("worktree", process.cwd());
  mkdirSync(scratch, { recursive: true });
  root = mkdtempSync(join(scratch, "todo-review-drain-"));
  const worktreeDb = openDbAt(join(root, "worktree.db"), "worktree");
  close.push(() => worktreeDb.close());
  const db = openDbAt(join(root, "repo.db"), "repo");
  close.push(() => db.close());
  const globalDb = openDbAt(join(root, "global.db"), "global");
  close.push(() => globalDb.close());
  worktreeDb.prepare("INSERT INTO runs(id,session_id,agent,status) VALUES ('r1','s1','worker','done')").run();
  const complete = vi.fn(() => output);
  const worker = new OrganismWorker({
    db, worktreeDb, globalDb, project: {} as never, getEmbedder: async () => null,
    makeModel: () => ({ complete }), todoReview: { reviewer },
    org: { ...ORGANISM_DEFAULTS, passes: {
      runMemoryTodo: true, todoMemory: false, learning: false, consolidation: false, reflection: false, insights: false,
    } }, curator: CURATOR_DEFAULTS,
  });
  activeWorker = worker;
  const receipts = () => worktreeDb.prepare("SELECT payload FROM run_events WHERE summary LIKE 'organism drain (%'").all();
  return { worker, complete, worktreeDb, receipts };
}

it("review_uses_remaining_drain_budget", async () => {
  const digest = deferred<string>();
  const started = deferred<AbortSignal>();
  const reply = deferred<typeof verdict>();
  const reviewer = vi.fn<TodoReviewer>(async (_request, _entries, signal) => {
    started.resolve(signal);
    return reply.promise;
  });
  const output = JSON.stringify({ memory: [], skills: [], todos: [{ text: "Check the manifest" }, { text: "Update the changelog" }] });
  const f = fixture(reviewer, false, digest.promise, () => { digest.resolve(output); reply.resolve(verdict); });
  let settled = false;
  const pending = f.worker.runDrain("s1", "before_compact").then(summary => { settled = true; return summary; });
  await vi.advanceTimersByTimeAsync(20_000); // The digest has already spent part of the drain's budget.
  expect(f.complete).toHaveBeenCalledTimes(1);
  digest.resolve(output);
  const signal = await Promise.race([started.promise, pending.then(() => undefined)]);
  expect(signal).toBeInstanceOf(AbortSignal);
  await vi.advanceTimersByTimeAsync(9_999);
  expect(settled).toBe(false);
  expect(listTodos(f.worktreeDb, "s1")).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  expect(settled).toBe(true);
  expect(signal?.aborted).toBe(true);
  expect(await pending).toMatchObject({ todosAdded: 0, dropped: 2, todoReviewDropped: 2 });
  expect(reviewer).toHaveBeenCalledTimes(1);
  expect(readLastDrainReport(f.worktreeDb, "s1")).toMatchObject({ modelCalls: 2, todosAdded: 0, dropped: 2, todoReviewDropped: 2 });
  const durable = f.receipts();
  expect(durable).toHaveLength(1);
  reply.resolve(verdict);
  await vi.advanceTimersByTimeAsync(0);
  expect(listTodos(f.worktreeDb, "s1")).toEqual([]);
  expect(f.receipts()).toEqual(durable);
});

it("refuses a direct drain in a subagent child", async () => {
  const reviewer = vi.fn(async () => verdict);
  const f = fixture(reviewer, true);
  await expect(f.worker.runDrain("s1", "before_compact")).rejects.toThrow("disabled in subagent sessions");
  expect(f.complete).not.toHaveBeenCalled();
  expect(reviewer).not.toHaveBeenCalled();
  expect(f.receipts()).toEqual([]);
});

it("tells the learner which task is waiting instead of treating it as finished", async () => {
  const reviewer = vi.fn<TodoReviewer>(async () => verdict);
  const f = fixture(reviewer);
  f.worktreeDb.prepare("UPDATE runs SET status='waiting', task='Check the manifest' WHERE id='r1'").run();
  await f.worker.runDrain("s1", "before_compact");
  expect(reviewer.mock.calls.map(([req]) => req.source === "learner" ? req.runningTasks : undefined))
    .toEqual([["Check the manifest"], ["Check the manifest"]]);
});
