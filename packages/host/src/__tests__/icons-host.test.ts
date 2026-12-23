import { describe, expect, it } from "vitest";
import { parseColor, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import type { ToolReply } from "@spider/ledger";
import { renderCommandOutput, renderSpiderCall, renderSpiderResult, renderSubagentDone, renderOrganismEntry, renderEscalationMessage } from "../render-result.js";
import { accentFixtureTheme } from "./fixtures/accent-theme.js";

const theme = { fg: (_: string, text: string) => text, bg: (_: string, text: string) => text,
  bold: (text: string) => text, italic: (text: string) => text };
const style = (iconStyle: "text" | "nerd") => ({ iconStyle });

function expectFits(text: readonly string[], nerd: readonly string[]): void {
  for (const line of [...text, ...nerd]) expect(visibleWidth(line)).toBeLessThanOrEqual(100);
}

function expectWidthDelta(text: readonly string[], nerd: readonly string[], content: string, delta: number): void {
  const textRow = text.find(line => line.includes(content));
  const nerdRow = nerd.find(line => line.includes(content));
  expect(textRow, `text row containing ${content}`).toBeDefined();
  expect(nerdRow, `nerd row containing ${content}`).toBeDefined();
  expect(visibleWidth(nerdRow!.trimEnd()) - visibleWidth(textRow!.trimEnd()), content).toBe(delta);
}

describe("host icon rendering", () => {
  it("italicizes only agent roles in model default confirmations", () => {
    const marked = { ...theme, italic: (value: string) => `<i>${value}</i>` };
    for (const [role, label] of [["worker", "<i>worker</i>"], ["watcher", "<i>watcher</i>"], ["digest", "digest"], ["self_name", "self_name"], ["upstream_watch", "upstream_watch"]] as const) {
      const output = renderSpiderResult({ details: { ok: true, role, ref: "p/m" } }, {}, marked, { args: { action: "control", command: "models", op: "set" } }).render(100).join("\n");
      expect(output).toContain(`set ${label} → p/m`);
    }
  });
  it("keeps the skill list and curator headings, and their fallback glyphs, off the card", () => {
    const rows = [{ name: "brainstorming", source: "bundled", state: "active", status: "ok", useCount: 2, tier: "global" }];
    const curate = { toStale: [], toArchived: [], skipped: [] };
    for (const iconStyle of ["text", "nerd"] as const) {
      const list = renderSpiderResult({ details: rows }, {}, theme, { args: { action: "skill", op: "list" }, iconStyle }).render(100).join("\n");
      const curator = renderSpiderResult({ details: curate }, {}, theme, { args: { action: "control", command: "skill", sub: "curate" }, iconStyle }).render(100).join("\n");
      expect(list).toContain("- brainstorming (bundled, active, ok, use=2)");
      expect(curator).toContain("- stale: 0");
      for (const card of [list, curator]) {
        expect(card).not.toContain("🕸");
        expect(card).not.toContain("🧹");
        expect(card).not.toContain("## ");
      }
    }
  });

  it.each([
    ["exec", "\u{F0BCA}"], ["exec_file", "\uF1C9"], ["batch", "\uEEA8"], ["run", "\u{F167A}"],
    ["search", "\uF002"], ["recall", "\uF002"], ["remember", "\uF02E"], ["ledger", "\u{F082E}"],
    ["fetch", "\uF0AC"], ["index", "\uF1C0"], ["message", "\uF1D8"], ["notify", "\uF0F3"],
    ["kill", "\uF04D"], ["loop", "\uF017"], ["schedule", "\uF017"], ["control", "\uF1DE"],
    ["skill", "\uF02D"], ["ask", "\uF24E", "⚖"], ["status", "\uEDA6"], ["import", "\uEE38"],
  ])("uses the %s title glyph in both styles", (action, nerdGlyph, textGlyph = "◆") => {
    for (const [iconStyle, glyph] of [["nerd", nerdGlyph], ["text", textGlyph]] as const) {
      const [title] = renderSpiderCall({ action }, theme, style(iconStyle)).render(100);
      expect(title).toBe(` ${glyph}  ${action}`);
      expect(visibleWidth(title.slice(0, title.indexOf(action)))).toBe(4);
      const styled = accentFixtureTheme();
      const [painted] = renderSpiderCall({ action }, styled, { iconStyle, state: {} }).render(100);
      const pill = styled.style(`${glyph}  ${action} `, { fg: styled.colors.dim, bg: parseColor("#101012"), bold: true, inverse: true });
      expect(painted).toContain(pill.slice(0, -"\x1b[39m".length));
    }
  });

  it.each([
    ["exec", "nerd", "\u{F0BCA}"], ["exec", "text", "◆"], ["exec_file", "nerd", "\uF1C9"], ["exec_file", "text", "◆"],
  ] as const)("keeps the %s command body in column 4 with %s icons", (action, iconStyle, glyph) => {
    const args = { action, path: "script.sh", code: "script.sh" };
    const [title, body] = renderSpiderCall(args, theme, style(iconStyle)).render(80);
    expect(title).toBe(` ${glyph}  ${action}`);
    expect(body).toBe(action === "exec" ? " $  script.sh" : "    script.sh");
  });

  it.each(["nerd", "text"] as const)("uses a slash for command output, not the action glyph (%s)", iconStyle => {
    const details = { rows: [{ id: "work-one", text: "Check the manifest", info: { displayNumber: 1, state: "ongoing", revision: 1, next: "Read the logs" } }] } satisfies ToolReply["details"];
    const message = { details: { args: { action: "ledger", op: "list", state: "active" }, result: { details } } };
    const rows = renderCommandOutput(message, {}, accentFixtureTheme(), iconStyle).render(80).map(stripTerminalSequences);
    expect(rows[1]).toMatch(/^▌ \/  ledger  list · active/u);
    expect(rows.join("\n")).toContain("L1 · ongoing · Check the manifest");
    expect(rows.join("\n")).toContain("Next: Read the logs");
  });

  it("uses configured failure, task and result markers in a run result", () => {
    const result = { details: { run: { name: "scribe", agent: "worker", status: "failed", task: "read", result: "done" } } };
    const render = (iconStyle: "text" | "nerd") => renderSpiderResult(result, {}, theme, { args: { action: "run" }, iconStyle }).render(100);
    const text = render("text"), nerd = render("nerd");
    expect(text.join("\n")).toContain("×  scribe");
    expect(nerd.join("\n")).toContain("\u{F0156}  scribe");
    expect(text.join("\n")).toContain("↳  read");
    expect(nerd.join("\n")).toContain("↳  read");
    expect(text).toContain(" ↑  done");
    expect(nerd).toContain(" \u{F005C}  done");
    expect(visibleWidth(nerd[0].split("scribe")[0]) - visibleWidth(text[0].split("scribe")[0])).toBe(0);
    expectWidthDelta(text, nerd, "read", 0);
    expectWidthDelta(text, nerd, "done", 0);
    expectFits(text, nerd);
  });

  it("uses a neutral message pill and puts the snippet on the card text column in both styles", () => {
    const result = { details: [{ kind: "message", title: "hello", snippet: "Some snippet" }] };
    const render = (iconStyle: "text" | "nerd") => renderSpiderResult(result, {}, theme, { args: { action: "search" }, iconStyle }).render(100);
    const text = render("text"), nerd = render("nerd");
    expect(text.join("\n")).toContain(" message  hello");
    expect(nerd.join("\n")).toContain(" message  hello");
    for (const rows of [text, nerd]) {
      const snippet = rows.find(row => row.includes("Some snippet"))!;
      expect(visibleWidth(snippet.slice(0, snippet.indexOf("Some snippet")))).toBe(4);
    }
    expectWidthDelta(text, nerd, "hello", 0);
    expectWidthDelta(text, nerd, "Some snippet", 0);
    expectFits(text, nerd);
  });

  it("uses failure markers and aligned detail rows in doctor and configuration results", () => {
    const render = (action: string, details: unknown, iconStyle: "text" | "nerd") =>
      renderSpiderResult({ details }, {}, theme, { args: { action: "control", command: action }, iconStyle }).render(100);
    const text = render("doctor", { ok: false, lines: ["- storage: unavailable"] }, "text");
    const nerd = render("doctor", { ok: false, lines: ["- storage: unavailable"] }, "nerd");
    expect(text.join("\n")).toContain("×  issues found");
    expect(nerd.join("\n")).toContain("\u{F0156}  issues found");
    expect(nerd.join("\n")).toContain("    storage");
    expectWidthDelta(text, nerd, "issues found", 0);
    expectWidthDelta(text, nerd, "storage", 0);
    expectFits(text, nerd);
    for (const command of ["config", "models"]) {
      const a = render(command, { ok: false, error: "not available" }, "text");
      const b = render(command, { ok: false, error: "not available" }, "nerd");
      expect(a.join("\n")).toContain("×  not available");
      expect(b.join("\n")).toContain("\u{F0156}  not available");
      expectWidthDelta(a, b, "not available", 0);
      expectFits(a, b);
    }
  });

  it("keeps the tool glyph out of the import and pending-memory bodies", () => {
    for (const [args, details, nerdGlyph] of [
      [{ action: "import" }, { imported: 0, skipped: 0, staged: 0, committed: 0 }, "\uEE38"],
      [{ action: "control", command: "memory", sub: "pending" }, [], "\uF1DE"],
    ] as const) {
      for (const iconStyle of ["text", "nerd"] as const) {
        const call = renderSpiderCall(args, theme, { iconStyle }).render(100).join("\n");
        const result = renderSpiderResult({ details }, {}, theme, { args, iconStyle }).render(100).join("\n");
        expect(call).toContain(iconStyle === "text" ? "◆" : nerdGlyph);
        expect(result).not.toContain(iconStyle === "text" ? "◆" : nerdGlyph);
      }
    }
  });

  it("uses configured markers in completion and warning notices", () => {
    const done = { details: { status: "cancelled", name: "scribe", output: "result" } };
    const text = renderSubagentDone(done, {}, theme, "text").render(100);
    const nerd = renderSubagentDone(done, {}, theme, "nerd").render(100);
    expect(text.join("\n")).toContain("▲");
    expect(nerd.join("\n")).toContain("\u{F002A}");
    expect(text.join("\n")).not.toContain("cancelled");
    expect(nerd.join("\n")).not.toContain("cancelled");
    expect(nerd.join("\n")).toContain("\u{F167A}  run");
    expectWidthDelta(text, nerd, "run", 0);
    expectFits(text, nerd);
    const report = { data: { status: "failed", errors: [], memoryStaged: 0, skillsStaged: 0 } };
    const a = renderOrganismEntry(report, {}, theme, "text").render(100);
    const b = renderOrganismEntry(report, {}, theme, "nerd").render(100);
    expect(a.join("\n")).toContain("×  failed");
    expect(b.join("\n")).toContain("\u{F0156}  failed");
    expect(b.join("\n")).toContain("\u{F061A}  organism");
    expectWidthDelta(a, b, "failed", 0);
    expectFits(a, b);
  });

  it.each([["warning", "\u{F002A}"], ["blocked", "\u{F0156}"]])("uses stairs for a %s escalation title", (severity, marker) => {
    const escalation = { details: { runId: "run-one", severity, summary: "attention" } };
    const rows = renderEscalationMessage(escalation, {}, accentFixtureTheme(), "nerd").render(100).map(stripTerminalSequences);
    expect(rows[1]).toMatch(/^▌ \u{F12BD}  escalation/u);
    expect(rows[2].trimEnd()).toBe("▌");
    expect(rows[3]).toContain(marker);
  });
});
