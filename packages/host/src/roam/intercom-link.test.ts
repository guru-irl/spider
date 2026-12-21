import { expect, it, onTestFinished, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as broker from "@spider/intercom/broker/roam-link-client";
import * as control from "@spider/roam/relocate/control-socket";
import type { LinkDispatchOperation } from "@spider/roam/relocate/intercom";
import { testTmpDir } from "../../../intercom/src/test-support.js";
import { createHostIntercomLink } from "./intercom-link.js";

const hubId = "11111111-1111-4111-8111-111111111111";
const boxId = "22222222-2222-4222-8222-222222222222";

function enrolledBox(hubAlias = "desk.invalid") {
  const root = mkdtempSync(join(testTmpDir(), "box-link-"));
  onTestFinished(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }); });
  const agentDir = join(root, "agent");
  vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
  mkdirSync(join(root, "roam"), { mode: 0o700 });
  mkdirSync(join(root, "herdr"), { mode: 0o700 });
  const write = (file: string, value: unknown) => writeFileSync(join(root, file), JSON.stringify(value), { mode: 0o600 });
  write("roam/config.json", { enabled: true, role: "box", machineId: boxId, hubMachineId: hubId, peers: [], coreUnit: "fixture.service" });
  write("roam/machine.json", { machineId: boxId });
  write("roam/intercom-v0.json", { version: 1, sendTo: [], acceptFrom: [{ machineId: hubId, alias: hubAlias }] });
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
    if (op.kind !== "deliver") throw new Error("Expected a delivery");
    expect(op).toMatchObject({ delivery: "send", target: { machineId: hubId, sessionId: "hub-session", endpointEpoch: "hub-epoch" } });
    return { kind: "submitted", result: { ...result, for: "deliver", outcome: { kind: "socket_delivered", id: op.message.id } } };
  });
  return { link, request };
}

it.each(["hub/hub-session", "HUB/observer", "desk.invalid/observer", `${hubId}/hub-session`])("sends to %s from a box with no direct return route", async selector => {
  const { link } = enrolledBox();
  const plan = await link.prepareLinkTarget(selector);
  expect(plan).toMatchObject({ kind: "remote", label: "desk.invalid/hub-session",
    target: { machine: "desk.invalid", machineId: hubId, name: "observer", id: "hub-session" } });
  if (plan.kind !== "remote") throw new Error("Expected a negotiated target");
  expect(await plan.send({ id: "update", timestamp: 1, text: "ready" })).toEqual({ kind: "socket_delivered", id: "update" });
});

it("lists another machine through the enrolled hub and refuses incomplete results", async () => {
  const { link, request } = enrolledBox();
  let complete = true;
  request.mockImplementation(async (_agent, frame) => {
    if (frame.kind === "linkGeneration") return { kind: "linkGeneration", generation: "current" };
    if (frame.kind !== "submitLink" || frame.operation.kind !== "roster") throw new Error("Expected a roster request");
    const op = frame.operation;
    expect(op).toMatchObject({ toMachineId: "@other.invalid", generation: "current", from: { machineId: boxId } });
    return { kind: "submitted", result: { kind: "result", machineId: hubId, generation: op.generation, operationId: op.operationId,
      for: "roster", outcome: { kind: "page", machine: true, complete, nextCursor: complete ? null : "remote-session", rows: [
        { sessionId: "remote-session", name: "helper", endpointEpoch: "remote-epoch", pin: { kind: "resident" }, cwd: "/work", model: "model", status: "idle" },
      ] } } };
  });
  expect(await link.listMachine!("other.invalid")).toMatchObject({ kind: "page", rows: [{ name: "helper", cwd: "/work", model: "model", status: "idle" }] });
  complete = false;
  expect(await link.listMachine!("other.invalid")).toEqual({ kind: "refused", code: "incomplete" });
});

it("bounds a list when the transport ignores cancellation", async () => {
  const { link, request } = enrolledBox();
  vi.useFakeTimers();
  onTestFinished(() => { vi.useRealTimers(); });
  request.mockImplementation(() => new Promise(() => {}));
  const result = link.listMachine!("other.invalid");
  await vi.advanceTimersByTimeAsync(20_000);
  expect(await result).toEqual({ kind: "refused", code: "unreachable" });
});

it("reports the hub as unreachable when the broker has no active generation", async () => {
  const { link, request } = enrolledBox();
  request.mockResolvedValue({ kind: "linkGeneration", generation: null });
  expect(await link.prepareLinkTarget("hub/observer")).toEqual({ kind: "refused", code: "unreachable" });
  expect(await link.prepareLinkTarget("unknown.invalid/observer")).toEqual({ kind: "refused", code: "not-configured" });
});

