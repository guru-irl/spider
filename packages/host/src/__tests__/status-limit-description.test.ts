import { expect, it } from "vitest";
import { SPIDER_TOOL_INPUT } from "../extension";

it("tells callers that status does not accept a limit", () => {
  for (const op of ["view", "history"]) {
    expect(() => SPIDER_TOOL_INPUT.prepareArguments({ action: "status", op, limit: 1 }))
      .toThrow("invalid status arguments");
  }
  expect(SPIDER_TOOL_INPUT.parameters.properties.limit.description).toMatch(/status.*does not accept.*limit/i);
});
