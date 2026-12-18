import { withPiEvents, hostUnitPorts } from './fixtures/pi-events';
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { paths, setGlobalDbPathForTests } from "@spider/db-core";
import { join, resolve } from "node:path";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { buildActionCtx, SPIDER_PARAMETERS, default as spiderExtension } from "../extension";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import { registryWith, result } from "../../../subagents/src/__tests__/helpers/decision-fixtures";
import { assignedModels } from "../control/models-cmd";
import { configValues, controlConfig, modelDefaultLayers } from "../control";
import { skillReviewOptions } from "../skill-reviewer";
import { renderSpiderResult } from "../render-result";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { makeRunHandler, teardownAllAsync } from "@spider/subagents";
import { ROLE_POLICY } from "@spider/models";
import { isAgentModelRole, MODEL_ROLES } from "@spider/ui";

let cwd: string;
beforeEach(() => {
  const root = resolve(process.env.SPIDER_TEST_FIXTURE_CHECKOUT!, ".spider/scratch");
  vi.stubEnv("GIT_CEILING_DIRECTORIES", root);
  cwd = mkdtempSync(join(root, "model-policy-"));
  paths.globalRoot = join(cwd, "global");
  setGlobalDbPathForTests(join(paths.globalRoot, "spider.db"));
});
const originalGlobalRoot = paths.globalRoot;
const contexts: ReturnType<typeof buildActionCtx>[] = [];
afterEach(async () => {
  await teardownAllAsync();
  for (const ctx of contexts.splice(0)) for (const db of new Set([ctx.db, ctx.repoDb, ctx.globalDb])) { if (db.raw.open) db.close(); }
  setGlobalDbPathForTests(null);
  paths.globalRoot = originalGlobalRoot;
  vi.unstubAllEnvs();
  rmSync(cwd, { recursive: true, force: true });
});
const expected = {
  worker: "github-copilot/gpt-6.1-sol:high",
  planner: "github-copilot/gpt-6.1-sol:high",
  researcher: "github-copilot/gpt-6.1-sol:high",
  oracle: "github-copilot/claude-opus-5.5:medium",
  reviewer: "github-copilot/claude-opus-5.5:high",
  scout: "github-copilot/gpt-6-luna:low",
  watcher: "github-copilot/gpt-6-luna:low",
  digest: "github-copilot/gpt-6-luna:low",
  self_name: "github-copilot/gpt-6-luna:low",
  upstream_watch: "github-copilot/gpt-6-luna:low",
};
const models = ["claude-sonnet-5.5", "gpt-5.4", "gpt-6-terra", "gpt-6-luna", "gpt-6.1-sol", "claude-opus-5.5"].map(id => ({ provider: "github-copilot", id, reasoning: true, input: ["text"] }));
const registry = { getAll: () => models, getAvailable: () => models };

function toolFixture() {
  let tool: any;
  const pi: any = { registerTool: (t: any) => { if (t.name === "spider") tool = t; }, registerCommand: () => {}, registerMessageRenderer: () => {}, registerRenderer: () => {}, registerShortcut: () => {}, on: () => pi, sendMessage: () => {}, addMessage: () => {} };
  spiderExtension(withPiEvents(pi), hostUnitPorts);
  return { tool, pi };
}

function captureLaunches(ctx: ReturnType<typeof buildActionCtx>, profile: string) {
  const launches: string[][] = [];
  const handler = makeRunHandler({ spawner: spec => {
    launches.push(spec.argv);
    return { kill() {}, detach() {}, wait: async () => ({ exitCode: 0, result: "done" }) };
  } });
  async function run(thinking?: string) {
    let finished!: () => void;
    const done = new Promise<void>(resolve => { finished = resolve; });
    const result = await handler({ agent: "worker", profile, task: "compare", thinking }, { ...ctx, pi: { sendMessage: finished } });
    await done;
    return result;
  }
  return { launches, run };
}

