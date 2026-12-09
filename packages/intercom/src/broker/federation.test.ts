import { expect, it, vi } from "vitest";
import { createFederation } from "./federation.js";
import { FEDERATION_FEATURE, type FederationBridge, type RemoteSessionInfo, type SessionAddress } from "../protocol.js";

const address: SessionAddress = { sessionId: "sender", scopeId: null };
const remote: RemoteSessionInfo = { remote: true, id: "recipient", address: { sessionId: "recipient", scopeId: null }, machineId: "machine-2", machineAlias: "box-1.invalid", homeEpoch: 2, activationEpoch: "activation-2", endpointEpoch: "activation-2", name: "helper", cwd: "/workspace", model: "fixture", startedAt: 1, lastActivity: 1 };
function fixture(now = () => 100) {
  const dispatch = vi.fn<FederationBridge["dispatch"]>().mockResolvedValue({ delivery: "queued", retryable: false, outcomeKnown: true, acceptance: { accepted: true, durable: true, location: "source" } });
  const bridge: FederationBridge = { dispatch, receipt: vi.fn(), control: vi.fn() };
  const federation = createFederation({ agentDir: "/fixture/agent", locals: () => [address], now });
  const registration = { feature: FEDERATION_FEATURE, agentDir: "/fixture/agent", machineId: "machine-1", machineAlias: "local.invalid" };
  federation.registerBridge(registration, bridge);
  return { federation, bridge, dispatch, registration };
}

it("one privileged bridge registers", () => {
  const f = fixture();
  expect(() => f.federation.registerBridge(f.registration, f.bridge)).toThrow(/bridge-already-registered/);
  const other = createFederation({ agentDir: "/fixture/agent", locals: () => [], now: () => 100 });
  expect(() => other.registerBridge({ ...f.registration, agentDir: "/wrong/agent" }, f.bridge)).toThrow(/agent-directory/);
  expect(() => other.registerBridge({ ...f.registration, feature: "legacy" }, f.bridge)).toThrow(/feature/);
}, 5000);

it("old bridge teardown cannot detach its replacement or erase route evidence", () => {
  const federation = createFederation({ agentDir: "/fixture/agent", locals: () => [], now: () => 100 });
  const f = fixture();
  const release = federation.registerBridge(f.registration, f.bridge);
  federation.publishPresence([remote]); release();
  expect(federation.roster(null)).toEqual([expect.objectContaining({ id: "recipient", stale: true, reachability: "unknown" })]);
  const replacement = federation.registerBridge(f.registration, f.bridge); release();
  expect(federation.connected()).toBe(true); replacement();
}, 5000);

it("remote identities cannot shadow local sessions", () => {
  const f = fixture();
  const shadow = { ...remote, id: "sender", address };
  f.federation.publishPresence([shadow, remote]);
  expect(f.federation.roster(null)).toEqual([remote]);
  expect(f.federation.resolve("sender", null, [])).toBeNull();
  expect(f.federation.connected()).toBe(true);
  expect(() => f.federation.publishPresence([{ ...remote, pid: 123 } as unknown as RemoteSessionInfo])).toThrow(/local-handle/);
  expect(() => f.federation.publishPresence([{ ...remote, terminalId: "untrusted" } as unknown as RemoteSessionInfo])).toThrow(/presence|handle/);
  expect(f.federation.roster(null)).toEqual([remote]);
}, 5000);

it("retains the verified route when its address repeats or its home epoch regresses", () => {
  const f = fixture();
  f.federation.publishPresence([remote]);
  const valid = { ...remote, id: "valid", address: { ...remote.address, sessionId: "valid" } };
  const stale = { ...remote, homeEpoch: 1 };
  const duplicate = { ...remote, homeEpoch: 3 };
  f.federation.publishPresence([stale, valid]);
  expect(f.federation.roster(null)).toEqual([remote, valid]);
  f.federation.publishPresence([remote, duplicate, valid]);
  expect(f.federation.roster(null)).toEqual([remote, valid]);
}, 5000);

it("all send producers route through federation", async () => {
  const f = fixture(); f.federation.publishPresence([remote]);
  for (const id of ["tool", "relay", "outbox"]) {
    const result = await f.federation.dispatch(address, remote, { id, timestamp: 1, content: { text: "synthetic", attachments: [{ type: "snippet", name: "sample", content: "attachment" }] } });
    expect(result).toMatchObject({ delivery: "queued", acceptance: { accepted: true, durable: true } });
  }
  expect(f.dispatch.mock.calls.map(([frame]) => frame.from)).toEqual([address, address, address]);
  expect(f.dispatch.mock.calls[0]![0].message.content.attachments).toHaveLength(1);
}, 5000);

