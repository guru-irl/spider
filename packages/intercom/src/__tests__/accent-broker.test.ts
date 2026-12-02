import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { IntercomClient, IntercomFederationClient } from "../broker/client.js";
import { getAgentDirPath } from "../broker/paths.js";
import { FEDERATION_FEATURE, type FederationDispatch, type LocalPresence } from "../protocol.js";
import { authorizeTestBridge, startTestBroker, stopTestBroker, testBrokerEnv } from "../test-support.js";
import type { RemoteSessionInfo, SessionRegistration } from "../types.js";

let broker: ChildProcessWithoutNullStreams;
const clients: IntercomClient[] = [];
let bridge: IntercomFederationClient | undefined;

beforeAll(async () => {
  broker = startTestBroker(process.execPath, ["dist/intercom/broker.mjs"], { env: testBrokerEnv(), stdio: ["pipe", "pipe", "pipe"] }, "suite");
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => { cleanup(); reject(new Error("Fixture broker did not start")); }, 2000);
    const onData = (chunk: Buffer) => { if (chunk.toString().includes("Intercom broker started")) { cleanup(); resolve(); } };
    const onExit = () => { cleanup(); reject(new Error("Fixture broker exited before startup")); };
    const cleanup = () => { clearTimeout(timer); broker.stdout.off("data", onData); broker.off("exit", onExit); };
    broker.stdout.on("data", onData);
    broker.once("exit", onExit);
  });
});
afterEach(async () => {
  for (const client of clients.splice(0)) await client.disconnect();
  await bridge?.close();
  bridge = undefined;
});
afterAll(async () => { if (broker) await stopTestBroker(broker); });

async function connect(id: string, accent?: unknown) {
  const client = new IntercomClient();
  clients.push(client);
  const session: SessionRegistration = { name: id, address: { sessionId: id, scopeId: null }, activationEpoch: `${id}-activation`,
    cwd: "/project", model: "fixture", pid: process.pid, startedAt: 1, lastActivity: 1,
    ...(accent !== undefined ? { accent: accent as string } : {}) };
  await client.connect(session, id);
  return client;
}

it.each(["red", "#fff", "#12345g", "#1234567", "#123456\n", 42, { color: "#123456" }])("drops %j without refusing registration", async accent => {
  const observer = await connect("observer");
  await connect("peer", accent);
  const row = (await observer.listSessions()).find(row => row.id === "peer");
  expect(row).toBeDefined();
  expect(row).not.toHaveProperty("accent");
});

it("normalizes and shares an accent on join, list, presence, message, receipt, and control", async () => {
  const observer = await connect("observer", "#FF79C6");
  const joined = once(observer, "session_joined");
  const peer = await connect("peer", "#123ABC");
  expect((await joined)[0]).toMatchObject({ id: "peer", accent: "#123abc" });
  const row = async () => (await observer.listSessions()).find(row => row.id === "peer");
  expect(await row()).toMatchObject({ accent: "#123abc" });

  const presence = once(observer, "presence_update");
  peer.updatePresence({ accent: "#A1B2C3" });
  expect((await presence)[0]).toMatchObject({ id: "peer", accent: "#a1b2c3" });
  const renamed = once(observer, "presence_update");
  peer.updatePresence({ name: "renamed" });
  expect((await renamed)[0]).toMatchObject({ name: "renamed", accent: "#a1b2c3" });
  const invalid = once(observer, "presence_update");
  peer.updatePresence({ status: "idle", accent: "invalid" });
  expect((await invalid)[0]).toMatchObject({ status: "idle", accent: "#a1b2c3" });

  const received = once(observer, "message");
  expect(await peer.send("observer", { messageId: "accent-message", text: "fixture" })).toMatchObject({ delivered: true });
  expect((await received)[0]).toMatchObject({ id: "peer", accent: "#a1b2c3" });
  const receipt = once(peer, "message_receipt");
  observer.sendMessageReceipt({ messageId: "accent-message", status: "unknown", timestamp: Date.now() });
  expect((await receipt)[0]).toMatchObject({ id: "observer", accent: "#ff79c6" });

  const control = once(observer, "message_control");
  expect(await peer.cancelMessage("accent-message")).toMatchObject({ delivered: true });
  expect((await control)[0]).toMatchObject({ id: "peer", accent: "#a1b2c3" });
  const cleared = once(observer, "presence_update");
  peer.updatePresence({ accent: null });
  expect((await cleared)[0]).not.toHaveProperty("accent");
  expect(await row()).not.toHaveProperty("accent");
});

it("emits byte-identical portable presence and remote dispatch with and without a local accent", async () => {
  bridge = new IntercomFederationClient();
  const agentDir = getAgentDirPath();
  const frames: FederationDispatch[] = [];
  const remote: RemoteSessionInfo = { remote: true, id: "remote", address: { sessionId: "remote", scopeId: null }, machineId: "machine-2",
    machineAlias: "peer.invalid", homeEpoch: 1, activationEpoch: "remote-activation", endpointEpoch: "remote-activation", name: "helper",
    cwd: "/project", model: "fixture", startedAt: 1, lastActivity: 1 };
  await bridge.connect({ feature: FEDERATION_FEATURE, agentDir, credential: authorizeTestBridge(agentDir, "machine-1"), machineId: "machine-1", machineAlias: "local.invalid" }, {
    dispatch: async frame => {
      frames.push(frame);
      return { delivery: "queued", retryable: false, outcomeKnown: true, acceptance: { accepted: true, durable: true, location: "source" } };
    },
    receipt() {}, control() {},
  });
  bridge.publishPresence([remote]);
  async function snapshot(accent?: string) {
    const snapshots: LocalPresence[][] = [];
    const collect = (rows: LocalPresence[]) => snapshots.push(rows);
    bridge!.on("presence", collect);
    try {
      const client = await connect("portable", accent);
      await bridge!.inspectBlockers({ sessionId: "portable", scopeId: null });
      const frame = snapshots.find(rows => rows.some(row => row.address.sessionId === "portable"));
      expect(frame?.find(row => row.address.sessionId === "portable")).toMatchObject({ activationEpoch: "portable-activation", startedAt: 1, lastActivity: 1 });
      const clock = vi.spyOn(Date, "now").mockReturnValueOnce(100).mockReturnValueOnce(100);
      try {
        expect(await client.send("peer.invalid/helper", { messageId: "portable-msg", text: "fixture" })).toMatchObject({ delivered: true });
      } finally { clock.mockRestore(); }
      const dispatch = frames.pop();
      expect(dispatch).toMatchObject({ from: { sessionId: "portable", scopeId: null }, to: remote, message: { id: "portable-msg", timestamp: 100 } });
      const bytes = JSON.stringify({ presence: frame, dispatch });
      const left = once(bridge!, "presence");
      await client.disconnect();
      expect((await left)[0]).toEqual([]);
      return bytes;
    } finally { bridge!.off("presence", collect); }
  }
  expect(await snapshot("#a1b2c3")).toBe(await snapshot());
});
