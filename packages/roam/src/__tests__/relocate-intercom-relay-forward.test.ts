import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { pathToFileURL } from "node:url";
import { createConnection, type Socket } from "node:net";
import { createMessageReader, writeMessage } from "@spider/intercom/broker/framing";
import { pollNegotiatedBroker } from "@spider/intercom/broker/roam-relay-client";
import { join } from "node:path";
import { openJournal } from "../journal";
import { revokeMachine } from "../revocation";
import { migrate, openDb } from "@spider/db-core";
import { IntercomClient } from "@spider/intercom/broker/client";
import { requestV0Broker } from "@spider/intercom/broker/roam-v0-client";
import { decodeRelayPollReply, RELAY_PROTOCOL_VERSION, type RelaySubmit } from "@spider/intercom/relay-protocol";
import type { V0RelayAgentRequest } from "@spider/intercom/roam-v0";
import { startTestBroker, stopTestBroker, testBrokerEnv, testTmpDir } from "@spider/intercom/test-support";
import type { Message, SessionInfo } from "@spider/intercom/types";
import { buildIntercomFixture as buildIntercom } from "../../../../scripts/test-bundle-fixtures.mjs";
import { main } from "../cli";
import type { Peer, Transport } from "../contracts";
import { requestLinkBroker } from "@spider/intercom/broker/roam-link-client";
import { INTERCOM_LINK_FEATURE, type HubLinkDelivery, type LinkDelivery, type LinkLookup, type LinkResult, type PinnedEndpoint } from "@spider/intercom/roam-link";
import { currentBoxLinkGeneration, submitBoxLinkOperation, submitHubLinkOperation } from "../relocate/intercom-relay-route";
import { serveV0Control, type V0HubControlServices } from "../relocate/service";
import type { NegotiatedLink } from "../relocate/relay-service";
import * as intercom from "../relocate/intercom";

const HUB = "11111111-1111-4111-8111-111111111111";
const ORIGIN = "22222222-2222-4222-8222-222222222222";
const RELAY = "33333333-3333-4333-8333-333333333333";
const TARGET = "44444444-4444-4444-8444-444444444444";
const SCOPE = "scope-1";
const aliases = { [HUB]: "hub.invalid", [ORIGIN]: "origin.invalid", [RELAY]: "relay.invalid", [TARGET]: "target.invalid" };
const roots: string[] = [];
const clients: IntercomClient[] = [];
const linkSockets: Socket[] = [];
const controls: { close(): Promise<void> }[] = [];
const brokers: ReturnType<typeof startTestBroker>[] = [];
const brokerBuild = mkdtempSync(join(testTmpDir(), "rf-build-"));

function machine(id: keyof typeof aliases) {
  const root = mkdtempSync(join(testTmpDir(), "rf-"));
  roots.push(root);
  const agentDir = join(root, "agent");
  for (const dir of ["agent", "roam", "herdr"]) mkdirSync(join(root, dir), { mode: 0o700 });
  writeFileSync(join(root, "roam", "config.json"), JSON.stringify({
    enabled: true, role: id === HUB ? "hub" : "box", machineId: id, hubMachineId: HUB,
    peers: [], discoveryRoots: [], coreUnit: "core.service",
  }), { mode: 0o600 });
  writeFileSync(join(root, "roam", "machine.json"), JSON.stringify({ machineId: id }), { mode: 0o600 });
  writeFileSync(join(root, "herdr", "config.json"), JSON.stringify({
    mode: "core-only", core: { binary: "/usr/bin/env", config: join(root, "core.toml") },
    globalRoot: root, agentDirectory: agentDir, shellRc: join(root, "shell.rc"), machines: [],
  }), { mode: 0o600 });
  return { id, alias: aliases[id], root, agentDir };
}
type Machine = ReturnType<typeof machine>;

function peer(m: Machine): Peer {
  return { machineId: m.id, alias: m.alias, node: "/node", pi: "/pi", cli: "/spider", core: "/core",
    globalRoot: m.root, agentDir: m.agentDir };
}
function configure(m: Machine, routes: object) {
  writeFileSync(join(m.root, "roam", "intercom-v0.json"), JSON.stringify({ version: 2, sendTo: [], acceptFrom: [], ...routes }), { mode: 0o600 });
}
function writeHome(m: Machine, sessionId: string, owner: Machine, epoch: number, state = "running") {
  const db = openDb(join(m.root, "spider.db"));
  try {
    migrate(db, "global", { machineId: m.id, globalRoot: m.root });
    db.prepare("UPDATE roam_meta SET store_key='global' WHERE id=1").run();
    db.prepare(`INSERT INTO session_homes (session_id,machine_id,epoch,updated_at,state,destination,move_id) VALUES (?,?,?,1,?,?,?)
      ON CONFLICT(session_id) DO UPDATE SET machine_id=excluded.machine_id, epoch=excluded.epoch,
        state=excluded.state, destination=excluded.destination, move_id=excluded.move_id`)
      .run(sessionId, owner.id, epoch, state, state === "moving" ? ORIGIN : null, state === "moving" ? `v0-${TARGET}` : null);
  } finally { db.close(); }
}

async function startBroker(m: Machine, negotiated = false, fakeTime = false) {
  const entry = join(brokerBuild, "broker.mjs");
  const clock = `import { mock } from "node:test";
    mock.timers.enable({ apis: ["setTimeout"] });
    let now = 0;
    Object.defineProperty(globalThis.performance, "now", { value: () => now });
    process.on("message", ms => { now += ms; mock.timers.tick(ms); process.send(now); });
    await import(${JSON.stringify(pathToFileURL(entry).href)});`;
  const broker = startTestBroker(process.execPath, fakeTime ? ["--input-type=module", "-e", clock] : [entry], {
    env: { ...testBrokerEnv(), PI_CODING_AGENT_DIR: m.agentDir, ...(negotiated && { SPIDER_GLOBAL_ROOT: m.root }) },
    stdio: ["pipe", "pipe", "pipe", ...(fakeTime ? ["ipc" as const] : [])],
  });
  brokers.push(broker);
  await new Promise<void>((ready, reject) => {
    broker.once("exit", code => reject(new Error(`Private broker exited with ${code}`)));
    broker.stdout!.on("data", chunk => { if (String(chunk).includes("Intercom broker started")) ready(); });
  });
  return { async advance(ms: number) {
    if (!fakeTime) throw new Error("This broker has no controlled clock");
    const received = once(broker, "message");
    broker.send(ms);
    await received;
  } };
}

async function register(m: Machine, sessionId: string, name: string, v0HomeEpoch: number | undefined, scopeId = SCOPE,
  onMessage?: (from: SessionInfo, message: Message) => void) {
  const client = new IntercomClient();
  clients.push(client);
  if (onMessage) client.on("message", onMessage);
  vi.stubEnv("PI_CODING_AGENT_DIR", m.agentDir);
  vi.stubEnv("PI_INTERCOM_SCOPE_ID", scopeId);
  try {
    await client.connect({ address: { sessionId, scopeId }, name, v0HomeEpoch,
      cwd: m.root, model: "fixture", pid: process.pid, startedAt: 1, lastActivity: 1 }, `live-${sessionId}`);
  } finally { vi.stubEnv("PI_CODING_AGENT_DIR", undefined); }
  return client;
}

const agentArgs = ["roam", "agent", "--v0", "intercom"];
async function agent(m: Machine, stdin: Buffer, argv: readonly string[] = agentArgs) {
  let out = "", err = "";
  const exit = await main(["--global-root", m.root, ...argv], { out: chunk => { out += chunk; }, err: chunk => { err += chunk; } }, { stdin });
  expect(exit, err).toBe(0);
  return Buffer.from(out);
}

/** Old-to-old control with the retained legacy parser and receiver, not the upgraded ingress. */
async function legacyAgent(m: Machine, bytes: Buffer) {
  const result = await intercom.createV0Intercom(m.root).handle(JSON.parse(bytes.toString()));
  if (!result) throw new Error("Invalid legacy fixture frame");
  return Buffer.from(JSON.stringify(result));
}

type Faults = {
  afterLookup?(): void | Promise<void>;
  beforeWrite?(): void;
  afterWrite?(reply: Buffer): Buffer;
};

async function forwardingFixture(mode: "remote" | "local" | "hub" = "remote") {
  const origin = machine(ORIGIN), relay = machine(mode === "hub" ? HUB : RELAY);
  const receiver = mode === "remote" ? machine(TARGET) : relay;
  const relays = [relay.id];
  const grant = { machineId: origin.id, alias: origin.alias };
  const receiverPolicy = { relays, acceptFrom: mode === "hub" ? [] : [grant] };
  const relayRoutes = { relays, linkTo: [origin.id], sendTo: [peer(origin), ...(receiver !== relay ? [peer(receiver)] : [])] };
  configure(origin, { relays });
  configure(relay, receiver === relay ? { ...relayRoutes, ...receiverPolicy } : relayRoutes);
  if (receiver !== relay) configure(receiver, receiverPolicy);
  for (const m of new Set([origin, relay, receiver])) {
    writeHome(m, "sender", origin, 1);
    writeHome(m, "recipient", receiver, 2);
  }
  const faults: Faults = {};
  const calls: string[] = [];
  const transport = (): Pick<Transport, "resolve" | "exec"> => ({
    async resolve(p) { expect(p).toEqual(peer(receiver)); return p; },
    async exec(p, argv, options) {
      expect(argv).toEqual(agentArgs);
      if (options.stdinForTimeout) faults.beforeWrite?.();
      const bytes = options.stdin ?? options.stdinForTimeout?.(options.timeoutMs - 2000);
      if (!bytes) throw new Error("Missing intercom request");
      calls.push(options.stdinForTimeout ? "deliver" : "lookup");
      const reply = await legacyAgent(receiver, bytes);
      if (options.stdinForTimeout) return faults.afterWrite ? faults.afterWrite(reply) : reply;
      await faults.afterLookup?.();
      return reply;
    },
  });
  const receipts: { id: string; origin: string | null; alias: string | null }[] = [];
  function record(from: SessionInfo, message: Message) {
    receipts.push({ id: message.id, origin: from.remote ? from.machineId : null, alias: from.remote ? from.machineAlias : null });
  }
  await startBroker(receiver);
  const recipient = await register(receiver, "recipient", "recipient", 2, SCOPE, record);
  async function received() {
    // A reply on each recipient connection follows any message already written there.
    for (const client of clients) if (client.isConnected()) await client.listSessions();
    return receipts;
  }
  function submit(id: string): RelaySubmit {
    return { type: "submit", kind: "send", from: { machineId: origin.id, address: { sessionId: "sender", scopeId: SCOPE },
      name: "sender", homeEpoch: 1, endpointEpoch: "sender-connection" },
    target: { machineId: receiver.id, selector: { by: "id", value: "recipient" }, homeEpoch: 2 },
    message: { id, text: "hello", timestamp: 123 } };
  }
  const forward = (input: RelaySubmit, signal?: AbortSignal) => intercom.createV0RelayForwarder(relay.root, { transport })(input, signal);
  return { origin, relay, receiver, grant, recipient, transport, calls, faults, submit, forward, record, received };
}

