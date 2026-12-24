import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionAPI, ExtensionContext, ReadonlyFooterDataProvider, SessionEntry, Theme } from "@earendil-works/pi-coding-agent";
import { Container, VStack, type Component, type TUI, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { backgroundWarning, unseenWarnings } from "../../warnings/index.js";
import { paths } from "@spider/db-core";
import { controlConfig } from "../../control.js";
import { UsageRuntime as RealUsageRuntime } from "../runtime.js";
import { mountUsage, registerUsage } from "../mount.js";
import type { UsageRuntime, UsageRuntimeOptions, UsageWorker } from "../runtime.js";
import type { UsageRuntimeSnapshot } from "../protocol.js";
import { calibrationFallback } from "../calibration.js";
import { FooterAccumulator } from "../footer-state.js";
import { billedAssistant, billedTokens, billingTime, windowedHistory } from "../../__tests__/fixtures/windowed-session.js";
import * as pricing from "../price.js";
vi.mock("../ledger.js", () => ({ openUsageLedger: () => { throw new Error("main-thread ledger open forbidden"); } }));
const config = { calibration: "auto" as "auto" | "off", footer: true, counterPoll: true };
const stamp = "2026-10-04T12:00:00.000Z";
const usage = (input: number) => ({ input, output: 10, cacheRead: 20, cacheWrite: 0, totalTokens: input + 30, cost: { input: 1, output: 0, cacheRead: 0, cacheWrite: 0, total: 1 } });
const assistant = (id: string, input: number) => ({ type: "message", id, parentId: null, timestamp: stamp, message: { role: "assistant", content: [], api: "openai-responses", provider: "github-copilot", model: "gpt-6.1-sol", usage: usage(input), stopReason: "stop", timestamp: Date.parse(stamp) } });
const generic = (type: string, id: string, input: number) => ({ type, id, parentId: null, timestamp: stamp, kind: "cache_warm", provider: "github-copilot", model: "gpt-6.1-sol", usage: usage(input) });
type Footer = Component & { dispose?(): void };
function fixture(mode: ExtensionContext["mode"] = "tui") {
  let entries: unknown[] = [assistant("a", 100)]; let file = "fixture-a.jsonl";
  const events = new Map<string, Set<(event: unknown, ctx: ExtensionContext) => void>>();
  let footer: Footer | undefined;
  const setWorkingVisible = vi.fn();
  const unsubBranch = vi.fn(); const requestRender = vi.fn();
  const theme = { fg: (_name: string, text: string) => text } as Theme;
  const data: ReadonlyFooterDataProvider = { getGitBranch: () => "fixture", getExtensionStatuses: () => new Map([["fixture", "status"]]), getAvailableProviderCount: () => 1, onBranchChange: () => unsubBranch };
  const setFooter = vi.fn((factory: Parameters<ExtensionContext["ui"]["setFooter"]>[0]) => {
    footer?.dispose?.(); footer = factory?.({ requestRender } as unknown as TUI, theme, data);
  });
  const getEntries = vi.fn(() => [...entries]); const getBranch = vi.fn(() => entries.slice(0, 1));
  const registry = { getProvider: vi.fn(() => ({ auth: { oauth: { isSubscription: true } } })), isUsingOAuth: vi.fn(() => true) };
  const ctx = { mode, hasUI: mode === "tui" || mode === "rpc", cwd: paths.globalRoot, sessionManager: { getEntries, getBranch, getSessionFile: () => file, getSessionId: () => file }, ui: { setFooter, setWorkingVisible, setWidget: vi.fn(), notify: vi.fn() }, model: { id: "gpt-6.1-sol", provider: "github-copilot", contextWindow: 100000, reasoning: true }, modelRegistry: registry, getContextUsage: vi.fn(() => ({ percent: 25, tokens: 25000, contextWindow: 100000 })), thinkingLevel: "high" } as unknown as ExtensionContext;
  const exec = vi.fn<ExtensionAPI["exec"]>().mockResolvedValue({ code: 0, stdout: "", stderr: "", truncated: false, killed: false });
  const pi = { exec, on: (name: string, handler: (event: unknown, ctx: ExtensionContext) => void) => {
    if (!events.has(name)) events.set(name, new Set()); events.get(name)!.add(handler);
    return () => events.get(name)?.delete(handler);
  }, getSessionName: () => "fixture name", getThinkingLevel: () => "high" } as unknown as ExtensionAPI;
  let snapshot: UsageRuntimeSnapshot = { health: null, counter: null, reconciliation: null, backfill: "pending", errorCode: null };
  const runtime = { snapshot: () => snapshot, configure: vi.fn(), refresh: vi.fn() } as unknown as UsageRuntime;
  return { pi, ctx, runtime, setFooter, setWorkingVisible, getEntries, getBranch, registry, unsubBranch, requestRender, exec,
    footer: () => footer!,
    append: (entry: unknown) => entries.push(entry), replace: (next: unknown[], nextFile = file) => { entries = next; file = nextFile; },
    counter: (creditsUsed: number, ts = Date.now(), resetDate = new Date(Date.UTC(new Date().getUTCFullYear(),new Date().getUTCMonth()+1,1)).toISOString().slice(0,10)) => { snapshot = { ...snapshot, counter: { availability: "available", role: "owner", lastAttemptAt: ts, lastSuccessAt: ts, nextPollAt: ts + 600000, snapshotAgeMs: 0, errorCode: null, notice: null, latest: { creditsUsed, entitlement: 100, ts, resetDate, raw: {} } } }; },
    month: (used:number|null, ago=0) => { const d=new Date(Date.now()); snapshot={...snapshot,monthUsed:used,monthPeriod:{start:Date.UTC(d.getUTCFullYear(),d.getUTCMonth()-ago,1),end:Date.UTC(d.getUTCFullYear(),d.getUTCMonth()+1-ago,1)}}; },
    calibrate: () => { snapshot = { ...snapshot, calibration: { ...calibrationFallback(), status: "calibrated", factor: 0.5 } }; },
    failWorker: () => { snapshot = { ...snapshot, errorCode: "usage-worker-failed" }; },
    emit: (name: string, event: unknown = {}) => { for (const handler of [...events.get(name) ?? []]) handler(event, ctx); },
    render: (width = 200) => footer!.render(width), invalidate: () => footer!.invalidate(), listenerCount: () => [...events.values()].reduce((n, set) => n + set.size, 0) };
}
let mounted: ReturnType<typeof mountUsage> | undefined;
beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(paths, "projectRoot").mockReturnValue(paths.globalRoot);
});
afterEach(() => { mounted?.dispose(); mounted = undefined; vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.useRealTimers(); });
function mount(f: Pick<ReturnType<typeof fixture>, "pi" | "ctx" | "runtime">) { return mounted = mountUsage(f.pi, f.ctx, f.runtime, config); }

