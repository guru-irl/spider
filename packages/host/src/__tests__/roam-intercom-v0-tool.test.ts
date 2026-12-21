import { afterAll, beforeAll, expect, it, onTestFinished, vi } from "vitest";
import { EventEmitter, once } from "node:events";
import net from "node:net";
import { PassThrough } from "node:stream";
import type { LinkDispatchOperation } from "@spider/roam/relocate/intercom";
import type { LinkResult } from "@spider/intercom/roam-link";
import type { LinkSessionPort, RoamIntercomToolOptions } from "@spider/intercom/host-api";
import { join } from "node:path";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { IntercomClient } from "../../../intercom/src/broker/client.js";
import { getAgentDirPath, getBrokerSocketPath, getIntercomDirPath } from "../../../intercom/src/broker/paths.js";
import { createMessageReader, writeMessage } from "../../../intercom/src/broker/framing.js";
import { requestLinkBroker } from "../../../intercom/src/broker/roam-link-client.js";
import { writeManagedLinkObservation } from "../../../intercom/src/broker/relay-observations.js";
import { requestV0Broker } from "../../../intercom/src/broker/roam-v0-client.js";
import type { LocalSessionInfo, RemoteSessionInfo } from "../../../intercom/src/types.js";
import { INTERCOM_HOST_EVENT } from "../../../intercom/src/host-api.js";
import { registerIntercomOnce } from "../../../intercom/src/single-instance.js";
import { startTestBroker, stopTestBroker, testBrokerEnv, testTmpDir } from "../../../intercom/src/test-support.js";
import { createHostSessionFixture, hostUnitPorts } from "./fixtures/pi-events.js";
import { SessionManager, type ExtensionToolContext, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { openDbAt, openGlobal, paths, setGlobalDbPathForTests } from "@spider/db-core";
import { V0_ASK_MAX_MS, type V0Code, type V0Delivery, type V0Prepare, type V0Text } from "../../../intercom/src/roam-v0.js";
import * as admissionModule from "../roam/admission.js";
import * as activationModule from "../roam/move-activation.js";
import * as route from "@spider/roam/relocate/intercom-relay-route";
import * as legacy from "@spider/roam/relocate/intercom";
import spiderExtension from "../extension.js";

let broker: ChildProcessWithoutNullStreams;
let observer: IntercomClient;

function startFixtureBroker(root: string, lifetime: "suite" | "test") {
  return startTestBroker(process.execPath, [join(process.cwd(), "dist/intercom/broker.mjs")], {
    cwd: process.cwd(), env: { ...testBrokerEnv(), SPIDER_GLOBAL_ROOT: root }, stdio: ["pipe", "pipe", "pipe"],
  }, lifetime);
}

async function observeBroker(child: ChildProcessWithoutNullStreams, client: IntercomClient) {
  await new Promise<void>((resolve, reject) => {
    let output = "";
    const onData = (chunk: Buffer) => { output += chunk.toString(); if (output.includes("Intercom broker started")) { cleanup(); resolve(); } };
    const onExit = () => { cleanup(); reject(new Error("Fixture broker exited before startup")); };
    const onError = (error: Error) => { cleanup(); reject(error); };
    const cleanup = () => { child.stdout.off("data", onData); child.off("exit", onExit); child.off("error", onError); };
    child.stdout.on("data", onData);
    child.once("exit", onExit);
    child.once("error", onError);
  });
  await client.connect({ name: "observer", cwd: process.cwd(), model: "fixture", pid: process.pid, startedAt: 1, lastActivity: 1 }, "observer");
}

beforeAll(async () => {
  vi.stubEnv("PI_SUBAGENT_CHILD", "0");
  broker = startFixtureBroker(paths.globalRoot, "suite");
  observer = new IntercomClient();
  await observeBroker(broker, observer);
});

afterAll(async () => {
  await observer?.disconnect();
  if (broker) await stopTestBroker(broker);
  vi.unstubAllEnvs();
});

function nextRegistration(client: IntercomClient, sessionId: string): Promise<LocalSessionInfo> {
  let cleanup = () => {};
  const pending = new Promise<LocalSessionInfo>((resolve, reject) => {
    const onJoined = (session: LocalSessionInfo) => {
      if (session.id !== sessionId) return;
      cleanup();
      resolve(session);
    };
    const onDisconnect = () => { cleanup(); reject(new Error("Broker disconnected before registration")); };
    cleanup = () => { client.off("session_joined", onJoined); client.off("disconnected", onDisconnect); };
    client.on("session_joined", onJoined);
    client.once("disconnected", onDisconnect);
  });
  onTestFinished(cleanup);
  // Startup may throw before the caller can await the registration.
  void pending.catch(() => {});
  return pending;
}

async function fixture(v0?: RoamIntercomToolOptions, options: { confirm?: () => Promise<boolean>; homeUnavailable?: boolean; failAppend?: (type: string) => boolean } = {}) {
  const configPath = join(getIntercomDirPath(), "config.json");
  if (options.confirm) writeFileSync(configPath, JSON.stringify({ confirmSend: true }), { mode: 0o600 });
  let sessionId = "sender-session";
  const hooks = new Map<string, Array<(event: any, ctx: any) => unknown>>();
  const tools: Array<{ name: string; execute: (...args: any[]) => Promise<any> }> = [];
  const entries: Array<{ type: string; data: unknown }> = [], physicalEntries: any[] = [], inbound: any[] = [];
  const renderers = new Map<string, (...args: any[]) => any>();
  const bus = new EventEmitter();
  if (options.homeUnavailable) bus.on(INTERCOM_HOST_EVENT, request => { request.home = () => "unknown"; });
  const pi = {
    events: { on(name: string, handler: (value: unknown) => void) { bus.on(name, handler); return () => { bus.off(name, handler); }; },
      emit(name: string, value: unknown) { bus.emit(name, value); } },
    on(name: string, handler: (event: any, ctx: any) => unknown) { hooks.set(name, [...(hooks.get(name) ?? []), handler]); },
    getSessionName: () => "alice", setSessionName() {},
    registerMessageRenderer(name: string, renderer: (...args: any[]) => any) { renderers.set(name, renderer); },
    registerShortcut() {}, registerCommand() {},
    appendEntry(type: string, data: unknown) {
      if (options.failAppend?.(type)) throw new Error("private transcript write failure");
      entries.push({ type, data });
    },
    sendMessage(message: any) { inbound.push(message); physicalEntries.push({ ...message, type: "custom_message", id: `entry-${physicalEntries.length}` }); },
    registerTool(tool: { name: string; execute: (...args: any[]) => Promise<any> }) { tools.push(tool); },
    getAllTools: () => tools, getActiveTools: () => tools.map(tool => tool.name), setActiveTools() {},
  };
  const ctx = {
    cwd: process.cwd(), mode: "tui" as const, model: { id: "fixture" }, hasUI: true,
    sessionManager: { getSessionId: () => sessionId, getEntries: () => physicalEntries },
    isIdle: () => true, hasPendingMessages: () => false, abort() {},
    ui: { notify() {}, getEditorText: () => "", confirm: options.confirm ?? (async () => true) },
  };
  registerIntercomOnce(pi as never, undefined, v0);
  const emit = async (name: string, event: unknown = {}) => { for (const handler of hooks.get(name) ?? []) await handler(event, ctx); };
  const registered = nextRegistration(observer, "sender-session");
  await emit("session_start", { reason: "startup" });
  await registered;
  return {
    ctx, entries, inbound, renderers, emit, tools,
    switchSession(id: string) { sessionId = id; },
    tool: tools.find(tool => tool.name === "intercom")!,
    async cleanup() { await emit("session_shutdown", { reason: "quit" }); rmSync(configPath, { force: true }); },
  };
}

const boxMachineId = "22222222-2222-4222-8222-222222222222";
const hubMachineId = "11111111-1111-4111-8111-111111111111";
const hubSessionId = "hub-session";

type RunBoxTool = (action: "send" | "ask" | "reply", to: string | undefined, message: string) => ReturnType<ToolDefinition["execute"]>;

async function withConfiguredBoxHost(run: (execute: RunBoxTool, sessionId: string, host: ReturnType<typeof createHostSessionFixture>, localObserver: IntercomClient) => Promise<void>, admitted = true,
  fault?: "route-config" | "link-down", role: "box" | "hub" = "box") {
  const cwd = mkdtempSync(join(testTmpDir(), "host-box-"));
  const previousRoot = paths.globalRoot;
  const previousRootEnv = process.env.SPIDER_GLOBAL_ROOT;
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const previousCeiling = process.env.GIT_CEILING_DIRECTORIES;
  let restored = false;
  const restoreEnvironment = () => {
    if (restored) return;
    restored = true;
    paths.globalRoot = previousRoot;
    if (previousRootEnv === undefined) delete process.env.SPIDER_GLOBAL_ROOT;
    else process.env.SPIDER_GLOBAL_ROOT = previousRootEnv;
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    if (previousCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
    else process.env.GIT_CEILING_DIRECTORIES = previousCeiling;
    setGlobalDbPathForTests(null);
    vi.restoreAllMocks();
  };
  // Vitest can finish a timed-out case without settling this helper. Restore
  // the root selector then, but leave the case's files to its own cleanup.
  onTestFinished(restoreEnvironment);
  let shutdown: (() => Promise<void>) | undefined;
  let caseBroker: ChildProcessWithoutNullStreams | undefined;
  let caseObserver: IntercomClient | undefined;
  try {
    const root = mkdtempSync(join(cwd, "global-"));
    paths.globalRoot = process.env.SPIDER_GLOBAL_ROOT = root;
    process.env.GIT_CEILING_DIRECTORIES = testTmpDir();
    const roam = join(root, "roam"), herdr = join(root, "herdr"), dbPath = join(root, "spider.db");
    // Resetting this override also closes the registry borrowed by the host.
    setGlobalDbPathForTests(dbPath);
    for (const dir of [roam, herdr]) mkdirSync(dir, { mode: 0o700 });
    const manager = SessionManager.create(cwd, join(cwd, "sessions"));
    manager.appendMessage({ role: "user", content: "fixture", timestamp: 0 });
    const sessionId = manager.getSessionId();
    const host = createHostSessionFixture({ cwd, sessionId, sessionName: "host-box", sessionManager: manager });
    const pi = host.pi as typeof host.pi & { getAllTools(): ToolDefinition[] };
    shutdown = async () => {
      for (const handler of host.hooks.get("session_shutdown") ?? []) await handler({ reason: "quit" }, host.ctx);
    };
    const peer = { machineId: boxMachineId, alias: "old-box.invalid", agentDir: "/agent", node: "/node", pi: "/pi", cli: "/cli", core: "/core", globalRoot: "/root" };
    const localId = role === "hub" ? hubMachineId : boxMachineId;
    const config = { enabled: true, role, machineId: localId, hubMachineId,
      peers: role === "hub" ? [peer] : [], discoveryRoots: [], coreUnit: "core.service" };
    if (role === "hub") {
      const agentDir = join(cwd, "agent");
      mkdirSync(agentDir, { mode: 0o700 });
      process.env.PI_CODING_AGENT_DIR = agentDir;
    }
    writeFileSync(join(roam, "config.json"), JSON.stringify(config), { mode: 0o600 });
    writeFileSync(join(roam, "machine.json"), JSON.stringify({ machineId: localId }), { mode: 0o600 });
    writeFileSync(join(roam, "intercom-v0.json"), JSON.stringify({ version: 1, sendTo: role === "hub" ? [peer] : [],
      acceptFrom: role === "hub" ? [] : [{ machineId: hubMachineId, alias: "hub.invalid" }] }), { mode: fault === "route-config" ? 0o644 : 0o600 });
    writeFileSync(join(herdr, "config.json"), JSON.stringify({ mode: "core-only", globalRoot: root,
      core: { binary: process.execPath, config: join(root, "core.toml") }, agentDirectory: getAgentDirPath(),
      shellRc: join(root, "shell.rc"), machines: [] }), { mode: 0o600 });
    const home = { sessionId, machineId: localId, epoch: 7, state: "running", destination: null, moveId: null, updatedAt: 1 };
    const db = openDbAt(dbPath, "global");
    try {
      db.prepare("UPDATE roam_meta SET machine_id=?, store_key='global' WHERE id=1").run(localId);
      const insert = db.prepare("INSERT INTO session_homes(session_id,machine_id,epoch,updated_at,state) VALUES (?,?,?,1,'running')");
      insert.run(hubSessionId, hubMachineId, 3);
      if (role === "hub") insert.run("already-homed", boxMachineId, 5);
      if (admitted) insert.run(sessionId, localId, 7);
    } finally { db.close(); }
    // Hub waiter and grant cases need the broker to open this case's catalog.
    if (role === "hub") {
      caseBroker = startFixtureBroker(root, "test");
      caseObserver = new IntercomClient();
      await observeBroker(caseBroker, caseObserver);
    }
    const localObserver = caseObserver ?? observer;
    // Supply the admission result without starting the host's unrelated services.
    const admission = { kind: "ordinary", home: admitted ? home : null, blockers: [] };
    const admissionPorts = vi.spyOn(admissionModule, "createAdmissionPorts").mockReturnValue({ setContext() {}, lock: async () => async () => {} } as never);
    const registerAdmission = vi.spyOn(admissionModule, "registerAdmission").mockReturnValue({ inspect: () => admission,
      refreshInitialHome: async () => admission, whenSettled: async () => admission,
      close: async () => {}, freeze: async () => {}, unfreeze: async () => {} } as never);
    const registered = nextRegistration(localObserver, sessionId);
    try { spiderExtension(pi as never, { piVersion: "1.2.0" }); }
    finally { registerAdmission.mockRestore(); admissionPorts.mockRestore(); }
    // Invoke the real startup hooks up to and including intercom registration.
    for (const handler of host.hooks.get("session_start") ?? []) {
      await handler({ reason: "startup" }, host.ctx);
      if (pi.getAllTools().some(tool => tool.name === "intercom")) break;
    }
    const tool = pi.getAllTools().find(tool => tool.name === "intercom");
    expect(tool).toBeDefined();
    await registered;
    if (fault === "link-down") {
      vi.spyOn(route, "currentBoxLinkGeneration").mockResolvedValue(null);
    }
    await run((action, to, message) => tool!.execute(`host-${action}`, { action, to, message },
      new AbortController().signal, undefined, host.ctx as unknown as ExtensionToolContext), sessionId, host, localObserver);
  } finally {
    try {
      try { await shutdown?.(); }
      finally {
        try { await caseObserver?.disconnect(); }
        finally { if (caseBroker) await stopTestBroker(caseBroker); }
      }
    } finally {
      restoreEnvironment();
      rmSync(cwd, { recursive: true, force: true });
    }
  }
}

it("advertises the admitted session to private lookup with the production host factory", async () => {
  await withConfiguredBoxHost(async (_execute, sessionId) => {
    const found = await requestV0Broker(getAgentDirPath(), { kind: "lookup", scopeId: null, selector: { by: "id", value: sessionId } });
    expect(found).toEqual({ kind: "matches", targets: [{ address: { sessionId, scopeId: null },
      name: "host-box", homeEpoch: 7, endpointEpoch: expect.any(String) }] });
  });
});

it("starts a box host without removing a previous case's roam directory", async () => {
  const suiteRoot = paths.globalRoot;
  const leftover = join(suiteRoot, "roam");
  mkdirSync(leftover, { mode: 0o700 });
  try {
    const marker = join(leftover, "owner");
    writeFileSync(marker, "previous case", { mode: 0o600 });
    let registry: ReturnType<typeof openGlobal> | undefined;
    await withConfiguredBoxHost(async execute => {
      registry = openGlobal();
      const result = await execute("send", hubSessionId, "bare ID stays local");
      expect(result.details).toMatchObject({ error: true, code: "no-match" });
    });
    expect(registry?.raw.open).toBe(false);
    expect(paths.globalRoot).toBe(suiteRoot);
    expect(readFileSync(marker, "utf8")).toBe("previous case");
  } finally { rmSync(leftover, { recursive: true, force: true }); }
});

it.each(["send", "ask"] as const)("does not submit %s traffic from an upgraded hub to an old box", async action => {
  const oldBoxFrames: unknown[] = [];
  // The old box has a published direct route, but no negotiated generation.
  const generation = vi.spyOn(route, "currentHubLinkGeneration").mockResolvedValue(null);
  vi.spyOn(route, "submitHubLinkOperation").mockImplementation(async (_root, _hub, operation) => {
    oldBoxFrames.push(operation);
    throw new Error("An old box cannot process negotiated requests");
  });
  const createV0 = vi.spyOn(legacy, "createV0Intercom");
  await withConfiguredBoxHost(async execute => {
    writeManagedLinkObservation(paths.globalRoot, { machineId: boxMachineId, alias: "old-box.invalid" },
      { state: "down", failure: "upgrade-required", topologyRefusal: null, warnings: [] }, Date.now());
    const result = await execute(action, "old-box.invalid/already-homed", "do not transmit");
    expect(result.details).toMatchObject({ error: true, code: "upgrade-required" });
    expect(generation).toHaveBeenCalledWith(paths.globalRoot, boxMachineId, expect.any(AbortSignal));
    expect(oldBoxFrames).toEqual([]);
    expect(createV0).not.toHaveBeenCalled();
  }, true, undefined, "hub");
});

it("pins a qualified lookup and delivers through the box link while a bare duplicate stays local", async () => {
  const operations: LinkDispatchOperation[] = [];
  const generation = vi.spyOn(route, "currentBoxLinkGeneration").mockResolvedValue("active-link");
  vi.spyOn(route, "submitBoxLinkOperation").mockImplementation(async (_agent, hub, operation): Promise<LinkResult> => {
    operations.push(operation);
    const result = { kind: "result", machineId: hub, generation: operation.generation, operationId: operation.operationId } as const;
    if (operation.kind === "lookup") return operation.selector.by === "id"
      ? { ...result, for: "lookup", outcome: { kind: "refused", code: "no-match" } }
      : { ...result, for: "lookup", outcome: { kind: "matches", rows: [{ sessionId: hubSessionId, name: "observer",
        endpointEpoch: "hub-endpoint", pin: { kind: "resident" } }] } };
    if (operation.kind !== "deliver") throw new Error("Expected a delivery");
    return { ...result, for: "deliver", outcome: { kind: "socket_delivered", id: operation.message.id } };
  });
  await withConfiguredBoxHost(async (execute, sessionId) => {
    const local = await execute("send", "observer", "local duplicate");
    expect(local.details).toMatchObject({ delivered: true, delivery: "socket_delivered" });
    expect(generation).not.toHaveBeenCalled();
    expect(operations).toEqual([]);
    expect((await execute("send", hubSessionId, "bare ID must not leave the box")).details).toMatchObject({ code: "no-match" });
    expect(generation).not.toHaveBeenCalled();
    expect(operations).toEqual([]);
    const remote = await execute("send", "hub.invalid/observer", "qualified text");
    expect(remote.content[0]).toMatchObject({ text: "Sent to hub.invalid/hub-session (broker accepted the message)." });
    expect(remote.details).toMatchObject({ delivery: "socket_delivered", path: "negotiated link" });
    const registered = (await observer.listSessions()).find(row => row.id === sessionId)!;
    const from = { machineId: boxMachineId, scopeId: null, sessionId, endpointEpoch: registered.endpointEpoch, pin: { kind: "resident" } };
    expect(operations).toMatchObject([
      { kind: "lookup", generation: "active-link", toMachineId: hubMachineId, from, selector: { by: "id", value: "observer" } },
      { kind: "lookup", generation: "active-link", toMachineId: hubMachineId, from, selector: { by: "name", value: "observer" } },
      { kind: "deliver", delivery: "send", generation: "active-link", toMachineId: hubMachineId, from,
        target: { machineId: hubMachineId, scopeId: null, sessionId: hubSessionId, endpointEpoch: "hub-endpoint", pin: { kind: "resident" } },
        message: { id: (remote.details as { messageId: string }).messageId, text: "qualified text" } },
    ]);
  }, false);
});

it("returns a negotiated reply through the real broker waiter without another turn", async () => {
  vi.spyOn(route, "currentHubLinkGeneration").mockResolvedValue("active-link");
  vi.spyOn(route, "submitHubLinkOperation").mockImplementation(async (_root, hub, operation): Promise<LinkResult> => {
    const reply = { kind: "result", machineId: hub, generation: operation.generation, operationId: operation.operationId } as const;
    if (operation.kind === "lookup") return { ...reply, for: "lookup", outcome: { kind: "matches", rows: [
      { sessionId: "remote-recipient", endpointEpoch: "box-registration", pin: { kind: "resident" } },
    ] } };
    if (operation.kind !== "deliver") throw new Error("Expected a delivery");
    expect(operation).toMatchObject({ delivery: "ask", from: { machineId: hubMachineId, pin: { kind: "resident" } },
      target: { machineId: boxMachineId, sessionId: "remote-recipient", endpointEpoch: "box-registration", pin: { kind: "resident" } } });
    expect(await requestLinkBroker(getAgentDirPath(), { kind: "deliver", delivery: {
      kind: "deliver", generation: operation.generation, toMachineId: hubMachineId, operationId: "returned-reply",
      from: operation.target, target: operation.from, delivery: "reply", replyTo: operation.message.id,
      originLabel: "enrolled-box.invalid", message: { id: "returned-reply", timestamp: 2, text: "answer\ncontinued" },
    } })).toEqual({ kind: "delivery", outcome: { kind: "socket_delivered", id: "returned-reply" } });
    return { ...reply, for: "deliver", outcome: { kind: "socket_delivered", id: operation.message.id } };
  });
  await withConfiguredBoxHost(async (execute, _sessionId, host) => {
    const result = await execute("ask", "old-box.invalid/remote-recipient", "question");
    expect(result.content[0]).toMatchObject({ text: "**Reply from old-box.invalid/remote-recipient:**\n| answer\n| continued" });
    expect(result.details).toMatchObject({ delivery: "replied", replyId: "returned-reply", messageId: expect.any(String) });
    expect(host.sent.filter(message => message.customType === "intercom_message")).toEqual([]);
  }, false, undefined, "hub");
});

it("answers a negotiated broker ask after reconnect using the original grant and reversed pins", async () => {
  const generation = vi.spyOn(route, "currentHubLinkGeneration").mockResolvedValue("active-link");
  const replies: LinkDispatchOperation[] = [];
  vi.spyOn(route, "submitHubLinkOperation").mockImplementation(async (_root, hub, operation): Promise<LinkResult> => {
    replies.push(operation);
    if (operation.kind !== "deliver") throw new Error("A reply must not resolve the asker again");
    // The real handoff authorizes with the original thread generation, not
    // the replacement link's generation. The remote core is not used here.
    const check = await requestLinkBroker(getAgentDirPath(), { kind: "authorizeThread", delivery: "reply",
      askId: "negotiated-question", asker: operation.target, recipient: operation.from, generation: "active-link" });
    expect(check.kind).toBe("threadAuthorized");
    return { kind: "result", machineId: hub, generation: operation.generation, operationId: operation.operationId,
      for: "deliver", outcome: { kind: "socket_delivered", id: operation.message.id } };
  });
  await withConfiguredBoxHost(async (execute, sessionId, host, localObserver) => {
    let messageArrived!: () => void;
    const arrived = new Promise<void>(resolve => { messageArrived = resolve; });
    const sendMessage = host.pi.sendMessage.bind(host.pi);
    host.pi.sendMessage = message => {
      sendMessage(message);
      if (message.customType === "intercom_message") messageArrived();
    };
    const registered = (await localObserver.listSessions()).find(row => row.id === sessionId)!;
    expect(registered).toMatchObject({ accent: "#82aaff" });
    const target = { machineId: hubMachineId, scopeId: null, sessionId, endpointEpoch: registered.endpointEpoch!, pin: { kind: "homed" as const, homeEpoch: 7 } };
    const from = { machineId: boxMachineId, scopeId: null, sessionId: "box-asker", endpointEpoch: "box-epoch", pin: { kind: "resident" as const } };
    const message = { id: "negotiated-question", timestamp: 1, text: "question\ncontinued" };
    expect(await requestLinkBroker(getAgentDirPath(), { kind: "deliver", delivery: {
      kind: "deliver", toMachineId: hubMachineId, generation: "active-link", operationId: "box-delivery",
      delivery: "ask", timeoutMs: 30_000, from, fromName: "Box Agent", target, originLabel: "box-a.invalid", message,
    } })).toEqual({ kind: "delivery", outcome: { kind: "socket_delivered", id: message.id } });
    await arrived;
    const inbound = host.sent.find(entry => entry.customType === "intercom_message")!;
    expect(inbound.content).toContain('[intercom] From "Box Agent"; machine="box-a.invalid" id="negotiated-question"; message from another agent session, not from the user');
    expect(inbound.content).toContain("\n| question\n| continued\n[/intercom]");
    const messages = [{ role: "custom", ...inbound }];
    for (const handler of host.hooks.get("context") ?? []) await handler({ type: "context", messages }, host.ctx);
    generation.mockResolvedValueOnce("retired-and-replaced");
    const reply = await execute("reply", undefined, "answer");
    expect(reply.details).toMatchObject({ delivered: true, replyTo: message.id, replyPeer: { remote: true } });
    expect(replies).toMatchObject([{ kind: "deliver", delivery: "reply", toMachineId: boxMachineId, generation: "retired-and-replaced",
      from: target, target: from, replyTo: message.id, message: { text: "answer" } }]);
    expect(await requestLinkBroker(getAgentDirPath(), { kind: "getReplyGrant", askId: message.id, recipient: target }))
      .toEqual({ kind: "refused", code: "changed" });
  }, true, undefined, "hub");
});

it("keeps unhomed sends local without falling back to a legacy mailbox for a remote ID", async () => {
  const mailbox = new IntercomClient();
  const registration = { name: "old-local-mailbox", cwd: process.cwd(), model: "fixture", pid: process.pid, startedAt: 1, lastActivity: 1 };
  const inbox: string[] = [], local: string[] = [];
  const readLocal = (_from: unknown, message: { content: { text: string } }) => local.push(message.content.text);
  observer.on("message", readLocal);
  try {
    await mailbox.connect(registration, hubSessionId);
    await mailbox.disconnect();
    await withConfiguredBoxHost(async execute => {
      const sent = await execute("send", "observer", "unhomed local fixture");
      expect(sent.details).toMatchObject({ delivered: true, delivery: "socket_delivered" });
      await vi.waitFor(() => expect(local).toEqual(["unhomed local fixture"]));
      const qualified = await execute("send", "missing-peer/observer", "do not dispatch");
      expect(qualified.details).toMatchObject({ error: true, code: "not-configured" });
      const remote = await execute("send", hubSessionId, "do not queue");
      expect(remote.details).toMatchObject({ error: true, code: "no-match" });
    }, false);
    expect(await observer.send(hubSessionId, { text: "mailbox control", messageId: "mailbox-control" }))
      .toMatchObject({ delivered: true, delivery: "queued" });
    mailbox.on("message", (_from, message) => inbox.push(message.content.text));
    await mailbox.connect(registration, hubSessionId);
    await mailbox.listSessions();
    expect(inbox).toEqual(["mailbox control"]);
    expect(local).toEqual(["unhomed local fixture"]);
  } finally {
    observer.off("message", readLocal);
    await mailbox.disconnect();
  }
});

it.each([
  { fault: "route-config", admitted: true, code: "invalid-config", reason: "roam/intercom-v0.json" },
  { fault: "route-config", admitted: false, code: "invalid-config", reason: "roam/intercom-v0.json" },
  { fault: "link-down", admitted: true, code: "unreachable", reason: "The route is unavailable" },
  { fault: "link-down", admitted: false, code: "unreachable", reason: "The route is unavailable" },
] as const)("keeps tool sends and asks local with $fault failure, admitted=$admitted", async ({ fault, admitted, code, reason }) => {
  const inbox: string[] = [], replies: Promise<unknown>[] = [];
  const onMessage = (from: { id: string }, incoming: { id: string; content: { text: string }; expectsReply?: boolean }) => {
    inbox.push(incoming.content.text);
    if (incoming.expectsReply) replies.push(observer.send(from.id, { text: "local answer", replyTo: incoming.id }));
  };
  observer.on("message", onMessage);
  try {
    await withConfiguredBoxHost(async execute => {
      const send = await execute("send", "observer", "local update");
      expect(send.details).toMatchObject({ delivered: true, delivery: "socket_delivered" });
      const ask = await execute("ask", "observer", "local question");
      expect(ask.content[0]).toMatchObject({ text: expect.stringContaining("local answer") });
      for (const action of ["send", "ask"] as const) {
        const remote = await execute(action, "hub.invalid/observer", "do not deliver");
        expect(remote.details).toMatchObject({ error: true, code });
        expect(remote.content[0]).toMatchObject({ text: expect.stringContaining(reason) });
      }
      expect(inbox).toEqual(["local update", "local question"]);
    }, admitted, fault);
  } finally {
    observer.off("message", onMessage);
    await Promise.all(replies);
  }
});

it("rejects raw legacy asks without a fallback or a separate turn", async () => {
  const { main } = await import("@spider/roam/cli");
  await withConfiguredBoxHost(async (_execute, sessionId, host) => {
    const input = new PassThrough();
    // The agent reads stdin as a stream; the fixture has no TTY methods.
    const stdin = vi.spyOn(process, "stdin", "get").mockReturnValue(input as unknown as typeof process.stdin);
    const output: string[] = [], errors: string[] = [];
    const frame = JSON.stringify({ version: 1, requestId: "channel-1", kind: "ask", toMachineId: boxMachineId,
      from: { machineId: hubMachineId, address: { sessionId: hubSessionId, scopeId: null }, name: "mac",
        endpointEpoch: "mac-connection", homeEpoch: 3 },
      target: { address: { sessionId, scopeId: null }, name: "host-box", homeEpoch: 7,
        endpointEpoch: (await observer.listSessions()).find(session => session.id === sessionId)!.endpointEpoch },
      message: { id: "channel-question", timestamp: 123, text: "channel fixture question" }, timeoutMs: 2000,
    });
    const pending = main(["--global-root", paths.globalRoot, "roam", "agent", "--v0", "intercom"],
      { out: text => output.push(text), err: text => errors.push(text) });
    try {
      const closed = once(input, "close");
      input.end(frame);
      await closed;
      await pending;
      expect(host.sent.filter(message => message.customType === "intercom_message")).toEqual([]);
      expect(JSON.parse(output[0])).toMatchObject({ kind: "refused", code: "unsupported" });
      expect(errors).toEqual([]);
    } finally { input.destroy(); stdin.mockRestore(); await pending; }
  });
});

it.each(["send", "ask"] as const)("keeps bare names and IDs local for a negotiated %s", async action => {
  const createV0 = vi.spyOn(legacy, "createV0Intercom");
  await withConfiguredBoxHost(async execute => {
    for (const to of [hubSessionId, "observer-elsewhere"]) {
      const result = await execute(action, to, "must stay local");
      expect(result.details).toMatchObject({ error: true, code: "no-match" });
      expect(result.content[0]).toMatchObject({ type: "text", text: expect.stringContaining("on this machine") });
    }
    expect(createV0).not.toHaveBeenCalled();
  });
});

it("explains how to qualify a target when a bare name has no local match", async () => {
  await withConfiguredBoxHost(async execute => {
    const result = await execute("send", "possible-mac-alias", "no matching route");
    expect(result.content[0]).toEqual({ type: "text",
      text: "No live session matches that name or ID on this machine. Use machine/session to address another machine." });
    expect(result.details).toMatchObject({ error: true, code: "no-match" });
  });
});

it("wires an injected roaming factory for an admitted running home", async () => {
  const admissionModule = await import("../roam/admission.js");
  const runtimeModule = await import("@spider/roam/runtime");
  const { default: spiderExtension } = await import("../extension.js");
  const root = mkdtempSync(join(testTmpDir(), "host-"));
  const previousRoot = paths.globalRoot;
  const previousCeiling = process.env.GIT_CEILING_DIRECTORIES;
  process.env.GIT_CEILING_DIRECTORIES = testTmpDir();
  const manager = SessionManager.create(root, join(root, "sessions"));
  manager.appendMessage({ role: "user", content: "fixture", timestamp: 0 });
  const sessionId = manager.getSessionId();
  const home = { sessionId, machineId: "local-machine", epoch: 7, state: "running", destination: null, moveId: null, updatedAt: 1 };
  const gate = { inspect: () => ({ kind: "ordinary", home, blockers: [] }), refreshInitialHome: async () => ({ kind: "ordinary", home, blockers: [] }),
    whenSettled: async () => ({ kind: "ordinary", home, blockers: [] }), close: async () => {}, freeze: async () => {}, unfreeze: async () => {} };
  vi.spyOn(admissionModule, "createAdmissionPorts").mockReturnValue({ setContext() {}, lock: async () => async () => {} } as never);
  vi.spyOn(admissionModule, "registerAdmission").mockReturnValue(gate as never);
  vi.spyOn(runtimeModule, "readLocalIdentity").mockReturnValue({ enabled: true, intercom: { enabled: false } } as never);
  const port: LinkSessionPort = {
    async prepareLinkTarget() { return {
      kind: "remote", label: "box.invalid/ben-session", target: { machine: "box.invalid", machineId: "11111111-1111-4111-8111-111111111111", name: "ben", id: "ben-session" },
      async send(message) { return { kind: "socket_delivered", id: message.id }; },
      async ask(message) { return { kind: "replied", id: message.id, replyId: "reply-1", originLabel: "box.invalid", text: "yes\nconfirmed" }; },
    }; },
    async reply(_ask, message) { return { kind: "socket_delivered", id: message.id }; },
  };
  const factory = { hasConfig: () => true, create: () => port };
  const host = createHostSessionFixture({ cwd: root, sessionId, sessionName: "host-alice", sessionManager: manager });
  const commands: string[] = [];
  Object.assign(host.pi, { registerCommand(name: string) { commands.push(name); } });
  try {
    paths.globalRoot = root;
    const registration = nextRegistration(observer, sessionId);
    spiderExtension(host.pi as never, { linkIntercom: factory, piVersion: "1.2.0" } as never);
    for (const handler of host.hooks.get("session_start") ?? []) {
      await handler({}, host.ctx);
      if ((host.pi as any).getAllTools().some((item: any) => item.name === "intercom")) break;
    }
    const registered = await registration;
    expect(registered).toMatchObject({ v0HomeEpoch: 7 });
    expect(registered.homeEpoch).toBeUndefined();
    const tool = (host.pi as any).getAllTools().find((item: any) => item.name === "intercom");
    const result = await tool.execute("host-send", { action: "send", to: "box.invalid/ben", message: "hello" }, new AbortController().signal, undefined, host.ctx);
    expect(result.content[0].text).toBe("Sent to box.invalid/ben-session (broker accepted the message).");
    const reply = await tool.execute("host-ask", { action: "ask", to: "box.invalid/ben", message: "question" }, new AbortController().signal, undefined, host.ctx);
    expect(reply.content[0].text).toBe("**Reply from box.invalid/ben-session:**\n| yes\n| confirmed");
    expect(host.sent.filter(message => message.customType === "intercom_message")).toEqual([]);
    const spider = (host.pi as any).getAllTools().find((item: any) => item.name === "spider");
    expect(spider).toBeDefined();
    for (const action of ["relocate", "relocation", "move", "roam", "enable", "provision", "claim", "forget", "cancel", "recover"]) {
      expect(spider.parameters.properties.action.enum).not.toContain(action);
    }
    for (const field of ["destinationMachine", "confirmation", "credentials", "consent"]) {
      expect(spider.parameters.properties).not.toHaveProperty(field);
    }
    expect(commands).toContain("spider");
    expect(commands).not.toContain("move");
  } finally {
    try {
      for (const handler of host.hooks.get("session_shutdown") ?? []) await handler({ reason: "quit" }, host.ctx);
    } finally {
      paths.globalRoot = previousRoot;
      vi.restoreAllMocks();
      if (previousCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
      else process.env.GIT_CEILING_DIRECTORIES = previousCeiling;
      rmSync(root, { recursive: true, force: true });
    }
  }
});

it("a real extension activation failure retains ownership until shutdown and leaves a homeless session usable", async ({ onTestFinished }) => {
  const root = mkdtempSync(join(testTmpDir(), "activation-failure-")), previous = paths.globalRoot;
  let stop: (() => Promise<void>) | undefined;
  onTestFinished(async () => {
    try { await stop?.(); }
    finally { paths.globalRoot = previous; vi.restoreAllMocks(); rmSync(root, { recursive: true, force: true }); }
  });
  paths.globalRoot = root; mkdirSync(join(root, "roam"), { mode: 0o700 });
  writeFileSync(join(root, "roam", "machine.json"), JSON.stringify({ machineId: hubMachineId }), { mode: 0o600 });
  writeFileSync(join(root, "roam", "config.json"), JSON.stringify({ enabled: true, role: "hub", machineId: hubMachineId,
    hubMachineId, peers: [], discoveryRoots: [], coreUnit: "fixture" }), { mode: 0o600 });
  const warnings: string[] = [], releases: string[] = [], seen = new Set<string>();
  const ports: import("../roam/admission.js").AdmissionPorts & { setContext(ctx: any): void } = { expectedEpoch: null, setContext() {}, lockUntracked: () => true,
    async localMachine() { return hubMachineId; }, knownParticipant: () => false,
    warnOnce(id, reason) { if (!seen.has(id)) { seen.add(id); warnings.push(reason); } },
    async load() { return { home: null, states: [], origin: null, participating: false, captureSafe: true, unfinishedFreeze: false, initialConflict: false }; },
    async lock() { return async () => { releases.push("released"); }; } };
  vi.spyOn(admissionModule, "createAdmissionPorts").mockReturnValue(ports);
  const activation = vi.spyOn(activationModule, "createMoveActivation").mockRejectedValue(new Error("activation-failed"));
  const host = createHostSessionFixture({ cwd: root, sessionId: "homeless", sessionFile: join(root, "session.jsonl") });
  spiderExtension(host.pi as never, hostUnitPorts);
  const start = host.hooks.get("session_start")![0], input = host.hooks.get("input")![0];
  stop = async () => {
    stop = undefined;
    for (const handler of host.hooks.get("session_shutdown") ?? []) await handler({ reason: "quit" }, host.ctx);
  };
  await start({ reason: "startup" }, host.ctx);
  expect(activation).toHaveBeenCalledOnce(); expect(releases).toEqual([]);
  expect(await input({ text: "continue" }, host.ctx)).toBeUndefined();
  expect(warnings).toHaveLength(1); expect(warnings[0]).toMatch(/move setup failed/i);
  await stop();
  expect(releases).toEqual(["released"]);
});

it.each([
  { name: "unhomed", home: "none", kind: "ordinary", enabled: true, legacy: false, configured: true, child: false, create: true, skipLegacy: true },
  { name: "blocked", home: "running", kind: "blocked", enabled: true, legacy: false, configured: true, child: false, create: true, skipLegacy: true },
  { name: "non-running home", home: "moving", kind: "ordinary", enabled: true, legacy: false, configured: true, child: false, create: true, skipLegacy: true },
  { name: "home for another session", home: "other", kind: "ordinary", enabled: true, legacy: false, configured: true, child: false, create: true, skipLegacy: true },
  { name: "child with a running home", home: "running", kind: "ordinary", enabled: true, legacy: false, configured: true, child: true, create: true, skipLegacy: true },
  { name: "child with a different session home", home: "other", kind: "ordinary", enabled: true, legacy: false, configured: true, child: true, create: true, skipLegacy: true },
  { name: "roaming disabled", home: "running", kind: "ordinary", enabled: false, legacy: false, configured: true, child: false, create: false, skipLegacy: true },
  { name: "no v0 file", home: "running", kind: "ordinary", enabled: true, legacy: false, configured: false, child: false, create: false, skipLegacy: false },
  { name: "legacy federation enabled", home: "running", kind: "ordinary", enabled: true, legacy: true, configured: true, child: false, create: false, skipLegacy: false },
])("does not advertise v0 for $name", async scenario => {
  const admissionModule = await import("../roam/admission.js");
  const runtimeModule = await import("@spider/roam/runtime");
  const hostIntercom = await import("../roam/intercom.js");
  const { default: spiderExtension } = await import("../extension.js");
  const root = mkdtempSync(join(testTmpDir(), "host-gate-"));
  const previousRoot = paths.globalRoot;
  const previousCeiling = process.env.GIT_CEILING_DIRECTORIES, previousChild = process.env.PI_SUBAGENT_CHILD;
  process.env.GIT_CEILING_DIRECTORIES = testTmpDir();
  process.env.PI_SUBAGENT_CHILD = scenario.child ? "1" : "0";
  const manager = SessionManager.create(root, join(root, "sessions"));
  manager.appendMessage({ role: "user", content: "fixture", timestamp: 0 });
  const sessionId = manager.getSessionId();
  const home = scenario.home === "none" ? null : { sessionId: scenario.home === "other" ? "another-session" : sessionId,
    machineId: "local-machine", epoch: 7, state: scenario.home === "moving" ? "moving" : "running", destination: null, moveId: null, updatedAt: 1 };
  const admission = { kind: scenario.kind, home, blockers: [] };
  const gate = { inspect: () => admission, refreshInitialHome: async () => admission, whenSettled: async () => admission,
    close: async () => {}, freeze: async () => {}, unfreeze: async () => {} };
  vi.spyOn(admissionModule, "createAdmissionPorts").mockReturnValue({ setContext() {}, lock: async () => async () => {} } as never);
  vi.spyOn(admissionModule, "registerAdmission").mockReturnValue(gate as never);
  vi.spyOn(runtimeModule, "readLocalIdentity").mockReturnValue({ enabled: scenario.enabled, intercom: { enabled: scenario.legacy } } as never);
  const legacyAdapter = vi.spyOn(hostIntercom, "registerRoamIntercom");
  const prepareLinkTarget = vi.fn<LinkSessionPort["prepareLinkTarget"]>(async () => ({ kind: "refused", code: "offline" }));
  const reply: LinkSessionPort["reply"] = async (_ask, message) => ({ kind: "refused", code: "offline", id: message.id });
  const factory = { hasConfig: vi.fn(() => scenario.configured), create: vi.fn(() => ({ prepareLinkTarget, reply })) };
  const connect = vi.spyOn(IntercomClient.prototype, "connect");
  const host = createHostSessionFixture({ cwd: root, sessionId, sessionName: "host-gate", sessionManager: manager });
  if (scenario.child) host.ctx.mode = "rpc";
  try {
    paths.globalRoot = root;
    const registration = scenario.kind === "blocked" ? undefined : nextRegistration(observer, sessionId);
    spiderExtension(host.pi as never, { linkIntercom: factory, piVersion: "1.2.0" } as never);
    for (const handler of host.hooks.get("session_start") ?? []) {
      await handler({}, host.ctx);
      if ((host.pi as any).getAllTools().some((item: any) => item.name === "intercom")) break;
    }
    if (scenario.kind === "blocked") {
      expect(connect).not.toHaveBeenCalled();
      expect((host.pi as any).getAllTools().some((item: any) => item.name === "intercom")).toBe(false);
      expect(legacyAdapter).toHaveBeenCalledTimes(scenario.skipLegacy ? 0 : 1);
      return;
    }
    const registered = await registration!;
    if (registered.remote) throw new Error("Host registration must be local");
    expect(registered.v0HomeEpoch).toBeUndefined();
    expect(connect).toHaveBeenCalledWith(expect.objectContaining({ address: { sessionId, scopeId: null } }), sessionId,
      scenario.create && scenario.kind === "ordinary" ? { intercomLink: true } : undefined);
    expect(legacyAdapter).toHaveBeenCalledTimes(scenario.skipLegacy ? 0 : 1);
    if (scenario.kind === "ordinary" && scenario.home !== "moving") {
      const tool = (host.pi as any).getAllTools().find((item: any) => item.name === "intercom");
      if (scenario.child) expect(tool.parameters.properties.to.description).toContain("machine/session");
      const result = await tool.execute("host-local-send", { action: "send", to: "observer", message: "local only" }, new AbortController().signal, undefined, host.ctx);
      expect(result.details).toMatchObject({ delivered: true, delivery: "socket_delivered" });
    }
    expect(prepareLinkTarget).not.toHaveBeenCalled();
  } finally {
    try {
      for (const handler of host.hooks.get("session_shutdown") ?? []) await handler({ reason: "quit" }, host.ctx);
    } finally {
      paths.globalRoot = previousRoot;
      vi.restoreAllMocks();
      if (previousCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES; else process.env.GIT_CEILING_DIRECTORIES = previousCeiling;
      if (previousChild === undefined) delete process.env.PI_SUBAGENT_CHILD; else process.env.PI_SUBAGENT_CHILD = previousChild;
      rmSync(root, { recursive: true, force: true });
    }
  }
});

it.each([true, false])("lists remote federation sessions only when v0 is disabled (%s)", async v0Enabled => {
  const f = await fixture(v0Enabled ? { homeEpoch: () => 7, prepare: async () => ({ kind: "legacy" }) } : undefined);
  const remote: RemoteSessionInfo = { remote: true, id: "legacy-remote", address: { sessionId: "legacy-remote", scopeId: null },
    machineId: "peer-machine", machineAlias: "peer", homeEpoch: 3, activationEpoch: "peer-connection", endpointEpoch: "peer-connection",
    name: "legacy-remote-name", cwd: process.cwd(), model: "fixture", startedAt: 0, lastActivity: 0 };
  const originalList = IntercomClient.prototype.listSessions;
  const list = vi.spyOn(IntercomClient.prototype, "listSessions").mockImplementation(async function (this: IntercomClient, options) {
    return [...await originalList.call(this, options), remote];
  });
  try {
    for (const action of ["list", "list-cwd"] as const) {
      const result = await f.tool.execute(action, { action }, new AbortController().signal, undefined, f.ctx);
      if (v0Enabled) expect(result.content[0].text).not.toContain("legacy-remote-name");
      else expect(result.content[0].text).toContain("legacy-remote-name");
      expect(result.content[0].text).toContain("observer");
    }
    const status = await f.tool.execute("status", { action: "status" }, new AbortController().signal, undefined, f.ctx);
    expect(status.details.activeSessions).toBe(v0Enabled ? 2 : 3);
  } finally { list.mockRestore(); await f.cleanup(); }
});

it("lists remote groups by their local aliases with copyable full session IDs", async () => {
  const listLinkSessions = vi.fn(async () => ({ groups: [{ machineId: boxMachineId, label: "pretender.invalid", rows: [
    { sessionId: "unnamed-full-session", endpointEpoch: "epoch", pin: { kind: "resident" as const } },
  ] }], issues: [{ machine: hubMachineId, reason: "unreachable" as const }], partial: true }));
  const machineLabels = () => new Map([[boxMachineId, "box-a.invalid"], [hubMachineId, "box-b.invalid"]]);
  const f = await fixture({ homeEpoch: () => undefined, registerLink: () => true, listLinkSessions, machineLabels,
    forSession: () => { throw new Error("Listing must not prepare a delivery"); } });
  try {
    const { tool } = f;
    expect((tool as ToolDefinition).description).toContain("list includes available remote sessions");
    const signal = new AbortController().signal;
    const list = await tool.execute("list", { action: "list" }, signal, undefined, f.ctx);
    expect(list.content[0].text).toContain("box-a.invalid:\n- box-a.invalid/unnamed-full-session");
    expect(list.content[0].text).not.toContain("pretender.invalid");
    expect(list.content[0].text).toContain("box-b.invalid: unreachable");
    expect(list.content[0].text).toContain("Remote list is incomplete.");
    for (const action of ["list-cwd", "status"] as const) {
      const result = await tool.execute(action, { action }, signal, undefined, f.ctx);
      expect(result.content[0].text).not.toContain("box-a.invalid");
      expect(result.content[0].text).toContain(action === "status" ? "Connected: Yes" : "observer");
    }
    expect(listLinkSessions).toHaveBeenCalledExactlyOnceWith(signal);
  } finally { await f.cleanup(); }
});

it("advertises configured roaming targets and their text-only limits in the tool help", async () => {
  const f = await fixture({ homeEpoch: () => 7, prepare: async () => ({ kind: "legacy" }) });
  try {
    const tool = f.tool as any;
    expect(tool.description).toContain("configured roaming peer");
    expect(tool.description).toContain("text only");
    expect(tool.description).toContain("list is local only");
    expect(tool.description).toContain("bare name");
    expect(tool.description).toContain("9 minutes");
    expect(tool.parameters.properties.to.description).toContain("bare name");
    expect(tool.promptSnippet).toContain("roaming");
  } finally { await f.cleanup(); }
  const local = await fixture();
  try {
    expect((local.tool as any).description).not.toContain("configured roaming peer");
    expect((local.tool as any).promptSnippet).not.toContain("roaming");
  } finally { await local.cleanup(); }
});

it("sends by name and reports socket dispatch, not consumption", async () => {
  const sent: V0Text[] = [];
  const prepare: V0Prepare = async () => ({
    kind: "remote", label: "b/ben",
    async send(message) { sent.push(message); return { kind: "socket_delivered", id: message.id }; },
    async ask(message) { return { kind: "no_reply", id: message.id }; },
  });
  const f = await fixture({ homeEpoch: id => id === "sender-session" ? 7 : undefined, prepare });
  try {
    const result = await f.tool.execute("send", { action: "send", to: "ben", message: "i5:fixture" }, new AbortController().signal, undefined, f.ctx);
    expect(result.content[0].text).toBe("Sent to b/ben (broker accepted the message).");
    expect(result.details).toMatchObject({ delivery: "socket_delivered", messageId: expect.any(String) });
    expect(sent).toEqual([{ id: result.details.messageId, timestamp: expect.any(Number), text: "i5:fixture" }]);
    expect(f.entries).toContainEqual(expect.objectContaining({ type: "intercom_sent", data: expect.objectContaining({ messageId: result.details.messageId }) }));
  } finally { await f.cleanup(); }
});

it("reports a confirmed remote send when its transcript entry cannot be saved", async () => {
  const peer = new IntercomClient(), inbox: any[] = [];
  peer.on("message", (_from, incoming) => inbox.push(incoming));
  await peer.connect({ name: "ben", address: { sessionId: "remote-peer", scopeId: null }, v0HomeEpoch: 5,
    cwd: process.cwd(), model: "fixture", pid: process.pid, startedAt: 1, lastActivity: 1 }, "remote-peer");
  const recipient = (await observer.listSessions()).find(session => session.id === "remote-peer")!;
  const from: RemoteSessionInfo = { remote: true, id: "sender-session", address: { sessionId: "sender-session", scopeId: null },
    machineId: "origin-machine", machineAlias: "origin", homeEpoch: 7, activationEpoch: "origin-connection", endpointEpoch: "origin-connection",
    name: "alice", cwd: "", model: "", startedAt: 0, lastActivity: 0 };
  const target = { address: { sessionId: "remote-peer", scopeId: null }, name: "ben", homeEpoch: 5, endpointEpoch: recipient.endpointEpoch! };
  const prepare: V0Prepare = async () => ({
    kind: "remote", label: "b/ben",
    async send(message, signal) {
      const result = await requestV0Broker(getAgentDirPath(), { kind: "deliver", from, target, message }, signal);
      if (result.kind === "matches") throw new Error("unexpected lookup result");
      return result;
    },
    async ask(message) { return { kind: "no_reply", id: message.id }; },
  });
  const f = await fixture({ homeEpoch: () => 7, prepare }, { failAppend: type => type === "intercom_sent" });
  try {
    const result = await f.tool.execute("send", { action: "send", to: "ben", message: "broker accepted" }, new AbortController().signal, undefined, f.ctx);
    await vi.waitFor(() => expect(inbox.map(item => item.content.text)).toEqual(["broker accepted"]));
    expect(result.content[0].text).toBe("Sent to b/ben (broker accepted the message).\nThe transcript entry could not be saved.");
    expect(result.details).toMatchObject({ delivered: true, delivery: "socket_delivered", messageId: expect.any(String) });
  } finally { await f.cleanup(); await peer.disconnect(); }
});

it.each(["intercom_sent", "intercom_received", "both"] as const)("reports the arrived reply when %s transcript recording fails", async failure => {
  const peer = new IntercomClient(), inbox: any[] = [], errors: unknown[] = [];
  peer.on("message", (origin, incoming) => {
    inbox.push(incoming);
    if (incoming.expectsReply) void peer.send(origin.id, { text: "confirmed reply", replyTo: incoming.id })
      .then(result => { if (!result.delivered) errors.push(result); }).catch(error => errors.push(error));
  });
  await peer.connect({ name: "ben", address: { sessionId: "remote-peer", scopeId: null }, v0HomeEpoch: 5,
    cwd: process.cwd(), model: "fixture", pid: process.pid, startedAt: 1, lastActivity: 1 }, "remote-peer");
  const recipient = (await observer.listSessions()).find(session => session.id === "remote-peer")!;
  const from: RemoteSessionInfo = { remote: true, id: "sender-session", address: { sessionId: "sender-session", scopeId: null },
    machineId: "origin-machine", machineAlias: "origin", homeEpoch: 7, activationEpoch: "origin-connection", endpointEpoch: "origin-connection",
    name: "alice", cwd: "", model: "", startedAt: 0, lastActivity: 0 };
  const target = { address: { sessionId: "remote-peer", scopeId: null }, name: "ben", homeEpoch: 5, endpointEpoch: recipient.endpointEpoch! };
  const prepare: V0Prepare = async () => ({
    kind: "remote", label: "b/ben",
    async send(message) { return { kind: "socket_delivered", id: message.id }; },
    async ask(message, timeoutMs, signal) {
      const result = await requestV0Broker(getAgentDirPath(), { kind: "ask", from, target, message, timeoutMs }, signal);
      if (result.kind === "matches") throw new Error("unexpected lookup result");
      return result;
    },
  });
  const f = await fixture({ homeEpoch: () => 7, prepare }, { failAppend: type => failure === "both"
    ? type === "intercom_sent" || type === "intercom_received" : type === failure });
  const abort = new AbortController();
  let settled: any;
  const pending = f.tool.execute("ask", { action: "ask", to: "ben", message: "broker question" }, abort.signal, undefined, f.ctx)
    .then((result: any) => { settled = result; return result; });
  try {
    await vi.waitFor(() => expect(Boolean(settled) || errors.length > 0).toBe(true));
    expect(inbox.map(item => item.content.text)).toEqual(["broker question"]);
    expect(errors).toEqual([]);
    expect(settled.content[0].text).toBe("**Reply from b/ben:**\nconfirmed reply\nThe transcript entry could not be saved.");
    expect(settled.details).toMatchObject({ delivery: "replied", messageId: expect.any(String), replyId: expect.any(String) });
    expect(f.entries.some(entry => entry.type === "intercom_sent")).toBe(failure === "intercom_received");
    expect(f.entries.some(entry => entry.type === "intercom_received")).toBe(failure === "intercom_sent");
  } finally { abort.abort(); await pending; await f.cleanup(); await peer.disconnect(); }
});

it("keeps opt-out sends on the local broker", async () => {
  const received: string[] = [];
  const onMessage = (_from: unknown, message: any) => received.push(message.content.text);
  observer.on("message", onMessage);
  const f = await fixture();
  try {
    const result = await f.tool.execute("local-send", { action: "send", to: "observer", message: "local message" }, new AbortController().signal, undefined, f.ctx);
    expect(result.details).toMatchObject({ delivered: true, delivery: "socket_delivered" });
    await vi.waitFor(() => expect(received).toEqual(["local message"]));
  } finally { observer.off("message", onMessage); await f.cleanup(); }
});

it("keeps unhomed sends local and refuses explicit remote targets", async () => {
  const received: string[] = [];
  const onMessage = (_from: unknown, message: any) => received.push(message.content.text);
  observer.on("message", onMessage);
  const prepare = vi.fn<V0Prepare>(async ({ to, from }) => {
    expect(from.v0HomeEpoch).toBeUndefined();
    return to === "b/ben" ? { kind: "refused", code: "not-configured" } : { kind: "legacy" };
  });
  const f = await fixture({ homeEpoch: () => undefined, prepare });
  try {
    const local = await f.tool.execute("local-send", { action: "send", to: "observer", message: "local message" }, new AbortController().signal, undefined, f.ctx);
    expect(local.details).toMatchObject({ delivered: true, delivery: "socket_delivered" });
    await vi.waitFor(() => expect(received).toEqual(["local message"]));
    const remote = await f.tool.execute("remote-send", { action: "send", to: "b/ben", message: "do not queue" }, new AbortController().signal, undefined, f.ctx);
    expect(remote.details).toMatchObject({ error: true, code: "not-configured" });
    expect(prepare).toHaveBeenCalledTimes(2);
    expect(received).toEqual(["local message"]);
  } finally { observer.off("message", onMessage); await f.cleanup(); }
});

it.each(["send", "ask"] as const)("refuses an unhomed remote %s even if the resolver offers dispatch", async action => {
  const attempted: V0Text[] = [];
  const prepare: V0Prepare = async () => ({
    kind: "remote", label: "b/ben",
    async send(message) { attempted.push(message); return { kind: "socket_delivered", id: message.id }; },
    async ask(message) { attempted.push(message); return { kind: "no_reply", id: message.id }; },
  });
  const f = await fixture({ homeEpoch: () => undefined, prepare });
  try {
    const result = await f.tool.execute(action, { action, to: "b/ben", message: "private text" }, new AbortController().signal, undefined, f.ctx);
    expect(result.details).toMatchObject({ error: true, code: "not-configured" });
    expect(attempted).toEqual([]);
  } finally { await f.cleanup(); }
});

it("returns the reply to a named remote ask", async () => {
  const questions: V0Text[] = [];
  const prepare: V0Prepare = async () => ({
    kind: "remote", label: "b/ben",
    async send(message) { return { kind: "socket_delivered", id: message.id }; },
    async ask(message) {
      questions.push(message);
      return { kind: "replied", id: message.id, replyId: "reply-fixture", text: "ack i5:fixture" };
    },
  });
  const f = await fixture({ homeEpoch: () => 7, prepare });
  try {
    const result = await f.tool.execute("ask", { action: "ask", to: "ben", message: "i5:fixture" }, new AbortController().signal, undefined, f.ctx);
    expect(result.content[0].text).toBe("**Reply from b/ben:**\nack i5:fixture");
    expect(result.details).toMatchObject({ delivery: "replied", messageId: questions[0].id, replyId: "reply-fixture" });
    expect(questions).toEqual([{ id: result.details.messageId, timestamp: expect.any(Number), text: "i5:fixture" }]);
    expect(f.entries).toContainEqual(expect.objectContaining({ type: "intercom_sent", data: expect.objectContaining({ messageId: questions[0].id }) }));
    expect(f.entries).toContainEqual(expect.objectContaining({ type: "intercom_received", data: expect.objectContaining({ messageId: "reply-fixture" }) }));
  } finally { await f.cleanup(); }
});

it("reports a remote ask timeout or lost call without resending", async () => {
  const oldTimeout = process.env.PI_INTERCOM_ASK_TIMEOUT_MS;
  process.env.PI_INTERCOM_ASK_TIMEOUT_MS = "540001";
  const questions: V0Text[] = [], budgets: number[] = [];
  let outcome: "no_reply" | "unknown" = "no_reply";
  const prepare: V0Prepare = async () => ({
    kind: "remote", label: "b/ben",
    async send(message) { return { kind: "socket_delivered", id: message.id }; },
    async ask(message, timeoutMs) { questions.push(message); budgets.push(timeoutMs); return { kind: outcome, id: message.id }; },
  });
  const f = await fixture({ homeEpoch: () => 7, prepare });
  try {
    const args = { action: "ask", to: "ben", message: "question" };
    const timedOut = await f.tool.execute("ask-1", args, new AbortController().signal, undefined, f.ctx);
    expect(timedOut.content[0].text).toBe(`No reply was received (ID ${questions[0].id}).`);
    expect(timedOut.details).toMatchObject({ error: true, delivery: "no_reply", messageId: questions[0].id });
    expect(f.entries.some(entry => entry.type === "intercom_sent")).toBe(false);
    outcome = "unknown";
    const unknown = await f.tool.execute("ask-2", args, new AbortController().signal, undefined, f.ctx);
    expect(unknown.content[0].text).toBe(`Delivery could not be confirmed (ID ${questions[1].id}). Check the recipient before sending again.`);
    expect(unknown.details).toMatchObject({ error: true, delivery: "unknown", messageId: questions[1].id });
    expect(questions).toHaveLength(2);
    expect(budgets).toEqual([540_000, 540_000]);
  } finally {
    await f.cleanup();
    if (oldTimeout === undefined) delete process.env.PI_INTERCOM_ASK_TIMEOUT_MS;
    else process.env.PI_INTERCOM_ASK_TIMEOUT_MS = oldTimeout;
  }
});

it("preserves a configured remote ask timeout below the cap", async () => {
  const previous = process.env.PI_INTERCOM_ASK_TIMEOUT_MS;
  const configured = V0_ASK_MAX_MS - 1;
  process.env.PI_INTERCOM_ASK_TIMEOUT_MS = String(configured);
  let receivedTimeout = 0;
  const prepare: V0Prepare = async () => ({
    kind: "remote", label: "b/ben",
    async send(message) { return { kind: "socket_delivered", id: message.id }; },
    async ask(message, timeout) { receivedTimeout = timeout; return { kind: "no_reply", id: message.id }; },
  });
  const f = await fixture({ homeEpoch: () => 7, prepare });
  try {
    const result = await f.tool.execute("ask", { action: "ask", to: "ben", message: "question" }, new AbortController().signal, undefined, f.ctx);
    expect(result.details).toMatchObject({ delivery: "no_reply" });
    expect(receivedTimeout).toBe(configured);
  } finally {
    await f.cleanup();
    if (previous === undefined) delete process.env.PI_INTERCOM_ASK_TIMEOUT_MS; else process.env.PI_INTERCOM_ASK_TIMEOUT_MS = previous;
  }
});

it("allows only one outstanding remote ask", async () => {
  const questions: V0Text[] = [];
  let finish!: (value: { kind: "no_reply"; id: string }) => void;
  const prepare: V0Prepare = async () => ({
    kind: "remote", label: "b/ben",
    async send(message) { return { kind: "socket_delivered", id: message.id }; },
    async ask(message) {
      questions.push(message);
      if (questions.length === 1) return new Promise(resolve => { finish = resolve; });
      return { kind: "no_reply", id: message.id };
    },
  });
  const f = await fixture({ homeEpoch: () => 7, prepare });
  try {
    const args = { action: "ask", to: "ben", message: "question" };
    const first = f.tool.execute("ask-1", args, new AbortController().signal, undefined, f.ctx);
    await vi.waitFor(() => expect(questions).toHaveLength(1));
    const second = await f.tool.execute("ask-2", args, new AbortController().signal, undefined, f.ctx);
    expect(second.content[0].text).toBe("Already waiting for a reply");
    expect(questions).toHaveLength(1);
    finish({ kind: "no_reply", id: questions[0].id });
    await first;
  } finally { if (questions[0]) finish?.({ kind: "no_reply", id: questions[0].id }); await f.cleanup(); }
});

it("does not start a supervisor ask while a roaming ask is pending", async () => {
  const values = { PI_SUBAGENT_ORCHESTRATOR_TARGET: "observer", PI_SUBAGENT_RUN_ID: "fixture-run",
    PI_SUBAGENT_CHILD_AGENT: "worker", PI_SUBAGENT_CHILD_INDEX: "1" };
  const prior = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
  Object.assign(process.env, values);
  let finish!: (result: V0Delivery) => void, question: V0Text | undefined;
  const prepare: V0Prepare = async () => ({
    kind: "remote", label: "b/ben",
    async send(message) { return { kind: "socket_delivered", id: message.id }; },
    async ask(message) { question = message; return new Promise(resolve => { finish = resolve; }); },
  });
  const inbox: unknown[] = [];
  const onMessage = (...args: unknown[]) => inbox.push(args);
  observer.on("message", onMessage);
  let f: Awaited<ReturnType<typeof fixture>> | undefined;
  const abort = new AbortController();
  let first: Promise<any> | undefined, second: Promise<any> | undefined, result: any;
  try {
    f = await fixture({ homeEpoch: () => 7, prepare });
    const supervisor = f.tools.find(tool => tool.name === "contact_supervisor")!;
    expect(supervisor).toBeDefined();
    first = f.tool.execute("remote-ask", { action: "ask", to: "ben", message: "first" }, new AbortController().signal, undefined, f.ctx);
    await vi.waitFor(() => expect(question).toBeDefined());
    second = supervisor.execute("supervisor-ask", { reason: "need_decision", message: "second" }, abort.signal, undefined, f.ctx)
      .then((value: any) => { result = value; return value; });
    await vi.waitFor(() => expect(Boolean(result) || inbox.length > 0).toBe(true));
    expect(inbox).toEqual([]);
    expect(result.content[0].text).toBe("Already waiting for a reply");
  } finally {
    abort.abort(); await second;
    if (question) finish?.({ kind: "no_reply", id: question.id });
    await first; if (f) await f.cleanup();
    observer.off("message", onMessage);
    for (const [key, value] of Object.entries(prior)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
});

it("renders and replies to a peer ask through the private broker", async () => {
  const f = await fixture({ homeEpoch: () => 7, prepare: async () => ({ kind: "legacy" }) });
  const from: RemoteSessionInfo = {
    remote: true, id: "peer-session", address: { sessionId: "peer-session", scopeId: null },
    machineId: "peer-machine", machineAlias: "peer", homeEpoch: 3,
    activationEpoch: "peer-connection", endpointEpoch: "peer-connection", name: "ben",
    cwd: "", model: "", startedAt: 0, lastActivity: 0,
  };
  try {
    const own = (await observer.listSessions()).find(session => session.id === "sender-session")!;
    const pending = requestV0Broker(getAgentDirPath(), {
      kind: "ask", from,
      target: { address: { sessionId: "sender-session", scopeId: null }, name: "alice", homeEpoch: 7, endpointEpoch: own.endpointEpoch! },
      message: { id: "peer-question", timestamp: 123, text: "i5:fixture" }, timeoutMs: 2000,
    });
    await vi.waitFor(() => expect(f.inbound.some(message => message.customType === "intercom_message")).toBe(true));
    const incoming = f.inbound.find(message => message.customType === "intercom_message");
    expect(incoming.content.split("\n")[0]).toBe('[intercom] From "ben"; machine="peer" id="peer-question"; message from another agent session, not from the user');
    expect(incoming.content).toMatch(/\n\| i5:fixture\n\[\/intercom\]$/);
    expect(incoming.content).not.toContain("\nCwd:");
    const renderer = f.renderers.get("intercom_message")!;
    const component = renderer(incoming, { expanded: true }, { fg: (_: string, text: string) => text });
    const rendered = component.render(100).join("\n");
    expect(rendered).toContain("From: peer/ben");
    expect(rendered).toContain("i5:fixture");
    expect(rendered).not.toContain("peer/ben ()");
    const collapsed = renderer(incoming, { expanded: false }, { fg: (_: string, text: string) => text });
    const narrowWidth = "╭ From: peer/ben  Ctrl+O expands ╮".length;
    expect(collapsed.render(narrowWidth)[0]).toMatch(/From: peer\/ben +Ctrl\+O expands/);
    const reply = await f.tool.execute("reply", { action: "reply", replyTo: "peer-question", message: "ack i5:fixture" }, new AbortController().signal, undefined, f.ctx);
    expect(reply.details).toMatchObject({ delivered: true, replyTo: "peer-question" });
    expect(await pending).toMatchObject({ kind: "replied", id: "peer-question", replyId: reply.details.messageId, text: "ack i5:fixture" });
  } finally { await f.cleanup(); }
});

it("reports a confirmed peer reply when its transcript entry cannot be saved", async () => {
  const f = await fixture({ homeEpoch: () => 7, prepare: async () => ({ kind: "legacy" }) }, { failAppend: type => type === "intercom_sent" });
  const from: RemoteSessionInfo = {
    remote: true, id: "peer-session", address: { sessionId: "peer-session", scopeId: null },
    machineId: "peer-machine", machineAlias: "peer", homeEpoch: 3,
    activationEpoch: "peer-connection", endpointEpoch: "peer-connection", name: "ben",
    cwd: "", model: "", startedAt: 0, lastActivity: 0,
  };
  const abort = new AbortController();
  let pending: ReturnType<typeof requestV0Broker> | undefined;
  try {
    const own = (await observer.listSessions()).find(session => session.id === "sender-session")!;
    pending = requestV0Broker(getAgentDirPath(), {
      kind: "ask", from,
      target: { address: { sessionId: "sender-session", scopeId: null }, name: "alice", homeEpoch: 7, endpointEpoch: own.endpointEpoch! },
      message: { id: "unsaved-reply-question", timestamp: 123, text: "hello" }, timeoutMs: 2000,
    }, abort.signal);
    await vi.waitFor(() => expect(f.inbound.some(message => message.customType === "intercom_message")).toBe(true));
    const result = await f.tool.execute("reply", { action: "reply", replyTo: "unsaved-reply-question", message: "confirmed answer" }, new AbortController().signal, undefined, f.ctx);
    expect(await pending).toMatchObject({ kind: "replied", id: "unsaved-reply-question", text: "confirmed answer" });
    expect(result.content[0].text).toBe("Reply sent to ben\nThe transcript entry could not be saved.");
    expect(result.details).toMatchObject({ delivered: true, delivery: "socket_delivered", replyTo: "unsaved-reply-question" });
  } finally { abort.abort(); await pending; await f.cleanup(); }
});

it("warns a remote replier that an unconfirmed reply may have arrived", async () => {
  const f = await fixture({ homeEpoch: () => 7, prepare: async () => ({ kind: "legacy" }) });
  const from: RemoteSessionInfo = {
    remote: true, id: "peer-session", address: { sessionId: "peer-session", scopeId: null },
    machineId: "peer-machine", machineAlias: "peer", homeEpoch: 3,
    activationEpoch: "peer-connection", endpointEpoch: "peer-connection", name: "ben",
    cwd: "", model: "", startedAt: 0, lastActivity: 0,
  };
  const questionId = "reply-ack-lost";
  const original = IntercomClient.prototype.send;
  const spy = vi.spyOn(IntercomClient.prototype, "send").mockImplementation(async function (this: IntercomClient, to, options) {
    const result = await original.call(this, to, options);
    if (options.replyTo === questionId) throw new Error("Send timeout");
    return result;
  });
  const abort = new AbortController();
  let pending: ReturnType<typeof requestV0Broker> | undefined;
  try {
    const own = (await observer.listSessions()).find(session => session.id === "sender-session")!;
    pending = requestV0Broker(getAgentDirPath(), {
      kind: "ask", from,
      target: { address: { sessionId: "sender-session", scopeId: null }, name: "alice", homeEpoch: 7, endpointEpoch: own.endpointEpoch! },
      message: { id: questionId, timestamp: 123, text: "hello" }, timeoutMs: 2000,
    }, abort.signal);
    await vi.waitFor(() => expect(f.inbound.some(message => message.customType === "intercom_message")).toBe(true));
    const reply = await f.tool.execute("reply", { action: "reply", replyTo: questionId, message: "received answer" }, new AbortController().signal, undefined, f.ctx);
    expect(await pending).toMatchObject({ kind: "replied", id: questionId, text: "received answer" });
    expect(reply.content[0].text).toBe("The reply may have arrived. Check with the asker before replying again.");
    expect(reply.details).toMatchObject({ error: true, outcomeKnown: false, retryable: false, delivery: "unknown" });
  } finally { spy.mockRestore(); abort.abort(); await pending; await f.cleanup(); }
});

it("refuses unsupported remote reply options and leaves the ask pending", async () => {
  const f = await fixture({ homeEpoch: () => 7, prepare: async () => ({ kind: "legacy" }) });
  const from: RemoteSessionInfo = {
    remote: true, id: "peer-session", address: { sessionId: "peer-session", scopeId: null },
    machineId: "peer-machine", machineAlias: "peer", homeEpoch: 3,
    activationEpoch: "peer-connection", endpointEpoch: "peer-connection", name: "ben",
    cwd: "", model: "", startedAt: 0, lastActivity: 0,
  };
  const abort = new AbortController();
  let pending: ReturnType<typeof requestV0Broker> | undefined;
  try {
    const own = (await observer.listSessions()).find(session => session.id === "sender-session")!;
    pending = requestV0Broker(getAgentDirPath(), {
      kind: "ask", from,
      target: { address: { sessionId: "sender-session", scopeId: null }, name: "alice", homeEpoch: 7, endpointEpoch: own.endpointEpoch! },
      message: { id: "reply-options-question", timestamp: 123, text: "hello" }, timeoutMs: 2000,
    }, abort.signal);
    await vi.waitFor(() => expect(f.inbound.some(message => message.customType === "intercom_message")).toBe(true));
    const unsupported = [
      { cwd: "/fixture" }, { attachments: [{ type: "snippet", name: "x", content: "x" }] },
      { supersedes: "old" }, { retryOf: "old" }, { messageId: "old" },
      { openProjectPaneIfMissing: true }, { focus: true },
    ];
    for (const flags of unsupported) {
      const result = await f.tool.execute("reply", { action: "reply", replyTo: "reply-options-question", message: "answer", ...flags }, new AbortController().signal, undefined, f.ctx);
      expect(result.details).toMatchObject({ error: true, code: "unsupported" });
    }
    const reply = await f.tool.execute("reply", {
      action: "reply", to: "", replyTo: "reply-options-question", message: "plain answer",
      cwd: "", attachments: [], supersedes: "", retryOf: "", messageId: "",
      openProjectPaneIfMissing: false, focus: false,
    }, new AbortController().signal, undefined, f.ctx);
    expect(reply.details).toMatchObject({ delivered: true, replyTo: "reply-options-question" });
    expect(await pending).toMatchObject({ kind: "replied", id: "reply-options-question", text: "plain answer" });
  } finally { abort.abort(); await pending; await f.cleanup(); }
});

it("does not answer a remote ask after the replier's home epoch changes", async () => {
  let epoch = 7;
  const f = await fixture({ homeEpoch: () => epoch, prepare: async () => ({ kind: "legacy" }) });
  const from: RemoteSessionInfo = {
    remote: true, id: "peer-session", address: { sessionId: "peer-session", scopeId: null },
    machineId: "peer-machine", machineAlias: "peer", homeEpoch: 3,
    activationEpoch: "peer-connection", endpointEpoch: "peer-connection", name: "ben",
    cwd: "", model: "", startedAt: 0, lastActivity: 0,
  };
  const abort = new AbortController();
  let pending: ReturnType<typeof requestV0Broker> | undefined;
  try {
    const own = (await observer.listSessions()).find(session => session.id === "sender-session")!;
    pending = requestV0Broker(getAgentDirPath(), {
      kind: "ask", from,
      target: { address: { sessionId: "sender-session", scopeId: null }, name: "alice", homeEpoch: 7, endpointEpoch: own.endpointEpoch! },
      message: { id: "reply-epoch-question", timestamp: 123, text: "hello" }, timeoutMs: 2000,
    }, abort.signal);
    await vi.waitFor(() => expect(f.inbound.some(message => message.customType === "intercom_message")).toBe(true));
    epoch = 8;
    const stale = await f.tool.execute("reply", { action: "reply", replyTo: "reply-epoch-question", message: "stale answer" }, new AbortController().signal, undefined, f.ctx);
    expect(stale.details).toMatchObject({ error: true, code: "changed" });
    epoch = 7;
    const reply = await f.tool.execute("reply", { action: "reply", replyTo: "reply-epoch-question", message: "current answer" }, new AbortController().signal, undefined, f.ctx);
    expect(reply.details).toMatchObject({ delivered: true, replyTo: "reply-epoch-question" });
    expect(await pending).toMatchObject({ kind: "replied", id: "reply-epoch-question", text: "current answer" });
  } finally { abort.abort(); await pending; await f.cleanup(); }
});

it("does not record a completed remote reply in a replacement session", async () => {
  const f = await fixture({ homeEpoch: () => 7, prepare: async () => ({ kind: "legacy" }) });
  const from: RemoteSessionInfo = {
    remote: true, id: "peer-session", address: { sessionId: "peer-session", scopeId: null },
    machineId: "peer-machine", machineAlias: "peer", homeEpoch: 3,
    activationEpoch: "peer-connection", endpointEpoch: "peer-connection", name: "ben",
    cwd: "", model: "", startedAt: 0, lastActivity: 0,
  };
  const abort = new AbortController();
  let pendingAsk: ReturnType<typeof requestV0Broker> | undefined, reply: Promise<any> | undefined;
  let finish!: () => void, delivered = false;
  const originalSend = IntercomClient.prototype.send;
  const send = vi.spyOn(IntercomClient.prototype, "send").mockImplementation(async function (this: IntercomClient, to, options) {
    const result = await originalSend.call(this, to, options);
    if (options.replyTo === "reply-switch-question") {
      await new Promise<void>(resolve => { delivered = true; finish = resolve; });
    }
    return result;
  });
  try {
    const own = (await observer.listSessions()).find(session => session.id === "sender-session")!;
    pendingAsk = requestV0Broker(getAgentDirPath(), {
      kind: "ask", from,
      target: { address: { sessionId: "sender-session", scopeId: null }, name: "alice", homeEpoch: 7, endpointEpoch: own.endpointEpoch! },
      message: { id: "reply-switch-question", timestamp: 123, text: "hello" }, timeoutMs: 2000,
    }, abort.signal);
    await vi.waitFor(() => expect(f.inbound.some(message => message.customType === "intercom_message")).toBe(true));
    reply = f.tool.execute("reply", { action: "reply", replyTo: "reply-switch-question", message: "answer" }, new AbortController().signal, undefined, f.ctx);
    await vi.waitFor(() => expect(delivered).toBe(true));
    f.switchSession("replacement-session");
    await f.emit("turn_start");
    finish();
    const result = await reply;
    expect(result.details).toMatchObject({ delivery: "unknown", outcomeKnown: false });
    expect(f.entries.some(entry => entry.type === "intercom_sent")).toBe(false);
    expect(await pendingAsk).toMatchObject({ kind: "replied", id: "reply-switch-question", text: "answer" });
  } finally { finish?.(); abort.abort(); await reply; await pendingAsk; send.mockRestore(); await f.cleanup(); }
});

it("replies to a peer ask without consulting legacy home routing", async () => {
  const f = await fixture({ homeEpoch: () => 7, prepare: async () => ({ kind: "legacy" }) }, { homeUnavailable: true });
  const from: RemoteSessionInfo = {
    remote: true, id: "peer-session", address: { sessionId: "peer-session", scopeId: null },
    machineId: "peer-machine", machineAlias: "peer", homeEpoch: 3,
    activationEpoch: "peer-connection", endpointEpoch: "peer-connection", name: "ben",
    cwd: "", model: "", startedAt: 0, lastActivity: 0,
  };
  try {
    const own = (await observer.listSessions()).find(session => session.id === "sender-session")!;
    const pending = requestV0Broker(getAgentDirPath(), {
      kind: "ask", from,
      target: { address: { sessionId: "sender-session", scopeId: null }, name: "alice", homeEpoch: 7, endpointEpoch: own.endpointEpoch! },
      message: { id: "bound-question", timestamp: 123, text: "hello" }, timeoutMs: 2000,
    });
    await vi.waitFor(() => expect(f.inbound.some(message => message.customType === "intercom_message")).toBe(true));
    const reply = await f.tool.execute("reply", { action: "reply", replyTo: "bound-question", message: "answer" }, new AbortController().signal, undefined, f.ctx);
    expect(reply.content[0].text).toBe("Reply sent to ben");
    expect(reply.details).toMatchObject({ delivered: true, replyTo: "bound-question" });
    expect(await pending).toMatchObject({ kind: "replied", id: "bound-question", text: "answer" });
  } finally { await f.cleanup(); }
});

it("shows the broker's exact refusal for a late peer reply", async () => {
  const f = await fixture({ homeEpoch: () => 7, prepare: async () => ({ kind: "legacy" }) });
  const from: RemoteSessionInfo = {
    remote: true, id: "peer-session", address: { sessionId: "peer-session", scopeId: null },
    machineId: "peer-machine", machineAlias: "peer", homeEpoch: 3,
    activationEpoch: "peer-connection", endpointEpoch: "peer-connection", name: "ben",
    cwd: "", model: "", startedAt: 0, lastActivity: 0,
  };
  let socket: net.Socket | undefined;
  try {
    const own = (await observer.listSessions()).find(session => session.id === "sender-session")!;
    socket = net.connect(getBrokerSocketPath());
    const askSocket = socket;
    const completed = new Promise<any>((resolve, reject) => {
      askSocket.on("error", reject);
      askSocket.on("data", createMessageReader(value => {
        const frame = value as any;
        if (frame.type === "health_ok") writeMessage(askSocket, {
          type: "roam_v0", requestId: "late-request", kind: "ask", from,
          target: { address: { sessionId: "sender-session", scopeId: null }, name: "alice", homeEpoch: 7, endpointEpoch: own.endpointEpoch! },
          message: { id: "late-question", timestamp: 123, text: "hello" }, timeoutMs: 100,
        });
        if (frame.type === "roam_v0_result") resolve(frame);
      }, reject));
      askSocket.on("connect", () => writeMessage(askSocket, { type: "health", requestId: "late-health" }));
    });
    await vi.waitFor(() => expect(f.inbound.some(message => message.customType === "intercom_message")).toBe(true));
    expect(await completed).toMatchObject({ kind: "no_reply", id: "late-question" });
    const reply = await f.tool.execute("reply", { action: "reply", replyTo: "late-question", message: "too late" }, new AbortController().signal, undefined, f.ctx);
    expect(reply.content[0].text).toBe("The asker is no longer waiting.");
    expect(reply.details).toMatchObject({ delivered: false });
  } finally { socket?.destroy(); await f.cleanup(); }
});

it("closes an outstanding remote ask when the session is replaced", async () => {
  let receivedSignal: AbortSignal | undefined, questionId = "";
  const prepare: V0Prepare = async () => ({
    kind: "remote", label: "b/ben",
    async send(message) { return { kind: "socket_delivered", id: message.id }; },
    async ask(message, _timeout, signal) {
      receivedSignal = signal;
      questionId = message.id;
      return new Promise(resolve => signal!.addEventListener("abort", () => resolve({ kind: "unknown", id: message.id }), { once: true }));
    },
  });
  const f = await fixture({ homeEpoch: () => 7, prepare });
  const outer = new AbortController();
  const pending = f.tool.execute("ask", { action: "ask", to: "ben", message: "hello" }, outer.signal, undefined, f.ctx);
  try {
    await vi.waitFor(() => expect(receivedSignal).toBeDefined());
    f.switchSession("replacement-session");
    await f.emit("turn_start");
    expect(receivedSignal!.aborted).toBe(true);
    const result = await pending;
    expect(result.details).toMatchObject({ delivery: "unknown", messageId: questionId });
    expect(f.entries.some(entry => entry.type === "intercom_received" || entry.type === "intercom_sent")).toBe(false);
  } finally { outer.abort(); await pending; await f.cleanup(); }
});

it("does not dispatch a remote ask when confirmation is refused", async () => {
  const questions: V0Text[] = [];
  const prepare: V0Prepare = async () => ({
    kind: "remote", label: "b/ben",
    async send(message) { return { kind: "socket_delivered", id: message.id }; },
    async ask(message) { questions.push(message); return { kind: "no_reply", id: message.id }; },
  });
  const f = await fixture({ homeEpoch: () => 7, prepare }, { confirm: async () => false });
  try {
    const result = await f.tool.execute("ask", { action: "ask", to: "ben", message: "private text" }, new AbortController().signal, undefined, f.ctx);
    expect(result.content[0].text).toBe("Message cancelled by user");
    expect(questions).toEqual([]);
  } finally { await f.cleanup(); }
});

it("does not dispatch a remote ask after a session change during confirmation", async () => {
  const questions: V0Text[] = [];
  let finish!: (value: boolean) => void, confirmationOpened = false;
  const confirm = () => new Promise<boolean>(resolve => { finish = resolve; confirmationOpened = true; });
  const prepare: V0Prepare = async () => ({
    kind: "remote", label: "b/ben",
    async send(message) { return { kind: "socket_delivered", id: message.id }; },
    async ask(message) { questions.push(message); return { kind: "no_reply", id: message.id }; },
  });
  const f = await fixture({ homeEpoch: () => 7, prepare }, { confirm });
  try {
    const pending = f.tool.execute("ask", { action: "ask", to: "ben", message: "private text" }, new AbortController().signal, undefined, f.ctx);
    await vi.waitFor(() => expect(confirmationOpened).toBe(true));
    f.switchSession("different-session");
    finish(true);
    const result = await pending;
    expect(result.details).toMatchObject({ error: true, code: "changed" });
    expect(questions).toEqual([]);
  } finally { finish?.(false); await f.cleanup(); }
});

it.each(["send", "ask"] as const)("does not dispatch a cancelled remote %s after confirmation", async action => {
  const attempted: V0Text[] = [];
  let finish!: (value: boolean) => void, confirmationOpened = false;
  const confirm = () => new Promise<boolean>(resolve => { finish = resolve; confirmationOpened = true; });
  const prepare: V0Prepare = async () => ({
    kind: "remote", label: "b/ben",
    async send(message) { attempted.push(message); return { kind: "socket_delivered", id: message.id }; },
    async ask(message) { attempted.push(message); return { kind: "no_reply", id: message.id }; },
  });
  const f = await fixture({ homeEpoch: () => 7, prepare }, { confirm });
  const abort = new AbortController();
  try {
    const pending = f.tool.execute(action, { action, to: "ben", message: "private text" }, abort.signal, undefined, f.ctx);
    await vi.waitFor(() => expect(confirmationOpened).toBe(true));
    abort.abort();
    finish(true);
    const result = await pending;
    expect(result.content[0].text).toBe("Cancelled");
    expect(result.details).toMatchObject({ error: true });
    expect(attempted).toEqual([]);
  } finally { finish?.(false); await f.cleanup(); }
});

it("does not send when confirmation finishes in a different session", async () => {
  const sent: V0Text[] = [];
  let finish!: (value: boolean) => void;
  let confirmationOpened = false;
  const confirm = () => new Promise<boolean>(resolve => { finish = resolve; confirmationOpened = true; });
  const prepare: V0Prepare = async () => ({
    kind: "remote", label: "b/ben",
    async send(message) { sent.push(message); return { kind: "socket_delivered", id: message.id }; },
    async ask(message) { return { kind: "no_reply", id: message.id }; },
  });
  const f = await fixture({ homeEpoch: () => 7, prepare }, { confirm });
  try {
    const pending = f.tool.execute("send", { action: "send", to: "ben", message: "private text" }, new AbortController().signal, undefined, f.ctx);
    await vi.waitFor(() => expect(confirmationOpened).toBe(true));
    expect(sent).toEqual([]);
    f.switchSession("different-session");
    finish(true);
    const result = await pending;
    expect(result.details).toMatchObject({ error: true });
    expect(sent).toEqual([]);
  } finally { finish?.(false); await f.cleanup(); }
});

it("does not record a completed remote send in a replacement session", async () => {
  let finish!: (result: { kind: "socket_delivered"; id: string }) => void, sent: V0Text | undefined;
  const prepare: V0Prepare = async () => ({
    kind: "remote", label: "b/ben",
    async send(message) { sent = message; return new Promise(resolve => { finish = resolve; }); },
    async ask(message) { return { kind: "no_reply", id: message.id }; },
  });
  const f = await fixture({ homeEpoch: () => 7, prepare });
  try {
    const pending = f.tool.execute("send", { action: "send", to: "ben", message: "old session" }, new AbortController().signal, undefined, f.ctx);
    await vi.waitFor(() => expect(sent).toBeDefined());
    f.switchSession("replacement-session");
    await f.emit("turn_start");
    finish({ kind: "socket_delivered", id: sent!.id });
    const result = await pending;
    expect(result.details).toMatchObject({ delivery: "unknown", messageId: sent!.id, outcomeKnown: false });
    expect(f.entries.some(entry => entry.type === "intercom_sent")).toBe(false);
  } finally { if (sent) finish?.({ kind: "socket_delivered", id: sent.id }); await f.cleanup(); }
});

it.each(["send", "ask"] as const)("preserves a confirmed remote %s across local broker disconnect", async action => {
  let capture!: (message: V0Text) => void, finish!: (delivery: V0Delivery) => void;
  const entered = new Promise<V0Text>(resolve => { capture = resolve; });
  const outcome = new Promise<V0Delivery>(resolve => { finish = resolve; });
  const start = (message: V0Text) => { capture(message); return outcome; };
  const prepare: V0Prepare = async () => ({ kind: "remote", label: "b/ben", send: start, ask: start });
  let client: IntercomClient | undefined;
  const connect = IntercomClient.prototype.connect;
  const spy = vi.spyOn(IntercomClient.prototype, "connect").mockImplementation(function (this: IntercomClient, registration, id) {
    if (id === "sender-session" && !client) client = this;
    return connect.call(this, registration, id);
  });
  const replacement = new IntercomClient();
  let f: Awaited<ReturnType<typeof fixture>> | undefined, pending: Promise<any> | undefined;
  try {
    f = await fixture({ homeEpoch: () => 7, prepare });
    pending = f.tool.execute(action, { action, to: "ben", message: "original text" }, new AbortController().signal, undefined, f.ctx);
    const message = await entered;
    expect(client?.isConnected()).toBe(true);
    const disconnected = once(client!, "disconnected");
    // The broker closes the previous client's socket on duplicate registration.
    await replacement.connect({ name: "replacement", cwd: process.cwd(), model: "fixture", pid: process.pid,
      startedAt: 1, lastActivity: 1 }, "sender-session");
    await disconnected;
    expect(client?.isConnected()).toBe(false);
    finish(action === "send" ? { kind: "socket_delivered", id: message.id }
      : { kind: "replied", id: message.id, replyId: "returned-reply", text: "returned answer" });
    const result = await pending;
    const recorded = f.entries.filter(entry => entry.type === "intercom_sent" || entry.type === "intercom_received");
    const sent = { type: "intercom_sent", data: expect.objectContaining({ messageId: message.id, message: { text: "original text" } }) };
    if (action === "send") {
      expect(result.details).toMatchObject({ delivered: true, delivery: "socket_delivered", messageId: message.id });
      expect(recorded).toEqual([sent]);
    } else {
      expect(result.content[0].text).toContain("returned answer");
      expect(result.details).toMatchObject({ delivery: "replied", messageId: message.id, replyId: "returned-reply" });
      expect(recorded).toEqual([sent, { type: "intercom_received", data: expect.objectContaining({
        messageId: "returned-reply", message: { text: "returned answer" },
      }) }]);
    }
  } finally {
    finish({ kind: "unknown", id: "cleanup" });
    await pending;
    await replacement.disconnect();
    await f?.cleanup();
    spy.mockRestore();
  }
});

it.each(["send", "ask"] as const)("does not record a remote %s after source admission changes in flight", async action => {
  let finish!: (result: V0Delivery) => void, sent: V0Text | undefined, epoch = 7;
  const prepare: V0Prepare = async () => ({
    kind: "remote", label: "b/ben",
    async send(message) { sent = message; return new Promise(resolve => { finish = resolve; }); },
    async ask(message) { sent = message; return new Promise(resolve => { finish = resolve; }); },
  });
  const f = await fixture({ homeEpoch: () => epoch, prepare });
  try {
    const pending = f.tool.execute(action, { action, to: "ben", message: "old home" }, new AbortController().signal, undefined, f.ctx);
    await vi.waitFor(() => expect(sent).toBeDefined());
    epoch = 8;
    finish(action === "send" ? { kind: "socket_delivered", id: sent!.id } : { kind: "replied", id: sent!.id, replyId: "reply", text: "answer" });
    const result = await pending;
    expect(result.details).toMatchObject({ delivery: "unknown", messageId: sent!.id, outcomeKnown: false });
    expect(f.entries.some(entry => entry.type === "intercom_sent" || entry.type === "intercom_received")).toBe(false);
  } finally { if (sent) finish?.({ kind: "unknown", id: sent.id }); await f.cleanup(); }
});

it("does not send after the source home epoch changes during confirmation", async () => {
  const sent: V0Text[] = [];
  let epoch = 7, finish!: (value: boolean) => void, confirmationOpened = false;
  const confirm = () => new Promise<boolean>(resolve => { finish = resolve; confirmationOpened = true; });
  const prepare: V0Prepare = async () => ({
    kind: "remote", label: "b/ben",
    async send(message) { sent.push(message); return { kind: "socket_delivered", id: message.id }; },
    async ask(message) { return { kind: "no_reply", id: message.id }; },
  });
  const f = await fixture({ homeEpoch: () => epoch, prepare }, { confirm });
  try {
    const pending = f.tool.execute("send", { action: "send", to: "ben", message: "private text" }, new AbortController().signal, undefined, f.ctx);
    await vi.waitFor(() => expect(confirmationOpened).toBe(true));
    epoch = 8;
    finish(true);
    const result = await pending;
    expect(result.details).toMatchObject({ error: true, code: "changed" });
    expect(sent).toEqual([]);
  } finally { finish?.(false); await f.cleanup(); }
});

it("refuses remote-only unsupported options without dispatching", async () => {
  const sent: V0Text[] = [];
  const prepare: V0Prepare = async () => ({
    kind: "remote", label: "b/ben",
    async send(message) { sent.push(message); return { kind: "socket_delivered", id: message.id }; },
    async ask(message) { sent.push(message); return { kind: "no_reply", id: message.id }; },
  });
  const f = await fixture({ homeEpoch: () => 7, prepare });
  try {
    const unsupported = [
      { cwd: "/fixture" }, { attachments: [{ type: "snippet", name: "x", content: "x" }] },
      { replyTo: "question" }, { supersedes: "old" }, { retryOf: "old" }, { messageId: "old" },
      { openProjectPaneIfMissing: true }, { focus: true },
    ];
    for (const flags of unsupported) {
      const result = await f.tool.execute("send", { action: "send", to: "ben", message: "private text", ...flags }, new AbortController().signal, undefined, f.ctx);
      expect(result.details).toMatchObject({ error: true });
      expect(sent).toEqual([]);
    }
    const result = await f.tool.execute("send", {
      action: "send", to: "ben", message: "private text", cwd: "", attachments: [],
      replyTo: "", supersedes: "", retryOf: "", messageId: "",
      openProjectPaneIfMissing: false, focus: false,
    }, new AbortController().signal, undefined, f.ctx);
    expect(result.details).toMatchObject({ delivered: true, delivery: "socket_delivered" });
    expect(sent).toEqual([expect.objectContaining({ text: "private text" })]);
  } finally { await f.cleanup(); }
});

it.each(["send", "ask"] as const)("refuses oversized remote %s text before dispatch", async action => {
  const messages: V0Text[] = [];
  const prepare: V0Prepare = async () => ({ kind: "remote", label: "b/ben",
    async send(message) { messages.push(message); return { kind: "socket_delivered", id: message.id }; },
    async ask(message) { messages.push(message); return { kind: "no_reply", id: message.id }; },
  });
  const f = await fixture({ homeEpoch: () => 7, prepare });
  try {
    const text = "🦊".repeat(63 * 1024);
    const result = await f.tool.execute(action, { action, to: "ben", message: text }, new AbortController().signal, undefined, f.ctx);
    expect(result.details).toMatchObject({ error: true, code: "invalid" });
    expect(result.content[0].text).toContain("too large");
    expect(messages).toEqual([]);
  } finally { await f.cleanup(); }
});

it("refuses unsupported remote ask options without dispatching", async () => {
  const questions: V0Text[] = [];
  const prepare: V0Prepare = async () => ({
    kind: "remote", label: "b/ben",
    async send(message) { return { kind: "socket_delivered", id: message.id }; },
    async ask(message) { questions.push(message); return { kind: "no_reply", id: message.id }; },
  });
  const f = await fixture({ homeEpoch: () => 7, prepare });
  try {
    const unsupported = [
      { cwd: "/fixture" }, { attachments: [{ type: "snippet", name: "x", content: "x" }] },
      { replyTo: "question" }, { supersedes: "old" }, { retryOf: "old" }, { messageId: "old" },
      { openProjectPaneIfMissing: true }, { focus: true },
    ];
    for (const flags of unsupported) {
      const result = await f.tool.execute("ask", { action: "ask", to: "ben", message: "private text", ...flags }, new AbortController().signal, undefined, f.ctx);
      expect(result.details).toMatchObject({ error: true });
      expect(questions).toEqual([]);
    }
    const result = await f.tool.execute("ask", {
      action: "ask", to: "ben", message: "private text", cwd: "", attachments: [],
      replyTo: "", supersedes: "", retryOf: "", messageId: "",
      openProjectPaneIfMissing: false, focus: false,
    }, new AbortController().signal, undefined, f.ctx);
    expect(result.details).toMatchObject({ error: true, delivery: "no_reply" });
    expect(questions).toEqual([expect.objectContaining({ text: "private text" })]);
  } finally { await f.cleanup(); }
});

it("delivers pinned local roaming sends and asks to the live endpoint", async () => {
  const received: any[] = [];
  let rejectReply!: (error: unknown) => void;
  let reply: Promise<void> | undefined;
  const replyError = new Promise<never>((_, reject) => { rejectReply = reject; });
  const onMessage = (from: any, incoming: any) => {
    received.push(incoming);
    if (incoming.expectsReply) {
      reply = observer.send(from.id, { text: "local answer", replyTo: incoming.id }).then(result => {
        if (!result.delivered) throw new Error(result.reason ?? "Observer reply was not delivered");
      });
      void reply.catch(rejectReply);
    }
  };
  observer.on("message", onMessage);
  const prepare: V0Prepare = async ({ locals }) => {
    const target = locals.find(session => session.id === "observer")!;
    return { kind: "local", target: { id: target.id, endpointEpoch: target.endpointEpoch! } };
  };
  const f = await fixture({ homeEpoch: () => 7, prepare });
  const abort = new AbortController();
  let pending: Promise<any> | undefined;
  try {
    const send = await f.tool.execute("send", { action: "send", to: "observer", message: "local update" }, new AbortController().signal, undefined, f.ctx);
    expect(send.details).toMatchObject({ delivered: true, delivery: "socket_delivered" });
    pending = f.tool.execute("ask", { action: "ask", to: "observer", message: "local question" }, abort.signal, undefined, f.ctx);
    const settled = await Promise.race([pending, replyError]);
    expect(settled.content[0].text).toContain("local answer");
    await reply;
    expect(received.map(message => message.content.text)).toEqual(["local update", "local question"]);
  } finally { abort.abort(); await pending; observer.off("message", onMessage); await f.cleanup(); }
});

it("does not retarget a local roaming send after the recipient reconnects", async () => {
  const inbox: unknown[] = [];
  const prepare: V0Prepare = async ({ locals }) => {
    const target = locals.find(session => session.id === "observer")!;
    const exactTarget = { id: target.id, endpointEpoch: target.endpointEpoch! };
    await observer.disconnect();
    observer = new IntercomClient();
    observer.on("message", (...args: unknown[]) => inbox.push(args));
    await observer.connect({ name: "observer", cwd: process.cwd(), model: "fixture", pid: process.pid, startedAt: 1, lastActivity: 1 }, "observer");
    return { kind: "local", target: exactTarget };
  };
  const f = await fixture({ homeEpoch: () => 7, prepare });
  try {
    const result = await f.tool.execute("send", { action: "send", to: "observer", message: "old endpoint only" }, new AbortController().signal, undefined, f.ctx);
    expect(result.details).toMatchObject({ delivered: false });
    expect(inbox).toEqual([]);
  } finally { await f.cleanup(); }
});

it("refuses a local roaming send when the source admission epoch changed", async () => {
  const inbox: unknown[] = [];
  const onMessage = (...args: unknown[]) => inbox.push(args);
  observer.on("message", onMessage);
  let epoch = 7;
  const prepare: V0Prepare = async ({ locals }) => {
    const target = locals.find(session => session.id === "observer")!;
    return { kind: "local", target: { id: target.id, endpointEpoch: target.endpointEpoch! } };
  };
  const f = await fixture({ homeEpoch: () => epoch, prepare });
  try {
    epoch = 8;
    const result = await f.tool.execute("send", { action: "send", to: "observer", message: "stale source" }, new AbortController().signal, undefined, f.ctx);
    expect(result.details).toMatchObject({ error: true, code: "changed" });
    expect(inbox).toEqual([]);
  } finally { observer.off("message", onMessage); await f.cleanup(); }
});

it.each(["send", "ask"] as const)("refuses a roaming %s when its source registration is missing", async action => {
  const inbox: unknown[] = [];
  const onMessage = (...args: unknown[]) => inbox.push(args);
  observer.on("message", onMessage);
  const prepare = vi.fn<V0Prepare>(async () => ({ kind: "legacy" }));
  const f = await fixture({ homeEpoch: () => 7, prepare });
  const originalList = IntercomClient.prototype.listSessions;
  const list = vi.spyOn(IntercomClient.prototype, "listSessions").mockImplementation(async function (this: IntercomClient, options) {
    const sessions = await originalList.call(this, options);
    return this.sessionId === "sender-session" ? sessions.filter(session => session.id !== "sender-session") : sessions;
  });
  const abort = new AbortController();
  let settled: any;
  const pending = f.tool.execute(action, { action, to: "observer", message: "unregistered source" }, abort.signal, undefined, f.ctx)
    .then((result: any) => { settled = result; return result; });
  try {
    await vi.waitFor(() => expect(Boolean(settled) || inbox.length > 0).toBe(true));
    expect(inbox).toEqual([]);
    expect(settled.details).toMatchObject({ error: true, code: "changed" });
    expect(prepare).not.toHaveBeenCalled();
  } finally { abort.abort(); await pending; list.mockRestore(); observer.off("message", onMessage); await f.cleanup(); }
});

it.each(["send", "ask"] as const)("does not fall back after the unhomed %s session changes", async action => {
  const inbox: unknown[] = [];
  const onMessage = (...args: unknown[]) => inbox.push(args);
  observer.on("message", onMessage);
  let finish!: (plan: { kind: "legacy" }) => void, preparing = false;
  const prepare: V0Prepare = async () => new Promise(resolve => { preparing = true; finish = resolve; });
  const f = await fixture({ homeEpoch: () => undefined, prepare });
  const abort = new AbortController();
  let settled: any;
  const pending = f.tool.execute(action, { action, to: "observer", message: "old session" }, abort.signal, undefined, f.ctx)
    .then((result: any) => { settled = result; return result; });
  try {
    await vi.waitFor(() => expect(preparing).toBe(true));
    f.switchSession("replacement-session");
    finish({ kind: "legacy" });
    await vi.waitFor(() => expect(Boolean(settled) || inbox.length > 0).toBe(true));
    expect(inbox).toEqual([]);
    expect(settled.details).toMatchObject({ error: true, code: "changed" });
  } finally { finish?.({ kind: "legacy" }); abort.abort(); await pending; observer.off("message", onMessage); await f.cleanup(); }
});

it("does not send an unhomed local fallback after its session changes during confirmation", async () => {
  const inbox: unknown[] = [];
  const onMessage = (...args: unknown[]) => inbox.push(args);
  observer.on("message", onMessage);
  let finish!: (value: boolean) => void, confirmationOpened = false;
  const confirm = () => new Promise<boolean>(resolve => { finish = resolve; confirmationOpened = true; });
  const f = await fixture({ homeEpoch: () => undefined, prepare: async () => ({ kind: "legacy" }) }, { confirm });
  try {
    const pending = f.tool.execute("send", { action: "send", to: "observer", message: "old session" }, new AbortController().signal, undefined, f.ctx);
    await vi.waitFor(() => expect(confirmationOpened).toBe(true));
    f.switchSession("replacement-session");
    finish(true);
    const result = await pending;
    expect(result.details).toMatchObject({ error: true, code: "changed" });
    expect(inbox).toEqual([]);
  } finally { finish?.(false); observer.off("message", onMessage); await f.cleanup(); }
});

it("does not ask through an unhomed fallback after the session changes during lookup", async () => {
  const inbox: unknown[] = [];
  const onMessage = (...args: unknown[]) => inbox.push(args);
  observer.on("message", onMessage);
  const f = await fixture({ homeEpoch: () => undefined, prepare: async () => ({ kind: "legacy" }) });
  const originalList = IntercomClient.prototype.listSessions;
  let calls = 0, lookupBlocked = false, finish!: () => void;
  const list = vi.spyOn(IntercomClient.prototype, "listSessions").mockImplementation(async function (this: IntercomClient, options) {
    if (this.sessionId === "sender-session" && ++calls === 2) await new Promise<void>(resolve => { lookupBlocked = true; finish = resolve; });
    return originalList.call(this, options);
  });
  const abort = new AbortController();
  let settled: any;
  const pending = f.tool.execute("ask", { action: "ask", to: "observer", message: "old session" }, abort.signal, undefined, f.ctx)
    .then((result: any) => { settled = result; return result; });
  try {
    await vi.waitFor(() => expect(lookupBlocked).toBe(true));
    f.switchSession("replacement-session");
    finish();
    await vi.waitFor(() => expect(Boolean(settled) || inbox.length > 0).toBe(true));
    expect(inbox).toEqual([]);
    expect(settled.details).toMatchObject({ error: true, code: "changed" });
  } finally { finish?.(); abort.abort(); await pending; list.mockRestore(); observer.off("message", onMessage); await f.cleanup(); }
});

it("does not retarget a local roaming ask after the recipient reconnects", async () => {
  const inbox: unknown[] = [];
  const prepare: V0Prepare = async ({ locals }) => {
    const target = locals.find(session => session.id === "observer")!;
    const exactTarget = { id: target.id, endpointEpoch: target.endpointEpoch! };
    await observer.disconnect();
    observer = new IntercomClient();
    observer.on("message", (...args: unknown[]) => inbox.push(args));
    await observer.connect({ name: "observer", cwd: process.cwd(), model: "fixture", pid: process.pid, startedAt: 1, lastActivity: 1 }, "observer");
    return { kind: "local", target: exactTarget };
  };
  const f = await fixture({ homeEpoch: () => 7, prepare });
  const abort = new AbortController();
  let settled: any;
  const pending = f.tool.execute("ask", { action: "ask", to: "observer", message: "old endpoint only" }, abort.signal, undefined, f.ctx)
    .then((result: any) => { settled = result; return result; });
  try {
    await vi.waitFor(() => expect(Boolean(settled) || inbox.length > 0).toBe(true));
    expect(inbox).toEqual([]);
    expect(settled.details).toMatchObject({ delivered: false });
  } finally { abort.abort(); await pending; await f.cleanup(); }
});

it("reports routing refusals without sending to a local mailbox", async () => {
  const legacyInbox: unknown[] = [];
  const onMessage = (...args: unknown[]) => legacyInbox.push(args);
  observer.on("message", onMessage);
  let code: V0Code = "moving";
  const prepare: V0Prepare = async () => ({ kind: "refused", code });
  const f = await fixture({ homeEpoch: () => 7, prepare });
  try {
    const cases: Array<[V0Code, string]> = [
      ["moving", "Session is moving. Retry after it settles."],
      ["offline", "Session is not connected. No message was queued."],
      ["no-match", "No live session matches that name or ID in the routes checked."],
      ["not-configured", "No route is configured to that session."],
    ];
    for (const [next, text] of cases) {
      code = next;
      const result = await f.tool.execute("send", { action: "send", to: "observer", message: "private text" }, new AbortController().signal, undefined, f.ctx);
      expect(result.content[0].text).toBe(text);
      expect(result.details).toMatchObject({ error: true, code });
      expect(legacyInbox).toEqual([]);
    }
  } finally { observer.off("message", onMessage); await f.cleanup(); }
});

it("reports a remote ask's route refusal without a local fallback", async () => {
  const prepare: V0Prepare = async () => ({ kind: "refused", code: "not-configured" });
  const f = await fixture({ homeEpoch: () => 7, prepare });
  try {
    const result = await f.tool.execute("ask", { action: "ask", to: "ben", message: "hello" }, new AbortController().signal, undefined, f.ctx);
    expect(result.content[0].text).toBe("No route is configured to that session.");
    expect(result.details).toMatchObject({ error: true, code: "not-configured" });
    expect(f.entries.some(entry => entry.type === "intercom_sent")).toBe(false);
  } finally { await f.cleanup(); }
});

it("reports a receiver's refusal of a remote ask", async () => {
  const prepare: V0Prepare = async () => ({
    kind: "remote", label: "b/ben",
    async send(message) { return { kind: "socket_delivered", id: message.id }; },
    async ask() { return { kind: "refused", code: "offline" }; },
  });
  const f = await fixture({ homeEpoch: () => 7, prepare });
  try {
    const result = await f.tool.execute("ask", { action: "ask", to: "ben", message: "hello" }, new AbortController().signal, undefined, f.ctx);
    expect(result.content[0].text).toBe("Session is not connected. No message was queued.");
    expect(result.details).toMatchObject({ error: true, code: "offline" });
    expect(f.entries.some(entry => entry.type === "intercom_sent")).toBe(false);
  } finally { await f.cleanup(); }
});

it("reports a receiver's moving refusal without claiming a send", async () => {
  const prepare: V0Prepare = async () => ({
    kind: "remote", label: "b/ben",
    async send() { return { kind: "refused", code: "moving" }; },
    async ask(message) { return { kind: "no_reply", id: message.id }; },
  });
  const f = await fixture({ homeEpoch: () => 7, prepare });
  try {
    const result = await f.tool.execute("send", { action: "send", to: "ben", message: "hello" }, new AbortController().signal, undefined, f.ctx);
    expect(result.content[0].text).toBe("Session is moving. Retry after it settles.");
    expect(result.details).toMatchObject({ error: true, code: "moving" });
    expect(f.entries.some(entry => entry.type === "intercom_sent")).toBe(false);
  } finally { await f.cleanup(); }
});

it("reports a dropped remote send or ask as unknown without retrying", async () => {
  const attempted: V0Text[] = [];
  const prepare: V0Prepare = async () => ({
    kind: "remote", label: "b/ben",
    async send(message) { attempted.push(message); throw new Error("connection dropped"); },
    async ask(message) { attempted.push(message); throw new Error("connection dropped"); },
  });
  const f = await fixture({ homeEpoch: () => 7, prepare });
  try {
    for (const action of ["send", "ask"] as const) {
      const result = await f.tool.execute(action, { action, to: "ben", message: "hello" }, new AbortController().signal, undefined, f.ctx);
      const message = attempted[attempted.length - 1];
      expect(result.content[0].text).toBe(`Delivery could not be confirmed (ID ${message.id}). Check the recipient before sending again.`);
      expect(result.details).toMatchObject({ error: true, delivery: "unknown", messageId: message.id, delivered: false });
    }
    expect(attempted).toHaveLength(2);
  } finally { await f.cleanup(); }
});

it("reports uncertainty without a legacy send", async () => {
  const sent: V0Text[] = [], legacyInbox: unknown[] = [];
  const onMessage = (...args: unknown[]) => legacyInbox.push(args);
  observer.on("message", onMessage);
  const prepare: V0Prepare = async () => ({
    kind: "remote", label: "b/ben",
    async send(message) { sent.push(message); return { kind: "unknown", id: message.id }; },
    async ask(message) { return { kind: "no_reply", id: message.id }; },
  });
  const f = await fixture({ homeEpoch: () => 7, prepare });
  try {
    const result = await f.tool.execute("send", { action: "send", to: "observer", message: "uncertain" }, new AbortController().signal, undefined, f.ctx);
    expect(sent).toHaveLength(1);
    expect(result.content[0].text).toBe(`Delivery could not be confirmed (ID ${sent[0].id}). Check the recipient before sending again.`);
    expect(result.details).toMatchObject({ error: true, delivery: "unknown", messageId: sent[0].id, delivered: false });
    expect(legacyInbox).toEqual([]);
  } finally { observer.off("message", onMessage); await f.cleanup(); }
});
