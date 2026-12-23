import type { LinkDelivery, LinkRefusalCode, LinkResult } from "../roam-link.js";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { channel } from "node:diagnostics_channel";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { testTmpDir } from "../test-support.js";
import { RELAY_POLL_CALL_MS } from "../relay-protocol.js";
import { createRelayLinks, outboxFits } from "./relay-links.js";
import { decodeNegotiatedPoll, decodeNegotiatedReply } from "./roam-relay-client.js";
import { linkDelivery, useLinkBroker } from "./roam-link-fixture.js";

const relay = { machineId: "relay.invalid", alias: "relay.invalid" };
const origin = { machineId: "origin.invalid", address: { sessionId: "sender", scopeId: null },
  name: "origin", homeEpoch: 1, endpointEpoch: "origin-epoch" };
function fixture() {
  vi.useFakeTimers({ now: 0 });
  return createRelayLinks({ now: Date.now, wallNow: Date.now, later(ms, fn) { const timer = setTimeout(fn, ms); return () => clearTimeout(timer); } });
}

afterEach(() => vi.useRealTimers());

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
