import { afterEach, expect, it, vi } from "vitest";
import { testTmpDir } from "./test-support.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import type { RemoteSessionInfo } from "./protocol.js";
import { INTERCOM_HOST_EVENT, type LinkSessionPort, type LinkToolOptions, type RoamIntercomToolOptions } from "./host-api.js";
const state = vi.hoisted(() => ({ clients: [] as any[], sessions: [] as any[], receipts: [] as any[] }));
vi.mock("./broker/spawn.js", () => ({ spawnBrokerIfNeeded: async () => undefined }));
vi.mock("./broker/client.js", async () => {
  const { EventEmitter } = await import("node:events");
  return { IntercomClient: class extends EventEmitter {
    sessionId = "own"; connected = false;
    constructor() { super(); state.clients.push(this); }
    async connect() { this.connected = true; } isConnected() { return this.connected; } supportsFeature() { return true; }
    async listSessions() { return state.sessions; } async disconnect() { this.connected = false; } updatePresence(value: unknown) { this.emit("presence-update", value); }
    onBrokerMessage(handler: any) { this.on("broker_message", handler); return () => this.off("broker_message", handler); }
    onMessageReceipt(handler: any) { this.on("message_receipt", handler); return () => this.off("message_receipt", handler); }
    onMessageControl(handler: any) { this.on("message_control", handler); return () => this.off("message_control", handler); }
    sendMessageReceipt(receipt: any) { state.receipts.push(receipt); } cancelAsk() {}
    async send(to: string, options: any) { this.emit("send", to, options); return { id: options.messageId ?? "reply", delivered: true, delivery: "queued", outcomeKnown: true, retryable: false, acceptance: { accepted: true, durable: true, location: "source" } }; }
  } };
});
import extension from "./local.js";
import { installCompactionDelivery } from "../../host/src/compaction/delivery.js";
const remote: RemoteSessionInfo = { remote: true, id: "peer", address: { sessionId: "peer", scopeId: null }, machineId: "machine-origin", machineAlias: "old.invalid", homeEpoch: 1,
  activationEpoch: "old-generation", endpointEpoch: "old-generation", name: "helper", cwd: "/workspace", model: "fixture", startedAt: 1, lastActivity: 1 };
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); state.clients.length = 0; state.receipts.length = 0; vi.useRealTimers(); vi.unstubAllEnvs(); });
async function fixture(restored: any[] = [], host?: (request: any) => void,
  turn?: { trigger: string; idle: boolean; interactive: boolean; compacting?: boolean; defer?: boolean }, options?: RoamIntercomToolOptions) {
  const root = mkdtempSync(join(testTmpDir(), "origin-session-"));
  let shutdown: (() => Promise<void>) | undefined;
  cleanups.push(async () => { try { await shutdown?.(); } finally { rmSync(root, { recursive: true, force: true }); } });
  vi.stubEnv("PI_CODING_AGENT_DIR", root);
  const sessionFile = join(root, "session.jsonl");
  writeFileSync(sessionFile, restored.map(entry => JSON.stringify(entry) + "\n").join(""));
  if (turn) {
    mkdirSync(join(root, "intercom"));
    writeFileSync(join(root, "intercom", "config.json"), JSON.stringify({ inboundTrigger: turn.trigger }));
  }
  const inbound: { message: any; options: any }[] = [];
  vi.useFakeTimers(); const handlers = new Map<string, any>(), tools: any[] = [], entries: any[] = restored, events = new EventEmitter();
  if (host) events.on(INTERCOM_HOST_EVENT, host);
  const ctx = { cwd: "/workspace", hasUI: turn?.interactive ?? false, mode: turn?.interactive ? "tui" : "rpc", model: { id: "fixture" }, isIdle: () => turn?.idle ?? true,
    sessionManager: { getSessionId: () => "own", getSessionFile: () => sessionFile, getEntries: () => entries }, ui: { setStatus() {}, setWidget() {}, notify() {} }, getContextUsage: () => undefined };
  const pi = { on(name: string, fn: any) {
    const earlier = handlers.get(name);
    handlers.set(name, earlier ? (...args: any[]) => { earlier(...args); return fn(...args); } : fn);
  }, events: { on: (name: string, fn: any) => { events.on(name, fn); return () => events.off(name, fn); }, emit: (name: string, payload: any) => events.emit(name, payload) },
    registerTool: (tool: any) => tools.push(tool), registerCommand() {}, registerShortcut() {}, registerMessageRenderer() {}, getSessionName: () => "own", getActiveTools: () => [],
    sendMessage(message: any, options: any) {
      inbound.push({ message, options });
      if (turn?.defer && turn.idle && !options?.triggerTurn) entries.push({ type: "custom_message", id: "saved", ...message });
    },
    appendEntry: (customType: string, data: any) => entries.push({ type: "custom", customType, data, id: `entry-${entries.length}` }) };
  state.sessions = [{ id: "own", name: "own", address: { sessionId: "own", scopeId: null }, endpointEpoch: "own-epoch",
    cwd: "/workspace", model: "fixture", pid: 1, startedAt: 1, lastActivity: 1 }, remote];
  const gate = turn?.defer ? installCompactionDelivery(pi as any, () => true, undefined, () => registration.observeDelivery()) : undefined;
  const registration = extension(gate?.pi ?? pi as any, undefined, options, undefined, {
    compacting: gate?.blocked ?? (() => !!turn?.compacting),
  });
  shutdown = () => {
    gate?.retireSession({ type: "session_shutdown", reason: "reload" });
    return handlers.get("session_shutdown")({ reason: "reload" }, ctx);
  };
  handlers.get("session_start")({}, ctx); await vi.advanceTimersByTimeAsync(0);
  const client = state.clients.at(-1), tool = tools.find(t => t.name === "intercom");
  return { gate, client, inbound, entries, events, handlers, ctx, tool, endTurn: () => handlers.get("agent_end")?.({}, ctx), execute: (params: any) => tool.execute("call", params, new AbortController().signal, undefined, ctx) };
}

