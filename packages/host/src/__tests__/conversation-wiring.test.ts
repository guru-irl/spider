import { afterEach, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { paths } from "@spider/db-core";
import { Value } from "typebox/value";
import { SPIDER_PARAMETERS } from "../extension.js";
import { controlConfig } from "../control.js";
import { registerStructuredTools, type AdapterTool } from "../structured-results.js";

it("offers conversation and around in the spider tool schema", () => {
  expect(SPIDER_PARAMETERS.properties.kinds.items.enum).toContain("conversation");
  expect(SPIDER_PARAMETERS.properties.around.type).toBe("string");
});

it("accepts conversation hits in structured search results", async () => {
  const tools = new Map<string, AdapterTool>();
  const hit = { id: "conv:fixture:1", kind: "conversation", title: "A session", snippet: "The result" };
  registerStructuredTools({ registerTool: tool => tools.set(tool.name, tool) }, {
    name: "spider", description: "", parameters: SPIDER_PARAMETERS,
    execute: async () => ({ content: [{ type: "text", text: "The result" }], details: [hit] }),
  }, () => ({ secretScrub: true, injectionScan: true }));
  const tool = tools.get("spider_search")!;
  const result = await tool.execute("fixture", { action: "search", query: "result" }, undefined, undefined, {}) as any;
  expect(result.structuredContent).toMatchObject({ outcome: "ok", hits: [hit] });
  expect(Value.Check(tool.outputSchema as any, result.structuredContent)).toBe(true);
});

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
it("rejects a local conversations.enabled and defaults to true", () => {
  const scratch = join(process.cwd(), ".spider", "scratch", "conversation-wiring"); mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, "config-")); roots.push(root); execFileSync("git", ["init", "-q", root]);
  const previous = paths.globalRoot; paths.globalRoot = join(root, "global");
  try {
    expect(controlConfig("get", root, "conversations.enabled")).toBe(true);
    expect(() => controlConfig("set", root, "conversations.enabled", false, "local")).toThrow('conversations.enabled is global-only; use scope:"global"');
  } finally { paths.globalRoot = previous; }
});
