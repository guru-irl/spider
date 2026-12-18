import { describe, it, expect } from "vitest";
import { emptyResult } from "../types.js";

describe("organism types", () => {
  it("emptyResult is a zeroed DigestResult", () => {
    const r = emptyResult();
    expect(r.memory).toEqual([]);
    expect(r).not.toHaveProperty("todos");
    expect(r.skills).toEqual([]);
  });
});
