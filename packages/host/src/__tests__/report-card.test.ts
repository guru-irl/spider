// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { expect, it } from "vitest";
import { renderSpiderResult } from "../render-result.js";

const id = "a".repeat(64);
const theme = { fg: (_: string, text: string) => text, bold: (text: string) => text };
const colored = { ...theme, fg: (color: string, text: string) => `<${color}>${text}` };
function lines(args: object, result: { details?: unknown; error?: string }, width = 78): string[] {
  const context = { args: { action: "report", op: "post", title: "Shop API load test", path: "load.md", ...args }, iconStyle: "text", isError: result.error !== undefined };
  const reply = { content: result.error ? [{ type: "text", text: result.error }] : [], details: result.details };
  return renderSpiderResult(reply, { expanded: false }, theme, context).render(width).map(line => line.trimEnd());
}

it.each([
  ["load.md", "Zed"], ["load.txt", "Zed"], ["load.html", "Firefox"], ["LOAD.HTM", "Firefox"],
])("names a published report and the app that opens %s", (path, app) => {
  const [title, place, ...rest] = lines({ path }, { details: { id } });
  expect(title).toMatch(/✓ +Shop API load test$/u);
  expect(place.trim()).toBe(`In Reports, opens in ${app}`);
  expect(rest).toEqual([]);
});

it("says that a report from another machine is still on its way", () => {
  const [title, place] = lines({}, { details: { id, status: "queued" } });
  expect(title).toMatch(/● +Shop API load test$/u);
  expect(place.trim()).toBe("On its way to the Mac. It then appears in Reports.");
});

it("keeps the title next to the reason when a report was not posted", () => {
  const [title, reason] = lines({}, { error: "Reports support .md, .txt, .html and .htm files." });
  expect(title).toMatch(/× +Shop API load test$/u);
  expect(reason.trim()).toBe("Reports support .md, .txt, .html and .htm files.");
  const card = renderSpiderResult({ content: [], details: { error: "No room left" } }, { expanded: false }, colored, { args: { action: "report", title: "Load" }, iconStyle: "text" }).render(78).join("\n");
  expect(card).toContain("<error>×");
  expect(card).toContain("<error>The report was not posted.");
});

it("keeps control characters out of the title and fits a narrow pane", () => {
  const shown = lines({ title: "Load\u001b[31m test\n for the shop API and its checkout" }, { details: { id } }, 30);
  expect(shown.map(line => line.trim())).toEqual([expect.stringMatching(/✓ +Load test for the shop…$/u), "In Reports, opens in Zed"]);
  expect(Math.max(...shown.map(line => line.length))).toBeLessThanOrEqual(30);
  expect(lines({ title: "Load\u0007\n test" }, { details: { id } })[0]).toMatch(/✓ +Load test$/u);
  expect(lines({ title: undefined }, { details: { id } })[0]).toMatch(/✓ +Report$/u);
});
