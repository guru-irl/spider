// packages/ui/src/__tests__/ui.test.ts
import { describe, it, expect } from "vitest";
import { theme, Panel, SectionRule } from "../index";

describe("@spider/ui skeleton", () => {
  it("theme exposes the monochrome logo and a token() lookup", () => {
    expect(theme.glyph).toBe("◆");
    expect(typeof theme.token("accent")).toBe("string");
  });

  it("SectionRule renders a full-width rule bearing the glyph", () => {
    const lines = SectionRule("Status").render(40);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("◆");
    expect(lines[0].length).toBeLessThanOrEqual(40);
  });

  it("Panel renders a titled body within width", () => {
    const lines = Panel({ title: "T", body: ["a", "b"] }).render(20);
    expect(lines.some((l) => l.includes("a"))).toBe(true);
    for (const l of lines) expect(l.length).toBeLessThanOrEqual(20);
  });

});
