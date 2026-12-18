import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { buildSpiderBlock } from "../agentsmd-content.js";

it("renders the approved Spider block byte for byte", () => {
  const expected = readFileSync(new URL("./fixtures/approved-spider-block.md", import.meta.url));
  expect(Buffer.from(buildSpiderBlock() + "\n")).toEqual(expected);
});
