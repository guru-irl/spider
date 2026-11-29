import { AssistantMessageComponent, CustomEditor, ToolExecutionComponent, UserMessageComponent, Theme, initTheme } from "@earendil-works/pi-coding-agent";
import { Box, Markdown, MouseRegion, Spacer, Text, TuiAltScreen, stripTerminalSequences, visibleWidth, type Component, type Terminal } from "@earendil-works/pi-tui";
import { afterEach, expect, it } from "vitest";
import { registerInputBand } from "./index.js";
import { registerCopyButtons } from "../copy-buttons/index.js";
import glass from "../../../herdr/assets/themes/dracula-plus-glass.json" with { type: "json" };

const colors = Object.fromEntries(Object.entries(glass.colors).map(([role, value]) => [role, glass.vars[value as keyof typeof glass.vars] ?? value]));
const theme = new Theme(colors as ConstructorParameters<typeof Theme>[0], colors as ConstructorParameters<typeof Theme>[1], "truecolor");
const timestamp = Date.parse("2024-01-03T08:15:00Z");
const START = "\x1b]133;A\x07";
const END = "\x1b]133;B\x07\x1b]133;C\x07";
let stop: (() => void) | undefined;

function fixture(User = UserMessageComponent, config: Record<string, unknown> = {}) {
  initTheme("dark");
  let input: (data: string) => void = () => {};
  const terminal = { columns: 48, rows: 24, kittyProtocolActive: false,
    start: (onInput: (data: string) => void) => { input = onInput; }, stop() {}, write() {}, hideCursor() {}, showCursor() {},
    moveBy() {}, clearLine() {}, clearFromCursor() {}, clearScreen() {}, setTitle() {}, setProgress() {}, setProgramStatus() {}, drainInput: async () => {},
  } satisfies Terminal;
  const tui = new TuiAltScreen(terminal, false);
  const handlers = new Map<string, Array<(event: any, ctx: any) => void>>();
  const pi = { on: (name: string, handler: (event: any, ctx: any) => void) => handlers.set(name, [...(handlers.get(name) ?? []), handler]) };
  const ctx = { cwd: "/project", mode: "tui", hasUI: true, sessionManager: { getEntry: () => undefined },
    ui: { theme, setEditorComponent() {}, getEditorComponent: () => undefined, notify() {},
      setWidget: (_key: string, make: (tui: TuiAltScreen) => Component) => { make(tui); } } };
  const emit = (name: string, event: unknown) => handlers.get(name)?.forEach(handler => handler(event, ctx));
  registerInputBand(pi as never, { CustomEditor, UserMessageComponent: User, Box, Markdown, Text }, () => config);
  registerCopyButtons(pi as never, { AssistantMessageComponent, ToolExecutionComponent, Markdown, Spacer }, () => ({}), async () => {});
  emit("session_start", { reason: "startup" });
  tui.start();
  stop = () => { emit("session_shutdown", { reason: "reload" }); tui.stop({ preserveScreen: true }); };
  const live = (text: string) => {
    const message = { role: "user", content: [{ type: "text", text }], timestamp };
    emit("message_start", { message });
    const component = new User(text);
    emit("message_end", { message });
    tui.addChild(component);
    return component;
  };
  const move = (text: string) => {
    tui.renderNow();
    const lines = tui.getScreenLines().map(stripTerminalSequences);
    const y = lines.findIndex(line => line.includes(text));
    if (y < 0) throw new Error(`Not on screen: ${text}`);
    const x = lines[y].indexOf(text);
    input(`\x1b[<35;${x + 1};${y + 1}M`);
  };
  return { live, move };
}

afterEach(() => { stop?.(); stop = undefined; });

it("renders one sent line as three band rows at rest and on hover", () => {
  const app = fixture();
  const message = app.live("Hello there");
  const before = message.render(48);
  const plain = before.map(stripTerminalSequences);
  expect(plain).toEqual([`▗${"▄".repeat(47)}`, `▐ ❯ Hello there${" ".repeat(33)}`, `▝${"▀".repeat(47)}`]);
  expect(before[0]).toContain(START);
  expect(before.at(-1)).toContain(END);
  app.move("Hello there");
  const after = message.render(48);
  expect(after).toEqual(before);
  expect(after.map(stripTerminalSequences).join("\n")).not.toMatch(/[╭╮╰╯]|\d\d:\d\d/u);
});

