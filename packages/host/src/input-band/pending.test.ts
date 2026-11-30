import { CustomEditor, InteractiveMode, Theme, initTheme, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Container, ScrollView, Spacer, Text, TruncatedText, TuiAltScreen, VStack, stripTerminalSequences, visibleWidth, type Terminal } from "@earendil-works/pi-tui";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { registerInputBand } from "./index.js";
import glass from "../../../herdr/assets/themes/dracula-plus-glass.json" with { type: "json" };

const colors = Object.fromEntries(Object.entries(glass.colors).map(([role, value]) => [role, glass.vars[value as keyof typeof glass.vars] ?? value]));
const theme = new Theme(colors as ConstructorParameters<typeof Theme>[0], colors as ConstructorParameters<typeof Theme>[1], "truecolor");
const plain = (rows: readonly string[]) => rows.map(row => stripTerminalSequences(row).trimEnd());
const bottom = `▘${"▀".repeat(31)}`;
const dim = "\x1b[38;2;155;155;156m";
const strip = "\x1b[48;2;16;16;18m";
const piShowStatus = (InteractiveMode.prototype as any).showStatus;
let stop: (() => void) | undefined;
beforeEach(() => { vi.stubEnv("COLORTERM", "truecolor"); initTheme("dark"); });
afterEach(() => { stop?.(); stop = undefined; vi.unstubAllEnvs(); });

function activate(config: Record<string, unknown> = {}, Interactive = InteractiveMode, currentTheme: () => Theme | undefined = () => theme) {
  const handlers = new Map<string, (event: unknown, ctx: unknown) => void>();
  const pi = { on: (event: string, handler: (event: unknown, ctx: unknown) => void) => handlers.set(event, handler) } as unknown as ExtensionAPI;
  const ctx = { cwd: "/project", mode: "tui", hasUI: true, ui: { get theme() { return currentTheme(); }, setEditorComponent() {}, getEditorComponent: () => undefined } };
  registerInputBand(pi, { CustomEditor, InteractiveMode: Interactive, Spacer, TruncatedText }, () => config);
  handlers.get("session_start")?.({ reason: "startup" }, ctx);
  return () => handlers.get("session_shutdown")?.({ reason: "reload" }, ctx);
}

function mode(steering = ["Check the result"], followUp = ["Summarize it"], Interactive = InteractiveMode) {
  let steer = steering.slice(), follow = followUp.slice();
  let text = "draft";
  const instance = Object.create(Interactive.prototype) as any;
  Object.assign(instance, {
    pendingMessagesContainer: new Container(), pendingBashComponents: [], compactionQueuedMessages: [],
    runtimeHost: { session: {
      getSteeringMessages: () => steer, getFollowUpMessages: () => follow,
      clearQueue: () => { const result = { steering: steer, followUp: follow }; steer = []; follow = []; return result; },
    } },
    editor: { getText: () => text, setText: (next: string) => { text = next; } },
    getAppKeyDisplay: () => "Option+Up",
  });
  return { instance, getText: () => text };
}

it("draws steering and follow-up bands with matching top and bottom padding", () => {
  stop = activate({ "ui.icons": "nerd" });
  const { instance } = mode();
  instance.updatePendingMessagesDisplay();
  const rows = instance.pendingMessagesContainer.render(32) as string[];
  expect(plain(rows)).toEqual([
    `▖${"▄".repeat(31)}`, "▌ \u{F051F}  Check the result", bottom,
    `▖${"▄".repeat(31)}`, "▌ \u{F051F}  Summarize it", bottom,
  ]);
  expect(rows[0]).toContain(`${dim}▖`);
  expect(rows[1]).toContain(`${dim}▌`);
  expect(rows[2]).toContain(`${dim}▘`);
  expect(rows[1]).toContain(`${dim}\u{F051F} `);
  expect(rows[1]).toContain(strip);
  expect(rows.every(row => visibleWidth(row) <= 32)).toBe(true);
});

