import { expect, it } from "vitest";
import { usageLabel } from "../usage-contract.js";

it("validates each usage thinking field against the supported wire values", () => {
  for (const field of ["thinking", "thinkingLevel", "providerThinkingLevel"] as const) {
    for (const level of ["off", "none", "minimal", "low", "medium", "high", "xhigh", "max"]) {
      expect(usageLabel("call", field, level)).toBe(level);
    }
    expect(usageLabel("call", field, "invalid")).toBeNull();
  }
});