function accountingRows(): SessionEntry[] {
  const old = billedAssistant("old", null, 1_000, "virtual-selection", "claude-opus-5-5");
  old.timestamp = "invalid"; // The billed assistant timestamp still determines the applicable rate.
  const abandoned = billedAssistant("abandoned", "old", 2_000);
  abandoned.message.usage = { ...abandoned.message.usage, cacheRead: 300, cacheWrite: 100, totalTokens: 2_400 };
  return [
    old,
    { type: "message", id: "tool", parentId: "old", timestamp: billingTime, message: { role: "toolResult", content: [],
      toolCallId: "call", toolName: "fixture", isError: false, timestamp: Date.parse(billingTime), usage: billedTokens(300, 10) } },
    { type: "compaction", id: "cut", parentId: "tool", timestamp: billingTime, firstKeptEntryId: "tool",
      summary: "Selected summary", tokensBefore: 400, usage: billedTokens(500) },
    abandoned,
    { type: "branch_summary", id: "summary", parentId: "abandoned", timestamp: billingTime, fromId: "cut",
      summary: "Sibling summary", usage: billedTokens(700) },
    { type: "custom", id: "tag", parentId: "cut", timestamp: billingTime, customType: "fixture" },
  ];
}

const asyncCharge: SessionEntry = { type: "usage", id: "aux", parentId: "tag", timestamp: billingTime,
  kind: "subagent", provider: "github-copilot", model: "gpt-6.1-sol", usage: billedTokens(1_500) };

function historyFooter(mode: "stock" | "windowed", initial: SessionEntry[], initialLeaf: string) {
  const f = fixture();
  let rows = initial, leaf = initialLeaf;
  const history = windowedHistory(() => rows, () => leaf);
  const getEntries = vi.fn(() => structuredClone(rows));
  const getBranch = vi.fn(() => Array.from(history.iterateHistory({ on: { leafId: leaf } })));
  const getUsageRecords = vi.fn(history.getUsageRecords);
  const manager = { ...f.ctx.sessionManager, getEntries, getBranch, getLeafId: history.getLeafId, getEntryCount: history.getEntryCount,
    ...(mode === "windowed" ? { ...history, getUsageRecords } : {}) };
  f.ctx.sessionManager = manager;
  return { ...f, manager, getEntries, getBranch, getUsageRecords,
    navigate: (id: string) => { leaf = id; },
    appendRow: (row: SessionEntry) => { rows = [...rows, row]; leaf = row.id; },
    reloadRows: (next: SessionEntry[], id: string) => { rows = next; leaf = id; },
  };
}

it("mounts an unavailable footer when the initial windowed usage read fails", () => {
  const f = historyFooter("windowed", accountingRows(), "tag");
  f.getUsageRecords.mockImplementation(() => { throw Error("Snapshot unavailable"); });
  mount(f);
  expect(f.setFooter).toHaveBeenCalledOnce();
  const text = f.render().join("\n");
  expect(text).toContain("history unavailable");
  expect(text).not.toContain(" AIC");
  expect(text).not.toContain("↑");
});

it("hides prior totals when a windowed usage refresh fails", () => {
  const f = historyFooter("windowed", accountingRows(), "tag");
  mount(f);
  expect(f.render()[1]).toContain("↑4.5k ↓10");
  f.appendRow(asyncCharge);
  f.getUsageRecords.mockImplementation(() => { throw Error("Snapshot unavailable"); });
  mounted!.refresh();
  const text = f.render().join("\n");
  expect(text).toContain("history unavailable");
  expect(text).not.toContain(" AIC");
  expect(text).not.toContain("↑");
});

it("rebuilds complete totals after a windowed usage read recovers", () => {
  const f = historyFooter("windowed", accountingRows(), "tag");
  mount(f);
  const read = f.getUsageRecords.getMockImplementation()!;
  f.appendRow(asyncCharge);
  f.getUsageRecords.mockImplementation(() => { throw Error("Snapshot unavailable"); });
  mounted!.refresh();
  expect(f.render().join("\n")).toContain("history unavailable");
  f.getUsageRecords.mockImplementation(read);
  mounted!.refresh();
  expect(f.render()[1]).toContain("↑6.0k ↓10");
  expect(f.render()[1]).toContain("1.1 AIC");
  expect(f.render().join("\n")).not.toContain("history unavailable");
  expect(f.getUsageRecords.mock.calls.at(-1)).toEqual([0]);
});

it("reads only the newly committed facts on an idle tick after an append", () => {
  const f = historyFooter("windowed", accountingRows(), "tag");
  mount(f);
  f.getEntries.mockClear(); f.getBranch.mockClear();
  f.appendRow(asyncCharge);
  vi.advanceTimersByTime(1_000);
  expect(f.getEntries).not.toHaveBeenCalled();
  expect(f.getBranch).not.toHaveBeenCalled();
  expect(f.render()[1]).toContain("↑6.0k ↓10");
  expect(f.render()[1]).toContain("1.1 AIC");
  vi.advanceTimersByTime(2_000);
  expect(f.getUsageRecords.mock.calls).toEqual([[0], [6]]);
});

