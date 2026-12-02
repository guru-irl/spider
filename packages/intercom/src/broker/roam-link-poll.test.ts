import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { RELAY_HOLD_MS } from "../relay-protocol.js";
import type { LinkDelivery, PinnedEndpoint } from "../roam-link.js";
import type { NegotiatedPoll } from "./relay-links.js";
import { machineId, originId, remoteEndpoint, useLinkBroker } from "./roam-link-fixture.js";
import { pollNegotiatedBroker, probePollBroker } from "./roam-relay-client.js";

const fx = useLinkBroker("box", { pauseRows: true });
const resident = "resident";
const generation = "fixture-generation";
const target = remoteEndpoint("recipient");
const operation = (from: PinnedEndpoint, id: string): LinkDelivery => ({
  kind: "deliver", delivery: "send", from, target, toMachineId: originId,
  generation, operationId: id, message: { id, timestamp: 1, text: "fixture text" },
});
const poll = (brokerInstanceId: string, overrides: Partial<NegotiatedPoll> = {}): NegotiatedPoll => ({
  brokerInstanceId, generation, hubId: originId, machineId, pollId: randomUUID(), holdMs: RELAY_HOLD_MS, ...overrides,
});
const resultPoll = (brokerInstanceId: string, id: string, overrides: Partial<NegotiatedPoll> = {}) =>
  poll(brokerInstanceId, { ...overrides, holdMs: 0, result: {
    kind: "result", machineId: overrides.hubId ?? originId, generation, operationId: id,
    for: "deliver", outcome: { kind: "socket_delivered", id },
  } });
const fence = (kind: "fenceResident" | "unfenceResident" = "fenceResident") => fx.request({ kind, sessionId: resident, fenceId: "move-token" });

async function privatePeer() {
  const peer = fx.connect();
  peer.send({ type: "health", requestId: "health-check" });
  const health = await peer.take("health_ok");
  expect(health.brokerInstanceId).toBeTypeOf("string");
  return { peer, health, brokerInstanceId: health.brokerInstanceId as string };
}
async function rawPoll(peer: ReturnType<typeof fx.connect>, header: NegotiatedPoll) {
  const closed = once(peer.socket, "close");
  peer.send({ type: "roam_link_poll", requestId: "raw-poll", poll: header });
  await closed;
  return peer.frames;
}
async function primed(from: PinnedEndpoint) {
  const { peer, brokerInstanceId } = await privatePeer();
  peer.socket.destroy();
  await fx.primePoll(poll(brokerInstanceId), operation(from, "prime"));
  return brokerInstanceId;
}
async function registration(sessionId = resident) {
  await fx.register(sessionId);
  return fx.lookup(sessionId);
}

it("returns a queued delivery and accepts its correlated result on a separate poll", async () => {
  const from = await registration();
  const brokerInstanceId = await primed(from);
  const offer = operation(from, "message-1");
  const { settled } = await fx.offer(originId, offer);
  expect(await pollNegotiatedBroker(fx.agentDir, poll(brokerInstanceId))).toEqual({ ok: true, submissions: [offer] });
  expect(await pollNegotiatedBroker(fx.agentDir, resultPoll(brokerInstanceId, "message-1"))).toEqual({ ok: true, submissions: [] });
  expect(await settled).toMatchObject({ outcome: { kind: "socket_delivered", id: "message-1" } });
});

it.each([
  ["stale broker instance", { brokerInstanceId: "retired-broker" }, "changed"],
  ["wrong machine", { machineId: originId }, "unauthorized"],
  ["wrong hub", { hubId: machineId }, "unauthorized"],
] as const)("writes one correlated refusal for a %s", async (_label, overrides, code) => {
  const { peer, brokerInstanceId } = await privatePeer();
  const header = resultPoll(brokerInstanceId, "unmatched", overrides);
  const { holdMs: _hold, result: _result, ...identity } = header;
  expect(await rawPoll(peer, header)).toEqual([
    { type: "roam_link_poll_ready", requestId: "raw-poll", ...identity, ok: false, code, count: 0 },
  ]);
});

