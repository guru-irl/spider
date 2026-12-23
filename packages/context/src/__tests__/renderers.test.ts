import { describe, it, expect } from "vitest";
import { renderImportResult } from "../renderers";
import type { ImportSummary } from "../import";

function assertComponent(c: any) {
  expect(typeof c.render).toBe("function");
  const lines = c.render(80);
  expect(Array.isArray(lines)).toBe(true);
  return lines.join("\n");
}

describe("renderImportResult", () => {
  it("summarizes imported/skipped/staged/committed counts", () => {
    const summary: ImportSummary = {
      imported: 3,
      skipped: 1,
      staged: 5,
      committed: 2,
      perSession: [],
    };
    const text = assertComponent(renderImportResult(summary));
    expect(text).toContain("import");
    expect(text).toContain("3");
    expect(text).toContain("imported");
    expect(text).toContain("committed");
  });
});
