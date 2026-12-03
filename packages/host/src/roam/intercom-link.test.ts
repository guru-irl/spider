import { expect, it, onTestFinished, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as broker from "@spider/intercom/broker/roam-link-client";
import { testTmpDir } from "../../../intercom/src/test-support.js";
import { createHostIntercomLink } from "./intercom-link.js";

const hubId = "11111111-1111-4111-8111-111111111111";
const boxId = "22222222-2222-4222-8222-222222222222";

function enrolledBox() {
  const root = mkdtempSync(join(testTmpDir(), "box-link-"));
  onTestFinished(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }); });
  const agentDir = join(root, "agent");
  vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
  mkdirSync(join(root, "roam"), { mode: 0o700 });
  mkdirSync(join(root, "herdr"), { mode: 0o700 });
  const write = (file: string, value: unknown) => writeFileSync(join(root, file), JSON.stringify(value), { mode: 0o600 });
  write("roam/config.json", { enabled: true, role: "box", machineId: boxId, hubMachineId: hubId, peers: [], coreUnit: "fixture.service" });
  write("roam/machine.json", { machineId: boxId });
  write("roam/intercom-v0.json", { version: 1, sendTo: [], acceptFrom: [{ machineId: hubId, alias: "mac" }] });
  write("herdr/config.json", { mode: "core-only", globalRoot: root, agentDirectory: agentDir, machines: [],
    core: { binary: process.execPath, config: join(root, "core.toml") }, shellRc: join(root, "shell.rc") });
  const link = createHostIntercomLink(root, { id: "box-session", address: { sessionId: "box-session", scopeId: null },
    endpointEpoch: "box-epoch", v0HomeEpoch: 1, cwd: root, model: "fixture", pid: process.pid, startedAt: 1, lastActivity: 1 });
  const request = vi.spyOn(broker, "requestLinkBroker").mockImplementation(async (agent, frame) => {
    expect(agent).toBe(agentDir);
    if (frame.kind === "linkGeneration" && frame.hubId === hubId) return { kind: "linkGeneration", generation: "current" };
    if (frame.kind !== "submitLink" || frame.hubId !== hubId) throw new Error("Expected work on the enrolled hub's poll");
    const op = frame.operation;
    expect(op).toMatchObject({ toMachineId: hubId, generation: "current", from: { machineId: boxId, sessionId: "box-session", endpointEpoch: "box-epoch" } });
    const result = { kind: "result", machineId: hubId, generation: op.generation, operationId: op.operationId } as const;
    if (op.kind === "lookup") {
      const match = op.selector.value === (op.selector.by === "id" ? "hub-session" : "observer");
      return { kind: "submitted", result: { ...result, for: "lookup", outcome: match
        ? { kind: "matches", rows: [{ sessionId: "hub-session", name: "observer", endpointEpoch: "hub-epoch", pin: { kind: "resident" } }] }
        : { kind: "refused", code: "no-match" } } };
    }
    expect(op).toMatchObject({ delivery: "send", target: { machineId: hubId, sessionId: "hub-session", endpointEpoch: "hub-epoch" } });
    return { kind: "submitted", result: { ...result, for: "deliver", outcome: { kind: "socket_delivered", id: op.message.id } } };
  });
  return { link, request };
}

it.each(["hub/observer", "HUB/observer", "mac/observer", `${hubId}/hub-session`])("sends to %s from a box with no direct return route", async selector => {
  const { link } = enrolledBox();
  const plan = await link.prepareLinkTarget(selector);
  expect(plan).toMatchObject({ kind: "remote", sessionId: "hub-session" });
  if (plan.kind !== "remote") throw new Error("Expected a negotiated target");
  expect(await plan.send({ id: "update", timestamp: 1, text: "ready" })).toEqual({ kind: "socket_delivered", id: "update" });
});

it("does not contact the broker for an unrelated machine qualifier", async () => {
  const { link, request } = enrolledBox();
  expect(await link.prepareLinkTarget("unrelated.invalid/observer")).toEqual({ kind: "refused", code: "not-configured" });
  expect(request).not.toHaveBeenCalled();
});