const baseline = { worker: "github-copilot/gpt-6.1-terra:xhigh", planner: "github-copilot/gpt-6.3-astra:medium" };
function routingRegistry() {
  const available = [...models, ...["gpt-6.1-terra", "gpt-6.2-sol"].map(id => ({
    provider: "github-copilot", id, reasoning: true, input: ["text"], thinkingLevelMap: { xhigh: "xhigh", max: "max" },
  }))];
  const classify = vi.fn<ModelRegistry["classify"]>(async () => result({ type: "choice", choice: "integration", confidence: .95,
    probabilities: { routine: .01, intensive: .01, integration: .96, difficult: .01, architecture: .01 } }));
  const catalog = {
    ...registryWith(classify), getAvailable: () => available, getAll: () => available,
    find: (provider: string, id: string) => available.find(m => m.provider === provider && m.id === id),
    getProvider: () => ({}), getProviderAuthStatus: () => ({ configured: true }),
  };
  return { catalog, classify, lookup: vi.spyOn(catalog, "getAvailableOfType") };
}

// Exercise the real routing preflight and stop at the first write boundary, before any child can start.
const preflight = makeRunHandler({ makeStore() { throw Error("reached run store"); } });
function runContext(catalog: unknown, args: Record<string, unknown> = {}) {
  const ctx = buildActionCtx({ registerTool() {}, on() {} }, { ...args, action: "run" }, "routing", cwd, undefined, catalog, undefined, "github-copilot/parent");
  contexts.push(ctx);
  return ctx;
}

