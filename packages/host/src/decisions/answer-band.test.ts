import { CustomEditor, CustomMessageComponent, initTheme, SessionManager, UserMessageComponent, type ExtensionAPI, type MessageRenderer } from "@earendil-works/pi-coding-agent";
import { Markdown, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { paths } from "@spider/db-core";
import type { IconStyle } from "@spider/ui";
import { accentFixtureTheme } from "../__tests__/fixtures/accent-theme";
import { createHostSessionFixture, hostUnitPorts, withPiEvents } from "../__tests__/fixtures/pi-events";
import spiderExtension from "../extension";
import { installTranscriptBands } from "../input-band/transcript";
import { registerDecisionAnswerBand } from "./answer-band";

const details = {
  sessionId: "fixture", id: "D1", answerSeq: 1, title: "Cache strategy", answer: { kind: "options", labels: ["Write-through"] }, note: "Keep counts fresh.",
};
const renderMessage = (renderer?: MessageRenderer, data: unknown = details) => new CustomMessageComponent({
  role: "custom", customType: "spider.decision", display: true, timestamp: 1, details: data, content: "Fallback decision content.",
}, renderer);
const plain = (rows: readonly string[]) => rows.map(stripTerminalSequences).join("\n");
const textColumn = (row: string, text: string) => {
  const clean = stripTerminalSequences(row);
  return clean.includes(text) ? visibleWidth(clean.slice(0, clean.indexOf(text))) : -1;
};

function fixture() {
  initTheme("dark");
  let iconStyle: IconStyle = "nerd";
  let inputBand = true;
  let renderer: MessageRenderer | undefined;
  const port = { registerMessageRenderer(type: string, render: MessageRenderer) {
    if (type === "spider.decision") renderer = render;
  } } as Pick<ExtensionAPI, "registerMessageRenderer">;
  registerDecisionAnswerBand(port, { iconStyle: () => iconStyle, inputBand: () => inputBand });
  return { message: (data: unknown = details) => renderMessage(renderer, data),
    icons: (style: IconStyle) => { iconStyle = style; }, bands: (enabled: boolean) => { inputBand = enabled; } };
}

it("uses the scale caret and renders title, choice and note without a chat prompt", () => {
  const f = fixture();
  for (const width of [80, 120]) {
    const nerdRows = f.message().render(width);
    expect(nerdRows.join("\n")).toContain("\u{F24E} ");
    expect(plain(nerdRows)).toMatch(/Cache strategy: Write-through\s*\n.*Note: Keep counts fresh\./);
    expect(plain(nerdRows)).not.toContain("❯");
    expect(nerdRows.join("\n")).not.toContain("\x1b]133;");
    const titleX = textColumn(nerdRows.find(row => row.includes("Cache strategy"))!, "Cache strategy");
    const noteX = textColumn(nerdRows.find(row => row.includes("Note: Keep counts fresh."))!, "Note: Keep counts fresh.");
    expect(titleX).toBe(5);
    expect(noteX).toBe(titleX);
    expect(nerdRows.every(row => visibleWidth(row) <= width)).toBe(true);
    expect(plain(nerdRows)).toContain(`▖${"▄".repeat(width - 1)}`);
    expect(plain(nerdRows)).toContain(`▘${"▀".repeat(width - 1)}`);
  }
  f.icons("text");
  expect(plain(f.message().render(80))).toContain("⚖ Cache strategy: Write-through");
  f.bands(false);
  const unboxed = plain(f.message().render(80));
  expect(unboxed).toContain("⚖ Cache strategy: Write-through");
  expect(unboxed).toContain("Note: Keep counts fresh.");
  expect(unboxed).not.toMatch(/[▖▌▘❯]/u);
});

it("wraps long custom answers and notes with the same continuation indent", () => {
  const f = fixture();
  const answer = { kind: "custom", text: `First line.\n${"measure 測試 near the edge ".repeat(12)}Last word.` };
  const note = `${"measure near the edge ".repeat(6)}Last note.`;
  const long = f.message({ ...details, answer, note });
  for (const width of [80, 120]) {
    const rows = long.render(width);
    expect(rows.every(row => visibleWidth(row) <= width)).toBe(true);
    const body = rows.map(stripTerminalSequences).filter(row => row.startsWith("▌"));
    expect(body[0] ?? "").toMatch(/Cache strategy: First line\./);
    expect(body.slice(1).every(row => row.search(/[^▌ ]/u) === 5)).toBe(true);
    const joined = body.map(row => row.slice(1).trim()).join(" ");
    expect(joined).toContain("Last word.");
    expect(joined).toContain("Last note.");
  }
  expect(long.render(6).every(row => visibleWidth(row) <= 6)).toBe(true);
});

it("reserves a blank cell at the right edge when wrapping beside the caret", () => {
  const rows = fixture().message({ title: "Plan", answer: { kind: "custom", text: "1234567890123 ok" } }).render(24);
  const body = rows.map(stripTerminalSequences).filter(row => row.startsWith("▌"));
  expect(body.map(row => row.trimEnd())).toEqual(["▌ \uF24E  Plan:", "▌    1234567890123 ok"]);
});

it("keeps Pi's native message when legacy answer details cannot be read", () => {
  const f = fixture();
  for (const data of [null, { title: "Old" }, { ...details, answer: { kind: "options", labels: [] } }, { ...details, note: "\x1b[0m" }]) {
    expect(plain(f.message(data).render(80))).toContain("Fallback decision content.");
    expect(plain(f.message(data).render(80))).not.toContain("\u{F24E}");
  }
});

it.each(["nerd", "text"] as const)("aligns the decision icon with the sent caret (%s)", (style) => {
  const f = fixture();
  f.icons(style);
  const dispose = installTranscriptBands({ UserMessageComponent, Markdown } as Parameters<typeof installTranscriptBands>[0], {
    inputBand: true, theme: accentFixtureTheme, iconStyle: () => style,
  });
  try {
    const message = new UserMessageComponent("Keep the release flag off.");
    const before = message.render(80).slice();
    const decision = f.message().render(80);
    const sentX = textColumn(before[1], "❯");
    expect(sentX).toBe(2);
    const answerRow = decision.find(row => row.includes("Cache strategy:"))!;
    expect(textColumn(answerRow, style === "nerd" ? "\uF24E" : "⚖")).toBe(sentX);
    expect(message.render(80)).toEqual(before);
    expect(plain(before)).toContain(`▌ ❯ Keep the release flag off.${" ".repeat(50)}`);
    expect(before[0]).toContain("\x1b]133;A\x07");
    expect(before.at(-1)).toContain("\x1b]133;B\x07\x1b]133;C\x07");
  } finally { dispose(); }
});

it("lets Pi render the answer when the host does not supply the input-band port", () => {
  initTheme("dark");
  let renderer: MessageRenderer | undefined;
  const pi = withPiEvents({ on: () => () => {}, registerTool() {},
    registerMessageRenderer(type: string, render: MessageRenderer) { if (type === "spider.decision") renderer = render; } });
  spiderExtension(pi as never, hostUnitPorts);
  expect(renderer).toBeUndefined();
  expect(plain(renderMessage(renderer).render(80))).toContain("Fallback decision content.");
});

it("uses the same session-start project config for decision and chat bands", async () => {
  initTheme("dark");
  const cwd = mkdtempSync(join(paths.globalRoot, "decisions-band-"));
  const manager = SessionManager.inMemory(cwd);
  const f = createHostSessionFixture({ cwd, sessionId: manager.getSessionId(), sessionManager: manager });
  const ctx = { ...f.ctx, mode: "tui", model: undefined, getContextUsage: () => undefined,
    ui: { ...f.ctx.ui, custom: async () => undefined,
      theme: accentFixtureTheme(), setTheme: () => ({ success: true }), setWidget() {}, setFooter() {}, getEditorText: () => "" } };
  let renderer: MessageRenderer | undefined;
  type RendererRegistration = (type: string, render: MessageRenderer) => void;
  (f.pi as unknown as { registerMessageRenderer: RendererRegistration }).registerMessageRenderer = (type, render) => {
    if (type === "spider.decision") renderer = render;
  };
  const emit = async (type: string, reason: string) => {
    for (const handler of f.hooks.get(type) ?? []) await handler({ type, reason }, ctx);
  };
  const config = (inputBand: boolean) => writeFileSync(join(cwd, ".spider", "config.json"), JSON.stringify({
    "ui.icons": "nerd", "ui.inputBand": inputBand, "organism.enabled": false, "reload.auto": false,
  }));
  let mounted = false;
  try {
    execFileSync("git", ["init", "-q", cwd]);
    mkdirSync(join(cwd, ".spider"));
    config(false);
    spiderExtension(f.pi as never, { ...hostUnitPorts, inputBand: { CustomEditor, UserMessageComponent, Markdown } });
    mounted = true;
    await emit("session_start", "startup");
    expect(renderer).toBeTypeOf("function");
    const rows = () => plain(renderMessage(renderer).render(80));
    const chat = () => plain(new UserMessageComponent("Keep the release flag off.").render(80));
    expect(rows()).toContain("\u{F24E}  Cache strategy: Write-through");
    expect(rows()).not.toContain("▌");
    expect(chat()).not.toContain("▌");
    config(true);
    expect(chat()).not.toContain("▌");
    expect(rows()).not.toContain("▌");
    await emit("session_shutdown", "resume");
    await emit("session_start", "resume");
    expect(rows()).toContain("▌");
    expect(chat()).toContain("▌");
  } finally {
    try { if (mounted) await emit("session_shutdown", "quit"); }
    finally { rmSync(cwd, { force: true, recursive: true }); }
  }
});
