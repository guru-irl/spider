import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import type { PinnedEndpoint } from "../roam-link.js";
import { getConfigPath } from "../config.js";
import { testTmpDir } from "../test-support.js";
import { linkDelivery, originId, remoteEndpoint, useLinkBroker, waitingSignal } from "./roam-link-fixture.js";
import { createRemoteInbound, hasOriginCapacity, openRemoteAttemptLog } from "./remote-inbound.js";
import { waitForLinkReply } from "./roam-link-client.js";

const fx = useLinkBroker();
const logFile = "remote-inbound.jsonl";
const refusalFile = "remote-inbound-refused.jsonl";
const sentinel = "private fixture text 😺";
const otherOrigin = "33333333-3333-4333-8333-333333333333" as typeof originId;

it("limits follow origin machine, not sender ID, at the receiving socket", async () => {
  const peer = await fx.register("target");
  const pin = await fx.lookup("target");
  const deliver = async (id: string, machineId: typeof originId) => {
    const delivery = linkDelivery(pin, id, remoteEndpoint(`sender-${id}`, machineId));
    delivery.message.text = sentinel;
    return fx.request({ kind: "deliver", delivery });
  };
  const outcomes = [];
  for (let i = 0; i < 5; i++) outcomes.push(await deliver(`test-${i}`, originId));
  expect(outcomes).toEqual([
    ...Array.from({ length: 4 }, (_, i) => ({ kind: "delivery", outcome: { kind: "socket_delivered", id: `test-${i}` } })),
    { kind: "delivery", outcome: { kind: "refused", code: "rate-limited", id: "test-4" } },
  ]);
  expect(await deliver("other-origin", otherOrigin)).toEqual({ kind: "delivery", outcome: { kind: "socket_delivered", id: "other-origin" } });
  for (const id of ["test-0", "test-1", "test-2", "test-3", "other-origin"]) {
    const frame = await peer.take("message");
    expect(frame.message).toMatchObject({ id });
    expect(frame.from).toMatchObject({ machineAlias: "Enrolled origin" });
  }
  expect(peer.frames.filter(frame => frame.type === "message")).toEqual([]);
  const file = join(fx.intercomDir, logFile);
  const data = readFileSync(file, "utf8");
  expect(data).not.toContain(sentinel);
  const events = data.trimEnd().split("\n").map(line => JSON.parse(line));
  expect(events).toHaveLength(5);
  expect(events[0]).toEqual({ time: expect.any(Number), originMachineId: originId,
    senderId: "sender-test-0", recipientId: "target", bytes: 25, outcome: "accepted" });
  expect(JSON.parse(readFileSync(join(fx.intercomDir, refusalFile), "utf8"))).toEqual({ time: expect.any(Number), originMachineId: originId,
    senderId: "sender-test-4", recipientId: "target", bytes: 25, outcome: "rate-limited" });
  expect(statSync(file).mode & 0o777).toBe(0o600);
});

it("refills one slot at 15 seconds and caps unused slots at four", () => {
  let now = 0;
  const limiter = createRemoteInbound({ now: () => now, policy: () => "all", record: () => {} });
  const admit = () => limiter.admit("origin", "target", 1, () => true);
  expect(Array.from({ length: 5 }, admit)).toEqual(["accepted", "accepted", "accepted", "accepted", "rate-limited"]);
  now = 14_999;
  expect(admit()).toBe("rate-limited");
  now = 15_000;
  expect(admit()).toBe("accepted");
  expect(admit()).toBe("rate-limited");
  now = 90_000;
  expect(Array.from({ length: 5 }, admit)).toEqual(["accepted", "accepted", "accepted", "accepted", "rate-limited"]);
});

