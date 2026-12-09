import { expect, it, onTestFinished, vi } from "vitest";
import { once } from "node:events";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FEDERATION_FEATURE, type FederationBridge } from "../protocol.js";
import { authorizeTestBridge } from "../test-support.js";
import { IntercomClient, IntercomFederationClient } from "./client.js";
import { useLinkBroker } from "./roam-link-fixture.js";

const fx = useLinkBroker();

it("delivers to local session IDs unsupported by resident fences without a bridge", async () => {
  vi.stubEnv("PI_CODING_AGENT_DIR", fx.agentDir);
  const sender = new IntercomClient(), recipient = new IntercomClient();
  onTestFinished(async () => {
    try { await Promise.all([sender.disconnect(), recipient.disconnect()]); }
    finally { vi.unstubAllEnvs(); }
  });
  const longId = "a".repeat(300);
  const registration = { cwd: "/fixture", model: "fixture", pid: process.pid, startedAt: 1, lastActivity: 1 };
  await sender.connect(registration, "sender");
  await recipient.connect(registration, longId);
  const received = once(recipient, "message");
  expect(await sender.send(longId, { messageId: "long-local", text: "local message" })).toMatchObject({ delivered: true });
  expect(await received).toEqual(expect.arrayContaining([expect.objectContaining({ id: "long-local" })]));
});

it("refuses local delivery when a supported resident fence marker is damaged", async () => {
  vi.stubEnv("PI_CODING_AGENT_DIR", fx.agentDir);
  const sender = new IntercomClient(), recipient = new IntercomClient();
  onTestFinished(async () => {
    try { await Promise.all([sender.disconnect(), recipient.disconnect()]); }
    finally { vi.unstubAllEnvs(); }
  });
  const sessionId = "b".repeat(256);
  const registration = { cwd: "/fixture", model: "fixture", pid: process.pid, startedAt: 1, lastActivity: 1 };
  await sender.connect(registration, "sender");
  await recipient.connect(registration, sessionId);
  const directory = join(fx.intercomDir, "resident-fences");
  mkdirSync(directory, { mode: 0o700 });
  const name = createHash("sha256").update(sessionId).digest("hex") + ".json";
  writeFileSync(join(directory, name), "damaged", { mode: 0o600 });
  expect(await sender.send(sessionId, { messageId: "damaged-fence", text: "local message" }))
    .toMatchObject({ delivered: false, code: "E_FEDERATION_REFUSED", reason: "bridge-unavailable" });
});

it("delivers between connected residents after the bridge goes away but keeps its move fence", async () => {
  vi.stubEnv("PI_CODING_AGENT_DIR", fx.agentDir);
  const bridge = new IntercomFederationClient();
  const sender = new IntercomClient(), open = new IntercomClient(), fenced = new IntercomClient();
  const moved = new IntercomClient(), homed = new IntercomClient();
  onTestFinished(async () => {
    await Promise.all([bridge.close(), sender.disconnect(), open.disconnect(), fenced.disconnect(), moved.disconnect(), homed.disconnect()]);
    vi.unstubAllEnvs();
  });
  await bridge.connect({ feature: FEDERATION_FEATURE, agentDir: fx.agentDir,
    credential: authorizeTestBridge(fx.agentDir, "machine-fixture"), machineId: "machine-fixture", machineAlias: "local.invalid", moveFences: true }, {
    async dispatch() { throw new Error("Expected direct local delivery after disconnect"); }, receipt() {}, control() {},
    async intake(_action, fence) { return fence.generation; },
  });
  const address = (sessionId: string) => ({ sessionId, scopeId: null });
  for (const [client, sessionId] of [[sender, "sender"], [open, "open-recipient"], [fenced, "fenced-recipient"], [moved, "moved-recipient"]] as const) {
    await client.connect({ address: address(sessionId), cwd: "/fixture", model: "fixture", pid: process.pid,
      startedAt: 1, lastActivity: 1, activationEpoch: `${sessionId}-activation` }, sessionId);
  }
  await homed.connect({ address: address("homed-recipient"), homeEpoch: 1, cwd: "/fixture", model: "fixture",
    pid: process.pid, startedAt: 1, lastActivity: 1, activationEpoch: "homed-activation" }, "homed-recipient");
  const homedTarget = (await sender.listSessions()).find(session => session.id === "homed-recipient");
  if (!homedTarget?.endpointEpoch) throw new Error("Missing pinned recipient");
  expect(await bridge.intake("close", { address: address("fenced-recipient"), moveId: "fixture-move", expectedEpoch: 1,
    generation: "fence-generation" })).toBe("fence-generation");
  expect(await fx.request({ kind: "fenceResident", sessionId: "moved-recipient", fenceId: "first-home-move" }))
    .toMatchObject({ kind: "residentFence", ok: true });
  await bridge.close();
  expect(await sender.send("moved-recipient", { messageId: "outage-moved", text: "local message" }))
    .toMatchObject({ delivered: false, code: "E_FEDERATION_REFUSED", reason: "bridge-unavailable" });
  expect(await sender.send("open-recipient", { messageId: "outage-pinned", text: "local message",
    exactTarget: { id: homedTarget.id, endpointEpoch: homedTarget.endpointEpoch } }))
    .toMatchObject({ delivered: false, code: "E_FEDERATION_REFUSED", reason: "bridge-unavailable" });
  const received = once(open, "message");
  expect(await sender.send("open-recipient", { messageId: "outage-local", text: "local message" })).toMatchObject({ delivered: true });
  expect(await received).toEqual(expect.arrayContaining([expect.objectContaining({ id: "outage-local" })]));
  expect(await sender.send("fenced-recipient", { messageId: "outage-frozen", text: "local message" }))
    .toMatchObject({ delivered: false, code: "E_INTERCOM_FROZEN" });
});

