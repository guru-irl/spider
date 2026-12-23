import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CustomEditor, InteractiveMode, Theme, initTheme, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Container, KeybindingsManager, Spacer, Text, TUI_KEYBINDINGS, getKeybindings, setKeybindings, stripTerminalSequences, visibleWidth, type EditorTheme, type TUI } from "@earendil-works/pi-tui";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import glass from "../../../herdr/assets/themes/dracula-plus-glass.json" with { type: "json" };
import { registerCompaction } from "../compaction/index.js";
import { registerInputBand } from "./index.js";

const colors = Object.fromEntries(Object.entries(glass.colors).map(([role, value]) => [role, glass.vars[value as keyof typeof glass.vars] ?? value]));
const theme = new Theme(colors as ConstructorParameters<typeof Theme>[0], colors as ConstructorParameters<typeof Theme>[1], "truecolor");
const identity = (text: string) => text;
const editorTheme: EditorTheme = { borderColor: identity, selectList: {
  selectedPrefix: identity, selectedText: identity, description: identity, scrollInfo: identity, noMatch: identity,
} };
const plain = (rows: string[]) => rows.map(stripTerminalSequences).map(row => row.trimEnd());
let fixtureDir: string;
let modelsPath: string;
let oldKeys: KeybindingsManager;
let cleanup: (() => void) | undefined;

beforeEach(() => {
  vi.stubEnv("PI_SUBAGENT_CHILD", "0");
  vi.stubEnv("COLORTERM", "truecolor");
  vi.useFakeTimers();
  initTheme("dark", false);
  oldKeys = getKeybindings();
  setKeybindings(new KeybindingsManager({ ...TUI_KEYBINDINGS, "app.interrupt": { defaultKeys: "escape" } }));
  fixtureDir = mkdtempSync(join(tmpdir(), "spider-compaction-status-"));
  modelsPath = join(fixtureDir, "models.json");
  writeFileSync(modelsPath, JSON.stringify({ providers: { demo: { modelOverrides: { opus: { compactAtPercent: 30 } } } } }));
});
afterEach(() => {
  cleanup?.(); cleanup = undefined;
  setKeybindings(oldKeys); vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllEnvs();
  rmSync(fixtureDir, { recursive: true, force: true });
});

function session() {
  const handlers = new Map<string, Function[]>();
  const api = { on: (name: string, handler: Function) => handlers.set(name, [...(handlers.get(name) ?? []), handler]) } as unknown as ExtensionAPI;
  const shared: { current?: { label: string; percent: number; threshold: number } } = {};
  const notices: { text: string; level: string }[] = [];
  const config: Record<string, unknown> = {};
  const model = { provider: "demo", id: "opus", name: "Claude Opus 5.5", contextWindow: 200000 };
  const summary = { ...model, id: "summary", name: "GPT-6.3 Astra" };
  const registry = { find: (provider: string, id: string) => [model, summary].find(m => m.provider === provider && m.id === id), getAll: () => [model, summary], getAvailable: () => [model, summary] };
  let usage = { percent: 30.2, tokens: 60400, contextWindow: 200000 };
  let pending: { onComplete: (result: unknown) => void; onError: (error: Error) => void } | undefined;
  let started: Promise<void> | undefined;
  let aborts = 0;
  let originalEscape = 0;
  const tui = { terminal: { rows: 24, setProgress() {} }, requestRender() {} } as unknown as TUI;
  const editorKeys = new KeybindingsManager({ ...TUI_KEYBINDINGS, "app.interrupt": { defaultKeys: "escape" } }) as unknown as ConstructorParameters<typeof CustomEditor>[2];
  const editor = new CustomEditor(tui, editorTheme, editorKeys);
  editor.onEscape = () => { originalEscape++; };
  const view = Object.assign(Object.create(InteractiveMode.prototype), {
    isInitialized: true, ui: tui, options: { tuiMode: "fullscreen" }, footer: { invalidate() {} }, programStatus: { handleEvent() {} },
    defaultEditor: editor, editor, statusContainer: new Container(), chatContainer: new Container(), outputPad: 1,
    flushCompactionQueue: async () => {},
    runtimeHost: { session: { abortCompaction: () => { aborts++; }, settingsManager: { getShowTerminalProgress: () => false } } },
  });
  const ctx = {
    cwd: "/project", mode: "tui", hasUI: true, model, modelRegistry: registry,
    getContextUsage: () => usage,
    sessionManager: { buildContextEntries: () => [], getBranch: () => [] },
    isProjectTrusted: () => true,
    ui: { theme, setEditorComponent() {}, getEditorComponent: () => undefined, notify: (text: string, level: string) => notices.push({ text, level }) },
    compact: (options: typeof pending) => { pending = options; started = view.handleEvent({ type: "compaction_start", reason: "manual" }); },
  };
  registerInputBand(api, { CustomEditor, InteractiveMode, Spacer, Text }, () => config, shared);
  registerCompaction(api, { readConfig: () => config, modelsPath, status: shared });
  const emit = async (name: string, event: unknown = {}) => { for (const fn of handlers.get(name) ?? []) await fn(event, ctx); };
  const begin = async () => { await emit("agent_end"); await started; };
  const end = async () => { await view.handleEvent({ type: "compaction_end", reason: "manual", aborted: false, willRetry: false }); pending?.onComplete({}); };
  cleanup = () => { view.activeStatusIndicator?.dispose(); void emit("session_shutdown", { reason: "reload" }); };
  return { ctx, view, editor, notices, emit, begin, end, registry, config,
    rows: (width: number) => plain(view.statusContainer.render(width)),
    setUsage: (percent: number) => { usage = { ...usage, percent }; },
    // Pi emits compaction_end before the extension compact callback receives the rejection.
    fail: async (message: string, aborted: boolean) => {
      await view.handleEvent({ type: "compaction_end", reason: "manual", result: undefined, aborted, willRetry: false,
        errorMessage: aborted ? undefined : `Compaction failed: ${message}` });
      pending!.onError(new Error(message));
    },
    aborts: () => aborts, originalEscape: () => originalEscape, pending: () => pending,
  };
}