it("counts a rolling UTF-8 byte budget and expires bytes at the exact minute", () => {
  let now = 0;
  const limiter = createRemoteInbound({ now: () => now, policy: () => "all", record: () => {} });
  expect(limiter.admit("origin", "target", 128 * 1024, () => true)).toBe("accepted");
  now = 10_000;
  expect(limiter.admit("origin", "target", 128 * 1024, () => true)).toBe("accepted");
  expect(limiter.admit("origin", "target", 1, () => true)).toBe("rate-limited");
  expect(limiter.admit("origin", "other-target", 1, () => true)).toBe("accepted");
  now = 59_999;
  expect(limiter.admit("origin", "target", 1, () => true)).toBe("rate-limited");
  now = 60_000;
  expect(limiter.admit("origin", "target", 128 * 1024, () => true)).toBe("accepted");
  expect(limiter.admit("origin", "target", 1, () => true)).toBe("rate-limited");
});

it("applies the 8/32 waiter and 1,024/4,096 grant pool shares", () => {
  for (const [pool, share, max] of [["waiter", 8, 32], ["grant", 1024, 4096]] as const) {
    const entries = Array.from({ length: max }, (_, i) => ({ originMachineId: `origin-${Math.floor(i / share)}` }));
    const partial = entries.slice(0, share);
    expect(hasOriginCapacity(pool, partial, "origin-0")).toBe(false);
    expect(hasOriginCapacity(pool, partial, "origin-1")).toBe(true);
    expect(hasOriginCapacity(pool, entries, "origin-4")).toBe(false);
    entries.pop();
    expect(hasOriginCapacity(pool, entries, "origin-4")).toBe(true);
  }
});

it("reserves actual broker waiters by remote peer and frees a settled slot", async () => {
  const recipient = remoteEndpoint("recipient");
  const askers: PinnedEndpoint[] = [];
  for (let i = 0; i < 10; i++) {
    await fx.register(`asker-${i}`);
    askers.push(await fx.lookup(`asker-${i}`));
  }
  const begin = (n: number, tag: string, remote = recipient) => {
    const waiting = waitingSignal();
    const abort = new AbortController();
    const pending = waitForLinkReply(fx.agentDir, { generation: "fixture-generation", askId: `ask-${tag}`, asker: askers[n], recipient: remote, timeoutMs: 20_000 },
      waiting.ready, abort.signal);
    return { pending, abort, state: Promise.race([waiting.promise, pending]) };
  };
  const active = [];
  try {
    for (let i = 0; i < 8; i++) {
      const attempt = begin(i, String(i));
      active.push(attempt);
      expect(await attempt.state).toBe("waiting");
    }
    const overShare = begin(8, "over-share");
    active.push(overShare);
    expect(await overShare.state).toEqual({ kind: "refused", code: "rate-limited" });
    const sameSession = begin(0, "same-session", remoteEndpoint("other", otherOrigin));
    active.push(sameSession);
    expect(await sameSession.state).toEqual({ kind: "refused", code: "rate-limited" });
    const distinct = begin(9, "other-origin", remoteEndpoint("other", otherOrigin));
    active.push(distinct);
    expect(await distinct.state).toBe("waiting");
    expect(await fx.request({ kind: "deliver", delivery: { ...linkDelivery(askers[0], "settle", recipient), delivery: "reply", replyTo: "ask-0" } }))
      .toMatchObject({ outcome: { kind: "socket_delivered" } });
    expect(await active[0].pending).toMatchObject({ outcome: { kind: "replied", id: "ask-0" } });
    const replacement = begin(8, "replacement");
    active.push(replacement);
    expect(await replacement.state).toBe("waiting");
  } finally { for (const { abort } of active) abort.abort(); }
});

it("consumes a pinned reply grant only when the trusted handoff takes it", async () => {
  const abort = new AbortController();
  onTestFinished(() => { abort.abort(); });
  try {
    const peer = await fx.register("target");
    const recipient = await fx.lookup("target");
    const asker = remoteEndpoint("asker");
    expect(await fx.request({ kind: "deliver", delivery: { ...linkDelivery(recipient, "incoming", asker), delivery: "ask", timeoutMs: 60_000 } }, abort.signal))
      .toMatchObject({ outcome: { kind: "socket_delivered" } });
    await peer.take("message");
    const request = { kind: "getReplyGrant" as const, askId: "incoming", recipient };
    expect(await fx.request(request)).toMatchObject({ kind: "replyGrant", asker, recipient });
    expect(await fx.request({ ...request, consume: true })).toMatchObject({ kind: "replyGrant", asker, recipient });
    expect(await fx.request(request)).toEqual({ kind: "refused", code: "changed" });
    expect(await fx.request({ ...request, consume: true })).toEqual({ kind: "refused", code: "changed" });
  } finally { abort.abort(); }
});

