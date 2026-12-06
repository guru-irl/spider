import { describe, it, expect, vi, beforeEach, afterEach, onTestFinished } from "vitest";
import { appendRunEvent, bus } from "@spider/db-core";
import { freshDb } from "./helpers/testutil";
import { emitEscalation } from "../run-events";
import { RunStore } from "../run-store";
import { RunEventTailer } from "../event-tailer";
import * as coordinators from "../coordinators";

describe("escalation notifier", () => {
  const cleanups: Array<() => void> = [];
  
  beforeEach(() => {
    // Clear all bus listeners before each test to ensure isolation
    const listeners = (bus as any).listeners;
    if (listeners?.clear) {
      listeners.clear();
    }
  });
  
  afterEach(() => {
    // Clean up all listeners and tailers
    for (const cleanup of cleanups) {
      try { cleanup(); } catch {}
    }
    cleanups.length = 0;
  });

  // Mutation: remove the `type === "escalation"` recognition → must fail
  it("an escalation row causes a notification", async () => {
    const db = freshDb();
    onTestFinished(() => db.close());
    const store = new RunStore(db);
    const runId = store.create({
      sessionId: "s1",
      agent: "worker",
      task: "blocked task",
      name: "tia-3",
    }).id;

    const sendMessage = vi.fn();
    const ctx = { db, pi: { sendMessage }, sessionId: "s1" };
    
    // Set up the real tailer
    const tailer = new RunEventTailer(db);
    tailer.track(runId);

    // Emit an escalation (this writes to run_events AND emits on bus immediately)
    emitEscalation(db, {
      runId,
      sessionId: "s1",
      severity: "warning",
      summary: "Check the manifest before another build.",
    });

    // Set up notifier AFTER emission to avoid counting the immediate bus.emit() 
    // from appendRunEvent — we want to test the tailer path specifically
    const cleanup = coordinators.setupEscalationNotifier(ctx, store);
    cleanups.push(cleanup, () => tailer.stop());

    // Manually poll once to emit the event via the tailer
    tailer.poll();
    

    expect(sendMessage).toHaveBeenCalledTimes(1);
    const [msg] = sendMessage.mock.calls[0];
    expect(msg.customType).toBe("spider.escalation");
    expect(msg.content).toBe(`Escalation "tia-3" (run ${runId}) · *worker* · warning\n\nCheck the manifest before another build.`);
  });

  // Mutation: notify on every type → must fail
  it("a non-escalation row does NOT notify", async () => {
    const db = freshDb();
    onTestFinished(() => db.close());
    const store = new RunStore(db);
    const runId = store.create({
      sessionId: "s2",
      agent: "worker",
      task: "normal task",
    }).id;

    const sendMessage = vi.fn();
    const ctx = { db, pi: { sendMessage }, sessionId: "s2" };
    
    const tailer = new RunEventTailer(db);
    tailer.track(runId);

    // Emit a tool_result (not an escalation)
    db.prepare(`INSERT INTO run_events (run_id, session_id, ts, type, summary) VALUES (?, ?, ?, ?, ?)`)
      .run(runId, "s2", Date.now(), "tool_result", "Completed");

    // Set up notifier after emission
    const cleanup = coordinators.setupEscalationNotifier(ctx, store);
    cleanups.push(cleanup, () => tailer.stop());

    tailer.poll();

    expect(sendMessage).not.toHaveBeenCalled();
  });

  // Mutation: drop the cancelled check → must fail
  it("an escalation on a CANCELLED run does NOT notify", async () => {
    const db = freshDb();
    onTestFinished(() => db.close());
    const store = new RunStore(db);
    const runId = store.create({
      sessionId: "s3",
      agent: "worker",
      task: "task to be cancelled",
    }).id;

    // Mark the run as cancelled
    store.cancel(runId, "user killed it");

    const sendMessage = vi.fn();
    const ctx = { db, pi: { sendMessage }, sessionId: "s3" };
    
    const tailer = new RunEventTailer(db);
    tailer.track(runId);

    // Emit an escalation after cancellation
    emitEscalation(db, {
      runId,
      sessionId: "s3",
      severity: "blocked",
      summary: "Late escalation from cancelled run",
    });

    // Set up notifier after emission
    const cleanup = coordinators.setupEscalationNotifier(ctx, store);
    cleanups.push(cleanup, () => tailer.stop());

    tailer.poll();

    expect(sendMessage).not.toHaveBeenCalled();
  });
});

