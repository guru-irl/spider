import {
  CompactionSummaryMessageComponent, CustomEditor, InteractiveMode, Theme, VERSION, getMarkdownTheme, initTheme, type ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";
import {
  Box, Container, KeybindingsManager, Markdown, Spacer, Text, getKeybindings, setKeybindings,
  parseColor, stripTerminalSequences, visibleWidth, type Component, type TUI,
} from "@earendil-works/pi-tui";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { billedAssistant, windowedHistory } from "../__tests__/fixtures/windowed-session.js";
import glass from "../../../herdr/assets/themes/dracula-plus-glass.json" with { type: "json" };
import { registerInputBand } from "./index.js";
import { registerCompactionReader } from "./compaction-reader.js";

const colors = Object.fromEntries(Object.entries(glass.colors).map(([role, value]) => [role, glass.vars[value as keyof typeof glass.vars] ?? value]));
const theme = new Theme(colors as ConstructorParameters<typeof Theme>[0], colors as ConstructorParameters<typeof Theme>[1], "truecolor");
const host = { Box, CompactionSummaryMessageComponent, CustomEditor, InteractiveMode, Markdown, Spacer, Text };
const summary = "## Goal\n\nSave the release notes."; // 32 characters, eight estimated tokens.
const message: ConstructorParameters<typeof CompactionSummaryMessageComponent>[0] = {
  role: "compactionSummary", summary, tokensBefore: 91400, timestamp: 0,
};
const usage = {
  input: 24000, output: 712, cacheRead: 800, cacheWrite: 488, totalTokens: 999999,
  cost: { input: 0.19, output: 0.02, cacheRead: 0, cacheWrite: 0, total: 0.21 },
};
const billing = { type: "compaction_cost", kind: "compaction", usage } as const;
const entry = { id: "compacted", type: "compaction" as const, parentId: null as string | null, firstKeptEntryId: "compacted",
  summary, tokensBefore: message.tokensBefore, timestamp: "2026-03-10T12:15:00Z", usage, details: { summaryModel: "demo/terra" } };
const width = 90;
const plain = (rows: readonly string[]) => rows.map(row => stripTerminalSequences(row).trimEnd());
const render = (chat: Container) => plain(chat.render(width)).join("\n");
let stop: (() => void) | undefined;
let oldKeys: KeybindingsManager;

beforeEach(() => {
  initTheme("dark", false);
  oldKeys = getKeybindings();
  setKeybindings(new KeybindingsManager({ "app.tools.expand": { defaultKeys: "ctrl+o", description: "Expand output" } }));
});
afterEach(() => { stop?.(); stop = undefined; setKeybindings(oldKeys); });

function activate(currentEntry = entry, config: Record<string, unknown> = {}, branch?: (typeof entry)[], history?: Partial<ReturnType<typeof windowedHistory>>) {
  const handlers = new Map<string, (event: unknown, ctx: unknown) => void>();
  const commands = new Map<string, (args: string, ctx: unknown) => Promise<void>>();
  const pi = {
    on: (event: string, handler: (event: unknown, ctx: unknown) => void) => handlers.set(event, handler),
    registerCommand: (name: string, command: { handler: (args: string, ctx: unknown) => Promise<void> }) => commands.set(name, command.handler),
  };
  registerInputBand(pi as never, host, () => config);
  registerCompactionReader(pi as never);
  const notices: string[] = [];
  const overlays: { component: Component; options: unknown }[] = [];
  const custom: ExtensionUIContext["custom"] = async (factory, options) => {
    const keys = getKeybindings() as Parameters<typeof factory>[2];
    const created = factory({ terminal: { rows: 29 }, requestRender() {} } as TUI, theme, keys, () => {});
    const component = created instanceof Promise ? await created : created;
    overlays.push({ component, options });
    return undefined as never;
  };
  const getEntry = vi.fn((id: string) => [currentEntry, ...(branch ?? [])].find(item => item.id === id));
  const buildContextEntries = vi.fn(() => [currentEntry]);
  const getBranch = vi.fn(() => branch ?? [currentEntry]);
  const ctx = {
    cwd: "/project", mode: "tui", hasUI: true,
    ui: { theme, setEditorComponent() {}, getEditorComponent: () => undefined, ...(branch ? { custom } : {}), notify: (text: string) => notices.push(text) },
    sessionManager: { ...history, getEntry: history?.getEntry ?? getEntry, buildContextEntries, getBranch },
    modelRegistry: { find: (provider: string, id: string) => provider === "demo"
      ? id === "terra" ? { name: "Terra Demo" } : id === "orbit" ? { name: "Orbit Demo" } : undefined : undefined },
  };
  handlers.get("session_start")?.({ reason: "startup" }, ctx);
  stop = () => handlers.get("session_shutdown")?.({ reason: "reload" }, ctx);
  return { commands, ctx, overlays, notices, getEntry, buildContextEntries, getBranch };
}

// Real Pi render, billing and expansion methods; no terminal, model or session I/O.
function transcript(showNotices = true) {
  type Notice = Omit<typeof billing, "kind"> & { kind: "compaction" | "branch_summary" };
  type Mode = { addMessageToChat: (msg: typeof message, options?: { messageId: string }) => void;
    addCompactionCostNotice: (notice: Notice) => void; toggleToolOutputExpansion: () => void };
  const chat = new Container();
  const mode = Object.assign(Object.create(InteractiveMode.prototype) as Mode, {
    runtimeHost: { session: { settingsManager: VERSION === "1.6.0"
      ? { getShowCacheMissNotices: () => showNotices }
      : { getNotices: () => ({ compactionCosts: showNotices, cacheWarming: true, cacheMisses: true, reasoningDrops: true }) } } },
    chatContainer: chat, loadedResourcesContainer: new Container(), pendingMessagesContainer: new Container(),
    outputPad: 1, toolOutputExpanded: false, showStatus() {},
    getMarkdownThemeWithSettings: getMarkdownTheme,
    getMarkdownTransformers: () => [() => "## Goal\n\n**Keep** the searchable release notes."],
  });
  return { chat, mode };
}

it("draws a half-box receipt without a logo and keeps the summary out of the collapsed rows", () => {
  activate(entry, { "ui.inputBand": false });
  const { chat, mode } = transcript();
  mode.addMessageToChat(message, { messageId: "compacted" });
  const painted = chat.render(width);
  const rows = plain(painted);
  expect(painted[1]).toContain(theme.fg("accent", "▖"));
  for (const row of painted.slice(2, -1)) expect(row).toContain(theme.fg("accent", "▌"));
  expect(painted.at(-1)).toContain(theme.fg("accent", "▘"));
  expect(rows[0]).toBe("");
  expect(rows[1]).toBe(`▖${"▄".repeat(width - 1)}`);
  expect(rows[2]).toMatch(/^▌ ◐  compaction  Terra Demo +ctrl\+o expand$/u);
  expect(painted[2]).toContain(theme.style(" ◐  compaction ", { fg: theme.colors.accent, bg: parseColor("#101012"), bold: true, inverse: true }).slice(0, -"\x1b[39m".length));
  expect(rows[3]).toBe(`▌    before   ${"█".repeat(17)}  91.4k tokens`);
  expect(rows[4]).toBe("▌    summary  ▏                  ~8 tokens");
  expect(rows[5]).toBe(`▘${"▀".repeat(width - 1)}`);
  expect(rows.join("\n")).not.toContain("release notes");
  for (const cols of [18, 30, 52, width]) {
    expect(chat.render(cols).every(row => visibleWidth(row) <= cols)).toBe(true);
  }
});

it("rounds to the nearest eighth on the shared scale, not to the next whole cell", () => {
  activate();
  const { chat, mode } = transcript();
  // 8 tokens on a scale of 17 cells to 272 tokens is half a cell.
  mode.addMessageToChat({ ...message, tokensBefore: 272 });
  expect(plain(chat.render(width))[4]).toMatch(/summary  ▌ +~8 tokens$/u);
});

it("uses the native configured key hint and only names a matching compaction model", () => {
  activate({ ...entry, summary: "Unrelated compaction" });
  setKeybindings(new KeybindingsManager({ "app.tools.expand": { defaultKeys: "ctrl+y", description: "Expand output" } }));
  const { chat, mode } = transcript();
  mode.addMessageToChat(message);
  expect(render(chat)).toContain("ctrl+y expand");
  expect(render(chat)).not.toContain("Terra Demo");
});

it("adds the native Markdown body once on Pi's global expansion action", () => {
  activate();
  const { chat, mode } = transcript();
  mode.addMessageToChat(message);
  expect(render(chat)).toContain("Terra Demo");
  mode.toggleToolOutputExpansion();
  const expanded = render(chat);
  expect(expanded).toContain("Keep the searchable release notes.");
  expect(expanded).not.toContain("Save the release notes.");
  expect(expanded.match(/91\.4k/g)).toHaveLength(1);
  expect(expanded).not.toContain("Compacted from");
  mode.toggleToolOutputExpansion();
  expect(render(chat)).not.toContain("Keep the searchable release notes.");
});

it("folds Pi's billed tokens and estimate inside the card without leaving a spacer", () => {
  activate();
  const { chat, mode } = transcript();
  mode.addMessageToChat(message);
  mode.addCompactionCostNotice(billing);
  const rows = plain(chat.render(width));
  expect(rows.filter(row => row.includes("tokens billed"))).toEqual(["▌    26k tokens billed · ~$0.21"]);
  expect(rows.at(-2)).toContain("26k tokens billed");
  expect(rows.at(-1)).toBe(`▘${"▀".repeat(width - 1)}`);
  mode.toggleToolOutputExpansion();
  expect(render(chat).match(/26k tokens billed/g)).toHaveLength(1);
});

it("prices the matched compaction's token buckets in AIC, not its reported dollars", () => {
  const priced = { ...entry, timestamp: "2026-11-20T12:15:00Z", details: { summaryModel: "github-copilot/gpt-5.3-codex" } };
  activate(priced);
  const { chat, mode } = transcript();
  mode.addMessageToChat(message, { messageId: "compacted" });
  mode.addCompactionCostNotice(billing);
  // 24000*1.75 + 712*14 + 800*.175 = 52108 USD per million,
  // or 5.2108 AIC. The footer displays one decimal below 10 AIC.
  expect(render(chat)).toContain("26k tokens billed · ~5.2 AIC");
  expect(render(chat)).not.toContain("~$0.21");
});

it("prices a live compaction that has no message id", () => {
  const priced = { ...entry, timestamp: "2026-11-20T12:15:00Z", details: { summaryModel: "github-copilot/gpt-5.3-codex" } };
  activate(priced);
  const { chat, mode } = transcript();
  mode.addMessageToChat(message);
  mode.addCompactionCostNotice(billing);
  expect(render(chat)).toContain("26k tokens billed · ~5.2 AIC");
});

it("drops Pi's dollars when a Copilot compaction's token usage cannot be priced", () => {
  const priced = { ...entry, timestamp: "2026-11-20T12:15:00Z", details: { summaryModel: "github-copilot/gpt-5.3-codex" } };
  activate(priced);
  const { chat, mode } = transcript();
  mode.addMessageToChat(message, { messageId: "compacted" });
  mode.addCompactionCostNotice({ ...billing, usage: { ...usage, totalTokens: 1.5 } });
  const rows = render(chat);
  expect(rows).toContain("26k tokens billed");
  expect(rows).not.toContain("$");
  expect(rows).not.toContain(" AIC");
});

// Copilot bills in AIC, so an unpriced Copilot compaction shows no cost
// rather than Pi's dollar estimate.
it.each([
  ["unknown model", { ...entry, timestamp: "2026-11-20T12:15:00Z", details: { summaryModel: "github-copilot/unknown" } }],
  ["before the pricing table", { ...entry, details: { summaryModel: "github-copilot/gpt-5.3-codex" } }],
])("drops Pi's dollars for a Copilot %s", (_reason, current) => {
  activate(current);
  const { chat, mode } = transcript();
  mode.addMessageToChat(message, { messageId: "compacted" });
  mode.addCompactionCostNotice(billing);
  const rows = render(chat);
  expect(rows).toContain("26k tokens billed");
  expect(rows).not.toContain("$");
  expect(rows).not.toContain(" AIC");
});

it.each([
  ["unmatched card", { ...entry, timestamp: "2026-11-20T12:15:00Z", summary: "Different", details: { summaryModel: "github-copilot/gpt-5.3-codex" } }],
  ["non-Copilot model", { ...entry, timestamp: "2026-11-20T12:15:00Z", details: { summaryModel: "anthropic/claude-opus-4" } }],
])("keeps Pi's dollars for %s", (_reason, current) => {
  activate(current);
  const { chat, mode } = transcript();
  mode.addMessageToChat(message, { messageId: "compacted" });
  mode.addCompactionCostNotice(billing);
  expect(render(chat)).toContain("26k tokens billed · ~$0.21");
  expect(render(chat)).not.toContain(" AIC");
});

it("honors Pi's billing setting and leaves branch billing alone", () => {
  activate();
  const hidden = transcript(false);
  hidden.mode.addMessageToChat(message);
  hidden.mode.addCompactionCostNotice(billing);
  expect(render(hidden.chat)).toMatch(/summary  ▏ +~8 tokens/u);
  expect(render(hidden.chat)).not.toContain("tokens billed");
  const branch = transcript();
  branch.mode.addMessageToChat(message);
  branch.mode.addCompactionCostNotice({ ...billing, kind: "branch_summary" });
  expect(render(branch.chat)).toContain("Branch summary: 26k tokens billed (~$0.21)");
});

it("leaves unknown Pi card layouts and their bill byte-for-byte unchanged", () => {
  const stock = () => {
    const { chat, mode } = transcript();
    mode.addMessageToChat(message);
    const card = chat.children[1] as CompactionSummaryMessageComponent;
    card.addChild(new Text("New Pi layout", 0, 0));
    mode.addCompactionCostNotice(billing);
    return chat.render(width);
  };
  const before = stock();
  expect(plain(before).join("\n")).toContain("Compaction: 26k tokens billed (~$0.21)");
  activate();
  expect(stock()).toEqual(before);
});

it("restores Pi's card and separate bill when the session binding is released", () => {
  activate();
  const { chat, mode } = transcript();
  mode.addMessageToChat(message);
  mode.addCompactionCostNotice(billing);
  expect(render(chat)).toContain("26k tokens billed · ~$0.21");
  stop?.();
  expect(render(chat)).toContain("[compaction]");
  expect(render(chat)).toContain("Compaction: 26k tokens billed (~$0.21)");
});

it("lets Pi expand on a left click in the receipt but not on the half-row edge", () => {
  activate();
  const { chat, mode } = transcript();
  mode.addMessageToChat(message);
  const click = (y: number, button: "left" | "right" = "left") => chat.handleMouse({
    type: "click", button, x: 4, y, width, height: chat.render(width).length,
    screenX: 4, screenY: y, shift: false, alt: false, ctrl: false,
  });
  expect(click(1)).toBeUndefined();
  expect(click(2, "right")).toBeUndefined();
  expect(plain(chat.render(width))[3]).toContain("before");
  expect(click(3)).toMatchObject({ handled: true });
  expect(render(chat)).toContain("Keep the searchable release notes.");
  expect(click(3)).toMatchObject({ handled: true });
  expect(render(chat)).not.toContain("Keep the searchable release notes.");
});

it("opens the clicked card only from its own label and leaves nearby clicks and global expansion to Pi", async () => {
  const app = activate(entry, {}, [entry, { ...entry, id: "later", summary: "Later checkpoint." }]);
  const { chat, mode } = transcript();
  mode.addMessageToChat(message, { messageId: "compacted" });
  const header = plain(chat.render(width))[2];
  expect(header).toMatch(/Terra Demo +ctrl\+o expand +open ↗$/u);
  const x = header.indexOf("open ↗");
  const click = (col: number, button: "left" | "right" = "left") => chat.handleMouse({
    type: "click", button, x: col, y: 2, width, height: chat.render(width).length,
    screenX: col, screenY: 2, shift: false, alt: false, ctrl: false,
  });
  expect(click(x, "right")).toBeUndefined();
  expect(click(x - 1)).toMatchObject({ handled: true });
  expect(render(chat)).toContain("Keep the searchable release notes.");
  expect(app.overlays).toHaveLength(0);
  mode.toggleToolOutputExpansion();
  mode.toggleToolOutputExpansion();
  expect(render(chat)).not.toContain("Keep the searchable release notes.");
  expect(app.overlays).toHaveLength(0);
  expect(click(x)).toMatchObject({ handled: true });
  await Promise.resolve();
  expect(app.overlays).toHaveLength(1);
  expect(app.overlays[0].options).toEqual({ overlay: true, overlayOptions: {
    anchor: "top-left", width: "100%", maxHeight: "100%", margin: 0,
  } });
  const reader = app.overlays[0].component;
  reader.handleInput?.("\t");
  expect(plain(reader.render(width)).join("\n")).toContain("Save the release notes.");
  expect(render(chat)).not.toContain("Keep the searchable release notes.");
});

function clickReader(chat: Container, label = "compaction") {
  const rows = plain(chat.render(width));
  const y = rows.findIndex(row => row.includes(label) && row.includes("open ↗"));
  expect(y).toBeGreaterThan(0);
  const x = rows[y].indexOf("open ↗");
  expect(chat.handleMouse({ type: "click", button: "left", x, y, width, height: rows.length,
    screenX: x, screenY: y, shift: false, alt: false, ctrl: false,
  })).toMatchObject({ handled: true });
}

it.each(["stock", "windowed"] as const)("keeps the exact ID, billing and details on a cold replayed card (%s)", mode => {
  // The live checkpoint deliberately has identical summary text and token count.
  const live = { ...entry, id: "live", parentId: entry.id, details: { summaryModel: "demo/orbit" },
    usage: { ...usage, cost: { ...usage.cost, total: 0.95 } } };
  const bodies: string[] = [];
  const branch = [entry, live];
  const indexed = mode === "windowed" ? windowedHistory(() => branch, () => live.id, { readBody: row => bodies.push(row.id) }) : undefined;
  const app = activate(live, {}, branch, indexed);
  const { chat, mode: view } = transcript();
  if (mode === "windowed") chat.addChild(new Text("Earlier chat: /history", 0, 0));
  view.addMessageToChat(message, { messageId: entry.id });
  view.addCompactionCostNotice(billing);
  if (mode === "windowed") {
    view.addMessageToChat(message, { messageId: live.id });
    view.addCompactionCostNotice({ ...billing, usage: live.usage });
    chat.addChild(new Text("Continued after compaction", 0, 0));
    const text = render(chat);
    expect(text).toMatch(/Earlier chat: \/history[\s\S]*Terra Demo[\s\S]*~\$0\.21[\s\S]*Orbit Demo[\s\S]*~\$0\.95[\s\S]*Continued after compaction/u);
    expect(text).not.toContain("Compaction: 26k");
  }
  for (const cols of [width, width - 1]) {
    const painted = plain(chat.render(cols)).join("\n");
    expect(painted).toContain("Terra Demo");
    expect(painted).toContain("26k tokens billed · ~$0.21");
  }
  clickReader(chat, "Terra Demo");
  expect(app.overlays).toHaveLength(1);
  const overview = plain(app.overlays[0].component.render(width)).join("\n");
  expect(overview).toMatch(/cost +~\$0\.21/u);
  expect(overview).toMatch(/model +Terra Demo/u);
  expect(overview).not.toContain("Orbit Demo");
  expect(app.buildContextEntries).not.toHaveBeenCalled();
  expect(app.getBranch).not.toHaveBeenCalled();
  if (mode === "windowed") expect(bodies).toEqual(["compacted", "live", "compacted"]);
  else expect(app.getEntry.mock.calls).toEqual([["compacted"], ["compacted"]]);
});

it.each([undefined, { messageId: "compacted" }])("redraws a priced card without reading the session again (%o)", options => {
  const priced = { ...entry, timestamp: "2026-11-20T12:15:00Z", details: { summaryModel: "github-copilot/gpt-5.3-codex" } };
  const { getEntry, buildContextEntries } = activate(priced);
  const { chat, mode } = transcript();
  mode.addMessageToChat(message, options as { messageId: string });
  mode.addCompactionCostNotice(billing);
  const first = render(chat);
  expect(first).toContain("26k tokens billed · ~5.2 AIC");
  const reads = getEntry.mock.calls.length + buildContextEntries.mock.calls.length;
  // A streamed word or a key press redraws every card in the chat.
  for (const cols of [width, width - 1, width - 2, width]) chat.render(cols);
  expect(render(chat)).toBe(first);
  expect(getEntry.mock.calls.length + buildContextEntries.mock.calls.length).toBe(reads);
});

it("attributes a windowed live card without rebuilding context on render", () => {
  const live = { ...entry, timestamp: "2026-11-20T12:15:00Z", details: { summaryModel: "github-copilot/gpt-5.3-codex" } };
  const rows = [live, billedAssistant("tail", live.id, 10)];
  const bodies: string[] = [];
  const app = activate(live, {}, [live], windowedHistory(() => rows, () => "tail", { readBody: row => bodies.push(row.id) }));
  const { chat, mode } = transcript();
  mode.addMessageToChat(message);
  mode.addCompactionCostNotice(billing);
  for (const cols of [width, width - 1]) expect(plain(chat.render(cols)).join("\n")).toContain("26k tokens billed · ~5.2 AIC");
  expect(app.buildContextEntries).not.toHaveBeenCalled();
  expect(app.getBranch).not.toHaveBeenCalled();
  expect(bodies).toEqual(["compacted"]);
});

it.each(["stock", "windowed"] as const)("opens the latest active checkpoint only (%s)", async mode => {
  const active = { ...entry, id: "active", parentId: entry.id, summary: "## Goal\nRead the selected checkpoint." };
  const sibling = { ...entry, id: "sibling", parentId: entry.id, summary: "## Goal\nDo not read the sibling checkpoint." };
  const rows = [entry, active, billedAssistant("tail", active.id, 10), sibling];
  const bodies: string[] = [];
  const indexed = mode === "windowed" ? windowedHistory(() => rows, () => "tail", { readBody: row => bodies.push(row.id) }) : undefined;
  const app = activate(active, {}, [entry, active], indexed);
  await app.commands.get("compaction")!("", app.ctx);
  const reader = app.overlays[0].component;
  reader.handleInput?.("\t");
  const text = plain(reader.render(width)).join("\n");
  expect(text).toContain("Read the selected checkpoint.");
  expect(text).not.toContain("Do not read the sibling checkpoint.");
  expect(app.getBranch).toHaveBeenCalledTimes(mode === "stock" ? 1 : 0);
  expect(bodies).toEqual(mode === "stock" ? [] : ["active"]);
});

it("reports unreadable compaction history instead of opening a partial reader", async () => {
  const fail = windowedHistory(() => [entry], () => entry.id, { readBody() { throw Error("Unreadable checkpoint"); } });
  const app = activate(entry, {}, [entry], fail);
  await app.commands.get("compaction")!("", app.ctx);
  expect(app.overlays).toHaveLength(0);
  expect(app.notices).toEqual(["Compaction history is unavailable."]);
  const { chat, mode } = transcript();
  mode.addMessageToChat(message, { messageId: entry.id });
  mode.addCompactionCostNotice(billing);
  expect(render(chat)).not.toContain("$0.21");
  clickReader(chat);
  expect(app.overlays).toHaveLength(0);
  expect(app.notices).toEqual(["Compaction history is unavailable.", "Compaction history is unavailable."]);
});

it("withholds the compaction reader and price for an incomplete history API", async () => {
  const app = activate(entry, {}, [entry], { getEntryOrdinal: () => undefined });
  await app.commands.get("compaction")!("", app.ctx);
  expect(app.overlays).toHaveLength(0);
  expect(app.notices).toEqual(["Compaction history is unavailable."]);
  const { chat, mode } = transcript();
  mode.addMessageToChat(message, { messageId: entry.id });
  mode.addCompactionCostNotice(billing);
  expect(render(chat)).not.toContain("$0.21");
  clickReader(chat);
  expect(app.overlays).toHaveLength(0);
  expect(app.notices).toEqual(["Compaction history is unavailable.", "Compaction history is unavailable."]);
  expect(app.getBranch).not.toHaveBeenCalled();
  expect(app.getEntry).not.toHaveBeenCalled();
});

const richSummary = [
  "Run context.", "", "## **Goal**", "", "Preserve the checklist.", "",
  "```markdown", "## A code example, not a tab", "```", "",
  "## Progress", "", "### Complete", "", "- First item", "  - Detail of the first item", "- Second item", "",
  "### Pending", "", "1. Third item", "", "## Key Decisions", "", "Use a single index.", "",
  "<read-files>", "docs/checklist.md", "src/check.ts", "</read-files>", "",
  "<modified-files>", "src/index.ts", "</modified-files>",
].join("\n");

it("opens the latest compaction on the branch with billing, section counts, and the complete summary", async () => {
  const latest = { ...entry, id: "later", summary: richSummary };
  const app = activate(entry, {}, [entry, latest]);
  expect(app.commands.has("compaction")).toBe(true);
  await app.commands.get("compaction")!("", app.ctx);
  expect(app.overlays).toHaveLength(1);
  const reader = app.overlays[0].component;
  const view = () => plain(reader.render(width)).join("\n");
  const overview = view();
  expect(overview).toContain("Compaction / Overview");
  expect(overview).toMatch(/before +█{17} +91\.4k tokens/u);
  expect(overview).toMatch(/summary +[▏▎▍▌▋▊▉] +~\d+ tokens/u);
  expect(overview).toMatch(/billed +26k tokens/u);
  expect(overview).toMatch(/cost +~\$0\.21/u);
  expect(overview).toMatch(/model +Terra Demo/u);
  expect(overview).toMatch(/time +[^\n]*2026/u);
  expect(overview).toMatch(/Progress +3/u);
  expect(overview).toMatch(/Read files +2/u);
  expect(overview).toMatch(/Modified files +1/u);
  expect(overview).not.toContain("A code example");
  reader.handleInput?.("\t");
  expect(view()).toContain("Compaction / Goal");
  expect(view()).toContain("A code example, not a tab");
  expect(view()).not.toContain("Third item");
  reader.handleInput?.("\t");
  expect(view()).toContain("Compaction / Progress");
  expect(view()).toContain("Third item");
  expect(reader.render(width).join("\n")).toContain(theme.fg("mdHeading", "Complete"));
  reader.handleInput?.("\t");
  reader.handleInput?.("\t");
  expect(view()).toContain("docs/checklist.md");
  expect(view()).not.toContain("src/index.ts");
  reader.handleInput?.("\t");
  expect(view()).toContain("src/index.ts");
  reader.handleInput?.("\t");
  expect(view()).toContain("Compaction / Full summary");
  expect(view()).toContain("Run context.");
  reader.handleInput?.("\x1b[F");
  expect(view()).toContain("src/index.ts");
});

it("uses the same published token rates in the reader and the compaction card", async () => {
  const latest = { ...entry, timestamp: "2026-11-20T12:15:00Z", details: { summaryModel: "github-copilot/gpt-5.3-codex" } };
  const app = activate(latest, {}, [latest]);
  await app.commands.get("compaction")!("", app.ctx);
  const overview = plain(app.overlays[0].component.render(width)).join("\n");
  expect(overview).toMatch(/cost +~5\.2 AIC/u);
  expect(overview).not.toContain("21 AIC");
});

it("shows a priced Copilot summary in AIC in the reader overview", async () => {
  const latest = { ...entry, timestamp: "2026-11-28T12:15:00Z", details: { summaryModel: "github-copilot/gpt-6.1-sol" },
    usage: { ...usage, input: 10000, output: 0, cacheRead: 0, cacheWrite: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
  const app = activate(latest, {}, [latest]);
  await app.commands.get("compaction")!("", app.ctx);
  const overview = plain(app.overlays[0].component.render(width)).join("\n");
  expect(overview).toMatch(/cost +~2\.0 AIC/u);
  expect(overview).not.toContain("$0.00");
});

it("renders nested headings without hash marks while preserving code examples", async () => {
  const latest = { ...entry, summary: [
    "## Progress", "", "### Level three", "", "#### Level four", "",
    "##### Level five", "", "###### Level six", "",
    "```text", "### Literal code", "```",
  ].join("\n") };
  const app = activate(latest, {}, [latest]);
  await app.commands.get("compaction")!("", app.ctx);
  const reader = app.overlays[0].component;
  reader.handleInput?.("\t");
  for (const tab of ["Progress", "Full summary"]) {
    const rows = reader.render(width);
    const text = plain(rows).join("\n");
    expect(text).toContain(`Compaction / ${tab}`);
    for (const [hashes, label] of [["###", "Level three"], ["####", "Level four"],
      ["#####", "Level five"], ["######", "Level six"]]) {
      expect(text).toContain(label);
      expect(text).not.toContain(`${hashes} ${label}`);
      expect(rows.join("\n")).toContain(theme.fg("mdHeading", label));
    }
    expect(text).toContain("### Literal code");
    reader.handleInput?.("\t");
  }
});

it("uses one Summary tab when no level-two heading exists", async () => {
  const latest = { ...entry, summary: "One paragraph.\n\n### Detail\n\nKeep this too." };
  const app = activate(latest, {}, [latest]);
  expect(app.commands.has("compaction")).toBe(true);
  await app.commands.get("compaction")!("", app.ctx);
  const reader = app.overlays[0].component;
  expect(plain(reader.render(width)).join("\n")).not.toContain("Full summary");
  reader.handleInput?.("\t");
  expect(plain(reader.render(width)).join("\n")).toContain("Compaction / Summary");
  expect(plain(reader.render(width)).join("\n")).toContain("Keep this too.");
  reader.handleInput?.("\t");
  expect(plain(reader.render(width)).join("\n")).toContain("Compaction / Overview");
});

it("does not open a reader when the current branch has no compaction", async () => {
  const app = activate(entry, {}, []);
  expect(app.commands.has("compaction")).toBe(true);
  await app.commands.get("compaction")!("", app.ctx);
  expect(app.overlays).toHaveLength(0);
  expect(app.notices).toEqual(["No compaction on this branch yet."]);
});
