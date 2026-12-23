import { withPiEvents, hostUnitPorts } from './fixtures/pi-events';
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { join, resolve } from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { paths } from "@spider/db-core";
import { validateToolArguments, type ToolCall } from "@earendil-works/pi-ai";
import { controlConfig } from "../control";
import { listCatalog } from "../control/models-cmd";
import spiderExtension from "../extension";
// A stand-in for pi's real ModelRegistry (dist/core/model-registry.d.ts).
// Field names are pi's, not ours: `reasoning` (not thinking) and
// `input: ("text"|"image")[]` (not a vision boolean).
const model = (provider: string, id: string, extra: any = {}) => ({
  id, name: id, provider, reasoning: false, input: ["text"], contextWindow: 200000, ...extra,
});
const mkRegistry = (all: any[], available?: any[]) => ({
  getAll: () => all,
  getAvailable: () => available ?? all,
});

describe("control models catalog", () => {
  // Mutation this catches: read pi.listModels/pi.availableModels (neither exists on pi)
  // -> catalog is always [].
  it("enumerates models from the registry", () => {
    const reg = mkRegistry([
      model("github-copilot", "claude-sonnet-5"),
      model("openai", "gpt-5"),
    ]);
    const c = listCatalog(reg);
    expect(c.length).toBeGreaterThan(0);
    expect(c.map((m: any) => m.id)).toContain("claude-sonnet-5");
  });

  it("maps pi's `reasoning` onto thinking", () => {
    const c = listCatalog(mkRegistry([model("openai", "o-thinky", { reasoning: true })]));
    expect(c.find((m: any) => m.id === "o-thinky")?.thinking).toBe(true);
  });

  it("derives vision from input including image, not a `vision` field", () => {
    const c = listCatalog(mkRegistry([model("openai", "sees", { input: ["text", "image"] })]));
    expect(c.find((m: any) => m.id === "sees")?.vision).toBe(true);
  });

  it("drops models the subscription does not grant, rather than listing them as unavailable", () => {
    const a = model("openai", "here");
    const b = model("openai", "gone");
    const c = listCatalog(mkRegistry([a, b], [a]));
    expect(c.map((m: any) => m.id)).toEqual(["here"]);
    expect(c.find((m: any) => m.id === "gone")).toBeUndefined();
  });

  it("a registry-less host degrades to an empty catalog, not a crash", () => {
    expect(listCatalog(undefined)).toEqual([]);
    expect(listCatalog({})).toEqual([]);
  });
});