it("closes malformed polls and polls without private negotiation without serving work", async () => {
  const { peer, brokerInstanceId } = await privatePeer();
  expect(await rawPoll(peer, { ...poll(brokerInstanceId), holdMs: 0 })).toEqual([]);
  expect(await rawPoll(fx.connect(), resultPoll(brokerInstanceId, "unmatched"))).toEqual([]);
});

it("advertises negotiated polling only on a probe to a ready box broker", async () => {
  const ready = await privatePeer();
  expect(ready.health.features).toContain("intercom-link-v1");
  expect(ready.health.features).not.toContain("intercom-link-poll-v1");
  ready.peer.socket.destroy();
  expect(await probePollBroker(fx.agentDir)).toEqual({ ok: true, brokerInstanceId: ready.brokerInstanceId });
  fx.setRole("hub");
  const hub = await privatePeer();
  expect(hub.health.features).toContain("intercom-link-v1");
  expect(hub.health.features).not.toContain("intercom-link-poll-v1");
  hub.peer.socket.destroy();
  expect(await probePollBroker(fx.agentDir)).toEqual({ ok: false, code: "upgrade-required" });
});

it("refuses an already queued resident offer before fence acknowledgement without cancelling another resident", async () => {
  const from = await registration();
  const other = await registration("other-resident");
  const brokerInstanceId = await primed(from);
  const blocked = await fx.offer(originId, operation(from, "blocked"));
  const survivor = operation(other, "survivor");
  await fx.offer(originId, survivor);
  expect(await fence()).toMatchObject({ ok: true });
  await expect(blocked.settled).resolves.toMatchObject({ outcome: { kind: "refused", code: "changed", id: "blocked" } });
  // Clearing before the poll isolates queue cancellation from the pickup-time fence check.
  expect(await fence("unfenceResident")).toMatchObject({ ok: true });
  const afterFence = operation(other, "after-fence");
  await fx.offer(originId, afterFence);
  expect(await pollNegotiatedBroker(fx.agentDir, poll(brokerInstanceId))).toEqual({ ok: true, submissions: [survivor, afterFence] });
});

it("does not replay a picked offer after a fence and lost result", async () => {
  const from = await registration();
  const other = await registration("other-resident");
  const brokerInstanceId = await primed(from);
  const picked = operation(from, "picked");
  const { settled } = await fx.offer(originId, picked, 60_000);
  expect(await pollNegotiatedBroker(fx.agentDir, poll(brokerInstanceId))).toEqual({ ok: true, submissions: [picked] });
  expect(await fence()).toMatchObject({ ok: true });
  expect(await fence("unfenceResident")).toMatchObject({ ok: true });
  const later = operation(other, "later");
  await fx.offer(originId, later);
  expect(await pollNegotiatedBroker(fx.agentDir, poll(brokerInstanceId))).toEqual({ ok: true, submissions: [later] });
  await fx.outboxBarrier();
  expect(await Promise.race([settled, Promise.resolve("pending")])).toBe("pending");
  // Activating the new generation retires the old one. The IPC barrier follows
  // the broker round trip, so a missing retirement settlement fails immediately.
  const next = new AbortController();
  const reopen = pollNegotiatedBroker(fx.agentDir, poll(brokerInstanceId, { generation: "next" }), next.signal);
  try {
    for (;;) {
      const current = await fx.request({ kind: "linkGeneration", hubId: originId });
      if (current.kind === "linkGeneration" && current.generation === "next") break;
    }
    await fx.outboxBarrier();
    expect(await Promise.race([settled, Promise.resolve("pending")]))
      .toMatchObject({ outcome: { kind: "unknown", id: "picked" } });
  } finally { next.abort(); await reopen; }
});

