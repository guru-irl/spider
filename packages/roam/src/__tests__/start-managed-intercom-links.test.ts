import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { testTmpDir } from "@spider/intercom/test-support";
import { HerdrError } from "@spider/herdr/client/parse";
import * as broker from "@spider/intercom/broker/roam-link-client";
import { decodeNegotiatedPoll, encodeNegotiatedReply } from "@spider/intercom/broker/roam-relay-client";
import * as observations from "@spider/intercom/broker/relay-observations";
import { INTERCOM_LINK_FEATURE, type LinkLookup, type LinkResult } from "@spider/intercom/roam-link";
import { DEFAULT_LIMITS, disabledIntercom, type Peer, type RoamConfig, type Transport } from "../contracts";
import { startManagedIntercomLinks } from "../relocate/relay-service";
import * as transport from "../transport";
import { deferred } from "./relocate-fakes";

const { readManagedLinkObservation } = observations;
const hubId = "11111111-1111-4111-8111-111111111111";
const boxId = "22222222-2222-4222-8222-222222222222";
const clock = { now: Date.now, later: () => () => {} };
const roots: string[] = [];
const stops: (() => Promise<void>)[] = [];
afterEach(async () => {
  try {
    const drained = await Promise.allSettled(stops.splice(0).map(stop => stop()));
    const failure = drained.find(result => result.status === "rejected");
    if (failure) throw failure.reason;
  } finally {
    vi.restoreAllMocks(); vi.unstubAllEnvs();
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  }
});

function startFixture(root: string) {
  const service = startManagedIntercomLinks(root, hubId, clock);
  let stopped: Promise<void> | undefined;
  const stop = () => stopped ??= service.stop();
  stops.push(stop);
  return { ...service, stop };
}

function fixture(identity: Partial<Pick<RoamConfig, "role" | "machineId" | "hubMachineId">> = {}, failResult = false) {
  const root = mkdtempSync(join(testTmpDir(), "managed-")); roots.push(root);
  const agentDir = join(root, "agent");
  for (const dir of ["herdr", "roam", "agent"]) mkdirSync(join(root, dir), { mode: 0o700 });
  vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
  vi.stubEnv("HC_SOCKET", join(root, "core.sock"));
  const peer: Peer = { machineId: boxId, alias: "box.invalid", node: "/node", pi: "/pi", cli: "/cli", core: "/hc",
    agentDir: "/agent", globalRoot: "/root" };
  const config: RoamConfig = { enabled: true, role: "hub", machineId: hubId, hubMachineId: hubId, peers: identity.machineId === boxId ? [] : [peer],
    discoveryRoots: [], coreUnit: "core", syncMs: 10000, limits: DEFAULT_LIMITS, intercom: disabledIntercom(), ...identity };
  const write = (file: string, value: unknown) => writeFileSync(join(root, file), JSON.stringify(value), { mode: 0o600 });
  write("roam/config.json", config);
  write("roam/machine.json", { machineId: config.machineId });
  write("roam/intercom-v0.json", { version: 1, sendTo: [peer], acceptFrom: [] });
  write("herdr/config.json", { mode: "core-only", core: { binary: "/hc", config: join(root, "core.toml") }, globalRoot: root,
    agentDirectory: agentDir, shellRc: join(root, "shell.rc"), machines: [] });
  const submitted: LinkResult[] = [];
  const resultSubmitted = deferred();
  let submittedLookup = false;
  const exec: Transport["exec"] = async (_handle, argv, options) => {
    if (argv[4] === "probe") {
      const { generation, operationId } = JSON.parse(options.stdin!.toString());
      return Buffer.from(`${JSON.stringify({ kind: "probe-ready", generation, operationId, machineId: boxId,
        helperFeature: INTERCOM_LINK_FEATURE, brokerFeature: INTERCOM_LINK_FEATURE, brokerInstanceId: "box-broker" })}\n`);
    }
    expect(argv[4]).toBe("poll");
    const poll = decodeNegotiatedPoll(options.stdin!);
    if (poll.result) {
      submitted.push(poll.result);
      resultSubmitted.resolve();
      if (failResult) throw new HerdrError("cli-timeout", "untrusted fixture diagnostics");
      return encodeNegotiatedReply(poll, { ok: true, submissions: [] });
    }
    if (!submittedLookup) {
      submittedLookup = true;
      const lookup: LinkLookup = { kind: "lookup", operationId: "lookup-1", toMachineId: hubId, generation: poll.generation,
        from: { machineId: boxId, sessionId: "from-1", scopeId: "scope-1", endpointEpoch: "epoch-1", pin: { kind: "resident" } },
        selector: { by: "id", value: "another-session" } };
      return encodeNegotiatedReply(poll, { ok: true, submissions: [lookup] });
    }
    return new Promise((_resolve, reject) => {
      const stop = () => reject(new Error("poll stopped"));
      if (options.signal?.aborted) stop(); else options.signal?.addEventListener("abort", stop, { once: true });
    });
  };
  const unused = async () => { throw new Error("unexpected transport call"); };
  vi.spyOn(transport, "readIntercomHubCoreIds").mockResolvedValue(new Set(["hub-core"]));
  vi.spyOn(transport, "createIntercomLinkTransport").mockReturnValue({
    transport: { exec, resolve: unused, bootstrapProbe: unused, run: unused, read: unused, write: unused },
    readRoutes: async () => new Map([[boxId, { kind: "connected", fence: { localCoreId: "hub-core", coreId: "box-core", namespace: "default" } }]]),
    pin: async handle => ({ handle, coreId: "box-core" }), checkPin: async () => {},
    readBoxMachines: async () => ({ kind: "inventory", bytes: Buffer.from('{"machines":[]}') }),
  });
  return { root, peer, agentDir, submitted, resultSubmitted: resultSubmitted.promise };
}

