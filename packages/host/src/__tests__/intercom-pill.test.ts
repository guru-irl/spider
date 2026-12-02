import { parseColor, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { expect, it } from "vitest";
import { identityPill } from "../../../herdr/assets/shared/look.js";
import { renderIntercomPill } from "../intercom-pill.js";
import { accentFixtureTheme } from "./fixtures/accent-theme.js";

const theme = accentFixtureTheme();
const draw = (name: string, accent?: string) => renderIntercomPill(theme, "toolSuccessBg", name, { name }, () => accent);
const expected = (name: string, accent: string, tint: string) => theme.style(` ${name} `, {
  fg: parseColor(tint), bg: parseColor(accent), italic: true, inverse: true,
});

it("uses a stable tint for an unknown accent and distinguishes names", () => {
  const planner = expected("planner", "#bd93f9", "#362d45");
  expect(draw("planner")).toBe(planner);
  expect(draw("reviewer")).toBe(expected("reviewer", "#d6acff", "#3c3246"));
  expect(draw("planner")).toBe(planner);
});

it.each(["red", "#fff", "#12345g", "#FF79C6 ", "#FF79C6\n"])("treats %j as unknown", accent => {
  expect(draw("planner", accent)).toBe(expected("planner", "#bd93f9", "#362d45"));
});

it("accepts and normalizes uppercase hex", () => {
  expect(draw("planner", "#FF79C6")).toBe(expected("planner", "#ff79c6", "#45273a"));
});

it("caps the name at 32 cells, including the ellipsis but not the padding", () => {
  const label = stripTerminalSequences(draw("計".repeat(16) + "a"));
  expect(label).toBe(` ${"計".repeat(15)}… `);
  expect(visibleWidth(label.slice(1, -1))).toBeLessThanOrEqual(32);
  expect(stripTerminalSequences(draw("a".repeat(40)))).toBe(` ${"a".repeat(31)}… `);
  expect(stripTerminalSequences(draw("計".repeat(16)))).toBe(` ${"計".repeat(16)} `);
});

it("keeps the plain label when the theme has no colors or styling", () => {
  for (const unstyled of [{ colors: theme.colors }, { style: theme.style.bind(theme) }]) {
    expect(renderIntercomPill(unstyled, "toolSuccessBg", "planner", { name: "planner" })).toBe("planner");
  }
});

it("uses the same palette slot as Herdr for each displayed name", () => {
  const slots = { ansi2: "#50fa7b", ansi4: "#bd93f9", ansi5: "#ff79c6", ansi6: "#8be9fd", ansi12: "#d6acff", ansi13: "#ff92df", foreground: "#eeeeee" };
  const tints: Record<string, string> = {
    "#50fa7b": "#1e4329", "#bd93f9": "#362d45", "#ff79c6": "#45273a", "#8be9fd": "#2b4046", "#d6acff": "#3c3246", "#ff92df": "#452d3f",
  };
  const names = ["planner", "reviewer", "builder", "tester", "scout", "writer", "worker", "watcher", "analyst", "editor", "runner", "designer", "fixer", "reader", "maintainer", "observer", "team blue", "Plan-2", "計画", "équipe", "🛠 tools"];
  const used = new Set<string>();
  for (const name of names) {
    const accent = identityPill(name, slots, undefined)!.background.slice(0, 7);
    expect(draw(name), name).toBe(expected(name, accent, tints[accent]));
    used.add(accent);
  }
  expect(used.size).toBe(6);
});