it("still accepts a correlated result for a picked offer after a fence", async () => {
  const from = await registration();
  const brokerInstanceId = await primed(from);
  const picked = operation(from, "picked");
  const { settled } = await fx.offer(originId, picked);
  expect(await pollNegotiatedBroker(fx.agentDir, poll(brokerInstanceId))).toEqual({ ok: true, submissions: [picked] });
  expect(await fence()).toMatchObject({ ok: true });
  expect(await pollNegotiatedBroker(fx.agentDir, resultPoll(brokerInstanceId, "picked"))).toEqual({ ok: true, submissions: [] });
  await expect(settled).resolves.toMatchObject({ outcome: { kind: "socket_delivered", id: "picked" } });
});

it.each(["re-registered", "home assigned", "fenced"] as const)("rechecks a %s source before pickup", async change => {
  const from = await registration();
  const other = await registration("other-resident");
  const brokerInstanceId = await primed(from);
  if (change === "fenced") expect(await fence()).toMatchObject({ ok: true });
  const blocked = await fx.offer(originId, operation(from, "stale"));
  if (change === "re-registered") expect(await registration()).not.toEqual(from);
  if (change === "home assigned") {
    fx.db.prepare("INSERT INTO session_homes (session_id, machine_id, epoch, state, updated_at) VALUES (?, ?, 2, 'running', 1)").run(resident, machineId);
  }
  const live = operation(other, "live");
  await fx.offer(originId, live);
  expect(await pollNegotiatedBroker(fx.agentDir, poll(brokerInstanceId))).toEqual({ ok: true, submissions: [live] });
  await expect(blocked.settled).resolves.toMatchObject({ outcome: { kind: "refused", code: "changed", id: "stale" } });
});

it("aborts a held poll on socket close and refuses further calls on that generation", async () => {
  const { peer, brokerInstanceId } = await privatePeer();
  const header = poll(brokerInstanceId);
  peer.send({ type: "roam_link_poll", requestId: "hold", poll: header });
  // A second hold is refused while the first socket owns the lane.
  expect(await pollNegotiatedBroker(fx.agentDir, poll(brokerInstanceId))).toEqual({ ok: false, code: "relay-busy", submissions: [] });
  const closed = once(peer.socket, "close");
  peer.socket.destroy();
  await closed;
  for (;;) {
    const result = await pollNegotiatedBroker(fx.agentDir, resultPoll(brokerInstanceId, "unmatched"));
    if (!result.ok && result.code === "unreachable") {
      expect(result).toEqual({ ok: false, code: "unreachable", submissions: [] });
      break;
    }
  }
});


it("does not pick up an offer after box enrollment changes during the source check", async () => {
  const from = await registration();
  const brokerInstanceId = await primed(from);
  const blocked = await fx.offer(originId, operation(from, "role-changed"));
  const gate = await fx.pauseLinkRow();
  const stop = new AbortController();
  const held = pollNegotiatedBroker(fx.agentDir, poll(brokerInstanceId), stop.signal);
  try {
    await gate.paused;
    fx.setRole("hub");
    gate.release();
    expect(await Promise.race([blocked.settled, held])).toMatchObject({ outcome: { kind: "refused", code: "changed" } });
  } finally { stop.abort(); }
  expect((await held).submissions).toEqual([]);
});


it("reports unreadable source homes as a distinct pickup refusal", async () => {
  const from = await registration();
  const survivor = await registration("survivor");
  const brokerInstanceId = await primed(from);
  const blocked = await fx.offer(originId, operation(from, "unreadable"));
  fx.db.prepare("INSERT INTO session_homes (session_id, machine_id, epoch, state, updated_at) VALUES (?, ?, 2, 'running', -1)").run(resident, machineId);
  const live = operation(survivor, "live");
  await fx.offer(originId, live);
  expect(await pollNegotiatedBroker(fx.agentDir, poll(brokerInstanceId))).toEqual({ ok: true, submissions: [live] });
  await expect(blocked.settled).resolves.toMatchObject({ outcome: { kind: "refused", code: "home-unreadable" } });
});