it.each([
  { name: "box role", identity: { role: "box", machineId: boxId } },
  { name: "wrong hub", identity: { machineId: boxId, hubMachineId: boxId } },
] as const)("refuses to start for $name", ({ identity }) => {
  const f = fixture(identity);
  expect(() => startFixture(f.root)).toThrow("Hub identity changed");
});

it.each([
  { brokerCode: "unsupported", failure: "upgrade-required" },
  { brokerCode: "unreachable", failure: "unreachable" },
  { brokerCode: "unauthorized", failure: "unreachable" },
] as const)("reports a $brokerCode broker as $failure", async ({ brokerCode, failure }) => {
  const f = fixture();
  vi.spyOn(broker, "requestLinkBroker").mockResolvedValue({ kind: "refused", code: brokerCode });
  const service = startFixture(f.root);
  try {
    await service.refresh();
    expect(service.currentLink(boxId)).toBeNull();
    expect(readManagedLinkObservation(f.root, f.peer, Date.now())).toMatchObject({ state: "down", failure });
  } finally { await service.stop(); }
});

it("keeps private generation history after a broker instance change and a manager restart", async () => {
  const f = fixture();
  const request = vi.spyOn(broker, "requestLinkBroker").mockResolvedValue({ kind: "ready", brokerInstanceId: "hub-broker" });
  const service = startFixture(f.root);
  let generation: string | undefined;
  try {
    await service.refresh();
    await f.resultSubmitted;
    const link = service.currentLink(boxId)!;
    generation = link.generation;
    request.mockResolvedValue({ kind: "ready", brokerInstanceId: "replacement-broker" });
    expect(await service.checkCurrent(link)).toBe(false);
    expect(readManagedLinkObservation(f.root, f.peer, Date.now())).toMatchObject({ state: "down", failure: "changed" });
  } finally { await service.stop(); }

  request.mockResolvedValue({ kind: "refused", code: "unsupported" });
  const restarted = startFixture(f.root);
  try { await restarted.refresh(); } finally { await restarted.stop(); }
  const file = join(f.root, "roam", "intercom-link-transitions.json");
  expect(existsSync(file)).toBe(true);
  expect(statSync(file).mode & 0o777).toBe(0o600);
  const { records } = JSON.parse(readFileSync(file, "utf8"));
  expect(records).toContainEqual(expect.objectContaining({ event: "start", peerId: boxId, generation }));
  expect(records).toContainEqual(expect.objectContaining({ event: "end", peerId: boxId, generation,
    stage: "hub-broker", failure: "broker-instance-changed" }));
});