describe("control models is wired through the real tool", () => {
  const originalGlobalRoot = paths.globalRoot;
  let cwd: string;
  beforeEach(() => {
    const root = resolve(process.env.SPIDER_TEST_FIXTURE_CHECKOUT!, ".spider/scratch");
    vi.stubEnv("GIT_CEILING_DIRECTORIES", root);
    cwd = mkdtempSync(join(root, "model-catalog-"));
    paths.globalRoot = join(cwd, "global");
  });
  afterEach(() => {
    paths.globalRoot = originalGlobalRoot;
    vi.unstubAllEnvs();
    rmSync(cwd, { recursive: true, force: true });
  });

  it("reports each effective role default's source when local overrides global", async () => {
    controlConfig("set", cwd, "models.defaults", { worker: "github-copilot/claude-opus-5" });
    controlConfig("set", cwd, "models.defaults", { worker: "github-copilot/claude-sonnet-5", reviewer: "github-copilot/claude-opus-5" }, "global");
    let tool: any;
    const pi: any = {
      registerTool: (t: any) => { if (t?.name === "spider") tool = t; },
      registerCommand: () => {}, registerMessageRenderer: () => {}, registerRenderer: () => {},
      registerShortcut: () => {}, on: () => pi, sendMessage: () => {}, addMessage: () => {},
    };
    spiderExtension(withPiEvents(pi), hostUnitPorts);
    const r: any = await tool.execute("m2", { action: "control", command: "models" }, undefined, undefined, {
      cwd, sessionId: "s-model-sources", modelRegistry: mkRegistry([model("github-copilot", "claude-sonnet-5")]),
    });
    expect(r.details.assignments.slice(0, 3)).toMatchObject([
      { role: "worker", source: "local", model: "github-copilot/claude-opus-5", unavailable: true },
      { role: "worker_complex", source: "local", fallback: true },
      { role: "reviewer", source: "global", model: "github-copilot/claude-opus-5", unavailable: true },
    ]);
    expect(r.details.assignments.slice(3, 8).every((row: any) => row.source === "default" && row.thinking === "off")).toBe(true);
  });

  it("control models clear removes only the selected local role", async () => {
    controlConfig("set", cwd, "models.defaults", { worker: "prov/local", reviewer: "prov/reviewer" });
    controlConfig("set", cwd, "models.defaults", { worker: "prov/global" }, "global");
    let tool: any;
    const pi: any = { registerTool: (t: any) => { if (t?.name === "spider") tool = t; }, registerCommand: () => {}, registerMessageRenderer: () => {}, registerRenderer: () => {}, registerShortcut: () => {}, on: () => pi, sendMessage: () => {}, addMessage: () => {} };
    spiderExtension(withPiEvents(pi), hostUnitPorts);
    const args = { action: "control", command: "models", op: "clear", key: "worker" };
    const call: ToolCall = { type: "toolCall", id: "m-clear", name: "spider", arguments: args };
    expect(validateToolArguments(tool, call)).toEqual(args);
    const r: any = await tool.execute("m-clear", args, undefined, undefined, { cwd, sessionId: "s-clear", modelRegistry: mkRegistry([]) });
    expect(r.details).toMatchObject({ ok: true, cleared: true, role: "worker" });
    expect(controlConfig("get", cwd, "models.defaults")).toEqual({ worker: "prov/global", reviewer: "prov/reviewer" });
  });

  it("returns assigned models without a catalog when the host provides a registry", async () => {
    let tool: any;
    const pi: any = {
      registerTool: (t: any) => { if (t?.name === "spider") tool = t; },
      registerCommand: () => {}, registerMessageRenderer: () => {}, registerRenderer: () => {},
      registerShortcut: () => {}, on: () => pi, sendMessage: () => {}, addMessage: () => {},
    };
    spiderExtension(withPiEvents(pi), hostUnitPorts);
    const r: any = await tool.execute("m1", { action: "control", command: "models" }, undefined, undefined, {
      cwd,
      sessionId: "s-models",
      modelRegistry: mkRegistry([model("github-copilot", "claude-sonnet-5")]),
    });
    expect(r.details.catalog).toBeUndefined();
    expect(r.details.assignments[0].model).toBe("github-copilot/claude-sonnet-5");
  });
});

describe("catalog lists ONLY what the subscription actually allows", () => {
  const reg = mkRegistry(
    [model("github-copilot", "claude-sonnet-5"), model("github-copilot", "claude-opus-4.5"),
     model("anthropic", "claude-sonnet-5"), model("amazon-bedrock", "anthropic.claude-sonnet-5")],
    [model("github-copilot", "claude-sonnet-5")],
  );

  // Mutation this catches: enumerate getAll() -> ~800 entries of provider catalogue,
  // nearly all unusable, dumped into the UI and the model's context.
  it("excludes models the user has no access to", () => {
    const c = listCatalog(reg);
    expect(c.length).toBe(1);
    expect(c[0].provider).toBe("github-copilot");
  });

  it("never returns an entry marked unavailable", () => {
    expect(listCatalog(reg).filter((m: any) => m.available === false)).toEqual([]);
  });

  it("falls back to getAll() when a host exposes no getAvailable()", () => {
    expect(listCatalog({ getAll: () => [model("openai", "gpt-5")] }).length).toBe(1);
  });
});
