import { SessionManager, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import extension from "./local.js";

const state = vi.hoisted(() => ({ registrations: [] as Array<Record<string, unknown>>, presences: [] as Array<Record<string, unknown>>, offline: false }));
vi.mock("./broker/spawn.js", () => ({ spawnBrokerIfNeeded: async () => undefined }));
vi.mock("./broker/client.js", () => ({ IntercomClient: class {
  sessionId = "";
  connected = false;
  on() { return this; }
  onBrokerMessage() { return () => {}; }
  async connect(registration: Record<string, unknown>, id: string) {
    if (state.offline) throw new Error("fixture offline");
    this.sessionId = id; this.connected = true; state.registrations.push(registration);
  }
  isConnected() { return this.connected; }
  supportsFeature() { return true; }
  updatePresence(presence: Record<string, unknown>) { state.presences.push(presence); }
  async disconnect() { this.connected = false; }
} }));

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "intercom-history-"));
  const manager = SessionManager.inMemory(root);
  const names = vi.spyOn(manager, "getSessionName");
  const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
  const events = new EventEmitter();
  const usage = vi.fn(() => ({ percent: 25, tokens: 25_000, contextWindow: 100_000 }));
  const ctx = { cwd: root, hasUI: false, mode: "rpc", model: { id: "model-a" }, isIdle: () => true,
    sessionManager: manager, getContextUsage: usage, ui: {} } as unknown as ExtensionContext;
  const pi = { on(name: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) {
    handlers.set(name, [...handlers.get(name) ?? [], handler]);
  }, events: { on(name: string, handler: (...args: any[]) => void) { events.on(name, handler); return () => events.off(name, handler); }, emit: events.emit.bind(events) },
    getSessionName: () => manager.getSessionName(), getActiveTools: () => [], registerTool() {}, registerCommand() {}, registerShortcut() {}, registerMessageRenderer() {},
    appendEntry(type: string, data: unknown) { manager.appendCustomEntry(type, data); }, sendMessage() {} } as unknown as ExtensionAPI;
  const emit = async (name: string, event: unknown = {}) => { for (const handler of handlers.get(name) ?? []) await handler(event, ctx); };
  onTestFinished(async () => {
    try { await emit("session_shutdown", { reason: "reload" }); }
    finally { vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.useRealTimers(); rmSync(root, { recursive: true, force: true }); }
  });
  vi.useFakeTimers(); vi.stubEnv("PI_CODING_AGENT_DIR", root); vi.stubEnv("PI_INTERCOM_NAME_POLL_MS", "1000");
  state.registrations.length = 0; state.presences.length = 0; state.offline = false;
  extension(pi);
  const start = async () => { await emit("session_start"); await vi.advanceTimersByTimeAsync(0); };
  const idle = async () => {
    names.mockClear();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(names).not.toHaveBeenCalled();
  };
  return { manager, names, start, idle, emit, usage };
}

it("updates and clears the peer-visible name without scanning an unchanged session", async () => {
  const f = await fixture(); f.manager.appendCustomEntry("fixture", {}); await f.start();
  expect(state.registrations.at(-1)).toMatchObject({ runtimeFallbackAlias: true });
  f.manager.appendSessionInfo("Renamed session");
  await vi.advanceTimersByTimeAsync(1_000);
  expect(state.presences.at(-1)).toMatchObject({ name: "Renamed session", runtimeFallbackAlias: false, contextPct: 25, contextTokens: 25_000 });
  f.manager.appendSessionInfo("");
  await vi.advanceTimersByTimeAsync(1_000);
  expect(state.presences.at(-1)).toMatchObject({ runtimeFallbackAlias: true });
  expect(state.presences.at(-1)?.name).toMatch(/^subagent-chat-/);
  await f.idle();
}, 5_000);

it("publishes a name changed while disconnected after the broker reconnects", async () => {
  const f = await fixture(); state.offline = true; await f.start();
  f.manager.appendSessionInfo("Delayed name");
  await vi.advanceTimersByTimeAsync(1_000);
  state.offline = false;
  await vi.advanceTimersByTimeAsync(3_000);
  expect(state.registrations.at(-1)?.name).toBe("Delayed name");
  expect(state.presences.at(-1)).toMatchObject({ name: "Delayed name", contextPct: 25 });
  await f.idle();
}, 5_000);

it("continues publishing names when the count property is not callable", async () => {
  const f = await fixture();
  Object.defineProperty(f.manager, "getEntryCount", { value: 1, configurable: true });
  f.manager.appendSessionInfo("First"); await f.start();
  expect(state.registrations.at(-1)?.name).toBe("First");
  f.manager.appendSessionInfo("Second");
  await vi.advanceTimersByTimeAsync(1_000);
  expect(state.presences.at(-1)).toMatchObject({ name: "Second", runtimeFallbackAlias: false });
}, 5_000);

it("resets the name cache for a new session and preserves old-host polling", async () => {
  const f = await fixture(); f.manager.appendSessionInfo("First"); await f.start();
  expect(state.registrations.at(-1)?.name).toBe("First");
  f.manager.newSession(); f.manager.appendSessionInfo("Second"); await f.start();
  expect(state.registrations.at(-1)?.name).toBe("Second");
  await f.idle();
  // Older pi versions do not expose getEntryCount and must keep polling names.
  Object.defineProperty(f.manager, "getEntryCount", { value: undefined, configurable: true });
  f.manager.appendSessionInfo("Third");
  await vi.advanceTimersByTimeAsync(1_000);
  expect(state.presences.at(-1)).toMatchObject({ name: "Third", runtimeFallbackAlias: false });
}, 5_000);

it("shows the running tool to peers without computing the context again", async () => {
  const f = await fixture(); await f.start();
  await f.emit("agent_start"); await f.emit("turn_start");
  expect(state.presences.at(-1)).toMatchObject({ contextPct: 25 });
  f.usage.mockClear();
  await f.emit("tool_execution_start", { toolCallId: "one", toolName: "sample" });
  const running = state.presences.at(-1)!;
  expect(running.status).toContain("sample");
  // A missing field keeps the broker's last value; null would clear it.
  expect(running).not.toHaveProperty("contextPct");
  await f.emit("tool_execution_end", { toolCallId: "one", toolName: "sample" });
  expect(state.presences.at(-1)!.status).not.toContain("sample");
  expect(f.usage).not.toHaveBeenCalled();
  await f.emit("agent_end");
  expect(state.presences.at(-1)).toMatchObject({ contextPct: 25, contextTokens: 25_000 });
});
