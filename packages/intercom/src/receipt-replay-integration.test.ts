import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ChildProcess } from "node:child_process";
import { startTestBroker, stopTestBroker, testBrokerEnv, testTmpDir } from "./test-support.js";
import { registerIntercomOnce } from "./single-instance.js";
import { IntercomClient } from "./broker/client.js";
import { INTERCOM_EXTENSION_REGISTER_EVENT, type IntercomExtensionChannel } from "./extension-api.js";
import { INTERCOM_HOST_EVENT, type IntercomHostRequest, type LocalSessionInfo, type Message, type MessageReceipt, type SessionEndpoint } from "./protocol.js";
import * as brokerSpawn from "./broker/spawn.js";
import { billingTime, windowedHistory } from "../../host/src/__tests__/fixtures/windowed-session.js";
import { sessionHistory } from "../../host/src/session-history.js";

let broker: ChildProcess | undefined, root: string | undefined;
const sessions: Array<{ shutdown(): Promise<void> }> = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const session of sessions.splice(0).reverse()) await session.shutdown();
  if (broker) await stopTestBroker(broker);
  if (root) rmSync(root, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function history(count: number, prefix: string, observed: boolean, acknowledged = false): any[] {
  const entries: any[] = [], timestamp = new Date().toISOString();
  for (let i = 0; i < count; i++) {
    const messageId = `${prefix}-${i}`;
    entries.push({ id: `pending-${messageId}`, timestamp, type: "custom", customType: "intercom_pending", data: { messageId, sessionId: "own", activationEpoch: "old" } });
    if (observed) entries.push({ id: `entry-${messageId}`, timestamp, type: "custom_message", customType: "intercom_message", details: { from: { id: "peer" }, message: { id: messageId }, intercom: { sessionId: "own", activationEpoch: "old" } } });
    if (acknowledged) entries.push({ id: `ack-${messageId}`, timestamp, type: "custom", customType: "intercom_receipt_ack", data: { messageId, status: "injected" } });
  }
  return entries;
}

function session(entries: any[], options: {
  dir?: string; history?: (entries: readonly SessionEntry[]) => object; host?: (request: IntercomHostRequest) => void;
  idle?: () => boolean;
} = {}) {
  const events = new EventEmitter(), handlers = new Map<string, Array<(...args: any[]) => any>>();
  let channel!: IntercomExtensionChannel, stopped = false;
  const sessionFile = join(options.dir ?? root!, "session.jsonl");
  writeFileSync(sessionFile, entries.map(entry => JSON.stringify(entry)).join("\n") + "\n");
  if (options.host) events.on(INTERCOM_HOST_EVENT, options.host);
  const getEntries = vi.fn(() => entries), sendMessage = vi.fn();
  const tools: Array<{ name: string; execute?: (...args: any[]) => Promise<any> }> = [];
  const pi = {
    events: { on(name: string, handler: (...args: any[]) => void) { events.on(name, handler); return () => events.off(name, handler); }, emit: events.emit.bind(events) },
    on(name: string, handler: (...args: any[]) => any) { handlers.set(name, [...(handlers.get(name) ?? []), handler]); },
    getSessionName: () => "own", getAllTools: () => tools,
    registerTool(tool: { name: string; execute?: (...args: any[]) => Promise<any> }) { tools.push(tool); }, registerCommand() {}, registerShortcut() {}, registerMessageRenderer() {},
    appendEntry(customType: string, data: unknown) { entries.push({ id: `record-${entries.length}`, parentId: entries.at(-1)?.id ?? null, timestamp: new Date().toISOString(), type: "custom", customType, data }); },
    sendMessage, getActiveTools: () => ["intercom"], setActiveTools() {},
  };
  const context = { cwd: process.cwd(), mode: "rpc", model: { id: "fixture" }, hasUI: false, isIdle: options.idle ?? (() => true), ui: {},
    sessionManager: { getSessionId: () => "own", getSessionFile: () => sessionFile, getEntries, ...options.history?.(entries) } };
  registerIntercomOnce(pi as never, undefined, undefined, undefined, undefined, sessionHistory);
  const emit = async (name: string, event: unknown = {}) => { for (const handler of handlers.get(name) ?? []) await handler(event, context); };
  const instance = {
    async start() {
      await emit("session_start");
      events.emit(INTERCOM_EXTENSION_REGISTER_EVENT, { namespace: "replay", ownerEligible: false, onEvent() {}, onReady(value: IntercomExtensionChannel) { channel = value; } });
    }, emit, getEntries, sendMessage,
    ask: () => tools.find(tool => tool.name === "intercom")!.execute!("ask", { action: "ask", to: "peer", message: "Question" }, undefined, undefined, context),
    connected: () => channel.snapshot().connected,
    async shutdown() { if (!stopped) { stopped = true; await emit("session_shutdown", { reason: "reload" }); } },
  };
  sessions.push(instance);
  return instance;
}

const peer: LocalSessionInfo = { id: "peer", cwd: "/fixture", model: "fixture", pid: 1, startedAt: 0, lastActivity: 0 };
function oldWork(id: string): Message { return { id, timestamp: Date.now(), content: { text: "Old work" } }; }
function controlledBroker() {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(billingTime));
  vi.spyOn(brokerSpawn, "spawnBrokerIfNeeded").mockResolvedValue(undefined);
  let client: IntercomClient | undefined;
  vi.spyOn(IntercomClient.prototype, "connect").mockImplementation(async function (this: IntercomClient) { client = this; });
  vi.spyOn(IntercomClient.prototype, "isConnected").mockImplementation(function (this: IntercomClient) { return this === client; });
  vi.spyOn(IntercomClient.prototype, "disconnect").mockImplementation(async function (this: IntercomClient) { if (client === this) client = undefined; });
  const receipts: MessageReceipt[] = [];
  vi.spyOn(IntercomClient.prototype, "sendMessageReceipt").mockImplementation(receipt => { receipts.push(receipt); });
  return {
    receipts,
    async start(fixture: ReturnType<typeof session>) { await fixture.start(); await vi.advanceTimersByTimeAsync(0); expect(client).toBeDefined(); },
    ack({ messageId, status, timestamp }: MessageReceipt) { client!.emit("broker_message", { type: "receipt_ack", messageId, status, timestamp }); },
    offer(id: string) { client!.emit("message", peer, oldWork(id)); },
  };
}

