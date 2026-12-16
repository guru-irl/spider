import { describe, expect, it, onTestFinished } from "vitest";
import { initTheme, ToolExecutionComponent } from "@earendil-works/pi-coding-agent";
import { mixColors, stripTerminalSequences, visibleWidth, type TUI } from "@earendil-works/pi-tui";
import { flushLeft } from "@spider/ui";
import { renderSpiderCall, renderSpiderResult } from "../render-result.js";
import { toToolResult } from "../result.js";
import { accentFixtureTheme } from "./fixtures/accent-theme.js";

const theme = accentFixtureTheme();
const args = { action: "context" };
const report = {
  tokens: 151250, contextWindow: 1050000, percent: 14.404761904761905,
  thresholds: { idle: 30, checkpoint: 30, warning: 35, compact: 40 }, stage: "below",
};
const body = (details: unknown, expanded = false, width = 80) =>
  renderSpiderResult(toToolResult(details), { expanded }, theme, { args }).render(width);
const plain = (rows: readonly string[]) => rows.map(stripTerminalSequences).join("\n");

describe("context usage card", () => {
  it("shows the compact measurement and the next configured checkpoint", () => {
    const rows = body(report);
    const text = plain(rows);
    expect(text).toContain("██░░░░░░░░░░░░░░  14.4%   151.3k / 1.05M tokens");
    expect(text).toContain("Next: checkpoint at 30%");
    expect(text).not.toContain('"tokens"');
    expect(text).not.toContain("151,250");
    expect(rows.join("")).toContain(theme.fg("muted", "Next: checkpoint at 30%"));
  });

  it.each([
    [999_949, "999.9k"], [999_950, "1M"], [999_999, "1M"], [1_000_000, "1M"],
  ])("formats %i without a 1000k count", (count, label) => {
    const text = plain(body({ ...report, tokens: count, contextWindow: count }));
    expect(text).toContain(`${label} / ${label} tokens`);
  });

  it.each([
    ["below", 14.4, "Next: checkpoint at 30%", "text"],
    ["checkpoint", 30, "Next: warning at 35%", "warning"],
    ["warning", 35, "Next: compact at 40%", "orange"],
    ["compact", 40, "Compact at 40%", "error"],
  ])("shows the %s stage and its next action in the stage color", (stage, percent, next, color) => {
    const rows = body({ ...report, percent, stage });
    expect(plain(rows)).toContain(next);
    const styledPercent = `${percent.toFixed(1)}%`;
    const expected = color === "orange"
      ? theme.style(styledPercent, { fg: mixColors(theme.colors.warning, theme.colors.error, 0.5, "srgb") })
      : theme.fg(color as "text" | "warning" | "error", styledPercent);
    expect(rows.join("")).toContain(expected);
  });

  it("uses compact-only thresholds for a child and never invents warnings", () => {
    const child = { ...report, percent: 24, thresholds: { compact: 27 }, stage: "below" };
    const text = plain(body(child));
    expect(text).toContain("Next: compact at 27%");
    expect(text).not.toMatch(/checkpoint|warning/i);
    const expanded = plain(body(child, true));
    expect(expanded).toContain("compact 27%");
    expect(expanded).not.toMatch(/checkpoint|warning/i);
  });

  it("uses the reported thresholds instead of fixed warning offsets", () => {
    const custom = { ...report, percent: 82, stage: "checkpoint", thresholds: { idle: 81, checkpoint: 81, warning: 83, compact: 84 } };
    expect(plain(body(custom))).toContain("Next: warning at 83%");
    expect(plain(body({ ...custom, stage: "warning", percent: 83 }))).toContain("Next: compact at 84%");
    const ceiling = { ...custom, percent: 99, stage: "compact", thresholds: { idle: 95, checkpoint: 95, warning: 99, compact: 99 } };
    expect(plain(body(ceiling))).toContain("Compact at 99% reached");
  });

  it("distinguishes unknown usage, real zero and missing configuration", () => {
    const unknown = plain(body({ ...report, tokens: null, percent: null, stage: "unknown" }, true));
    expect(unknown).toMatch(/usage unavailable/i);
    expect(unknown).not.toMatch(/0\.0%|0 \/ 1\.05M/);
    expect(unknown).toContain("30%");
    const partial = plain(body({ ...report, tokens: 42, contextWindow: null, percent: null, stage: "unknown" }, true));
    expect(partial).toContain("Usage unavailable");
    expect(partial).toContain("Exact: 42 / unknown tokens");
    const zero = plain(body({ ...report, tokens: 0, percent: 0 }, false));
    expect(zero).toContain("0.0%");
    expect(zero).toContain("0 / 1.05M tokens");
    const unconfigured = plain(body({ ...report, thresholds: null, stage: "unconfigured" }, true));
    expect(unconfigured).toMatch(/threshold.*not configured/i);
    expect(unconfigured).not.toMatch(/Next:.*(?:checkpoint|warning|compact)/);
    const both = plain(body({ ...report, tokens: null, percent: null, thresholds: null, stage: "unknown" }));
    expect(both).toMatch(/usage unavailable/i);
    expect(both).toMatch(/threshold.*not configured/i);
  });

  it("fits collapsed and expanded output at narrow widths without losing facts when expanded", () => {
    expect(body(report, false, 0)).toEqual([]);
    expect(body(report, true, 0)).toEqual([]);
    for (const width of [1, 2, 4, 8, 16, 24, 40, 60, 100]) {
      for (const expanded of [false, true]) {
        expect(body(report, expanded, width).every(row => visibleWidth(row) <= width)).toBe(true);
      }
    }
    const narrow = plain(body(report, true, 24)).replace(/\s+/gu, " ");
    expect(narrow).toContain("151,250 / 1,050,000");
    expect(narrow).toContain("Stage: below");
    expect(narrow).toContain("warning 35%");
  });

  it("provides a context icon in both text and Nerd Font modes", () => {
    const text = plain(renderSpiderCall(args, theme, { iconStyle: "text" }).render(80));
    const nerd = plain(renderSpiderCall(args, theme, { iconStyle: "nerd" }).render(80));
    expect(text).toContain("◔  context");
    expect(nerd).toContain("\u{F04C5}  context");
  });

  it("reveals exact counts, all thresholds and stage through Pi's native click expansion", () => {
    // Pi stores its theme in two global symbol slots, including a legacy alias.
    const slots = ["@earendil-works/pi-coding-agent:theme", "@mariozechner/pi-coding-agent:theme"].map(Symbol.for);
    const original = slots.map(key => Object.getOwnPropertyDescriptor(globalThis, key));
    onTestFinished(() => slots.forEach((key, index) => {
      const descriptor = original[index];
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }));
    initTheme("dark", false);
    const tui = { requestRender() {} } as unknown as TUI;
    const card = new ToolExecutionComponent("spider", "id", args, { outputPad: 1 }, {
      renderCall: (params, _theme, ctx) => flushLeft(renderSpiderCall(params, theme, { ...ctx, iconStyle: "text" })),
      renderResult: (result, options, _theme, ctx) => flushLeft(renderSpiderResult(result, options, theme, ctx)),
    }, tui, "/project");
    const result = toToolResult(report);
    card.updateResult(result, false);
    const collapsed = card.render(80);
    expect(plain(collapsed)).not.toContain("151,250");
    const y = collapsed.findIndex(row => stripTerminalSequences(row).includes("14.4%"));
    expect(y).toBeGreaterThanOrEqual(0);
    expect(card.handleMouse({ type: "click", button: "left", x: 8, y, width: 80, height: collapsed.length,
      screenX: 8, screenY: y, shift: false, alt: false, ctrl: false })).toMatchObject({ handled: true });
    const expanded = plain(card.render(80));
    expect(expanded).toContain("151,250 / 1,050,000");
    expect(expanded).toContain("idle 30%");
    expect(expanded).toContain("checkpoint 30%");
    expect(expanded).toContain("warning 35%");
    expect(expanded).toContain("compact 40%");
    expect(expanded).toContain("Stage: below");
    const openRows = card.render(80);
    const openY = openRows.findIndex(row => stripTerminalSequences(row).includes("14.4%"));
    expect(card.handleMouse({ type: "click", button: "left", x: 8, y: openY, width: 80, height: openRows.length,
      screenX: 8, screenY: openY, shift: false, alt: false, ctrl: false })).toMatchObject({ handled: true });
    expect(plain(card.render(80))).not.toContain("151,250");
    expect(result.content).toEqual([{ type: "text", text: JSON.stringify(report, null, 2) }]);
  });
});