describe("worker routing settings", () => {
  // Break caught: the nonroutine limit is clipped in a narrow collapsed card.
  it("keeps eligible routing readable in a narrow pane", async () => {
    const { catalog } = routingRegistry();
    const { tool } = toolFixture();
    const args = { action: "control", command: "models" };
    const show = (provider: string) => tool.execute("routing-card", args, undefined, undefined,
      { cwd, sessionId: "routing-card", modelRegistry: catalog, model: { provider, id: "parent" } });
    const response = await show("github-copilot");
    const routing = response.details.routing;
    expect(routing?.eligible).toBe(true);
    const candidates: Array<{ slot: string; ref: string; ready: boolean }> = routing.candidates;
    expect(candidates).toHaveLength(5);
    expect(new Set(candidates.map(candidate => candidate.slot)).size).toBe(5);
    for (const expanded of [false, true]) {
      const lines = renderSpiderResult(response, { expanded }, {}, { args }).render(40).map(stripTerminalSequences);
      expect(lines.filter(line => visibleWidth(line) > 40).map(line => [visibleWidth(line), line]), `expanded=${expanded}`).toEqual([]);
      const text = lines.join("\n").replace(/\s+/g, " ");
      expect(text).toMatch(/Automatic routing: on · eligible/i);
      expect(text).toMatch(/nonroutine limit: 8 per dispatch/i);
      const start = lines.findIndex(line => line.includes("LOCAL READINESS"));
      expect(start).toBeGreaterThanOrEqual(0);
      for (const [index, { slot, status, ref }] of candidates.map(candidate => ({
        ...candidate, status: candidate.ready ? "ready" : "not ready",
      })).entries()) {
        const row = lines.findIndex((line, i) => i > start && new RegExp(`^\\s*${slot}\\s+${status}\\b`).test(line));
        expect(row, `${slot} status`).toBeGreaterThan(start);
        if (expanded) {
          const next = index + 1 < candidates.length
            ? lines.findIndex((line, i) => i > row && new RegExp(`^\\s*${candidates[index + 1].slot}\\s+`).test(line))
            : lines.findIndex((line, i) => i > row && /Planner \(writing-plans\)/.test(line));
          expect(next).toBeGreaterThan(row);
          expect(lines.slice(row, next).join("").replace(/\s/g, "")).toContain(ref);
          if (index === candidates.length - 1) {
            expect(lines.slice(next).join("").replace(/\s/g, "")).toContain(`Planner(writing-plans):${routing.planner}`);
          }
        }
      }
    }
    const ineligible = await show("other");
    expect(renderSpiderResult(ineligible, { expanded: true }, {}, { args }).render(40).join("\n")).not.toMatch(/Automatic routing|LOCAL READINESS|Custom pins/);
    controlConfig("set", cwd, "models.workerRouting", false, "global");
    const off = await show("github-copilot");
    expect(renderSpiderResult(off, { expanded: true }, {}, { args }).render(40).join("\n")).not.toMatch(/Automatic routing|LOCAL READINESS|Custom pins/);
  });

  // Break caught: the card implies that automatic choices override explicitly configured roles.
  it("explains that custom worker and planner pins override routing", async () => {
    const { catalog } = routingRegistry();
    const { tool } = toolFixture();
    controlConfig("set", cwd, "models.defaults", {
      worker: "github-copilot/gpt-6.2-sol:high", planner: "github-copilot/gpt-6.1-terra:xhigh",
    });
    const args = { action: "control", command: "models" };
    const response = await tool.execute("pinned-card", args, undefined, undefined,
      { cwd, sessionId: "pinned-card", modelRegistry: catalog, model: { provider: "github-copilot", id: "parent" } });
    expect(response.details.routing?.eligible).toBe(true);
    expect(response.details.assignments.find((row: { role: string }) => row.role === "worker")).toMatchObject({ model: "github-copilot/gpt-6.2-sol", source: "local" });
    expect(response.details.assignments.find((row: { role: string }) => row.role === "planner")).toMatchObject({ model: "github-copilot/gpt-6.1-terra", source: "local" });
    const text = renderSpiderResult(response, { expanded: false }, {}, { args }).render(40).map(stripTerminalSequences).join("\n");
    expect(text).toMatch(/custom pins (?:override|take precedence over) routing/i);
    expect(text).toMatch(/worker and planner.*manual defaults/i);
  });

  it("shows readiness without calling Decision 1 and follows the active provider", async () => {
    const { catalog, lookup, classify } = routingRegistry();
    const { tool } = toolFixture();
    const show = async (provider: string, modelRegistry: unknown) => (await tool.execute("models", {
      action: "control", command: "models", model: "github-copilot/argument",
    }, undefined, undefined, { cwd, sessionId: "models", modelRegistry, model: { provider, id: "parent" } })).details;
    const active = await show("github-copilot", catalog);
    expect(active.routing).toEqual({ enabled: true, eligible: true, premiumLimit: 8, planner: baseline.planner, candidates: [
      { slot: "routine", ref: baseline.worker, ready: true },
      { slot: "intensive", ref: "github-copilot/gpt-6.1-terra:max", ready: true },
      { slot: "integration", ref: "github-copilot/gpt-6.2-sol:high", ready: true },
      { slot: "difficult", ref: "github-copilot/gpt-6.2-sol:xhigh", ready: true },
      { slot: "architecture", ref: baseline.planner, ready: false },
    ] });
    expect((await show("other", catalog)).routing?.eligible).not.toBe(true);
    expect((await show("github-copilot", { ...catalog, getProviderAuthStatus: () => ({ configured: false }) })).routing?.eligible).not.toBe(true);
    controlConfig("set", cwd, "models.workerRouting", false, "global");
    const off = await show("github-copilot", catalog);
    expect(off.assignments).toEqual(active.assignments);
    expect(off.routing?.enabled).not.toBe(true);
    await expect(preflight({ task: "implement" }, runContext(catalog))).rejects.toThrow("reached run store");
    expect(lookup).not.toHaveBeenCalled();
    expect(classify).not.toHaveBeenCalled();
  });

  it("routes shipped defaults and exact baseline roles, but not profiles or a target's custom pin", async () => {
    const { catalog, lookup, classify } = routingRegistry();
    const task = { task: "implement" };
    await expect(preflight(task, runContext(catalog))).rejects.toThrow("reached run store");
    expect(classify).toHaveBeenCalledTimes(1);
    controlConfig("set", cwd, "models.defaults", baseline, "global");
    controlConfig("set", cwd, "models.workerPremiumLimit", 0, "global");
    const args = { ...task, "models.workerRouting": false, "models.workerPremiumLimit": 99, workerPolicy: { kind: "off" } };
    const ctx = runContext(catalog, args);
    await expect(preflight(args, ctx)).rejects.toThrow(/premium limit 0/);
    expect(classify).toHaveBeenCalledTimes(2);
    const skill = join(cwd, "SKILL.md");
    writeFileSync(skill, "synthetic skill", { flag: "wx" });
    await expect(preflight({ agent: "planner", task: "plan", skill: "writing-plans" }, { ...ctx,
      pi: { getCommands: () => [{ source: "skill", name: "skill:writing-plans", sourceInfo: { path: skill } }] },
    })).rejects.toThrow(/exact worker assignment/);
    for (const override of [{ profile: "regular" }, { profile: "complex" }, { thinking: "medium" }, { model: "other/custom" }]) {
      await expect(preflight({ ...task, ...override }, ctx)).rejects.toThrow("reached run store");
    }
    const target = mkdtempSync(join(cwd, "target-"));
    controlConfig("set", target, "models.defaults", { worker: "other/custom" });
    await expect(preflight(task, runContext(catalog, { cwd: target }))).rejects.toThrow("reached run store");
    expect(lookup).toHaveBeenCalledTimes(2);
  });

  it("blocks both scopes of the config tool and ignores a local opt-out", async () => {
    const { tool } = toolFixture();
    const { catalog, classify } = routingRegistry();
    const local = join(cwd, ".spider");
    mkdirSync(local, { recursive: true });
    writeFileSync(join(local, "config.json"), JSON.stringify({ "models.workerRouting": false }), { flag: "wx" });
    expect(configValues(cwd).warnings).toContainEqual(expect.stringMatching(/models.workerRouting.*ignored/));
    for (const key of ["models.workerRouting", "models.workerPremiumLimit"]) {
      for (const scope of ["repo", "global"]) for (const op of ["set", "unset"]) {
        const response = await tool.execute("protect", { action: "control", command: "config", op, scope, key, value: key.endsWith("Limit") ? 99 : false },
          undefined, undefined, { cwd, sessionId: "protect", modelRegistry: catalog });
        expect(response.details).toMatchObject({ ok: false, error: expect.stringContaining("protected") });
      }
    }
    await expect(preflight({ task: "implement" }, runContext(catalog))).rejects.toThrow("reached run store");
    expect(classify).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["bad switch", '{"models.workerRouting":"false"}', /models.workerRouting/],
    ["bad cap", '{"models.workerPremiumLimit":-1}', /models.workerPremiumLimit/],
    ["broken JSON", '{"models.workerRouting":false,', /global config/i],
    ["unreadable file", undefined, /global config/i],
  ] satisfies [string, string | undefined, RegExp][])("refuses automatic picks only for %s", async (_, raw, reason) => {
    const { catalog, lookup } = routingRegistry();
    mkdirSync(paths.globalRoot, { recursive: true });
    const file = join(paths.globalRoot, "config.json");
    if (raw === undefined) mkdirSync(file); // EISDIR even for a privileged test process.
    else writeFileSync(file, raw, { flag: "wx" });
    const ctx = runContext(catalog);
    await expect(preflight({ task: "implement" }, ctx)).rejects.toThrow(reason);
    await expect(preflight({ task: "review", agent: "reviewer" }, ctx)).rejects.toThrow("reached run store");
    await expect(preflight({ task: "implement", profile: "regular" }, ctx)).rejects.toThrow("reached run store");
    expect(assignedModels(cwd, catalog, ctx.parentModel).errors.join(" ")).toMatch(/models.worker|config file/);
    expect(lookup).not.toHaveBeenCalled();
  });
});