it.each(["stock", "windowed"] as const)("keeps all physical billing across navigation (%s)", mode => {
  const f = historyFooter(mode, [...accountingRows(), asyncCharge], "aux");
  mount(f);
  const before = f.render()[1];
  expect(before).toContain("↑6.0k ↓10");
  expect(before).toContain("1.1 AIC");
  expect(before).toContain("CH12.5%");
  expect(before).toContain("R300 W100");
  const expectedReads = mode === "stock" ? 1 : 0;
  expect(f.getEntries).toHaveBeenCalledTimes(expectedReads);
  vi.advanceTimersByTime(2_000);
  expect(f.getEntries).toHaveBeenCalledTimes(expectedReads);
  f.navigate("summary");
  f.emit("session_tree");
  expect(f.render()[1]).toBe(before);
  expect(f.getEntries).toHaveBeenCalledTimes(expectedReads * 2);
  expect(f.getBranch).not.toHaveBeenCalled();
});

it.each(["stock", "windowed"] as const)("counts legacy assistant and tool tokens without costs (%s)", mode => {
  const assistant = billedAssistant("legacy", null, 125);
  Reflect.deleteProperty(assistant.message.usage, "cost");
  const tool: SessionEntry = { type: "message", id: "legacy-tool", parentId: "legacy", timestamp: billingTime,
    message: { role: "toolResult", content: [], toolCallId: "call", toolName: "fixture", isError: false,
      timestamp: Date.parse(billingTime), usage: billedTokens(20, 7) } };
  if (tool.type !== "message" || tool.message.role !== "toolResult") throw Error("Expected tool result");
  Reflect.deleteProperty(tool.message.usage!, "cost");
  const f = historyFooter(mode, [assistant, tool], "legacy-tool");
  mount(f);
  expect(f.render()[1]).toContain("↑145 ↓7");
  expect(f.getEntries).toHaveBeenCalledTimes(mode === "stock" ? 1 : 0);
});

it("rebuilds windowed totals on an equal-count cursor mismatch and on manager replacement", () => {
  const f = historyFooter("windowed", [billedAssistant("first", null, 100)], "first");
  mount(f);
  f.reloadRows([billedAssistant("other", null, 220)], "other");
  vi.advanceTimersByTime(1_000);
  expect(f.render()[1]).toContain("↑220 ↓0");
  const replacement = historyFooter("windowed", [billedAssistant("other", null, 330)], "other");
  f.ctx.sessionManager = replacement.manager;
  mounted!.refresh();
  expect(f.render()[1]).toContain("↑330 ↓0");
  expect(f.getEntries).not.toHaveBeenCalled();
  expect(replacement.getEntries).not.toHaveBeenCalled();
});

it("rebuilds windowed totals when the same manager reopens the same session", () => {
  const f = historyFooter("windowed", [billedAssistant("tail", null, 100)], "tail");
  mount(f);
  f.reloadRows([billedAssistant("tail", null, 220)], "tail");
  f.emit("session_start", { reason: "resume" });
  expect(f.render()[1]).toContain("↑220 ↓0");
  expect(f.getEntries).not.toHaveBeenCalled();
});

it("keeps Pi dollar totals separate from Spider credits for compact usage facts", () => {
  const rows = [...accountingRows(), asyncCharge];
  const manager = windowedHistory(() => rows, () => "aux");
  const totals = new FooterAccumulator();
  totals.appendUsageFacts(manager.getUsageRecords(0));
  expect(totals.snapshot()).toEqual({ input: 6_000, output: 10, cacheRead: 300, cacheWrite: 100, piCost: 6,
    unpricedEntries: 3, aggregateEntries: 1, estimated: true, latestCacheHitRate: 12.5,
    aic: expect.closeTo(1.128, 10) });
});