it.each([
  { steering: ["Only one"], followUp: [], expected: [`▖${"▄".repeat(31)}`, "▌ >< Only one", bottom] },
  { steering: ["First", "Second"], followUp: [], expected: [`▖${"▄".repeat(31)}`, "▌ >< First", bottom, `▖${"▄".repeat(31)}`, "▌ >< Second", bottom] },
])("renders exact rows for $steering", ({ steering, followUp, expected }) => {
  stop = activate();
  const { instance } = mode(steering, followUp);
  instance.updatePendingMessagesDisplay();
  expect(plain(instance.pendingMessagesContainer.render(32))).toEqual(expected);
});

it("keeps Pi's exact rows at narrow widths", () => {
  const { instance } = mode();
  instance.updatePendingMessagesDisplay();
  const stock = instance.pendingMessagesContainer.render(3);
  stop = activate();
  instance.updatePendingMessagesDisplay();
  expect(instance.pendingMessagesContainer.render(3)).toEqual(stock);
});

it("restores Pi's exact rows when the theme disappears and decorates again when it returns", () => {
  const { instance } = mode();
  instance.updatePendingMessagesDisplay();
  const stock = instance.pendingMessagesContainer.render(32);
  let current: Theme | undefined = theme;
  stop = activate({}, InteractiveMode, () => current);
  instance.updatePendingMessagesDisplay();
  current = undefined;
  expect(instance.pendingMessagesContainer.render(32)).toEqual(stock);
  current = theme;
  expect(plain(instance.pendingMessagesContainer.render(32))).toEqual([
    `▖${"▄".repeat(31)}`, "▌ >< Check the result", bottom, `▖${"▄".repeat(31)}`, "▌ >< Summarize it", bottom,
  ]);
});

it.each(["Check the result", "Summarize it"])("clicking %s restores the entire queue and Pi's status", message => {
  stop = activate({ "ui.icons": "nerd" });
  const { instance, getText } = mode();
  let input: (data: string) => void = () => {};
  const terminal: Terminal = {
    columns: 80, rows: 24, kittyProtocolActive: false,
    start: onInput => { input = onInput; }, stop() {}, write() {}, hideCursor() {}, showCursor() {},
    moveBy() {}, clearLine() {}, clearFromCursor() {}, clearScreen() {}, setTitle() {}, setProgress() {}, setProgramStatus() {}, drainInput: async () => {},
  };
  const tui = new TuiAltScreen(terminal, false);
  const chat = new Container();
  Object.assign(instance, { chatContainer: chat, ui: tui });
  instance.updatePendingMessagesDisplay();
  // Match Pi's fullscreen layout: a scrollable transcript and a fixed dock.
  const dock = new VStack([
    { component: instance.pendingMessagesContainer, shrink: 1, minSize: 0 },
    { component: new Text("Editor", 0, 0), shrink: 1, minSize: 3 },
  ]);
  tui.setLayoutRoot(new VStack([
    { component: new ScrollView(chat, { follow: "end", primary: true }), basis: 0, grow: 1, shrink: 1, minSize: 1 },
    { component: dock, basis: "auto", grow: 0, shrink: 1, minSize: 1 },
  ]));
  tui.start();
  try {
    tui.renderNow();
    const lines = tui.getScreenLines().map(stripTerminalSequences);
    const y = lines.findIndex(line => line.includes(message));
    expect(y).toBeGreaterThan(0);
    expect(lines.slice(y - 1, y + 2).map(row => row.trimEnd())).toEqual([
      `▖${"▄".repeat(79)}`, `▌ \u{F051F}  ${message}`, `▘${"▀".repeat(79)}`,
    ]);
    input(`\x1b[<0;4;${y + 1}M`);
    input(`\x1b[<0;4;${y + 1}m`);
    expect(getText()).toBe("Check the result\n\nSummarize it\n\ndraft");
    expect(instance.getAllQueuedMessages()).toEqual({ steering: [], followUp: [] });
    expect(plain(chat.render(80)).join("\n")).toContain("Restored 2 queued messages to editor");
  } finally {
    tui.stop({ preserveScreen: true });
  }
});

