import type { LinkDelivery, LinkRefusalCode, LinkResult } from "../roam-link.js";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { channel } from "node:diagnostics_channel";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startTestBroker, stopTestBroker, testBrokerEnv, testTmpDir } from "../test-support.js";
import { decodeRelayPoll, encodeRelayPoll, isRelayResult, RELAY_POLL_CALL_MS, type RelayPoll, type RelayResult, type RelaySubmit } from "../relay-protocol.js";
import { IntercomClient } from "./client.js";
import { createRelayLinks, outboxFits } from "./relay-links.js";
import { decodeNegotiatedPoll, decodeNegotiatedReply, listV0RelayLinks, pollV0RelayBroker, submitV0Relay } from "./roam-relay-client.js";
import { requestV0Broker } from "./roam-v0-client.js";
import { linkDelivery, useLinkBroker } from "./roam-link-fixture.js";

const relay = { machineId: "relay.invalid", alias: "relay.invalid" };
const origin = { machineId: "origin.invalid", address: { sessionId: "sender", scopeId: null },
  name: "origin", homeEpoch: 1, endpointEpoch: "origin-epoch" };
const submission = (id: string): RelaySubmit => ({ type: "submit", kind: "send", from: origin,
  target: { machineId: relay.machineId, selector: { by: "id", value: "recipient" } },
  message: { id, timestamp: 1, text: "test message" } });
const delivered = (id: string): RelayResult => ({ type: "result", messageId: id, attempted: true,
  outcome: { kind: "socket_delivered", id } });
const poll = (pollId: string, holdMs: RelayPoll["holdMs"] = 20_000, results: readonly RelayResult[] = [], linkId = "link-1"): RelayPoll => ({
  holdMs, hello: { type: "hello", version: 1, relay, toMachineId: origin.machineId, linkId, pollId },
  reach: { type: "reach", peers: [relay] }, results,
});

function fixture() {
  vi.useFakeTimers({ now: 0 });
  return createRelayLinks({ now: Date.now, wallNow: Date.now, later(ms, fn) { const timer = setTimeout(fn, ms); return () => clearTimeout(timer); } });
}

afterEach(() => vi.useRealTimers());

