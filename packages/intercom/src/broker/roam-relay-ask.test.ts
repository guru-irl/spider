import { describe, expect, it, onTestFinished } from "vitest";
import type { HubLinkDelivery } from "../roam-link.js";
import { useLinkBroker, linkDelivery, remoteEndpoint, waitingSignal } from "./roam-link-fixture.js";
import { waitForLinkReply } from "./roam-link-client.js";

describe("negotiated waiter", () => {
  const negotiated = useLinkBroker();

  it("the negotiated waiter requires its generation and both pinned endpoints", async () => {
    const abort = new AbortController();
    onTestFinished(() => { abort.abort(); });
    try {
      const local = await negotiated.register("pinned-asker"), asker = await negotiated.lookup("pinned-asker");
      const recipient = remoteEndpoint("remote-replier");
      const waiting = waitingSignal();
      const generation = "negotiated-ask-generation";
      const pending = waitForLinkReply(negotiated.agentDir, { askId: "match-pins", asker, recipient, generation, timeoutMs: 60_000 }, waiting.ready, abort.signal);
      expect(await Promise.race([pending, waiting.promise])).toBe("waiting");
      const reply: HubLinkDelivery = { ...linkDelivery(asker, "matching-reply", recipient), delivery: "reply", replyTo: "match-pins", generation };
      for (const candidate of [
        { ...reply, generation: "retired-generation" },
        { ...reply, from: { ...recipient, machineId: "33333333-3333-4333-8333-333333333333" } },
        { ...reply, from: { ...recipient, endpointEpoch: "same-id-new-registration" } },
        { ...reply, from: { ...recipient, pin: { kind: "homed", homeEpoch: 5 } as const } },
        { ...reply, from: { ...recipient, scopeId: "other-scope" } },
        { ...reply, target: { ...asker, endpointEpoch: "wrong-asker-registration" } },
      ]) {
        const result = await negotiated.request({ kind: "deliver", delivery: candidate });
        expect(result.kind === "delivery" ? result.outcome : result).toMatchObject({ kind: "refused" });
      }
      expect(await negotiated.request({ kind: "deliver", delivery: reply })).toEqual({ kind: "delivery", outcome: { kind: "socket_delivered", id: "matching-reply" } });
      expect(await pending).toEqual({ kind: "askResult", outcome: { kind: "replied", id: "match-pins", replyId: "matching-reply",
        text: reply.message.text, originLabel: reply.originLabel } });
      local.send({ type: "list", requestId: "barrier" });
      await local.take("sessions");
      expect(local.frames.filter(frame => frame.type === "message")).toEqual([]);
    } finally { abort.abort(); }
  });

  it("the negotiated broker produces no_reply at its local deadline and refuses a late reply", async () => {
    await negotiated.register("unanswered-asker");
    const asker = await negotiated.lookup("unanswered-asker"), recipient = remoteEndpoint("remote-replier");
    const waiting = waitingSignal(), generation = "deadline-generation";
    const pending = waitForLinkReply(negotiated.agentDir, { askId: "expired-ask", asker, recipient, generation, timeoutMs: 120 }, waiting.ready);
    expect(await Promise.race([pending, waiting.promise])).toBe("waiting");
    expect(await pending).toEqual({ kind: "askResult", outcome: { kind: "no_reply", id: "expired-ask" } });
    expect(await negotiated.request({ kind: "deliver", delivery: { ...linkDelivery(asker, "late-reply", recipient),
      delivery: "reply", replyTo: "expired-ask", generation } })).toMatchObject({ outcome: { kind: "refused", code: "asker-no-longer-waiting" } });
  });


  it.each(["fenced", "re-registered"] as const)("a %s asker cannot inherit a negotiated waiter", async change => {
    const abort = new AbortController();
    onTestFinished(() => { abort.abort(); });
    try {
      const sessionId = `asker-${change}`;
      await negotiated.register(sessionId);
      const old = await negotiated.lookup(sessionId), recipient = remoteEndpoint("remote-replier");
      const waiting = waitingSignal(), generation = "original-generation";
      const pending = waitForLinkReply(negotiated.agentDir, { askId: "old-ask", asker: old, recipient, generation, timeoutMs: 60_000 }, waiting.ready, abort.signal);
      expect(await Promise.race([pending, waiting.promise])).toBe("waiting");
      let current = old;
      if (change === "fenced") {
        expect(await negotiated.request({ kind: "fenceResident", sessionId, fenceId: "relocate-fence" })).toMatchObject({ ok: true });
      } else {
        await negotiated.register(sessionId);
        current = await negotiated.lookup(sessionId);
        expect(current.endpointEpoch).not.toBe(old.endpointEpoch);
      }
      expect(await pending).toEqual({ kind: "askResult", outcome: { kind: "unknown", id: "old-ask" } });
      expect(await negotiated.request({ kind: "deliver", delivery: { ...linkDelivery(current, "old-reply", recipient),
        delivery: "reply", replyTo: "old-ask", generation } })).toMatchObject({ outcome: { kind: "refused" } });
    } finally { abort.abort(); }
  });
});