it("refuses unsolicited traffic under replies but completes an exact matched reply", async () => {
  const abort = new AbortController();
  onTestFinished(() => { abort.abort(); });
  try {
    writeFileSync(getConfigPath(fx.intercomDir), JSON.stringify({ remoteInbound: "replies", inboundTrigger: "never" }));
    const peer = await fx.register("asker");
    const asker = await fx.lookup("asker");
    const recipient = remoteEndpoint("recipient");
    const waiting = waitingSignal();
    const pending = waitForLinkReply(fx.agentDir, { generation: "fixture-generation", askId: "reply-to-me", asker, recipient, timeoutMs: 60_000 }, waiting.ready, abort.signal);
    expect(await Promise.race([waiting.promise, pending])).toBe("waiting");
    expect(await fx.request({ kind: "deliver", delivery: linkDelivery(asker, "unsolicited") }))
      .toMatchObject({ kind: "delivery", outcome: { kind: "refused", code: "reply-only" } });
    const reply = { ...linkDelivery(asker, "reply", recipient), delivery: "reply" as const, replyTo: "reply-to-me" };
    expect(await fx.request({ kind: "deliver", delivery: { ...reply, from: { ...recipient, endpointEpoch: "different" } } }))
      .toMatchObject({ kind: "delivery", outcome: { kind: "refused", code: "changed" } });
    expect(await fx.request({ kind: "deliver", delivery: reply })).toEqual({ kind: "delivery", outcome: { kind: "socket_delivered", id: "reply" } });
    expect(await pending).toEqual({ kind: "askResult", outcome: { kind: "replied", id: "reply-to-me", replyId: "reply",
      text: "private fixture text", originLabel: "Enrolled origin" } });
    expect(peer.frames.filter(frame => frame.type === "message")).toEqual([]);
    const events = readFileSync(join(fx.intercomDir, refusalFile), "utf8").trimEnd().split("\n").map(line => JSON.parse(line));
    expect(events).toEqual([expect.objectContaining({ outcome: "reply-only" }), {
      time: expect.any(Number), originMachineId: originId, senderId: "recipient", recipientId: "asker",
      bytes: 20, outcome: "changed",
    }]);
  } finally { abort.abort(); }
});

it("refuses invalid policy and records the refusal without body text", async () => {
  writeFileSync(getConfigPath(fx.intercomDir), '{"remoteInbound":"broken"}');
  const peer = await fx.register("target");
  const target = await fx.lookup("target");
  expect(await fx.request({ kind: "deliver", delivery: linkDelivery(target, "bad-policy") }))
    .toEqual({ kind: "delivery", outcome: { kind: "refused", code: "invalid-config", id: "bad-policy" } });
  expect(peer.frames.filter(frame => frame.type === "message")).toEqual([]);
  const event = JSON.parse(readFileSync(join(fx.intercomDir, refusalFile), "utf8"));
  expect(event).toEqual({ time: expect.any(Number), originMachineId: originId,
    senderId: "sender", recipientId: "target", bytes: 20, outcome: "invalid-config" });
});

it("records a stale pin refusal, and fails closed if acceptance cannot be recorded", async () => {
  const peer = await fx.register("target");
  const target = await fx.lookup("target");
  const stale = { ...target, endpointEpoch: "stale" };
  const file = join(fx.intercomDir, logFile);
  expect(await fx.request({ kind: "deliver", delivery: linkDelivery(stale, "stale-pin") }))
    .toMatchObject({ outcome: { kind: "refused", code: "changed" } });
  expect(JSON.parse(readFileSync(join(fx.intercomDir, refusalFile), "utf8"))).toMatchObject({ outcome: "changed" });
  mkdirSync(file);
  expect(await fx.request({ kind: "deliver", delivery: linkDelivery(target, "no-record") }))
    .toEqual({ kind: "delivery", outcome: { kind: "refused", code: "unreachable", id: "no-record" } });
  expect(peer.frames.filter(frame => frame.type === "message")).toEqual([]);
});