describe("held relay polls", () => {
  it("holds an empty poll and wakes early for a live submission", async () => {
    const links = fixture();
    let settled = false;
    const empty = links.poll(poll("empty")).then(reply => { settled = true; return reply; });
    await vi.advanceTimersByTimeAsync(19_999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await empty).toMatchObject({ ready: { ok: true, pollId: "empty" }, submissions: [] });

    const pending = links.poll(poll("held"));
    const send = links.submit(relay.machineId, submission("early"));
    const early = await pending;
    expect(early.submissions.map(value => value.message.id)).toEqual(["early"]);
    expect(Date.now()).toBe(20_000);
    await links.poll(poll("result", 0, [delivered("early")]));
    expect(await send).toEqual(delivered("early"));
    links.close();
  });

  it("hands a submission to exactly one of two competing calls", async () => {
    const links = fixture();
    await links.poll(poll("announce", 0));
    const send = links.submit(relay.machineId, submission("once"));
    const held = links.poll(poll("held"));
    const quick = links.poll(poll("quick", 0));
    const [heldReply, resultCallReply] = await Promise.all([held, quick]);
    expect(heldReply.ready).toMatchObject({ ok: true, pollId: "held" });
    expect(resultCallReply.ready).toMatchObject({ ok: true, pollId: "quick" });
    expect([...heldReply.submissions, ...resultCallReply.submissions].map(s => s.message.id)).toEqual(["once"]);
    await links.poll(poll("result", 0, [delivered("once")]));
    expect(await send).toEqual(delivered("once"));
    links.close();
  });

  it("returns empty when a submission arrives at the hold deadline before the timer runs", async () => {
    const links = fixture();
    const held = links.poll(poll("hold"));
    vi.setSystemTime(20_000);
    const send = links.submit(relay.machineId, submission("after-hold"));
    expect((await held).submissions).toEqual([]);
    expect((await links.poll(poll("next", 0))).submissions.map(s => s.message.id)).toEqual(["after-hold"]);
    await links.poll(poll("result", 0, [delivered("after-hold")]));
    expect(await send).toEqual(delivered("after-hold"));
    links.close();
  });

  it("takes a waiting submission in a hold-0 call with no held call", async () => {
    const links = fixture();
    await links.poll(poll("announce", 0));
    const send = links.submit(relay.machineId, submission("waiting"));
    const reply = await links.poll(poll("take", 0));
    expect(reply.submissions.map(s => s.message.id)).toEqual(["waiting"]);
    expect(Date.now()).toBe(0);
    await links.poll(poll("result", 0, [delivered("waiting")]));
    expect(await send).toEqual(delivered("waiting"));
    links.close();
  });

  it("refuses overflow across handed-off and waiting submissions", async () => {
    const links = fixture();
    const held = links.poll(poll("held"));
    const first = links.submit(relay.machineId, submission("first"));
    expect((await held).submissions.map(s => s.message.id)).toEqual(["first"]);
    const waiting = Array.from({ length: 15 }, (_, i) => links.submit(relay.machineId, submission(`waiting-${i}`)));
    const seventeenth = links.submit(relay.machineId, submission("seventeenth"));
    // Advancing just the hand-off deadline also makes this test terminate if
    // overflow is wrongly accepted, without mistaking expiry for relay-busy.
    await vi.advanceTimersByTimeAsync(2000);
    expect(await seventeenth).toMatchObject({ attempted: false, outcome: { code: "relay-busy" } });
    links.close();
    await Promise.all([first, ...waiting]);
  });

  it.each(["abort", "deadline"])("keeps handed slots occupied after the sender's %s", async endedBy => {
    const links = fixture();
    const oldIds = Array.from({ length: 16 }, (_, i) => `old-${i}`);
    const newIds = Array.from({ length: 16 }, (_, i) => `new-${i}`);
    const aborts = oldIds.map(() => new AbortController());
    try {
      await links.poll(poll("announce", 0));
      const old = oldIds.map((id, i) => links.submit(relay.machineId, submission(id), aborts[i].signal, 5000));
      expect((await links.poll(poll("take-old", 0))).submissions.map(s => s.message.id)).toEqual(oldIds);
      if (endedBy === "abort") aborts.forEach(abort => abort.abort());
      else await vi.advanceTimersByTimeAsync(5000);
      expect((await Promise.all(old)).map(result => result.outcome)).toEqual(oldIds.map(id => ({ kind: "unknown", id })));

      const blocked = newIds.map(id => links.submit(relay.machineId, submission(id)));
      await vi.advanceTimersByTimeAsync(2000);
      expect((await Promise.all(blocked)).map(result => [result.attempted, result.outcome])).toEqual(
        newIds.map(() => [false, { kind: "refused", code: "relay-busy" }]),
      );
      expect((await links.poll(poll("still-full", 0))).submissions).toEqual([]);
      expect(links.list()[0]).toMatchObject({ state: "up", linkId: "link-1" });

      const settled = await links.poll(poll("finish-old", 0, oldIds.map(delivered)));
      expect(settled.ready.ok).toBe(true);
      const resumed = newIds.map(id => links.submit(relay.machineId, submission(id)));
      expect((await links.poll(poll("take-new", 0))).submissions.map(s => s.message.id)).toEqual(newIds);
      await links.poll(poll("finish-new", 0, newIds.map(delivered)));
      expect(await Promise.all(resumed)).toEqual(newIds.map(delivered));
    } finally { links.close(); }
  });

  it("does not hand off an expired submission", async () => {
    const links = fixture();
    await links.poll(poll("announce", 0));
    const expired = links.submit(relay.machineId, submission("expired"));
    // The poll can become runnable after the deadline but before the timer callback.
    vi.setSystemTime(2000);
    const next = await links.poll(poll("next", 0));
    expect(next.submissions).toEqual([]);
    expect(await expired).toEqual({ type: "result", messageId: "expired", attempted: false,
      outcome: { kind: "refused", code: "handoff-expired" } });
    links.close();
  });

  it("reports a withdrawn link as unavailable before hand-off", async () => {
    const links = fixture();
    try {
      await links.poll(poll("announce", 0));
      const stop = new AbortController();
      const quick = links.poll(poll("quick", 0), stop.signal, () => new Promise(resolve => {
        stop.signal.addEventListener("abort", () => resolve(), { once: true });
      }));
      const waiting = links.submit(relay.machineId, submission("waiting"));
      stop.abort();
      await quick;
      expect(await waiting).toMatchObject({ attempted: false, outcome: { kind: "refused", code: "relay-stopping" } });
      expect(await links.submit(relay.machineId, submission("link-gone"))).toMatchObject({ attempted: false,
        outcome: { kind: "refused", code: "relay-stopping" } });
    } finally { links.close(); }
  });

  it.each(["ask-timeout-too-short", "handoff-expired"] as const)("accepts %s only before attempted delivery", code => {
    const result = { type: "result", messageId: "not-delivered", attempted: false, outcome: { kind: "refused", code } } as const;
    expect(isRelayResult(result)).toBe(true);
    expect(decodeRelayPoll(encodeRelayPoll(poll("result", 0, [result])), 0).results).toEqual([result]);
    expect(isRelayResult({ ...result, attempted: true })).toBe(false);
  });

  it("refuses a waiting offer before the result budget expires", async () => {
    const links = fixture();
    try {
      await links.poll(poll("announce", 0));
      let result: RelayResult | undefined;
      const send = links.submit(relay.machineId, submission("short-budget"), undefined, 1000)
        .then(value => { result = value; });
      await vi.advanceTimersByTimeAsync(749);
      expect(result).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(result).toMatchObject({ attempted: false, outcome: { kind: "refused" } });
      expect((await links.poll(poll("after-expiry", 0))).submissions).toEqual([]);
      await send;
    } finally { links.close(); }
  });

  it("expires the result wait after hand-off as unknown", async () => {
    const links = fixture();
    await links.poll(poll("announce", 0));
    const send = links.submit(relay.machineId, submission("late"));
    expect((await links.poll(poll("take", 0))).submissions).toHaveLength(1);
    const next = links.poll(poll("next"));
    // A tardy result isn't authoritative just because its event runs first.
    vi.setSystemTime(20_000);
    await links.poll(poll("result", 0, [delivered("late")]));
    expect(await send).toMatchObject({ attempted: true, outcome: { kind: "unknown", id: "late" } });
    expect(links.list()[0].messagesCarried).toBe(0);
    links.close();
    await next;
  });

  it("keeps an active call up and expires 10 seconds after the last normal call ends", async () => {
    const links = fixture();
    const held = links.poll(poll("held"));
    await vi.advanceTimersByTimeAsync(5000);
    const quick = await links.poll(poll("quick", 0));
    expect(quick.ready.ok).toBe(true);
    await vi.advanceTimersByTimeAsync(14_999);
    expect(links.list()[0]).toMatchObject({ state: "up", sinceMs: 0, lastCallMs: 5000 });
    await vi.advanceTimersByTimeAsync(1);
    expect((await held).submissions).toEqual([]);
    await vi.advanceTimersByTimeAsync(9999);
    expect(links.list()[0].state).toBe("up");
    await vi.advanceTimersByTimeAsync(1);
    expect(links.list()[0]).toMatchObject({ state: "down", sinceMs: 30_000, lastCallMs: 5000 });
    links.close();
  });

  it("keeps hand-off, hold, and grace on elapsed time across wall-clock steps", async () => {
    const epoch = 1_700_000_000_000;
    vi.useFakeTimers({ now: epoch, toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    const clock = { now: () => performance.now(), wallNow: Date.now,
      later(ms: number, fn: () => void) { const timer = setTimeout(fn, ms); return () => clearTimeout(timer); } };
    const links = createRelayLinks(clock);
    try {
      await links.poll(poll("announce", 0));
      const waiting = links.submit(relay.machineId, submission("waiting"));
      vi.setSystemTime(epoch + 60_000);
      expect((await links.poll(poll("take", 0))).submissions.map(s => s.message.id)).toEqual(["waiting"]);
      await links.poll(poll("result", 0, [delivered("waiting")]));
      expect(await waiting).toEqual(delivered("waiting"));
      expect(links.list()[0]).toMatchObject({ sinceMs: epoch, lastCallMs: epoch + 60_000 });

      const held = links.poll(poll("hold"));
      await vi.advanceTimersByTimeAsync(19_999);
      vi.setSystemTime(epoch + 120_000);
      const send = links.submit(relay.machineId, submission("wake"));
      expect((await held).submissions.map(s => s.message.id)).toEqual(["wake"]);
      await links.poll(poll("finish", 0, [delivered("wake")]));
      expect(await send).toEqual(delivered("wake"));

      await vi.advanceTimersByTimeAsync(9999);
      vi.setSystemTime(epoch + 180_000);
      expect(links.list()[0].state).toBe("up");
      await vi.advanceTimersByTimeAsync(1);
      expect(links.list()[0]).toMatchObject({ state: "down", sinceMs: epoch + 180_001, lastCallMs: epoch + 120_000 });
    } finally { links.close(); }
  });

  it.each([20_000, 0] as const)("drops immediately when the %i ms call closes without its reply", async holdMs => {
    const links = fixture();
    const heldAbort = new AbortController(), quickAbort = new AbortController();
    const held = links.poll(poll("held"), heldAbort.signal);
    const quick = links.poll(poll("quick", 0), quickAbort.signal, async () => {
      await new Promise<void>(resolve => quickAbort.signal.addEventListener("abort", () => resolve(), { once: true }));
    });
    expect(links.list()[0].state).toBe("up");
    (holdMs === 20_000 ? heldAbort : quickAbort).abort();
    expect(links.list()[0].state).toBe("down");
    expect(Date.now()).toBe(0);
    heldAbort.abort(); quickAbort.abort();
    await Promise.all([held, quick]);
    expect(vi.getTimerCount()).toBe(0);
    links.close();
  });

  it("refuses a second active call of the same kind", async () => {
    const links = fixture();
    const held = links.poll(poll("held"));
    expect(await links.poll(poll("another-held"))).toMatchObject({ ready: { ok: false, code: "relay-busy" }, submissions: [] });
    let endQuick!: () => void;
    const quick = links.poll(poll("quick", 0), undefined, () => new Promise<void>(resolve => { endQuick = resolve; }));
    expect(await links.poll(poll("another-quick", 0))).toMatchObject({ ready: { ok: false, code: "relay-busy" }, submissions: [] });
    endQuick();
    await quick;
    expect(links.list()[0].state).toBe("up");
    links.close();
    await held;
  });

  it("ignores duplicate and old-generation results", async () => {
    const links = fixture();
    const old = links.poll(poll("take-old"));
    const lost = links.submit(relay.machineId, submission("lost"));
    expect((await old).submissions).toHaveLength(1);
    const abort = new AbortController();
    const waiting = links.poll(poll("wait-old"), abort.signal);
    abort.abort();
    await waiting;

    await links.poll(poll("announce-new", 0, [], "link-2"));
    let settled = false;
    const current = links.submit(relay.machineId, submission("lost")).then(result => { settled = true; return result; });
    expect((await links.poll(poll("take-new", 0, [], "link-2"))).submissions).toHaveLength(1);
    const late = await links.poll(poll("late-result", 0, [delivered("lost")]));
    expect(late).toMatchObject({ ready: { ok: false }, submissions: [] });
    expect(settled).toBe(false);
    expect((await lost).outcome).toEqual({ kind: "unknown", id: "lost" });
    await links.poll(poll("new-result", 0, [delivered("lost"), delivered("lost")], "link-2"));
    expect(await current).toEqual(delivered("lost"));
    expect(links.list()[0]).toMatchObject({ linkId: "link-2", messagesCarried: 1 });
    links.close();
  });

  it("removes a cancelled local wait without re-offering an already handed-off message", async () => {
    const links = fixture();
    await links.poll(poll("announce", 0));
    const abortWaiting = new AbortController();
    const waiting = links.submit(relay.machineId, submission("cancelled"), abortWaiting.signal);
    abortWaiting.abort();
    expect(await waiting).toMatchObject({ attempted: false });
    expect((await links.poll(poll("empty", 0))).submissions).toEqual([]);
    const abortHanded = new AbortController();
    const handed = links.submit(relay.machineId, submission("handed"), abortHanded.signal);
    expect((await links.poll(poll("take", 0))).submissions).toHaveLength(1);
    abortHanded.abort();
    expect(await handed).toMatchObject({ attempted: true, outcome: { kind: "unknown", id: "handed" } });
    expect((await links.poll(poll("empty-again", 0))).submissions).toEqual([]);
    links.close();
  });
});

describe.runIf(process.platform === "linux" && process.env.GITHUB_ACTIONS === "true")("packed private relay broker", () => {
  it("hands off a live origin's submission and reports an aborted overlapping call", async () => {
    const env = testBrokerEnv(), agentDir = env.PI_CODING_AGENT_DIR!;
    const broker = startTestBroker(process.execPath, ["dist/intercom/broker.mjs"], { env, stdio: ["pipe", "pipe", "pipe"] });
    const client = new IntercomClient();
    const abort = new AbortController();
    let inFlight: Promise<unknown> | undefined;
    try {
      const [startup] = await once(broker.stdout, "data");
      expect(String(startup)).toContain("Intercom broker started");
      await client.connect({ address: origin.address, name: origin.name, cwd: "/fixture", model: "fixture",
        startedAt: 1, lastActivity: 1, pid: process.pid, v0HomeEpoch: origin.homeEpoch }, "fixture-origin");
      const local = await requestV0Broker(agentDir, { kind: "lookup", scopeId: null, selector: { by: "id", value: origin.address.sessionId } });
      if (local.kind !== "matches" || local.targets.length !== 1) throw new Error("fixture origin was not registered");
      await pollV0RelayBroker(agentDir, poll("announce", 0));
      const held = pollV0RelayBroker(agentDir, poll("take"));
      inFlight = held;
      const sent = { ...submission("packed"), from: { machineId: origin.machineId, ...local.targets[0] } };
      const result = submitV0Relay(agentDir, relay.machineId, sent);
      expect((await held).submissions).toEqual([sent]);
      const beforeOverlap = (await listV0RelayLinks(agentDir))[0].lastCallMs!;
      await vi.waitFor(() => expect(Date.now()).toBeGreaterThan(beforeOverlap));
      const overlap = pollV0RelayBroker(agentDir, poll("overlap"), abort.signal);
      inFlight = overlap;
      await vi.waitFor(async () => expect((await listV0RelayLinks(agentDir))[0].lastCallMs).toBeGreaterThan(beforeOverlap));
      expect(await pollV0RelayBroker(agentDir, poll("result", 0, [delivered("packed")]))).toMatchObject({ ready: { ok: true, pollId: "result" } });
      expect(await result).toEqual(delivered("packed"));
      await vi.waitFor(async () => expect((await listV0RelayLinks(agentDir))[0]).toMatchObject({ state: "up", messagesCarried: 1 }));
      abort.abort();
      await overlap;
      await vi.waitFor(async () => expect((await listV0RelayLinks(agentDir))[0].state).toBe("down"));
    } finally {
      abort.abort();
      await client.disconnect();
      await stopTestBroker(broker);
      await inFlight;
    }
  });
});


const negotiatedHeader = { hubId: relay.machineId, machineId: origin.machineId, generation: "new-1", brokerInstanceId: "broker-1" };
const newOffer = (id: string, generation = "new-1"): LinkDelivery => ({ kind: "deliver", delivery: "send", generation,
  operationId: id, toMachineId: relay.machineId,
  from: { machineId: origin.machineId, scopeId: null, sessionId: "sender", endpointEpoch: "e", pin: { kind: "resident" } },
  target: { machineId: relay.machineId, scopeId: null, sessionId: "recipient", endpointEpoch: "e", pin: { kind: "resident" } },
  message: { id: `m-${id}`, timestamp: 1, text: "hello" } });
const newResult = (id: string): Extract<LinkResult, { for: "deliver" }> => ({ kind: "result", machineId: relay.machineId, generation: "new-1", operationId: id,
  for: "deliver", outcome: { kind: "socket_delivered", id: `m-${id}` } });

function negotiated() {
  const links = fixture();
  let count = 0;
  return { links,
    hold: (generation = "new-1", recheck: (offer: LinkDelivery) => Promise<true | LinkRefusalCode> = async () => true) => links.pollLink({ ...negotiatedHeader,
      generation, pollId: `p-${++count}`, holdMs: 20_000 }, { recheck: offer => recheck(offer as LinkDelivery) }),
    result: (result: LinkResult, header = negotiatedHeader) => links.pollLink({ ...header,
      pollId: `p-${++count}`, holdMs: 0, result }, { recheck: async () => true }),
    send: (id: string, until = 5000) => links.submitLink(relay.machineId, newOffer(id), until),
  };
}

describe("negotiated box outbox", () => {
  it("ignores added poll metadata but still correlates every reply", () => {
    const frame = (value: object) => Buffer.from(JSON.stringify(value) + "\n");
    const request = { ...negotiatedHeader, holdMs: 20_000 as const, pollId: "poll-extra" };
    expect(decodeNegotiatedPoll(frame({ ...request, diagnostics: { queueDepth: 1 } }))).toEqual(request);
    const { holdMs: _, ...header } = request;
    expect(decodeNegotiatedReply(frame({ ...header, ok: true, diagnostics: { queueDepth: 1 } }), request))
      .toEqual({ ok: true, submissions: [] });
    expect(() => decodeNegotiatedReply(frame({ ...header, ok: true, generation: "old" }), request)).toThrow();
    expect(() => decodeNegotiatedPoll(frame({ ...request, result: newResult("inline") }))).toThrow();
  });
  it("emits only timing metadata in submission, pickup and acknowledgement order", async () => {
    const delivery = channel("spider.intercom.delivery");
    const events: Record<string, unknown>[] = [];
    const capture = (event: unknown) => { events.push(event as Record<string, unknown>); };
    delivery.subscribe(capture);
    const { links, hold, send, result } = negotiated();
    try {
      const held = hold(), pending = send("timed");
      expect((await held).submissions).toEqual([newOffer("timed")]);
      await result(newResult("timed"));
      expect(await pending).toEqual(newResult("timed"));
      expect(events.map(({ messageId, phase }) => ({ messageId, phase }))).toEqual([
        { messageId: "m-timed", phase: "admitted" },
        { messageId: "m-timed", phase: "pickedUp" },
        { messageId: "m-timed", phase: "acknowledged" },
      ]);
      for (const event of events) {
        expect(Object.keys(event).sort()).toEqual(["messageId", "monotonicNs", "phase"]);
        expect(typeof event.monotonicNs).toBe("bigint");
      }
    } finally { delivery.unsubscribe(capture); links.close(); }
  });

  it("includes the final encoded byte at 4 MiB and rejects one byte more", () => {
    // Valid deliveries reserve label space, so their 16 slots fill before this byte boundary.
    expect(outboxFits(4 * 1024 * 1024 - 262_144, 262_144, 15)).toBe(true);
    expect(outboxFits(4 * 1024 * 1024 - 262_143, 262_144, 15)).toBe(false);
  });

  it("picks three queued offers in one held reply before the handoff limit", async () => {
    const { links, hold, send } = negotiated();
    const initial = hold();
    await vi.advanceTimersByTimeAsync(20_000);
    expect((await initial).submissions).toEqual([]);
    const start = Date.now();
    const ids = ["one", "two", "three"];
    const offers = ids.map(id => send(id, start + 5000));
    try {
      const picked = hold("new-1", async () => {
        // test-lessons-allow T7: The fixture uses fake timers to model an admission delay.
        await new Promise<void>(resolve => setTimeout(resolve, 300));
        return true;
      });
      await vi.advanceTimersByTimeAsync(1000);
      expect((await picked).submissions.map(offer => offer.operationId)).toEqual(ids);
      // test-lessons-allow T6: Date.now is controlled by the fixture's fake clock.
      expect(Date.now() - start).toBeLessThan(2000);
    } finally { links.close(); await Promise.all(offers); }
  });

  it("delivers an offer after a five-second gap between held polls", async () => {
    const { links, hold, send, result } = negotiated();
    const initial = hold();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await initial).toEqual({ ok: true, submissions: [] });
    const message = send("after-gap", Date.now() + 15_000);
    try {
      await vi.advanceTimersByTimeAsync(5000);
      let picked: unknown;
      const pickup = hold().then(reply => { picked = reply; });
      try {
        await vi.advanceTimersByTimeAsync(0);
        expect(picked).toMatchObject({ submissions: [newOffer("after-gap")] });
        const ack = newResult("after-gap");
        await result(ack);
        expect(await message).toEqual(ack);
      } finally { links.close(); await pickup; }
    } finally { links.close(); await message; }
  });

  it("accepts up to four concurrent result calls without taking the held lane", async () => {
    const { links, hold } = negotiated();
    const held = hold();
    const writes: (() => void)[] = [];
    const send = (id: string) => links.pollLink({ ...negotiatedHeader, pollId: id, holdMs: 0, result: newResult(id) }, {
      recheck: () => true,
      writeReply: () => new Promise<void>(resolve => { writes.push(resolve); }),
    });
    try {
      const results = ["first", "second", "third", "fourth"].map(send);
      expect(writes).toHaveLength(4);
      expect(await send("fifth")).toEqual({ ok: false, code: "relay-busy", submissions: [] });
      expect((await hold()).ok).toBe(false);
      for (const done of writes) done();
      expect((await Promise.all(results)).every(reply => reply.ok)).toBe(true);
    } finally { links.close(); await held; }
  });

  it("keeps a retired generation out after the poll call budget elapses", async () => {
    const { links, hold } = negotiated();
    const old = hold();
    const firstLive = hold("new-2");
    try {
      expect((await old).ok).toBe(false);
      await vi.advanceTimersByTimeAsync(20_000);
      expect((await firstLive).ok).toBe(true);
      const live = hold("new-2");
      await vi.advanceTimersByTimeAsync(RELAY_POLL_CALL_MS - 20_000 + 1);
      const stale = hold();
      await vi.advanceTimersByTimeAsync(20_000);
      expect(await stale).toEqual({ ok: false, code: "unreachable", submissions: [] });
      expect(await live).toEqual({ ok: true, submissions: [] });
    } finally { links.close(); }
  });

  it("sixteen slots include handed-off work, even after the caller times out", async () => {
    const { links, hold, send, result } = negotiated();
    const held = hold(), picked = send("picked", 500);
    expect((await held).submissions).toEqual([newOffer("picked")]);
    await vi.advanceTimersByTimeAsync(500);
    expect(await picked).toMatchObject({ outcome: { kind: "unknown", id: "m-picked" } });
    const waiting = Array.from({ length: 15 }, (_, i) => send(`wait-${i}`));
    const overflow = send("overflow");
    await vi.advanceTimersByTimeAsync(2000);
    expect(await overflow).toMatchObject({ outcome: { kind: "refused", id: "m-overflow", code: "outbox-full" } });
    expect((await result(newResult("picked"))).submissions).toEqual([]);
    links.close();
    await Promise.all(waiting);
  });

  it("rechecks before pickup, wakes immediately, and does not replay uncertain work", async () => {
    const { links, hold, send, result } = negotiated();
    expect(await send("not-up")).toMatchObject({ outcome: { code: "relay-stopping" } });
    const polls = [hold("new-1", async offer => offer.operationId === "changed" ? "changed" : true)];
    let changed: unknown;
    const rejected = send("changed").then(result => { changed = result; });
    const picked = send("picked");
    await vi.advanceTimersByTimeAsync(0);
    expect(changed).toMatchObject({ outcome: { code: "changed" } });
    await rejected;
    const sentIds = (await polls[0]).submissions.map(offer => offer.operationId);
    expect(Date.now()).toBe(0);
    expect((await result({ ...newResult("picked"), outcome: { kind: "socket_delivered", id: "another" } })).submissions).toEqual([]);
    links.retire("new-1");
    expect(await picked).toMatchObject({ outcome: { kind: "unknown", id: "m-picked" } });
    const reopened = hold("new-2");
    expect((await result(newResult("picked"))).ok).toBe(false);
    await vi.advanceTimersByTimeAsync(20_000);
    sentIds.push(...(await reopened).submissions.map(offer => offer.operationId));
    expect(sentIds).toEqual(["picked"]);
    links.close();
  });

  it("expires at the shorter caller deadline while pickup is rechecking the registration", async () => {
    const { links, hold, send } = negotiated();
    let release!: () => void;
    const held = hold("new-1", () => new Promise(resolve => { release = () => resolve(true); }));
    let outcome: unknown;
    const short = send("short", 100).then(result => { outcome = result; });
    await vi.advanceTimersByTimeAsync(100);
    expect(outcome).toMatchObject({ outcome: { code: "handoff-expired", id: "m-short" } });
    await short;
    release();
    await vi.advanceTimersByTimeAsync(19_900);
    expect((await held).submissions).toEqual([]);
    links.close();
  });

  it("settles a correlated result without using or disturbing the held lane", async () => {
    const { links, hold, send, result } = negotiated();
    const first = hold();
    const picked = send("one");
    await first;
    const next = hold();
    const r = newResult("one");
    expect((await result(r)).submissions).toEqual([]);
    expect(await picked).toEqual(r);
    const second = send("two");
    expect((await next).submissions).toEqual([newOffer("two")]);
    expect(Date.now()).toBe(0);
    links.close();
    await second;
  });
});

describe("broker delivery timing", () => {
  let log: string;
  beforeEach(() => {
    const dir = mkdtempSync(join(testTmpDir(), "timing-"));
    onTestFinished(() => { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); });
    const preload = join(dir, "capture.mjs");
    log = join(dir, "events.jsonl");
    writeFileSync(preload, `
      import { channel } from "node:diagnostics_channel";
      import { appendFileSync } from "node:fs";
      channel("spider.intercom.delivery").subscribe(event => {
        const value = JSON.parse(JSON.stringify(event, (_, item) => typeof item === "bigint" ? item.toString() : item));
        appendFileSync(process.env.TEST_DELIVERY_EVENTS, JSON.stringify({ value, monotonicType: typeof event.monotonicNs }) + "\\n");
      });
    `);
    vi.stubEnv("TEST_DELIVERY_EVENTS", log);
    vi.stubEnv("NODE_OPTIONS", `${process.env.NODE_OPTIONS ?? ""} --import=${JSON.stringify(preload)}`);
  });
  const broker = useLinkBroker();

  it("emits only timing metadata when the broker accepts a delivery", async () => {
    const recipient = await broker.register("timed-recipient");
    const endpoint = await broker.lookup("timed-recipient");
    const message = linkDelivery(endpoint, "accepted-timing");
    expect(await broker.request({ kind: "deliver", delivery: message }))
      .toEqual({ kind: "delivery", outcome: { kind: "socket_delivered", id: "accepted-timing" } });
    expect(await recipient.take("message")).toMatchObject({ message: { id: "accepted-timing" } });
    const events = readFileSync(log, "utf8").trimEnd().split("\n").map(line => JSON.parse(line));
    expect(events).toEqual([{ value: { messageId: "accepted-timing", phase: "accepted", monotonicNs: expect.stringMatching(/^\d+$/) },
      monotonicType: "bigint" }]);
  });
});