it("broker blocker inspection never reads durable bridge state", () => {
  const f = fixture();
  Object.assign(f.bridge, { inspectBlockers: () => { throw new Error("external state must be queried separately"); } });
  expect(f.federation.inspectBlockers(address)).toEqual({ asks: [], pendingDispatch: [], unknownOutcomes: [], unobservedReceipts: [] });
}, 5000);

it("remote mail never enters broker memory queues", async () => {
  const f = fixture(); f.federation.publishPresence([remote]);
  await f.federation.dispatch(address, remote, { id: "mail", timestamp: 1, content: { text: "synthetic" } });
  expect(f.federation.inspectBlockers(address)).toEqual({ asks: [], pendingDispatch: [], unknownOutcomes: [], unobservedReceipts: ["mail"] });
  f.federation.receipt(remote.address, { messageId: "mail", status: "acknowledged", timestamp: 2 });
  expect(f.federation.inspectBlockers(address).unobservedReceipts).toEqual(["mail"]);
  f.federation.receipt(remote.address, { messageId: "mail", status: "injected", timestamp: 3, evidence: { kind: "entry", entryId: "entry", sessionId: "recipient", activationEpoch: "activation-2" } });
  expect(f.federation.inspectBlockers(address).unobservedReceipts).toEqual([]);
}, 5000);

it("ambiguous names send nothing", () => {
  const f = fixture(); f.federation.publishPresence([remote, { ...remote, id: "other", address: { ...remote.address, sessionId: "other" } }]);
  expect(() => f.federation.resolve("helper", null, [])).toThrow(/ambiguous/);
  expect(() => f.federation.resolve("box-1.invalid/helper", null, [])).toThrow(/ambiguous/);
  expect(f.dispatch).not.toHaveBeenCalled();
  expect(f.federation.resolve("recipient", null, [])).toEqual(remote);
  expect(f.federation.roster("other-scope")).toEqual([]);
}, 5000);

it("one outbound ask and mutual waiting are fenced in both directions", async () => {
  const f = fixture(); f.federation.publishPresence([remote]);
  await f.federation.dispatch(address, structuredClone(remote), { id: "ask", expectsReply: true, remainingMs: 1000, timestamp: 1, content: { text: "question" } });
  await expect(f.federation.dispatch(address, remote, { id: "other", expectsReply: true, remainingMs: 1000, timestamp: 1, content: { text: "question" } })).rejects.toThrow(/one-outbound-ask/);
  expect(() => f.federation.observeInbound(remote.address, address, "activation-1", { id: "reverse", expectsReply: true, timestamp: 1, content: { text: "question" } })).toThrow(/mutual-ask/);
  f.federation.receipt(remote.address, { messageId: "ask", timestamp: 2, status: "not_injected", evidence: { kind: "absence", sessionId: "recipient", activationEpoch: "activation-2", excludedGeneration: "activation-2", complete: true } });
  expect(f.federation.inspectBlockers(address).asks.map(edge => edge.id)).toEqual(["ask"]);
  const inspected = f.federation.inspectBlockers(address);
  (inspected.asks[0]!.to as { sessionId: string }).sessionId = "forged";
  expect(f.federation.inspectBlockers(address).asks[0]?.to).toEqual(remote.address);
  f.federation.control(address, remote.address, { action: "cancel", messageId: "ask", timestamp: 3 });
  expect(f.federation.inspectBlockers(address).asks).toEqual([]);
}, 5000);

it("unblocks a new ask at the prior ask's deadline without erasing its delivery evidence", async () => {
  let now = 100;
  const f = fixture(() => now);
  f.federation.publishPresence([remote]);
  const ask = { id: "first", expectsReply: true, remainingMs: 500, timestamp: 1, content: { text: "question" } };
  await f.federation.dispatch(address, remote, ask);
  now += 499;
  await expect(f.federation.dispatch(address, remote, { ...ask, id: "next" })).rejects.toThrow(/one-outbound-ask/);
  now++;
  await expect(f.federation.dispatch(address, remote, { ...ask, id: "next" })).resolves.toMatchObject({ delivery: "queued" });
  expect(f.federation.inspectBlockers(address)).toMatchObject({ asks: [{ id: "next" }], unobservedReceipts: ["first", "next"] });
}, 5000);

it("unblocks another ask after an unknown dispatch without hiding the unknown outcome", async () => {
  const f = fixture();
  f.federation.publishPresence([remote]);
  f.dispatch.mockRejectedValueOnce(new Error("bridge reply lost"));
  const ask = { id: "first", expectsReply: true, remainingMs: 500, timestamp: 1, content: { text: "question" } };
  await expect(f.federation.dispatch(address, remote, ask)).resolves.toMatchObject({ delivery: "unknown" });
  await expect(f.federation.dispatch(address, remote, { ...ask, id: "next" })).resolves.toMatchObject({ delivery: "queued" });
  expect(f.federation.inspectBlockers(address)).toMatchObject({ asks: [{ id: "next" }], unknownOutcomes: ["first"] });
}, 5000);

