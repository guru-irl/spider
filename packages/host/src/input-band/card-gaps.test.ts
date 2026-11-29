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
const plain = (rows: string[]) => rows.map(row => stripTerminalSequences(row).trimEnd());
const report = { status: "completed", memoryStaged: 1, skillsQueued: 0, skillsStaged: 0, todosAdded: 4,
  errors: [], startedAt: 0, finishedAt: 1, modelCalls: 1, reason: "idle" };
const response = { role: "assistant" as const, content: [{ type: "text" as const, text: "Assistant reply" }],
  api: "openai-completions" as const, provider: "test", model: "test", usage: { input: 0, output: 0, cacheRead: 0,
    cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  stopReason: "stop" as const, timestamp: 0 };
let dispose: (() => void)[] = [];
beforeEach(() => { initTheme("dark", false); });
afterEach(() => { for (const stop of dispose.splice(0).reverse()) stop(); });

type Kind = "organism" | "intercom" | "compaction" | "done" | "command" | "escalation" | "tool" | "user" | "assistant";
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
    } else if (kind === "assistant") {
      chat.addChild(new AssistantMessageComponent(response, false, undefined, "", 0));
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
const pairs = boxed.flatMap(first => boxed.filter(second => cards.includes(first) || cards.includes(second)).map(second => [first, second] as const));
it.each(pairs)("joins %s to %s with one visible row between cards", (first, second) => {
  const f = frame(); f.add(first);
  const firstAlone = f.chat.render(width);
  f.add(second);
  const painted = f.chat.render(width);
  const rows = plain(painted);
  const bottom = rows.findIndex(row => /^▝▀+$/u.test(row));
  expect(bottom).toBeGreaterThanOrEqual(0);
  expect(rows[bottom + 1]).toBe(`▗${"▄".repeat(width - 1)}`);
  const g = frame(); g.add(second);
  const secondAlone = g.chat.render(width);
  const coloredGlyph = (row: string, glyph: string) => row.match(new RegExp(`\\x1b\\[38;[\\d;]+m${glyph}\\x1b\\[39m`, "u"))?.[0];
  const firstEdge = firstAlone.find(row => plain([row])[0]!.startsWith("▝"))!;
  const secondEdge = secondAlone.find(row => plain([row])[0]!.startsWith("▗"))!;
  expect(coloredGlyph(firstEdge, "▝")).toBeDefined();
  expect(coloredGlyph(secondEdge, "▗")).toBeDefined();
  expect(coloredGlyph(painted[bottom]!, "▝")).toBe(coloredGlyph(firstEdge, "▝"));
  expect(coloredGlyph(painted[bottom + 1]!, "▗")).toBe(coloredGlyph(secondEdge, "▗"));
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
    expect(compaction.startsWith("▐ ")).toBe(true);
    expect(tool.startsWith("▐ ")).toBe(true);
    expect(visibleWidth(compaction.slice(0, 2))).toBe(2);
    expect(column(compaction, "compaction")).toBe(column(tool, "exec"));
    expect(column(before, "before")).toBe(column(command, "list project files"));
  }
});

it("puts the organism status and counts on the same row, with the review below", () => {
  const f = frame("text"); f.add("organism");
  const rows = plain(f.chat.render(width));
  expect(rows).toContain("▐ ✓ completed · 1 memories · 0 skills queued · 4 todos");
  expect(rows[rows.findIndex(row => row.includes("completed")) + 1]).toContain("Review:");
});

it.each(cards)("keeps Pi's assistant spacing around %s", kind => {
  const f = frame(); f.add("assistant"); f.add(kind); f.add("assistant");
  const rows = plain(f.chat.render(width));
  const first = rows.findIndex(row => row.includes("Assistant reply"));
  const second = rows.findLastIndex(row => row.includes("Assistant reply"));
  expect(rows[first + 1]).toBe("");
  expect(rows[first + 2]).toBe(`▗${"▄".repeat(width - 1)}`);
  expect(rows[second - 1]).toBe("");
  expect(rows[second - 2]).toBe(`▝${"▀".repeat(width - 1)}`);
});

it("keeps spacers around unrelated and unboxed custom renderers", () => {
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
    const bottom = rows.findIndex(row => /^▝▀+$/u.test(row));
    expect(rows[bottom + 1]).toBe("");
    expect(rows[bottom + 2]).toBe(boxed ? "▄".repeat(width) : "Unboxed notice");
  }
});

it("does not remove intentional consecutive spacers between cards", () => {
  const f = frame(); f.add("organism");
  f.chat.addChild(new Spacer(1)); f.chat.addChild(new Spacer(1)); f.add("intercom");
  const rows = plain(f.chat.render(width));
  const bottom = rows.findIndex(row => /^▝▀+$/u.test(row));
  expect(rows.slice(bottom + 1, bottom + 5)).toEqual(["", "", "", `▗${"▄".repeat(width - 1)}`]);
});

it("joins cards across an invisible assistant turn", () => {
  const f = frame(); f.add("organism");
  const invisible = new AssistantMessageComponent({ ...response, content: [{ type: "toolCall", id: "next", name: "tool", arguments: {} }], stopReason: "toolUse" }, false, undefined, "", 0);
  invisible.addChild(new Spacer(2)); f.chat.addChild(invisible); f.add("intercom");
  const rows = plain(f.chat.render(width));
  const bottom = rows.findIndex(row => /^▝▀+$/u.test(row));
  expect(rows[bottom + 1]).toBe(`▗${"▄".repeat(width - 1)}`);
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
