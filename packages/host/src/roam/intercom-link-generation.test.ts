import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import type { LinkDispatchOperation } from "@spider/roam/relocate/intercom";
import { testTmpDir } from "../../../intercom/src/test-support.js";
import { createHostIntercomLink } from "./intercom-link.js";

const hubId = "11111111-1111-4111-8111-111111111111";
const boxId = "22222222-2222-4222-8222-222222222222";

async function hubFixture(generation: (socket: Socket) => void, loseDeliveryReply = false) {
  const root = mkdtempSync(join(testTmpDir(), "g-"));
  const roam = join(root, "roam"), agent = join(root, "agent");
  mkdirSync(roam, { mode: 0o700 });
  mkdirSync(join(root, "herdr"), { mode: 0o700 });
  vi.stubEnv("PI_CODING_AGENT_DIR", agent);
  const write = (file: string, value: unknown) => writeFileSync(join(root, file), JSON.stringify(value), { mode: 0o600 });
  const box = { machineId: boxId, alias: "box.invalid", node: process.execPath, pi: "/fixture/pi", cli: "/fixture/cli",
    core: "/fixture/core", globalRoot: "/fixture/root", agentDir: "/fixture/agent" };
  write("roam/config.json", { enabled: true, role: "hub", machineId: hubId, hubMachineId: hubId, peers: [box], coreUnit: "fixture.service" });
  write("roam/machine.json", { machineId: hubId });
  write("roam/intercom-v0.json", { version: 1, sendTo: [box], acceptFrom: [] });
  write("herdr/config.json", { mode: "core-only", globalRoot: root, agentDirectory: agent, machines: [],
    core: { binary: process.execPath, config: join(root, "core.toml") }, shellRc: join(root, "shell.rc") });
  const received: LinkDispatchOperation[] = [], sockets = new Set<Socket>();
  const server = createServer(socket => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.once("close", () => sockets.delete(socket));
    let input = "";
    socket.on("data", bytes => {
      input += bytes.toString();
      if (!input.endsWith("\n")) return;
      const frame = JSON.parse(input) as { kind: string; request: LinkDispatchOperation };
      if (frame.kind === "intercom-link-generation") { generation(socket); return; }
      if (frame.kind !== "intercom-link") throw new Error("Unexpected request");
      const op = frame.request;
      received.push(op);
      const header = { kind: "result", machineId: hubId, generation: op.generation, operationId: op.operationId };
      if (op.kind === "lookup") answer(socket, frame.kind, { ...header, for: "lookup", outcome: { kind: "matches", rows: [
        { sessionId: "box-session", name: "observer", endpointEpoch: "box-epoch", pin: { kind: "resident" } },
      ] } });
      else if (op.kind === "deliver") {
        if (loseDeliveryReply) socket.destroy();
        else answer(socket, frame.kind, { ...header, for: "deliver", outcome: { kind: "socket_delivered", id: op.message.id } });
      } else throw new Error("Unexpected operation");
    });
  });
  const path = join(roam, "relocate.sock");
  onTestFinished(async () => {
    vi.useRealTimers();
    for (const socket of sockets) socket.destroy();
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(path, resolve); });
  chmodSync(path, 0o600);
  const link = createHostIntercomLink(root, { id: "hub-session", address: { sessionId: "hub-session", scopeId: null },
    endpointEpoch: "hub-epoch", cwd: root, model: "fixture", pid: process.pid, startedAt: 1, lastActivity: 1 });
  return { link, received };
}

function answer(socket: Socket, kind: string, result: unknown) {
  socket.end(`${JSON.stringify({ version: 1, kind, result })}\n`);
}

it("sends once when the hub answers the generation read after one second", async () => {
  let asked!: (socket: Socket) => void;
  const request = new Promise<Socket>(resolve => { asked = resolve; });
  const { link, received } = await hubFixture(asked);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const pending = link.prepareLinkTarget("box.invalid/box-session");
  const socket = await request;
  await vi.advanceTimersByTimeAsync(1_200);
  answer(socket, "intercom-link-generation", "current");
  const plan = await pending;
  expect(plan).toMatchObject({ kind: "remote", target: { machineId: boxId, id: "box-session" } });
  if (plan.kind !== "remote") throw new Error("Expected a negotiated target");
  expect(await plan.send({ id: "update", timestamp: 1, text: "ready" })).toEqual({ kind: "socket_delivered", id: "update" });
  expect(received.filter(op => op.kind === "deliver")).toMatchObject([{ message: { id: "update", text: "ready" } }]);
}, 10_000);

it("bounds an unresponsive generation read without submitting a message", async () => {
  let asked!: () => void;
  const request = new Promise<void>(resolve => { asked = resolve; });
  const { link, received } = await hubFixture(() => asked());
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  let settled = false;
  const plan = link.prepareLinkTarget("box.invalid/box-session").then(result => { settled = true; return result; });
  await request;
  await vi.advanceTimersByTimeAsync(19_999);
  expect(settled).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(await plan).toEqual({ kind: "refused", code: "unreachable" });
  expect(received).toEqual([]);
});

it("keeps a delivered message unknown when its acknowledgement is lost", async () => {
  const { link, received } = await hubFixture(socket => answer(socket, "intercom-link-generation", "current"), true);
  const plan = await link.prepareLinkTarget("box.invalid/box-session");
  if (plan.kind !== "remote") throw new Error("Expected a negotiated target");
  expect(await plan.send({ id: "uncertain", timestamp: 1, text: "once" })).toEqual({ kind: "unknown", id: "uncertain" });
  expect(received.filter(op => op.kind === "deliver")).toMatchObject([{ message: { id: "uncertain", text: "once" } }]);
});

it("cancels a generation read without submitting a message", async () => {
  let asked!: () => void;
  const request = new Promise<void>(resolve => { asked = resolve; });
  const { link, received } = await hubFixture(() => asked());
  const abort = new AbortController();
  const plan = link.prepareLinkTarget("box.invalid/box-session", abort.signal);
  await request;
  abort.abort();
  expect(await plan).toEqual({ kind: "refused", code: "unreachable" });
  expect(received).toEqual([]);
  // Well below the read limit, so an ignored cancel fails here instead of running out with the same answer.
}, 5_000);
