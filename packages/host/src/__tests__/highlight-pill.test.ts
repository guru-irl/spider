import { describe, expect, it } from "vitest";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { renderHighlightPill } from "../render-result";
import { accentFixtureTheme } from "./fixtures/accent-theme";

const theme = accentFixtureTheme();
const plain = (row: string) => stripTerminalSequences(row);

describe("highlight pills", () => {
  it("renders a square tint with colored bold text and exactly two padding cells", () => {
    const row = renderHighlightPill(theme, "#c792ea", "preference", "tint");
    expect(plain(row)).toBe(" preference ");
    expect(visibleWidth(row)).toBe(12);
    expect(row).toBe("\x1b[38;2;56;45;66m\x1b[48;2;199;146;234m\x1b[1m\x1b[7m preference \x1b[27m\x1b[22m\x1b[49m\x1b[39m");
  });

  it.each([
    ["success", "80;250;123", "exec"],
    ["error", "255;110;110", "fail"],
    ["warning", "255;203;107", "run"],
    ["accent", "130;170;255", "search"],
  ])("renders %s solid status with a dark foreground", (color, rgb, label) => {
    const row = renderHighlightPill(theme, color, label, "solid");
    expect(plain(row)).toBe(` ${label} `);
    expect(visibleWidth(row)).toBe(label.length + 2);
    expect(row).toBe(`\x1b[38;2;${rgb}m\x1b[48;2;16;16;18m\x1b[1m\x1b[7m ${label} \x1b[27m\x1b[22m\x1b[49m\x1b[39m`);
  });

  it.each(["muted", "gray"])("renders %s solid status as a gray background with theme text", color => {
    const row = renderHighlightPill(theme, color, "run", "solid");
    expect(plain(row)).toBe(" run ");
    expect(row).toContain("\x1b[38;2;69;69;70m\x1b[48;2;229;229;231m\x1b[1m\x1b[7m run \x1b[27m");
  });

  it("keeps the entire label opaque even when its input contains style resets", () => {
    const row = renderHighlightPill(theme, "success", "\x1b[31mex\x1b[0mi\x1b[27mt", "solid");
    expect(row).toBe("\x1b[38;2;80;250;123m\x1b[48;2;16;16;18m\x1b[1m\x1b[7m exit \x1b[27m\x1b[22m\x1b[49m\x1b[39m");
  });

  it("counts terminal cells for wide labels", () => {
    const row = renderHighlightPill(theme, "success", "猫", "solid");
    expect(plain(row)).toBe(" 猫 ");
    expect(visibleWidth(row)).toBe(4);
  });

  it("falls back to a square padded label when no theme colors are available", () => {
    const row = renderHighlightPill({}, "success", "exec", "solid");
    expect(row).toBe(" exec ");
  });
});