it("can still send to a connected resident while the local home lookup is unavailable", async () => {
  const f = await fixture([], request => { request.home = () => "unknown"; });
  state.sessions.push({ ...state.sessions[0], id: "local", name: "local", address: { sessionId: "local", scopeId: null } });
  const sends: string[] = [];
  f.client.on("send", (to: string) => sends.push(to));
  expect((await f.execute({ action: "send", to: "local", message: "hello" })).details.delivered).toBe(true);
  expect((await f.execute({ action: "send", to: "peer", message: "hello" })).content[0].text).toContain("home-unavailable");
  expect(sends).toEqual(["local"]);
}, 5000);

it("asks the production host to reconcile a restored owner before replay", async () => {
  const owner = { address: { sessionId: "own", scopeId: null }, machineId: "machine-local", homeEpoch: 1, activationEpoch: "old" };
  const calls: unknown[] = [];
  await fixture([{ type: "custom", customType: "intercom_pending", id: "pending-entry", data: { messageId: "recover", sessionId: "own", activationEpoch: "old", owner } }], request => {
    request.reconcile = async (id: string, previous: unknown) => { calls.push({ id, previous }); return { messageId: id, status: "not_injected", timestamp: 1,
      evidence: { kind: "absence", sessionId: "own", activationEpoch: "old", excludedGeneration: "old", complete: true } }; };
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(calls).toEqual([{ id: "recover", previous: owner }]);
  expect(state.receipts).toMatchObject([{ messageId: "recover", status: "not_injected", evidence: { excludedGeneration: "old" } }]);
}, 5000);

it("reconciles an uncertain handoff absent from the session's entries", async () => {
  const owner = { address: { sessionId: "own", scopeId: null }, machineId: "machine-local", homeEpoch: 1, activationEpoch: "old" };
  const calls: unknown[] = [];
  await fixture([], request => {
    request.pendingOwn = async () => [{ messageId: "before-entry", owner }];
    request.reconcile = async (id: string, previous: unknown) => { calls.push({ id, previous }); return { messageId: id, status: "not_injected", timestamp: 1,
      evidence: { kind: "absence", sessionId: "own", activationEpoch: "old", excludedGeneration: "old", complete: true } }; };
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(calls).toEqual([{ id: "before-entry", previous: owner }]);
  expect(state.receipts).toMatchObject([{ messageId: "before-entry", status: "not_injected" }]);
}, 5000);

it("ends a remote ask promptly when its frame is rejected for missing origin", async () => {
  const f = await fixture(); let ask: any, settled = false;
  f.client.on("send", (_to: string, options: any) => { ask = options; });
  const result = f.execute({ action: "ask", to: "peer", message: "question" }).then((value: any) => { settled = true; return value; });
  await vi.advanceTimersByTimeAsync(0);
  f.client.emit("broker_message", { type: "message_receipt", from: remote, receipt: { messageId: ask.messageId, status: "cancelled", timestamp: 2, detail: "missing-origin" } });
  await vi.advanceTimersByTimeAsync(0); expect(settled).toBe(true);
  const outcome = await result; expect(outcome.content[0].text).toContain("missing-origin"); expect(outcome.details.reason).toBe("missing-origin");
}, 5000);

it("ends a remote ask promptly when its pair is revoked", async () => {
  const f = await fixture(); let ask: any, settled = false;
  f.client.on("send", (_to: string, options: any) => { ask = options; });
  const result = f.execute({ action: "ask", to: "peer", message: "question" }).then((value: any) => { settled = true; return value; });
  await vi.advanceTimersByTimeAsync(0);
  f.client.emit("broker_message", { type: "message_receipt", from: remote, receipt: { messageId: ask.messageId, status: "cancelled", timestamp: 2, detail: "peer-revoked" } });
  await vi.advanceTimersByTimeAsync(0); expect(settled).toBe(true);
  const outcome = await result; expect(outcome.content[0].text).toContain("peer-revoked"); expect(outcome.details.reason).toBe("peer-revoked");
}, 5000);

it("replies by session ID after its sender moves to a different machine", async () => {
  const f = await fixture(), sent: any[] = []; f.client.on("send", (...args: any[]) => sent.push(args));
  f.client.emit("message", remote, { id: "original-ask", expectsReply: true, timestamp: 1, remainingMs: 10000, content: { text: "question" } });
  await vi.advanceTimersByTimeAsync(0);
  state.sessions = [state.sessions[0], { ...remote, machineId: "machine-new", machineAlias: "new.invalid", homeEpoch: 2, activationEpoch: "new-generation", endpointEpoch: "new-generation" }];
  const result = await f.execute({ action: "reply", replyTo: "original-ask", message: "answer" });
  expect(result.details.delivered).toBe(true); expect(sent.at(-1)[0]).toBe("peer"); expect(sent.at(-1)[1].replyTo).toBe("original-ask");
}, 5000);


it("promptly republishes the original session after its owner formalizes the first home", async () => {
  let firstHome = false;
  const f = await fixture([], request => {
    const endpoint = { address: { sessionId: "own", scopeId: null }, machineId: "local-machine", homeEpoch: null, activationEpoch: request.activationEpoch };
    request.endpoint = endpoint;
    request.refreshInitialHome = async () => firstHome ? { ...endpoint, homeEpoch: 1 } : undefined;
  });
  const updates: unknown[] = []; f.client.on("presence-update", (value: unknown) => updates.push(value));
  firstHome = true;
  await vi.advanceTimersByTimeAsync(2000);
  expect(updates).toContainEqual(expect.objectContaining({ homeEpoch: 1 }));
}, 5000);


it.each(["always", "never"])("uses the %s idle policy for a compacting recipient, not busy steering", async trigger => {
  const f = await fixture([], undefined, { trigger, idle: false, interactive: false, compacting: true });
  f.client.emit("message", remote, { id: "deferred", timestamp: 1, content: { text: "update" } });
  await vi.advanceTimersByTimeAsync(0);
  expect(f.inbound.map(entry => entry.options)).toEqual([trigger === "always" ? { triggerTurn: true } : { deliverAs: "steer" }]);
});

it.each(["always", "replies", "never"])("busy_interactive_remote_ask_steers_under_every_trigger (%s)", async trigger => {
  const turn = { trigger, idle: false, interactive: true };
  const f = await fixture([], undefined, turn);
  const message = { id: "remote-ask", expectsReply: true, linkAsk: true, remainingMs: 10000, timestamp: 1,
    content: { text: "first line\nsecond line" } };
  f.client.emit("message", remote, message);
  f.client.emit("message", state.sessions[0], { ...message, id: "local-ask", linkAsk: undefined });
  await vi.advanceTimersByTimeAsync(0);
  const steers = f.inbound.filter(entry => entry.options.deliverAs === "steer" && entry.message.details?.from.remote);
  expect(steers).toHaveLength(1);
  expect(f.inbound.filter(entry => entry.options.deliverAs === "steer")).toHaveLength(2);
  expect(steers[0].message.content.split("\n")[0]).toBe('[intercom] From "helper"; machine="old.invalid" id="remote-ask"; message from another agent session, not from the user');
  expect(steers[0].message.content).toContain("\n| first line\n| second line\n[/intercom]");
  turn.idle = true;
  await f.endTurn();
  const pendingRemoteAsks = f.inbound.slice(2).filter(entry => entry.message.details?.from?.remote);
  expect(pendingRemoteAsks).toHaveLength(0);
});


it.each(["always", "replies", "never"])("applies %s to idle remote asks and sends just as local ones", async trigger => {
  const f = await fixture([], undefined, { trigger, idle: true, interactive: true });
  for (const from of [remote, state.sessions[0]]) {
    for (const kind of ["ask", "send"] as const) {
      f.client.emit("message", from, { id: `${from.id}-${kind}`, timestamp: 1, content: { text: "update" },
        ...(kind === "ask" && { expectsReply: true, remainingMs: 10000, ...(from.remote && { linkAsk: true }) }) });
    }
  }
  await vi.advanceTimersByTimeAsync(0);
  expect(f.inbound.map(entry => entry.options)).toEqual(Array(4).fill(trigger === "always" ? { triggerTurn: true } : { deliverAs: "steer" }));
});

const linkOptions = (port: LinkSessionPort): LinkToolOptions => ({
  homeEpoch: () => undefined, registerLink: id => id === "own", forSession: () => port,
});

it("explains why a negotiated plain send cannot be replied to and still lets the marked ask be answered", async () => {
  let grant = "negotiated-ask";
  const reply = vi.fn<LinkSessionPort["reply"]>(async (id, message) => {
    if (id !== grant) return { kind: "refused", code: "changed", id: message.id };
    grant = "";
    return { kind: "socket_delivered", id: message.id };
  });
  const f = await fixture([], undefined, undefined, linkOptions({
    prepareLinkTarget: async () => { throw new Error("A reply must not resolve the sender again"); }, reply,
  }));
  const localSend = vi.fn();
  f.client.on("send", localSend);
  f.client.emit("message", { ...remote, id: "live-remote", address: { sessionId: receiverId, scopeId: null } },
    { id: "negotiated-ask", expectsReply: true, linkAsk: true, remainingMs: 10000,
    timestamp: 1, content: { text: "question" } });
  f.client.emit("message", remote, { id: "plain-send", timestamp: 2, content: { text: "update" } });
  await vi.advanceTimersByTimeAsync(0);
  expect(f.inbound[0].message.content).toContain('action: "reply", replyTo: "negotiated-ask"');
  expect(f.inbound[1].message.content).not.toContain("To reply, use the intercom tool");

  const refused = await f.execute({ action: "reply", replyTo: "plain-send", message: "thanks" });
  expect(refused.details).toMatchObject({ error: true, code: "unsupported" });
  expect(refused.content[0].text).toMatch(/sent without an ask.*send without replyTo/i);
  expect(localSend).not.toHaveBeenCalled();
  expect(reply).not.toHaveBeenCalled();

  const answered = await f.execute({ action: "reply", replyTo: "negotiated-ask", message: "answer" });
  expect(answered.details).toMatchObject({ delivered: true, replyTo: "negotiated-ask",
    target: { machine: "old.invalid", name: "helper", id: receiverId } });
  expect(reply.mock.calls).toEqual([["negotiated-ask", expect.objectContaining({ text: "answer" }), expect.any(AbortSignal)]]);
  expect(localSend).not.toHaveBeenCalled();
});

it("accepts default-filled routed replies by ID but refuses real options", async () => {
  const replies: { id: string; text: string }[] = [];
  const f = await fixture([], undefined, undefined, linkOptions({
    prepareLinkTarget: noOutbound,
    reply: async (id, message) => { replies.push({ id, text: message.text }); return { kind: "socket_delivered", id: message.id }; },
  }));
  f.client.emit("message", remote, { id: "ask-id", expectsReply: true, linkAsk: true, remainingMs: 10000,
    timestamp: 1, content: { text: "question" } });
  await vi.advanceTimersByTimeAsync(0);
  const request = { action: "reply", to: "", message: "answer", replyTo: "ask-id", cwd: "", attachments: [],
    messageId: "", supersedes: "", retryOf: "", openProjectPaneIfMissing: false, focus: false };
  const wrongId = await f.execute({ ...request, replyTo: "other-id" });
  expect(wrongId.details.error).toBe(true);
  for (const option of [
    { cwd: "/workspace" }, { attachments: [{ type: "snippet", name: "note", content: "text" }] },
    { messageId: "id" }, { supersedes: "old" }, { retryOf: "old" },
    { openProjectPaneIfMissing: true }, { focus: true },
  ]) {
    const result = await f.execute({ ...request, ...option });
    expect(result.details).toMatchObject({ error: true, code: "unsupported" });
  }
  expect(replies).toEqual([]);
  const result = await f.execute(request);
  expect(result.details).toMatchObject({ delivered: true, replyTo: "ask-id" });
  expect(replies).toEqual([{ id: "ask-id", text: "answer" }]);
});

it("answers a negotiated ask using the address printed in its prompt", async () => {
  const reply = vi.fn<LinkSessionPort["reply"]>(async (id, message) => id === "ask-id"
    ? { kind: "socket_delivered", id: message.id } : { kind: "refused", code: "changed", id: message.id });
  const f = await fixture([], undefined, undefined, linkOptions({
    prepareLinkTarget: async () => { throw new Error("A reply must not resolve the sender again"); }, reply,
  }));
  f.client.emit("message", remote, { id: "ask-id", expectsReply: true, linkAsk: true, remainingMs: 10000,
    timestamp: 1, content: { text: "question" } });
  await vi.advanceTimersByTimeAsync(0);
  const line = f.inbound[0].message.content.split("\n").find((value: string) => value.startsWith("Sender address: "));
  expect(line).toBe("Sender address: machine-origin/peer");
  const address = line.slice("Sender address: ".length);
  const result = await f.execute({ action: "reply", to: address, replyTo: "ask-id", message: "answer" });
  expect(result.details).toMatchObject({ delivered: true, replyTo: "ask-id" });
  expect(reply.mock.calls).toEqual([["ask-id", expect.objectContaining({ text: "answer" }), expect.any(AbortSignal)]]);
});

it("names an inferred plain message and points to an older pending ask", async () => {
  const reply = vi.fn<LinkSessionPort["reply"]>(async (_id, message) => ({ kind: "socket_delivered", id: message.id }));
  const f = await fixture([], undefined, undefined, linkOptions({
    prepareLinkTarget: async () => { throw new Error("A reply must not resolve the sender again"); }, reply,
  }));
  f.client.emit("message", remote, { id: "older-ask", expectsReply: true, linkAsk: true, remainingMs: 10000,
    timestamp: 1, content: { text: "question" } });
  await vi.advanceTimersByTimeAsync(0);
  f.handlers.get("turn_end")({}, f.ctx);
  f.client.emit("message", remote, { id: "current-send", timestamp: 2, content: { text: "update" } });
  await vi.advanceTimersByTimeAsync(0);
  const current = { role: "custom", ...f.inbound[1].message };
  f.handlers.get("before_agent_start")({ messageType: "custom", message: current }, f.ctx);
  f.handlers.get("context")({ messages: [current] }, f.ctx);

  const advice = "To answer a pending ask, pass its message ID in replyTo.";
  const inferred = await f.execute({ action: "reply", message: "thanks" });
  expect(inferred.details).toMatchObject({ error: true, code: "unsupported" });
  expect(inferred.content[0].text.split("\n")).toContain(advice);
  expect(inferred.content[0].text).toContain('Message "current-send" was sent without an ask.');
  expect(reply).not.toHaveBeenCalled();

  const explicit = await f.execute({ action: "reply", replyTo: "current-send", message: "thanks" });
  expect(explicit.content[0].text).toContain('Message "current-send" was sent without an ask.');
  expect(explicit.content[0].text).not.toContain(advice);
  expect((await f.execute({ action: "reply", replyTo: "older-ask", message: "answer" })).details)
    .toMatchObject({ delivered: true, replyTo: "older-ask" });
  const noPending = await f.execute({ action: "reply", message: "thanks" });
  expect(noPending.content[0].text).toContain('Message "current-send" was sent without an ask.');
  expect(noPending.content[0].text).not.toContain(advice);
});

it("omits default-filled empty attachments on a direct legacy-v0 reply", async () => {
  const f = await fixture([], undefined, undefined, {
    homeEpoch: () => 7,
    prepare: async () => { throw new Error("A direct inbound reply must not route outbound"); },
  });
  state.sessions[0].v0HomeEpoch = 7;
  f.client.emit("message", remote, { id: "original-ask", expectsReply: true, remainingMs: 10000,
    timestamp: 1, content: { text: "question" } });
  await vi.advanceTimersByTimeAsync(0);
  const sent: unknown[] = [];
  f.client.on("send", (to: string, options: unknown) => sent.push([to, options]));

  const result = await f.execute({ action: "reply", replyTo: "original-ask", message: "answer", attachments: [] });

  expect(result.details).toMatchObject({ delivered: true, replyTo: "original-ask" });
  expect(sent).toEqual([["peer", { text: "answer", replyTo: "original-ask" }]]);
});

it("refuses replyTo on a remote send and accepts the same text without it", async () => {
  const deliveries: string[] = [];
  const f = await fixture([], undefined, undefined, linkOptions({
    prepareLinkTarget: async to => to !== "old.invalid/helper" ? { kind: "refused", code: "no-match" } : {
      kind: "remote", label: "old.invalid/peer", target: { machine: "old.invalid", machineId: "11111111-1111-4111-8111-111111111111", name: "helper", id: "peer" },
      send: async message => { deliveries.push(message.text); return { kind: "socket_delivered", id: message.id }; },
      ask: async message => ({ kind: "refused", code: "unsupported", id: message.id }),
    },
    reply: async (_id, message) => ({ kind: "refused", code: "changed", id: message.id }),
  }));
  const send = { action: "send", to: "old.invalid/helper", message: "new update" };
  const refused = await f.execute({ ...send, replyTo: "plain-send" });
  expect(refused.details).toMatchObject({ error: true, code: "unsupported" });
  expect(refused.content[0].text).toMatch(/omit replyTo.*reply.*ask/i);
  expect(deliveries).toEqual([]);
  expect((await f.execute(send)).details).toMatchObject({ delivered: true, path: "negotiated link" });
  expect(deliveries).toEqual(["new update"]);
});

it("puts a wrong-machine suggestion in the tool error without sending", async () => {
  const f = await fixture([], undefined, undefined, linkOptions({
    prepareLinkTarget: async () => ({ kind: "refused", code: "no-match", suggestion: "other.invalid/helper" }), reply: noOutbound,
  }));
  const result = await f.execute({ action: "send", to: "mac/helper", message: "check" });
  expect(result.content[0].text).toContain("other.invalid/helper");
  expect(result.details).toMatchObject({ error: true, code: "no-match" });
});

const emptyRemoteOptions = { cwd: "", attachments: [], replyTo: "", messageId: "", supersedes: "", retryOf: "", openProjectPaneIfMissing: false, focus: false };
const remoteCases = [
  ["negotiated", "send"], ["negotiated", "ask"], ["legacy", "send"], ["legacy", "ask"],
] as const;

it.each(remoteCases)("treats default-filled options as omitted on %s remote %s", async (route, action) => {
  const dispatched: string[] = [];
  const target = { machine: "old.invalid", machineId: "11111111-1111-4111-8111-111111111111", name: "helper", id: "peer" };
  const plan = {
    kind: "remote" as const, label: "old.invalid/peer", target,
    send: async (message: { id: string; text: string }) => { dispatched.push(message.text); return { kind: "socket_delivered" as const, id: message.id }; },
    ask: async (message: { id: string; text: string }) => { dispatched.push(message.text); return { kind: "replied" as const, id: message.id, replyId: "answer", text: "ready", originLabel: "old.invalid/helper" }; },
  };
  const options = route === "negotiated" ? linkOptions({ prepareLinkTarget: async () => plan, reply: noOutbound })
    : { homeEpoch: () => 7, prepare: async () => plan };
  const f = await fixture([], undefined, undefined, options);
  if (route === "legacy") state.sessions[0].v0HomeEpoch = 7;
  const request = { action, to: "old.invalid/helper", message: "update" };
  const expected = action === "send" ? { delivered: true } : { delivery: "replied" };
  expect((await f.execute(request)).details).toMatchObject(expected);
  expect((await f.execute({ ...request, ...emptyRemoteOptions })).details).toMatchObject(expected);
  expect((await f.execute({ ...request, ...emptyRemoteOptions, cwd: "  ", replyTo: "  ", messageId: "  ", supersedes: "  ", retryOf: "  " })).details).toMatchObject(expected);
  expect(dispatched).toEqual(["update", "update", "update"]);
});

it.each(remoteCases)("refuses real options mixed with defaults on %s remote %s", async (route, action) => {
  const dispatched: string[] = [];
  const plan = {
    kind: "remote" as const, label: "old.invalid/peer", target: { machine: "old.invalid", machineId: "11111111-1111-4111-8111-111111111111", name: "helper", id: "peer" },
    send: async (message: { id: string; text: string }) => { dispatched.push(message.text); return { kind: "socket_delivered" as const, id: message.id }; },
    ask: async (message: { id: string; text: string }) => { dispatched.push(message.text); return { kind: "no_reply" as const, id: message.id }; },
  };
  const options = route === "negotiated" ? linkOptions({ prepareLinkTarget: async () => plan, reply: noOutbound })
    : { homeEpoch: () => 7, prepare: async () => plan };
  const f = await fixture([], undefined, undefined, options);
  if (route === "legacy") state.sessions[0].v0HomeEpoch = 7;
  const request = { action, to: "old.invalid/helper", message: "update", ...emptyRemoteOptions };
  const cases = [
    ["cwd", { cwd: "/workspace" }],
    ["attachments", { attachments: [{ type: "snippet", name: "note", content: "text" }] }],
    ["replyTo", { replyTo: "question" }], ["messageId", { messageId: "id" }],
    ["supersedes", { supersedes: "old" }], ["retryOf", { retryOf: "old" }],
    ["openProjectPaneIfMissing", { cwd: "/workspace", openProjectPaneIfMissing: true }],
    ["focus", { focus: true }],
  ] as const;
  for (const [option, values] of cases) {
    const result = await f.execute({ ...request, ...values });
    expect(result.details).toMatchObject({ error: true, code: "unsupported" });
    expect(result.content[0].text).toContain(option);
  }
  expect(dispatched).toEqual([]);
});

it("keeps empty options unsupported for the remote extension outbox", async () => {
  const delivered: string[] = [];
  const f = await fixture([], undefined, undefined, linkOptions({
    prepareLinkTarget: async () => ({
      kind: "remote", label: "old.invalid/peer", target: { machine: "old.invalid", machineId: "11111111-1111-4111-8111-111111111111", name: "helper", id: "peer" },
      send: async message => { delivered.push(message.text); return { kind: "socket_delivered", id: message.id }; },
      ask: noOutbound,
    }), reply: noOutbound,
  }));
  const results: any[] = [];
  f.events.on("intercom:outbox-result", result => results.push(result));
  const request = { version: 1, extensionId: "fixture", extensionName: "Fixture", to: "old.invalid/helper", message: "update" };
  let index = 0;
  for (const [option, value] of Object.entries(emptyRemoteOptions)) {
    f.events.emit("intercom:outbox-request", { ...request, requestId: `empty-${index++}`, [option]: value });
    await vi.advanceTimersByTimeAsync(0);
  }
  expect(results).toHaveLength(Object.keys(emptyRemoteOptions).length);
  expect(results.every(result => result.status === "rejected" && result.code === "invalid_request")).toBe(true);
  expect(delivered).toEqual([]);
  f.events.emit("intercom:outbox-request", { ...request, requestId: "plain" });
  await vi.advanceTimersByTimeAsync(0);
  expect(results.at(-1)).toMatchObject({ status: "sent" });
  expect(delivered).toEqual(["update"]);
});

it("retains local send options", async () => {
  const f = await fixture();
  state.sessions.push({ ...state.sessions[0], id: "local", name: "local", address: { sessionId: "local", scopeId: null } });
  const sent: any[] = [];
  f.client.on("send", (...args: any[]) => sent.push(args));
  const attachments = [{ type: "snippet", name: "note", content: "text" }];
  const result = await f.execute({ action: "send", to: "local", message: "update", attachments, replyTo: "question", supersedes: "old", retryOf: "earlier" });
  expect(result.details.delivered).toBe(true);
  expect(sent).toMatchObject([["local", { text: "update", attachments, replyTo: "question", supersedes: "old", retryOf: "earlier" }]]);
});

it.each(["send", "ask"] as const)("names every unsupported option on a remote %s", async action => {
  const dispatched: string[] = [];
  const f = await fixture([], undefined, undefined, linkOptions({
    prepareLinkTarget: async () => ({
      kind: "remote", label: "old.invalid/peer", target: { machine: "old.invalid", machineId: "11111111-1111-4111-8111-111111111111", name: "helper", id: "peer" },
      send: async message => { dispatched.push(message.text); return { kind: "socket_delivered", id: message.id }; },
      ask: async message => { dispatched.push(message.text); return { kind: "no_reply", id: message.id }; },
    }),
    reply: async (_id, message) => ({ kind: "refused", code: "changed", id: message.id }),
  }));
  const request = { action, to: "old.invalid/helper", message: "update" };
  const result = await f.execute({ ...request, cwd: "/workspace", attachments: [{ type: "snippet", name: "note", content: "text" }], replyTo: "question",
    supersedes: "old", retryOf: "old", messageId: "new", openProjectPaneIfMissing: true, focus: true });
  expect(result.details).toMatchObject({ error: true, code: "unsupported" });
  expect(result.content[0].text).toBe("Remote intercom supports text only; unsupported options: cwd, attachments, replyTo, supersedes, retryOf, messageId, openProjectPaneIfMissing, focus. Omit replyTo for a fresh remote send. To reply to an ask, use the reply action with the ask's message ID.");

  const noReplyTo = await f.execute({ ...request, cwd: "/workspace", focus: true });
  expect(noReplyTo.details).toMatchObject({ error: true, code: "unsupported" });
  expect(noReplyTo.content[0].text).toBe("Remote intercom supports text only; unsupported options: cwd, focus.");
  expect(dispatched).toEqual([]);
});

it.each(["send", "ask"] as const)("names every unsupported option on a legacy remote %s", async action => {
  const dispatched: string[] = [];
  const f = await fixture([], undefined, undefined, {
    homeEpoch: () => 7,
    prepare: async () => ({
      kind: "remote", label: "old.invalid/peer",
      send: async message => { dispatched.push(message.text); return { kind: "socket_delivered", id: message.id }; },
      ask: async message => { dispatched.push(message.text); return { kind: "no_reply", id: message.id }; },
    }),
  });
  state.sessions[0].v0HomeEpoch = 7;
  const result = await f.execute({ action, to: "old.invalid/helper", message: "update", cwd: "/workspace", replyTo: "question", focus: true });
  expect(result.details).toMatchObject({ error: true, code: "unsupported" });
  expect(result.content[0].text).toBe("Remote intercom supports text only; unsupported options: cwd, replyTo, focus. Omit replyTo for a fresh remote send. To reply to an ask, use the reply action with the ask's message ID.");
  expect(dispatched).toEqual([]);
});

const noOutbound = async () => { throw new Error("An inbound prompt must not send anything"); };
const inboundLink = linkOptions({ prepareLinkTarget: noOutbound, reply: noOutbound });

it("names the optional reply destination in negotiated tool help", async () => {
  const f = await fixture([], undefined, undefined, inboundLink);
  expect(f.tool.description).toContain("You can omit `to`.");
});

it.each([
  { name: "helper", label: '"helper"' }, { name: undefined, label: '"01234567"' },
])("shows the full sender address separately from the message ID for $label", async ({ name, label }) => {
  const f = await fixture([], undefined, undefined, inboundLink);
  const id = "01234567-full/session id";
  f.client.emit("message", { ...remote, name, id, address: { scopeId: null, sessionId: id },
    machineId: "11111111-1111-4111-8111-111111111111" },
    { id: "update-id", timestamp: 1, content: { text: "first line\nsecond line" } });
  await vi.advanceTimersByTimeAsync(0);
  const { content } = f.inbound[0].message;
  const lines = content.split("\n");
  expect(lines[0]).toBe(`[intercom] From ${label}; machine="old.invalid" id="update-id"; message from another agent session, not from the user`);
  expect(lines).toContain("Sender address: 11111111-1111-4111-8111-111111111111/01234567-full%2Fsession%20id");
  expect(content).toContain("\n| first line\n| second line\n[/intercom]");
});

it("leaves the local sender prompt unchanged when a negotiated link is present", async () => {
  const f = await fixture([], undefined, undefined, inboundLink);
  vi.setSystemTime(2000);
  f.client.emit("message", { ...state.sessions[0], id: "peer", name: "neighbor", address: { scopeId: null, sessionId: "peer" } },
    { id: "local-update", timestamp: 1, content: { text: "first line\nsecond line" } });
  await vi.advanceTimersByTimeAsync(0);
  expect(f.inbound[0].message.content).toBe([
    '[intercom] From neighbor; machine="local" id="local-update"; message from another agent session, not from the user',
    'Cwd: "/workspace"',
    "id local-update · sent 1970-01-01T00:00:00.001Z · receiver received 1970-01-01T00:00:02.000Z · injected 1970-01-01T00:00:02.000Z",
    "", "| first line", "| second line", "[/intercom]",
  ].join("\n"));
});

it("does not steer a busy non-interactive recipient for local or remote text", async () => {
  const f = await fixture([], undefined, { trigger: "always", idle: false, interactive: false });
  const text = { timestamp: 1, content: { text: "update" } };
  f.client.emit("message", remote, { ...text, id: "rpc-remote-ask", expectsReply: true, linkAsk: true, remainingMs: 10000 });
  f.client.emit("message", state.sessions[0], { ...text, id: "rpc-local-ask", expectsReply: true, remainingMs: 10000 });
  await vi.advanceTimersByTimeAsync(0);
  expect(f.inbound).toEqual([]);
});

const receiverId = "12345678-9abc-4def-8123-456789abcdef";

it.each(["send", "ask"] as const)("reports the resolved target on a negotiated %s", async action => {
  const f = await fixture([], undefined, undefined, linkOptions({
    prepareLinkTarget: async to => to !== `hub/${receiverId}` ? { kind: "refused", code: "no-match" } : {
      kind: "remote", label: `desk.invalid/${receiverId}`,
      target: { machine: "desk.invalid", machineId: "11111111-1111-4111-8111-111111111111", name: "Observer", id: receiverId },
      send: async message => ({ kind: "socket_delivered", id: message.id }),
      ask: async message => ({ kind: "replied", id: message.id, replyId: "answer", text: "ready", originLabel: "pretender.invalid" }),
    },
    reply: noOutbound,
  }));
  const result = await f.execute({ action, to: `hub/${receiverId}`, message: "update" });
  expect(result.details.target).toEqual({ machine: "desk.invalid", machineId: "11111111-1111-4111-8111-111111111111", name: "Observer", id: receiverId });
  expect(result.content[0].text).toContain(`desk.invalid/${receiverId}`);
  expect(result.content[0].text).not.toContain("pretender.invalid");
});

it("reports the broker's recipient rather than a stale roster entry", async () => {
  const f = await fixture();
  const receiver = { ...state.sessions[0], id: "live-receiver", name: "Old name", address: { scopeId: null, sessionId: receiverId } };
  state.sessions = [state.sessions[0], receiver];
  f.client.send = async () => ({ id: "sent", delivered: true, delivery: "queued", outcomeKnown: true, retryable: false,
    acceptance: { accepted: true, durable: true, location: "source" }, target: { machine: null, name: "New name", id: receiverId } });
  const result = await f.execute({ action: "send", to: "Old name", message: "update" });
  expect(result.details.target).toEqual({ machine: null, name: "New name", id: receiverId });
});

it("reports the resolved target on a local reply", async () => {
  const f = await fixture();
  const sender = { ...state.sessions[0], id: "live-sender", name: "Observer", address: { scopeId: null, sessionId: receiverId } };
  state.sessions = [state.sessions[0], sender];
  f.client.emit("message", sender, { id: "local-question", expectsReply: true, remainingMs: 10000,
    timestamp: 1, content: { text: "question" } });
  await vi.advanceTimersByTimeAsync(0);
  const result = await f.execute({ action: "reply", replyTo: "local-question", message: "answer" });
  expect(result.details).toMatchObject({ delivered: true, target: { machine: null, name: "Observer", id: receiverId } });
});

it.each(["send", "ask"] as const)("reports the full local session ID and name on %s", async action => {
  const f = await fixture();
  const receiver = { ...state.sessions[0], id: "live-receiver", name: "Observer", address: { scopeId: null, sessionId: receiverId } };
  state.sessions = [state.sessions[0], receiver];
  f.client.on("send", (_to: string, options: { messageId: string }) => {
    if (action === "ask") f.client.emit("message", receiver, {
      id: "answer", replyTo: options.messageId, timestamp: 2, content: { text: "ready" },
    });
  });
  const result = await f.execute({ action, to: "Observer", message: "update" });
  expect(result.details.target).toEqual({ machine: null, name: "Observer", id: receiverId });
  expect(result.content).toContainEqual({ type: "text", text: `Target session ID: ${receiverId}` });
});

it('acknowledges an idle deferred question appended without an extension message_end', async () => {
  const turn = { trigger: 'never', idle: false, interactive: true, compacting: true };
  const f = await fixture([], undefined, turn);
  f.client.emit('message', remote, { id: 'question', expectsReply: true, linkAsk: true, remainingMs: 10000,
    timestamp: Date.now(), content: { text: 'update' } });
  await vi.advanceTimersByTimeAsync(0);
  expect(f.inbound.map(entry => entry.options)).toEqual([{ deliverAs: 'steer' }]);
  turn.compacting = false;
  turn.idle = true;
  f.entries.push({ type: 'custom_message', id: 'saved', ...f.inbound[0]!.message });
  await vi.advanceTimersByTimeAsync(10000);
  expect(f.entries.some(e => e.customType === 'intercom_expired')).toBe(false);
  expect(state.receipts).toContainEqual(expect.objectContaining({ messageId: 'question', status: 'injected' }));
});

it.each(['idle', 'streaming'])('confirms a deferred intercom notice only on physical append (%s)', async mode => {
  vi.stubEnv('PI_SUBAGENT_CHILD', '0');
  const turn = { trigger: 'never', idle: false, interactive: true, defer: true };
  const f = await fixture([], undefined, turn);
  const finish = f.gate!.beginManaged();
  const injections = () => state.receipts.filter(receipt => receipt.status === 'injected');
  f.client.emit('message', remote, { id: 'notice', timestamp: Date.now(), content: { text: 'update' } });
  await vi.advanceTimersByTimeAsync(0);
  expect(f.inbound).toEqual([]);
  expect(injections()).toEqual([]);
  turn.idle = mode === 'idle';
  finish();
  expect(f.inbound.map(entry => entry.options)).toEqual([{ deliverAs: 'steer' }]);
  if (!turn.idle) {
    expect(injections()).toEqual([]);
    f.entries.push({ type: 'custom_message', id: 'saved', ...f.inbound[0]!.message });
    f.handlers.get('message_end')({}, f.ctx);
  }
  expect(injections()).toMatchObject([{ messageId: 'notice', evidence: { kind: 'entry', entryId: 'saved' } }]);
  f.handlers.get('message_end')({}, f.ctx);
  expect(injections()).toHaveLength(1);
});