it("visible expiry clears a consumed question's remaining ask edge", async () => {
  const f = fixture(); f.federation.publishPresence([remote]);
  await f.federation.dispatch(address, remote, { id: "consumed-question", expectsReply: true, remainingMs: 1000, timestamp: 1, content: { text: "question" } });
  f.federation.receipt(remote.address, { messageId: "consumed-question", status: "injected", timestamp: 2, evidence: { kind: "entry", entryId: "physical", sessionId: "recipient", activationEpoch: "activation-2" } });
  expect(f.federation.inspectBlockers(address)).toMatchObject({ unobservedReceipts: [], asks: [{ id: "consumed-question" }] });
  f.federation.receipt(remote.address, { messageId: "consumed-question", status: "expired", timestamp: 3 });
  expect(f.federation.inspectBlockers(address).asks).toEqual([]);
}, 5000);

it("incoming receipts and controls settle without reflecting to the bridge", () => {
  const f = fixture();
  f.federation.observeInbound(remote.address, address, "activation-1", { id: "ask", expectsReply: true, timestamp: 1, content: { text: "question" } });
  f.federation.observeControl(remote.address, address, { messageId: "ask", action: "cancel", timestamp: 2 });
  expect(f.federation.inspectBlockers(address).asks).toEqual([]);
  f.federation.observeReceipt(address, { messageId: "ask", status: "injected", timestamp: 3, evidence: { kind: "entry", entryId: "physical", sessionId: "sender", activationEpoch: "activation-1" } });
  expect(f.federation.inspectBlockers(address).unobservedReceipts).toEqual([]);
  expect(f.bridge.receipt).not.toHaveBeenCalled(); expect(f.bridge.control).not.toHaveBeenCalled();
}, 5000);

it("stale generations cannot receive and scoped names stay isolated", async () => {
  const f = fixture(); f.federation.publishPresence([remote]);
  await expect(f.federation.dispatch(address, { ...remote, activationEpoch: "old" }, { id: "mail", timestamp: 1, content: { text: "synthetic" } })).rejects.toThrow(/endpoint/);
  await expect(f.federation.dispatch({ ...address, scopeId: "different" }, remote, { id: "mail", timestamp: 1, content: { text: "synthetic" } })).rejects.toThrow(/scope/);
  expect(f.dispatch).not.toHaveBeenCalled();
}, 5000);

it("blocker inspection does not mutate federation expiry state", async () => {
  let now = 100;
  const federation = createFederation({ agentDir: "/fixture", locals: () => [], now: () => now });
  federation.registerBridge({ feature: FEDERATION_FEATURE, agentDir: "/fixture", machineId: "local", machineAlias: "local.invalid" }, {
    async dispatch() { return { delivery: "queued", retryable: false, outcomeKnown: true, acceptance: { accepted: true, durable: true, location: "fixture" } }; }, receipt() {}, control() {},
  });
  federation.publishPresence([remote]);
  await federation.dispatch(address, remote, { id: "preserved", timestamp: now, content: { text: "fixture" } });
  now += 60 * 60 * 1000 + 1;
  expect(federation.inspectBlockers(address, { includeExpired: true }).unobservedReceipts).toEqual(["preserved"]);
  expect(federation.inspectBlockers(address).unobservedReceipts).toEqual([]);
  now = 100;
  expect(federation.inspectBlockers(address).unobservedReceipts).toEqual(["preserved"]);
}, 5000);

it("unobserved federation metadata is bounded and expires without receipts", async () => {
  let now = 1000;
  const federation = createFederation({ agentDir: "/fixture", locals: () => [], now: () => now });
  federation.registerBridge({ feature: FEDERATION_FEATURE, agentDir: "/fixture", machineId: "local", machineAlias: "local.invalid" }, {
    async dispatch() { return { delivery: "queued", retryable: false, outcomeKnown: true, acceptance: { accepted: true, durable: true, location: "fixture" } }; }, receipt() {}, control() {},
  });
  const target = { remote: true as const, id: "target", address: { sessionId: "target", scopeId: null }, machineId: "remote", machineAlias: "box-1.invalid", homeEpoch: null, activationEpoch: "a", endpointEpoch: "a", cwd: "/workspace", model: "fixture", startedAt: 1, lastActivity: 1 };
  federation.publishPresence([target]);
  for (let i = 0; i < 4200; i++) await federation.dispatch({ sessionId: `source-${i}`, scopeId: null }, target, { id: `m-${i}`, timestamp: now, content: { text: "synthetic" } });
  expect(federation.inspectBlockers(target.address).unobservedReceipts.length).toBeLessThanOrEqual(4096);
  expect(federation.inspectBlockers(target.address).unobservedReceipts).toContain("m-4199");
  now += 60 * 60 * 1000 + 1;
  expect(federation.inspectBlockers(target.address).unobservedReceipts).toEqual([]);
}, 5000);