describe("public usage footer mount", () => {
  it.each(["disabled", "replaced", "not admitted"])("warns inline when the footer is %s", state => {
    const f = fixture();
    const id = `warning-footer-${state.replaceAll(" ", "-")}`;
    f.replace([], id);
    mounted = mountUsage(f.pi, f.ctx, f.runtime, { ...config, footer: state !== "disabled" }, () => state !== "not admitted");
    if (state === "replaced") {
      f.ctx.ui.setFooter(() => ({ render: () => ["Another extension"], invalidate() {} }));
    }
    backgroundWarning(f.ctx, "Connection unavailable", "herdr");
    expect(f.ctx.ui.notify).toHaveBeenCalledExactlyOnceWith("Connection unavailable", "warning");
    expect(unseenWarnings(id)).toBe(0);
  });
  it.each([true, false])("routes only the footer indicator to the opener, success=%s", async success => {
    vi.stubEnv("HC_TERMINAL_ID", "");
    const f = fixture();
    const id = `warning-click-${success}`;
    f.replace([], id); mount(f); f.render(80); f.requestRender.mockClear();
    if (!success) f.exec.mockRejectedValue(new Error("No GUI"));
    backgroundWarning(f.ctx, "Connection unavailable", "herdr");
    expect(f.requestRender).toHaveBeenCalledOnce();
    const container = new Container();
    container.addChild(f.footer());
    // Pi puts the footer container in its fullscreen dock's vertical stack.
    const dock = new VStack([{ component: container }]);
    const lines = dock.render(80);
    const x = lines[0]!.indexOf("● 1 warning");
    expect(x).toBeGreaterThan(0);
    const event: TuiMouseEvent = { type: "click", button: "left", x, y: 0, screenX: x, screenY: 0,
      width: 80, height: lines.length, shift: false, alt: false, ctrl: false };
    expect(f.footer().handleMouse?.({ ...event, x: x - 1 })).toBeUndefined();
    expect(f.footer().handleMouse?.({ ...event, x: x + "● 1 warning".length })).toBeUndefined();
    expect(f.footer().handleMouse?.({ ...event, y: 1 })).toBeUndefined();
    expect(f.footer().handleMouse?.({ ...event, shift: true })).toBeUndefined();
    expect(f.exec).not.toHaveBeenCalled();
    expect(dock.handleMouse(event)).toMatchObject({ handled: true });
    const cwd = join(paths.globalRoot, "logs", "warnings"), file = join(cwd, `${id}.log`);
    expect(f.exec).toHaveBeenCalledExactlyOnceWith(process.platform === "darwin" ? "open" : "xdg-open",
      process.platform === "darwin" ? ["-t", file] : [file], { cwd, timeout: 5000 });
    expect(f.render(80)[0]).not.toContain("1 warning");
    await Promise.resolve();
    if (success) expect(f.ctx.ui.notify).not.toHaveBeenCalled();
    else expect(f.ctx.ui.notify).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(file), "info");
  });
  it("mounts an unpriced footer when Pi's history API is incomplete", () => {
    const f = fixture();
    Object.assign(f.ctx.sessionManager, { getEntryOrdinal: () => undefined });
    mount(f);
    expect(f.setFooter).toHaveBeenCalledOnce();
    expect(f.render(200).join("\n")).toContain("history unavailable");
    expect(f.render(200).join("\n")).not.toContain(" AIC");
    expect(f.getEntries).not.toHaveBeenCalled();
    f.emit("turn_end");
    vi.advanceTimersByTime(2_000);
    expect(f.render(200).join("\n")).toContain("history unavailable");
    expect(f.getEntries).not.toHaveBeenCalled();
  });

  it("sets AIC footer on parent TUI startup and keeps model/thinking at 40 columns", () => {
    const f = fixture(); mount(f);
    expect(f.render().join("\n")).toMatch(/AIC/g); expect(f.render().join("\n")).not.toMatch(/\$/);
    expect(f.render(40)[0]).toMatch(/gpt-6.1-sol.*high/);
  });
  it("shows the active model's display name and falls back when the name is blank", () => {
    const f = fixture();
    f.ctx.model = { ...f.ctx.model!, name: "GPT 6.1 Sol" };
    mount(f);
    expect(f.render(80)[0]).toContain("GPT 6.1 Sol · high");
    f.ctx.model = { ...f.ctx.model!, name: " " };
    mounted!.refresh();
    expect(f.render(80)[0]).toContain("gpt-6.1-sol · high");
  });
  it("takes over Pi's working row once and renders only at activity-frame boundaries", () => {
    vi.stubEnv("HC_TERMINAL_ID", "");
    const f = fixture(); mount(f);
    expect(f.setWorkingVisible.mock.calls).toEqual([[false]]);
    expect(f.render()[1]).toMatch(/^○  25.0%/);
    f.requestRender.mockClear();
    f.emit("agent_start");
    expect(f.render()[1]).toMatch(/^◐  25.0%/);
    expect(f.requestRender).toHaveBeenCalledTimes(1);
    f.getEntries.mockClear();
    vi.advanceTimersByTime(249); expect(f.requestRender).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1); expect(f.requestRender).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(500); expect(f.requestRender).toHaveBeenCalledTimes(4);
    expect(f.render()[1]).toMatch(/^◒  25.0%/);
    expect(f.getEntries).not.toHaveBeenCalled();
    f.emit("agent_end");
    expect(f.render()[1]).toMatch(/^○  25.0%/);
    f.requestRender.mockClear();
    vi.advanceTimersByTime(1000); expect(f.requestRender).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(1); // Usage snapshots still refresh once a second.
  });
  it("animates when mounted mid-run and starts idle after switching to an idle session", () => {
    const f = fixture();
    const isIdle = vi.fn(() => false);
    f.ctx.isIdle = isIdle;
    mount(f);
    expect(f.render()[1]).toMatch(/^◐  25.0%/);
    vi.advanceTimersByTime(250);
    expect(f.render()[1]).toMatch(/^◓  25.0%/);
    isIdle.mockReturnValue(true);
    f.replace([], "fixture-idle.jsonl");
    f.emit("session_start", { reason: "resume" });
    expect(f.render()[1]).toMatch(/^○  25.0%/);
    expect(vi.getTimerCount()).toBe(1);
  });
  it("restores Pi's working row and leaves a replacement footer alone", () => {
    const f = fixture(); mount(f);
    f.emit("agent_start");
    const replacement = { render: () => ["Another extension"], invalidate() {}, dispose: vi.fn() };
    f.ctx.ui.setFooter(() => replacement);
    expect(f.setWorkingVisible.mock.calls).toEqual([[false], [true]]);
    expect(f.unsubBranch).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(2000);
    f.emit("session_shutdown", { reason: "reload" });
    expect(f.setFooter).toHaveBeenCalledTimes(2);
    expect(f.render()).toEqual(["Another extension"]);
    expect(replacement.dispose).not.toHaveBeenCalled();
  });
  it("requests each Nerd frame once, including the boundary shared with the usage tick", () => {
    const f = fixture();
    controlConfig("set", f.ctx.cwd, "ui.icons", "nerd", "global");
    try {
      mount(f);
      f.render();
      f.emit("agent_start");
      f.requestRender.mockClear();
      vi.advanceTimersByTime(999);
      expect(f.requestRender).toHaveBeenCalledTimes(13); // 14 frames a second (user, 2026-11-28)
      vi.advanceTimersByTime(1);
      expect(f.requestRender).toHaveBeenCalledTimes(14);
    } finally { controlConfig("unset", f.ctx.cwd, "ui.icons", undefined, "global"); }
  });
  it("leaves Pi's row alone until mounted and stops the active timer on disable, reload and shutdown", () => {
    const f = fixture();
    mounted = mountUsage(f.pi, f.ctx, f.runtime, { ...config, footer: false });
    f.emit("agent_start");
    expect(f.setWorkingVisible).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    mounted.configure(config);
    expect(vi.getTimerCount()).toBe(2);
    mounted.configure({ ...config, footer: false });
    expect(f.setWorkingVisible.mock.calls).toEqual([[false], [true]]);
    expect(vi.getTimerCount()).toBe(0);
    mounted.configure(config);
    f.emit("session_start", { reason: "reload" });
    expect(f.setWorkingVisible.mock.calls).toEqual([[false], [true], [false], [true], [false]]);
    expect(vi.getTimerCount()).toBe(1);
    f.emit("agent_start");
    expect(vi.getTimerCount()).toBe(2);
    f.emit("session_shutdown", { reason: "reload" });
    expect(f.setWorkingVisible).toHaveBeenLastCalledWith(true);
    expect(vi.getTimerCount()).toBe(0);
  });
  it("footer false restores pi with setFooter(undefined) and leaves the agents widget alone", () => {
    const f = fixture(); mount(f); mounted!.configure({ ...config, footer: false });
    expect(f.setFooter).toHaveBeenLastCalledWith(undefined); expect(f.unsubBranch).toHaveBeenCalledTimes(1);
    expect(f.ctx.ui.setWidget).not.toHaveBeenCalled();
    mounted!.configure(config); expect(f.render()[1]).toMatch(/AIC/g);
  });
  it("poll changes hot-apply separately from the footer", () => {
    const f = fixture(); mount(f); mounted!.configure({ ...config, counterPoll: false });
    expect(f.runtime.configure).toHaveBeenLastCalledWith(false, "auto"); expect(f.render()[1]).toMatch(/AIC/g);
  });
  it("reads public thinking name context and subscription flag and omits unknown auto state", () => {
    const f = fixture(); mount(f);
    expect(f.render()[0]).toMatch(/fixture name.*high/); expect(f.render()[1]).toMatch(/25.0%\/100k/);
    expect(f.render().join("\n")).not.toMatch(/\(auto\)/);
    expect(f.registry.getProvider).toHaveBeenCalledWith("github-copilot"); expect(f.registry.isUsingOAuth).toHaveBeenCalledWith(f.ctx.model);
  });
  it("absent context usage matches pi 0.0 percent with the model window", () => {
    const f = fixture(); vi.mocked(f.ctx.getContextUsage).mockReturnValue(undefined); mount(f);
    expect(f.render()[1]).toContain("0.0%/100k");
    vi.mocked(f.ctx.getContextUsage).mockReturnValue({ percent: null, tokens: null, contextWindow: 100000 });
    mounted!.refresh(); expect(f.render()[1]).toContain("?/100k");
  });
  it("all-entry initial load and tree navigation match installed pi, including abandoned branches", () => {
    const f = fixture(); f.append(assistant("abandoned", 200)); mount(f);
    expect(f.render()[1]).toMatch(/↑300 ↓20/);
    f.emit("session_tree"); expect(f.render()[1]).toMatch(/↑300 ↓20/); expect(f.getBranch).not.toHaveBeenCalled();
    f.append(generic("branch_summary", "summary", 30)); f.emit("session_tree");
    expect(f.render()[1]).toMatch(/↑330 ↓30/);
  });
  it("only new entries are priced on append, never on render or invalidate", () => {
    const spy = vi.spyOn(pricing, "priceCall"); const f = fixture(); mount(f); expect(spy).toHaveBeenCalledTimes(1);
    f.render(); f.invalidate(); f.render(); mounted!.refresh(); expect(spy).toHaveBeenCalledTimes(1);
    f.append(assistant("b", 200)); f.emit("turn_end"); expect(spy).toHaveBeenCalledTimes(2);
    expect(f.render()[1]).toMatch(/↑300 ↓20/);
  });
  it.each(["stock", "windowed"] as const)("waits for the saved turn before recomputing context and usage (%s)", mode => {
    const f = historyFooter(mode, accountingRows(), "tag");
    mount(f); f.emit("agent_start");
    const context = vi.mocked(f.ctx.getContextUsage);
    context.mockClear(); f.getEntries.mockClear(); f.getUsageRecords.mockClear();
    f.emit("message_end", { message: { role: "assistant" } });
    expect(context).not.toHaveBeenCalled();
    expect(f.getEntries).not.toHaveBeenCalled();
    expect(f.getUsageRecords).not.toHaveBeenCalled();
    f.appendRow(billedAssistant("next", "tag", 2_000));
    context.mockReturnValue({ percent: 26, tokens: 26000, contextWindow: 100000 });
    f.emit("turn_end");
    expect(context).toHaveBeenCalledTimes(1);
    expect(f.getEntries).toHaveBeenCalledTimes(mode === "stock" ? 1 : 0);
    expect(f.getUsageRecords).toHaveBeenCalledTimes(mode === "windowed" ? 1 : 0);
    expect(f.render()[1]).toContain("26.0%");
    expect(f.render()[1]).toContain("↑6.5k");
  });
  it("message usage summaries and async usage refresh after settlement and the UI tick", () => {
    const f = fixture(); mount(f);
    f.append({ ...assistant("tool", 5), message: { role: "toolResult", usage: usage(5) } }); f.emit("message_end");
    f.append(generic("usage", "aux", 15)); f.emit("agent_settled");
    f.append(generic("usage", "warmer", 20)); vi.advanceTimersByTime(1000);
    expect(f.render()[1]).toMatch(/↑140 ↓40/);
  });
  it("tick catches a throwing dependency, notifies once without writing over the TUI, and recovers", () => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    const f = fixture(); mount(f); f.render();
    f.getEntries.mockImplementation(() => { throw new Error("fixture dependency failed"); });
    expect(() => vi.advanceTimersByTime(2000)).not.toThrow();
    expect(f.ctx.ui.notify).not.toHaveBeenCalled();
    const file = join(paths.globalRoot, "logs", "warnings", "fixture-a.jsonl.log");
    expect(readFileSync(file, "utf8").split("\n").filter(line => line.includes("[usage] [spider usage] footer tick failed; will retry"))).toHaveLength(1);
    expect(f.render()[0]).toContain("1 warning");
    expect(warning).not.toHaveBeenCalled();
    expect(f.render()[1]).toMatch(/↑100 ↓10/);
    f.getEntries.mockImplementation(() => [assistant("a", 100), assistant("b", 200)]);
    vi.advanceTimersByTime(1000);
    expect(f.render()[1]).toMatch(/↑300 ↓20/);
    expect(f.setFooter).toHaveBeenCalledTimes(1);
  });
  it("idle ticks check entries without requesting another TUI render", () => {
    const f = fixture(); mount(f); f.render();
    f.requestRender.mockClear(); f.getEntries.mockClear();
    vi.advanceTimersByTime(3000);
    expect(f.getEntries).toHaveBeenCalledTimes(3);
    expect(f.requestRender).not.toHaveBeenCalled();
    f.append(generic("usage", "warmer", 20)); vi.advanceTimersByTime(1000);
    expect(f.requestRender).toHaveBeenCalledTimes(1);
    expect(f.render()[1]).toMatch(/↑120 ↓20/);
    vi.advanceTimersByTime(1000); expect(f.requestRender).toHaveBeenCalledTimes(1);
  });
  it("tick renders changed context/model/thinking but not unrendered context tokens", () => {
    const f = fixture(); mount(f); f.render(); f.requestRender.mockClear();
    vi.mocked(f.ctx.getContextUsage).mockReturnValue({ percent: 25, tokens: 25001, contextWindow: 100000 });
    vi.advanceTimersByTime(1000); expect(f.requestRender).not.toHaveBeenCalled();
    vi.mocked(f.ctx.getContextUsage).mockReturnValue({ percent: 26, tokens: 26000, contextWindow: 100000 });
    vi.advanceTimersByTime(1000); expect(f.requestRender).toHaveBeenCalledTimes(1); expect(f.render()[1]).toMatch(/26.0%/);
    f.ctx.model = { ...f.ctx.model!, id: "fixture-other-model" };
    vi.advanceTimersByTime(1000); expect(f.requestRender).toHaveBeenCalledTimes(2); expect(f.render()[0]).toContain("fixture-other-model");
    f.pi.getThinkingLevel = () => "low";
    vi.advanceTimersByTime(1000); expect(f.requestRender).toHaveBeenCalledTimes(3); expect(f.render()[0]).toContain("low");
  });
  it("counter changes render only when the displayed month percentage changes", () => {
    vi.setSystemTime(stamp);
    const f = fixture(); f.counter(10); mount(f); f.render(); f.requestRender.mockClear();
    f.counter(10, Date.now()-1000); vi.advanceTimersByTime(1000); expect(f.requestRender).not.toHaveBeenCalled();
    f.counter(11, Date.now()); vi.advanceTimersByTime(1000); expect(f.requestRender).toHaveBeenCalledTimes(1);
    expect(f.render()[1]).toContain("OCT 11%");
  });
  it("same-file session_start re-reduces without double counting", () => {
    const f = fixture(); mount(f); f.emit("session_start");
    expect(f.render()[1]).toMatch(/↑100 ↓10/);
    f.append(assistant("b", 200)); f.emit("turn_end");
    expect(f.render()[1]).toMatch(/↑300 ↓20/);
  });
  it("compaction adds summary usage without resetting pre-compaction totals", () => {
    const f = fixture(); mount(f); f.append(generic("compaction", "compact", 50)); f.emit("session_compact");
    expect(f.render()[1]).toMatch(/↑150 ↓20/);
  });
  it.each(["new", "resume", "fork"])("session %s replacement resets totals and releases subscriptions", reason => {
    const f = fixture(); mount(f); f.replace([assistant("replacement", 7)], `fixture-${reason}.jsonl`);
    f.emit("session_start", { reason }); expect(f.render()[1]).toMatch(/↑7 ↓10/); expect(f.unsubBranch).toHaveBeenCalledTimes(1);
    mounted!.dispose(); mounted!.dispose(); expect(f.listenerCount()).toBe(0); expect(vi.getTimerCount()).toBe(0);
  });
  it("switching session file without a lifecycle event resets rather than appends", () => {
    const f = fixture(); mount(f); f.replace([assistant("a", 9)], "fixture-other.jsonl"); mounted!.refresh(); expect(f.render()[1]).toMatch(/↑9 ↓10/);
  });
  it("history reset in the same file resets the cursor", () => {
    const f = fixture(); mount(f); f.replace([assistant("other", 11)]); mounted!.refresh(); expect(f.render()[1]).toMatch(/↑11 ↓10/);
  });
  it.each(["rpc", "json", "print"] as const)("%s mode installs no terminal footer", mode => {
    const f = fixture(mode); mount(f); expect(f.setFooter).not.toHaveBeenCalled(); expect(vi.getTimerCount()).toBe(0);
  });
  it("child mode installs no footer or polling", () => {
    vi.stubEnv("PI_SUBAGENT_CHILD", "1"); const f = fixture(); mount(f); expect(f.setFooter).not.toHaveBeenCalled(); expect(f.runtime.configure).not.toHaveBeenCalled();
  });
  it("worker error does not uninstall a working footer", () => {
    const f = fixture(); mount(f); f.failWorker(); mounted!.refresh(); expect(f.render()[1]).toMatch(/AIC/g); expect(f.setFooter).toHaveBeenCalledTimes(1);
  });
});

