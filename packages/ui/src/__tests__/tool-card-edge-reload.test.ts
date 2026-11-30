import { stripTerminalSequences, type Component } from "@earendil-works/pi-tui";
import { expect, it, vi } from "vitest";
import { bindHalfBox } from "../tool-card-edge.js";

it("uses the newest half-box renderer on a reused shell", async () => {
  const bg = "\x1b[48;2;10;20;30m", reset = "\x1b[49m";
  const shell: Component & { paddingX: number } = {
    paddingX: 1, invalidate() {},
    render(width) {
      const blank = bg + " ".repeat(width) + reset;
      return [blank, bg + " content".padEnd(width) + reset, blank];
    },
  };
  let enabled = true;
  expect(bindHalfBox(shell, () => enabled)).toBe(true);
  expect(stripTerminalSequences(shell.render(12)[0])).toBe("▄".repeat(12));
  enabled = false;
  vi.resetModules();
  vi.doMock("../icons.js", async load => {
    const ui = await load<typeof import("../icons.js")>();
    return { ...ui, BAND_GLYPHS: { ...ui.BAND_GLYPHS, top: "x", bottom: "y" } };
  });
  try {
    const next = await import("../tool-card-edge.js");
    expect(next.bindHalfBox(shell, () => true)).toBe(false);
    expect(stripTerminalSequences(shell.render(12)[0])).toBe("x".repeat(12));
  } finally { vi.doUnmock("../icons.js"); vi.resetModules(); }
});