function replayDir(): string {
  const dir = mkdtempSync(join(testTmpDir(), "cold-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const marker = (id: string, customType: string, data?: unknown): SessionEntry => ({
  type: "custom", id, parentId: null, timestamp: billingTime, customType, data,
});
const oldReceipt = (id: string, parentId: string): Extract<SessionEntry, { type: "custom_message" }> => ({
  type: "custom_message", customType: "intercom_message", id, parentId, timestamp: billingTime, content: "Old work", display: true,
  details: { from: peer, message: oldWork("cold-0"), intercom: { sessionId: "own", activationEpoch: "old" } },
});

it.each(["stock", "windowed"])("replays exactly one cold receipt and keeps its acknowledgement on reload (%s)", async mode => {
  const wire = controlledBroker(), dir = replayDir(), bodies: string[] = [];
  const rows: SessionEntry[] = [
    marker("pending-cold-0", "intercom_pending", { messageId: "cold-0", sessionId: "own", activationEpoch: "old" }),
    oldReceipt("entry-cold-0", "pending-cold-0"),
    marker("active", "unrelated"),
    marker("waiter", "intercom_waiter_receipt", { messageId: "foreign", sessionId: "foreign" }),
    marker("sent", "intercom_sent"), marker("notice", "intercom_reply_notice"),
    marker("expired", "intercom_expired"), marker("settled", "intercom_ask_settled"),
    marker("ack", "intercom_receipt_ack", { messageId: "previous", status: "injected" }),
  ];
  const narrow = (entries: readonly SessionEntry[]) => windowedHistory(() => entries, () => "active", { readBody: row => bodies.push(row.id) });
  const options = { dir, history: mode === "stock" ? undefined : narrow };
  const first = session(rows, options);
  await wire.start(first);
  expect(wire.receipts).toMatchObject([{ messageId: "cold-0", status: "injected", evidence: { kind: "entry", entryId: "entry-cold-0" } }]);
  wire.ack(wire.receipts[0]);
  expect(rows.filter(row => row.type === "custom" && row.customType === "intercom_receipt_ack" && (row.data as { messageId: string }).messageId === "cold-0")).toHaveLength(1);
  expect(first.sendMessage).not.toHaveBeenCalled();
  expect(first.getEntries).toHaveBeenCalledTimes(mode === "stock" ? 3 : 0);
  if (mode === "windowed") expect(bodies).toEqual(["pending-cold-0", "entry-cold-0", "waiter", "sent", "notice", "expired", "settled", "ack"]);
  await first.emit("message_end");
  await first.emit("agent_settled");
  if (mode === "windowed") {
    expect(bodies).toHaveLength(8);
    expect(first.getEntries).not.toHaveBeenCalled();
  }
  await first.shutdown();
  const reloaded = session(rows, options);
  await wire.start(reloaded);
  expect(wire.receipts).toHaveLength(1);
  expect(reloaded.sendMessage).not.toHaveBeenCalled();
  expect(reloaded.getEntries).toHaveBeenCalledTimes(mode === "stock" ? 3 : 0);
});

it("refuses an outgoing ask when saved delivery history is unavailable", async () => {
  const wire = controlledBroker(), dir = replayDir();
  vi.spyOn(IntercomClient.prototype, "listSessions").mockResolvedValue([peer]);
  const send = vi.spyOn(IntercomClient.prototype, "send").mockRejectedValue(Error("Ask was sent"));
  const fixture = session([], { dir, history: () => ({ getEntryOrdinal: () => undefined }) });
  await wire.start(fixture);
  const result = await fixture.ask();
  expect(result.details).toMatchObject({ error: true });
  expect(result.content[0].text).toContain("Reopen the session");
  expect(send).not.toHaveBeenCalled();
});

it("drains an off-branch cold receipt committed after startup without a second delivery", async () => {
  const wire = controlledBroker(), dir = replayDir(), bodies: string[] = [];
  const rows: SessionEntry[] = [marker("pending", "intercom_pending", { messageId: "cold-0", sessionId: "own", activationEpoch: "old" }), marker("active", "unrelated")];
  const fixture = session(rows, { dir, history: entries => windowedHistory(() => entries, () => "active", { readBody: row => bodies.push(row.id) }) });
  await wire.start(fixture);
  expect(wire.receipts.map(receipt => receipt.status)).toEqual(["unknown"]);
  wire.ack(wire.receipts[0]);
  bodies.length = 0;
  rows.push(oldReceipt("off-branch", "pending"));
  await fixture.emit("message_end");
  expect(wire.receipts.slice(1)).toMatchObject([{ status: "injected", evidence: { entryId: "off-branch" } }]);
  wire.ack(wire.receipts[1]);
  expect(bodies).toEqual(["off-branch"]);
  await fixture.emit("agent_end");
  wire.offer("cold-0");
  expect(fixture.sendMessage).not.toHaveBeenCalled();
  expect(wire.receipts.slice(2)).toMatchObject([{ status: "injected", evidence: { entryId: "off-branch" } }]);
  expect(fixture.getEntries).not.toHaveBeenCalled();
});

it("reads only appended evidence after a refused delivery on ordinary turns", async () => {
  const wire = controlledBroker(), dir = replayDir(), bodies: string[] = [];
  const noise = (id: string): SessionEntry => ({ ...oldReceipt(id, "active"),
    details: { from: peer, message: oldWork("other"), intercom: { sessionId: "own", activationEpoch: "old" } } });
  const rows: SessionEntry[] = [marker("active", "unrelated"), noise("cold")];
  const fixture = session(rows, { dir, idle: () => false,
    history: entries => windowedHistory(() => entries, () => "active", { readBody: row => bodies.push(row.id) }),
  });
  await wire.start(fixture);
  wire.offer("refused");
  expect(wire.receipts).toMatchObject([{ messageId: "refused", status: "receiver_received" },
    { messageId: "refused", status: "acknowledged" }, { messageId: "refused", status: "not_injected" }]);
  bodies.length = 0;
  for (let i = 0; i < 5; i++) {
    rows.push(noise(`new-${i}`));
    await fixture.emit("message_end");
    await fixture.emit("agent_settled");
  }
  expect(bodies).toEqual(["new-0", "new-1", "new-2", "new-3", "new-4"]);
  expect(fixture.sendMessage).not.toHaveBeenCalled();
  expect(fixture.getEntries).not.toHaveBeenCalled();
});

it("rebuilds evidence when the saved physical tail changes", async () => {
  const wire = controlledBroker(), dir = replayDir(), bodies: string[] = [];
  const rows: SessionEntry[] = [marker("pending", "intercom_pending", { messageId: "cold-0", sessionId: "own", activationEpoch: "old" }), marker("active", "unrelated")];
  const fixture = session(rows, { dir, history: entries => windowedHistory(() => entries, () => "active", { readBody: row => bodies.push(row.id) }) });
  await wire.start(fixture);
  expect(wire.receipts.map(receipt => receipt.status)).toEqual(["unknown"]);
  await fixture.emit("message_end");
  bodies.length = 0;
  rows[1] = oldReceipt("replacement-proof", "pending");
  await fixture.emit("message_end");
  expect(bodies).toEqual(["replacement-proof"]);
  expect(wire.receipts.at(-1)).toMatchObject({ status: "injected", evidence: { entryId: "replacement-proof" } });
  expect(fixture.sendMessage).not.toHaveBeenCalled();
});

it("uses a complete scan when an incremental evidence read fails", async () => {
  const wire = controlledBroker(), dir = replayDir(), bodies: string[] = [];
  const rows: SessionEntry[] = [marker("pending", "intercom_pending", { messageId: "cold-0", sessionId: "own", activationEpoch: "old" }), marker("active", "unrelated")];
  let failNext = false;
  const fixture = session(rows, { dir, history: entries => windowedHistory(() => entries, () => "active", {
    assertSnapshot() { if (failNext) { failNext = false; throw Error("Incremental snapshot unavailable"); } },
    readBody: row => bodies.push(row.id),
  }) });
  await wire.start(fixture);
  await fixture.emit("message_end");
  bodies.length = 0;
  rows.push(oldReceipt("late-proof", "pending"));
  failNext = true;
  await fixture.emit("message_end");
  expect(bodies).toEqual(["late-proof"]);
  expect(wire.receipts.at(-1)).toMatchObject({ status: "injected", evidence: { entryId: "late-proof" } });
  expect(fixture.sendMessage).not.toHaveBeenCalled();
});

it.each(["entry", "waiter"] as const)("honors newly visible cold evidence before retrying an excluded generation (%s)", async kind => {
  const wire = controlledBroker(), dir = replayDir();
  const owner: SessionEndpoint = { address: { sessionId: "own", scopeId: null }, machineId: "machine", homeEpoch: 1, activationEpoch: "old" };
  const rows = [marker("pending", "intercom_pending", { messageId: "cold-0", sessionId: "own", activationEpoch: "old", owner }), marker("active", "unrelated")];
  const fixture = session(rows, { dir,
    host: request => { request.exclusion = () => ({ excludedGeneration: "old", complete: true }); },
    history: entries => windowedHistory(() => entries, () => "active"),
  });
  await wire.start(fixture);
  expect(wire.receipts).toMatchObject([{ status: "not_injected", evidence: { kind: "absence" } }]);
  wire.ack(wire.receipts[0]);
  rows.push(kind === "entry" ? oldReceipt("late-proof", "pending") : {
    ...marker("late-proof", "intercom_waiter_receipt", { messageId: "cold-0", sessionId: "own", activationEpoch: "old", askId: "ask" }), parentId: "pending",
  });
  wire.offer("cold-0");
  expect(wire.receipts.slice(1)).toMatchObject([{
    status: kind === "entry" ? "injected" : "matched_waiter", evidence: { kind, entryId: "late-proof" },
  }]);
  expect(fixture.sendMessage).not.toHaveBeenCalled();
  expect(fixture.getEntries).not.toHaveBeenCalled();
});

it.each(["startup", "redelivery"])("reports a cold read failure as unknown instead of injecting work (%s)", async phase => {
  const wire = controlledBroker(), dir = replayDir();
  const pendingOwner: SessionEndpoint = { address: { sessionId: "own", scopeId: null }, machineId: "machine", homeEpoch: 1, activationEpoch: "old" };
  const rows = [marker("pending", "intercom_pending", { messageId: "cold-0", sessionId: "own", activationEpoch: "old", owner: pendingOwner }), marker("active", "unrelated")];
  let unreadable = phase === "startup";
  const fixture = session(rows, { dir,
    host: request => { request.exclusion = () => ({ excludedGeneration: "old", complete: true }); },
    history: entries => windowedHistory(() => entries, () => "active", { assertSnapshot() { if (unreadable) throw Error("Cold history unavailable"); } }),
  });
  await wire.start(fixture);
  if (phase === "redelivery") {
    expect(wire.receipts).toMatchObject([{ status: "not_injected", evidence: { kind: "absence" } }]);
    wire.ack(wire.receipts[0]);
  }
  wire.receipts.length = 0;
  unreadable = true;
  wire.offer("cold-0");
  await fixture.emit("agent_end");
  expect(wire.receipts).toMatchObject([{ messageId: "cold-0", status: "unknown" }]);
  expect(wire.receipts[0].evidence).toBeUndefined();
  expect(fixture.sendMessage).not.toHaveBeenCalled();
  expect(fixture.getEntries).not.toHaveBeenCalled();
});

it("acknowledges restored receipts once and never replays them after reconnect or reload", async () => {
  root = mkdtempSync(join(testTmpDir(), "replay-"));
  const clock = join(root, "clock"), preload = join(root, "clock.mjs"), start = Date.now();
  writeFileSync(clock, String(start));
  writeFileSync(preload, `import { readFileSync } from 'node:fs'; Date.now = () => Number(readFileSync(${JSON.stringify(clock)}, 'utf8'));`);
  broker = startTestBroker(process.execPath, ["--import", preload, "dist/intercom/broker.mjs"], { env: testBrokerEnv(), stdio: ["ignore", "pipe", "pipe"] });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("broker startup timeout")), 3000);
    broker!.once("exit", code => { clearTimeout(timer); reject(new Error(`broker exit ${code}`)); });
    broker!.stdout!.on("data", chunk => { if (String(chunk).includes("Intercom broker started")) { clearTimeout(timer); resolve(); } });
  });

  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(start);
  const entries = [...history(150, "unseen", false), ...history(150, "seen", true), ...history(60, "done", true, true)];
  const connections: IntercomClient[] = [], sends: Array<{ messageId: string; status: string }> = [], connected = new EventEmitter();
  const connect = IntercomClient.prototype.connect, send = IntercomClient.prototype.sendMessageReceipt;
  vi.spyOn(IntercomClient.prototype, "connect").mockImplementation(function (this: IntercomClient, ...args) {
    connections.push(this);
    const result = connect.apply(this, args);
    void result.then(() => connected.emit("connected", this), () => {});
    return result;
  });
  vi.spyOn(IntercomClient.prototype, "sendMessageReceipt").mockImplementation(function (this: IntercomClient, receipt) {
    sends.push({ messageId: receipt.messageId, status: receipt.status });
    send.call(this, receipt);
  });
  const nextConnection = () => new Promise<IntercomClient>(resolve => connected.once("connected", resolve));
  const acks = () => entries.filter(entry => entry.customType === "intercom_receipt_ack" && !String(entry.data.messageId).startsWith("done-"));
  const expected = [
    ...Array.from({ length: 150 }, (_, i) => `unseen-${i}:unknown`),
    ...Array.from({ length: 150 }, (_, i) => `seen-${i}:injected`),
  ].sort();

  const first = session(entries), started = nextConnection();
  await first.start();
  await vi.advanceTimersByTimeAsync(0);
  const initial = await started;
  await initial.listSessions();
  for (let tick = 1; tick <= 15; tick++) {
    writeFileSync(clock, String(start + tick * 250));
    await vi.advanceTimersByTimeAsync(250);
    await initial.listSessions();
  }
  expect(first.connected()).toBe(true);
  expect(connections).toHaveLength(1);
  expect(acks()).toHaveLength(300);
  expect(new Set(acks().map(entry => `${entry.data.messageId}:${entry.data.status}`)).size).toBe(300);
  expect(acks().map(entry => `${entry.data.messageId}:${entry.data.status}`).sort()).toEqual(expected);
  expect(sends.filter(receipt => receipt.messageId.startsWith("done-"))).toEqual([]);
  expect(new Set(sends.map(receipt => `${receipt.messageId}:${receipt.status}`)).size).toBe(300);
  expect(sends.map(receipt => `${receipt.messageId}:${receipt.status}`).sort()).toEqual(expected);

  sends.length = 0;
  const disconnected = new Promise<void>(resolve => initial.once("disconnected", resolve));
  const replacement = new IntercomClient();
  replacement.on("error", () => {});
  await replacement.connect({ cwd: process.cwd(), model: "fixture", pid: process.pid, startedAt: 1, lastActivity: 1 }, "own");
  await replacement.disconnect();
  await disconnected;
  const reconnected = nextConnection();
  writeFileSync(clock, String(start + 4750));
  await vi.advanceTimersByTimeAsync(1000);
  const afterReconnect = await reconnected;
  await afterReconnect.listSessions();
  expect(first.connected()).toBe(true);
  expect(connections).toHaveLength(3);
  expect(sends).toEqual([]);
  expect(acks()).toHaveLength(300);

  await first.shutdown();
  const reloaded = session(entries), restarted = nextConnection();
  await reloaded.start();
  await vi.advanceTimersByTimeAsync(0);
  const afterReload = await restarted;
  await afterReload.listSessions();
  expect(reloaded.connected()).toBe(true);
  expect(connections).toHaveLength(4);
  expect(sends).toEqual([]);
  expect(acks()).toHaveLength(300);
}, 5000);