it("asks for an upgrade only when the broker reports that it lacks link support", async () => {
  const { link, request } = enrolledBox();
  request.mockResolvedValue({ kind: "refused", code: "unsupported" });
  expect(await link.prepareLinkTarget("hub/observer")).toEqual({ kind: "refused", code: "upgrade-required" });
});

it("routes a hub alias on the hub to the enrolled box", async () => {
  const root = mkdtempSync(join(testTmpDir(), "hub-link-"));
  onTestFinished(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }); });
  const agentDir = join(root, "agent");
  vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
  mkdirSync(join(root, "roam"), { mode: 0o700 });
  mkdirSync(join(root, "herdr"), { mode: 0o700 });
  const write = (file: string, value: unknown) => writeFileSync(join(root, file), JSON.stringify(value), { mode: 0o600 });
  const box = { machineId: boxId, alias: "hub", node: process.execPath, pi: "/fixture/pi", cli: "/fixture/cli",
    core: "/fixture/core", globalRoot: "/fixture/root", agentDir: "/fixture/agent" };
  write("roam/config.json", { enabled: true, role: "hub", machineId: hubId, hubMachineId: hubId, peers: [box], coreUnit: "fixture.service" });
  write("roam/machine.json", { machineId: hubId });
  write("roam/intercom-v0.json", { version: 1, sendTo: [box], acceptFrom: [] });
  write("herdr/config.json", { mode: "core-only", globalRoot: root, agentDirectory: agentDir, machines: [],
    core: { binary: process.execPath, config: join(root, "core.toml") }, shellRc: join(root, "shell.rc") });
  const operations: LinkDispatchOperation[] = [];
  vi.spyOn(control, "requestV0Read").mockImplementation(async (actualRoot, kind, request) => {
    expect(actualRoot).toBe(root);
    if (kind === "intercom-link-generation") {
      expect(request).toEqual({ machineId: boxId });
      return "current";
    }
    expect(kind).toBe("intercom-link");
    const op = request as LinkDispatchOperation;
    operations.push(op);
    const result = { kind: "result", machineId: hubId, generation: op.generation, operationId: op.operationId };
    if (op.kind === "lookup") return { ...result, for: "lookup", outcome: op.selector.by === "id"
      ? { kind: "refused", code: "no-match" }
      : { kind: "matches", rows: [{ sessionId: "box-session", name: "observer", endpointEpoch: "box-epoch", pin: { kind: "resident" } }] } };
    if (op.kind === "deliver") return { ...result, for: "deliver", outcome: { kind: "socket_delivered", id: op.message.id } };
    throw new Error("Unexpected operation");
  });
  const link = createHostIntercomLink(root, { id: "hub-session", address: { sessionId: "hub-session", scopeId: null },
    endpointEpoch: "hub-epoch", cwd: root, model: "fixture", pid: process.pid, startedAt: 1, lastActivity: 1 });
  const plan = await link.prepareLinkTarget("hub/observer");
  expect(plan).toMatchObject({ kind: "remote", label: `${boxId}/box-session`,
    target: { machine: boxId, name: "observer", id: "box-session" } });
  if (plan.kind !== "remote") throw new Error("Expected a negotiated target");
  expect(await plan.send({ id: "update", timestamp: 1, text: "ready" })).toEqual({ kind: "socket_delivered", id: "update" });
  expect(operations.map(op => [op.kind, op.toMachineId])).toEqual([["lookup", boxId], ["lookup", boxId], ["deliver", boxId]]);
});

const otherId = "33333333-3333-4333-8333-333333333333";

it.each(["other.invalid/helper", `${otherId}/helper`])("sends to %s using the enrolled hub's poll", async selector => {
  const { link, request } = enrolledBox();
  request.mockImplementation(async (_agent, frame) => {
    if (frame.kind === "linkGeneration") return { kind: "linkGeneration", generation: "current" };
    if (frame.kind !== "submitLink" || frame.hubId !== hubId) throw new Error("Expected the enrolled hub's poll");
    const op = frame.operation;
    expect(op.generation).toBe("current");
    const result = { kind: "result", machineId: hubId, generation: op.generation, operationId: op.operationId } as const;
    if (op.kind === "lookup") return { kind: "submitted", result: { ...result, for: "lookup", outcome: op.selector.by === "id"
      ? { kind: "refused", code: "no-match" }
      : { kind: "matches", rows: [{ sessionId: "other-session", name: "helper", endpointEpoch: "other-epoch", pin: { kind: "resident" } }],
        target: { machineId: otherId, label: "other.invalid", generation: "destination-current" } } } };
    if (op.kind !== "deliver") throw new Error("Expected a delivery");
    expect(op).toMatchObject({ delivery: "send", toMachineId: otherId, targetGeneration: "destination-current",
      target: { machineId: otherId, sessionId: "other-session", endpointEpoch: "other-epoch" } });
    return { kind: "submitted", result: { ...result, for: "deliver", outcome: { kind: "socket_delivered", id: op.message.id } } };
  });
  const plan = await link.prepareLinkTarget(selector);
  expect(plan).toMatchObject({ kind: "remote", target: { machineId: otherId, id: "other-session" } });
  if (plan.kind !== "remote") throw new Error("Expected another box");
  expect(await plan.send({ id: "update", timestamp: 1, text: "ready" })).toEqual({ kind: "socket_delivered", id: "update" });
});

