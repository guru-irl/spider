import type { ClassifierResult } from "@earendil-works/pi-ai";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { makeRunHandler } from "../actions/run";
import { getShared } from "../child-registry";
import { activeChildCount, getCoordinators, teardownAllAsync } from "../coordinators";
import { routeRun, type RouteItem } from "../route-run";
import { RunStore } from "../run-store";
import type { Spawner } from "../runner";
import type { Shape } from "../worker-classifier";
import { parseWorkerPolicy, type Slot } from "../worker-policy";
import { registryWith, result } from "./helpers/decision-fixtures";
import { deferred } from "./helpers/deferred";
import { freshDb, testScratchPath } from "./helpers/testutil";

const parentModel = "github-copilot/parent";
const baseline = "github-copilot/gpt-6.1-terra:xhigh";
const integration = "github-copilot/gpt-6.2-sol:high";
const policy = parseWorkerPolicy(undefined, undefined);
const usage = { input: 3, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 4,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
function answer(choice: Slot = "integration"): ClassifierResult {
  return { ...result({ type: "choice", choice, confidence: .95,
    probabilities: { routine: 0, intensive: 0, integration: 0, difficult: 0, architecture: 0, [choice]: 1 } }), usage };
}

function service(ids = ["parent", "gpt-6.1-terra", "gpt-6.2-sol", "gpt-6.3-astra"]) {
  const classify = vi.fn<ModelRegistry["classify"]>(async () => answer());
  const models = ids.map(id => ({ id, provider: "github-copilot", reasoning: true, thinkingLevelMap: { xhigh: "xhigh", max: "max" } }));
  const registry = { ...registryWith(classify), getProvider: () => ({}), getProviderAuthStatus: () => ({ configured: true }),
    getAvailable: () => models, find: (provider: string, id: string) => models.find(m => m.provider === provider && m.id === id) };
  const lookup = vi.spyOn(registry, "getAvailableOfType");
  return { registry, lookup, classify };
}

const shapes = ["single", "tasks", "chain", "pipeline"] as const;
const worker = { agent: "worker", task: "implement" };
const picked = { kind: "worker", ref: integration, decision: { slot: "integration", reason: "classified" } };

describe("routes only omitted workers", () => {
  it.each(shapes)("%s preserves pins and old callers without classifier discovery", async shape => {
    const { registry, lookup } = service(["gpt-6.2-sol"]);
    const input = { shape, items: [worker], planning: [false], policy, parentModel, registry };
    const invalid = parseWorkerPolicy(true, -1);
    for (const patch of [{ model: "other/id" }, { thinking: "high" }, { model: "other/id:low", thinking: "high" },
      { profile: "complex" }, { profile: "regular" }] satisfies RouteItem[]) {
      expect(await routeRun({ ...input, items: [{ ...worker, ...patch }], policy: invalid })).toEqual([{ kind: "manual" }]);
    }
    expect(await routeRun({ ...input, configuredModels: { worker: "other/id" } })).toEqual([{ kind: "manual" }]);
    for (const patch of [{ parentModel: "parent" }, { parentModel: "other/parent" }, { policy: parseWorkerPolicy(false, 0) },
      { registry: { ...registry, getProviderAuthStatus: () => ({ configured: false }) } }]) {
      expect(await routeRun({ ...input, policy: invalid, ...patch })).toEqual([{ kind: "legacy" }]);
    }
    await expect(routeRun({ ...input, policy: invalid })).rejects.toThrow(/workerPremiumLimit/);
    expect(lookup).not.toHaveBeenCalled();
    expect(await routeRun({ ...input, configuredModels: { worker: baseline, worker_complex: "other/id" } })).toEqual([picked]);
  });

  it("uses agent rather than a stage role and keeps static briefs in item order", async () => {
    const { registry, classify } = service();
    const items = [{ agent: "reviewer", role: "worker", task: "review" }, { ...worker, role: "planner" },
      { model: "other/id" }, { task: "{handoff}" }, { task: "finish {previous}" }];
    expect(await routeRun({ shape: "pipeline", items, planning: items.map(() => false), policy, parentModel, registry })).toEqual([
      { kind: "legacy" }, picked, { kind: "manual" }, { kind: "worker", ref: baseline, decision: { slot: "routine", reason: "insufficient" } }, picked,
    ]);
    expect(classify.mock.calls.map(([, request]) => request.state)).toEqual([{ brief: "implement" }, { brief: "finish" }]);
  });

  it("checks counts and request bounds before discovery, and charges only automatic worker copies", async () => {
    const { registry, lookup, classify } = service();
    const input = { shape: "tasks" as const, planning: [false], policy, parentModel, registry };
    for (const count of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      await expect(routeRun({ ...input, items: [worker, { ...worker, count }] })).rejects.toThrow(/count/i);
    }
    await expect(routeRun({ ...input, items: Array(9).fill(worker) })).rejects.toThrow(/eight/);
    expect(lookup).not.toHaveBeenCalled();
    const items = [{ ...worker, count: 8 }, { ...worker, profile: "regular" as const, count: 2 }];
    expect(await routeRun({ ...input, items })).toEqual([picked, { kind: "manual" }]);
    expect(classify).toHaveBeenCalledTimes(1);
    await expect(routeRun({ ...input, items: [...items, worker] })).rejects.toThrow(/limit/i);
    expect(await routeRun({ ...input, shape: "pipeline", items: [{ ...worker, count: 9 }] })).toEqual([picked]);
    classify.mockResolvedValueOnce(answer("routine"));
    expect(await routeRun({ ...input, items: [worker], policy: parseWorkerPolicy(true, 0) })).toMatchObject([{ ref: baseline }]);
  });
});

function dispatch(ids?: string[]) {
  const root = mkdtempSync(testScratchPath("dispatch-"));
  onTestFinished(() => rmSync(root, { force: true, recursive: true }));
  const db = freshDb();
  const file = db.raw.name;
  onTestFinished(async () => {
    await teardownAllAsync();
    db.close();
    rmSync(file, { force: true });
  });
  const spawn = vi.fn<Spawner>(() => ({ wait: async () => ({ exitCode: 0, result: "SENTINEL" }), kill() {}, detach() {} }));
  const makeStore = vi.fn(() => new RunStore(db));
  const handler = makeRunHandler({ spawner: spawn, makeStore });
  const { registry, classify, lookup } = service(ids);
  const abort = new AbortController();
  const charge = vi.fn();
  const complete = deferred();
  const ctx = { db, runScratchProject: { stateRoot: root, storage: "worktree" }, sessionId: randomUUID(), cwd: process.cwd(), project: { dbPath: file }, childMode: "print", signal: abort.signal,
    parentModel, modelDefaults: { worker: baseline }, configuredModels: { worker: baseline }, modelRegistry: registry,
    workerPolicy: policy, usage: vi.fn(() => charge), pi: { sendMessage(message: { details?: { chain?: { outcome: string } } }) {
      if (message.details?.chain?.outcome === "complete") complete.resolve();
    } } };
  const untouched = () => {
    expect(makeStore).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
    expect(db.prepare("SELECT count(*) n FROM runs").get()).toEqual({ n: 0 });
  };
  return { handler, spawn, makeStore, classify, lookup, ctx, abort, charge, untouched, complete };
}

function group(shape: Shape, last: object) {
  return shape === "single" ? last : { [shape]: [{ ...worker, task: "first" }, last] };
}

describe("preflights every item before launch", () => {
  it.each(["disabled", "ineligible", "manual"])("reports a failed chain launch before yielding when routing is %s", async mode => {
    const { ctx, handler, spawn, lookup } = dispatch();
    const sendMessage = vi.fn<typeof ctx.pi.sendMessage>();
    spawn.mockImplementation(() => { throw new Error("launch unavailable"); });
    if (mode === "disabled") ctx.workerPolicy = parseWorkerPolicy(false, undefined);
    if (mode === "ineligible") ctx.parentModel = "other/parent";
    const step = mode === "manual" ? { ...worker, profile: "regular" } : worker;
    const started = handler({ chain: [step] }, { ...ctx, pi: { sendMessage } });
    const beforeYield = sendMessage.mock.calls.slice();
    await started;
    expect(lookup).not.toHaveBeenCalled();
    expect(beforeYield).toHaveLength(1);
    expect(beforeYield[0][0].details?.chain?.outcome).toBe("stopped");
    expect(sendMessage).toHaveBeenCalledOnce();
  });

  it.each(shapes)("%s holds the entire dispatch until the last decision and honors cancellation", async shape => {
    const { handler, classify, ctx, untouched, abort } = dispatch();
    const entered = deferred();
    const release = deferred<ClassifierResult>();
    classify.mockImplementation(async (_, request) => {
      if (request.state.brief === "first") return answer("routine");
      entered.resolve();
      return release.promise;
    });
    const pending = handler(group(shape, worker), ctx);
    try {
      await Promise.race([entered.promise, pending]);
      untouched();
      abort.abort();
      await expect(pending).rejects.toThrow(/abort/i);
      untouched();
    } finally { release.resolve(answer()); }
  });

  it.each(shapes)("%s refuses invalid and unavailable final assignments before store creation", async shape => {
    const { handler, ctx, lookup, classify, untouched } = dispatch(["parent", "gpt-6.1-terra", "gpt-6.3-astra"]);
    await expect(handler(group(shape, { ...worker, profile: "bad" }), ctx)).rejects.toThrow(/profile/i);
    await expect(handler(group(shape, { ...worker, thinking: "bad" }), ctx)).rejects.toThrow(/thinking/i);
    await expect(handler(group(shape, { ...worker, context: "fork" }), ctx)).rejects.toThrow(/fork/i);
    await expect(handler({ ...group(shape, worker), skill: "missing" }, ctx)).rejects.toThrow(/skill/i);
    expect(lookup).not.toHaveBeenCalled();
    if (shape !== "single") classify.mockResolvedValueOnce(answer("routine"));
    await expect(handler(group(shape, worker), ctx)).rejects.toThrow(/exact worker assignment/);
    untouched();
  });

  it("rejects a malformed last task or role before classifying earlier work", async () => {
    const { handler, ctx, lookup, untouched } = dispatch();
    for (const last of [{ agent: "worker" }, { ...worker, task: 1 }, { ...worker, agent: 1 }, { ...worker, context: "bad" }]) {
      await expect(handler({ tasks: [worker, last] }, ctx)).rejects.toThrow(/task|agent|context/i);
    }
    expect(lookup).not.toHaveBeenCalled();
    untouched();
  });

  it("rejects invalid parallel counts even when all the workers are pinned", async () => {
    const { registry, lookup } = service();
    const items = [{ ...worker, model: "other/custom", count: 1.5 }];
    const input = { shape: "tasks" as const, items, policy, planning: [false], parentModel, registry };
    await expect(routeRun(input)).rejects.toThrow(/count/i);
    expect(await routeRun({ ...input, parentModel: "other/parent" })).toEqual([{ kind: "manual" }]);
    expect(lookup).not.toHaveBeenCalled();
  });

  it("refuses unavailable routine fallback and ignores a caller's premiumLimit", async () => {
    const { handler, ctx, untouched } = dispatch(["gpt-6.2-sol"]);
    await expect(handler({ task: "{previous}" }, ctx)).rejects.toThrow(/exact worker assignment/);
    for (const limit of [0, 2]) {
      await expect(handler({ tasks: [{ ...worker, count: 3 }], premiumLimit: 9 },
        { ...ctx, workerPolicy: parseWorkerPolicy(true, limit) })).rejects.toThrow(/limit/i);
    }
    untouched();
  });

  it("freezes role, task, fan-out and usage sink, with one charge for three copies", async () => {
    const { handler, ctx, spawn, classify, charge } = dispatch();
    const item = { ...worker, count: 3 };
    ctx.workerPolicy = parseWorkerPolicy(true, 3);
    const pending = handler({ tasks: [item] }, ctx);
    Object.assign(item, { task: "changed", agent: "reviewer", count: 4, model: "other/id" });
    ctx.usage.mockReturnValue(vi.fn());
    const { details } = await pending;
    expect(classify.mock.calls.map(([, request]) => request.state)).toEqual([{ brief: "implement" }]);
    expect(ctx.usage).toHaveBeenCalledExactlyOnceWith("worker-routing");
    expect(charge).toHaveBeenCalledExactlyOnceWith({ provider: "github-copilot", model: "microsoft-decision-1", usage });
    expect(spawn).toHaveBeenCalledTimes(3);
    expect(details.runs).toMatchObject(Array(3).fill({ agent: "worker", task: "implement", model: "github-copilot/gpt-6.2-sol", thinking: "high" }));
    for (const [spec] of spawn.mock.calls) expect(spec.model).toBe("github-copilot/gpt-6.2-sol");
  });

  it("keeps cards aligned with mixed copies and charges each typed response only once", async () => {
    const { handler, ctx, spawn, classify, charge } = dispatch();
    classify.mockResolvedValueOnce(answer("routine"));
    charge.mockImplementation(() => { throw Error("accounting unavailable"); });
    const { details } = await handler({ tasks: [worker, { ...worker, count: 2, model: "other/id" },
      { ...worker, count: 2, task: "feature" }, { ...worker, profile: "complex" }] }, { ...ctx, workerPolicy: parseWorkerPolicy(true, 2) });
    expect(classify).toHaveBeenCalledTimes(2);
    expect(charge).toHaveBeenCalledTimes(2);
    const models = ["github-copilot/gpt-6.1-terra", "other/id", "other/id", "github-copilot/gpt-6.2-sol", "github-copilot/gpt-6.2-sol", "github-copilot/gpt-6.1-terra"];
    expect(spawn.mock.calls.map(([spec]) => spec.model)).toEqual(models);
    expect(details.runs).toMatchObject(models.map(model => ({ model })));
    expect(details.runs.map((row: { override?: boolean; fallback?: boolean }) => row.override ? "override" : row.fallback ? "fallback" : "auto"))
      .toEqual(["auto", "override", "override", "auto", "auto", "fallback"]);
  });

  it("freezes unexpanded decisions, using only the omitted first chain task fallback", async () => {
    const { handler, ctx, spawn, classify, complete } = dispatch();
    const args = { task: "first", chain: [{}, { agent: "reviewer", task: "review" }, { task: "{previous}" },
      { task: "manual", model: "other/id" }, { task: "finish {task} {previous}" }] };
    const pending = handler(args, ctx);
    args.task = "mutated";
    args.chain[2].task = "mutated";
    const { details } = await pending;
    await complete.promise;
    expect(classify.mock.calls.map(([, request]) => request.state)).toEqual([{ brief: "first" }, { brief: "finish" }]);
    expect(details.runs[2]).toMatchObject({ status: "pending", model: "github-copilot/gpt-6.1-terra", thinking: "xhigh" });
    expect(details.runs[3]).toMatchObject({ override: true, model: "other/id" });
    expect(spawn.mock.calls[2][0].model).toBe(details.runs[2].model);
    expect(spawn.mock.calls[2][0].argv.join(" ")).toContain("SENTINEL");
    expect(spawn.mock.calls[4][0].argv.join(" ")).toContain("finish first SENTINEL");
  });
});

describe("routing diagnostics", () => {
  it("shows an outage before truncation and keeps the original item numbers and copies", async () => {
    const { handler, ctx, classify } = dispatch();
    classify.mockResolvedValueOnce(answer()).mockRejectedValueOnce(Error("PRIVATE_PROVIDER_FAILURE"));
    const { content, details } = await handler({ tasks: [worker, { ...worker, model: "other/id", count: 2 },
      { task: "PRIVATE_BRIEF", agent: "worker", count: 3 }] }, ctx);
    expect(content.split("\n")[0]).toMatch(/routing fallback.*3.*routine.*error.*3 copies/i);
    expect(content).toMatch(/automatic.*1.*integration/i);
    expect(content).toContain("parallel started: 6 run(s)");
    expect(details.routeDiagnostics).toEqual([
      { item: 1, slot: "integration", reason: "classified", copies: 1 },
      { item: 3, slot: "routine", reason: "error", copies: 3 },
    ]);
    expect(JSON.stringify({ content, details })).not.toContain("PRIVATE_PROVIDER_FAILURE");
    expect(details.runs[1]).toMatchObject({ override: true });
    for (const row of details.runs.slice(3)) {
      expect(row).not.toHaveProperty("override");
      expect(row).not.toHaveProperty("fallback");
    }
  });

  it("puts a late timeout ahead of the chain list and preserves thinking adjustments", async () => {
    const { handler, ctx, classify, complete } = dispatch();
    const late = deferred<ClassifierResult>();
    classify.mockResolvedValueOnce(answer()).mockReturnValueOnce(late.promise);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    onTestFinished(() => { vi.useRealTimers(); });
    try {
      const pending = handler({ chain: [worker, { ...worker, model: "other/id", thinking: "high" },
        { ...worker, task: "finish" }] }, ctx);
      await vi.advanceTimersByTimeAsync(2000);
      const { content, details } = await pending;
      await complete.promise;
      expect(content.split("\n")[0]).toMatch(/routing fallback.*3.*routine.*timeout/i);
      expect(content).toContain("chain started: 3 step(s)");
      expect(details.routeDiagnostics[1]).toEqual({ item: 3, slot: "routine", reason: "timeout", copies: 1 });
      expect(details.thinkingDiagnostics[0]).toMatchObject({ step: 2, requested: "high" });
      expect(content).toContain(details.thinkingDiagnostics[0].notice);
    } finally { late.resolve(answer()); }
  });

  it("labels a dedicated planner separately from a classified worker", async () => {
    const { handler, ctx, lookup } = dispatch();
    const pi = { ...ctx.pi, getCommands: () => [
      { source: "skill", name: "skill:writing-plans", sourceInfo: { path: import.meta.filename } },
    ] };
    const { content, details } = await handler({ agent: "planner", task: "plan", skill: "writing-plans" }, { ...ctx, pi });
    expect(details.routeDiagnostics).toEqual([{ item: 1, slot: "architecture", reason: "planner", copies: 1 }]);
    expect(content).toMatch(/planner.*architecture/i);
    expect(content).not.toMatch(/classified|routing fallback/i);
    expect(lookup).not.toHaveBeenCalled();
  });
});

describe("worker launches", () => {
  it.each(shapes)("%s keeps deliberate and legacy assignments, then routes a shipped default", async shape => {
    const { handler, ctx, spawn, lookup, classify } = dispatch();
    const modelDefaults = { worker: "github-copilot/parent:low" };
    const legacy = { ...ctx, modelDefaults, configuredModels: undefined };
    const launch = async (item: RouteItem, patch: object = {}, automatic = false) => {
      const { content, details } = await handler(shape === "single" ? item : { [shape]: [item] }, { ...legacy, ...patch });
      if (automatic) {
        expect(details.routeDiagnostics).toEqual([{ item: 1, slot: "integration", reason: "classified", copies: 1 }]);
        expect(content).toMatch(/automatic.*1.*integration/i);
      } else {
        expect(details).not.toHaveProperty("routeDiagnostics");
        expect(content).not.toMatch(/automatic|routing fallback/i);
      }
      const row = details.run ?? details.runs[0];
      expect(spawn.mock.calls.at(-1)![0].model).toBe(row.model);
      return row;
    };
    for (const patch of [{ workerPolicy: undefined }, { workerPolicy: parseWorkerPolicy(false, 0) },
      { configuredModels: modelDefaults }, { parentModel: "other/parent" }]) {
      expect(await launch(worker, patch)).toMatchObject({ model: parentModel, thinking: "low" });
    }
    expect(await launch({ ...worker, profile: "complex" })).toMatchObject({ model: parentModel, fallback: true });
    expect(await launch({ ...worker, profile: "regular" })).toMatchObject({ model: parentModel });
    expect(await launch({ ...worker, thinking: "medium" })).toMatchObject({ model: parentModel, thinking: "medium", override: true });
    expect(await launch({ ...worker, model: "other/custom" })).toMatchObject({ model: "other/custom", override: true });
    expect(await launch({ ...worker, model: `${parentModel}:low`, thinking: "high" })).toMatchObject({ model: parentModel, thinking: "high", override: true });
    expect(lookup).not.toHaveBeenCalled();
    const routed = await launch(worker, {}, true);
    expect(routed).toMatchObject({ model: "github-copilot/gpt-6.2-sol", thinking: "high" });
    expect(routed).not.toHaveProperty("override");
    expect(classify).toHaveBeenCalledTimes(1);
  });

  it("keeps pipeline decisions and ordering across mutation, and never sends handoffs", async () => {
    const { handler, ctx, spawn, classify } = dispatch();
    const pipeline = [{ ...worker, task: "start", count: 9 }, { ...worker, task: "{handoff}" }];
    const pending = handler({ pipeline, tasks: [worker], chain: [worker] }, { ...ctx, workerPolicy: parseWorkerPolicy(true, 1) });
    Object.assign(pipeline[1], { agent: "planner", task: "changed", skill: "unknown", context: "fork" });
    const { content, details } = await pending;
    expect(content.split("\n")[0]).toMatch(/routing fallback.*2.*routine.*insufficient/i);
    expect(details.routeDiagnostics).toEqual([
      { item: 1, slot: "integration", reason: "classified", copies: 1 },
      { item: 2, slot: "routine", reason: "insufficient", copies: 1 },
    ]);
    expect(classify.mock.calls.map(([, request]) => request.state)).toEqual([{ brief: "start" }]);
    expect(details.runs[1]).toMatchObject({ status: "pending", model: "github-copilot/gpt-6.1-terra", thinking: "xhigh", agent: "worker" });
    expect(spawn.mock.calls[0][0].model).toBe("github-copilot/gpt-6.2-sol");
  });
});

const terra = "github-copilot/gpt-6.1-terra";
const maxPick = { model: terra, thinking: "max" };

function expectLaunch(spec: Parameters<Spawner>[0], mode: string, model: string, thinking: string) {
  expect(spec.childMode).toBe(mode);
  for (const [flag, value] of [["--model", model], ["--thinking", thinking]]) {
    expect(spec.argv.flatMap((arg, i) => arg === flag ? [spec.argv[i + 1]] : [])).toEqual([value]);
  }
}

describe("checked launches", () => {
  it.each(["print", "rpc"])("passes exact model and thinking in all launch paths (%s)", async childMode => {
    const { handler, ctx, spawn, classify, complete, makeStore } = dispatch();
    vi.stubEnv("PI_SUBAGENT_PI_BINARY", `${ctx.runScratchProject.stateRoot}/unused`);
    onTestFinished(() => { vi.unstubAllEnvs(); });
    classify.mockResolvedValue(answer("intensive"));
    const context = { ...ctx, childMode };
    const single = await handler(worker, context);
    expect(single.details.run).toMatchObject(maxPick);
    const copies = await handler({ tasks: [{ ...worker, count: 2 }] }, context);
    expect(copies.details.runs).toMatchObject([maxPick, maxPick]);
    const chain = await handler({ chain: [worker, worker] }, context);
    expect(chain.details.runs).toMatchObject([maxPick, { ...maxPick, status: "pending" }]);
    await complete.promise;
    const pipeline = await handler({ pipeline: [worker] }, context);
    expect(pipeline.details.runs).toMatchObject([maxPick]);
    expect(spawn).toHaveBeenCalledTimes(6);
    for (const [spec] of spawn.mock.calls) expectLaunch(spec, childMode, terra, "max");

    const path = `${ctx.runScratchProject.stateRoot}/SKILL.md`;
    writeFileSync(path, "Plan only.", { flag: "wx" });
    const pi = { ...ctx.pi, getCommands: () => [{ name: "skill:writing-plans", source: "skill", sourceInfo: { path } }] };
    const plan = await handler({ agent: "planner", skill: "writing-plans", task: "plan" }, { ...context, pi });
    const astra = "github-copilot/gpt-6.3-astra";
    expect(plan.details.run).toMatchObject({ model: astra, thinking: "medium" });
    expectLaunch(spawn.mock.calls[6][0], childMode, astra, "medium");
    expect(classify).toHaveBeenCalledTimes(5);

    const sol = "github-copilot/gpt-6.2-sol";
    for (const [slot, model, thinking] of [["routine", terra, "xhigh"], ["integration", sol, "high"],
      ["difficult", sol, "xhigh"], ["architecture", astra, "medium"]] as const) {
      classify.mockResolvedValueOnce(answer(slot));
      const { details } = await handler(worker, context);
      expect(details.run).toMatchObject({ model, thinking });
      expectLaunch(spawn.mock.calls.at(-1)![0], childMode, model, thinking);
    }
    makeStore.mockImplementationOnce(() => {
      ctx.modelRegistry.getAvailable = () => [];
      return new RunStore(ctx.db);
    });
    const blocked = await handler({ agent: "planner", skill: "writing-plans", task: "plan" }, { ...context, pi });
    expect(blocked.details.run).toMatchObject({ status: "failed", model: astra, thinking: "medium" });
    expect(spawn).toHaveBeenCalledTimes(11);
  });

  it.each([["chain", "missing"], ["pipeline", "membership"], ["pipeline", "alias"], ["chain", "auth"]] as const)(
    "rechecks a delayed assignment without clamping in %s (%s)", async (shape, drift) => {
      const { handler, ctx, spawn, classify } = dispatch();
      classify.mockResolvedValue(answer("intensive"));
      const release = deferred();
      spawn.mockImplementationOnce(() => ({ wait: async () => {
        await release.promise;
        return { exitCode: 0, result: "first" };
      }, kill: () => release.resolve(), detach() {} }));
      const settled = deferred();
      const notices: string[] = [];
      const pi = { sendMessage({ details }: { details: { runId: string } }) {
        notices.push(details.runId);
        if (notices.length === 2) settled.resolve();
      } };
      const { details } = await handler({ [shape]: [worker, { ...worker, exactAssignment: false }, worker] }, { ...ctx, pi });
      try {
        expect(details.runs[1]).toMatchObject({ ...maxPick, status: "pending" });
        const registry = ctx.modelRegistry;
        const mapping = registry.find("github-copilot", "gpt-6.1-terra")!.thinkingLevelMap;
        if (drift === "missing") Reflect.deleteProperty(mapping, "max");
        else if (drift === "alias") mapping.max = "xhigh";
        else if (drift === "auth") registry.getProviderAuthStatus = () => ({ configured: false });
        else registry.getAvailable = () => [];
      } finally { release.resolve(); }
      await settled.promise;
      expect(spawn).toHaveBeenCalledTimes(1);
      const rows = (ctx.db.prepare("SELECT * FROM runs WHERE session_id = ? ORDER BY started_at, id").all(ctx.sessionId) as ReturnType<RunStore["listActive"]>);
      expect(rows).toHaveLength(2);
      const failed = rows.find(row => row.id !== details.runs[0].id)!;
      const reason = drift === "auth" ? /launch failed: .*Copilot.*config/i : /launch failed: .*exact.*max/i;
      expect(failed).toMatchObject({ ...maxPick, status: "failed", started_at: null, result: expect.stringMatching(reason) });
      expect(getShared(failed.id)).toBeUndefined();
      expect(notices.filter(id => id === failed.id)).toHaveLength(1);
      expect(classify).toHaveBeenCalledTimes(3);
      expect(activeChildCount(ctx.sessionId)).toBe(0);
      expect(getCoordinators(ctx.sessionId, () => { throw Error("missing session"); }).pipelines).toHaveLength(0);
    });

  it.each(shapes)("blocks %s on lost configuration after preflight despite a spoofed string flag", async shape => {
    const { handler, ctx, spawn, makeStore } = dispatch();
    makeStore.mockImplementationOnce(() => {
      ctx.modelRegistry.getProviderAuthStatus = () => ({ configured: false });
      return new RunStore(ctx.db);
    });
    const item = { ...worker, exactAssignment: false };
    const args = shape === "single" ? item : { [shape]: shape === "tasks" ? [item] : [item, worker] };
    const { details } = await handler(args, ctx);
    expect(spawn).not.toHaveBeenCalled();
    expect(details.runs ?? [details.run]).toMatchObject([{ status: "failed", result: expect.stringMatching(/launch failed: .*Copilot.*config/i) }]);
    expect(getCoordinators(ctx.sessionId, () => { throw Error("missing session"); }).pipelines).toHaveLength(0);
    const manual = await handler({ ...worker, model: "other/manual", exactAssignment: maxPick }, ctx);
    expect(manual.details.run.model).toBe("other/manual");
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it("rechecks each parallel copy when max is remapped to xhigh", async () => {
    const { handler, ctx, spawn, classify } = dispatch();
    classify.mockResolvedValue(answer("intensive"));
    spawn.mockImplementationOnce(() => {
      ctx.modelRegistry.find("github-copilot", "gpt-6.1-terra")!.thinkingLevelMap.max = "xhigh";
      return { wait: async () => ({ exitCode: 0, result: "done" }), kill() {}, detach() {} };
    });
    const { details } = await handler({ tasks: [{ ...worker, count: 2 }] }, ctx);
    expect(details.runs).toMatchObject([maxPick, { ...maxPick, status: "failed" }]);
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(classify).toHaveBeenCalledTimes(1);
  });
});