beforeAll(() => buildIntercom(brokerBuild));
afterAll(() => rmSync(brokerBuild, { recursive: true, force: true }));
beforeEach(() => vi.stubEnv("PI_CODING_AGENT_DIR", undefined));
afterEach(async () => {
  for (const socket of linkSockets.splice(0)) socket.destroy();
  for (const control of controls.splice(0)) await control.close();
  for (const client of clients.splice(0)) await client.disconnect();
  for (const broker of brokers.splice(0)) await stopTestBroker(broker);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

const receipt = (id: string) => [{ id, origin: ORIGIN, alias: "origin.invalid" }];
const refusal = (messageId: string, code: string, attempted = false) =>
  ({ type: "result", messageId, attempted, outcome: { kind: "refused", code } });

describe("roaming v0 relay forwarding", () => {
  it("delivers a direct control to the same live target with v1 routes", async () => {
    const f = await forwardingFixture();
    configure(f.origin, { version: 1, sendTo: [peer(f.receiver)] });
    configure(f.receiver, { version: 1, acceptFrom: [f.grant] });
    await startBroker(f.origin);
    const sender = await register(f.origin, "sender", "sender", 1);
    const locals = (await sender.listSessions()).filter(session => !session.remote);
    const from = locals.find(session => session.id === "live-sender");
    if (!from) throw new Error("Missing direct-control sender");
    const plan = await intercom.createV0Intercom(f.origin.root, { transport: f.transport }).prepare({ to: "recipient", from, locals });
    expect(plan.kind).toBe("remote");
    if (plan.kind !== "remote") throw new Error("Missing direct-control plan");
    expect(await plan.send(f.submit("direct").message)).toEqual({ kind: "socket_delivered", id: "direct" });
    expect(await f.received()).toEqual(receipt("direct"));
  });

  it("forwards a scoped name by direct call and retains the origin", async () => {
    const f = await forwardingFixture();
    writeHome(f.receiver, "shadow", f.receiver, 3);
    await register(f.receiver, "shadow", "recipient", 3, "scope-2", f.record);
    const submit = f.submit("forwarded");
    submit.target = { machineId: f.receiver.id, selector: { by: "name", value: "RECIPIENT" } };
    expect(await f.forward(submit)).toEqual({ type: "result", messageId: "forwarded", attempted: true,
      outcome: { kind: "socket_delivered", id: "forwarded" } });
    expect(await f.received()).toEqual(receipt("forwarded"));
    expect(f.calls).toEqual(["lookup", "deliver"]);
  });

  it("delivers on a box relay that owns the target without a remote call", async () => {
    const f = await forwardingFixture("local");
    expect(await f.forward(f.submit("local-relay"))).toEqual({ type: "result", messageId: "local-relay", attempted: true,
      outcome: { kind: "socket_delivered", id: "local-relay" } });
    expect(await f.received()).toEqual(receipt("local-relay"));
    expect(f.calls).toEqual([]);
  });

  it("requires the origin grant for relay-local delivery", async () => {
    const f = await forwardingFixture("local");
    configure(f.relay, { relays: [RELAY] });
    expect(await f.forward(f.submit("local-denied"))).toEqual(refusal("local-denied", "unauthorized"));
    expect(await f.received()).toEqual([]);
    expect(f.calls).toEqual([]);
  });

  it("refuses before lookup when this machine is no longer a relay", async () => {
    const f = await forwardingFixture();
    configure(f.relay, { relays: [], sendTo: [peer(f.origin), peer(f.receiver)] });
    expect(await f.forward(f.submit("relay-removed"))).toEqual(refusal("relay-removed", "unauthorized"));
    expect(f.calls).toEqual([]);
    expect(await f.received()).toEqual([]);
  });

  it.each(["relay", "origin"] as const)("refuses an unlisted %s without marking the lookup attempted", async missing => {
    const f = await forwardingFixture();
    configure(f.receiver, { relays: missing === "relay" ? [] : [RELAY], acceptFrom: missing === "origin" ? [] : [f.grant] });
    expect(await f.forward(f.submit("denied"))).toEqual(refusal("denied", "unauthorized"));
    expect(f.calls).toEqual(["lookup"]);
    expect(await f.received()).toEqual([]);
  });

  it.each(["relay", "origin"] as const)("makes a target refusal final when the %s grant disappears after lookup", async missing => {
    const f = await forwardingFixture();
    f.faults.afterLookup = () => configure(f.receiver, { relays: missing === "relay" ? [] : [RELAY], acceptFrom: missing === "origin" ? [] : [f.grant] });
    expect(await f.forward(f.submit("revoked"))).toEqual(refusal("revoked", "unauthorized", true));
    expect(f.calls).toEqual(["lookup", "deliver"]);
    expect(await f.received()).toEqual([]);
  });

  it("refuses an unsolicited send to a live local hub target as reply-only", async () => {
    const f = await forwardingFixture("hub");
    const submit = f.submit("hub-send");
    expect(await f.forward(submit)).toEqual(refusal("hub-send", "reply-only"));
    const lookup = { version: 1, kind: "lookup", requestId: "hub-lookup", toMachineId: HUB,
      from: submit.from, selector: submit.target.selector };
    const frame = Buffer.from(JSON.stringify({ version: 2, relayId: HUB, request: lookup }));
    expect(JSON.parse((await agent(f.relay, frame)).toString())).toMatchObject({ kind: "refused", code: "unauthorized" });
    const reply = await legacyAgent(f.relay, frame);
    expect(JSON.parse(reply.toString("utf8"))).toMatchObject({ kind: "refused", code: "reply-only" });
    expect(f.calls).toEqual([]);
    expect(await f.received()).toEqual([]);
  });

  it("rejects a relayed delivery for the wrong machine or scope before writing to the broker", async () => {
    const f = await forwardingFixture();
    const lookup = await requestV0Broker(f.receiver.agentDir, { kind: "lookup", scopeId: SCOPE, selector: { by: "id", value: "recipient" } });
    if (lookup.kind !== "matches" || lookup.targets.length !== 1) throw new Error("Missing receiving pin");
    const submit = f.submit("blocked");
    const request = { version: 1, kind: "deliver", requestId: "blocked-request", toMachineId: f.receiver.id,
      target: lookup.targets[0], from: submit.from, message: submit.message } as const;
    const testRequests: V0RelayAgentRequest["request"][] = [
      { ...request, toMachineId: RELAY },
      { ...request, target: { ...request.target, address: { ...request.target.address, scopeId: "scope-2" } } },
    ];
    for (const wrong of testRequests) {
      const reply = await legacyAgent(f.receiver, Buffer.from(JSON.stringify({ version: 2, relayId: RELAY, request: wrong })));
      expect(JSON.parse(reply.toString("utf8"))).toEqual({ version: 1, machineId: TARGET, requestId: "blocked-request",
        kind: "refused", code: "unauthorized" });
    }
    expect(await f.received()).toEqual([]);
  });

  it("refuses a stale pinned target", async () => {
    const f = await forwardingFixture();
    // The target's newer home is not yet visible to the relay or the old live endpoint.
    f.faults.afterLookup = () => writeHome(f.receiver, "recipient", f.receiver, 3);
    expect(await f.forward(f.submit("stale"))).toEqual(refusal("stale", "changed", true));
    expect(await f.received()).toEqual([]);
  });

  it("does not switch to a newly registered endpoint at the same home epoch", async () => {
    const f = await forwardingFixture();
    f.faults.afterLookup = async () => {
      await f.recipient.disconnect();
      await register(f.receiver, "recipient", "recipient", 2, SCOPE, f.record);
    };
    expect(await f.forward(f.submit("replaced"))).toEqual(refusal("replaced", "changed", true));
    expect(await f.received()).toEqual([]);
  });

  it("does not hand off if the relay sees a changed home during lookup", async () => {
    const f = await forwardingFixture();
    f.faults.afterLookup = () => writeHome(f.relay, "recipient", f.receiver, 3);
    expect(await f.forward(f.submit("changed"))).toEqual(refusal("changed", "changed"));
    expect(f.calls).toEqual(["lookup"]);
    expect(await f.received()).toEqual([]);
  });

  it("does not write to a route removed after lookup", async () => {
    const f = await forwardingFixture();
    f.faults.afterLookup = () => configure(f.relay, { relays: [RELAY] });
    expect(await f.forward(f.submit("route-removed"))).toEqual(refusal("route-removed", "changed"));
    expect(f.calls).toEqual(["lookup"]);
    expect(await f.received()).toEqual([]);
  });

  it.each([["moving", "moving"], ["stopped", "offline"]])("refuses a %s home before dispatch", async (state, code) => {
    const f = await forwardingFixture();
    writeHome(f.relay, "recipient", f.receiver, 3, state);
    expect(await f.forward(f.submit("not-running"))).toEqual(refusal("not-running", code));
    expect(f.calls).toEqual([]);
    expect(await f.received()).toEqual([]);
  });

  it("does not dispatch if the origin pin or the requested home epoch is stale", async () => {
    const f = await forwardingFixture();
    const submit = f.submit("stale-epoch");
    expect(await f.forward({ ...submit, target: { ...submit.target, homeEpoch: 1 } })).toEqual(refusal("stale-epoch", "changed"));
    writeHome(f.relay, "sender", f.origin, 2);
    expect(await f.forward(submit)).toEqual(refusal("stale-epoch", "changed"));
    expect(f.calls).toEqual([]);
    expect(await f.received()).toEqual([]);
  });

  it("refuses two live matches in the target scope", async () => {
    const f = await forwardingFixture();
    writeHome(f.relay, "other", f.receiver, 3);
    writeHome(f.receiver, "other", f.receiver, 3);
    await register(f.receiver, "other", "recipient", 3, SCOPE, f.record);
    const submit = f.submit("ambiguous");
    submit.target = { machineId: f.receiver.id, selector: { by: "name", value: "recipient" } };
    expect(await f.forward(submit)).toEqual(refusal("ambiguous", "ambiguous"));
    expect(f.calls).toEqual(["lookup"]);
    expect(await f.received()).toEqual([]);
  });

  it("delivers one routed ask and refuses unmatched replies and malformed threads", async () => {
    const ask = await forwardingFixture();
    const messages: Message[] = [];
    ask.recipient.on("message", (_from, message) => { messages.push(message); });
    expect(await ask.forward({ ...ask.submit("routed-ask"), kind: "ask", timeoutMs: 20_000 })).toEqual({
      type: "result", messageId: "routed-ask", attempted: true, outcome: { kind: "socket_delivered", id: "routed-ask" },
    });
    expect(await ask.received()).toEqual(receipt("routed-ask"));
    expect(messages).toMatchObject([{ id: "routed-ask", expectsReply: true, v0RelayAsk: true }]);

    const f = await forwardingFixture();
    const ready = { type: "ready", version: RELAY_PROTOCOL_VERSION, machineId: ORIGIN, linkId: "link", pollId: "poll", ok: true };
    async function forwardFrame(frame: unknown) {
      const { submissions } = decodeRelayPollReply(Buffer.from(`${JSON.stringify(ready)}\n${JSON.stringify(frame)}\n`));
      return f.forward(submissions[0]);
    }
    const submit = f.submit("malformed-thread");
    for (const invalid of [
      { ...submit, kind: "ask" },
      { ...submit, kind: "reply" },
      { ...submit, kind: "ask", thread: { kind: "reply", replyTo: "previous" } },
      { ...submit, kind: "reply", thread: { kind: "ask", timeoutMs: 20_000 } },
    ]) {
      await expect(forwardFrame(invalid)).rejects.toThrow("Invalid relay poll protocol");
    }
    expect(f.calls).toEqual([]);
    expect(await f.received()).toEqual([]);

    expect(await forwardFrame({ ...f.submit("unmatched-reply"), kind: "reply", replyTo: "previous" }))
      .toEqual(refusal("unmatched-reply", "asker-no-longer-waiting", true));
    expect(await f.received()).toEqual([]);
  });

  it.each(["failure", "abort"])("does not mark a %s before the delivery write as attempted", async fault => {
    const f = await forwardingFixture(), controller = new AbortController();
    f.faults.beforeWrite = () => {
      if (fault === "failure") throw new Error("Transport failed before handing off stdin");
      controller.abort();
    };
    expect(await f.forward(f.submit("before-write"), controller.signal)).toEqual(refusal("before-write", "unreachable"));
    expect(f.calls).toEqual(["lookup"]);
    expect(await f.received()).toEqual([]);
  });

  it.each(["lost", "wrong request"])("preserves unknown for a %s acknowledgement after a direct write", async fault => {
    const f = await forwardingFixture();
    f.faults.afterWrite = reply => {
      if (fault === "lost") throw new Error("Lost delivery acknowledgement");
      return Buffer.from(JSON.stringify({ ...JSON.parse(reply.toString("utf8")), requestId: "wrong" }));
    };
    expect(await f.forward(f.submit("lost"))).toEqual({ type: "result", messageId: "lost", attempted: true,
      outcome: { kind: "unknown", id: "lost" } });
    expect(f.calls).toEqual(["lookup", "deliver"]);
    expect(await f.received()).toEqual(receipt("lost"));
  });
});

async function negotiatedFixture(onHubDelivery?: (delivery: HubLinkDelivery) => Promise<void>, fakeHubTime = false,
  afterHubDelivery?: (delivery: HubLinkDelivery) => Promise<void>, secondBox = false) {
  const hub = machine(HUB), box = machine(ORIGIN), other = secondBox ? machine(TARGET) : null;
  const boxes = other ? [box, other] : [box];
  writeFileSync(join(hub.root, "roam", "config.json"), JSON.stringify({ enabled: true, role: "hub", machineId: hub.id, hubMachineId: hub.id,
    peers: boxes.map(peer), discoveryRoots: [], coreUnit: "core.service", intercom: {} }));
  configure(hub, { sendTo: boxes.map(peer) });
  for (const m of boxes) configure(m, { acceptFrom: [{ machineId: hub.id, alias: "desk.invalid" }] });
  for (const m of [hub, ...boxes]) writeHome(m, "unrelated", m, 1);
  const hubClock = await startBroker(hub, true, fakeHubTime);
  await Promise.all(boxes.map(m => startBroker(m, true)));
  const received: { id: string; origin: string | null }[] = [];
  const messageWaiters = new Map<string, (() => void)[]>();
  function waitForMessage(id: string): Promise<void> {
    if (received.some(message => message.id === id)) return Promise.resolve();
    return new Promise(resolve => messageWaiters.set(id, [...(messageWaiters.get(id) ?? []), resolve]));
  }
  async function resident(m: Machine, sessionId: string, scopeId = SCOPE, name = sessionId, cwd = m.root) {
    const socket = createConnection(join(m.agentDir, "intercom", "broker.sock"));
    linkSockets.push(socket);
    let barrier: (() => void) | undefined;
    await new Promise<void>((resolve, reject) => {
      socket.once("error", reject);
      socket.on("data", createMessageReader(value => {
        const frame = value as { type: string; from?: SessionInfo; message?: Message };
        if (frame.type === "registered") resolve();
        if (frame.type === "message" && frame.from?.remote && frame.message) {
          received.push({ id: frame.message.id, origin: frame.from.machineAlias });
          for (const resolve of messageWaiters.get(frame.message.id) ?? []) resolve();
          messageWaiters.delete(frame.message.id);
        }
        if (frame.type === "sessions") barrier?.();
      }, reject));
      socket.once("connect", () => writeMessage(socket, { type: "register", sessionId: `live-${sessionId}`, scopeId,
        features: [INTERCOM_LINK_FEATURE], session: { address: { sessionId, scopeId }, name,
          cwd, model: "fixture", status: "idle", pid: process.pid, startedAt: 1, lastActivity: 1 } }));
    });
    return { listSessions: () => new Promise<void>(resolve => { barrier = resolve; writeMessage(socket, { type: "list", requestId: "barrier" }); }) };
  }
  const hubSession = await resident(hub, "hub-session"), boxSession = await resident(box, "box-session");
  async function endpoint(m: Machine, sessionId: string): Promise<PinnedEndpoint> {
    const reply = await requestLinkBroker(m.agentDir, { kind: "lookup", scopeId: SCOPE, selector: { by: "id", value: sessionId } });
    if (reply.kind !== "matches" || reply.rows.length !== 1) throw new Error(`Missing resident pin: ${JSON.stringify(reply)}`);
    const { endpointEpoch, pin } = reply.rows[0];
    return { machineId: m.id, sessionId, scopeId: SCOPE, endpointEpoch, pin };
  }
  const [hubPin, boxPin, hubReady, boxReady] = await Promise.all([
    endpoint(hub, "hub-session"), endpoint(box, "box-session"), requestLinkBroker(hub.agentDir, { kind: "ready" }),
    requestLinkBroker(box.agentDir, { kind: "ready" }),
  ]);
  if (hubReady.kind !== "ready" || boxReady.kind !== "ready") throw new Error("Missing negotiated broker");
  let link: NegotiatedLink = { peer: peer(box), pin: { handle: peer(box), coreId: "fixture-core" }, generation: "generation-one",
    hubBrokerInstanceId: hubReady.brokerInstanceId, brokerInstanceId: boxReady.brokerInstanceId };
  const destination = other && await (async () => {
    const session = await resident(other, "other-session", SCOPE, "observer");
    await resident(other, "private-session", "other-scope");
    const pin = await endpoint(other, "other-session");
    const ready = await requestLinkBroker(other.agentDir, { kind: "ready" });
    if (ready.kind !== "ready") throw new Error("Missing destination broker");
    return { machine: other, session, pin, link: { peer: peer(other), pin: { handle: peer(other), coreId: "other-core" },
      generation: "generation-two", hubBrokerInstanceId: hubReady.brokerInstanceId, brokerInstanceId: ready.brokerInstanceId } satisfies NegotiatedLink };
  })();
  const context = { machineId: box.id, generation: link.generation };
  const active = new AbortController();
  onTestFinished(() => { active.abort(); });
  const state = { destinationLink: destination?.link ?? null, current: true, directHubHelperCalls: 0, boxCalls: 0, failBeforeWrite: false, failAfterInput: false, failAfterHandoff: false, failConsume: false,
    beforeWrite: null as null | (() => Promise<void>), alterReceipt: (bytes: Buffer) => bytes, lastWireLabel: undefined as string | undefined, hubCalls: 0 };
  const hubCallWaiters: { count: number; resolve(): void }[] = [];
  function waitForHubCalls(count: number): Promise<void> {
    if (state.hubCalls >= count) return Promise.resolve();
    return new Promise(resolve => hubCallWaiters.push({ count, resolve }));
  }
  const dispatch = intercom.createLinkDispatcher?.(hub.root, {
    async broker(dir, request, signal) {
      if (request.kind === "authorizeThread" && request.delivery === "reply" && state.failConsume) {
        state.failConsume = false;
        return { kind: "refused", code: "unreachable" };
      }
      if (request.kind === "deliver") {
        state.hubCalls++;
        for (const waiter of hubCallWaiters.filter(waiter => waiter.count <= state.hubCalls)) waiter.resolve();
        await onHubDelivery?.(request.delivery);
      }
      const result = await requestLinkBroker(dir, request, signal);
      if (request.kind === "deliver") await afterHubDelivery?.(request.delivery);
      return result;
    },
    currentLink: id => id === box.id && state.current ? link : id === other?.id ? state.destinationLink : null,
    checkCurrent: async candidate => state.current && candidate === link || candidate === state.destinationLink,
    retireLink: () => { state.current = false; },
    async exec(handle, argv, options) {
      if (handle.machineId === hub.id) { state.directHubHelperCalls++; throw new Error("No direct hub route"); }
      state.boxCalls++;
      const target = handle.machineId === box.id ? box : other;
      if (!target) throw new Error("Unexpected route");
      expect(handle).toBe(target === box ? link.pin.handle : destination?.link.pin.handle);
      if (state.failBeforeWrite) { state.failBeforeWrite = false; throw new Error("Transport failed before stdin"); }
      await state.beforeWrite?.();
      const input = options.stdinForTimeout?.(options.timeoutMs) ?? options.stdin;
      if (!input) throw new Error("Expected a request body");
      if (state.failAfterInput) { state.failAfterInput = false; throw new Error("Carrier could not spawn after preparing stdin"); }
      options.onStdinHandoff?.();
      if (state.failAfterHandoff) { state.failAfterHandoff = false; throw new Error("Carrier failed after handing off stdin"); }
      state.lastWireLabel = JSON.parse(input.toString()).originLabel;
      return state.alterReceipt(await agent(target, input, argv));
    },
  });
  if (dispatch) controls.push(await serveV0Control(hub.root, { intercomDispatch: dispatch.local,
    intercomGeneration: id => id === box.id ? link.generation : null } as V0HubControlServices & import("../relocate/service").V0IntercomControl));
  const delivery = (from: PinnedEndpoint, target: PinnedEndpoint, id: string) => ({
    kind: "deliver", delivery: "send", from, target, toMachineId: target.machineId, generation: link.generation,
    operationId: `operation-${id}`, message: { id, text: "Negotiated text", timestamp: 1 },
  } satisfies LinkDelivery);
  return { hub, box, destination, hubPin, boxPin, hubSession, boxSession, hubClock, get link() { return link; }, context, active, state, delivery, resident, waitForMessage, waitForHubCalls,
    replaceLink: (generation: string, brokerInstanceId = link.brokerInstanceId) => { link = { ...link, generation, brokerInstanceId }; },
    forward: (op: LinkDelivery | LinkLookup, ctx = { ...context, generation: link.generation }) => dispatch?.forward(ctx, op, active.signal),
    localDispatch: (op: LinkDelivery | LinkLookup) => dispatch?.local(op, active.signal),
    local: (op: LinkDelivery | LinkLookup) => dispatch ? submitHubLinkOperation(hub.root, hub.id, op, active.signal) : undefined,
    async received() { await Promise.all([hubSession.listSessions(), boxSession.listSessions(), destination?.session.listSessions()]); return received; },
  };
}

async function twoBoxFixture() {
  const f = await negotiatedFixture(undefined, false, undefined, true);
  if (!f.destination) throw new Error("Missing second enrolled box");
  const d = f.destination;
  const poll = (m: Machine, link: NegotiatedLink) => ({ hubId: f.hub.id, machineId: m.id,
    brokerInstanceId: link.brokerInstanceId, generation: link.generation, holdMs: 0 as const, pollId: "ready" });
  const origin = poll(f.box, f.link), dest = poll(d.machine, d.link);
  async function open(m: Machine, context: typeof origin) {
    const held = pollNegotiatedBroker(m.agentDir, { ...context, holdMs: 20000 }, f.active.signal);
    for (;;) {
      const initialized = await Promise.race([
        currentBoxLinkGeneration(m.agentDir, f.hub.id, f.active.signal),
        held.then(result => { throw new Error(`Poll ended before enrollment: ${JSON.stringify(result)}`); }),
      ]);
      if (initialized === context.generation) return { held };
    }
  }
  const [originFirst, destFirst] = await Promise.all([open(f.box, origin), open(d.machine, dest)]);
  const first = new Map([[origin.machineId, originFirst.held], [dest.machineId, destFirst.held]]);
  async function submit(op: LinkDelivery | LinkLookup) {
    const dir = op.from.machineId === origin.machineId ? f.box.agentDir : d.machine.agentDir;
    const context = op.from.machineId === origin.machineId ? origin : dest;
    const held = first.get(context.machineId) ?? pollNegotiatedBroker(dir, { ...context, pollId: `pick-${op.operationId}`, holdMs: 20000 }, f.active.signal);
    first.delete(context.machineId);
    void held.catch(() => {});
    const pending = submitBoxLinkOperation(dir, f.hub.id, op, f.active.signal);
    void pending.catch(() => {});
    try {
      const first = await Promise.race([held.then(value => ({ picked: value.submissions[0] })), pending.then(result => ({ result }))]);
      if ("result" in first) return first.result;
      const picked = first.picked;
      if (picked?.kind !== op.kind) throw new Error("Missing polled submission");
      const result = await f.forward(picked, context);
      if (!result) throw new Error("Missing correlated result");
      const receipt = await pollNegotiatedBroker(dir, { ...context, pollId: `result-${op.operationId}`, result }, f.active.signal);
      expect(receipt.ok).toBe(true);
      return await pending;
    } catch (error) { f.active.abort(); await Promise.allSettled([held, pending]); throw error; }
  }
  const lookup = (machine: string, value: string, by: "id" | "name"): LinkLookup => ({ kind: "lookup", from: f.boxPin,
    operationId: `lookup-${by}-${machine}-${value}`, toMachineId: machine, generation: origin.generation, selector: { by, value } });
  return { ...f, get link() { return f.link; }, d, lookup, submit };
}

it("lists a target machine through the negotiated two-box relay", async () => {
  const f = await twoBoxFixture();
  const roster = { kind: "roster", from: f.boxPin, toMachineId: "@target.invalid",
    generation: f.link.generation, operationId: "roster-target" } as const;
  try {
    const result = await f.submit(roster as any);
    expect(result).toMatchObject({ for: "roster", outcome: { kind: "page", complete: true, rows: [
      { sessionId: "other-session", name: "observer", cwd: f.d.machine.root, model: "fixture", status: "idle" },
    ] } });
    expect(JSON.stringify(result)).not.toContain("private-session");
    expect(f.state.boxCalls).toBeGreaterThan(0);
  } finally { f.active.abort(); }
});

it("lists in both directions between hub and box", async () => {
  const f = await twoBoxFixture();
  try {
    const fromHub = { kind: "roster", from: f.hubPin, toMachineId: f.box.id,
      generation: f.link.generation, operationId: "hub-to-box-roster" } as const;
    expect(await f.local(fromHub as any)).toMatchObject({ for: "roster", outcome: { kind: "page", complete: true,
      rows: [{ sessionId: "box-session", cwd: f.box.root, model: "fixture", status: "idle" }] } });
    const fromBox = { kind: "roster", from: f.boxPin, toMachineId: f.hub.id,
      generation: f.link.generation, operationId: "box-to-hub-roster" } as const;
    expect(await f.submit(fromBox as any)).toMatchObject({ for: "roster", outcome: { kind: "page", complete: true,
      rows: [{ sessionId: "hub-session", cwd: f.hub.root, model: "fixture", status: "idle" }] } });
  } finally { f.active.abort(); }
});

it("refuses unknown, unreachable and oversized remote rosters", async () => {
  const f = await twoBoxFixture();
  const roster = { kind: "roster", from: f.boxPin, toMachineId: "@missing.invalid",
    generation: f.link.generation, operationId: "roster-errors" } as const;
  try {
    expect(await f.submit(roster as any)).toMatchObject({ for: "roster", outcome: { kind: "refused", code: "not-configured" } });
    f.state.destinationLink = null;
    expect(await f.submit({ ...roster, toMachineId: "@target.invalid", operationId: "roster-unreachable" } as any))
      .toMatchObject({ for: "roster", outcome: { kind: "refused", code: "unreachable" } });
    f.state.destinationLink = f.d.link;
    await f.resident(f.d.machine, "large-session", SCOPE, "large", "/" + "x".repeat(256 * 1024));
    expect(await f.submit({ ...roster, toMachineId: "@target.invalid", operationId: "roster-too-large" } as any))
      .toMatchObject({ for: "roster", outcome: { kind: "refused", code: "incomplete" } });
    f.state.alterReceipt = () => Buffer.alloc(1024 * 1024, 0x61);
    expect(await f.submit({ ...roster, toMachineId: "@target.invalid", operationId: "roster-oversized" } as any))
      .toMatchObject({ for: "roster", outcome: { kind: "refused" } });
  } finally { f.active.abort(); }
});

it("forwards a two-box reply after the asker's link reconnects", async () => {
  const f = await twoBoxFixture();
  let waiting: Promise<unknown> | undefined;
  try {
    const targetGeneration = f.d.link.generation;
    expect(await f.submit(f.lookup("@target.invalid", "observer", "name"))).toMatchObject({
      outcome: { kind: "matches", target: { machineId: TARGET, label: "target.invalid", generation: targetGeneration },
        rows: [{ sessionId: f.d.pin.sessionId, endpointEpoch: f.d.pin.endpointEpoch }] },
    });
    expect(await f.submit(f.lookup(`@${TARGET}`, "other-session", "name"))).toMatchObject({
      outcome: { kind: "matches", rows: [{ sessionId: f.d.pin.sessionId }] },
    });
    const send = { ...f.delivery(f.boxPin, f.d.pin, "routed-send"), targetGeneration };
    expect(await f.submit(send)).toMatchObject({ generation: f.link.generation, outcome: { kind: "socket_delivered", id: "routed-send" } });
    const ask = { ...f.delivery(f.boxPin, f.d.pin, "routed-ask"), targetGeneration, delivery: "ask" as const, timeoutMs: 60_000 };
    const delivered = new Promise<LinkResult>((resolve, reject) => {
      waiting = intercom.submitLinkAsk(f.box.agentDir, ask, op => {
        const result = f.submit(op);
        void result.then(resolve, reject);
        return result;
      }, f.active.signal);
    });
    expect(await Promise.race([delivered, waiting])).toMatchObject({ outcome: { kind: "socket_delivered", id: "routed-ask" } });
    f.replaceLink("asker-reconnected");
    await openNegotiatedHold(f);
    const grant = await requestLinkBroker(f.d.machine.agentDir, { kind: "getReplyGrant", askId: ask.message.id, recipient: f.d.pin });
    expect(grant).toMatchObject({ kind: "replyGrant", asker: f.boxPin, recipient: f.d.pin, generation: targetGeneration });
    const reply = { ...f.delivery(f.d.pin, f.boxPin, "routed-reply"), generation: targetGeneration, delivery: "reply" as const, replyTo: ask.message.id };
    expect(await f.submit(reply)).toMatchObject({ generation: targetGeneration, outcome: { kind: "socket_delivered", id: "routed-reply" } });
    expect(await waiting).toMatchObject({ kind: "replied", id: "routed-ask", replyId: "routed-reply", originLabel: TARGET });
    expect(await f.received()).toEqual([{ id: "routed-send", origin: ORIGIN }, { id: "routed-ask", origin: ORIGIN }]);
    expect(f.state.directHubHelperCalls).toBe(0);
    expect(f.state.hubCalls).toBe(0);
  } finally { f.active.abort(); await waiting; }
});

it("refuses unknown, stale and direct box lookup routes before contacting a box", async () => {
  const f = await twoBoxFixture();
  try {
    expect(await f.forward(f.lookup("@nope.invalid", "observer", "name")))
      .toMatchObject({ outcome: { kind: "refused", code: "not-configured" } });
    expect(await f.forward({ ...f.lookup("@target.invalid", "observer", "name"), generation: "retired" }))
      .toMatchObject({ outcome: { kind: "refused", code: "unauthorized" } });
    expect(await f.forward(f.lookup(TARGET, "observer", "name")))
      .toMatchObject({ outcome: { kind: "refused", code: "unauthorized" } });
    expect(f.state.boxCalls).toBe(0);
  } finally { f.active.abort(); }
});

it("does not suggest a name shared by two sessions on the same box", async () => {
  const f = await twoBoxFixture();
  try {
    await f.resident(f.d.machine, "second-observer", SCOPE, "OBSERVER");
    expect(await f.submit(f.lookup("@target.invalid", "observer", "name")))
      .toMatchObject({ outcome: { kind: "refused", code: "ambiguous" } });
    expect((await f.submit(f.lookup(`@${f.hub.id}`, "observer", "name"))).outcome)
      .toEqual({ kind: "refused", code: "no-match" });
    expect(await f.received()).toEqual([]);
  } finally { f.active.abort(); }
});

it("bounds parallel wrong-address searches even when a transport ignores cancellation", async () => {
  const hub = machine(HUB), origin = machine(ORIGIN), target = machine(TARGET), other = machine(RELAY);
  const boxes = [origin, target, other];
  writeFileSync(join(hub.root, "roam", "config.json"), JSON.stringify({ enabled: true, role: "hub", machineId: hub.id,
    hubMachineId: hub.id, peers: boxes.map(peer), discoveryRoots: [], coreUnit: "core.service", intercom: {} }));
  configure(hub, { sendTo: boxes.map(peer) });
  writeHome(hub, "unrelated", hub, 1);
  const links = new Map<string, NegotiatedLink>(boxes.map(box => [box.id, { peer: peer(box), pin: { handle: peer(box), coreId: "core" },
    generation: `generation-${box.id}`, hubBrokerInstanceId: "hub-broker", brokerInstanceId: "box-broker" } satisfies NegotiatedLink]));
  const from: PinnedEndpoint = { machineId: HUB, scopeId: SCOPE, sessionId: "sender", endpointEpoch: "sender-epoch", pin: { kind: "resident" } };
  const calls: string[] = [];
  let started!: () => void, releaseFast!: () => void, releaseSlow!: () => void;
  const bothStarted = new Promise<void>(resolve => { started = resolve; });
  const fast = new Promise<void>(resolve => { releaseFast = resolve; });
  const slow = new Promise<void>(resolve => { releaseSlow = resolve; });
  const observed: { signal?: AbortSignal; result?: LinkResult } = {};
  const dispatcher = intercom.createLinkDispatcher(hub.root, {
    currentLink: id => links.get(id) ?? null,
    checkCurrent: async () => true,
    retireLink: () => {},
    async broker(_dir, request) {
      if (request.kind !== "lookup") throw new Error("Unexpected broker request");
      return { kind: "matches", rows: [{ sessionId: "sender", name: "sender", endpointEpoch: "sender-epoch", pin: { kind: "resident" } }] };
    },
    async exec(handle, _argv, options) {
      const input = options.stdinForTimeout?.(options.timeoutMs) ?? options.stdin;
      if (!input) throw new Error("Missing lookup frame");
      const op = JSON.parse(input.toString()) as LinkLookup;
      calls.push(handle.machineId);
      if (calls.length === 3) started();
      if (handle.machineId === origin.id) await fast;
      if (handle.machineId === other.id) { observed.signal = options.signal; await slow; }
      const outcome = handle.machineId === origin.id
        ? { kind: "matches", rows: [{ sessionId: "other-session", name: "missing", endpointEpoch: "other-epoch", pin: { kind: "resident" } }] }
        : { kind: "refused", code: "no-match" };
      return Buffer.from(`${JSON.stringify({ kind: "result", machineId: handle.machineId, generation: op.generation,
        operationId: op.operationId, for: "lookup", outcome })}\n`);
    },
  });
  const request: LinkLookup = { kind: "lookup", from, toMachineId: target.id, generation: links.get(target.id)!.generation,
    operationId: "missing-name", selector: { by: "name", value: "missing" } };
  const abort = new AbortController();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  onTestFinished(() => { abort.abort(); releaseFast(); releaseSlow(); vi.useRealTimers(); });
  const pending = dispatcher.local(request, abort.signal).then(result => { observed.result = result; return result; });
  try {
    await Promise.race([bothStarted, pending.then(result => { throw new Error(`Lookup ended before both searches: ${JSON.stringify(result)}`); })]);
    expect(calls[0]).toBe(target.id);
    expect(calls.slice(1).sort()).toEqual([origin.id, other.id].sort());
    releaseFast();
    await vi.advanceTimersByTimeAsync(1500);
    expect(observed.result?.outcome).toEqual({ kind: "refused", code: "no-match" });
    expect(observed.signal?.aborted).toBe(true);
    expect(calls).toHaveLength(3);
  } finally {
    abort.abort();
    releaseFast();
    releaseSlow();
    vi.useRealTimers();
    await pending;
  }
});

it("suggests the checked session even when its name is another session's ID", async () => {
  const f = await twoBoxFixture();
  try {
    const collision = await f.resident(f.d.machine, "observer", SCOPE, "different-name");
    const result = await f.submit(f.lookup(`@${f.hub.id}`, "observer", "name"));
    expect(result.outcome).toEqual({ kind: "refused", code: "no-match", suggestion: `${TARGET}//${f.d.pin.sessionId}` });
    if (!("suggestion" in result.outcome) || !result.outcome.suggestion) throw new Error("Missing suggestion");
    const [machine, sessionId] = result.outcome.suggestion.split("//").map(decodeURIComponent);
    const retried = await f.submit(f.lookup(`@${machine}`, sessionId, "id"));
    expect(retried.outcome).toMatchObject({ kind: "matches", target: { machineId: f.d.pin.machineId },
      rows: [{ sessionId: f.d.pin.sessionId, endpointEpoch: f.d.pin.endpointEpoch, pin: f.d.pin.pin }] });
    expect((await f.submit(f.lookup(`@${f.hub.id}`, "private-session", "name"))).outcome).toEqual({
      kind: "refused", code: "no-match",
    });
    const privateResult = await f.submit(f.lookup("@target.invalid", "private-session", "name"));
    expect(privateResult).toMatchObject({ outcome: { kind: "refused", code: "no-match" } });
    expect(privateResult?.outcome).not.toHaveProperty("suggestion");
    expect(await f.received()).toEqual([]);
    if (retried.for !== "lookup" || retried.outcome.kind !== "matches" || !retried.outcome.target) throw new Error("Missing retry target");
    const [row] = retried.outcome.rows;
    const target = { ...f.d.pin, sessionId: row.sessionId, endpointEpoch: row.endpointEpoch, pin: row.pin };
    const send = { ...f.delivery(f.boxPin, target, "retry-suggestion"), targetGeneration: retried.outcome.target.generation };
    expect(await f.submit(send)).toMatchObject({ outcome: { kind: "socket_delivered" } });
    await collision.listSessions();
    expect(await f.received()).toEqual([{ id: "retry-suggestion", origin: ORIGIN }]);
  } finally { f.active.abort(); }
});

it.each(["source", "destination"])("refuses box delivery when the %s link changes before handoff", async side => {
  const f = await twoBoxFixture();
  try {
    const send = { ...f.delivery(f.boxPin, f.d.pin, "stale-destination"), targetGeneration: f.d.link.generation };
    f.state.beforeWrite = async () => {
      if (side === "source") f.state.current = false;
      else f.state.destinationLink = null;
    };
    expect(await f.forward(send)).toMatchObject({ outcome: { kind: "refused", code: "changed" } });
    expect(f.state.boxCalls).toBe(1);
    expect(await f.received()).toEqual([]);
  } finally { f.active.abort(); }
});

it("refuses delivery with a stale destination generation or revoked destination enrollment", async () => {
  const f = await twoBoxFixture();
  try {
    const send = { ...f.delivery(f.boxPin, f.d.pin, "fenced"), targetGeneration: f.d.link.generation };
    expect(await f.forward({ ...send, targetGeneration: "previous" })).toMatchObject({ outcome: { kind: "refused", code: "changed" } });
    const file = join(f.hub.root, "roam", "journal.db");
    openJournal(file);
    const db = openDb(file);
    try { revokeMachine(db, f.d.machine.id as Parameters<typeof revokeMachine>[1]); } finally { db.close(); }
    expect(await f.forward(send)).toMatchObject({ outcome: { kind: "refused", code: "unauthorized" } });
    expect(f.state.boxCalls).toBe(0);
    expect(await f.received()).toEqual([]);
  } finally { f.active.abort(); }
});

it("does not retry an uncertain two-box handoff", async () => {
  const f = await twoBoxFixture();
  try {
    const send = { ...f.delivery(f.boxPin, f.d.pin, "uncertain"), targetGeneration: f.d.link.generation };
    f.state.alterReceipt = () => { throw new Error("Lost the destination acknowledgement"); };
    expect(await f.submit(send)).toMatchObject({ outcome: { kind: "unknown", id: send.message.id } });
    expect(f.state.boxCalls).toBe(1);
    expect(await f.received()).toEqual([{ id: "uncertain", origin: ORIGIN }]);
  } finally { f.active.abort(); }
});

it("negotiated sends reach never moved hub and box endpoints", async () => {
  const f = await negotiatedFixture();
  const poll = { pollId: "poll-init", hubId: f.hub.id, machineId: f.box.id,
    brokerInstanceId: f.link.brokerInstanceId, generation: f.link.generation, holdMs: 20000 as const };
  const held = pollNegotiatedBroker(f.box.agentDir, poll, f.active.signal);
  void held.catch(() => {});
  while (await currentBoxLinkGeneration(f.box.agentDir, f.hub.id) !== f.link.generation) { /* Wait for the held poll. */ }
  const toHub = f.delivery(f.boxPin, f.hubPin, "box-to-hub");
  const submission = submitBoxLinkOperation(f.box.agentDir, f.hub.id, toHub, f.active.signal);
  const picked = await held;
  expect(picked.ok).toBe(true);
  const [pickedOp] = picked.submissions;
  expect(pickedOp).toMatchObject({ operationId: toHub.operationId });
  if (!pickedOp || pickedOp.kind !== "deliver") throw new Error("Missing picked delivery");
  const outcome = await f.forward(pickedOp);
  expect(outcome).toMatchObject({ outcome: { kind: "socket_delivered", id: "box-to-hub" } });
  if (!outcome) throw new Error("Missing delivery result");
  await pollNegotiatedBroker(f.box.agentDir, { ...poll, pollId: "poll-result", holdMs: 0, result: outcome }, f.active.signal);
  expect(await submission).toMatchObject({ outcome: { kind: "socket_delivered", id: "box-to-hub" } });
  expect(await f.local(f.delivery(f.hubPin, f.boxPin, "hub-to-box"))).toMatchObject({ outcome: { kind: "socket_delivered", id: "hub-to-box" } });
  expect(await f.received()).toEqual([{ id: "box-to-hub", origin: "origin.invalid" }, { id: "hub-to-box", origin: "desk.invalid" }]);
  expect(f.state.lastWireLabel).toBe(HUB);
  expect(f.state.directHubHelperCalls).toBe(0);
  f.active.abort();
});

it("negotiated forwarding refuses a wrong destination, claimed machine, scope or stale generation", async () => {
  const f = await negotiatedFixture();
  const valid = f.delivery(f.boxPin, f.hubPin, "valid");
  for (const bad of [
    { ...valid, toMachineId: TARGET, target: { ...valid.target, machineId: TARGET } },
    { ...valid, from: { ...valid.from, machineId: TARGET } },
    { ...valid, target: { ...valid.target, scopeId: "different" } },
    { ...valid, generation: "retired" },
  ]) expect(await f.forward(bad)).toMatchObject({ outcome: { kind: "refused" } });
  expect(await f.forward(valid, { ...f.context, machineId: TARGET })).toMatchObject({ outcome: { code: "unauthorized" } });
  expect(f.state.hubCalls).toBe(0);
  expect(await f.received()).toEqual([]);
  expect(f.state.boxCalls).toBe(0);
});

it("negotiated forwarding refuses duplicates and stops a retired route", async () => {
  const f = await negotiatedFixture();
  const work = f.delivery(f.boxPin, f.hubPin, "once");
  expect(await f.forward(work)).toMatchObject({ outcome: { kind: "socket_delivered" } });
  expect(await f.forward(work)).toMatchObject({ outcome: { kind: "refused" } });
  f.state.current = false;
  expect(await f.forward(f.delivery(f.boxPin, f.hubPin, "after-retirement"))).toMatchObject({ outcome: { kind: "refused" } });
  expect(await f.received()).toEqual([{ id: "once", origin: "origin.invalid" }]);
});

it("the authoritative home blocks a stale resident pin", async () => {
  const f = await negotiatedFixture();
  writeHome(f.hub, f.boxPin.sessionId, f.box, 1);
  expect(await f.forward(f.delivery(f.boxPin, f.hubPin, "stale-source"))).toMatchObject({ outcome: { kind: "refused", code: "changed" } });
  expect(await f.local(f.delivery(f.hubPin, f.boxPin, "stale-target"))).toMatchObject({ outcome: { kind: "refused", code: "changed" } });
  expect(await f.received()).toEqual([]);
  expect(f.state.boxCalls).toBe(0);
});


it("the hub refuses new work from a revoked polled box", async () => {
  const f = await negotiatedFixture();
  const file = join(f.hub.root, "roam", "journal.db");
  openJournal(file);
  const db = openDb(file);
  try { revokeMachine(db, f.box.id as Parameters<typeof revokeMachine>[1]); } finally { db.close(); }
  expect(await f.forward(f.delivery(f.boxPin, f.hubPin, "revoked"))).toMatchObject({ outcome: { kind: "refused", code: "unauthorized" } });
  expect(f.state.hubCalls).toBe(0);
});

it("the hub and the box helper refuse unauthorized ingress and empty lookup is no-match", async () => {
  const f = await negotiatedFixture();
  const input = (op: LinkDelivery) => Buffer.from(`${JSON.stringify({ ...op, originLabel: "origin.invalid" })}\n`);
  const args = (relayId: string) => ["roam", "agent", "--v0", "intercom-link", "receive", relayId, f.link.brokerInstanceId];
  const intoHub = f.delivery(f.boxPin, f.hubPin, "raw-hub"), intoBox = f.delivery(f.hubPin, f.boxPin, "wrong-relay");
  expect(JSON.parse((await agent(f.hub, input(intoHub), args(f.hub.id))).toString())).toMatchObject({ outcome: { code: "unauthorized" } });
  expect(JSON.parse((await agent(f.box, input(intoBox), args(f.box.id))).toString())).toMatchObject({ outcome: { code: "unauthorized" } });
  expect(await f.forward({ kind: "lookup", operationId: "absent", from: f.boxPin, generation: f.link.generation,
    toMachineId: f.hub.id, selector: { by: "id", value: "absent" } })).toMatchObject({ outcome: { kind: "refused", code: "no-match" } });
  expect(await f.received()).toEqual([]);
});

async function openNegotiatedHold(f: Awaited<ReturnType<typeof negotiatedFixture>>, generation = f.link.generation) {
  const poll = { pollId: `hold-${generation}`, hubId: f.hub.id, machineId: f.box.id,
    brokerInstanceId: f.link.brokerInstanceId, generation, holdMs: 20000 as const };
  const held = pollNegotiatedBroker(f.box.agentDir, poll, f.active.signal);
  void held.catch(() => {});
  while (await currentBoxLinkGeneration(f.box.agentDir, f.hub.id) !== generation) { /* Wait for the held poll. */ }
  return { held, poll };
}

it("delivers using the machine ID when the local alias is not a valid link label", async () => {
  const f = await negotiatedFixture();
  configure(f.box, { acceptFrom: [{ machineId: f.hub.id, alias: "desk\u200b.invalid" }] });
  await openNegotiatedHold(f);
  expect(await f.local(f.delivery(f.hubPin, f.boxPin, "unsafe-alias")))
    .toMatchObject({ outcome: { kind: "socket_delivered", id: "unsafe-alias" } });
  expect(await f.received()).toEqual([{ id: "unsafe-alias", origin: f.hub.id }]);
  f.active.abort();
});

it("the box ignores a claimed alias and never admits replay after replacement", async () => {
  const f = await negotiatedFixture();
  await openNegotiatedHold(f);
  const intoBox = f.delivery(f.hubPin, f.boxPin, "once-at-box");
  const input = Buffer.from(`${JSON.stringify({ ...intoBox, originLabel: "pretender.invalid" })}\n`);
  const argv = ["roam", "agent", "--v0", "intercom-link", "receive", f.hub.id, f.link.brokerInstanceId];
  const receive = async () => JSON.parse((await agent(f.box, input, argv)).toString());
  expect(await receive()).toMatchObject({ outcome: { kind: "socket_delivered" } });
  expect(await receive()).toMatchObject({ outcome: { kind: "refused", code: "changed" } });
  await openNegotiatedHold(f, "replacement");
  const replacement = { ...intoBox, generation: "replacement", operationId: "replacement-op", originLabel: "pretender.invalid",
    message: { ...intoBox.message, id: "after-replacement" } };
  expect(JSON.parse((await agent(f.box, Buffer.from(`${JSON.stringify(replacement)}\n`), argv)).toString())).toMatchObject({ outcome: { kind: "socket_delivered" } });
  expect(await receive()).toMatchObject({ outcome: { kind: "refused", code: "changed" } });
  expect(await f.received()).toEqual([{ id: "once-at-box", origin: "desk.invalid" }, { id: "after-replacement", origin: "desk.invalid" }]);
  f.active.abort();
});

it("the hub dispatcher rejects mismatched operation and message receipts after handoff", async () => {
  const f = await negotiatedFixture();
  await openNegotiatedHold(f);
  for (const [index, edit] of [(r: { operationId: string; outcome: { id: string } }) => { r.operationId = "other"; }, (r: { outcome: { id: string } }) => { r.outcome.id = "other"; }].entries()) {
    f.state.alterReceipt = bytes => { const result = JSON.parse(bytes.toString()); edit(result); return Buffer.from(`${JSON.stringify(result)}\n`); };
    const id = `certain-receipt-${index}`;
    expect(await f.localDispatch(f.delivery(f.hubPin, f.boxPin, id))).toMatchObject({ outcome: { kind: "unknown", id } });
  }
  expect(await f.received()).toEqual([{ id: "certain-receipt-0", origin: "desk.invalid" }, { id: "certain-receipt-1", origin: "desk.invalid" }]);
  f.active.abort();
});

it("a full pickup bucket refuses before broker dispatch and releases on delivery result", async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const f = await negotiatedFixture(async delivery => { if (delivery.message.id.startsWith("reserved-")) await gate; });
  const pending = Array.from({ length: 4 }, (_, n) => f.forward(f.delivery(f.boxPin, f.hubPin, `reserved-${n}`)));
  try {
    await f.waitForHubCalls(4);
    expect(f.state.hubCalls).toBe(4);
    expect(await f.forward(f.delivery(f.boxPin, f.hubPin, "fifth"))).toMatchObject({ outcome: { kind: "refused", code: "rate-limited" } });
    expect(f.state.hubCalls).toBe(4);
  } finally { release(); await Promise.all(pending); }
  expect(await f.forward(f.delivery(f.boxPin, f.hubPin, "after-result"))).toMatchObject({ outcome: { code: "rate-limited" } });
  expect(f.state.hubCalls).toBe(5); // This refusal comes from the receiving broker, not the pickup budget.
});


it("the box shows an unlisted origin by ID rather than by a peer-supplied label", async () => {
  const f = await negotiatedFixture();
  await openNegotiatedHold(f);
  const op = f.delivery({ ...f.hubPin, machineId: RELAY }, f.boxPin, "forward-compatible");
  const frame = Buffer.from(`${JSON.stringify({ ...op, originLabel: "relay.invalid" })}\n`);
  const args = ["roam", "agent", "--v0", "intercom-link", "receive", f.hub.id, f.link.brokerInstanceId];
  // Exercise the trusted receiver only. Release A's hub dispatcher never emits this frame.
  expect(JSON.parse((await agent(f.box, frame, args)).toString())).toMatchObject({ outcome: { kind: "socket_delivered" } });
  expect(await f.received()).toEqual([{ id: "forward-compatible", origin: RELAY }]);
  f.active.abort();
});


async function throughBox(f: Awaited<ReturnType<typeof negotiatedFixture>>, op: LinkDelivery,
  hold: Awaited<ReturnType<typeof openNegotiatedHold>>, signal?: AbortSignal) {
  const settled = submitBoxLinkOperation(f.box.agentDir, f.hub.id, op, signal);
  const frame = await hold.held;
  const picked = frame.submissions[0];
  expect(picked).toMatchObject({ kind: "deliver", operationId: op.operationId });
  if (picked?.kind !== "deliver") throw new Error("Missing negotiated delivery");
  const result = await f.forward(picked);
  if (!result) throw new Error("Missing correlated result");
  await pollNegotiatedBroker(f.box.agentDir, { ...hold.poll, holdMs: 0, pollId: `result-${op.operationId}`, result }, signal);
  return settled;
}

it.each(["hub", "box"] as const)("a negotiated %s ask survives a lost acknowledgement and a link reconnect", async origin => {
  const f = await negotiatedFixture();
  try {
    const hold = await openNegotiatedHold(f);
    const fromHub = origin === "hub";
    const [asker, target] = fromHub ? [f.hubPin, f.boxPin] : [f.boxPin, f.hubPin];
    const ask: Extract<LinkDelivery, { delivery: "ask" }> = { ...f.delivery(asker, target, "ask-with-lost-ack"), delivery: "ask", timeoutMs: 60_000 };
    let handedOff!: () => void;
    const handoff = new Promise<void>(resolve => { handedOff = resolve; });
    const pending = intercom.submitLinkAsk(fromHub ? f.hub.agentDir : f.box.agentDir, ask, async (op, signal) => {
      const delivery = fromHub ? await f.local(op) : await throughBox(f, op, hold, signal);
      expect(delivery).toMatchObject({ for: "deliver", outcome: { kind: "socket_delivered", id: ask.message.id } });
      if (!delivery || delivery.for !== "deliver") throw new Error("Missing accepted delivery");
      handedOff();
      return { ...delivery, outcome: { kind: "unknown", id: ask.message.id } };
    }, f.active.signal);
    expect(await Promise.race([handoff, pending])).toBeUndefined();
    expect(await f.received()).toEqual([{ id: ask.message.id, origin: fromHub ? "desk.invalid" : "origin.invalid" }]);
    f.replaceLink("reconnected");
    const nextHold = await openNegotiatedHold(f);
    const grant = await requestLinkBroker(fromHub ? f.box.agentDir : f.hub.agentDir,
      { kind: "getReplyGrant", askId: ask.message.id, recipient: target });
    expect(grant).toMatchObject({ kind: "replyGrant", asker, recipient: target,
      generation: fromHub ? "reconnected" : hold.poll.generation });
    const reply: Extract<LinkDelivery, { delivery: "reply" }> = { ...f.delivery(target, asker, "exact-reply"), delivery: "reply", replyTo: ask.message.id };
    const replyOutcome = fromHub ? await throughBox(f, reply, nextHold, f.active.signal) : await f.local(reply);
    expect(replyOutcome).toMatchObject({ outcome: { kind: "socket_delivered", id: reply.message.id } });
    expect(await requestLinkBroker(fromHub ? f.box.agentDir : f.hub.agentDir,
      { kind: "getReplyGrant", askId: ask.message.id, recipient: target })).toEqual({ kind: "refused", code: "changed" });
    expect(await pending).toEqual({ kind: "replied", id: ask.message.id, replyId: reply.message.id,
      text: reply.message.text, originLabel: fromHub ? "origin.invalid" : "desk.invalid" });
    expect(await f.received()).toEqual([{ id: ask.message.id, origin: fromHub ? "desk.invalid" : "origin.invalid" }]);
  } finally { f.active.abort(); }
});

it.each(["broker instance", "endpoint epoch"] as const)("refuses a reply after the box's %s changes", async changed => {
  const f = await negotiatedFixture();
  let pending: Promise<unknown> | undefined;
  try {
    const hold = await openNegotiatedHold(f);
    const ask: Extract<LinkDelivery, { delivery: "ask" }> = {
      ...f.delivery(f.hubPin, f.boxPin, "pinned-ask"), delivery: "ask", timeoutMs: 60_000,
    };
    pending = intercom.submitLinkAsk(f.hub.agentDir, ask, op => f.localDispatch(op)!, f.active.signal);
    await f.waitForMessage(ask.message.id);
    f.replaceLink("reconnected", changed === "broker instance" ? "different-instance" : hold.poll.brokerInstanceId);
    const from = changed === "endpoint epoch" ? { ...f.boxPin, endpointEpoch: "different-registration" } : f.boxPin;
    const reply = { ...f.delivery(from, f.hubPin, "different-reply"), delivery: "reply" as const, replyTo: ask.message.id };
    expect(await f.forward(reply)).toMatchObject({ outcome: { kind: "refused", code: "changed" } });
    expect(f.state.hubCalls).toBe(0);
  } finally { f.active.abort(); await pending; }
});

it("keeps the hub reply grant when the transport fails before stdin", async () => {
  const f = await negotiatedFixture();
  try {
    const hold = await openNegotiatedHold(f);
    const ask: Extract<LinkDelivery, { delivery: "ask" }> = {
      ...f.delivery(f.boxPin, f.hubPin, "retryable-ask"), delivery: "ask", timeoutMs: 60_000,
    };
    const pending = intercom.submitLinkAsk(f.box.agentDir, ask, (op, signal) => throughBox(f, op, hold, signal), f.active.signal);
    await f.waitForMessage(ask.message.id);
    const first = { ...f.delivery(f.hubPin, f.boxPin, "first-reply"), delivery: "reply" as const, replyTo: ask.message.id };
    f.state.failBeforeWrite = true;
    expect(await f.local(first)).toMatchObject({ outcome: { kind: "refused", code: "unreachable", id: first.message.id } });
    expect(await requestLinkBroker(f.hub.agentDir, { kind: "getReplyGrant", askId: ask.message.id, recipient: f.hubPin }))
      .toMatchObject({ kind: "replyGrant", asker: f.boxPin, recipient: f.hubPin });
    const second = { ...f.delivery(f.hubPin, f.boxPin, "second-reply"), delivery: "reply" as const, replyTo: ask.message.id };
    expect(await f.local(second)).toMatchObject({ outcome: { kind: "socket_delivered", id: second.message.id } });
    expect(await pending).toMatchObject({ kind: "replied", id: ask.message.id, replyId: second.message.id });
  } finally { f.active.abort(); }
});

it("retains the grant when carrier launch fails after preparing stdin", async () => {
  const f = await negotiatedFixture();
  try {
    const hold = await openNegotiatedHold(f);
    const ask: Extract<LinkDelivery, { delivery: "ask" }> = {
      ...f.delivery(f.boxPin, f.hubPin, "prepared-input-ask"), delivery: "ask", timeoutMs: 60_000,
    };
    const pending = intercom.submitLinkAsk(f.box.agentDir, ask, (op, signal) => throughBox(f, op, hold, signal), f.active.signal);
    await f.waitForMessage(ask.message.id);
    const first = { ...f.delivery(f.hubPin, f.boxPin, "first-prepared-reply"), delivery: "reply" as const, replyTo: ask.message.id };
    f.state.failAfterInput = true;
    const result = await f.local(first);
    const grant = await requestLinkBroker(f.hub.agentDir, { kind: "getReplyGrant", askId: ask.message.id, recipient: f.hubPin });
    expect({ result, grant }).toMatchObject({ result: { outcome: { kind: "refused", code: "unreachable" } },
      grant: { kind: "replyGrant", asker: f.boxPin, recipient: f.hubPin } });
    const second = { ...f.delivery(f.hubPin, f.boxPin, "second-prepared-reply"), delivery: "reply" as const, replyTo: ask.message.id };
    expect(await f.local(second)).toMatchObject({ outcome: { kind: "socket_delivered", id: second.message.id } });
    expect(await pending).toMatchObject({ kind: "replied", replyId: second.message.id });
  } finally { f.active.abort(); }
});

it("spends the grant and reports unknown when the carrier fails after handoff", async () => {
  const f = await negotiatedFixture();
  let pending: Promise<unknown> | undefined;
  try {
    const hold = await openNegotiatedHold(f);
    const ask: Extract<LinkDelivery, { delivery: "ask" }> = {
      ...f.delivery(f.boxPin, f.hubPin, "handed-off-ask"), delivery: "ask", timeoutMs: 60_000,
    };
    pending = intercom.submitLinkAsk(f.box.agentDir, ask, (op, signal) => throughBox(f, op, hold, signal), f.active.signal);
    await f.waitForMessage(ask.message.id);
    const first = { ...f.delivery(f.hubPin, f.boxPin, "first-handed-off-reply"), delivery: "reply" as const, replyTo: ask.message.id };
    f.state.failAfterHandoff = true;
    expect(await f.local(first)).toMatchObject({ outcome: { kind: "unknown", id: first.message.id } });
    expect(await requestLinkBroker(f.hub.agentDir, { kind: "getReplyGrant", askId: ask.message.id, recipient: f.hubPin }))
      .toMatchObject({ kind: "refused" });
    const second = { ...f.delivery(f.hubPin, f.boxPin, "second-handed-off-reply"), delivery: "reply" as const, replyTo: ask.message.id };
    expect(await f.local(second)).toMatchObject({ outcome: { kind: "refused" } });
    expect(f.state.boxCalls).toBe(1);
  } finally { f.active.abort(); await pending?.catch(() => undefined); }
});

it("never reuses a handed-off reply if broker grant consumption is unavailable", async () => {
  const f = await negotiatedFixture();
  let pending: Promise<unknown> | undefined;
  try {
    const hold = await openNegotiatedHold(f);
    const ask: Extract<LinkDelivery, { delivery: "ask" }> = {
      ...f.delivery(f.boxPin, f.hubPin, "consume-failure-ask"), delivery: "ask", timeoutMs: 60_000,
    };
    pending = intercom.submitLinkAsk(f.box.agentDir, ask, (op, signal) => throughBox(f, op, hold, signal), f.active.signal);
    await f.waitForMessage(ask.message.id);
    const first = { ...f.delivery(f.hubPin, f.boxPin, "consume-failure-first"), delivery: "reply" as const, replyTo: ask.message.id };
    f.state.failConsume = true;
    f.state.failAfterHandoff = true;
    expect(await f.local(first)).toMatchObject({ outcome: { kind: "unknown", id: first.message.id } });
    // The failed broker request left its in-memory grant intact; the dispatcher must still refuse reuse.
    expect(await requestLinkBroker(f.hub.agentDir, { kind: "getReplyGrant", askId: ask.message.id, recipient: f.hubPin }))
      .toMatchObject({ kind: "replyGrant" });
    f.replaceLink("reconnected");
    await openNegotiatedHold(f);
    const second = { ...f.delivery(f.hubPin, f.boxPin, "consume-failure-second"), delivery: "reply" as const, replyTo: ask.message.id };
    expect(await f.local(second)).toMatchObject({ outcome: { kind: "refused", code: "changed" } });
    expect(f.state.boxCalls).toBe(1);
  } finally { f.active.abort(); await pending?.catch(() => undefined); }
});

it("does not hand off two concurrent hub replies for one ask", async () => {
  const f = await negotiatedFixture();
  let release!: () => void, entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const atCarrier = new Promise<void>(resolve => { entered = resolve; });
  try {
    const hold = await openNegotiatedHold(f);
    const ask: Extract<LinkDelivery, { delivery: "ask" }> = {
      ...f.delivery(f.boxPin, f.hubPin, "concurrent-ask"), delivery: "ask", timeoutMs: 60_000,
    };
    const pending = intercom.submitLinkAsk(f.box.agentDir, ask, (op, signal) => throughBox(f, op, hold, signal), f.active.signal);
    await f.waitForMessage(ask.message.id);
    let entries = 0;
    f.state.beforeWrite = async () => { if (++entries === 1) { entered(); await gate; } };
    const first = { ...f.delivery(f.hubPin, f.boxPin, "concurrent-first"), delivery: "reply" as const, replyTo: ask.message.id };
    const second = { ...f.delivery(f.hubPin, f.boxPin, "concurrent-second"), delivery: "reply" as const, replyTo: ask.message.id };
    const firstResult = f.localDispatch(first);
    await atCarrier;
    expect(await f.localDispatch(second)).toMatchObject({ outcome: { kind: "refused", code: "changed" } });
    expect(f.state.boxCalls).toBe(1);
    release();
    expect(await firstResult).toMatchObject({ outcome: { kind: "socket_delivered", id: first.message.id } });
    expect(await pending).toMatchObject({ kind: "replied", replyId: first.message.id });
  } finally { release(); f.active.abort(); }
});

it.each(["no_reply", "unknown"] as const)("an unanswered negotiated ask settles with %s locally", async expected => {
  const f = await negotiatedFixture(undefined, true);
  try {
    await openNegotiatedHold(f);
    const ask: Extract<LinkDelivery, { delivery: "ask" }> = {
      ...f.delivery(f.hubPin, f.boxPin, `ask-${expected}`), delivery: "ask", timeoutMs: 60_000,
    };
    if (expected === "unknown") f.state.alterReceipt = bytes => {
      const result = JSON.parse(bytes.toString()); result.operationId = "lost-receipt";
      return Buffer.from(`${JSON.stringify(result)}\n`);
    };
    let receiptReady!: (result: LinkResult | undefined) => void;
    const receipt = new Promise<LinkResult | undefined>(resolve => { receiptReady = resolve; });
    const pending = intercom.submitLinkAsk(f.hub.agentDir, ask, async op => {
      const result = await f.local(op);
      receiptReady(result);
      if (!result) throw new Error("Missing delivery receipt");
      return result;
    }, f.active.signal);
    const delivered = await Promise.race([receipt, pending.then(() => { throw new Error("Waiter settled before the receipt"); })]);
    expect(delivered).toMatchObject({ outcome: { kind: expected === "no_reply" ? "socket_delivered" : "unknown", id: ask.message.id } });
    expect(await f.received()).toEqual([{ id: ask.message.id, origin: "desk.invalid" }]);
    // The socket round trip lets the receipt continuation run before advancing
    // the broker's clock, so the two outcomes do not depend on host load.
    await f.hubClock.advance(60_000);
    expect(await pending).toEqual({ kind: expected, id: ask.message.id });
  } finally { f.active.abort(); }
});

it("the hub does not admit a local ask without its waiter or a reply without its grant", async () => {
  const f = await negotiatedFixture();
  await openNegotiatedHold(f);
  const send = f.delivery(f.hubPin, f.boxPin, "unthreaded");
  expect(await f.local({ ...send, delivery: "ask", timeoutMs: 1000 })).toMatchObject({ outcome: { code: "asker-no-longer-waiting" } });
  expect(await f.local({ ...send, operationId: "no-grant", delivery: "reply", replyTo: "missing" })).toMatchObject({ outcome: { code: "changed" } });
  expect(f.state.boxCalls).toBe(0);
  f.active.abort();
});


it("the hub releases an ask's forwarding slot on receipt while its answer is pending", async () => {
  let release!: () => void, releaseAsk!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const askGate = new Promise<void>(resolve => { releaseAsk = resolve; });
  const f = await negotiatedFixture(async delivery => { if (delivery.message.id.startsWith("parallel-")) await gate; }, false,
    async delivery => { if (delivery.message.id === "wait-for-answer") await askGate; });
  try {
    const hold = await openNegotiatedHold(f);
    const ask: Extract<LinkDelivery, { delivery: "ask" }> = { ...f.delivery(f.boxPin, f.hubPin, "wait-for-answer"), delivery: "ask", timeoutMs: 60_000 };
    let settled = false, receiptReady!: (result: LinkResult) => void;
    const receipt = new Promise<LinkResult>(resolve => { receiptReady = resolve; });
    const pending = intercom.submitLinkAsk(f.box.agentDir, ask, async (op, signal) => {
      const result = await throughBox(f, op, hold, signal);
      receiptReady(result);
      return result;
    }, f.active.signal).then(outcome => { settled = true; return outcome; });
    await f.waitForMessage(ask.message.id);
    expect(await f.received()).toEqual([{ id: ask.message.id, origin: "origin.invalid" }]);
    releaseAsk();
    // The forwarding call returns only after its slot is released.
    expect(await receipt).toMatchObject({ outcome: { kind: "socket_delivered", id: ask.message.id } });
    const sends = Array.from({ length: 4 }, (_, n) => f.forward(f.delivery(f.boxPin, f.hubPin, `parallel-${n}`)));
    try {
      await f.waitForHubCalls(5);
      expect(f.state.hubCalls).toBe(5);
      expect(settled).toBe(false);
    } finally { release(); await Promise.all(sends); }
    const reply = { ...f.delivery(f.hubPin, f.boxPin, "answer-after-delivery"), delivery: "reply" as const, replyTo: ask.message.id };
    expect(await f.local(reply)).toMatchObject({ outcome: { kind: "socket_delivered", id: reply.message.id } });
    expect(await pending).toMatchObject({ kind: "replied", id: ask.message.id });
  } finally { releaseAsk(); release(); f.active.abort(); }
});