it("keeps acknowledged intake closed across a broker restart and bridge disconnect", async () => {
  vi.stubEnv("PI_CODING_AGENT_DIR", fx.agentDir);
  const bridge = new IntercomFederationClient();
  const sender = new IntercomClient(), recipient = new IntercomClient();
  onTestFinished(async () => {
    await Promise.all([bridge.close(), sender.disconnect(), recipient.disconnect()]);
    vi.unstubAllEnvs();
  });
  const fence = { address: { sessionId: "recipient", scopeId: null }, moveId: "fixture-move", expectedEpoch: 1,
    generation: "fence-generation" };
  const registration = { feature: FEDERATION_FEATURE, agentDir: fx.agentDir,
    credential: authorizeTestBridge(fx.agentDir, "machine-fixture"), machineId: "machine-fixture", machineAlias: "local.invalid", moveFences: true } as const;
  let bridgeIntake: "unset" | "closed" | "open" = "unset";
  const survivingBridge: FederationBridge = {
    async dispatch() { throw new Error("Expected direct local delivery after disconnect"); }, receipt() {}, control() {},
    async intake(action, requested) {
      if (requested.address.sessionId !== fence.address.sessionId || requested.address.scopeId !== fence.address.scopeId ||
          requested.moveId !== fence.moveId || requested.expectedEpoch !== fence.expectedEpoch || requested.generation !== fence.generation) return null;
      if (action === "check") return bridgeIntake === "closed" ? requested.generation : null;
      if (action === "open" && bridgeIntake === "unset") return null;
      bridgeIntake = action === "close" ? "closed" : "open";
      return requested.generation;
    },
  };
  await bridge.connect(registration, survivingBridge);
  expect(await bridge.intake("close", fence)).toBe(fence.generation);
  const disconnected = once(bridge, "disconnected");
  await fx.stop();
  await disconnected;
  await fx.start();
  for (const [client, sessionId] of [[sender, "sender"], [recipient, "recipient"]] as const) {
    await client.connect({ address: { sessionId, scopeId: null }, cwd: "/fixture", model: "fixture", pid: process.pid,
      startedAt: 1, lastActivity: 1, activationEpoch: `${sessionId}-activation` }, sessionId);
  }

  expect(await sender.send("recipient", { messageId: "while-closed", text: "local message" }))
    .toMatchObject({ delivered: false, code: "E_INTERCOM_FROZEN" });

  await bridge.connect(registration, survivingBridge);
  expect(await bridge.intake("check", fence)).toBeNull();
  expect(await bridge.intake("open", fence)).toBeNull();
  expect(await bridge.intake("close", { ...fence, generation: "stale" })).toBeNull();
  expect(await bridge.intake("close", fence)).toBe(fence.generation);
  expect(await bridge.intake("check", fence)).toBe(fence.generation);
  expect(await bridge.intake("open", fence)).toBe(fence.generation);
  await bridge.close();
  const received = once(recipient, "message");
  expect(await sender.send("recipient", { messageId: "after-open", text: "local message" })).toMatchObject({ delivered: true });
  expect(await received).toEqual(expect.arrayContaining([expect.objectContaining({ id: "after-open" })]));
});

it("delivers local mail without a POSIX uid and still enforces live move fences", async () => {
  vi.stubEnv("PI_CODING_AGENT_DIR", fx.agentDir);
  // Keep the real local socket, but start the broker without the uid API that Windows lacks.
  vi.stubEnv("NODE_OPTIONS", `${process.env.NODE_OPTIONS ?? ""} --import=data:text/javascript,delete%20process.getuid`.trim());
  const bridge = new IntercomFederationClient();
  const sender = new IntercomClient(), recipient = new IntercomClient(), homed = new IntercomClient();
  onTestFinished(async () => {
    try { await Promise.all([bridge.close(), sender.disconnect(), recipient.disconnect(), homed.disconnect()]); }
    finally { vi.unstubAllEnvs(); }
  });
  await fx.stop();
  await fx.start();
  for (const [client, sessionId, homeEpoch] of [[sender, "sender", undefined], [recipient, "recipient", undefined], [homed, "homed", 1]] as const) {
    await client.connect({ address: { sessionId, scopeId: null }, cwd: "/fixture", model: "fixture", pid: process.pid,
      startedAt: 1, lastActivity: 1, activationEpoch: `${sessionId}-activation`, homeEpoch }, sessionId);
  }

  const received = once(recipient, "message");
  expect(await sender.send("recipient", { messageId: "no-uid-local", text: "local message" })).toMatchObject({ delivered: true });
  expect(await received).toEqual(expect.arrayContaining([expect.objectContaining({ id: "no-uid-local" })]));
  expect(await sender.send("homed", { messageId: "no-uid-homed", text: "local message" }))
    .toMatchObject({ delivered: false, code: "E_FEDERATION_REFUSED", reason: "bridge-unavailable" });

  await bridge.connect({ feature: FEDERATION_FEATURE, agentDir: fx.agentDir,
    credential: authorizeTestBridge(fx.agentDir, "machine-fixture"), machineId: "machine-fixture", machineAlias: "local.invalid", moveFences: true }, {
    async dispatch() { throw new Error("Expected direct local delivery after disconnect"); }, receipt() {}, control() {},
    async intake(_action, fence) { return fence.generation; },
  });
  expect(await bridge.intake("close", { address: { sessionId: "recipient", scopeId: null }, moveId: "fixture-move", expectedEpoch: 1,
    generation: "no-uid-generation" })).toBe("no-uid-generation");
  await bridge.close();
  expect(await sender.send("recipient", { messageId: "no-uid-frozen", text: "local message" }))
    .toMatchObject({ delivered: false, code: "E_INTERCOM_FROZEN" });
});
