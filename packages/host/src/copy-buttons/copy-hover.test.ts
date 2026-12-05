import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { parse } from "node:path";
import { ToolExecutionComponent, AssistantMessageComponent, InteractiveMode, SessionManager, SettingsManager, initTheme } from "@earendil-works/pi-coding-agent";
import { Spacer, Markdown, Text, TuiAltScreen, getCapabilities, setCapabilities, stripTerminalSequences, visibleWidth, type Component, type MarkdownTheme, type Terminal, type TuiMouseEvent } from "@earendil-works/pi-tui";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { disableCopyButtons, installCopyButtons, registerCopyButtons } from "./index.js";

const identity = (text: string) => text;
const theme: MarkdownTheme = {
  heading: identity, link: identity, linkUrl: identity, code: identity, codeBlock: identity,
  codeBlockBorder: identity, quote: identity, quoteBorder: identity, hr: identity,
  listBullet: identity, bold: identity, italic: identity, strikethrough: identity, underline: identity,
};
const message = (text: string, timestamp = Date.UTC(2024, 0, 3, 8, 15)): AssistantMessage => ({
  role: "assistant", content: [{ type: "text", text }], api: "openai-completions", provider: "test", model: "test",
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  stopReason: "stop", timestamp,
});
function fixture(text: string, timestamp?: number, fullscreen = true, padding = 1) {
  const copied: string[] = [];
  const requestRender = vi.fn();
  let isFullscreen = fullscreen;
  installCopyButtons({ AssistantMessageComponent, ToolExecutionComponent, Markdown, Spacer }, {
    isFullscreen: () => isFullscreen,
    copy: async value => { copied.push(value); },
    requestRender,
    onError: error => { throw error; },
  });
  const assistant = new AssistantMessageComponent(undefined, false, theme, undefined, padding);
  assistant.updateContent(message(text, timestamp), false);
  const children = (assistant as unknown as { contentContainer: { children: Component[] } }).contentContainer.children;
  const md = children.find(child => child instanceof Markdown);
  if (!(md instanceof Markdown)) throw new Error("assistant has no Markdown");
  return { assistant, md, copied, requestRender, setFullscreen: (value: boolean) => { isFullscreen = value; } };
}
function render(md: Markdown, width = 60): string[] {
  return md.render(width).map(stripTerminalSequences);
}
function column(line: string, text: string): number {
  return visibleWidth(line.slice(0, line.indexOf(text)));
}
function mouse(md: Markdown, type: TuiMouseEvent["type"], x = 1, y = 0) {
  const lines = render(md);
  const event: TuiMouseEvent = { type, button: "none", x, y, screenX: x, screenY: y, width: 60, height: lines.length, shift: false, alt: false, ctrl: false };
  return (md as Component).handleMouse?.(event);
}

const running: TuiAltScreen[] = [];
function fullscreenFixture(long = false, useRendererReference = false) {
  let input: (data: string) => void = () => {};
  let resize: () => void = () => {};
  const terminal = {
    columns: 60, rows: 18, kittyProtocolActive: false,
    start: (onInput: (data: string) => void, onResize: () => void) => { input = onInput; resize = onResize; },
    stop: () => {}, write: () => {}, hideCursor: () => {}, showCursor: () => {},
    moveBy: () => {}, clearLine: () => {}, clearFromCursor: () => {}, clearScreen: () => {},
    setTitle: () => {}, setProgress: () => {}, setProgramStatus: () => {}, drainInput: async () => {},
  } satisfies Terminal;
  const selected: string[] = [];
  const opened: string[] = [];
  let reference: TuiAltScreen | undefined;
  if (useRendererReference) {
    initTheme("dark", false);
    // Use Pi's persistent UI reference without starting the app or a terminal.
    const mode = new InteractiveMode({ session: {
      settingsManager: SettingsManager.inMemory(), sessionManager: SessionManager.inMemory(parse(process.cwd()).root),
      resourceLoader: { getThemes: () => ({ themes: [] }) },
    }, setBeforeSessionInvalidate() {}, setRebindSession() {} } as never, { terminal, tuiMode: "fullscreen" });
    const testHost = mode as unknown as { ui: TuiAltScreen; footerDataProvider: { dispose(): void } };
    onTestFinished(() => testHost.footerDataProvider.dispose());
    reference = testHost.ui;
  }
  const tui = reference?.valueOf() as TuiAltScreen | undefined ?? new TuiAltScreen(terminal, false, undefined, {
    copySelection: async text => { selected.push(text); return true; },
    openUrl: url => { opened.push(url); },
  });
  running.push(tui);
  const events = new Map<string, (event: unknown, ctx: unknown) => void>();
  const pi = { on: (name: string, handler: (event: unknown, ctx: unknown) => void) => events.set(name, handler) };
  const copied: string[] = [];
  registerCopyButtons(pi as never, { AssistantMessageComponent, ToolExecutionComponent, Markdown, Spacer }, () => ({}), async text => { copied.push(text); });
  const uiTheme = { fg: (token: string, text: string) => token === "borderMuted" ? `\x1b[38;5;245m${text}\x1b[39m` : text };
  let widget: (Component & { dispose?: () => void }) | undefined;
  const context = { mode: "tui", hasUI: true, cwd: "/project", ui: {
    theme: uiTheme, setWidget: (_key: string, make: (tui: TuiAltScreen, theme: unknown) => Component & { dispose?: () => void }) => {
      widget?.dispose?.();
      widget = make(reference ?? tui, uiTheme);
    }, notify: () => {},
  } };
  events.get("session_start")?.({}, context);
  const assistant = new AssistantMessageComponent(undefined, false, theme, undefined, 0);
  assistant.updateContent(message("Hello there"), false);
  if (long) tui.addChild(new Text(Array.from({ length: 40 }, (_, i) => `Line ${i}`).join("\n"), 0, 0));
  tui.addChild(assistant);
  tui.addChild(new Text("Outside message", 0, 0));
  tui.start();
  const screen = () => { tui.renderNow(); return tui.getScreenLines().map(stripTerminalSequences); };
  const send = (data: string) => input(data);
  const at = (text: string) => {
    const lines = screen();
    const y = lines.findIndex(line => line.includes(text));
    if (y < 0) throw new Error(`Not on screen: ${text}`);
    return { x: column(lines[y], text), y };
  };
  const move = (text: string) => { const { x, y } = at(text); send(`\x1b[<35;${x + 1};${y + 1}M`); };
  return { tui, terminal, screen, send, move, at, copied, selected, opened, assistant, resize: () => resize(),
    shutdown: () => events.get("session_shutdown")?.({}, context), restart: () => events.get("session_start")?.({}, context),
    disposeWidget: () => widget?.dispose?.() };
}