it("does not handle clicks outside a queued band", () => {
  stop = activate();
  const { instance, getText } = mode();
  instance.updatePendingMessagesDisplay();
  const container = instance.pendingMessagesContainer as Container;
  const rows = container.render(80);
  const click = { type: "click" as const, button: "left" as const, x: 2, y: rows.length, screenX: 2, screenY: rows.length, width: 80, height: rows.length, shift: false, alt: false, ctrl: false };
  expect(container.handleMouse(click)).toBeUndefined();
  expect(getText()).toBe("draft");
  expect(instance.getAllQueuedMessages()).toEqual({ steering: ["Check the result"], followUp: ["Summarize it"] });
  for (const event of [
    { ...click, y: 2, button: "right" as const },
    { ...click, y: 2, shift: true },
    { ...click, y: 2, alt: true },
    { ...click, y: 2, ctrl: true },
  ]) expect(container.handleMouse(event)).toBeUndefined();
  expect(getText()).toBe("draft");
});

it.each([0, 1, 2])("clicking row %i of a single queued band uses Pi's dequeue status", y => {
  stop = activate();
  const { instance, getText } = mode(["Only one"], []);
  const chat = new Container();
  Object.assign(instance, { chatContainer: chat, ui: { requestRender() {} } });
  instance.updatePendingMessagesDisplay();
  const container = instance.pendingMessagesContainer as Container;
  const rows = container.render(80);
  const click = { type: "click" as const, button: "left" as const, x: 2, y, screenX: 2, screenY: y, width: 80, height: rows.length, shift: false, alt: false, ctrl: false };
  expect(container.handleMouse(click)).toMatchObject({ handled: true });
  expect(getText()).toBe("Only one\n\ndraft");
  expect(instance.getAllQueuedMessages()).toEqual({ steering: [], followUp: [] });
  expect(plain(chat.render(80)).join("\n")).toContain("Restored 1 queued message to editor");
});

it("keeps Pi's dequeue behavior and restores the stock display when disabled", () => {
  const { instance, getText } = mode();
  instance.updatePendingMessagesDisplay();
  const stock = instance.pendingMessagesContainer.render(60);
  const first = activate();
  stop = activate();
  first();
  instance.updatePendingMessagesDisplay();
  expect(plain(instance.pendingMessagesContainer.render(60)).join("\n")).toContain("Check the result");
  expect(instance.restoreQueuedMessagesToEditor()).toBe(2);
  expect(getText()).toBe("Check the result\n\nSummarize it\n\ndraft");
  expect(instance.pendingMessagesContainer.render(60)).toEqual([]);
  stop(); stop = undefined;
  const other = mode().instance;
  other.updatePendingMessagesDisplay();
  expect(other.pendingMessagesContainer.render(60)).toEqual(stock);
});

it("leaves unknown Pi queue display shapes alone and fits narrow widths", () => {
  stop = activate();
  const { instance } = mode(["界界界 hello"], []);
  instance.updatePendingMessagesDisplay();
  for (let width = 3; width <= 12; width++) {
    expect((instance.pendingMessagesContainer.render(width) as string[]).every(row => visibleWidth(row) <= width), `${width} columns`).toBe(true);
  }
  // User bash output remains at the front of Pi's pending container.
  const original = new Container();
  instance.pendingBashComponents = [original];
  instance.updatePendingMessagesDisplay();
  expect(instance.pendingMessagesContainer.children[0]).toBe(original);
});

it("falls back to the untouched stock display when Pi changes the queue shape", () => {
  const { instance } = mode();
  const container = instance.pendingMessagesContainer as Container;
  const add = container.addChild.bind(container);
  container.addChild = component => {
    add(component);
    if (component instanceof TruncatedText && stripTerminalSequences((component as any).text).startsWith("↳ ")) add(new Spacer(1));
  };
  instance.updatePendingMessagesDisplay();
  const stock = container.render(60);
  stop = activate({ "ui.icons": "nerd" });
  instance.updatePendingMessagesDisplay();
  expect(container.render(60)).toEqual(stock);
  expect(plain(container.render(60)).join("\n")).toContain("↳ Option+Up to edit all queued messages");
});

