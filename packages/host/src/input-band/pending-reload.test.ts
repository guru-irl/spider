import {
  AssistantMessageComponent, CustomEditor, InteractiveMode, Theme, ToolExecutionComponent, getMarkdownTheme, initTheme,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { Container, Markdown, Spacer, Text, TruncatedText, TuiAltScreen, stripTerminalSequences, truncateToWidth, visibleWidth, type Component, type Terminal } from "@earendil-works/pi-tui";
import { writeFileSync } from "node:fs";
import { beforeEach, expect, it, vi } from "vitest";
import glass from "../../../herdr/assets/themes/dracula-plus-glass.json" with { type: "json" };
import { registerCopyButtons } from "../copy-buttons/index.js";
import { renderInputBand } from "./editor.js";
import { registerInputBand } from "./index.js";
import { installPendingBands } from "./pending.js";

const colors = Object.fromEntries(Object.entries(glass.colors).map(([role, value]) => [role, glass.vars[value as keyof typeof glass.vars] ?? value]));
const theme = new Theme(colors as ConstructorParameters<typeof Theme>[0], colors as ConstructorParameters<typeof Theme>[1], "truecolor");
const host = { AssistantMessageComponent, CustomEditor, Markdown, Spacer, ToolExecutionComponent, TruncatedText };
const width = 64;
const top = `▖${"▄".repeat(width - 1)}`;
const bottom = `▘${"▀".repeat(width - 1)}`;
const caret = "▌ \u{F051F}  ";
const long = `Inspect ${"a".repeat(80)}\nDo not show this second line`;
const reply = {
  role: "assistant" as const, content: [{ type: "text" as const, text: "I’m checking the latest changes." }],
  api: "openai-completions" as const, provider: "test", model: "test", timestamp: 0, stopReason: "stop" as const,
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
};

beforeEach(() => initTheme("dark", false));

it("uses the reloaded queue renderer even when its patch key has not changed", async () => {
  class Mode extends InteractiveMode {}
  const pendingHost = { ...host, InteractiveMode: Mode };
  const instance = Object.assign(Object.create(Mode.prototype), {
    pendingMessagesContainer: new Container(), pendingBashComponents: [], compactionQueuedMessages: [],
    runtimeHost: { session: { getSteeringMessages: () => ["Check the result"], getFollowUpMessages: () => [] } },
    getAppKeyDisplay: () => "alt+up",
  });
  const paint = () => {
    instance.updatePendingMessagesDisplay();
    return stripTerminalSequences(instance.pendingMessagesContainer.render(width)[1]).trimEnd();
  };
  const stop = installPendingBands(pendingHost, () => theme, () => "text");
  try { expect(paint()).toBe("▌ >< Check the result"); }
  finally { stop(); }

  // Simulate a later release changing its pending icon without a patch-key bump.
  vi.resetModules();
  vi.doMock("@spider/ui", async (load) => {
    const ui = await load<typeof import("@spider/ui")>();
    return { ...ui, icon: (...args: Parameters<typeof ui.icon>) => args[1] === "pending" ? ">>" : ui.icon(...args) };
  });
  try {
    const next = await import("./pending.js");
    const stopNext = next.installPendingBands(pendingHost, () => theme, () => "text");
    try { expect(paint()).toBe("▌ >> Check the result"); }
    finally { stopNext(); }
  } finally {
    vi.doUnmock("@spider/ui");
    vi.resetModules();
  }
});

// Model the older implementation installed by 58ff839c7. It keeps its closure
// across shutdown and draws only two rows when the same slot is reactivated.
function oldQueueRenderer(Mode: typeof InteractiveMode) {
  const prototype = Mode.prototype as unknown as { updatePendingMessagesDisplay(this: {
    pendingMessagesContainer: Container; getAllQueuedMessages(): { steering: string[]; followUp: string[] };
  }): void };
  const slot = { options: {} as object | undefined };
  Object.defineProperty(prototype, Symbol.for("spider.pending.bands.v3"), { value: slot });
  const original = prototype.updatePendingMessagesDisplay;
  prototype.updatePendingMessagesDisplay = function () {
    original.call(this);
    if (!slot.options) return;
    const { steering, followUp } = this.getAllQueuedMessages();
    const rows = [...steering, ...followUp];
    if (!rows.length) return;
    this.pendingMessagesContainer.children = rows.map(message => ({
      invalidate() {},
      render(columns) {
        const content = truncateToWidth(message.split("\n", 1)[0], columns - 5);
        const painted = renderInputBand(theme, columns, [`${theme.fg("dim", "\u{F051F} ")} ${theme.fg("dim", content)}`])!;
        return ["▖", "▌"].map((glyph, index) => painted[index].replace(theme.fg("accent", glyph), theme.fg("dim", glyph)));
      },
    }));
  };
  return () => { slot.options = undefined; };
}

it.each([
  { name: "one steering message", steering: ["Check the result"], followUp: [], content: [`${caret}Check the result`] },
  { name: "steering and follow-up messages", steering: ["Check the result"], followUp: ["Summarize it"],
    content: [`${caret}Check the result`, `${caret}Summarize it`] },
  { name: "a long multiline follow-up", steering: [], followUp: [long], content: [`${caret}Inspect ${"a".repeat(48)}...`] },
])("keeps fullscreen bottom padding after upgrading the queue renderer: $name", async ({ name, steering, followUp, content }) => {
  class Mode extends InteractiveMode {}
  const stopOldQueue = oldQueueRenderer(Mode);
  const terminal: Terminal = {
    columns: width, rows: 16, kittyProtocolActive: false, start() {}, stop() {}, write() {}, hideCursor() {}, showCursor() {},
    moveBy() {}, clearLine() {}, clearFromCursor() {}, clearScreen() {}, setTitle() {}, setProgress() {}, setProgramStatus() {}, drainInput: async () => {},
  };
  const tui = new TuiAltScreen(terminal, false);
  const chat = new Container();
  const footer = new Text(theme.fg("dim", "example · 31% context"), 1, 0);
  const editor: Component & { onAction(): void } = {
    invalidate() {}, onAction() {}, render: cols => renderInputBand(theme, cols, ["Draft reply"])!,
  };
  const instance = Object.assign(Object.create(Mode.prototype), {
    renderer: tui, ui: tui, documentContainer: chat, chatContainer: chat,
    pendingMessagesContainer: new Container(), statusContainer: new Container(),
    widgetContainerAbove: new Container(), widgetContainerBelow: new Container(),
    extensionWidgetsAbove: new Map(), extensionWidgetsBelow: new Map(),
    editorContainer: new Container(), footerContainer: new Container(), footer,
    registerSignalHandlers() {}, getChangelogForDisplay() {}, getExtensionChangelogUpdates: () => [],
    defaultEditor: editor, editor, programStatus: { handleEvent() {} },
    getMarkdownThemeWithSettings: getMarkdownTheme, getMarkdownTransformers: () => [], outputPad: 1,
    pendingBashComponents: [], compactionQueuedMessages: [], getAppKeyDisplay: () => "alt+up",
    runtimeHost: { session: {
      isStreaming: false, settingsManager: { getFullscreenScrollbar: () => "never" },
      getSteeringMessages: () => steering, getFollowUpMessages: () => followUp,
    } },
  });
  instance.editorContainer.addChild(editor);
  instance.footerContainer.addChild(footer);
  // Run Pi's real init through the viewport mount, then stop before startup
  // accesses a runtime session, theme negotiation or local configuration.
  const mounted = new Error("fullscreen viewport mounted");
  instance.programStatus.report = () => { throw mounted; };
  const handlers: Record<string, Array<(event: unknown, ctx: unknown) => void>> = {};
  const pi = { on: (event: string, handler: (event: unknown, ctx: unknown) => void) => (handlers[event] ??= []).push(handler) } as unknown as ExtensionAPI;
  const config = () => ({ "ui.icons": "nerd", "copyButtons.enabled": true });
  const ctx = { cwd: "/demo", mode: "tui", hasUI: true, ui: { theme, setWidget: instance.setExtensionWidget.bind(instance) } };
  const emit = (event: string, reason: string) => { for (const handle of handlers[event] ?? []) handle({ reason }, ctx); };
  const frame = async () => {
    await instance.handleEvent({ type: "message_start", message: reply });
    await instance.handleEvent({ type: "queue_update" });
    tui.renderNow();
    return [...tui.getScreenLines()];
  };
  try {
    await expect(instance.init()).rejects.toBe(mounted);
    registerCopyButtons(pi, host, config, async () => {});
    emit("session_start", "startup");
    instance.runtimeHost.session.isStreaming = true;
    const before = await frame();
    const oldRows = before.map(row => stripTerminalSequences(row).trimEnd());
    const oldFirst = oldRows.findIndex(row => row.startsWith(caret));
    expect(oldFirst).toBeGreaterThan(0);
    expect(oldRows.slice(oldFirst - 1, oldFirst + 1)).toEqual([top, content[0]]);
    expect(oldRows[oldFirst + 1]).not.toBe(bottom);
    instance.runtimeHost.session.isStreaming = false;
    stopOldQueue();
    emit("session_shutdown", "reload");
    instance.clearExtensionWidgets();
    chat.clear();
    registerInputBand(pi, { ...host, InteractiveMode: Mode }, config);
    emit("session_start", "reload");
    instance.runtimeHost.session.isStreaming = true;
    const after = await frame();
    const rows = after.map(row => stripTerminalSequences(row).trimEnd());
    if (name === "one steering message" && process.env.SPIDER_QUEUE_PREVIEW_ROWS) {
      writeFileSync(process.env.SPIDER_QUEUE_PREVIEW_ROWS, JSON.stringify({ before, after }));
    }
    expect(rows).toContain(" I’m checking the latest changes.");
    const first = rows.findIndex(row => row.startsWith(caret));
    expect(first).toBeGreaterThan(0);
    expect(rows.slice(first - 1)).toEqual([
      ...content.flatMap(row => [top, row, bottom]), "", top, "▌ Draft reply", bottom, " example · 31% context",
    ]);
    expect(after.every(row => visibleWidth(row) <= width)).toBe(true);
    for (const [i] of content.entries()) expect(after[first + 1 + i * 3]).not.toMatch(/\x1b\[48[;:]/u);
  } finally {
    emit("session_shutdown", "reload");
    instance.clearExtensionWidgets();
    tui.stop({ preserveScreen: true });
  }
});