describe("host model policy", () => {
  // Break caught: control reports only persisted overrides, not the shipped routing defaults.
  it("reports all built-in role defaults and their default provenance", async () => {
    const { tool } = toolFixture();
    const r = await tool.execute("policy", { action: "control", command: "models" }, undefined, undefined, { cwd, sessionId: "policy", modelRegistry: registry });
    const rows = r.details.assignments;
    expect(rows.map((r: any) => r.role)).toEqual(["worker", "worker_complex", "reviewer", "planner", "researcher", "oracle", "scout", "watcher", "background_review", "memory_review", "skill_review"]);
    expect(rows[0]).toMatchObject({ model: "github-copilot/gpt-6.1-sol", thinking: "high" });
    expect(rows[2]).toMatchObject({ model: "github-copilot/claude-opus-5.5", thinking: "high" });
    expect(rows[1]).toMatchObject({ fallback: true, model: rows[0].model, thinking: rows[0].thinking });
    expect(rows.slice(0, 8).every((r: any) => r.source === "default")).toBe(true);
    expect(JSON.stringify(r)).not.toMatch(/catalog|gpt-5\.4|digest|self_name|upstream_watch/);
  });

  it("advertises the configured planner", () => {
    const description = SPIDER_PARAMETERS.properties.agent.description;
    for (const word of [/planner/i, /fresh/i, /writing-plans/i]) expect(description).toMatch(word);
  });

  it("advertises profiles on workers in all four shapes", () => {
    const { tool } = toolFixture();
    const params = tool.parameters.properties;
    for (const schema of [params, ...[params.tasks, params.chain, params.pipeline].map(group => group.items.properties)]) {
      expect(schema.profile.enum).toEqual(["regular", "complex"]);
      expect(schema.profile.description).toMatch(/worker only/i);
    }
  });

  it("reports the learner's actual nested override and reviewer thinking source", async () => {
    const { tool } = toolFixture();
    controlConfig("set", cwd, "auxiliary", { background_review: { model: "gpt-6-terra" } });
    controlConfig("set", cwd, "skills.reviewer.thinking", "medium", "global");
    const args = { action: "control", command: "models" };
    const result = await tool.execute("automation", args, undefined, undefined, { cwd, sessionId: "automation", modelRegistry: registry });
    expect(result.details.assignments).toContainEqual(expect.objectContaining({ role: "background_review", source: "local", model: "github-copilot/gpt-6-terra", thinking: "low" }));
    expect(result.details.assignments).toContainEqual(expect.objectContaining({ role: "skill_review", source: "default", thinkingSource: "global", thinking: "medium" }));
  });

  it("shows invalid pins and the regular fallback, but not disabled automation", async () => {
    const { tool } = toolFixture();
    controlConfig("set", cwd, "models.defaults", { worker: "gpt-6-terra:medium", oracle: "github-copilot/gpt-6-terra:bogus", reviewer: 3 });
    controlConfig("set", cwd, "organism", { enabled: false });
    controlConfig("set", cwd, "skills.reviewer.enabled", false, "global");
    controlConfig("set", cwd, "memory.reviewer.enabled", false, "global");
    const args = { action: "control", command: "models" };
    const result = await tool.execute("flags", args, undefined, undefined, { cwd, sessionId: "flags", modelRegistry: registry });
    expect(result.details.assignments[1]).toMatchObject({ model: "github-copilot/gpt-6-terra", source: "local", thinking: "medium", fallback: true });
    const text = renderSpiderResult(result, {}, {}, { args }).render(95).map(stripTerminalSequences).join("\n");
    expect(text).toMatch(/Complex worker.*worker fallback/);
    expect(text).toMatch(/Oracle.*invalid/);
    expect(text).toContain("invalid models.defaults.reviewer");
    expect(text).not.toContain("AUTOMATION");
  });

  it.each([
    { profile: "complex", global: { worker_complex: "gpt-5.4:low" }, local: { worker_complex: " " }, source: "global", id: "gpt-5.4", level: "low" },
    { profile: "complex", global: { worker_complex: "" }, local: { worker: "gpt-6-terra:medium" }, source: "local", id: "gpt-6-terra", level: "medium" },
    { profile: "regular", global: { worker: " " }, local: { worker: "" }, source: "default", id: "gpt-6.1-sol", level: "high" },
  ])("skips blank pins and launches the $source $profile assignment", async ({ profile, global, local, source, id, level }) => {
    const pi = { registerTool() {}, on() {} };
    controlConfig("set", cwd, "models.defaults", global, "global");
    controlConfig("set", cwd, "models.defaults", local);
    const layers = modelDefaultLayers(cwd);
    const { assignments, errors } = assignedModels(cwd, registry);
    const row = assignments[profile === "complex" ? 1 : 0];
    const model = `github-copilot/${id}`;
    expect(errors.join("\n")).toContain("invalid models.defaults.worker");
    expect(row).toMatchObject({ source, model, thinking: level });
    expect(!!row.fallback).toBe(profile === "complex" && source === "local");
    expect(Object.values(layers.defaults).every(ref => ref.trim())).toBe(true);
    const ctx = buildActionCtx(pi, { action: "run" }, "blank", cwd, undefined, registry);
    contexts.push(ctx);
    const { launches, run } = captureLaunches(ctx, profile);
    await run();
    for (const [flag, value] of [["--model", model], ["--thinking", level]]) {
      const index = launches[0].indexOf(flag);
      expect(launches[0].slice(index, index + 2)).toEqual([flag, value]);
    }
  });

  it("distinguishes unavailable colon IDs from bad suffixes on known models", () => {
    const base = { provider: "other", id: "route" };
    const variant = { ...base, id: "route:free" };
    controlConfig("set", cwd, "models.defaults", { worker: "other/route:free", planner: "unknown/id:v2", oracle: "other/route:bogus" });
    const { assignments } = assignedModels(cwd, { ...registry, getAll: () => [...models, base, variant] });
    for (const role of ["worker", "planner", "oracle"]) {
      expect(assignments.find(row => row.role === role)).toMatchObject({ unavailable: true, invalid: role === "oracle" });
    }
  });

  it("reports the automation error message without an Error prefix", () => {
    controlConfig("set", cwd, "auxiliary", { background_review: { provider: "one", model: "two/model" } });
    expect(assignedModels(cwd, registry).errors).toContain("Organism auxiliary provider and qualified model disagree.");
  });

  it("does not label parent inheritance as a regular worker fallback", () => {
    const complex = assignedModels(cwd, undefined, "parent/model").assignments[1];
    expect(complex).toMatchObject({ source: "parent", model: "parent/model" });
    expect(complex.fallback).toBeFalsy();
  });

  it("refuses inert assignments without rewriting saved defaults", async () => {
    const { tool } = toolFixture();
    const saved = { digest: "legacy/model", worker: "existing/model" };
    controlConfig("set", cwd, "models.defaults", saved, "global");
    for (const key of ["digest", "self_name", "upstream_watch"]) {
      const args = { action: "control", command: "models", op: "set", key, value: expected.worker };
      const result = await tool.execute(key, args, undefined, undefined, { cwd, sessionId: "inert", modelRegistry: registry });
      expect(result.details).toMatchObject({ ok: false, error: expect.stringContaining(key) });
      expect(result.details.error).toMatch(/unused|not used|no .*consumer/i);
    }
    expect(modelDefaultLayers(cwd).global).toEqual(saved);
  });

  it("matches the local complex worker launch, clamps thinking and expands only assigned refs", async () => {
    const { tool, pi } = toolFixture();
    const input = { cwd, sessionId: "profiles", modelRegistry: registry };
    const args = { action: "control", command: "models" };
    try {
      const saved = await tool.execute("set", { ...args, op: "set", key: "worker_complex", value: "github-copilot/gpt-5.4:low" }, undefined, undefined, input);
      expect(saved.details.ok).toBe(true);
      controlConfig("set", cwd, "models.defaults", { worker_complex: "gpt-6-terra:max", scout: "missing/ref" });
      controlConfig("set", cwd, "compaction.summaryModel", "github-copilot/gpt-6-luna");
      const result = await tool.execute("list", args, undefined, undefined, input);
      const row = result.details.assignments[1];
      expect(row).toMatchObject({ model: "github-copilot/gpt-6-terra", thinking: "high", source: "local", requested: "max" });
      expect(JSON.stringify(result)).not.toContain("gpt-5.4");
      const ctx = buildActionCtx(pi, { action: "run" }, "profiles", cwd, undefined, registry);
      contexts.push(ctx);
      const { launches, run } = captureLaunches(ctx, "complex");
      expect((await run()).details.run).toMatchObject({ agent: "worker", model: row.model, thinking: row.thinking });
      expect(launches[0]).toEqual(expect.arrayContaining(["--model", row.model, "--thinking", row.thinking]));
      const override = await run("low");
      const launch = renderSpiderResult(override, { expanded: false }, {}, { args: { action: "run" } }).render(110).join("\n");
      expect(launch).toMatch(/low.*override/i);
      const render = (expanded: boolean, width = 95) => renderSpiderResult(result, { expanded }, {}, { args }).render(width).map(stripTerminalSequences);
      const compact = render(false).join("\n");
      expect(compact).toMatch(/AGENTS[\s\S]*Role +Model +Thinking[\s\S]*Complex worker +gpt-6-terra +high[\s\S]*unavailable[\s\S]*AUTOMATION[\s\S]*Compaction/);
      expect(compact).not.toMatch(/github-copilot|RV|standard|minimal/);
      expect(render(true).join("\n")).toMatch(/github-copilot\/gpt-6-terra.*local[\s\S]*minimal/);
      for (const expanded of [true, false]) expect(render(expanded, 38).every(line => visibleWidth(line) <= 38)).toBe(true);
      await tool.execute("clear", { ...args, op: "clear", key: "worker_complex" }, undefined, undefined, input);
      const cleared = await tool.execute("after-clear", args, undefined, undefined, input);
      expect(cleared.details.assignments[1]).toMatchObject({ source: "global", model: "github-copilot/gpt-5.4", thinking: "low" });
    } finally {
      controlConfig("unset", cwd, "models.defaults");
      controlConfig("unset", cwd, "models.defaults", undefined, "global");
      controlConfig("unset", cwd, "compaction.summaryModel");
    }
  });

  // Break caught: the control display and actual run routing disagree.
  it("threads the same model and thinking defaults into subagent dispatch", () => {
    const { pi } = toolFixture();
    const ctx = buildActionCtx(pi, { action: "run" }, "policy-routing", cwd, undefined, registry);
    contexts.push(ctx);
    expect(ctx.modelDefaults).toEqual(expected);
  });

  it("preserves explicit configured models, including excluded automatic models and suffixes", () => {
    const { pi } = toolFixture();
    controlConfig("set", cwd, "models.defaults", { worker: "github-copilot/gpt-5.4:xhigh" });
    try {
      const ctx = buildActionCtx(pi, { action: "run" }, "policy-pin", cwd, undefined, registry);
      contexts.push(ctx);
      expect(ctx.modelDefaults?.worker).toBe("github-copilot/gpt-5.4:xhigh");
      expect(ctx.modelDefaults?.reviewer).toBe(expected.reviewer);
    } finally { controlConfig("unset", cwd, "models.defaults"); }
  });

  it("accepts and reports control models set watcher", async () => {
    const { tool } = toolFixture();
    const ctx = { cwd, sessionId: "policy-watcher", modelRegistry: registry };
    try {
      const set = await tool.execute("watcher-set", { action: "control", command: "models", op: "set", key: "watcher", value: "github-copilot/gpt-6-luna:low" }, undefined, undefined, ctx);
      expect(set.details).toMatchObject({ ok: true });
      const listed = await tool.execute("watcher-list", { action: "control", command: "models" }, undefined, undefined, ctx);
      expect(listed.details.assignments).toContainEqual(expect.objectContaining({ role: "watcher", model: "github-copilot/gpt-6-luna", thinking: "low" }));
      expect(listed.details.sources.watcher).toBe("global");
    } finally { controlConfig("unset", cwd, "models.defaults", undefined, "global"); }
  });

  it("keeps skill review on Luna xhigh and memory review on Luna medium", () => {
    expect(controlConfig("get", cwd, "skills.reviewer.model")).toBe("github-copilot/gpt-6-luna");
    expect(controlConfig("get", cwd, "skills.reviewer.thinking")).toBe("xhigh");
    expect(controlConfig("get", cwd, "memory.reviewer.model")).toBe("github-copilot/gpt-6-luna");
    expect(controlConfig("get", cwd, "memory.reviewer.thinking")).toBe("medium");
  });

  it("falls back to Luna xhigh for skill review when the configured model is not a string", async () => {
    controlConfig("set", cwd, "skills.reviewer.model", null, "global");
    const handle = { provider: "github-copilot", id: "gpt-6-luna", reasoning: true, thinkingLevelMap: { xhigh: "xhigh" } };
    let requestedThinking: unknown;
    const reviewRegistry = {
      find: (provider: string, id: string) => provider === handle.provider && id === handle.id ? handle : undefined,
      streamSimple: (_model: unknown, _context: unknown, options: { reasoning?: string }) => {
        requestedThinking = options.reasoning;
        return { result: async () => ({ content: [{ type: "text", text: "review response" }], stopReason: "stop" }) };
      },
    };
    try {
      const options = skillReviewOptions(cwd, reviewRegistry);
      const response = await options.reviewer!({ name: "candidate", body: "body", origin: "agent" }, [], new AbortController().signal, "rubric");
      expect(response).toBe("review response");
      expect(requestedThinking).toBe("xhigh");
    } finally { controlConfig("unset", cwd, "skills.reviewer.model", undefined, "global"); }
  });

  it("keeps profile and internal keys out of the agent list", () => {
    expect(MODEL_ROLES.filter(isAgentModelRole)).toEqual(["worker", "reviewer", "planner", "researcher", "oracle", "scout", "watcher"]);
    expect(new Set(MODEL_ROLES)).toEqual(new Set([...Object.keys(ROLE_POLICY), "worker_complex"]));
  });
});
