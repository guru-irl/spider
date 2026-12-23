import { createServer } from "node:net";
import { chmodSync } from "node:fs";
import { createMessageReader, writeMessage } from "@spider/intercom/broker/framing";
import { INTERCOM_PROTOCOL_NAME, INTERCOM_PROTOCOL_VERSION } from "@spider/intercom/broker/paths";
import { INTERCOM_LINK_FEATURE, type LinkDelivery, type LinkResult } from "@spider/intercom/roam-link";
import { decodeNegotiatedReply, encodeNegotiatedPoll, INTERCOM_LINK_POLL_FEATURE, parseNegotiatedBrokerPoll } from "@spider/intercom/broker/roam-relay-client";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createRelayLinks } from "@spider/intercom/broker/relay-links";
import * as observations from "@spider/intercom/broker/relay-observations";
import type { RelayPeer } from "@spider/intercom/relay-protocol";
import { testTmpDir } from "@spider/intercom/test-support";
import { afterEach, expect, it, vi } from "vitest";
import { main } from "../cli";
import type { Peer } from "../contracts";
import * as doctor from "../local-diagnostics";
import { readLocalIdentity } from "../runtime";

const relay = { machineId: "11111111-1111-4111-8111-111111111111", alias: "relay-1.invalid" };
const linked = { machineId: "22222222-2222-4222-8222-222222222222", alias: "linked.invalid" };
const target = { machineId: "33333333-3333-4333-8333-333333333333", alias: "target.invalid" };
const START = 1_800_000_000_000;
const roots: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true });
});

function machine(identity: RelayPeer, alias: string | null = identity.alias) {
  const root = mkdtempSync(join(testTmpDir(), "rd-")), agentDir = join(root, "agent");
  roots.push(root);
  for (const dir of ["agent", "roam", "herdr"]) mkdirSync(join(root, dir), { mode: 0o700 });
  const write = (file: string, value: unknown) => writeFileSync(join(root, file), JSON.stringify(value), { mode: 0o600 });
  write("roam/config.json", { enabled: true, role: identity === relay ? "hub" : "box", machineId: identity.machineId,
    hubMachineId: relay.machineId, peers: [], discoveryRoots: [], coreUnit: "fixture.service", intercom: { enabled: false, machineAlias: alias } });
  write("roam/machine.json", { machineId: identity.machineId });
  write("herdr/config.json", { mode: "core-only", core: { binary: "/usr/bin/env", config: join(root, "core.toml") },
    globalRoot: root, agentDirectory: agentDir, shellRc: join(root, "shell.rc"), machines: [] });
  const peer: Peer = { ...identity, node: "/node", pi: "/pi", cli: "/spider", core: "/core", globalRoot: root, agentDir };
  return { root, agentDir, peer, configure: (routes: object = {}) => write("roam/intercom-v0.json", {
    version: 2, sendTo: [], acceptFrom: [], relays: [relay.machineId], ...routes,
  }) };
}
type Machine = ReturnType<typeof machine>;

function select(m: Machine) {
  vi.stubEnv("SPIDER_GLOBAL_ROOT", m.root);
  vi.stubEnv("PI_CODING_AGENT_DIR", undefined);
  vi.stubEnv("HC_SOCKET", join(m.root, "hc.sock"));
  vi.stubEnv("HC_SESSION", "relay-fixture");
}
function linkRows(m: Machine, now?: number) {
  return doctor.localRelayDiagnostics(m.root, readLocalIdentity(m.root), now).filter(row => row.reason.startsWith("intercom-link: "));
}
it("names missing config without starting or creating a broker", () => {
  const carrier = machine(relay);
  select(carrier);
  expect(doctor.localRelayDiagnostics(carrier.root, readLocalIdentity(carrier.root))[0]?.reason).toContain("config-missing");
  expect(existsSync(join(carrier.root, "roam", "relay"))).toBe(false);
  expect(existsSync(join(carrier.agentDir, "intercom"))).toBe(false);
});

