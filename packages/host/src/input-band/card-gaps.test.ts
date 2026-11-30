import {
  AssistantMessageComponent, BranchSummaryMessageComponent, CompactionSummaryMessageComponent,
  CustomEditor, CustomMessageComponent, InteractiveMode, SkillInvocationMessageComponent, Theme,
  ToolExecutionComponent, UserMessageComponent, getMarkdownTheme, initTheme,
} from "@earendil-works/pi-coding-agent";
import {
  Box, Container, Markdown, Spacer, Text, stripTerminalSequences, visibleWidth,
  type Component, type TUI, type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import { afterEach, beforeEach, expect, it } from "vitest";
import { flushLeft, type IconStyle } from "@spider/ui";
import { renderCommandOutput, renderEscalationMessage, renderOrganismEntry, renderSpiderCall, renderSubagentDone } from "../render-result.js";
import { withIntercomCards } from "../intercom-cards.js";
import { withClickExpansion } from "../message-click-expansion.js";
import { installCompactionCard } from "./compaction-card.js";
import { installTranscriptBands } from "./transcript.js";
import { createHalfBox } from "./box.js";
import glass from "../../../herdr/assets/themes/dracula-plus-glass.json" with { type: "json" };

const colors = Object.fromEntries(Object.entries(glass.colors).map(([role, value]) => [role, glass.vars[value as keyof typeof glass.vars] ?? value]));
const theme = new Theme(colors as ConstructorParameters<typeof Theme>[0], colors as ConstructorParameters<typeof Theme>[1], "truecolor");
const host = { AssistantMessageComponent, BranchSummaryMessageComponent, CompactionSummaryMessageComponent,
  CustomEditor, CustomMessageComponent, InteractiveMode, SkillInvocationMessageComponent, ToolExecutionComponent, UserMessageComponent,
  Box, Markdown, Spacer, Text };
const width = 90;
const plain = (rows: readonly string[]) => rows.map(row => stripTerminalSequences(row).trimEnd());
const report = { status: "completed", memoryStaged: 1, skillsQueued: 0, skillsStaged: 0, todosAdded: 4,
  errors: [], startedAt: 0, finishedAt: 1, modelCalls: 1, reason: "idle" };
const response = { role: "assistant" as const, content: [{ type: "text" as const, text: "Assistant reply" }],
  api: "openai-completions" as const, provider: "test", model: "test", usage: { input: 0, output: 0, cacheRead: 0,
    cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  stopReason: "stop" as const, timestamp: 0 };
let dispose: (() => void)[] = [];
beforeEach(() => { initTheme("dark", false); });
afterEach(() => { for (const stop of dispose.splice(0).reverse()) stop(); });

type Kind = "organism" | "intercom" | "compaction" | "done" | "command" | "escalation" | "tool" | "user" | "assistant" | "thinking" | "branch" | "skill";
function frame(style: IconStyle = "nerd") {
  const opens: unknown[] = [];
  dispose.push(installCompactionCard(host, { theme: () => theme, iconStyle: () => style, model: () => undefined,
    billing: () => undefined, open: (...args) => { opens.push(args); } }));
  dispose.push(installTranscriptBands(host, { inputBand: true, theme: () => theme, iconStyle: () => style }));
  let incoming: any;
  withIntercomCards({ registerMessageRenderer: (_name: string, renderer: unknown) => { incoming = renderer; } } as never,
    () => style, "local").registerMessageRenderer("intercom_message", () => undefined);
  const renderers: Record<string, any> = {
    intercom_message: incoming,
    "spider.subagent_done": withClickExpansion((message, options, t) => renderSubagentDone(message, options, t, style)),
    "spider.command": withClickExpansion((message, options, t) => renderCommandOutput(message, options, t, style)),
    "spider.escalation": (message: any, options: any, t: any) => renderEscalationMessage(message, options, t, style),
  };
  const chat = new Container();
  const mode = Object.assign(Object.create(InteractiveMode.prototype), {
    runtimeHost: { session: { extensionRunner: { getEntryRenderer: () => (entry: unknown, options: any, t: unknown) => renderOrganismEntry(entry, options, t, style),
      getMessageRenderer: (name: string) => renderers[name] }, settingsManager: { getShowCacheMissNotices: () => true } } },
    chatContainer: chat, loadedResourcesContainer: new Container(), pendingMessagesContainer: new Container(),
    outputPad: 1, toolOutputExpanded: false, showStatus() {}, getMarkdownThemeWithSettings: getMarkdownTheme,
    getMarkdownTransformers: () => [], getUserMessageText: (message: { content: string }) => message.content,
  });
  const add = (kind: Kind) => {
    if (kind === "organism") {
      mode.addCustomEntryToChat({ type: "custom", customType: "spider.organism", data: report, id: "entry", timestamp: "2026-01-01T00:00:00Z" });
    } else if (kind === "compaction") {
      mode.addMessageToChat({ role: "compactionSummary", summary: "Release notes", tokensBefore: 91400, timestamp: 0 });
    } else if (kind === "branch" || kind === "skill") {
      chat.addChild(new Spacer(1));
      chat.addChild(kind === "branch"
        ? new BranchSummaryMessageComponent({ role: "branchSummary", fromId: "old", summary: "Summary", timestamp: 0 })
        : new SkillInvocationMessageComponent({ name: "review", location: "/project", content: "Review", userMessage: undefined }));
    } else if (kind === "assistant" || kind === "thinking") {
      const message = kind === "assistant" ? response : { ...response, content: [{ type: "thinking" as const, thinking: "Consider the result" }] };
      chat.addChild(new AssistantMessageComponent(message, false, undefined, "", 0));
    } else if (kind === "user") {
      mode.addMessageToChat({ role: "user", content: "User reply", timestamp: 0 });
    } else if (kind === "tool") {
      const args = { action: "exec", language: "shell", code: "list project files" };
      const tool = new ToolExecutionComponent("spider", "id", args, {}, {
        renderCall: () => flushLeft(renderSpiderCall(args, theme, { args, iconStyle: style })),
        renderResult: () => new Text("completed", 0, 0),
      }, { requestRender() {} } as unknown as TUI, "/project");
      tool.updateResult({ content: [], isError: false });
      chat.addChild(tool);
    } else {
      const types = { intercom: "intercom_message", done: "spider.subagent_done", command: "spider.command", escalation: "spider.escalation" } as const;
      const details = kind === "intercom" ? { from: { id: "agent", name: "reviewer" }, message: { id: "message", content: { text: "A message from the reviewer." } }, replyCommand: "intercom reply" }
        : kind === "done" ? { name: "build", agent: "worker", status: "done", output: "Build completed." }
        : kind === "command" ? { args: { action: "command" }, result: { text: "Command completed." } }
        : { severity: "question", summary: "Decision needed." };
      mode.addMessageToChat({ role: "custom", customType: types[kind], content: "", details, display: true, timestamp: 0 });
    }
  };
  return { chat, mode, add, opens };
}

const cards: Kind[] = ["organism", "intercom", "compaction", "done", "command", "escalation"];
const boxed: Kind[] = [...cards, "tool", "user"];
const pairs = boxed.flatMap(first => boxed.map(second => [first, second] as const));
it.each(pairs)("joins %s to %s in one row using both padding halves", (first, second) => {
  const f = frame(); f.add(first);
  const firstAlone = f.chat.render(width);
  f.add(second);
  const painted = f.chat.render(width);
  const rows = plain(painted);
  const cap = first === "user" ? "▝" : "▘";
  const lip = second === "user" ? "▗" : "▖";
  const seam = first === "user" ? second === "user" ? "▐" : "▞" : second === "user" ? "▚" : "▌";
  const bar = second === "user" ? "▐" : "▌";
  const bottom = rows.indexOf(seam + "▀".repeat(width - 1));
  expect(bottom).toBeGreaterThanOrEqual(0);
  expect(rows[bottom + 1]).toMatch(new RegExp(`^${bar} `, "u"));
  const g = frame(); g.add(second);
  const secondAlone = g.chat.render(width);
  const ink = (row: string, glyph: string) => row.match(new RegExp(`\\x1b\\[(38;[\\d;]+)m${glyph}`, "u"))?.[1];
  const edge = (rows: readonly string[], glyph: string) => rows.find(row => plain([row])[0]!.startsWith(glyph))!;
  const upperInk = ink(edge(firstAlone, cap), "▀");
  const lowerInk = ink(edge(secondAlone, lip), "▄");
  expect(upperInk).toBeDefined();
  expect(lowerInk).toBeDefined();
  expect(painted[bottom]).toContain(`\x1b[${upperInk}m\x1b[48${lowerInk!.slice(2)}m▀`);
  expect(ink(painted[bottom]!, seam)).toBe(ink(edge(firstAlone, cap), cap));
  expect(ink(painted[bottom + 1]!, bar)).toBe(ink(edge(secondAlone, bar), bar));
});

it.each([["user", "assistant"], ["assistant", "user"]] as const)("uses the half edge between %s and %s", (first, second) => {
  const f = frame(); f.add(first); f.add(second);
  const painted = f.chat.render(width);
  const rows = plain(painted);
  const band = rows.findIndex(row => row.includes("User reply"));
  const text = rows.findIndex(row => row.includes("Assistant reply"));
  expect(band).toBeGreaterThanOrEqual(0);
  expect(text).toBeGreaterThanOrEqual(0);
  if (first === "user") {
    expect(rows.slice(band + 1, text)).toEqual([`▝${"▀".repeat(width - 1)}`]);
  } else {
    expect(rows.slice(text + 1, band)).toEqual([`▗${"▄".repeat(width - 1)}`]);
  }
  expect(painted[band]).toContain(theme.fg("accent", "▐"));
});

it("preserves sent-message OSC markers and mouse hits when its top edge is joined", () => {
  const f = frame(); f.add("tool"); f.add("user");
  const message = f.chat.children.find(child => child instanceof UserMessageComponent) as UserMessageComponent;
  let hits = 0;
  message.children[0]!.handleMouse = event => {
    if (event.type !== "click" || event.x !== 1 || event.y !== 1 || event.width !== width - 3) return undefined;
    hits++; return { handled: true };
  };
  const painted = f.chat.render(width);
  const rows = plain(painted);
  const y = rows.findIndex(row => row.includes("User reply"));
  expect(rows[y - 1]).toBe(`▚${"▀".repeat(width - 1)}`);
  expect(painted[y]).toContain("\x1b]133;A\x07");
  expect(painted[y + 1]).toContain("\x1b]133;B\x07\x1b]133;C\x07");
  const click = (x: number): TuiMouseEvent => ({ type: "click", button: "left", x, y, width,
    height: rows.length, screenX: x, screenY: y, shift: false, alt: false, ctrl: false });
  expect(f.chat.handleMouse(click(3))).toBeUndefined();
  expect(f.chat.handleMouse(click(4))).toMatchObject({ handled: true });
  expect(hits).toBe(1);
});

it("keeps the compaction open action after a joined sent-message band", () => {
  const f = frame(); f.add("user"); f.add("compaction");
  const rows = plain(f.chat.render(width));
  const y = rows.findIndex(row => row.includes("compaction"));
  const x = visibleWidth(rows[y]!.slice(0, rows[y]!.indexOf("open ↗")));
  expect(rows[y - 1]).toBe(`▞${"▀".repeat(width - 1)}`);
  expect(f.chat.handleMouse({ type: "click", button: "left", x, y, width, height: rows.length,
    screenX: x, screenY: y, shift: false, alt: false, ctrl: false })).toMatchObject({ handled: true });
  expect(f.opens).toHaveLength(1);
});

it("aligns the compaction icon, title and body with the tool card in both icon modes", () => {
  for (const style of ["text", "nerd"] as const) {
    const f = frame(style); f.add("compaction"); f.add("tool");
    const rows = plain(f.chat.render(width));
    const compaction = rows.find(row => row.includes("compaction"))!;
    const tool = rows.find(row => row.includes("exec"))!;
    const before = rows.find(row => row.includes("before"))!;
    const command = rows.find(row => row.includes("list project files"))!;
    const column = (row: string, text: string) => visibleWidth(row.slice(0, row.indexOf(text)));
    expect(compaction.startsWith("▌ ")).toBe(true);
    expect(tool.startsWith("▌ ")).toBe(true);
    expect(visibleWidth(compaction.slice(0, 2))).toBe(2);
    expect(column(compaction, "compaction")).toBe(column(tool, "exec"));
    expect(column(before, "before")).toBe(column(command, "list project files"));
  }
});

it("puts the organism status and counts on the same row, with the review below", () => {
  const f = frame("text"); f.add("organism");
  const rows = plain(f.chat.render(width));
  expect(rows).toContain("▌ ✓  completed · 1 memories · 0 skills queued · 4 todos");
  expect(rows[rows.findIndex(row => row.includes("completed")) + 1]).toContain("Review:");
});

it.each([...cards, "tool"] as const)("uses the half edge as the gap between text and %s", kind => {
  const f = frame(); f.add("assistant"); f.add(kind); f.add("assistant");
  const rows = plain(f.chat.render(width));
  const first = rows.findIndex(row => row.includes("Assistant reply"));
  const second = rows.findLastIndex(row => row.includes("Assistant reply"));
  expect(first).toBeGreaterThanOrEqual(0);
  expect(second).toBeGreaterThan(first);
  expect(rows[first + 1]).toBe(`▖${"▄".repeat(width - 1)}`);
  expect(rows[second - 1]).toBe(`▘${"▀".repeat(width - 1)}`);
});

it.each([...cards, "tool"] as const)("uses the half edge as the gap from %s to thinking", kind => {
  const f = frame(); f.add(kind); f.add("thinking");
  const rows = plain(f.chat.render(width));
  const thinking = rows.findIndex(row => row.includes("Consider the result"));
  expect(thinking).toBeGreaterThan(0);
  expect(rows[thinking - 1]).toBe(`▘${"▀".repeat(width - 1)}`);
});

it.each(["branch", "skill"] as const)("uses half edges around the %s summary and joins adjacent cards", kind => {
  const f = frame(); f.add("assistant"); f.add(kind); f.add("thinking");
  const rows = plain(f.chat.render(width));
  const reply = rows.findIndex(row => row.includes("Assistant reply"));
  const thinking = rows.findIndex(row => row.includes("Consider the result"));
  expect(rows[reply + 1]).toBe(`▖${"▄".repeat(width - 1)}`);
  expect(rows[thinking - 1]).toBe(`▘${"▀".repeat(width - 1)}`);
  for (const order of [["organism", kind], [kind, "organism"]] as const) {
    const g = frame(); for (const item of order) g.add(item);
    const joined = plain(g.chat.render(width));
    const bottom = joined.findIndex(row => /^▌▀+$/u.test(row));
    expect(joined[bottom + 1]).toMatch(/^▌ /u);
  }
});

it("keeps the thinking click target after removing its leading spacer", () => {
  const f = frame(); f.add("tool"); f.add("thinking");
  const rows = plain(f.chat.render(width));
  const y = rows.findIndex(row => row.includes("Consider the result"));
  expect(rows[y - 1]).toBe(`▘${"▀".repeat(width - 1)}`);
  expect(f.chat.handleMouse({ type: "click", button: "left", x: 2, y, width, height: rows.length,
    screenX: 2, screenY: y, shift: false, alt: false, ctrl: false })).toMatchObject({ handled: true });
  expect(plain(f.chat.render(width)).join("\n")).not.toContain("Consider the result");
});

it("keeps the assistant OSC zone and the compaction open target across the shorter gap", () => {
  const f = frame(); f.add("compaction"); f.add("assistant"); f.add("compaction");
  const painted = f.chat.render(width);
  const rows = plain(painted);
  const reply = rows.findIndex(row => row.includes("Assistant reply"));
  expect(painted[reply]).toContain("\x1b]133;A\x07");
  expect(painted[reply]).toContain("\x1b]133;B\x07\x1b]133;C\x07");
  expect(rows[reply - 1]).toBe(`▘${"▀".repeat(width - 1)}`);
  expect(rows[reply + 1]).toBe(`▖${"▄".repeat(width - 1)}`);
  const y = rows.findLastIndex(row => row.includes("compaction"));
  const x = visibleWidth(rows[y]!.slice(0, rows[y]!.indexOf("open ↗")));
  expect(f.chat.handleMouse({ type: "click", button: "left", x, y, width, height: rows.length,
    screenX: x, screenY: y, shift: false, alt: false, ctrl: false })).toMatchObject({ handled: true });
  expect(f.opens).toHaveLength(1);
});

it("joins foreign boxed and unboxed custom renderers to a card", () => {
  for (const boxed of [true, false]) {
    const f = frame("text"); f.add("organism");
    const kind = boxed ? "foreign.notice" : "spider.command";
    const message = { role: "custom" as const, customType: kind, content: "", display: true, timestamp: 0 };
    const custom = new CustomMessageComponent(message, () => {
      if (!boxed) return new Text("Unboxed notice", 0, 0);
      const box = createHalfBox(1, text => theme.bg("customMessageBg", text));
      box.addChild(new Text("Foreign notice", 0, 0));
      return box;
    });
    f.chat.addChild(custom);
    const rows = plain(f.chat.render(width));
    const bottom = rows.findIndex(row => /^▘▀+$/u.test(row));
    expect(rows[bottom + 1]).toBe(boxed ? " Foreign notice" : "Unboxed notice");
  }
});

it("does not remove intentional consecutive spacers between cards", () => {
  const f = frame(); f.add("organism");
  f.chat.addChild(new Spacer(1)); f.chat.addChild(new Spacer(1)); f.add("intercom");
  const rows = plain(f.chat.render(width));
  const bottom = rows.findIndex(row => /^▘▀+$/u.test(row));
  expect(rows.slice(bottom + 1, bottom + 5)).toEqual(["", "", "", `▖${"▄".repeat(width - 1)}`]);
});

it("joins cards across an invisible assistant turn", () => {
  const f = frame(); f.add("organism");
  const invisible = new AssistantMessageComponent({ ...response, content: [{ type: "toolCall", id: "next", name: "tool", arguments: {} }], stopReason: "toolUse" }, false, undefined, "", 0);
  invisible.addChild(new Spacer(2)); f.chat.addChild(invisible); f.add("intercom");
  const rows = plain(f.chat.render(width));
  const bottom = rows.findIndex(row => /^▌▀+$/u.test(row));
  expect(rows[bottom + 1]).toMatch(/^▌ /u);
});

it("keeps the compaction open action and Pi's expansion working after a join", () => {
  const f = frame(); f.add("organism"); f.add("compaction");
  let rows = plain(f.chat.render(width));
  const y = rows.findIndex(row => row.includes("compaction"));
  const x = visibleWidth(rows[y]!.slice(0, rows[y]!.indexOf("open ↗")));
  const click = (cx: number, cy: number): TuiMouseEvent => ({ type: "click", button: "left", x: cx, y: cy, width,
    height: rows.length, screenX: cx, screenY: cy, shift: false, alt: false, ctrl: false });
  expect(f.chat.handleMouse(click(x, y))).toMatchObject({ handled: true });
  expect(f.opens).toHaveLength(1);
  expect(rows.join("\n")).not.toContain("Release notes");
  expect(f.chat.handleMouse(click(5, y + 1))).toMatchObject({ handled: true });
  rows = plain(f.chat.render(width));
  expect(rows.join("\n")).toContain("Release notes");
  f.mode.toggleToolOutputExpansion();
  rows = plain(f.chat.render(width));
  expect(rows.join("\n")).toContain("Release notes");
  f.mode.toggleToolOutputExpansion();
  expect(plain(f.chat.render(width)).join("\n")).not.toContain("Release notes");
});

it("forwards clicks after removing a card spacer and leaves other clicks to Pi", () => {
  const f = frame(); f.add("organism"); f.add("intercom"); f.add("compaction");
  let rows = plain(f.chat.render(width));
  const y = rows.findIndex(row => row.includes("intercom"));
  const click = (x: number, row: number): TuiMouseEvent => ({ type: "click", button: "left", x, y: row, width,
    height: rows.length, screenX: x, screenY: row, shift: false, alt: false, ctrl: false });
  expect(f.chat.handleMouse(click(2, y))).toMatchObject({ handled: true });
  rows = plain(f.chat.render(width));
  expect(rows.join("\n")).toContain("To reply");
  expect(f.chat.handleMouse(click(width + 2, y))).toBeUndefined();
});