it("keeps Pi's display if the dequeue action is unavailable", () => {
  const { instance } = mode();
  instance.handleDequeue = undefined;
  instance.updatePendingMessagesDisplay();
  const stock = instance.pendingMessagesContainer.render(80);
  stop = activate();
  instance.updatePendingMessagesDisplay();
  expect(instance.pendingMessagesContainer.render(80)).toEqual(stock);
  expect(plain(stock).join("\n")).toContain("↳ Option+Up to edit all queued messages");
});

it("upgrades a v2 queue decorator after reload", () => {
  class PreviousMode extends InteractiveMode {}
  const proto = PreviousMode.prototype as any;
  const update = proto.updatePendingMessagesDisplay;
  const previous = { options: {} as unknown };
  Object.defineProperty(proto, Symbol.for("spider.pending.bands.v2"), { value: previous });
  proto.updatePendingMessagesDisplay = function () {
    update.call(this);
    if (previous.options && this.pendingMessagesContainer.children.length > 2) {
      this.pendingMessagesContainer.children[1] = new Text("old band", 0, 0);
    }
  };
  stop = activate({}, PreviousMode);
  const { instance } = mode(["Reloaded"], [], PreviousMode);
  instance.updatePendingMessagesDisplay();
  expect(plain(instance.pendingMessagesContainer.render(32))).toEqual([
    `▖${"▄".repeat(31)}`, "▌ >< Reloaded", bottom,
  ]);
  expect(previous.options).toBeDefined();
});

it("upgrades an already installed queue display after reload", () => {
  class LegacyMode extends InteractiveMode {}
  const proto = LegacyMode.prototype as any;
  const update = proto.updatePendingMessagesDisplay;
  const previous = { options: {} as unknown };
  Object.defineProperty(proto, Symbol.for("spider.pending.bands"), { value: previous });
  // The old patch wraps Pi's update and replaces the first queued row.
  proto.updatePendingMessagesDisplay = function () {
    update.call(this);
    if (previous.options && this.pendingMessagesContainer.children.length > 2) {
      this.pendingMessagesContainer.children[1] = new Text("old band", 0, 0);
    }
  };
  stop = activate({}, LegacyMode);
  const { instance, getText } = mode(["Reloaded"], [], LegacyMode);
  const chat = new Container();
  Object.assign(instance, { chatContainer: chat, ui: { requestRender() {} } });
  instance.updatePendingMessagesDisplay();
  const container = instance.pendingMessagesContainer as Container;
  const rows = container.render(80);
  expect(plain(rows).join("\n")).toContain("Reloaded");
  expect(plain(rows).join("\n")).not.toContain("Option+Up");
  const click = { type: "click" as const, button: "left" as const, x: 2, y: 1, screenX: 2, screenY: 1, width: 80, height: rows.length, shift: false, alt: false, ctrl: false };
  expect(container.handleMouse(click)).toMatchObject({ handled: true });
  expect(getText()).toBe("Reloaded\n\ndraft");
  stop(); stop = undefined;
  const other = mode(["Stock"], [], LegacyMode).instance;
  other.updatePendingMessagesDisplay();
  expect(plain(other.pendingMessagesContainer.render(80)).join("\n")).toContain("Steering: Stock");
  expect(plain(other.pendingMessagesContainer.render(80)).join("\n")).toContain("↳ Option+Up to edit all queued messages");
});

it("keeps Pi's dequeue action and queue ordering during compaction", () => {
  stop = activate();
  const { instance, getText } = mode(["First"], ["Third"]);
  instance.compactionQueuedMessages = [{ mode: "steer", text: "Second" }, { mode: "followUp", text: "Fourth" }];
  const chat = new Container();
  Object.assign(instance, { chatContainer: chat, ui: { requestRender() {} } });
  instance.updatePendingMessagesDisplay();
  instance.handleDequeue();
  expect(getText()).toBe("First\n\nSecond\n\nThird\n\nFourth\n\ndraft");
  expect(instance.getAllQueuedMessages()).toEqual({ steering: [], followUp: [] });
  expect(plain(chat.render(80)).join("\n")).toContain("Restored 4 queued messages to editor");
});

