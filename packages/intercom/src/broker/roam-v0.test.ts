import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { ChildProcess } from "node:child_process";
import { startTestBroker, stopTestBroker, testBrokerEnv } from "../test-support.js";
import { IntercomClient } from "./client.js";
import type { RemoteSessionInfo } from "../types.js";
import { parseV0AgentReply, parseV0AgentRequest, parseV0BrokerReply, parseV0BrokerRequest,
  parseV0RelayAgentRequest, v0ExplicitName } from "../roam-v0.js";

const endpoint = {
  address: { sessionId: "recipient", scopeId: "scope-1" },
  name: "ben",
  homeEpoch: 3,
  endpointEpoch: "connection-1",
};
const origin: RemoteSessionInfo = {
  remote: true,
  id: "sender",
  address: { sessionId: "sender", scopeId: "scope-1" },
  machineId: "machine-1",
  machineAlias: "one",
  homeEpoch: 2,
  activationEpoch: "sender-connection",
  endpointEpoch: "sender-connection",
  cwd: "",
  model: "",
  startedAt: 0,
  lastActivity: 0,
};
const message = { id: "question-1", timestamp: 123, text: "hello" };
const brokerAsk = { type: "roam_v0", requestId: "request-1", kind: "ask", from: origin, target: endpoint, message, timeoutMs: 2000 };
const agentAsk = {
  version: 1,
  requestId: "request-1",
  toMachineId: "machine-2",
  from: { ...endpoint, machineId: "machine-1" },
  kind: "ask",
  target: endpoint,
  message,
  timeoutMs: 2000,
};

