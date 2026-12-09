import { expect, it, onTestFinished, vi } from "vitest";
import { once } from "node:events";
import { FEDERATION_FEATURE } from "../protocol.js";
import { authorizeTestBridge } from "../test-support.js";
import { IntercomClient, IntercomFederationClient } from "./client.js";
import { useLinkBroker } from "./roam-link-fixture.js";

const fx = useLinkBroker();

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
