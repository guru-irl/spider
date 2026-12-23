import { describe, it, expect } from "vitest";
import { rrfFuse } from "../recall";

describe("rrfFuse", () => {
  it("ranks an item appearing high in both lists above one winning a single list", () => {
    const fts = [{ key: "A" }, { key: "B" }, { key: "C" }];
    const vec = [{ key: "A" }, { key: "D" }, { key: "B" }];
    const fused = rrfFuse([{ channel: "words", items: fts }, { channel: "meaning", items: vec }]);
    expect(fused[0]).toMatchObject({ key: "A", match: "words and meaning" });
    expect(fused.findIndex(r => r.key === "B")).toBeLessThan(fused.findIndex(r => r.key === "C"));
  });

  it("counts each item once per list and reports its matching channels", () => {
    const fused = rrfFuse([
      { channel: "words", items: [{ key: "X" }, { key: "X" }, { key: "W" }] },
      { channel: "meaning", items: [{ key: "X" }, { key: "M" }] },
    ]);
    expect(fused.map(row => [row.key, row.match])).toEqual([
      ["X", "words and meaning"], ["W", "words only"], ["M", "meaning only"],
    ]);
    expect(fused[0].rrfScore).toBeCloseTo(2 / 61, 6);
    expect(fused[1].rrfScore).toBeCloseTo(1 / 62, 6);
  });
});