it("a month fit never reprices an unpartitioned physical history", () => {
  const f = fixture(); f.replace([assistant("a", 1000000)]); f.calibrate();
  const price = vi.spyOn(pricing, "priceCall"); mount(f);
  expect(f.render()[1]).toContain("400 AIC");
  mounted!.configure({ ...config, calibration: "off" });
  expect(f.runtime.configure).toHaveBeenLastCalledWith(true, "off");
  expect(f.render()[1]).toContain("400 AIC");
  expect(f.render()[1]).toContain("↑1.0M ↓10");
  expect(price).toHaveBeenCalledTimes(1);
});


it("uses the billing period rather than local time for the mounted month label", () => {
  vi.stubEnv("TZ", "America/Los_Angeles");
  vi.setSystemTime(new Date("2026-12-01T00:05:00Z"));
  const f = fixture(); f.counter(69); mount(f);
  expect(f.render()[1]).toContain("DEC 69%");
});

it("labels a mid-month reset period by its UTC start month", () => {
  vi.setSystemTime(new Date("2026-12-01T12:00:00Z"));
  const f = fixture(); f.counter(69, Date.now(), "2026-12-15"); mount(f);
  expect(f.render()[1]).toContain("NOV 69%");
});

it("requires a fresh budget binding and otherwise uses only the current allowance", () => {
  vi.setSystemTime(stamp);
  const f = fixture(); f.month(48); mount(f);
  mounted!.configure({ ...config, monthlyBudget: 200 });
  expect(f.render()[1]).not.toContain("OCT ");
  f.counter(49); mounted!.refresh();
  expect(f.render()[1]).toContain("OCT 49%");
  Object.assign(f.runtime.snapshot().counter!, { budgetBound: true }); mounted!.refresh();
  expect(f.render()[1]).toContain("OCT 25%");
  mounted!.configure({ ...config, monthlyBudget: 400 });
  expect(f.render()[1]).toContain("OCT 12%");
  f.counter(49, Date.now() - 86400000); mounted!.refresh();
  expect(f.render()[1]).not.toContain("OCT ");
});