describe("roaming intercom envelopes", () => {
  it("accepts text-only ask requests and correlated replies", () => {
    expect(parseV0BrokerRequest(brokerAsk)).toEqual(brokerAsk);
    expect(parseV0AgentRequest(agentAsk)).toEqual(agentAsk);
    const response = { kind: "replied", id: "question-1", replyId: "reply-1", text: "answer" };
    const brokerReply = { type: "roam_v0_result", requestId: "request-1", ...response };
    const agentReply = { version: 1, requestId: "request-1", machineId: "machine-2", ...response };
    expect(parseV0BrokerReply(brokerReply)).toEqual(brokerReply);
    expect(parseV0AgentReply(agentReply)).toEqual(agentReply);
    expect(parseV0BrokerReply({ type: "roam_v0_result", requestId: "request-1", kind: "no_reply", id: "question-1" }))
      .toEqual({ type: "roam_v0_result", requestId: "request-1", kind: "no_reply", id: "question-1" });
  });

  it("accepts lookup and ordinary delivery envelopes", () => {
    const lookupRequest = { type: "roam_v0", requestId: "lookup-1", kind: "lookup", scopeId: null, selector: { by: "id", value: "recipient" } };
    const delivery = { type: "roam_v0", requestId: "delivery-1", kind: "deliver", from: origin, target: endpoint, message };
    const agentLookup = { version: 1, requestId: "lookup-1", toMachineId: "machine-2", from: { ...endpoint, machineId: "machine-1" }, kind: "lookup", selector: { by: "name", value: "ben" } };
    const agentDelivery = { version: 1, requestId: "delivery-1", toMachineId: "machine-2", from: { ...endpoint, machineId: "machine-1" }, kind: "deliver", target: endpoint, message };
    expect(parseV0BrokerRequest(lookupRequest)).toEqual(lookupRequest);
    expect(parseV0BrokerRequest(delivery)).toEqual(delivery);
    expect(parseV0AgentRequest(agentLookup)).toEqual(agentLookup);
    expect(parseV0AgentRequest(agentDelivery)).toEqual(agentDelivery);
    const matches = { type: "roam_v0_result", requestId: "lookup-1", kind: "matches", targets: [endpoint] };
    expect(parseV0BrokerReply(matches)).toEqual(matches);
    const refusal = { version: 1, requestId: "delivery-1", machineId: "machine-2", kind: "refused", code: "moving" };
    expect(parseV0AgentReply(refusal)).toEqual(refusal);
  });

  it("accepts routed text threads without changing the version 1 delivery envelope", () => {
    const { timeoutMs, ...base } = agentAsk;
    const request = { ...base, kind: "deliver" };
    const ask = { version: 2, relayId: "relay.invalid", request, thread: { kind: "ask", timeoutMs } };
    const reply = { version: 2, relayId: null, request, thread: { kind: "reply", replyTo: "prior-ask" } };
    expect(parseV0RelayAgentRequest(ask)).toEqual(ask);
    expect(parseV0RelayAgentRequest(reply)).toEqual(reply);
    expect(parseV0RelayAgentRequest({ ...reply, relayId: "relay.invalid" })).not.toBeNull();
    expect(parseV0RelayAgentRequest({ ...ask, relayId: null })).toBeNull();
    expect(parseV0RelayAgentRequest({ version: 2, relayId: null, request })).toBeNull();
    expect(parseV0RelayAgentRequest({ ...ask, thread: { kind: "ask", timeoutMs: 540_001 } })).toBeNull();
    expect(parseV0RelayAgentRequest({ ...reply, thread: { kind: "reply", replyTo: "" } })).toBeNull();
    expect(parseV0AgentRequest({ ...request, thread: reply.thread })).toBeNull();
    expect(parseV0RelayAgentRequest({ ...reply, request: agentAsk })).toBeNull();
  });

  it("rejects extra fields and local-only handles in a remote sender", () => {
    expect(parseV0BrokerRequest({ ...brokerAsk, extra: true })).toBeNull();
    expect(parseV0BrokerRequest({ ...brokerAsk, from: { ...origin, pid: 123 } })).toBeNull();
    expect(parseV0BrokerRequest({ ...brokerAsk, message: { ...message, attachments: [] } })).toBeNull();
    expect(parseV0AgentRequest({ ...agentAsk, target: { ...endpoint, extra: true } })).toBeNull();
    expect(parseV0AgentReply({ version: 1, requestId: "request-1", machineId: "machine-2", kind: "no_reply", id: "question-1", extra: true })).toBeNull();
  });

  it.each([["zero-width space", "\u200b"], ["tag character", "\u{e0061}"]])("drops explicit names containing a %s", (_label, character) => {
    expect(v0ExplicitName({ name: `sen${character}der` })).toBeNull();
  });

  it.each([["zero-width space", "\u200b"], ["tag character", "\u{e0061}"]])("rejects v0 message IDs containing a %s", (_label, character) => {
    const invalidMessage = { ...message, id: `question${character}-1` };
    expect(parseV0BrokerRequest({ ...brokerAsk, message: invalidMessage })).toBeNull();
    expect(parseV0AgentRequest({ ...agentAsk, message: invalidMessage })).toBeNull();
  });

  it("rejects invalid identifiers, scopes, epochs, and ask timeouts", () => {
    expect(parseV0BrokerRequest({ ...brokerAsk, requestId: "  " })).toBeNull();
    expect(parseV0BrokerRequest({ ...brokerAsk, message: { ...message, id: "bad\nid" } })).toBeNull();
    expect(parseV0BrokerRequest({ ...brokerAsk, target: { ...endpoint, address: { sessionId: "recipient", scopeId: "\u0000" } } })).toBeNull();
    expect(parseV0BrokerRequest({ ...brokerAsk, target: { ...endpoint, homeEpoch: 0 } })).toBeNull();
    expect(parseV0BrokerRequest({ ...brokerAsk, timeoutMs: 0 })).toBeNull();
    expect(parseV0BrokerRequest({ ...brokerAsk, from: { ...origin, address: { ...origin.address, sessionId: "someone-else" } } })).toBeNull();
  });

  it("shares a text budget across both request and reply envelopes, including escapes", () => {
    const response = { kind: "replied", id: "question-1", replyId: "reply-1" };
    for (const text of ["🦊".repeat(63 * 1024), "\\".repeat(125 * 1024)]) {
      expect(parseV0BrokerRequest({ ...brokerAsk, message: { ...message, text } })).toBeNull();
      expect(parseV0AgentRequest({ ...agentAsk, message: { ...message, text } })).toBeNull();
      expect(parseV0BrokerReply({ type: "roam_v0_result", requestId: "request-1", ...response, text })).toBeNull();
      expect(parseV0AgentReply({ version: 1, requestId: "request-1", machineId: "machine-2", ...response, text })).toBeNull();
    }
    const text = "a".repeat(248 * 1024);
    expect(parseV0BrokerRequest({ ...brokerAsk, message: { ...message, text } })).not.toBeNull();
    expect(parseV0AgentRequest({ ...agentAsk, message: { ...message, text } })).not.toBeNull();
  });

  it("rejects a near-cap question before its extra broker metadata would make it invalid", () => {
    const scopeId = "例".repeat(1024);
    const frame = { ...agentAsk, from: { ...agentAsk.from, address: { sessionId: "送".repeat(256), scopeId },
      endpointEpoch: "端".repeat(256), name: "名".repeat(256) }, target: { ...agentAsk.target,
      address: { sessionId: "受".repeat(256), scopeId }, endpointEpoch: "先".repeat(256), name: "名".repeat(256) },
      message: { ...message, text: "a".repeat(244 * 1024) } };
    expect(Buffer.byteLength(JSON.stringify(frame))).toBeLessThan(256 * 1024);
    expect(parseV0AgentRequest(frame)).toBeNull();
  });

  it("bounds encoded requests and replies, including multibyte text", () => {
    expect(parseV0BrokerRequest({ ...brokerAsk, message: { ...message, text: "🦊".repeat(70_000) } })).toBeNull();
    expect(parseV0AgentReply({ version: 1, requestId: "request-1", machineId: "machine-2", kind: "replied", id: "question-1", replyId: "reply-1", text: "x".repeat(262_144) })).toBeNull();
  });
});