it("includes compaction messages and keeps the editor opt-out", () => {
  const { instance } = mode([], []);
  instance.compactionQueuedMessages = [{ mode: "steer", text: "During compaction" }];
  stop = activate();
  instance.updatePendingMessagesDisplay();
  expect(plain(instance.pendingMessagesContainer.render(60)).join("\n")).toContain("▌ >< During compaction");
  stop();
  stop = activate({ "ui.inputBand": false });
  instance.updatePendingMessagesDisplay();
  expect(plain(instance.pendingMessagesContainer.render(60)).join("\n")).toContain("Steering: During compaction");
});

it.each([true, false])("queues a compaction message without a status line (input band: %s)", inputBand => {
  stop = activate({ "ui.inputBand": inputBand });
  const { instance, getText } = mode([], []);
  const chat = new Container();
  Object.assign(instance, { chatContainer: chat, ui: { requestRender() {} } });
  instance.queueCompactionMessage("During compaction", "steer");
  expect(getText()).toBe("");
  expect(instance.getAllQueuedMessages()).toEqual({ steering: ["During compaction"], followUp: [] });
  expect(plain(instance.pendingMessagesContainer.render(60)).join("\n")).toContain("During compaction");
  expect(plain(chat.render(60)).join("\n")).not.toContain("Queued message for after compaction");
});

it("continues to show other status messages", () => {
  stop = activate();
  const { instance } = mode([], []);
  const chat = new Container();
  Object.assign(instance, { chatContainer: chat, ui: { requestRender() {} } });
  instance.showStatus("Queued message for another reason");
  instance.queueCompactionMessage("Queued while busy", "followUp");
  expect(plain(chat.render(60)).join("\n")).toContain("Queued message for another reason");
  expect(plain(instance.pendingMessagesContainer.render(60)).join("\n")).toContain("Queued while busy");
});

it("leaves an unknown Pi compaction queue method untouched", () => {
  class UnknownMode extends InteractiveMode {}
  const prototype = UnknownMode.prototype as any;
  prototype.queueCompactionMessage = function (text: string, mode: string) {
    this.compactionQueuedMessages.push({ text, mode });
    this.updatePendingMessagesDisplay();
    this.showStatus("Queued message for after compaction");
  };
  const recognized = activate();
  try {
    stop = activate({}, UnknownMode);
    const { instance } = mode([], [], UnknownMode);
    const chat = new Container();
    Object.assign(instance, { chatContainer: chat, ui: { requestRender() {} } });
    instance.queueCompactionMessage("Unknown host", "steer");
    expect(plain(instance.pendingMessagesContainer.render(60)).join("\n")).toContain("Unknown host");
    expect(plain(chat.render(60)).join("\n")).toContain("Queued message for after compaction");
  } finally {
    recognized();
  }
});

it("restores Pi's compaction status on shutdown without disabling a newer session", () => {
  const prototype = InteractiveMode.prototype as any;
  expect(prototype.showStatus).toBe(piShowStatus);
  const first = activate();
  stop = activate();
  first();
  const { instance } = mode([], []);
  const chat = new Container();
  Object.assign(instance, { chatContainer: chat, ui: { requestRender() {} } });
  instance.queueCompactionMessage("First", "steer");
  expect(plain(chat.render(60)).join("\n")).not.toContain("Queued message for after compaction");
  stop(); stop = undefined;
  expect(prototype.showStatus).toBe(piShowStatus);
  instance.queueCompactionMessage("Second", "followUp");
  expect(plain(chat.render(60)).join("\n")).toContain("Queued message for after compaction");
  expect(instance.getAllQueuedMessages()).toEqual({ steering: ["First"], followUp: ["Second"] });
});
