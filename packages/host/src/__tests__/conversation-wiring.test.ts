import { afterEach, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { commitBatch } from "@spider/context";
import { paths } from "@spider/db-core";
import { Value } from "typebox/value";
import spiderExtension, { buildActionCtx, SPIDER_PARAMETERS } from "../extension.js";
import { controlConfig } from "../control.js";
import { registerStructuredTools, type AdapterTool } from "../structured-results.js";
import { hostUnitPorts, withPiEvents } from "./fixtures/pi-events.js";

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

it("returns no conversation hits through the spider tool when conversations are off", async () => {
  const scratch = paths.scratch("worktree", process.cwd());
  const cwd = mkdtempSync(join(scratch, "conversation-search-"));
  roots.push(cwd);
  execFileSync("git", ["init", "-q", cwd]);
  const previous = paths.globalRoot;
  paths.globalRoot = join(cwd, "global");
  try {
    type Tool = Parameters<Parameters<typeof spiderExtension>[0]["registerTool"]>[0];
    let tool: Tool | undefined;
    const pi = withPiEvents({
      registerTool(candidate: Tool) { if (candidate.name === "spider") tool = candidate; },
      on() {},
    });
    spiderExtension(pi, hostUnitPorts);
    expect(tool).toBeDefined();
    const args = { action: "search", query: "quartz", kinds: ["conversation"] } as const;
    const sessionId = "search-fixture";
    const ctx = buildActionCtx(pi, args, sessionId, cwd);
    try {
      const timestamp = "2026-01-01T00:00:00.000Z";
      expect(commitBatch(ctx.repoDb, {
        session: { id: sessionId, startedAt: timestamp },
        rows: [{ entryAt: timestamp, entryId: "entry", part: 0, kind: "user", label: null, text: "quartz fixture" }],
        expect: null,
        progress: { sessionId, path: join(cwd, "fixture.jsonl"), headerSha256: "header", readBytes: 10, tailSha256: "tail" },
      })).toEqual({ inserted: 1 });
    } finally { ctx.db.close(); ctx.repoDb.close(); ctx.globalDb.close(); }

    const search = () => tool!.execute("search", args, undefined, undefined, { cwd, sessionId });
    expect(await search()).toMatchObject({ details: [{ kind: "conversation", snippet: "quartz fixture" }] });
    controlConfig("set", cwd, "conversations.enabled", false, "global");
    expect(await search()).toMatchObject({ details: [] });
  } finally { paths.globalRoot = previous; }
});