it("retries a correction by exact IDs even when the target machine ID is the local hub alias", async () => {
  const { link, request } = enrolledBox(otherId);
  const suggestion = `${otherId}//other-session`;
  let available = true;
  request.mockImplementation(async (_agent, frame) => {
    if (frame.kind === "linkGeneration") return { kind: "linkGeneration", generation: "current" };
    if (frame.kind !== "submitLink" || frame.operation.kind !== "lookup") throw new Error("Expected a lookup");
    const op = frame.operation;
    const result = { kind: "result", machineId: hubId, generation: op.generation, operationId: op.operationId, for: "lookup" } as const;
    if (op.toMachineId === "@wrong.invalid") return { kind: "submitted", result: { ...result,
      outcome: { kind: "refused", code: "no-match", suggestion } } };
    expect(op).toMatchObject({ toMachineId: `@${otherId}`, selector: { by: "id", value: "other-session" } });
    return { kind: "submitted", result: { ...result, outcome: available
      ? { kind: "matches", rows: [{ sessionId: "other-session", endpointEpoch: "other-epoch", pin: { kind: "resident" } }],
        target: { machineId: otherId, label: "other.invalid", generation: "destination-current" } }
      : { kind: "refused", code: "no-match" } } };
  });
  const miss = await link.prepareLinkTarget("wrong.invalid/helper");
  if (miss.kind !== "refused" || !miss.suggestion) throw new Error("Missing suggestion");
  expect(await link.prepareLinkTarget(miss.suggestion)).toMatchObject({ kind: "remote", target: { machineId: otherId, id: "other-session" } });
  available = false;
  expect(await link.prepareLinkTarget(miss.suggestion)).toEqual({ kind: "refused", code: "no-match" });
});

it("replies to the box named in the broker's grant on the current generation without a new lookup", async () => {
  const { link, request } = enrolledBox();
  request.mockImplementation(async (_agent, frame) => {
    if (frame.kind === "linkGeneration") return { kind: "linkGeneration", generation: "current" };
    if (frame.kind === "getReplyGrant") return { kind: "replyGrant", generation: "before-reconnect", remainingMs: 10_000,
      recipient: frame.recipient, asker: { machineId: otherId, sessionId: "asker", scopeId: null, endpointEpoch: "other", pin: { kind: "resident" } } };
    if (frame.kind !== "submitLink" || frame.hubId !== hubId || frame.operation.kind !== "deliver") throw new Error("Expected a reply on the hub's poll");
    const op = frame.operation;
    expect(op).toMatchObject({ delivery: "reply", replyTo: "ask", toMachineId: otherId, generation: "current", target: { sessionId: "asker" } });
    return { kind: "submitted", result: { kind: "result", machineId: hubId, generation: op.generation, operationId: op.operationId,
      for: "deliver", outcome: { kind: "socket_delivered", id: op.message.id } } };
  });
  expect(await link.reply("ask", { id: "answer", timestamp: 1, text: "ready" })).toEqual({ kind: "socket_delivered", id: "answer" });
});


it("returns the hub's correction for a name miss without retargeting the message", async () => {
  const { link, request } = enrolledBox();
  request.mockImplementation(async (_agent, frame) => {
    if (frame.kind === "linkGeneration") return { kind: "linkGeneration", generation: "current" };
    if (frame.kind !== "submitLink" || frame.hubId !== hubId || frame.operation.kind !== "lookup")
      throw new Error("Expected only lookups on the enrolled hub's poll");
    const op = frame.operation;
    return { kind: "submitted", result: { kind: "result", machineId: hubId, generation: op.generation, operationId: op.operationId,
      for: "lookup", outcome: { kind: "refused", code: "no-match",
        ...(op.toMachineId === `@${hubId}` && { suggestion: "other.invalid/helper" }) } } };
  });
  expect(await link.prepareLinkTarget("desk.invalid/helper")).toEqual({ kind: "refused", code: "no-match", suggestion: "other.invalid/helper" });
});
