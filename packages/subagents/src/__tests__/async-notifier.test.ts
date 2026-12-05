import { describe, it, expect, vi, onTestFinished } from "vitest";
import { makeAsyncNotifier, makeRunHandler } from "../actions/run";
import { teardownAll, unregisterChild } from "../coordinators";
import { releaseShared } from "../child-registry";
import { RunStore } from "../run-store";
import { appendRunEvent } from "@spider/db-core";
import { freshDb, testScratchPath } from "./helpers/testutil";

describe("makeAsyncNotifier", () => {
  it("still queues shutdown when the optional diagnostic DB is already closed", async () => {
    const db = freshDb(), sessionId = "closed-owner";
    const ctx = { db, sessionId, cwd: testScratchPath("cwd"), runDbPath: db.raw.name };
    const action = makeRunHandler({ spawner: () => ({ wait: () => new Promise(() => {}), kill() {}, detach() {} }) });
    const run = (await action({ agent: "worker", task: "work" }, ctx)).details.run;
    unregisterChild(sessionId, run.id); releaseShared(run.id); teardownAll(); db.close();
    const sendMessage = vi.fn();
    makeAsyncNotifier({ db, pi: { sendMessage } })(run, "cancelled", "Session shutdown cancelled this run.");
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage.mock.calls[0][0].details.output).toBe("Session shutdown cancelled this run.");
    expect(sendMessage.mock.calls[0][1]).toEqual({ triggerTurn: false, deliverAs: "nextTurn" });
  });

  it("sends the child's real final output to the parent on completion", () => {
    const db = freshDb();
    const { id } = new RunStore(db).create({ sessionId: "s", agent: "worker", name: "todo-hunt" });
    appendRunEvent(db, { runId: id, sessionId: "s", ts: 1, type: "message", summary: "early" });
    appendRunEvent(db, { runId: id, sessionId: "s", ts: 2, type: "message", summary: "FINAL OUTPUT: 3 TODOs" });
    const sendMessage = vi.fn();
    const notify = makeAsyncNotifier({ db, pi: { sendMessage }, ui: { notify: () => {} } });
    notify({ id, name: "todo-hunt", agent: "worker" }, "done");
    expect(sendMessage).toHaveBeenCalledTimes(1);
    const [msg, opts] = sendMessage.mock.calls[0];
    expect(msg.customType).toBe("spider.subagent_done");
    expect(msg.content).toContain("FINAL OUTPUT: 3 TODOs");
    expect(msg.details.output).toBe("FINAL OUTPUT: 3 TODOs");
    // Wake the idle main agent to respond NOW (matches pi's file-trigger pattern). A passive
    // deliverAs:"nextTurn" would only surface on the user's next message — that was the bug.
    expect(opts.triggerTurn).toBe(true);
    expect(opts.deliverAs).toBeUndefined();
  });

  it("falls back to the result arg when the run produced no message events", () => {
    const db = freshDb();
    const sendMessage = vi.fn();
    const notify = makeAsyncNotifier({ db, pi: { sendMessage } });
    const { id } = new RunStore(db).create({ sessionId: "s", agent: "worker", name: "x" });
    notify({ id, name: "x", agent: "worker" }, "failed", "crash trace");
    expect(sendMessage.mock.calls[0][0].content).toContain("crash trace");
  });

  it("notifies a cancelled run with its real cause", () => {
    const sendMessage = vi.fn();
    const notify = vi.fn();
    const ctx: any = { db: freshDb(), pi: { sendMessage }, ui: { notify } };
    const notifier = makeAsyncNotifier(ctx);
    const { id } = new RunStore(ctx.db).create({ sessionId: "s", agent: "worker", name: "alpha" });
    notifier({ id, name: "alpha", agent: "worker" } as any, "cancelled", "Session shutdown cancelled this run.");
    expect(sendMessage.mock.calls[0][0].details).toMatchObject({ status: "cancelled", output: "Session shutdown cancelled this run." });
    expect(notify).toHaveBeenCalled();
  });

  it("still notifies for a failed run", () => {
    const sendMessage = vi.fn();
    const notify = vi.fn();
    const ctx: any = { db: freshDb(), pi: { sendMessage }, ui: { notify } };
    const notifier = makeAsyncNotifier(ctx);
    const { id } = new RunStore(ctx.db).create({ sessionId: "s", agent: "worker", name: "beta" });
    notifier({ id, name: "beta", agent: "worker" } as any, "failed", undefined);
    expect(sendMessage).toHaveBeenCalled();
  });

  it.each(["unrelated step label", "legacy chain"])("does not invent a stopped chain for a failed %s", kind => {
    const db = freshDb(), store = new RunStore(db), sendMessage = vi.fn();
    const { id } = store.create({ sessionId: "s", agent: "worker", phase: "step-1" });
    if (kind === "legacy chain") appendRunEvent(db, { runId: id, sessionId: "s", ts: Date.now(), type: "chain_steps", payload: { remaining: ["a later step"] } });
    store.finish(id, { status: "failed", result: "failed" });
    makeAsyncNotifier({ db, pi: { sendMessage } })(store.get(id), "failed", "failed");
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage.mock.calls[0][0].customType).toBe("spider.subagent_done");
    expect(sendMessage.mock.calls[0][1]).toEqual({ triggerTurn: true });
    db.close();
  });
});

it("waiting is not a completion notice and does not claim supervised delivery", () => {
  const db = freshDb(), store = new RunStore(db), sendMessage = vi.fn();
  onTestFinished(() => db.close());
  const { id } = store.create({ sessionId: "s", agent: "worker", name: "ask" });
  store.start(id);
  db.prepare("UPDATE runs SET status='waiting' WHERE id=?").run(id);
  appendRunEvent(db, { runId: id, sessionId: "s", ts: 1, type: "child_supervisor", payload: { version: 1 } });
  makeAsyncNotifier({ db, pi: { sendMessage } })(store.get(id), "waiting");
  expect(sendMessage).not.toHaveBeenCalled();
  expect(db.prepare("SELECT 1 FROM run_events WHERE run_id=? AND type='completion_delivered'").get(id)).toBeUndefined();
});
