/**
 * Integration tests for C4/C5/I1 production wiring fixes.
 * These tests MUST enter through the real production path, never calling
 * components directly (that would test the component, not the wiring).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { makeRunHandler } from "../actions/run";
import { MessageStore } from "../message-store";
import { RunStore } from "../run-store";
import { freshDb } from "./helpers/testutil";
import { appendRunEvent, setGlobalDbPathForTests } from "@spider/db-core";
import { cleanupScratch, scratchDbPath } from "@spider/db-core/testutil";
import { teardownCoordinators } from "../coordinators";

describe("Production Wiring Integration Tests", () => {
  const cleanups: Array<() => void> = [];

  beforeEach(() => {
    setGlobalDbPathForTests(scratchDbPath("production-wiring-global"));
  });

  afterEach(() => {
    for (const cleanup of cleanups) {
      try { cleanup(); } catch {}
    }
    cleanups.length = 0;
    setGlobalDbPathForTests(null);
    cleanupScratch();
  });

  describe("C4: Escalation notifier reaches orchestrator through production", () => {
    it.each([false, true])("posts the escalation at the right boundary (wait-capable: %s)", async waitCapable => {
      const db = freshDb();
      const sessionId = "test-escalation-sess";
      cleanups.push(() => { teardownCoordinators(sessionId); db.close(); });
      const sendMessage = vi.fn();
      const ctx = {
        db, pi: { sendMessage }, sessionId, cwd: process.cwd(),
        project: { projectKey: process.cwd(), dbPath: ":memory:" },
        models: { catalog: () => [], pick: () => null },
      };

      // Run through production. The fake replaces only the external child.
      const runHandler = makeRunHandler({ supervise: waitCapable, spawner: () => ({
        wait: () => new Promise(() => {}), kill() {}, detach() {},
        isAttached: () => true, steer: async () => ({ accepted: true }),
      }) });
      const { details: { run } } = await runHandler({ agent: "worker", task: "test", async: true }, ctx);
      const store = new RunStore(db);
      if (waitCapable) {
        expect(run.child_mode).toBe("rpc");
        appendRunEvent(db, { type: "child_supervisor", runId: run.id, sessionId, ts: 1, payload: { waitCapable: true } });
      }
      appendRunEvent(db, { type: "escalation", runId: run.id, sessionId, ts: 2,
        summary: "Test escalation", payload: { severity: "blocked" } });
      if (waitCapable) {
        expect(sendMessage).not.toHaveBeenCalled();
        expect(store.applyRpcWaitEdge(run.id, { status: "waiting", waitId: "first-wait", severity: "blocked", summary: "Test escalation" })).toBe(true);
      }

      expect(sendMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        customType: "spider.escalation",
        content: expect.stringContaining("Test escalation"),
        details: expect.objectContaining({ runId: run.id, severity: "blocked", ...(waitCapable ? { waiting: true } : {}) }),
      }), { triggerTurn: true });
    });
  });

  describe("C5: Polled messages actually delivered", () => {
    it("pollPendingMessages delivers via sendMessage, not dead event emit", async () => {
      const { openGlobal } = await import("@spider/db-core");
      const { pollPendingMessages } = await import("../intercom");
      
      const globalDb = openGlobal();
      const sessionId = "test-poll-sess";
      const sendMessage = vi.fn();
      const pi = { sendMessage };

      try {
        // Queue a message
        const store = new MessageStore(globalDb);
        const msgId = store.enqueue({
          fromSession: "other-sess",
          toSession: sessionId,
          kind: "test-msg",
          body: "hello via polling",
        });

        // Poll through production
        await pollPendingMessages(globalDb, sessionId, pi);

        // Verify delivery via sendMessage (user-visible)
        expect(sendMessage).toHaveBeenCalledWith(
          expect.objectContaining({
            customType: "spider.message_delivered",
            content: expect.stringContaining("hello via polling"),
          }),
          expect.objectContaining({ triggerTurn: true })
        );

        // Verify marked delivered
        const msg = globalDb.prepare("SELECT * FROM message_mirror WHERE id = ?").get(msgId) as any;
        expect(msg?.delivered_at).toBeTruthy();
      } finally {
        globalDb.close();
      }
    });

    it("failed delivery leaves message pending for retry", async () => {
      const { openGlobal } = await import("@spider/db-core");
      const { pollPendingMessages } = await import("../intercom");
      
      const globalDb = openGlobal();
      const sessionId = "test-retry-sess";
      const sendMessage = vi.fn(() => {
        throw new Error("Delivery failed");
      });
      const pi = { sendMessage };

      try {
        const store = new MessageStore(globalDb);
        const msgId = store.enqueue({
          fromSession: "other-sess",
          toSession: sessionId,
          kind: "retry",
          body: "should remain pending",
        });

        // Poll (will fail to deliver)
        await pollPendingMessages(globalDb, sessionId, pi).catch(() => {});

        // Verify NOT marked delivered (remains pending)
        const msg = globalDb.prepare("SELECT * FROM message_mirror WHERE id = ?").get(msgId) as any;
        expect(msg?.delivered_at).toBeNull();
      } finally {
        globalDb.close();
      }
    });
  });

});