describe("local broker deliveries", () => {
  let broker: ChildProcess;
  const clients: IntercomClient[] = [];

  async function register(stableId: string, persistentId: string, name: string, scopeId: string, v0HomeEpoch?: number, runtimeFallbackAlias = false, onMessage?: (...args: unknown[]) => void) {
    const client = new IntercomClient();
    if (onMessage) client.on("message", onMessage);
    clients.push(client);
    const prior = process.env.PI_INTERCOM_SCOPE_ID;
    process.env.PI_INTERCOM_SCOPE_ID = scopeId;
    try {
      await client.connect({
        address: { sessionId: persistentId, scopeId }, name, cwd: "/fixture", model: "fixture",
        pid: process.pid, startedAt: 1, lastActivity: 1, runtimeFallbackAlias,
        ...(v0HomeEpoch === undefined ? {} : { v0HomeEpoch }),
      }, stableId);
    } finally {
      if (prior === undefined) delete process.env.PI_INTERCOM_SCOPE_ID;
      else process.env.PI_INTERCOM_SCOPE_ID = prior;
    }
    return client;
  }

  beforeAll(async () => {
    broker = startTestBroker(process.execPath, ["dist/intercom/broker.mjs"], {
      env: testBrokerEnv(), stdio: ["ignore", "pipe", "pipe"],
    }, "suite");
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("fixture broker startup timed out")), 4000);
      broker.once("exit", code => { clearTimeout(timer); reject(new Error(`fixture broker exit ${code}`)); });
      broker.stdout!.on("data", chunk => {
        if (String(chunk).includes("Intercom broker started")) { clearTimeout(timer); resolve(); }
      });
    });
  }, 5000);

  afterEach(async () => { for (const client of clients.splice(0)) await client.disconnect(); });
  afterAll(async () => { if (broker) await stopTestBroker(broker); }, 5000);

  it("does not retarget an exact local send after the recipient reconnects", async () => {
    const sender = await register("stable-a", "a", "alice", "scope-1", 1);
    const old = await register("stable-b", "b", "ben", "scope-1", 3);
    const oldInfo = (await sender.listSessions()).find(item => item.id === "stable-b")!;
    await old.disconnect();
    const replacement = await register("stable-b", "b", "ben", "scope-1", 3);
    const inbox: unknown[] = [];
    replacement.on("message", (...args) => inbox.push(args));
    const result = await sender.send("ben", {
      text: "must not retarget", messageId: "exact-local-1",
      exactTarget: { id: "stable-b", endpointEpoch: oldInfo.endpointEpoch! },
    });
    expect(result).toMatchObject({ delivered: false, code: "E_TARGET_REBOUND", outcomeKnown: true });
    await replacement.listSessions();
    expect(inbox).toEqual([]);

    expect(await sender.send("ben", { text: "ordinary send" })).toMatchObject({ delivered: true, delivery: "socket_delivered" });
    await replacement.listSessions();
    expect(inbox).toHaveLength(1);
  });

  it("refuses v0 registrations with invalid IDs, scopes, or epochs", async () => {
    await expect(register("bad-id", "bad\nid", "ben", "scope-1", 1)).rejects.toThrow();
    await expect(register("bad-scope", "scope-session", "ben", "scope\u0000one", 1)).rejects.toThrow();
    await expect(register("bad-epoch", "epoch-session", "ben", "scope-1", 0)).rejects.toThrow();
  });

  it("does not queue an exact send when its recipient disconnects", async () => {
    const sender = await register("stable-a", "a", "alice", "scope-1", 1);
    const old = await register("stable-b", "b", "ben", "scope-1", 3);
    const oldInfo = (await sender.listSessions()).find(item => item.id === "stable-b")!;
    await old.disconnect();
    const result = await sender.send("ben", {
      text: "not queued", messageId: "offline-exact",
      exactTarget: { id: "stable-b", endpointEpoch: oldInfo.endpointEpoch! },
    });
    expect(result).toMatchObject({ delivered: false, code: "E_TARGET_NOT_FOUND" });
    const inbox: unknown[] = [];
    const replacement = await register("stable-b", "b", "ben", "scope-1", 3, false, (...args) => inbox.push(args));
    await replacement.listSessions();
    expect(inbox).toEqual([]);
  });

  it("keeps the ordinary local mailbox for clients without v0 admission", async () => {
    const sender = await register("legacy-a", "a", "alice", "scope-1");
    const old = await register("legacy-b", "b", "mailbox-ben", "scope-1");
    await old.disconnect();
    expect(await sender.send("mailbox-ben", { text: "queued locally", messageId: "local-mail" }))
      .toMatchObject({ delivered: true, delivery: "queued" });
    const inbox: unknown[][] = [];
    const replacement = await register("legacy-b", "b", "mailbox-ben", "scope-1", undefined, false, (...args) => inbox.push(args));
    await replacement.listSessions();
    expect(inbox).toHaveLength(1);
    expect(inbox[0][1]).toMatchObject({ id: "local-mail", content: { text: "queued locally" } });
  });

});
