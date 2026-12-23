import { readFileSync } from "node:fs";
import { Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import type { ThemeAdapter } from "../agents/types.js";
import { cutWords, fieldRows, keyRows, progressDots, stateMark, workRow } from "../screens/work-rows.js";

const plain: ThemeAdapter = { fg: (_, s) => s, bg: (_, s) => s, bold: s => s, glyph: "*" };
const tagged: ThemeAdapter = { ...plain, fg: (token, s) => `<${token}>${s}</>`, bg: (token, s) => `[${token}]${s}[/]` };

describe("work rows", () => {
  it("shortens a title at a word and leaves one that fits alone", () => {
    expect(cutWords("Finish the rollout in review", 28)).toBe("Finish the rollout in review");
    expect(cutWords("Finish the rollout in review", 20)).toBe("Finish the rollout…");
    expect(cutWords("Finish the rollout, then rest", 21)).toBe("Finish the rollout…");
    expect(cutWords("Finish the rollout in review", 19)).toBe("Finish the rollout…");
    expect(cutWords("Supercalifragilistic", 8)).toBe("Superca…");
    expect(cutWords("Anything", 0)).toBe("");
  });

  it("draws one dot per step and falls back to numbers for a long list", () => {
    expect(progressDots({ done: 3, total: 7 }, "Ongoing", plain)).toBe("●●●○○○○");
    expect(progressDots({ done: 12, total: 31 }, "Ongoing", plain)).toBe("12/31");
    expect(progressDots({ done: 0, total: 0 }, "Next", plain)).toBe("");
    expect(progressDots({ done: 1, total: 2 }, "Blocked", tagged)).toBe("<warning>●</><dim>○</>");
  });

  it("gives every state its own two-cell mark in both icon styles", () => {
    const states = ["Blocked", "Ongoing", "Next", "Paused", "Delivered", "Abandoned"] as const;
    for (const iconStyle of ["text", "nerd"] as const) {
      const marks = states.map(state => stateMark(state, { ...plain, iconStyle }));
      expect(new Set(marks).size).toBe(states.length);
      for (const mark of marks) expect(visibleWidth(mark)).toBe(2);
    }
  });

  it("fills the pane, keeps the right side whole and marks the selected row", () => {
    for (const width of [78, 40, 24]) {
      const line = workRow("A long title that cannot fit beside its progress", "●●○   5h", width, plain, true);
      expect(visibleWidth(line)).toBe(width);
      expect(line).toContain("●●○   5h");
      expect(line.startsWith("▌ ")).toBe(true);
    }
    expect(workRow("Title", "", 20, plain)).toBe("  Title".padEnd(20));
    expect(workRow("Title", "", 20, tagged, true)).toMatch(/^\[selectedBg\]<accent>▌<\/> Title/);
  });

  it("keeps the selected background through the last cell with the real theme", () => {
    const shipped = JSON.parse(readFileSync(new URL("../../../herdr/assets/themes/dracula-plus-glass.json", import.meta.url), "utf8"));
    const colors = Object.fromEntries(Object.entries(shipped.colors).map(([key, value]) => [key, shipped.vars[value as string] ?? value]));
    const real = new Theme(colors as ConstructorParameters<typeof Theme>[0], colors as ConstructorParameters<typeof Theme>[1], "truecolor");
    const themed: ThemeAdapter = { fg: (token, text) => real.fg(token as never, text),
      bg: (token, text) => real.bg(token as never, text), bold: text => real.bold(text), glyph: "*" };
    const line = workRow(themed.fg("text", "A title that is much too long to fit beside its age"), themed.fg("muted", "3h"), 40, themed, true);
    let background = false;
    let lastCellHasBackground = false;
    for (const token of line.matchAll(/\x1b\[([\d;]*)m|([^\x1b]+)/g)) {
      if (token[1] !== undefined) {
        const codes = token[1].split(";").map(Number);
        if (codes[0] === 48) background = true;
        if (codes.includes(0) && codes[0] !== 48 || codes.includes(49)) background = false;
      } else if (token[2]) lastCellHasBackground = background;
    }
    expect(lastCellHasBackground).toBe(true);
    expect(visibleWidth(line)).toBe(40);
  });

  it("lines up wrapped values under their label and stacks them in a narrow pane", () => {
    expect(fieldRows("Next", "Check the links and publish", 24, 8, plain)).toEqual([
      "Next    Check the links", "        and publish"]);
    expect(fieldRows("Blocked by", "Guru", 14, 12, plain)).toEqual(["Blocked by", "Guru"]);
    expect(fieldRows("Next", "", 24, 8, plain)).toEqual([]);
  });

  it("wraps key hints without splitting one", () => {
    const keys = [["↑↓", "move"], ["Enter", "open"], ["Esc", "close"]] as const;
    expect(keyRows(keys, 60, plain)).toEqual(["↑↓ move   Enter open   Esc close"]);
    expect(keyRows(keys, 22, plain)).toEqual(["↑↓ move   Enter open", "Esc close"]);
  });
});