it("records delivery when the private log has an extra owner permission", async () => {
  const peer = await fx.register("target");
  const target = await fx.lookup("target");
  const file = join(fx.intercomDir, logFile);
  writeFileSync(file, "", { mode: 0o600 });
  chmodSync(file, 0o700);
  expect(await fx.request({ kind: "deliver", delivery: linkDelivery(target, "owner-only") }))
    .toMatchObject({ outcome: { kind: "socket_delivered", id: "owner-only" } });
  expect(await peer.take("message")).toMatchObject({ message: { id: "owner-only" } });
  expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ outcome: "accepted" });
  chmodSync(file, 0o620);
  expect(await fx.request({ kind: "deliver", delivery: linkDelivery(target, "unsafe-mode") }))
    .toMatchObject({ outcome: { kind: "refused", code: "unreachable", id: "unsafe-mode" } });
});

it("accepts the next message after the attempt record recovers", async () => {
  const peer = await fx.register("target");
  const target = await fx.lookup("target");
  const file = join(fx.intercomDir, logFile);
  mkdirSync(file);
  for (let i = 0; i < 4; i++) {
    expect(await fx.request({ kind: "deliver", delivery: linkDelivery(target, `no-record-${i}`) }))
      .toMatchObject({ outcome: { kind: "refused", code: "unreachable" } });
  }
  rmSync(file, { recursive: true });
  expect(await fx.request({ kind: "deliver", delivery: linkDelivery(target, "recovered") }))
    .toMatchObject({ outcome: { kind: "socket_delivered", id: "recovered" } });
  expect(await peer.take("message")).toMatchObject({ message: { id: "recovered" } });
});

it("keeps two bounded private segments and explicitly allowlists record fields", () => {
  const dir = mkdtempSync(join(testTmpDir(), "audit-"));
  try {
    const log = openRemoteAttemptLog(dir);
    const event = { time: 1, originMachineId: "origin", senderId: "s".repeat(256), recipientId: "r".repeat(256),
      bytes: 250_000, outcome: "accepted" as const, text: sentinel };
    for (let i = 0; i < 1200; i++) log(event);
    for (const name of [logFile, logFile + ".1"]) {
      const file = join(dir, name);
      expect(statSync(file).size).toBeLessThanOrEqual(256 * 1024);
      expect(statSync(file).mode & 0o777).toBe(0o600);
      const data = readFileSync(file, "utf8");
      expect(data).not.toContain(sentinel);
      for (const line of data.trimEnd().split("\n")) expect(Object.keys(JSON.parse(line)).sort())
        .toEqual(["bytes", "originMachineId", "outcome", "recipientId", "senderId", "time"]);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});


it("keeps accepted records when the refusal segments rotate", () => {
  const dir = mkdtempSync(join(testTmpDir(), "audit-partition-"));
  try {
    const log = openRemoteAttemptLog(dir);
    const event = { time: 1, originMachineId: "origin", senderId: "s".repeat(256), recipientId: "r".repeat(256), bytes: 1 };
    log({ ...event, outcome: "accepted" });
    for (let i = 0; i < 1200; i++) log({ ...event, outcome: "offline" });
    expect(readFileSync(join(dir, logFile), "utf8").split("\n").length).toBe(2);
    expect(JSON.parse(readFileSync(join(dir, logFile), "utf8"))).toEqual({ ...event, outcome: "accepted" });
    for (const name of [refusalFile, refusalFile + ".1"]) {
      expect(statSync(join(dir, name)).size).toBeLessThanOrEqual(256 * 1024);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