it("keeps a fresh bound balance in the footer after a poll error", () => {
  vi.setSystemTime(stamp);
  const f = fixture(); f.counter(49);
  Object.assign(f.runtime.snapshot().counter!, { budgetBound: true, availability: "unavailable", errorCode: "http-500" });
  mount(f); mounted!.configure({ ...config, monthlyBudget: 200 });
  expect(f.render()[1]).toContain("OCT 25%");
  f.runtime.snapshot().counter!.latest!.ts -= 86400000;
  mounted!.refresh();
  expect(f.render()[1]).not.toContain("OCT ");
});

it("omits the month item when the worker published a previous billing period",()=>{
 const f=fixture();f.month(48,1);mount(f);mounted!.configure({...config,monthlyBudget:200});
 expect(f.render()[1]).not.toMatch(/\b[A-Z]{3} \d+%/);
});


it("discards a pending or cached panel reply from an earlier binding at the same time", async () => {
  vi.stubEnv("PI_SUBAGENT_CHILD", "0");
  const f = fixture("print"); f.counter(20);
  const callbacks = new Map<string, (event: unknown, ctx: ExtensionContext) => unknown>();
  const pi = { ...f.pi, on: (name: string, callback: (event: unknown, ctx: ExtensionContext) => unknown) => { callbacks.set(name, callback); } } as unknown as ExtensionAPI;
  const port = Object.assign(new EventEmitter(), {
    unref() {}, async terminate() { return 0; },
    postMessage(command: { type: string; requestId?: number }) {
      if (command.type === "stop") port.emit("message", { type: "stopped" });
      if (command.type === "panel-usage") port.emit("message", { type: "panel-usage", requestId: command.requestId,
        data: { terminalEpoch: 1, pace: { used: 20, period: { start: 0, end: Date.now() + 10000 } } } });
    },
  });
  const start = RealUsageRuntime.prototype.start;
  vi.spyOn(RealUsageRuntime.prototype, "start").mockImplementation(function(this: RealUsageRuntime, ...args: Parameters<RealUsageRuntime["start"]>) {
    const { options } = this as unknown as { options: UsageRuntimeOptions };
    options.workerFactory = () => port as unknown as UsageWorker;
    options.supportsWorkers = () => true;
    start.apply(this, args);
  });
  const usage = registerUsage(pi, "file:///fixture/worker.mjs");
  const publish = (terminalEpoch: number) => port.emit("message", { type: "snapshot", ...f.runtime.snapshot(),
    counter: { ...f.runtime.snapshot().counter, terminalEpoch } });
  try {
    await callbacks.get("session_start")!({}, f.ctx);
    await vi.advanceTimersByTimeAsync(0);
    publish(1);
    expect((await usage.readPanel(Date.now(), "fixture"))?.pace.used).toBe(20);
    const pending = usage.readPanel(Date.now(), "fixture");
    publish(2);
    expect(await pending).toBeNull();
    expect(await usage.readPanel(Date.now(), "fixture")).toBeNull();
  } finally { await callbacks.get("session_shutdown")!({}, f.ctx); }
});