// Break: the trigger announces a duplicate line, or loses the values captured at trigger time.
it("shows the trigger's model and threshold in one card without a notification", async () => {
  const f = session(); await f.emit("session_start", { reason: "startup" }); await f.begin();
  f.setUsage(48.9); f.ctx.model.name = "Changed after trigger";
  expect(f.notices).toEqual([]);
  for (const width of [80, 120]) {
    const rows = f.rows(width);
    expect(rows.join("\n")).toContain("compacting");
    expect(rows.join("\n")).toContain("escape to cancel");
    expect(rows.join("\n")).toContain("Claude Opus 5.5 · 30.2% of context · threshold 30%");
    const title = rows.find(row => row.includes("compacting"))!;
    const detail = rows.find(row => row.includes("30.2%"))!;
    expect(detail.indexOf("Claude")).toBe(title.indexOf("compacting"));
    expect(f.view.statusContainer.render(width).every((row: string) => visibleWidth(row) <= width)).toBe(true);
    const raw = f.view.statusContainer.render(width);
    expect(rows[0]).toBe(`▖${"▄".repeat(width - 1)}`);
    expect(rows.at(-1)).toBe(`▘${"▀".repeat(width - 1)}`);
    expect(raw[0]).toContain(theme.fg("dim", "▖"));
    expect(raw[rows.indexOf(title)]).toContain(theme.fg("dim", "▌"));
    expect(raw.at(-1)).toContain(theme.fg("dim", "▘"));
  }
});

// Break: a later manual command receives the preceding auto-trigger's threshold or stale usage.
it("clears trigger values on completion and uses current values for a later manual command", async () => {
  const f = session(); await f.emit("session_start", { reason: "startup" }); await f.begin(); await f.end();
  f.setUsage(17.5); f.ctx.model.name = "New Model";
  await f.view.handleEvent({ type: "compaction_start", reason: "manual" });
  const text = f.rows(80).join("\n");
  expect(text).toContain("New Model · 17.5% of context");
  expect(text).not.toContain("threshold");
  expect(text).not.toContain("30.2%");
});

it("starts a fresh trigger after a session change without an old callback clearing it", async () => {
  const f = session(); await f.emit("session_start", { reason: "startup" }); await f.begin();
  const old = f.pending()!;
  await f.emit("session_shutdown", { reason: "new" });
  await f.emit("session_start", { reason: "new" });
  f.setUsage(41.7);
  await f.begin();
  expect(f.pending()).not.toBe(old);
  const current = f.pending();
  old.onComplete({});
  await f.emit("agent_end");
  expect(f.rows(80).join("\n")).toContain("41.7% of context · threshold 30%");
  expect(f.pending()).toBe(current);
});

it.each([
  ["cancelled", "Compaction cancelled", true, "Compaction cancelled"],
  ["failed", "summary unavailable", false, "error Compaction failed: summary unavailable"],
] as const)("shows exactly one notice for a %s Spider-triggered compaction", async (_outcome, message, aborted, expected) => {
  const f = session(); await f.emit("session_start", { reason: "startup" }); await f.begin();
  await f.fail(message, aborted);
  expect(f.notices).toEqual([]);
  expect(plain(f.view.chatContainer.render(80)).map(row => row.trim().replace(/ +/gu, " "))).toEqual(["", expected]);
  await f.view.handleEvent({ type: "compaction_start", reason: "manual" });
  expect(f.rows(80).join("\n")).not.toContain("threshold");
});

it("keeps the active trigger details through Pi's summarization retry", async () => {
  const f = session(); await f.emit("session_start", { reason: "startup" }); await f.begin();
  await f.view.handleEvent({ type: "summarization_retry_attempt_start", source: "compaction", reason: "manual" });
  expect(f.rows(80).join("\n")).toContain("Claude Opus 5.5 · 30.2% of context · threshold 30%");
});