it("records a result-call failure without copying its diagnostics", async () => {
  const f = fixture({}, true);
  vi.spyOn(broker, "requestLinkBroker").mockResolvedValue({ kind: "ready", brokerInstanceId: "hub-broker" });
  const publish = observations.writeManagedLinkObservation;
  const down = deferred();
  vi.spyOn(observations, "writeManagedLinkObservation").mockImplementation((...args) => {
    publish(...args);
    if (args[2].state === "down" && args[2].failure === "poll-timeout") down.resolve();
  });
  const service = startFixture(f.root);
  await down.promise;
  expect(service.currentLink(boxId)).toBeNull();
  expect(readManagedLinkObservation(f.root, f.peer, Date.now())).toMatchObject({ state: "down", failure: "poll-timeout" });
  await service.stop();
  const file = join(f.root, "roam", "intercom-link-transitions.json");
  expect(existsSync(file)).toBe(true);
  const raw = readFileSync(file, "utf8");
  expect(raw).not.toContain("untrusted fixture diagnostics");
  const { records } = JSON.parse(raw);
  expect(records).toContainEqual(expect.objectContaining({ event: "end", peerId: boxId, stage: "result",
    failure: "poll-failure", detail: "poll-timeout" }));
});

it("retains only the last 128 generation transitions", async () => {
  const f = fixture();
  const file = join(f.root, "roam", "intercom-link-transitions.json");
  const prior = Array.from({ length: 128 }, (_, i) => ({ peerId: boxId, event: "start", stage: "poll",
    generation: `past-${i}`, observedAtMs: i }));
  writeFileSync(file, JSON.stringify({ version: 1, records: prior }), { mode: 0o600, flag: "wx" });
  vi.spyOn(broker, "requestLinkBroker").mockResolvedValue({ kind: "refused", code: "unsupported" });
  const service = startFixture(f.root);
  try { await service.refresh(); } finally { await service.stop(); }
  const { records } = JSON.parse(readFileSync(file, "utf8"));
  expect(records).toHaveLength(128);
  expect(records[0]).toMatchObject({ generation: "past-1" });
  expect(records.at(-1)).toMatchObject({ event: "refused", generation: null, stage: "hub-broker", failure: "broker-unavailable" });
});

it("returns a correlated unsupported reply when the hub has no dispatcher", async () => {
  const f = fixture();
  vi.spyOn(broker, "requestLinkBroker").mockImplementation(async (dir, request) => {
    expect(dir).toBe(f.agentDir);
    expect(request).toEqual({ kind: "ready" });
    return { kind: "ready", brokerInstanceId: "hub-broker" };
  });
  const service = startFixture(f.root);
  try {
    await service.refresh();
    await f.resultSubmitted;
    expect(f.submitted).toHaveLength(1);
    const [result] = f.submitted;
    const link = service.currentLink(boxId);
    expect(link).toMatchObject({ hubBrokerInstanceId: "hub-broker", brokerInstanceId: "box-broker" });
    expect(result).toEqual({ kind: "result", for: "lookup", machineId: hubId, generation: link?.generation,
      operationId: "lookup-1", outcome: { kind: "refused", code: "unsupported" } });
  } finally { await service.stop(); }
});
