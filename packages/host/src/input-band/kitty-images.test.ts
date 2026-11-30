import {
  AssistantMessageComponent, CustomEditor, Theme, ToolExecutionComponent, UserMessageComponent,
  VERSION, createReadToolDefinition, getMarkdownTheme, initTheme,
} from "@earendil-works/pi-coding-agent";
import {
  Box, Container, Markdown, ScrollView, Spacer, Text, TuiAltScreen, VStack,
  getCapabilities, getCellDimensions, setCapabilities, setCellDimensions, stripTerminalSequences,
  type Component,
} from "@earendil-works/pi-tui";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, expect, it } from "vitest";
import { FakeTerminal } from "../__tests__/fixtures/agents-tui.js";
import { registerCopyButtons } from "../copy-buttons/index.js";
import { registerInputBand } from "./index.js";
import glass from "../../../herdr/assets/themes/dracula-plus-glass.json" with { type: "json" };

const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgaP8PAAIRAYdgACmkAAAAAElFTkSuQmCC";
const cols = 80;
const colors = Object.fromEntries(Object.entries(glass.colors).map(([role, value]) => [role, glass.vars[value as keyof typeof glass.vars] ?? value]));
const theme = new Theme(colors as ConstructorParameters<typeof Theme>[0], colors as ConstructorParameters<typeof Theme>[1], "256color");
const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

function fullscreen(piVersion = VERSION) {
  const caps = getCapabilities(), cells = getCellDimensions();
  setCapabilities({ images: "kitty", trueColor: false, hyperlinks: true });
  setCellDimensions({ widthPx: 9, heightPx: 18 });
  cleanups.push(() => { setCellDimensions(cells); setCapabilities(caps); });
  initTheme("dark", false);
  const terminal = new FakeTerminal(cols, 30, { eraseKittyImagesOnFullClear: true });
  const tui = new TuiAltScreen(terminal, false);
  const chat = new Container(), document = new Container(), widgets = new Container();
  document.addChild(chat);
  document.addChild(new Text("End of transcript", 0, 0));
  tui.addChild(document);
  tui.setLayoutRoot(new VStack([
    { component: new ScrollView(document, { follow: "end", primary: true, scrollbar: "auto" }), basis: 0, grow: 1, shrink: 1, minSize: 1 },
    { component: new VStack([widgets, new Text("Editor", 1, 1)]), shrink: 1, minSize: 3 },
  ]));
  tui.start();
  cleanups.push(() => tui.stop({ preserveScreen: true }));

  const starts: ((event: unknown, ctx: unknown) => void)[] = [], stops: typeof starts = [];
  const pi = { on: (name: string, handler: (event: unknown, ctx: unknown) => void) => (name === "session_start" ? starts : stops).push(handler) } as never;
  const host = { AssistantMessageComponent, CustomEditor, ToolExecutionComponent, UserMessageComponent, Box, Markdown, Spacer, Text, piVersion };
  const config = () => ({ "copyButtons.enabled": true });
  registerInputBand(pi, host, config);
  registerCopyButtons(pi, host, config, async () => {});
  const ctx = { cwd: "/project", mode: "tui", hasUI: true, ui: { theme, setWidget: (_key: string, make: (tui: TuiAltScreen) => Component) => widgets.addChild(make(tui)) } };
  cleanups.push(() => { for (const stop of stops.reverse()) stop({}, ctx); });
  for (const start of starts) start({ reason: "startup" }, ctx);

  const addUser = (text: string) => {
    if (chat.children.length) chat.addChild(new Spacer(1));
    chat.addChild(new UserMessageComponent(text, getMarkdownTheme(), 1));
  };
  const addReply = () => {
    const message: AssistantMessage = {
      role: "assistant", content: [{ type: "text", text: "Here is the preview." }], api: "openai-completions", provider: "test", model: "test",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: "stop", timestamp: 0,
    };
    chat.addChild(new AssistantMessageComponent(message, false, getMarkdownTheme(), "", 1));
  };
  const addRead = (name: string) => {
    const tool = new ToolExecutionComponent("read", name, { path: `${name}.png` }, { imageWidthCells: 8 }, createReadToolDefinition("/project"), tui, "/project");
    tool.updateResult({ content: [{ type: "text", text: "Read image file [image/png]" }, { type: "image", mimeType: "image/png", data: png }], isError: false });
    chat.addChild(tool);
    return tool;
  };
  const resize = (rows: number) => {
    const offset = terminal.writes.length;
    terminal.resize(cols, rows);
    tui.renderNow();
    return terminal.writes.slice(offset).join("");
  };
  return { terminal, tui, addUser, addReply, addRead, resize };
}

const isKitty = (line: string) => line.includes("\x1b_G");
function expectImages(app: ReturnType<typeof fullscreen>, tools: ToolExecutionComponent[], last: boolean) {
  const screen = app.tui.getScreenLines();
  const imageLines = tools.map(tool => tool.render(cols).find(isKitty));
  expect(screen.filter(isKitty)).toEqual(imageLines);
  const placements = imageLines.map((line, i) => {
    expect(line).toContain(png);
    const anchor = screen.indexOf(line!);
    const id = Number(/,i=(\d+);/u.exec(line!)?.[1]);
    const next = screen.findIndex((row, y) => y > anchor && stripTerminalSequences(row).trim() !== "");
    // An 8-cell square image in 9x18 px cells needs four rows including its anchor.
    // The following card owns one more spacer; the end marker does not.
    expect(next - anchor).toBe(last && i === tools.length - 1 ? 4 : 5);
    return [id, { row: anchor, col: 0, columns: 8, rows: 4 }] as const;
  });
  expect.soft(app.terminal.kittyPlacements, `Kitty placements at ${app.terminal.rows} rows`).toEqual(new Map(placements));
}

it.each([
  { position: "first", heights: [31], count: 1 },
  { position: "middle", heights: [31, 30], count: 1 },
  { position: "last", heights: [31], count: 2 },
])("keeps Kitty placements after height-only pane resizes with a read $position", ({ position, heights, count }) => {
  const app = fullscreen();
  if (position !== "first") { app.addUser("Preview please"); app.addReply(); }
  const tools = Array.from({ length: count }, (_, i) => app.addRead(`preview-${i}`));
  const last = position === "last";
  if (!last) app.addUser("Looks good");
  app.tui.renderNow();
  expectImages(app, tools, last);
  for (const height of heights) {
    app.resize(height);
    expectImages(app, tools, last);
  }
});

it("draws a new image after the pane has already resized", () => {
  const app = fullscreen();
  app.tui.renderNow();
  app.resize(31);
  const tool = app.addRead("preview");
  app.tui.renderNow();
  expectImages(app, [tool], true);
});

it.each([
  { version: "1.5.2", resend: true },
  { version: "1.6.0", resend: false },
  { version: "1.7.0", resend: false },
])("resends PNG data on a full redraw only for Pi 1.5.x (host reports $version)", ({ version, resend }) => {
  const app = fullscreen(version);
  app.addRead("preview");
  app.tui.renderNow();
  const wire = app.resize(31);
  expect(wire).toContain(resend ? "\x1b_Ga=T," : "\x1b_Ga=p,");
  expect(wire.includes(png)).toBe(resend);
});