it("reports managed links without reading a retired relay observation", () => {
  const m = machine(relay);
  select(m);
  m.configure({ sendTo: [linked, target].map(({ machineId, alias }) => ({ ...m.peer, machineId, alias })), linkTo: [target.machineId] });
  observations.writeManagedLinkObservation(m.root, linked, { state: "up", failure: null, topologyRefusal: null, warnings: [] }, START);
  const retired = join(m.root, "roam", "relay", "out", `${target.machineId}.json`);
  writeFileSync(retired, JSON.stringify({ version: 1, alias: target.alias, observedAtMs: START, expiresAtMs: null,
    state: "down", sinceMs: START, lastCallMs: null, lastError: "poll-closed", messagesCarried: 0 }), { mode: 0o600 });
  expect(linkRows(m, START).map(row => row.reason)).toEqual(["intercom-link: linked.invalid up"]);
});

it("reports negotiation, topology refusal, and topology warning as separate text and JSON rows", async () => {
  const m = machine(relay);
  select(m);
  m.configure({ sendTo: [linked, target].map(({ machineId, alias }) => ({ ...m.peer, machineId, alias })), linkTo: [linked.machineId, target.machineId] });
  observations.writeManagedLinkObservation(m.root, linked, { state: "down", failure: "upgrade-required", topologyRefusal: null, warnings: [] }, START);
  observations.writeManagedLinkObservation(m.root, target, { state: "down", failure: null, topologyRefusal: "box-route-to-hub",
    warnings: [{ code: "box-route-to-box", coreId: "fixture-box-core" }] }, START);
  const rows = doctor.localRelayDiagnostics(m.root, readLocalIdentity(m.root), START);
  const expected = [
    { severity: "warning", reason: "intercom-link: linked.invalid upgrade-required" },
    { severity: "block", reason: "intercom-topology: target.invalid box-route-to-hub" },
    { severity: "warning", reason: "intercom-topology: target.invalid box-route-to-box (fixture-box-core)" },
  ];
  expect(rows).toEqual(expect.arrayContaining(expected.map(row => expect.objectContaining(row))));
  vi.spyOn(Date, "now").mockReturnValue(START);
  for (const json of [true, false]) {
    const out: string[] = [];
    await main(["roam", "doctor", ...(json ? ["--json"] : [])], { out: chunk => out.push(chunk), err() {} });
    if (json) expect(JSON.parse(out.join("")).value.diagnostics).toEqual(expect.arrayContaining(expected.map(row => expect.objectContaining(row))));
    else for (const { reason } of expected) expect(out.join("")).toContain(reason);
  }
});


