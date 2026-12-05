import { SessionManager, type ExtensionAPI, type ExtensionCommandContext, type MessageRenderer, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { INTERCOM_EXTENSION_REGISTER_EVENT, INTERCOM_EXTENSION_REGISTRY_READY_EVENT, type IntercomExtensionChannel, type IntercomExtensionRegistration } from "@spider/intercom/extension-api";
import type { ClientMessage, LocalSessionInfo, RemoteSessionInfo } from "@spider/intercom/types";
import { parseColor } from "@earendil-works/pi-tui";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { dirname, join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { createMessageReader, writeMessage } from "../../../intercom/src/broker/framing.js";
import { getBrokerSocketPath, INTERCOM_PROTOCOL_NAME, INTERCOM_PROTOCOL_VERSION } from "../../../intercom/src/broker/paths.js";
import { testTmpDir } from "../../../intercom/src/test-support.js";
import { sessionAccent } from "../accent/index.js";
import spiderExtension from "../extension.js";
import { withIntercomCards } from "../intercom-cards.js";
import { renderIntercomPill } from "../intercom-pill.js";
import { registerIntercomSessionNames } from "../intercom-session-names.js";
import { accentFixtureTheme } from "./fixtures/accent-theme.js";
import { createHostSessionFixture, createPiEvents, hostUnitPorts } from "./fixtures/pi-events.js";
import { windowedHistory } from "./fixtures/windowed-session.js";

const local: LocalSessionInfo = { id: "local-session", name: "planner", cwd: "/project", model: "fixture", pid: 1, startedAt: 0, lastActivity: 0 };
const remote: RemoteSessionInfo = { remote: true, id: "remote-session", name: "planner", address: { sessionId: "remote-session", scopeId: null }, machineId: "remote", machineAlias: "box", homeEpoch: 1, activationEpoch: "a", endpointEpoch: "a", cwd: "/project", model: "fixture", startedAt: 0, lastActivity: 0 };
const theme = accentFixtureTheme();
const accent = "#ff79c6";

it("uses a local sender's accent but hashes remote and invalid accents", () => {
  let renderer!: MessageRenderer;
  withIntercomCards({ registerMessageRenderer(_name: string, render: MessageRenderer) { renderer = render; } } as ExtensionAPI,
    () => "text", "desk");
  const draw = (from: LocalSessionInfo | RemoteSessionInfo) => renderer({
    details: { from, message: { id: "msg", timestamp: 0, content: { text: "hello" } } },
  } as Parameters<MessageRenderer>[0], { expanded: false, outputPad: 1, keyText: () => "", keyHint: () => "" }, theme)!.render(80)[1];
  const pill = (hex?: string) => renderIntercomPill(theme, "customMessageBg", "planner", {}, () => hex).split(" planner ")[0] + " planner ";
  expect(draw({ ...local, accent: "#FF79C6" })).toContain(pill(accent));
  expect(draw({ ...local, accent: "#ff79c6\n" })).toContain(pill());
  expect(draw({ ...remote, accent } as RemoteSessionInfo)).toContain(pill());
});

it.each(["stock", "windowed", "reset", "unreadable"])("restores the last active-path accent (%s)", mode => {
  const manager = SessionManager.inMemory("/fixture");
  const root = manager.appendCustomEntry("spider.accent", { accent: "pink" });
  const last = manager.appendCustomEntry("spider.accent", { accent: mode === "reset" ? null : "cyan" });
  const kept = manager.appendCustomEntry("kept", {});
  manager.appendCompaction("First summary", kept, 1);
  const tail = manager.appendCustomEntry("later", {});
  const active = manager.appendCompaction("Second summary", tail, 1);
  manager.branch(root);
  manager.appendCustomEntry("spider.accent", { accent: "green" });
  manager.branch(active);
  const readRows = manager.getEntries.bind(manager), getLeaf = manager.getLeafId.bind(manager);
  const full = vi.spyOn(manager, "getBranch"), body = vi.fn((row: { id: string }) => {
    if (mode === "unreadable" && row.id === last) throw Error("Cold accent unreadable");
  });
  if (mode !== "stock") Object.assign(manager, windowedHistory(readRows, getLeaf, { readBody: body }));
  expect(sessionAccent(manager)?.hex).toBe(mode === "reset" ? "#82aaff" : mode === "unreadable" ? undefined : "#8be9fd");
  expect(full).toHaveBeenCalledTimes(mode === "stock" ? 1 : 0);
  if (mode !== "stock") expect(body.mock.calls.map(([row]) => row.id)).toEqual([root, last]);
});

it("draws an own-session card after Pi ends the session and retires its context", async () => {
  vi.stubEnv("PI_SUBAGENT_CHILD", "0");
  const cwd = mkdtempSync(join(testTmpDir(), "accent-retired-"));
  const host = createHostSessionFixture({ cwd, sessionId: "own-session", sessionName: "planner" });
  let ended = false;
  onTestFinished(async () => {
    try { if (!ended) for (const stop of host.hooks.get("session_shutdown") ?? []) await stop({ reason: "quit" }, host.ctx); }
    finally { rmSync(cwd, { recursive: true, force: true }); vi.unstubAllEnvs(); }
  });
  const renderers = new Map<string, MessageRenderer>();
  Object.assign(host.pi, { registerMessageRenderer(name: string, render: MessageRenderer) { renderers.set(name, render); } });
  Object.assign(host.ctx.ui, { theme, setTheme: () => ({ success: true }) });
  host.ctx.sessionManager.getBranch = (() => [{ type: "custom", customType: "spider.accent", data: { accent: "cyan" } }]) as never;
  spiderExtension(host.pi as never, hostUnitPorts);
  for (const start of host.hooks.get("session_start") ?? []) {
    await start({ reason: "startup" }, host.ctx);
    // Later hooks read project config, and this fixture has no repository for it.
    if ((host.pi as unknown as ExtensionAPI).getAllTools().some(tool => tool.name === "intercom")) break;
  }
  const draw = () => renderers.get("intercom_message")!({
    details: { from: { ...local, id: "own-session" }, message: { id: "msg", timestamp: 0, content: { text: "hello" } } },
  } as Parameters<MessageRenderer>[0], { expanded: false, outputPad: 1, keyText: () => "", keyHint: () => "" }, theme)!.render(80)[1];
  const ownPill = renderIntercomPill(theme, "customMessageBg", "planner", {}, () => "#8be9fd").split(" planner ")[0] + " planner ";
  expect(draw()).toContain(ownPill);
  // Pi runs session_shutdown, then retires the context: every getter throws. It can still
  // redraw the old transcript while /resume loads the next session, or during a signal quit.
  ended = true;
  for (const stop of host.hooks.get("session_shutdown") ?? []) await stop({ reason: "resume" }, host.ctx);
  for (const key of Object.keys(host.ctx)) {
    Object.defineProperty(host.ctx, key, { get() { throw new Error("This extension ctx is stale after session replacement or reload."); } });
  }
  expect(draw()).toContain(ownPill);
});

it("paints calls, lists, and receipts from the live roster, then drops the tint on clear", async () => {
  const events = createPiEvents();
  let registration!: IntercomExtensionRegistration;
  events.on<IntercomExtensionRegistration>(INTERCOM_EXTENSION_REGISTER_EVENT, value => { registration = value; });
  const roster = registerIntercomSessionNames(events);
  try {
    events.emit(INTERCOM_EXTENSION_REGISTRY_READY_EVENT);
    registration.onReady({ listSessions: async () => [{ ...local, accent }, remote] } as IntercomExtensionChannel);
    registration.onEvent({ type: "connection", connected: true, supported: true });
    await Promise.resolve();
    let tool!: ToolDefinition;
    const pi = withIntercomCards({ registerTool(value: ToolDefinition) { tool = value; } } as ExtensionAPI,
      () => "text", "desk", roster.lookup, ({ id, name }) => roster.accent(id ?? name ?? ""));
    pi.registerTool({ name: "intercom" } as ToolDefinition);
    const call = (to: string) => tool.renderCall!({ action: "send", to }, theme, {} as never).render(80)[0];
    const result = (action: string, text: string, details = {}) => tool.renderResult!({ content: [{ type: "text", text }], details },
      { isPartial: false, expanded: false }, theme, { args: { action }, isError: false, expanded: false } as never).render(80)[0];
    const callPill = renderIntercomPill(theme, "toolPendingBg", "planner", {}, () => accent);
    const resultPill = renderIntercomPill(theme, "toolSuccessBg", "planner", {}, () => accent);
    expect(call(local.id)).toContain(callPill);
    expect(result("list", "• planner (local-se) — /project (fixture)")).toContain(resultPill);
    expect(call(remote.id)).not.toContain(callPill);
    expect(call("box/planner")).not.toContain(callPill);
    expect(result("reply", "Reply sent to planner", { replyPeer: { remote: false, accent } })).toContain(resultPill);
    registration.onEvent({ type: "presence_update", session: local });
    roster.observe({ ...local, accent });
    expect(call(local.id)).not.toContain(callPill);
    registration.onEvent({ type: "session_joined", session: { ...local, accent } });
    expect(call(local.id)).toContain(callPill);
    registration.onEvent({ type: "session_left", sessionId: remote.id });
    expect(result("send", "Message sent to planner")).toContain(resultPill);
    const hashPill = renderIntercomPill(theme, "toolSuccessBg", "planner", { remote: true });
    expect(result("reply", "Reply sent to planner", { replyPeer: { remote: true } })).toContain(hashPill);
    expect(result("reply", "Reply sent to planner\nPath: direct.", { path: "direct" })).toContain(hashPill);
    const sender = { ...local, id: "other-sender", name: "other", accent };
    roster.observe(sender);
    expect(roster.accent(sender.id)).toBe(accent);
    registration.onEvent({ type: "session_left", sessionId: sender.id });
    expect(roster.accent(sender.id)).toBeUndefined();
  } finally { roster.dispose(); }
});

it.each([
  { machine: null, ink: accent, tint: "#45273a" },
  { machine: "relay.invalid", ink: "#d6acff", tint: "#3c3246" },
])("paints the resolved target in both rows (machine: $machine)", ({ machine, ink, tint }) => {
  let tool!: ToolDefinition;
  const pi = withIntercomCards({ registerTool(value: ToolDefinition) { tool = value; } } as ExtensionAPI,
    () => "text", "desk.invalid", undefined, ({ id }) => id === local.id ? accent : undefined);
  pi.registerTool({ name: "intercom" } as ToolDefinition);
  const args = { action: "send", to: "typed-id" };
  const context = { args, state: {}, invalidate() {}, expanded: false, isError: false } as never;
  const value = { content: [{ type: "text" as const, text: "Message sent to typed-id" }],
    details: { target: { machine, name: "reviewer", id: local.id } } };
  const receipt = tool.renderResult!(value, { expanded: false, isPartial: false }, theme, context).render(160)[0];
  const header = tool.renderCall!(args, theme, context).render(160)[0];
  const pill = theme.style(" reviewer ", { fg: parseColor(tint), bg: parseColor(ink), italic: true, inverse: true });
  expect(header).toContain((machine ? theme.fg("muted", `${machine}/`) : "") + pill);
  expect(receipt).toContain((machine ? theme.fg("text", `${machine}/`) : "") + pill);
});

it("advertises the saved accent and sends one presence update for /color", async () => {
  vi.stubEnv("PI_SUBAGENT_CHILD", "0");
  const cwd = mkdtempSync(join(testTmpDir(), "accent-"));
  const socketPath = getBrokerSocketPath();
  const observed: ClientMessage[] = [];
  let resolveReady!: () => void;
  let rejectReady!: (error: unknown) => void;
  const ready = new Promise<void>((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
  const sockets = new Set<net.Socket>();
  const server = net.createServer(socket => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.on("data", createMessageReader(value => {
      const message = value as ClientMessage | { type: "health"; requestId: string };
      if (message.type === "health") {
        writeMessage(socket, { type: "health_ok", requestId: message.requestId, protocol: INTERCOM_PROTOCOL_NAME, version: INTERCOM_PROTOCOL_VERSION });
        return;
      }
      observed.push(message);
      if (message.type === "register") writeMessage(socket, { type: "registered", sessionId: message.sessionId, features: [] });
      if (message.type === "list") writeMessage(socket, { type: "sessions", requestId: message.requestId, sessions: [] });
    }, error => { socket.destroy(); rejectReady(error); }));
  });
  const host = createHostSessionFixture({ cwd, sessionId: "accent-test", sessionName: "planner" });
  const commands = new Map<string, Parameters<ExtensionAPI["registerCommand"]>[1]>();
  const renderers = new Map<string, MessageRenderer>();
  Object.assign(host.pi, { registerCommand(name: string, command: Parameters<ExtensionAPI["registerCommand"]>[1]) { commands.set(name, command); },
    registerMessageRenderer(name: string, render: MessageRenderer) { renderers.set(name, render); } });
  Object.assign(host.ctx.ui, { theme, setTheme: () => ({ success: true }) });
  host.ctx.sessionManager.getBranch = (() => [{ type: "custom", customType: "spider.accent", data: { accent: "cyan" } }]) as never;
  try {
    mkdirSync(dirname(socketPath), { recursive: true, mode: 0o700 });
    server.listen(socketPath);
    await once(server, "listening");
    spiderExtension(host.pi as never, { ...hostUnitPorts, intercomBroker: async connect => {
      try { await connect(); resolveReady(); }
      catch (error) { rejectReady(error); throw error; }
    } });
    for (const start of host.hooks.get("session_start") ?? []) {
      await start({ reason: "startup" }, host.ctx);
      if ((host.pi as unknown as ExtensionAPI).getAllTools().some(tool => tool.name === "intercom")) break;
    }
    await ready;
    const registration = observed.find(frame => frame.type === "register");
    expect.soft(registration?.session.accent).toBe("#8be9fd");
    const color = commands.get("color")!;
    const ctx = host.ctx as unknown as ExtensionCommandContext;
    const ownCard = () => renderers.get("intercom_message")!({
      details: { from: { ...local, id: "accent-test" }, message: { id: "msg", timestamp: 0, content: { text: "hello" } } },
    } as Parameters<MessageRenderer>[0], { expanded: false, outputPad: 1, keyText: () => "", keyHint: () => "" }, theme)!.render(80)[1];
    const ownPill = (hex: string) => renderIntercomPill(theme, "customMessageBg", "planner", {}, () => hex).split(" planner ")[0] + " planner ";
    expect(ownCard()).toContain(ownPill("#8be9fd"));
    await color.handler("pink", ctx);
    expect(ownCard()).toContain(ownPill(accent));
    const accents = () => observed.filter(frame => frame.type === "presence" && "accent" in frame);
    await vi.waitFor(() => expect(accents()).toEqual([{ type: "presence", accent }]));
    await color.handler("reset", ctx);
    expect(ownCard()).toContain(ownPill("#82aaff"));
    await vi.waitFor(() => expect(accents()).toEqual([{ type: "presence", accent }, { type: "presence", accent: "#82aaff" }]));
  } finally {
    for (const stop of host.hooks.get("session_shutdown") ?? []) await stop({ reason: "quit" }, host.ctx);
    for (const socket of sockets) socket.destroy();
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(cwd, { recursive: true, force: true });
    vi.unstubAllEnvs();
  }
});