it("publishes fresh panel amounts and private binding evidence across switches", async () => {
  vi.stubEnv("PI_SUBAGENT_CHILD", "0");
  const f = fixture("print"); f.counter(20);
  const callbacks = new Map<string, (event: unknown, ctx: ExtensionContext) => unknown>();
  const pi = { ...f.pi, on: (name: string, callback: (event: unknown, ctx: ExtensionContext) => unknown) => { callbacks.set(name, callback); } } as unknown as ExtensionAPI;
  let epoch = 1, used = 20;
  const budgets: (number | undefined)[] = [];
  const port = Object.assign(new EventEmitter(), {
    unref() {}, async terminate() { return 0; },
    postMessage(command: { type: string; requestId?: number; budget?: number }) {
      if (command.type === "stop") port.emit("message", { type: "stopped" });
      if (command.type === "panel-usage") {
        budgets.push(command.budget);
        port.emit("message", { type: "panel-usage", requestId: command.requestId, data: {
          terminalEpoch: epoch, monthCost: { credits: used, label: String(used) }, updatedAt: null,
          pace: { used, budget: command.budget ?? null, period: { start: 0, end: Date.now() + 10000 } },
        } });
      }
    },
  });
  const start = RealUsageRuntime.prototype.start;
  vi.spyOn(RealUsageRuntime.prototype, "start").mockImplementation(function(this: RealUsageRuntime, ...args: Parameters<RealUsageRuntime["start"]>) {
    const { options } = this as unknown as { options: UsageRuntimeOptions };
    options.workerFactory = () => port as unknown as UsageWorker; options.supportsWorkers = () => true;
    start.apply(this, args);
  });
  const service = registerUsage(pi, "file:///fixture/worker.mjs");
  const publish = (next: number, bound: boolean, credits: number) => {
    epoch = next; used = credits;
    port.emit("message", { type: "snapshot", ...f.runtime.snapshot(), counter: { ...f.runtime.snapshot().counter, terminalEpoch: epoch, budgetBound: bound } });
  };
  const marker = Symbol.for('spider.usage.panel.binding');
  try {
    await callbacks.get("session_start")!({}, f.ctx); await vi.advanceTimersByTimeAsync(0);
    publish(1, true, 20);
    const first = await service.readPanel(Date.now(), "fixture", 5000);
    expect(first).toMatchObject({ monthCost: { credits: 20 }, pace: { used: 20, budget: 5000 } });
    const evidence = (first as unknown as Record<symbol, { epoch: number; current(): number | undefined }>)[marker];
    expect(evidence?.epoch).toBe(1);
    expect(evidence?.current()).toBe(1);
    expect(JSON.stringify(first)).not.toContain('terminalEpoch');
    publish(2, false, 60);
    expect(evidence.current()).toBe(2);
    expect(await service.readPanel(Date.now(), "fixture", 5000)).toMatchObject({ monthCost: { credits: 60 }, pace: { used: 60, budget: null } });
    publish(3, false, 25);
    expect(await service.readPanel(Date.now(), "fixture", 5000)).toMatchObject({ monthCost: { credits: 25 }, pace: { used: 25, budget: null } });
    expect(budgets).toEqual([5000, undefined, undefined]);
  } finally { await callbacks.get("session_shutdown")!({}, f.ctx); }
});