function waitingNoticeFixture(attached = true) {
  const db = freshDb(), store = new RunStore(db);
  const sessionId = "waiting-owner";
  const { id } = store.create({ sessionId, agent: "worker", name: "choose-option" });
  store.start(id);
  store.setLaunch(id, { childMode: "rpc" });
  appendRunEvent(db, { runId: id, sessionId, ts: 1, type: "child_supervisor", payload: { version: 1, waitCapable: true } });
  const sendMessage = vi.fn(), notify = vi.fn(), ctx = { db, sessionId, pi: { sendMessage }, ui: { notify }, mode: "rpc" };
  const tailer = new RunEventTailer(db);
  tailer.track(id);
  const off = coordinators.setupEscalationNotifier(ctx, store);
  const handle = { durable: true, isAttached: () => attached, wait: async () => ({ exitCode: 0 }), kill() {}, detach() {},
    steer: async () => ({ accepted: true }) };
  coordinators.registerChild(sessionId, id, handle);
  onTestFinished(() => { off(); tailer.stop(); coordinators.teardownCoordinators(sessionId); db.close(); });
  const raw = (severity: "question" | "warning", summary: string) => emitEscalation(db, { runId: id, sessionId, severity, summary });
  const wait = (waitId: string, summary: string) => store.applyRpcWaitEdge(id, { status: "waiting", waitId, severity: "question", summary });
  const claimed = () => db.prepare("SELECT json_extract(payload,'$.waitId') AS waitId FROM run_events WHERE run_id=? AND type='waiting_notice_delivered' ORDER BY id").all(id);
  return { db, store, sessionId, id, ctx, sendMessage, notify, raw, wait, tailer, claimed, attach: () => { attached = true; } };
}

it("posts one actionable notice per committed wait across bus, tailer and adoption", () => {
  const f = waitingNoticeFixture();
  f.raw("question", "Question superseded before settling");
  expect(f.sendMessage).not.toHaveBeenCalled();
  f.raw("warning", "Heads up");
  expect(f.sendMessage).toHaveBeenCalledTimes(1);
  expect(f.sendMessage.mock.calls[0][0].details).toMatchObject({ severity: "warning", summary: "Heads up" });
  f.wait("wait-a", "Which option?");
  f.tailer.poll();
  coordinators.notifyCurrentWait(f.ctx, f.store, f.id);
  const asks = f.sendMessage.mock.calls.filter(([m]) => m.details.severity === "question");
  expect(asks).toEqual([[expect.objectContaining({ customType: "spider.escalation", content: expect.stringContaining(f.id),
    details: expect.objectContaining({ waiting: true, runId: f.id, name: "choose-option", summary: "Which option?" }) }), { triggerTurn: true }]]);
  expect(f.claimed()).toEqual([{ waitId: "wait-a" }]);
  const hint = "Waiting for your reply. Use `spider message` to reply to this run.";
  expect(asks[0][0].content).toContain(hint);
  const waitFallbacks = f.notify.mock.calls.filter(([text]) => text.includes(f.id));
  expect(waitFallbacks).toEqual([[expect.stringContaining(hint), "warning"]]);
});

it("commits the wait claim before calling Pi", () => {
  const f = waitingNoticeFixture(false);
  f.wait("wait-a", "Which option?");
  f.attach();
  const observed: unknown[] = [];
  f.sendMessage.mockImplementation(() => observed.push({ inTransaction: f.db.raw.inTransaction, claims: f.claimed() }));
  f.db.transaction(() => {
    coordinators.notifyCurrentWait(f.ctx, f.store, f.id);
    expect(observed).toEqual([]);
  })();
  expect(observed).toEqual([{ inTransaction: false, claims: [{ waitId: "wait-a" }] }]);
});

it("adoption skips stale waits and releases the claim after a failed send", () => {
  const f = waitingNoticeFixture(false);
  f.wait("stale", "Old question");
  f.store.applyRpcWaitEdge(f.id, { status: "running" });
  f.wait("current", "New question");
  expect(f.sendMessage).not.toHaveBeenCalled();
  f.attach();
  f.sendMessage.mockImplementationOnce(() => { throw new Error("fixture send failure"); });
  coordinators.notifyCurrentWait(f.ctx, f.store, f.id);
  expect(f.sendMessage).toHaveBeenCalledTimes(1);
  expect(f.claimed()).toEqual([]);
  f.tailer.poll();
  expect(f.sendMessage.mock.calls.map(([msg]) => msg.details.summary)).toEqual(["New question", "New question"]);
  expect(f.claimed()).toEqual([{ waitId: "current" }]);
  f.store.cancel(f.id, "stopped");
  bus.emit({ runId: f.id, sessionId: f.sessionId, type: "status", ts: 10, payload: { status: "waiting", waitId: "current" } });
  coordinators.notifyCurrentWait(f.ctx, f.store, f.id);
  expect(f.sendMessage).toHaveBeenCalledTimes(2);
});

it("a cancelled wait is not delivered for the first time during replay", () => {
  const f = waitingNoticeFixture(false);
  f.wait("cancelled", "Never ask this");
  f.store.cancel(f.id, "stopped");
  f.attach();
  f.tailer.poll();
  expect(f.sendMessage).not.toHaveBeenCalled();
  expect(f.claimed()).toEqual([]);
});
