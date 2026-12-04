import { AgentSession, SessionManager, type ExtensionAPI, type ExtensionContext, type ReadonlyFooterDataProvider, type Theme } from "@earendil-works/pi-coding-agent";
import type { AssistantMessage, Model } from "@earendil-works/pi-ai";
import type { Component, TUI } from "@earendil-works/pi-tui";
import { paths } from "@spider/db-core";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { mountUsage } from "../mount.js";
import type { UsageRuntime } from "../runtime.js";

const config = { footer: true, calibration: "off" as const, counterPoll: false, alertsSessionCredits: 0, alertsRunCredits: 0 };
const model = { api: "openai-responses", provider: "fixture", id: "model-a", name: "Model A", contextWindow: 100_000, reasoning: true } as Model<"openai-responses">;
function assistant(tokens: number): AssistantMessage {
  return { role: "assistant", content: [{ type: "text", text: "answer" }], api: "openai-responses", provider: "fixture", model: "model-a",
    usage: { input: tokens - 5_000, output: 3_000, cacheRead: 2_000, cacheWrite: 0, totalTokens: tokens,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop", timestamp: 1 };
}

function fixture(makeManager?: (root: string) => SessionManager) {
  const root = mkdtempSync(join(tmpdir(), "footer-history-"));
  const previousRoot = paths.globalRoot;
  let mounted: ReturnType<typeof mountUsage> | undefined;
  onTestFinished(() => {
    mounted?.dispose();
    paths.globalRoot = previousRoot;
    vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.useRealTimers();
    rmSync(root, { recursive: true, force: true });
  });
  vi.useFakeTimers(); vi.stubEnv("PI_SUBAGENT_CHILD", "0"); vi.stubEnv("HC_TERMINAL_ID", "");
  paths.globalRoot = root;
  vi.spyOn(paths, "projectRoot").mockReturnValue(root);
  const manager = makeManager?.(root) ?? SessionManager.inMemory(root);
  const entries = vi.spyOn(manager, "getEntries");
  const branch = vi.spyOn(manager, "getBranch");
  const names = vi.spyOn(manager, "getSessionName");
  const events = new Map<string, Set<(event: unknown, ctx: ExtensionContext) => void>>();
  let footer: (Component & { dispose?(): void }) | undefined;
  let limits: Model<any> | undefined = model;
  let idle = true;
  const theme = { fg: (_name: string, text: string) => text, bg: (_name: string, text: string) => text, bold: (text: string) => text } as Theme;
  const data: ReadonlyFooterDataProvider = { getGitBranch: () => "fixture", getExtensionStatuses: () => new Map(), getAvailableProviderCount: () => 1, onBranchChange: () => () => {} };
  const getContextUsage = vi.fn(() => AgentSession.prototype.getContextUsage.call({ sessionManager: manager, _limitsModel: () => limits } as unknown as AgentSession));
  const ctx = { mode: "tui", hasUI: true, cwd: root, sessionManager: manager, model,
    modelRegistry: { getAll: () => [], isUsingOAuth: () => false, getProvider: () => undefined },
    getContextUsage, isIdle: () => idle,
    ui: { setFooter(factory: Parameters<ExtensionContext["ui"]["setFooter"]>[0]) {
      footer?.dispose?.(); footer = factory?.({ requestRender() {} } as unknown as TUI, theme, data);
    }, setWorkingVisible() {}, notify() {} },
  } as unknown as ExtensionContext;
  const pi = { on(name: string, callback: (event: unknown, ctx: ExtensionContext) => void) {
    if (!events.has(name)) events.set(name, new Set());
    events.get(name)!.add(callback); return () => events.get(name)?.delete(callback);
  }, getSessionName: () => manager.getSessionName(), getThinkingLevel: () => "high" } as unknown as ExtensionAPI;
  const runtime = { configure() {}, snapshot: () => ({ health: null, counter: null, reconciliation: null, backfill: "pending", errorCode: null }) } as unknown as UsageRuntime;
  const emit = (name: string, event: unknown = {}) => { for (const handler of events.get(name) ?? []) handler(event, ctx); };
  const render = () => footer!.render(160).join("\n");
  const settleIdleTicks = () => {
    entries.mockClear(); branch.mockClear(); names.mockClear(); getContextUsage.mockClear();
    vi.advanceTimersByTime(2_000);
    expect(entries).not.toHaveBeenCalled();
    expect(branch).not.toHaveBeenCalled();
    expect(names).not.toHaveBeenCalled();
    expect(getContextUsage).not.toHaveBeenCalled();
  };
  return { manager, ctx, emit, render, settleIdleTicks,
    mount: () => { mounted = mountUsage(pi, ctx, runtime, config); },
    setLimits: (next: Model<any> | undefined) => { limits = next; },
    setIdle: (next: boolean) => { idle = next; },
    reload: () => { mounted?.dispose(); mounted = mountUsage(pi, ctx, runtime, config); },
  };
}

it("keeps an unnamed or renamed footer current without rescanning an unchanged session", () => {
  const f = fixture(); f.manager.appendMessage(assistant(25_000)); f.mount();
  expect(f.render()).toContain("25.0%/100k");
  expect(f.render()).toContain("↑20k ↓3.0k");
  f.manager.appendSessionInfo("Renamed session");
  vi.advanceTimersByTime(1_000);
  expect(f.render()).toContain("Renamed session");
  f.settleIdleTicks();
}, 5_000);

it("keeps footer values current without a cheap entry count", () => {
  const f = fixture();
  Object.defineProperty(f.manager, "getEntryCount", { value: undefined, configurable: true });
  f.manager.appendMessage(assistant(25_000)); f.mount();
  expect(f.render()).toContain("25.0%/100k");
  expect(f.render()).toContain("↑20k ↓3.0k");
  f.manager.appendSessionInfo("Renamed session");
  f.manager.appendMessage(assistant(50_000));
  vi.advanceTimersByTime(1_000);
  expect(f.render()).toContain("Renamed session");
  expect(f.render()).toContain("50.0%/100k");
  expect(f.render()).toContain("↑65k ↓6.0k");
  Object.defineProperty(f.manager, "getEntryCount", { value: 1, configurable: true });
  f.manager.appendSessionInfo("Another name");
  vi.advanceTimersByTime(1_000);
  expect(f.render()).toContain("Another name");
}, 5_000);

it("includes appended and abandoned usage even when the branch returns to the same leaf", () => {
  const f = fixture(); const first = f.manager.appendMessage(assistant(25_000)); f.mount();
  // Pi dispatches message_end before persisting the message.
  f.emit("message_end");
  const current = f.manager.appendMessage(assistant(50_000));
  vi.advanceTimersByTime(1_000);
  expect(f.render()).toContain("50.0%/100k");
  expect(f.render()).toContain("↑65k ↓6.0k");
  f.manager.branch(first);
  f.manager.appendMessage(assistant(30_000));
  f.manager.branch(current);
  vi.advanceTimersByTime(1_000);
  expect(f.render()).toContain("50.0%/100k");
  expect(f.render()).toContain("↑90k ↓9.0k");
  f.settleIdleTicks();
}, 5_000);

it("keeps totals without repeated scans when a loaded session has duplicate entry IDs", () => {
  const f = fixture(root => {
    const source = SessionManager.inMemory(root);
    source.appendMessage(assistant(25_000));
    const entry = source.getEntries()[0]!;
    const path = join(root, "duplicate-entries.jsonl");
    writeFileSync(path, [source.getHeader(), entry, entry].map(item => JSON.stringify(item)).join("\n") + "\n");
    return SessionManager.open(path, root, root);
  });
  f.mount();
  expect(f.render()).toContain("↑40k ↓6.0k");
  f.settleIdleTicks();
  f.manager.appendMessage(assistant(30_000));
  vi.advanceTimersByTime(1_000);
  expect(f.render()).toContain("↑65k ↓9.0k");
  f.settleIdleTicks();
}, 5_000);

it("updates context after compaction, tree navigation, model and session changes, and reload", () => {
  const f = fixture(); const first = f.manager.appendMessage(assistant(25_000)); f.mount();
  f.manager.appendCompaction("summary", first, 25_000); f.emit("session_compact");
  expect(f.render()).toContain("?/100k");
  f.manager.appendMessage(assistant(40_000)); f.emit("turn_end");
  expect(f.render()).toContain("40.0%/100k");
  f.manager.branch(first); f.emit("session_tree");
  expect(f.render()).toContain("25.0%/100k");
  const next = { ...model, id: "model-b", name: "Model B", contextWindow: 200_000 };
  f.ctx.model = next; f.setLimits(next); f.emit("model_select");
  expect(f.render()).toContain("12.5%/200k");
  expect(f.render()).toContain("Model B");
  f.manager.newSession(); f.manager.appendMessage(assistant(30_000)); f.emit("session_start", { reason: "new" });
  expect(f.render()).toContain("15.0%/200k");
  expect(f.render()).toContain("↑25k ↓3.0k");
  // The host may temporarily fail while replacing its context on reload.
  f.setLimits({ ...next, contextWindow: 300_000 });
  vi.mocked(f.ctx.getContextUsage).mockImplementationOnce(() => { throw new Error("usage unavailable"); });
  expect(() => f.emit("session_start", { reason: "reload" })).toThrow("usage unavailable");
  vi.advanceTimersByTime(1_000);
  expect(f.render()).toContain("10.0%/300k");
  f.reload();
  expect(f.render()).toContain("10.0%/300k");
  f.settleIdleTicks();
}, 5_000);

it("refreshes the streaming context on the next tick without repeated work between updates", () => {
  const f = fixture(); f.manager.appendMessage(assistant(25_000)); f.mount();
  f.setIdle(false); f.emit("agent_start");
  // A virtual model may route to a different window while the selected model stays the same.
  f.setLimits({ ...model, contextWindow: 200_000 });
  f.emit("message_update");
  vi.advanceTimersByTime(1_000);
  expect(f.render()).toContain("12.5%/200k");
  f.settleIdleTicks();
  f.emit("message_end");
  f.manager.appendMessage(assistant(50_000));
  vi.advanceTimersByTime(1_000);
  expect(f.render()).toContain("25.0%/200k");
  f.emit("agent_end"); f.setIdle(true);
}, 5_000);