it("the upgraded box rejects legacy hub polls and a discovery-only broker without opening the outbox", async () => {
  const m = machine(linked);
  m.configure({ version: 1, sendTo: [], acceptFrom: [relay], relays: undefined });
  select(m);
  const socketPath = join(m.agentDir, "intercom", "broker.sock");
  mkdirSync(join(m.agentDir, "intercom"), { mode: 0o700 });
  let instance = "broker-first", pollSupported = false;
  const requests: string[] = [];
  const links = createRelayLinks({ now: () => performance.now(), wallNow: Date.now,
    later(ms, fn) { const timer = setTimeout(fn, ms); return () => clearTimeout(timer); } });
  let opened!: () => void;
  const heldOpened = new Promise<void>(resolve => { opened = resolve; });
  const server = createServer(socket => {
    socket.on("data", createMessageReader(value => {
      const raw = value as { type: string; requestId: string };
      requests.push(raw.type);
      if (raw.type === "health") {
        writeMessage(socket, { type: "health_ok", requestId: raw.requestId, protocol: INTERCOM_PROTOCOL_NAME,
          version: INTERCOM_PROTOCOL_VERSION, implementation: "spider", brokerInstanceId: instance,
          features: [INTERCOM_LINK_FEATURE, ...(pollSupported ? [INTERCOM_LINK_POLL_FEATURE] : [])] });
        return;
      }
      const request = parseNegotiatedBrokerPoll(value);
      if (!request) { socket.destroy(); return; }
      const { result: _result, holdMs, ...header } = request.poll;
      void links.pollLink(request.poll, { recheck: async () => true,
        async writeReply(reply) {
          writeMessage(socket, { ...header, type: "roam_link_poll_ready", requestId: request.requestId, ok: reply.ok,
            ...(reply.ok ? {} : { code: reply.code }), count: reply.submissions.length });
          for (const operation of reply.submissions) writeMessage(socket, { type: "roam_link_poll_submission", requestId: request.requestId, operation });
          await new Promise<void>(resolve => socket.end(resolve));
        },
      });
      if (holdMs === 20_000) opened();
    }, () => socket.destroy()));
  });
  server.listen(socketPath);
  await once(server, "listening");
  chmodSync(socketPath, 0o600);
  const run = async (args: string[], stdin: Buffer) => {
    const out: string[] = [];
    expect(await main(["--global-root", m.root, "roam", "agent", "--v0", ...args], { out: chunk => out.push(chunk), err() {} }, { stdin })).toBe(0);
    return Buffer.from(out.join(""));
  };
  const probe = (hubId = relay.machineId) => run(["intercom-link", "probe", hubId],
    Buffer.from(`${JSON.stringify({ kind: "probe", toMachineId: linked.machineId, generation: "first", operationId: "probe" })}\n`));
  const pair = { machineId: linked.machineId, hubId: relay.machineId, brokerInstanceId: instance, generation: "first", pollId: "poll", holdMs: 20_000 } as const;
  const held = async () => decodeNegotiatedReply(await run(["intercom-link", "poll"], encodeNegotiatedPoll(pair)), pair);
  try {
    m.configure({ version: 1, sendTo: [], acceptFrom: [relay], relays: undefined });
    expect(JSON.parse((await probe(target.machineId)).toString())).toMatchObject({ kind: "probe-refused", code: "unauthorized" });
    expect(requests).toEqual([]);
    expect(JSON.parse((await probe()).toString())).toMatchObject({ kind: "probe-refused", code: "upgrade-required" });
    expect(requests).toEqual(["health"]);
    pollSupported = true;
    expect(JSON.parse((await probe()).toString())).toMatchObject({ kind: "probe-ready", brokerInstanceId: instance });
    expect(requests).toEqual(["health", "health"]);
    const pending = held();
    await heldOpened;
    const from = { machineId: linked.machineId, scopeId: null, endpointEpoch: "epoch", sessionId: "sender", pin: { kind: "resident" as const } };
    const operation: LinkDelivery = { kind: "deliver", delivery: "send", generation: pair.generation, operationId: "op", toMachineId: relay.machineId,
      from, target: { ...from, machineId: relay.machineId, sessionId: "receiver" }, message: { id: "msg", text: "hello", timestamp: 0 } };
    const submitted = links.submitLink(relay.machineId, operation, performance.now() + 5000);
    expect(await pending).toEqual({ ok: true, submissions: [operation] });
    const result: LinkResult = { kind: "result", machineId: relay.machineId, generation: pair.generation, operationId: "op",
      for: "deliver", outcome: { kind: "socket_delivered", id: "msg" } };
    const quick = { ...pair, holdMs: 0 as const, pollId: "quick", result };
    expect(decodeNegotiatedReply(await run(["intercom-link", "poll"], encodeNegotiatedPoll(quick)), quick)).toEqual({ ok: true, submissions: [] });
    expect(await submitted).toEqual(result);
    instance = "replacement";
    expect(await held()).toEqual({ ok: false, code: "changed", submissions: [] });
    expect(requests).toEqual(["health", "health", "health", "roam_link_poll", "health", "roam_link_poll", "health"]);
  } finally { links.close(); server.close(); await once(server, "close"); }
});