it("does not report Spider's threshold on Pi's own threshold compaction", async () => {
  const f = session(); await f.emit("session_start", { reason: "startup" });
  await f.view.handleEvent({ type: "compaction_start", reason: "threshold" });
  const text = f.rows(80).join("\n");
  expect(text).toContain("Claude Opus 5.5 · 30.2% of context");
  expect(text).not.toContain("threshold 30%");
});

it("keeps the cancel hint and stays within narrow terminal widths", async () => {
  const f = session(); await f.emit("session_start", { reason: "startup" }); await f.begin();
  for (const width of [22, 30, 40]) {
    const raw = f.view.statusContainer.render(width);
    expect(raw.every((row: string) => visibleWidth(row) <= width)).toBe(true);
    expect(plain(raw).join("\n").replace(/\s+/gu, " ")).toContain("escape to cancel");
  }
});

it("labels Pi overflow and uses Pi's configured interrupt key", async () => {
  setKeybindings(new KeybindingsManager({ ...TUI_KEYBINDINGS, "app.interrupt": { defaultKeys: "ctrl+k" } }));
  const f = session(); await f.emit("session_start", { reason: "startup" });
  await f.view.handleEvent({ type: "compaction_start", reason: "overflow" });
  const text = f.rows(80).join("\n");
  expect(text).toContain("ctrl+k to cancel");
  expect(text).toContain("Claude Opus 5.5 · 30.2% of context · context overflow");
  expect(text).not.toContain("threshold");
});

it("keeps an unrecognized compaction indicator visible as Pi rendered it", async () => {
  const f = session(); await f.emit("session_start", { reason: "startup" });
  const indicator = { kind: "compaction", message: "A new Pi status format", setIndicator() {},
    getRenderedIndicator: () => "◐", render: () => ["unexpected indicator with cancel"], invalidate() {}, dispose() {} };
  f.view.showStatusIndicator(indicator);
  expect(f.rows(80)).toEqual(["unexpected indicator with cancel"]);
});

it("animates the moon while retaining the card details", async () => {
  const f = session(); await f.emit("session_start", { reason: "startup" }); await f.begin();
  expect(f.rows(80).join("\n")).toContain("◐ compacting");
  vi.advanceTimersByTime(250);
  const next = f.rows(80).join("\n");
  expect(next).toContain("◓ compacting");
  expect(next).toContain("30.2% of context · threshold 30%");
});

it("leaves Escape wired to Pi's compaction abort and restores the original handler", async () => {
  const f = session(); await f.emit("session_start", { reason: "startup" });
  await f.view.handleEvent({ type: "compaction_start", reason: "manual" });
  f.editor.handleInput("\x1b");
  expect(f.aborts()).toBe(1);
  await f.view.handleEvent({ type: "compaction_end", reason: "manual", aborted: false, willRetry: false });
  f.editor.handleInput("\x1b");
  expect(f.originalEscape()).toBe(1);
});

// Break: a changed summary setting is ignored, or a failed model remains on Pi's fallback card.
it("shows the configured native summary model and switches to the session model on fallback", async () => {
  const f = session(); await f.emit("session_start", { reason: "startup" });
  f.config["compaction.summaryModel"] = "demo/summary";
  f.config["compaction.summaryThinking"] = "high";
  await f.view.handleEvent({ type: "compaction_start", reason: "manual" });
  expect(f.rows(100).join("\n")).toContain("GPT-6.3 Astra · high · 30.2% of context");
  f.registry.getAvailable = () => [];
  await f.emit("session_before_compact", { reason: "manual", signal: new AbortController().signal, branchEntries: [], preparation: {
    messagesToSummarize: [], turnPrefixMessages: [], fileOps: { read: new Set(), written: new Set(), edited: new Set() },
    settings: { reserveTokens: 1000 }, firstKeptEntryId: "kept", tokensBefore: 1000,
  } });
  expect(f.notices).toEqual([expect.objectContaining({ text: expect.stringContaining("model not available") })]);
  const text = f.rows(100).join("\n");
  expect(text).toContain("Claude Opus 5.5 · 30.2% of context");
  expect(text).not.toContain("GPT-6.3 Astra");
});

it("shows the configured model for Pi's automatic compaction", async () => {
  const f = session(); await f.emit("session_start", { reason: "startup" });
  f.config["compaction.summaryModel"] = "demo/summary";
  f.config["compaction.summaryThinking"] = "high";
  await f.view.handleEvent({ type: "compaction_start", reason: "threshold" });
  expect(f.rows(100).join("\n")).toContain("GPT-6.3 Astra · high · 30.2% of context");
});

// Break: an automatic trigger freezes the session model instead of the configured summary model.
it("shows the configured model for a Spider-triggered native compaction", async () => {
  const f = session(); await f.emit("session_start", { reason: "startup" });
  f.config["compaction.summaryModel"] = "demo/summary";
  f.config["compaction.summaryThinking"] = "high";
  await f.begin();
  expect(f.rows(100).join("\n")).toContain("GPT-6.3 Astra · high · 30.2% of context · threshold 30%");
});