afterEach(() => { for (const tui of running.splice(0)) tui.stop({ preserveScreen: true }); vi.useRealTimers(); vi.unstubAllEnvs(); });

describe("assistant copy hover", () => {
  it("keeps hover working when an active widget is replaced", () => {
    const app = fullscreenFixture();
    app.move("Hello there");
    expect(app.screen().join("\n")).toContain("□ text");
    app.restart();
    app.move("Hello there");
    expect(app.screen().join("\n")).toContain("□ text");
    app.move("Outside message");
    expect(app.screen().join("\n")).not.toContain("□ text");
  });

  it("stops observing hover when its widget is disposed", () => {
    const app = fullscreenFixture();
    app.move("Hello there");
    expect(app.screen().join("\n")).toContain("□ text");
    app.disposeWidget();
    expect(app.screen().join("\n")).not.toContain("□ text");
    app.move("Hello there");
    expect(app.screen().join("\n")).not.toContain("□ text");
    app.restart();
    app.move("Hello there");
    expect(app.screen().join("\n")).toContain("□ text");
  });

  it("removes hover on shutdown and reinstalls it in the next session", () => {
    const app = fullscreenFixture();
    app.move("Hello there");
    expect(app.screen().join("\n")).toContain("□ text");
    app.shutdown();
    expect(app.screen().join("\n")).not.toContain("□ text");
    app.move("Hello there");
    expect(app.screen().join("\n")).not.toContain("□ text");
    app.restart();
    app.move("Hello there");
    expect(app.screen().join("\n")).toContain("□ text");
    app.move("Outside message");
    expect(app.screen().join("\n")).not.toContain("□ text");
  });

  it("stops viewport work through Pi's renderer reference on every reload", () => {
    vi.stubEnv("PI_SUBAGENT_CHILD", "0");
    const app = fullscreenFixture(false, true);
    const viewportTop = vi.spyOn(Object.getPrototypeOf(app.tui) as TuiAltScreen, "viewportTop", "get");
    onTestFinished(() => { app.shutdown(); viewportTop.mockRestore(); });
    const readsOnRender = () => { viewportTop.mockClear(); app.screen(); return viewportTop.mock.calls.length; };
    for (let reload = 0; reload < 3; reload++) {
      app.move("Hello there");
      expect(app.screen().join("\n")).toContain("□ text");
      expect(readsOnRender()).toBeGreaterThan(0);
      app.shutdown();
      expect(app.screen().join("\n")).not.toContain("□ text");
      expect(readsOnRender()).toBe(0);
      if (reload < 2) app.restart();
    }
  });

  it("does not ask Pi to redraw a copy badge after shutdown", async () => {
    vi.useFakeTimers();
    const host = { AssistantMessageComponent, ToolExecutionComponent, Markdown, Spacer };
    onTestFinished(() => disableCopyButtons(host));
    const { md, copied, requestRender } = fixture("Hello there");
    mouse(md, "move");
    const lines = render(md);
    const y = lines.findIndex(line => line.includes("□ text"));
    const x = column(lines[y], "□ text");
    const event: TuiMouseEvent = { type: "click", button: "left", x, y, screenX: x, screenY: y,
      width: 60, height: lines.length, shift: false, alt: false, ctrl: false };
    expect((md as Component).handleMouse?.(event)).toEqual({ handled: true });
    await Promise.resolve();
    expect(copied).toEqual(["Hello there"]);
    expect(render(md).join("\n")).toContain("✓ text");
    disableCopyButtons(host);
    requestRender.mockClear();
    await vi.runAllTimersAsync();
    expect(requestRender).not.toHaveBeenCalled();
  });

  it("preserves OSC 8 link activation while a message is hovered", () => {
    const capabilities = getCapabilities();
    setCapabilities({ ...capabilities, hyperlinks: true });
    try {
      const app = fullscreenFixture();
      app.assistant.updateContent(message("[Link](https://example.test/)"), false);
      app.move("Link");
      const { x, y } = app.at("Link");
      app.send(`\x1b[<0;${x + 1};${y + 1}M`);
      app.send(`\x1b[<0;${x + 1};${y + 1}m`);
      expect(app.opened).toEqual(["https://example.test/"]);
      expect(app.copied).toEqual([]);
    } finally { setCapabilities(capabilities); }
  });

  it("preserves text selection while a message is hovered", async () => {
    const app = fullscreenFixture();
    app.move("Hello there");
    const { x, y } = app.at("Hello there");
    app.send(`\x1b[<0;${x + 1};${y + 1}M`);
    app.send(`\x1b[<32;${x + 5};${y + 1}M`);
    app.send(`\x1b[<0;${x + 5};${y + 1}m`);
    await Promise.resolve();
    expect(app.selected).toEqual(["Hello"]);
    expect(app.copied).toEqual([]);
  });

  it("draws the hover border in the theme's subtle border color", () => {
    const app = fullscreenFixture();
    app.move("Hello there");
    app.screen();
    const frame = app.tui.getScreenLines().filter(row => /[╭│╰]/u.test(row));
    expect(frame).toHaveLength(3);
    expect(frame.every(row => row.includes("\x1b[38;5;245m"))).toBe(true);
    expect(frame.join("\n")).not.toMatch(/\x1b\[(?:4[0-7]|48;|10[0-7])/u);
  });

  it("copies both exact formats through Pi's fullscreen click dispatch", async () => {
    const app = fullscreenFixture();
    app.assistant.updateContent(message("**Hello there**"), false);
    app.move("Hello there");
    for (const label of ["□ text", "□ md"]) {
      const { x, y } = app.at(label);
      app.send(`\x1b[<0;${x + 1};${y + 1}M`);
      app.send(`\x1b[<0;${x + 1};${y + 1}m`);
      await Promise.resolve();
    }
    expect(app.copied).toEqual(["Hello there", "**Hello there**"]);
  });

  it("highlights only the message currently under the pointer", () => {
    const app = fullscreenFixture();
    const second = new AssistantMessageComponent(undefined, false, theme, undefined, 0);
    second.updateContent(message("Second reply"), false);
    app.tui.addChild(second);
    app.move("Hello there");
    expect(app.screen().join("\n").match(/□ text/g)).toHaveLength(1);
    app.move("Second reply");
    const screen = app.screen();
    expect(screen.join("\n").match(/□ text/g)).toHaveLength(1);
    const secondRow = screen.findIndex(line => line.includes("Second reply"));
    const firstRow = screen.findIndex(line => line.includes("Hello there"));
    expect(screen[secondRow + 1]).toContain("□ text");
    expect(screen[firstRow + 1]).not.toContain("□ text");
  });

  it("clears the hover when terminal columns change", () => {
    const app = fullscreenFixture();
    app.move("Hello there");
    expect(app.screen().join("\n")).toContain("□ text");
    app.terminal.columns += 1;
    app.resize();
    expect(app.screen().join("\n")).not.toContain("□ text");
  });

  it("clears the hover on terminal resize", () => {
    const app = fullscreenFixture();
    app.move("Hello there");
    expect(app.screen().join("\n")).toContain("□ text");
    app.terminal.rows += 1;
    app.resize();
    expect(app.screen().join("\n")).toContain("Hello there");
    expect(app.screen().join("\n")).not.toContain("□ text");
  });

  it("clears hover when new output moves the following viewport", () => {
    const app = fullscreenFixture(true);
    app.move("Hello there");
    expect(app.screen().join("\n")).toContain("□ text");
    const before = app.tui.viewportTop;
    app.tui.addChild(new Text("New output", 0, 0));
    app.tui.requestRender();
    app.screen();
    expect(app.tui.viewportTop).toBeGreaterThan(before);
    expect(app.screen().join("\n")).toContain("Hello there");
    expect(app.screen().join("\n")).not.toContain("□ text");
  });

  it("clears the hover when the transcript scrolls outside input dispatch", () => {
    const app = fullscreenFixture(true);
    app.move("Hello there");
    expect(app.screen().join("\n")).toContain("□ text");
    const before = app.tui.viewportTop;
    app.tui.scrollBy(-1);
    expect(app.tui.viewportTop).toBe(before - 1);
    app.tui.scrollToBottom();
    expect(app.screen().join("\n")).toContain("Hello there");
    expect(app.screen().join("\n")).not.toContain("□ text");
  });

  it("clears the hover on keyboard scrolling", () => {
    const app = fullscreenFixture(true);
    app.move("Hello there");
    expect(app.screen().join("\n")).toContain("□ text");
    const before = app.tui.viewportTop;
    app.send("\x1b[5~");
    expect(app.tui.viewportTop).toBeLessThan(before);
    app.send("\x1b[6~");
    expect(app.screen().join("\n")).toContain("Hello there");
    expect(app.screen().join("\n")).not.toContain("□ text");
  });

  it("clears the hover when the mouse wheel scrolls", () => {
    const app = fullscreenFixture();
    app.move("Hello there");
    expect(app.screen().join("\n")).toContain("□ text");
    const { x, y } = app.at("Outside message");
    app.send(`\x1b[<65;${x + 1};${y + 1}M`);
    expect(app.screen().join("\n")).not.toContain("□ text");
  });

  it("clears the hover on legacy wheel input", () => {
    const app = fullscreenFixture();
    app.move("Hello there");
    expect(app.screen().join("\n")).toContain("□ text");
    const { x, y } = app.at("Outside message");
    app.send(`\x1b[M${String.fromCharCode(32 + 65, x + 33, y + 33)}`);
    expect(app.screen().join("\n")).not.toContain("□ text");
  });

  it("clears the hover when terminal focus is lost", () => {
    const app = fullscreenFixture();
    app.move("Hello there");
    expect(app.screen().join("\n")).toContain("□ text");
    app.send("\x1b[O");
    expect(app.screen().join("\n")).not.toContain("□ text");
  });

  it("clears the hover when motion reaches another component", () => {
    const app = fullscreenFixture();
    app.move("Hello there");
    expect(app.screen().join("\n")).toContain("□ text");
    app.move("Outside message");
    expect(app.screen().join("\n")).not.toContain("□ text");
  });

  it("copies from the last text label cell but not the following gap", async () => {
    const { md, copied } = fixture("**Bold**");
    render(md);
    mouse(md, "move");
    const lines = render(md);
    const y = lines.findIndex(line => line.includes("□ text"));
    const x = column(lines[y], "□ text");
    const clickAt = (col: number) => (md as Component).handleMouse?.({ type: "click", button: "left", x: col, y, screenX: col, screenY: y, width: 60, height: lines.length, shift: false, alt: false, ctrl: false });
    expect(clickAt(x + 5)).toEqual({ handled: true });
    await Promise.resolve();
    expect(copied).toEqual(["Bold"]);
    expect(clickAt(x + 6)).toBeUndefined();
    expect(copied).toEqual(["Bold"]);
  });

  it("does not activate stale hitboxes after hover moves to another message", async () => {
    const first = fixture("**First**");
    const second = new AssistantMessageComponent(undefined, false, theme, undefined, 0);
    second.updateContent(message("Second"), false);
    const children = (second as unknown as { contentContainer: { children: Component[] } }).contentContainer.children;
    const other = children.find((child): child is Markdown => child instanceof Markdown);
    if (!other) throw new Error("assistant has no Markdown");
    render(first.md);
    mouse(first.md, "move");
    const lines = render(first.md);
    const y = lines.findIndex(line => line.includes("□ md"));
    const x = column(lines[y], "□ md");
    render(other);
    mouse(other, "move");
    const event: TuiMouseEvent = { type: "click", button: "left", x, y, screenX: x, screenY: y, width: 60, height: lines.length, shift: false, alt: false, ctrl: false };
    expect((first.md as Component).handleMouse?.(event)).toBeUndefined();
    await Promise.resolve();
    expect(first.copied).toEqual([]);
  });

  it("highlights all text parts of the same assistant message", () => {
    const { assistant } = fixture("First part");
    const response = message("```\nFirst part\n```");
    response.content.push({ type: "text", text: "Second part" });
    assistant.updateContent(response, false);
    const children = (assistant as unknown as { contentContainer: { children: Component[] } }).contentContainer.children;
    const parts = children.filter((child): child is Markdown => child instanceof Markdown);
    expect(parts).toHaveLength(2);
    parts.forEach(part => render(part));
    mouse(parts[0], "move");
    expect(render(parts[0]).join("\n")).toContain("□ text");
    expect(render(parts[1]).join("\n")).toContain("□ text");
  });

  it("does not schedule another render for motion within the same message", () => {
    const { md, requestRender } = fixture("Hello there");
    render(md);
    mouse(md, "move");
    expect(requestRender).toHaveBeenCalledTimes(1);
    mouse(md, "move", 2, 1);
    expect(requestRender).toHaveBeenCalledTimes(1);
  });

  it("reveals controls on pointer motion without consuming it", () => {
    const { md, requestRender } = fixture("Hello there");
    render(md);
    expect(mouse(md, "move")).toBeUndefined();
    expect(render(md).join("\n")).toContain("□ text");
    expect(render(md).join("\n")).toContain("□ md");
    expect(requestRender).toHaveBeenCalled();
  });

  it("shows the message timestamp in the system time zone to the left of the controls", () => {
    vi.useFakeTimers();
    vi.stubEnv("TZ", "America/New_York");
    vi.setSystemTime(new Date("2024-01-03T18:00:00Z"));
    const { md } = fixture("Hello", Date.UTC(2024, 0, 3, 8, 15));
    render(md);
    mouse(md, "move");
    const row = render(md).find(line => line.includes("□ text"));
    expect(row).toMatch(/^╰Jan 3 03:15─+□ text───□ md╯$/u);
  });

  it("updates the timestamp label when the system time zone changes", () => {
    vi.useFakeTimers();
    vi.stubEnv("TZ", "UTC");
    vi.setSystemTime(new Date("2024-01-03T18:00:00Z"));
    const { md } = fixture("Time zone change", Date.UTC(2024, 0, 3, 8, 15));
    render(md);
    mouse(md, "move");
    expect(render(md).join("\n")).toMatch(/Jan 3 08:15.*□ text/);
    vi.stubEnv("TZ", "America/New_York");
    expect(render(md).join("\n")).toMatch(/Jan 3 03:15.*□ text/);
  });

  it("keeps the message date when the local day changes", () => {
    vi.useFakeTimers();
    vi.stubEnv("TZ", "UTC");
    vi.setSystemTime(new Date("2024-01-03T23:59:00Z"));
    const { md } = fixture("Before midnight", Date.UTC(2024, 0, 3, 8, 15));
    render(md);
    mouse(md, "move");
    expect(render(md).join("\n")).toMatch(/Jan 3 08:15.*□ text/);
    vi.setSystemTime(new Date("2024-01-04T00:01:00Z"));
    expect(render(md).join("\n")).toMatch(/Jan 3 08:15.*□ text/);
  });

  it("uses the local date rather than the UTC date", () => {
    vi.useFakeTimers();
    vi.stubEnv("TZ", "America/New_York");
    vi.setSystemTime(new Date("2024-01-03T02:00:00Z"));
    const { md } = fixture("Same local day", Date.UTC(2024, 0, 3, 2, 0));
    render(md);
    mouse(md, "move");
    const row = render(md).find(line => line.includes("□ text"));
    expect(row).toMatch(/^╰Jan 2 21:00.*□ text/u);
  });

  it("adds the local month and day when the message was sent on an earlier day", () => {
    vi.useFakeTimers();
    vi.stubEnv("TZ", "America/New_York");
    vi.setSystemTime(new Date("2024-01-03T02:00:00Z"));
    const { md } = fixture("Yesterday", Date.UTC(2024, 0, 1, 8, 15));
    render(md);
    mouse(md, "move");
    expect(render(md).find(line => line.includes("□ text"))).toMatch(/^╰Jan 1 03:15.*□ text/u);
  });

  it("keeps extremely narrow layouts within the terminal width", () => {
    const { md } = fixture("Hi", undefined, true, 0);
    const two = render(md, 2);
    expect(two.every(line => visibleWidth(line) <= 2)).toBe(true);
    expect(two.join("\n")).not.toContain("□ text");
    const fifteen = render(md, 15);
    const event: TuiMouseEvent = { type: "move", button: "none", x: 1, y: 1, screenX: 1, screenY: 1, width: 15, height: fifteen.length, shift: false, alt: false, ctrl: false };
    (md as Component).handleMouse?.(event);
    const hovered = render(md, 15);
    expect(hovered.every(line => visibleWidth(line) <= 15)).toBe(true);
    expect(hovered.join("\n")).toContain("□ text");
    const fourteen = render(md, 14);
    expect(fourteen.every(line => visibleWidth(line) <= 14)).toBe(true);
    expect(fourteen.join("\n")).not.toContain("□ text");
  });

  it("keeps controls without reflow when the timestamp does not fit", () => {
    vi.useFakeTimers();
    vi.stubEnv("TZ", "UTC");
    vi.setSystemTime(new Date("2024-01-03T18:00:00Z"));
    const { md } = fixture("Hello", Date.UTC(2024, 0, 3, 8, 15));
    const before = render(md, 26);
    const event: TuiMouseEvent = { type: "move", button: "none", x: 1, y: 1, screenX: 1, screenY: 1, width: 26, height: before.length, shift: false, alt: false, ctrl: false };
    (md as Component).handleMouse?.(event);
    const after = render(md, 26);
    expect(after.join("\n")).toContain("□ text");
    expect(after.join("\n")).not.toContain("08:15");
    const controls = after.find(line => line.includes("□ text"))!;
    expect(column(controls, "□ text")).toBe(12);
    expect(column(controls, "□ md")).toBe(21);
    expect(after).toHaveLength(before.length);
    expect(after.findIndex(line => line.includes("Hello"))).toBe(before.findIndex(line => line.includes("Hello")));
    expect(after.every(line => visibleWidth(line) <= 26)).toBe(true);
  });

  it("keeps a complete border around extra block action rows at narrow widths", () => {
    vi.useFakeTimers();
    vi.stubEnv("TZ", "UTC");
    vi.setSystemTime(new Date("2024-01-03T18:00:00Z"));
    const { md } = fixture("```js\nx()\n```\n\nEnd", Date.UTC(2024, 0, 1, 8, 15));
    const before = render(md, 26);
    const event: TuiMouseEvent = { type: "move", button: "none", x: 1, y: 1, screenX: 1, screenY: 1, width: 26, height: before.length, shift: false, alt: false, ctrl: false };
    (md as Component).handleMouse?.(event);
    const after = render(md, 26);
    expect(after).toHaveLength(before.length);
    for (const line of after.slice(1, -1)) {
      expect(line).toMatch(/^│.*│$/);
      expect(visibleWidth(line)).toBe(26);
    }
    expect(after.join("\n").match(/□ text/g)).toHaveLength(2);
  });

  it("copies the right block when the narrow row omits its timestamp", async () => {
    vi.useFakeTimers();
    vi.stubEnv("TZ", "UTC");
    vi.setSystemTime(new Date("2024-01-03T18:00:00Z"));
    const { md, copied } = fixture("Intro\n\n```js\nx()\n```\n\nEnd", Date.UTC(2024, 0, 1, 8, 15));
    const before = render(md, 26);
    const motion: TuiMouseEvent = { type: "move", button: "none", x: 1, y: 1, screenX: 1, screenY: 1, width: 26, height: before.length, shift: false, alt: false, ctrl: false };
    (md as Component).handleMouse?.(motion);
    const after = render(md, 26);
    const y = after.findIndex(line => line.includes("□ md"));
    const x = after[y].indexOf("□ md");
    expect(x).toBe(21);
    expect(after[y]).not.toContain("Jan 1 08:15");
    expect((md as Component).handleMouse?.({ ...motion, type: "click", button: "left", x, y, screenX: x, screenY: y, height: after.length })).toEqual({ handled: true });
    await Promise.resolve();
    expect(copied).toEqual(["```js\nx()\n```"]);
  });

  it("drops an earlier date at narrow widths without hover reflow", () => {
    vi.useFakeTimers();
    vi.stubEnv("TZ", "UTC");
    vi.setSystemTime(new Date("2024-01-03T18:00:00Z"));
    const { md } = fixture("Hello", Date.UTC(2024, 0, 1, 8, 15));
    const before = render(md, 26);
    const event: TuiMouseEvent = { type: "move", button: "none", x: 1, y: 1, screenX: 1, screenY: 1, width: 26, height: before.length, shift: false, alt: false, ctrl: false };
    (md as Component).handleMouse?.(event);
    const after = render(md, 26);
    expect(after.join("\n")).not.toContain("Jan 1 08:15");
    expect(after.join("\n")).toContain("□ text");
    expect(after).toHaveLength(before.length);
    expect(after.findIndex(line => line.includes("Hello"))).toBe(before.findIndex(line => line.includes("Hello")));
    expect(after.every(line => visibleWidth(line) <= 26)).toBe(true);
  });

  it("preserves wide and combining text cells when the border appears", () => {
    const text = "界界 café e\u0301";
    const { md } = fixture(text);
    const before = render(md);
    mouse(md, "move");
    const after = render(md);
    const beforeRow = before.findIndex(line => line.includes(text));
    const afterRow = after.findIndex(line => line.includes(text));
    expect(beforeRow).toBeGreaterThanOrEqual(0);
    expect(afterRow).toBe(beforeRow);
    expect(visibleWidth(after[afterRow].slice(0, after[afterRow].indexOf(text)))).toBe(visibleWidth(before[beforeRow].slice(0, before[beforeRow].indexOf(text))));
    expect(after.every(line => visibleWidth(line) <= 60)).toBe(true);
  });

  it("draws a border without moving text even when the last line is full", () => {
    const text = "First line\n\n" + "x".repeat(55);
    const { md } = fixture(text);
    const before = render(md);
    mouse(md, "move");
    const after = render(md);
    expect(after[0]).toMatch(/^╭─+╮$/u);
    expect(after.at(-1)).toMatch(/^╰.*□ text───□ md╯$/u);
    expect(after.filter(line => line.includes("First line"))[0]).toMatch(/^│.*│$/);
    expect(after).toHaveLength(before.length);
    expect(after.every(line => visibleWidth(line) <= 60)).toBe(true);
    for (const fragment of ["First line", "x".repeat(55)]) {
      const oldRow = before.findIndex(line => line.includes(fragment));
      const newRow = after.findIndex(line => line.includes(fragment));
      expect(newRow).toBe(oldRow);
      expect(after[newRow].indexOf(fragment)).toBe(before[oldRow].indexOf(fragment));
    }
  });

  it("aligns reply text with reasoning and uses the outline as the single spacer", () => {
    vi.stubEnv("TZ", "UTC");
    initTheme(undefined, false);
    const { assistant } = fixture("Hello", Date.UTC(2024, 0, 3, 8, 15));
    const response = message("Hello", Date.UTC(2024, 0, 3, 8, 15));
    response.content.unshift({ type: "thinking", thinking: "Thinking about it" });
    assistant.updateContent(response, false);
    const children = (assistant as unknown as { contentContainer: { children: Component[] } }).contentContainer.children;
    const md = children.find((child): child is Markdown => child instanceof Markdown)!;
    const before = assistant.render(60).map(stripTerminalSequences);
    const thinking = before.findIndex(line => line.includes("Thinking about it"));
    expect(thinking).toBeGreaterThanOrEqual(0);
    expect(before[thinking].indexOf("Thinking about it")).toBe(1);
    expect(before[thinking + 1]).toBe(" ".repeat(60));
    expect(before[thinking + 2]).toBe(` Hello${" ".repeat(54)}`);
    expect(before[thinking + 3]).toBe(" ".repeat(60));
    mouse(md, "move");
    const after = assistant.render(60).map(stripTerminalSequences);
    expect(after[thinking + 1]).toBe(`╭${"─".repeat(58)}╮`);
    expect(after[thinking + 2]).toBe(`│Hello${" ".repeat(53)}│`);
    expect(after[thinking + 3]).toMatch(/^╰Jan 3 08:15─+□ text───□ md╯$/u);
    expect(after).toHaveLength(before.length);
  });

  it("wraps framed text across the full width between the edge cells", () => {
    const { md } = fixture("ABCDEFGHIJKLMNOPQR");
    mouse(md, "move");
    const lines = render(md, 20);
    expect(lines).toContain("│ABCDEFGHIJKLMNOPQR│");
    expect(lines.every(line => visibleWidth(line) <= 20)).toBe(true);
  });

  it("restores unframed padding after fullscreen mode changes at matching inner widths", () => {
    const text = "x".repeat(58);
    const { md, setFullscreen } = fixture(text, undefined, false);
    const original = new Markdown(text, 1, 0, theme);
    const regular = original.render(58).map(stripTerminalSequences);
    expect(render(md, 58)).toEqual(regular);
    setFullscreen(true);
    mouse(md, "move");
    expect(render(md, 60)).toContain(`│${text}│`);
    setFullscreen(false);
    expect(render(md, 58)).toEqual(regular);
  });

  it("leaves regular mode's Markdown output untouched", () => {
    const source = "Hello **world**\n\n```js\nx()\n```";
    const { md } = fixture(source, undefined, false);
    const original = new Markdown(source, 1, 0, theme);
    expect(md.render(60)).toEqual(original.render(60));
    mouse(md, "move");
    expect(md.render(60)).toEqual(original.render(60));
  });

  it("reserves a row below the reply with today's date left and buttons right", () => {
    vi.useFakeTimers();
    vi.stubEnv("TZ", "UTC");
    vi.setSystemTime(new Date("2024-01-03T18:00:00Z"));
    const { md } = fixture("Hello", Date.UTC(2024, 0, 3, 8, 15));
    const before = render(md);
    mouse(md, "move");
    const after = render(md);
    const textRow = after.findIndex(line => line.includes("Hello"));
    expect(after).toHaveLength(before.length);
    expect(before.findIndex(line => line.includes("Hello"))).toBe(textRow);
    expect(after[textRow]).not.toContain("□ text");
    expect(after[textRow + 1]).toMatch(/^╰Jan 3 08:15─+□ text───□ md╯$/u);
    expect(before[textRow + 1]).not.toContain("□ text");
  });

  it("shows today's local date beside the time", () => {
    vi.useFakeTimers();
    vi.stubEnv("TZ", "America/New_York");
    vi.setSystemTime(new Date("2024-01-03T18:00:00Z"));
    const { md } = fixture("Today", Date.UTC(2024, 0, 3, 8, 15));
    mouse(md, "move");
    expect(render(md).join("\n")).toContain("Jan 3 03:15");
  });

  it.each([0, 1, 3])("aligns controls with framed text for %i-cell Markdown padding", padding => {
    vi.stubEnv("TZ", "UTC");
    const { md } = fixture("Hello", Date.UTC(2024, 0, 3, 8, 15), true, padding);
    mouse(md, "move");
    const lines = render(md);
    const text = lines.find(line => line.includes("Hello"))!;
    const row = lines.find(line => line.includes("□ text"))!;
    expect(column(row, "Jan 3 08:15")).toBe(text.indexOf("Hello"));
    expect(column(row, "Jan 3 08:15")).toBe(1);
    expect(column(row, "□ md") + 4).toBe(59);
  });

  it("falls back to a one-cell inset when Markdown padding is unavailable", () => {
    vi.stubEnv("TZ", "UTC");
    const { md } = fixture("Hello", Date.UTC(2024, 0, 3, 8, 15), true, 3);
    mouse(md, "move");
    render(md); // Prime Markdown's own cache before simulating an inaccessible field.
    const internals = md as unknown as { paddingX?: number };
    delete internals.paddingX;
    const row = render(md).find(line => line.includes("□ text"))!;
    expect(column(row, "Jan 3 08:15")).toBe(2);
    expect(column(row, "□ md") + 4).toBe(58);
  });

  it.each([[28, 26], [16, 15]])("drops time before reducing an unavailable-padding fallback at width %i", (width, groupEnd) => {
    vi.stubEnv("TZ", "UTC");
    const { md } = fixture("Hi", Date.UTC(2024, 0, 3, 8, 15), true, 3);
    mouse(md, "move");
    render(md, width); // Prime Markdown's cache at this width before hiding its padding.
    delete (md as unknown as { paddingX?: number }).paddingX;
    const row = render(md, width).find(line => line.includes("□ text"))!;
    expect(row).not.toContain("Jan 3 08:15");
    expect(column(row, "□ md") + 4).toBe(groupEnd);
    expect(visibleWidth(row)).toBe(width);
  });

  it("keeps controls aligned when the original Markdown padding is large", () => {
    const { md } = fixture("Hi", undefined, true, 3);
    mouse(md, "move");
    const row = render(md, 21).find(line => line.includes("□ text"))!;
    expect(visibleWidth(row)).toBe(21);
    expect(column(row, "□ text")).toBe(7);
    expect(column(row, "□ md") + 4).toBe(20);
  });

  it("keeps controls and drops the date when the two no longer fit", () => {
    vi.stubEnv("TZ", "UTC");
    const { md } = fixture("Hi", Date.UTC(2024, 0, 3, 8, 15));
    const move = (width: number) => {
      const lines = render(md, width);
      (md as Component).handleMouse?.({ type: "move", button: "none", x: 1, y: 1, screenX: 1, screenY: 1, width, height: lines.length, shift: false, alt: false, ctrl: false });
      return render(md, width);
    };
    const minimum = move(15);
    expect(minimum.find(line => line.includes("□ text"))).toBe("╰□ text───□ md╯");
    expect(minimum.every(line => visibleWidth(line) <= 15)).toBe(true);
    const sixteen = move(16);
    expect(column(sixteen.find(line => line.includes("□ text"))!, "□ md") + 4).toBe(15);
    const seventeen = move(17);
    expect(column(seventeen.find(line => line.includes("□ text"))!, "□ md") + 4).toBe(16);
    const narrow = move(26);
    expect(narrow.join("\n")).toContain("□ text");
    expect(narrow.join("\n")).not.toContain("Jan 3 08:15");
    const fits = move(27);
    expect(fits.find(line => line.includes("□ text"))).toMatch(/^╰Jan 3 08:15─□ text───□ md╯$/u);
  });

  it.each([80, 30])("ends the natural-width controls at the reply margin at width %i", width => {
    vi.stubEnv("TZ", "UTC");
    const { md } = fixture("Hello", Date.UTC(2024, 0, 3, 8, 15));
    const before = render(md, width);
    (md as Component).handleMouse?.({ type: "move", button: "none", x: 1, y: 1, screenX: 1, screenY: 1, width, height: before.length, shift: false, alt: false, ctrl: false });
    const lines = render(md, width);
    const row = lines.find(line => line.includes("□ text"))!;
    expect(row).toBe(`╰Jan 3 08:15${"─".repeat(width - 26)}□ text───□ md╯`);
    expect(visibleWidth(row)).toBe(width);
  });

  it.each([80, 30])("keeps both labels in place when either icon flips at width %i", async width => {
    vi.stubEnv("TZ", "UTC");
    const { md, copied } = fixture("**Bold**", Date.UTC(2024, 0, 3, 8, 15));
    const before = render(md, width);
    const event: TuiMouseEvent = { type: "move", button: "none", x: 1, y: 1, screenX: 1, screenY: 1, width, height: before.length, shift: false, alt: false, ctrl: false };
    (md as Component).handleMouse?.(event);
    const lines = render(md, width);
    const y = lines.findIndex(line => line.includes("□ text"));
    const initial = lines[y];
    const textX = width - 14;
    const mdX = width - 5;
    const click = (x: number) => (md as Component).handleMouse?.({ ...event, type: "click", button: "left", x, y, screenX: x, screenY: y });
    expect(click(textX)).toEqual({ handled: true });
    await Promise.resolve();
    expect(render(md, width)[y]).toBe(initial.replace("□ text", "✓ text"));
    expect(click(mdX)).toEqual({ handled: true });
    await Promise.resolve();
    expect(render(md, width)[y]).toBe(initial.replace("□ md", "✓ md"));
    expect(copied).toEqual(["Bold", "**Bold**"]);
  });

  it("limits click targets to the natural labels and leaves all three gap cells to pi", async () => {
    vi.stubEnv("TZ", "UTC");
    const { md, copied } = fixture("**Bold**", Date.UTC(2024, 0, 3, 8, 15));
    mouse(md, "move");
    const lines = render(md);
    const y = lines.findIndex(line => line.includes("□ text"));
    const click = (x: number) => (md as Component).handleMouse?.({ type: "click", button: "left", x, y, screenX: x, screenY: y, width: 60, height: lines.length, shift: false, alt: false, ctrl: false });
    for (const x of [1, 25, 45, 52, 53, 54, 59]) expect(click(x)).toBeUndefined();
    expect(copied).toEqual([]);
    for (const x of [46, 51, 55, 58]) expect(click(x)).toEqual({ handled: true });
    await Promise.resolve();
    expect(copied).toEqual(["Bold", "Bold", "**Bold**", "**Bold**"]);
  });

  it("moves click targets with the buttons and leaves the rest to pi", async () => {
    vi.stubEnv("TZ", "UTC");
    const { md, copied } = fixture("**Bold**", Date.UTC(2024, 0, 3, 8, 15));
    mouse(md, "move");
    const lines = render(md);
    const y = lines.findIndex(line => line.includes("□ text"));
    const textX = column(lines[y], "□ text");
    const mdX = column(lines[y], "□ md");
    const timeX = column(lines[y], "Jan 3 08:15");
    expect(timeX).toBe(1);
    expect(textX).toBe(46);
    expect(mdX).toBe(55);
    const click = (x: number, row = y) => (md as Component).handleMouse?.({ type: "click", button: "left", x, y: row, screenX: x, screenY: row, width: 60, height: lines.length, shift: false, alt: false, ctrl: false });
    expect(click(timeX)).toBeUndefined();
    expect(click(timeX + 15)).toBeUndefined();
    expect(click(0)).toBeUndefined();
    expect(click(1, y - 1)).toBeUndefined();
    expect(click(mdX - 1)).toBeUndefined();
    expect(click(textX)).toEqual({ handled: true });
    await Promise.resolve();
    const confirmed = render(md)[y];
    expect(column(confirmed, "✓ text")).toBe(textX);
    expect(column(confirmed, "□ md")).toBe(mdX);
    expect(click(mdX)).toEqual({ handled: true });
    await Promise.resolve();
    expect(copied).toEqual(["Bold", "**Bold**"]);
  });

  it("hides controls, time and border without a pointer", () => {
    const { md } = fixture("Hello there");
    const lines = render(md).join("\n");
    expect(lines).toContain("Hello there");
    expect(lines).not.toContain("□ text");
    expect(lines).not.toContain("□ md");
    expect(lines).not.toContain("08:15");
    expect(lines).not.toMatch(/[╭╮╰╯─│]/u);
  });
});