it("adds only text rows for wrapped sent messages", () => {
  const app = fixture();
  const message = app.live("A long message that wraps across multiple rows and keeps all the words in the sent band.");
  const before = message.render(48);
  const plain = before.map(stripTerminalSequences);
  expect(plain).toHaveLength(5);
  expect(plain[0]).toBe(`▗${"▄".repeat(47)}`);
  expect(plain[1]).toMatch(/^▐ ❯ A long message/u);
  expect(plain.slice(2, -1).every(row => row.startsWith("▐   "))).toBe(true);
  expect(plain.slice(1, -1).map(row => row.slice(1).trim()).join(" ").replace(/^❯ /u, ""))
    .toBe("A long message that wraps across multiple rows and keeps all the words in the sent band.");
  expect(plain[4]).toBe(`▝${"▀".repeat(47)}`);
  expect(plain.every(row => visibleWidth(row) === 48)).toBe(true);
  app.move("A long message");
  expect(message.render(48)).toEqual(before);
});

it("keeps Pi's narrow sent-message fallback without painting a band", () => {
  const app = fixture();
  const rows = app.live("Slim").render(5);
  expect(rows.every(row => visibleWidth(row) <= 5)).toBe(true);
  const plain = rows.map(stripTerminalSequences).join("\n");
  expect(plain).not.toMatch(/[▗▐▝❯]/u);
  expect(plain.replace(/\s/gu, "")).toBe("Slim");
});

it("leaves clicks outside Pi's own targets to its enclosing mouse region", () => {
  const app = fixture();
  const message = app.live("Clickable");
  app.move("Clickable");
  const click = { type: "click" as const, button: "left" as const, x: 2, y: 1, screenX: 2, screenY: 1, width: 48, height: 3, shift: false, alt: false, ctrl: false };
  expect(message.handleMouse(click)).toBeUndefined();
  let expanded = false;
  const region = new MouseRegion(message, () => { expanded = true; return { handled: true }; });
  expect(region.handleMouse(click)).toMatchObject({ handled: true });
  expect(expanded).toBe(true);
});

it("makes legacy time and mouse wrappers inert when a new session starts", () => {
  class LegacyUser extends UserMessageComponent {}
  const proto = LegacyUser.prototype as any;
  const slot = { options: { live: { pending: { text: "Reloaded", timestamp } } }, times: new WeakMap(),
    frames: new WeakMap(), mouse: (_component: unknown, _event: unknown, _previous: unknown) => ({ handled: true }) };
  const rebuild = proto.rebuild;
  const handleMouse = proto.handleMouse;
  Object.defineProperty(proto, Symbol.for("spider.transcript.user-time"), { value: slot });
  Object.defineProperty(proto, Symbol.for("spider.transcript.user-hover-mouse"), { value: true });
  proto.rebuild = function () {
    rebuild.call(this);
    if (slot.options?.live.pending) slot.times.set(this, slot.options.live.pending.timestamp);
  };
  proto.handleMouse = function (event: Parameters<NonNullable<Component["handleMouse"]>>[0]) {
    return slot.mouse ? slot.mouse(this, event, handleMouse) : handleMouse?.call(this, event);
  };
  const app = fixture(LegacyUser);
  const message = app.live("Reloaded");
  expect(message.render(48)).toHaveLength(3);
  app.move("Reloaded");
  expect(message.render(48).map(stripTerminalSequences).join("\n")).not.toMatch(/[╭╮╰╯]|\d\d:\d\d/u);
  const click = { type: "click" as const, button: "left" as const, x: 2, y: 1, screenX: 2, screenY: 1, width: 48, height: 3, shift: false, alt: false, ctrl: false };
  expect(message.handleMouse(click)).toBeUndefined();
});

it("restores stock sent-message styling when the band is disabled", () => {
  const stock = new UserMessageComponent("Stock").render(48);
  const app = fixture(UserMessageComponent, { "ui.inputBand": false });
  const message = app.live("Stock");
  expect(message.render(48)).toEqual(stock);
  app.move("Stock");
  expect(message.render(48)).toEqual(stock);
});