it("session registration passes the pi identity to the runtime that owns the worker", async () => {
  vi.stubEnv("PI_SUBAGENT_CHILD", "0");
  const f = fixture("print"), id = "fixture-pi-session";
  f.ctx.sessionManager.getSessionId = () => id;
  let captured: string | null | undefined;
  vi.spyOn(RealUsageRuntime.prototype, "start").mockImplementation(function(this: RealUsageRuntime) {
    captured = (this as unknown as { options: { sessionId?: string | null } }).options.sessionId;
  });
  const callbacks = new Map<string, (event: unknown, ctx: ExtensionContext) => unknown>();
  const pi = { ...f.pi, on: (name: string, callback: (event: unknown, ctx: ExtensionContext) => unknown) => { callbacks.set(name, callback); } } as unknown as ExtensionAPI;
  registerUsage(pi, "file:///fixture/worker.mjs");
  try {
    await callbacks.get("session_start")!({}, f.ctx);
    expect(captured).toBe(id);
  } finally { await callbacks.get("session_shutdown")!({}, f.ctx); }
});

it("sends only completed assistant entry IDs outside the footer for the active parent", async () => {
  vi.stubEnv("PI_SUBAGENT_CHILD", "0");
  const f = fixture("print"), commands: unknown[] = [];
  const port = Object.assign(new EventEmitter(), {
    unref() {}, async terminate() { return 0; },
    postMessage(command: { type: string }) {
      if (command.type === "stop") port.emit("message", { type: "stopped" });
      else commands.push(command);
    },
  });
  const start = RealUsageRuntime.prototype.start;
  vi.spyOn(RealUsageRuntime.prototype, "start").mockImplementation(function(this: RealUsageRuntime, ...args: Parameters<RealUsageRuntime["start"]>) {
    const { options } = this as unknown as { options: UsageRuntimeOptions };
    options.workerFactory = () => port as unknown as UsageWorker;
    options.supportsWorkers = () => true;
    start.apply(this, args);
  });
  const callbacks = new Map<string, (event: unknown, ctx: ExtensionContext) => unknown>();
  const pi = { ...f.pi, on: (name: string, callback: (event: unknown, ctx: ExtensionContext) => unknown) => { callbacks.set(name, callback); } } as unknown as ExtensionAPI;
  registerUsage(pi, "file:///fixture/worker.mjs");
  try {
    await callbacks.get("session_start")!({}, f.ctx);
    await vi.advanceTimersByTimeAsync(0);
    const turn = callbacks.get("turn_end");
    const status = vi.fn(() => ({ configured: true, source: "stored" }));
    Object.assign(f.registry, { getProviderAuthStatus: status });
    const begin = (turnIndex: number) => callbacks.get("turn_start")!({ turnIndex, timestamp: Date.parse(stamp) }, f.ctx);
    const end = (turnIndex: number, id: string) => turn?.({ turnIndex, messageEntryId: id, message: assistant(id, 1).message }, f.ctx);
    begin(0); end(0, " ");
    begin(1); turn?.({ turnIndex: 1, messageEntryId: "tool", message: { role: "toolResult" } }, f.ctx);
    begin(2); status.mockReturnValue({ configured: true, source: "runtime" }); end(2, "override");
    begin(3); status.mockReturnValue({ configured: true, source: "stored" }); end(3, "switched");
    begin(4); end(4, "entry");
    expect(commands).toEqual([{ type: "live-entry", entryId: "entry" }]);
  } finally { await callbacks.get("session_shutdown")!({}, f.ctx); }
});
