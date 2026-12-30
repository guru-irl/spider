import { expect, it, onTestFinished } from "vitest";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { openDbAt, paths } from "@spider/db-core";
import { makeKillHandler, makeMessageHandler, makeRunHandler, reloadWouldInterrupt, RunStore, teardownSessionAsync, type RunRow } from "@spider/subagents";
import { renderSpiderCall, renderSpiderResult } from "../render-result";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

// A turn boundary flushes promise continuations without measuring elapsed time.
const nextTurn = () => new Promise<void>(resolve => setImmediate(resolve));

type Exit = { exitCode: number; result?: string };
interface Child {
  id: string;
  finish(exit: Exit): void;
  steers: string[];
}

function fixture() {
  const scratch = paths.scratch("global");
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, "chain-result-"));
  const priorPi = process.env.PI_SUBAGENT_PI_BINARY;
  // The fake spawner never executes pi. An absent, fixture-local path pins the
  // compatibility check to its deterministic unknown-version RPC fallback.
  process.env.PI_SUBAGENT_PI_BINARY = join(root, "pi-not-installed");
  const cleanups: Array<() => Promise<void>> = [];
  let db: ReturnType<typeof openDbAt> | undefined;
  const sessionId = `chain-${randomUUID()}`;
  onTestFinished(async () => {
    try {
      for (const cleanup of cleanups) await cleanup();
      await teardownSessionAsync(sessionId, { graceMs: 0 });
      await nextTurn();
      db?.close();
    } finally {
      if (priorPi === undefined) delete process.env.PI_SUBAGENT_PI_BINARY;
      else process.env.PI_SUBAGENT_PI_BINARY = priorPi;
      rmSync(root, { recursive: true, force: true });
    }
  });
  db = openDbAt(join(root, "project.db"), "project");
  const store = new RunStore(db);
  const children: Child[] = [];
  const secondStarted = deferred<Child>();
  const chainStopped = deferred<void>();
  const notices: any[] = [];
  const ctx = { db, sessionId, cwd: process.cwd(), runDbPath: db.raw.name, childMode: "rpc" as const,
    runScratchProject: { stateRoot: root, storage: "worktree" },
    pi: { sendMessage: (message: any) => {
      notices.push(message);
      if (message.details?.chain?.outcome === "stopped") chainStopped.resolve();
    } },
  };
  const handler = makeRunHandler({ spawner: spec => {
    const exited = deferred<Exit>();
    const child: Child = { id: spec.env.PI_SUBAGENT_RUN_ID, finish: exited.resolve, steers: [] };
    children.push(child);
    if (children.length === 2) secondStarted.resolve(child);
    return {
      wait: () => exited.promise,
      kill: () => exited.resolve({ exitCode: 143 }),
      detach() {},
      steer: async (text: string) => {
        child.steers.push(text);
        return { accepted: true, delivered: true, delivery: "delivered" as const };
      },
    };
  } });
  return { db, store, sessionId, ctx, handler, children, secondStarted, chainStopped, notices, cleanups };
}

// Break: the chain result drops the first run's ID or waits for the child to exit.
it("returns the first running row and pending steps before the child finishes", async () => {
  const f = fixture();
  const call = f.handler({ chain: [
    { name: "build", agent: "worker", task: "Build it" },
    { name: "check", agent: "reviewer", task: "Check {previous}" },
    { agent: "scout", task: "Summarize" },
    { task: "Finish" },
  ] }, f.ctx);
  const result = await Promise.race([call, nextTurn().then(() => undefined)]);
  expect(result, "dispatch returns while the real child is still running").toBeDefined();
  if (!result) return;
  const row = (f.db.prepare("SELECT * FROM runs WHERE session_id = ? ORDER BY started_at, id").all(f.sessionId) as ReturnType<RunStore["listActive"]>)[0];
  expect(result.details.runs?.[0]?.id, "step 1 ID matches its durable run row").toBe(row.id);
  expect(result.details.runs[0]).toMatchObject({ name: "build", agent: "worker", status: "running" });
  expect(result.details.runs.slice(1)).toMatchObject([
    { name: "check", agent: "reviewer", status: "pending" },
    { agent: "scout", status: "pending" },
    { agent: "worker", status: "pending" },
  ]);
  for (const pending of result.details.runs.slice(1)) expect(pending).not.toHaveProperty("id");
  expect(result.content).toContain(`build — ${row.id} (running)`);
  expect(result.content).toContain("check (pending)");
  expect(result.content).toContain("scout (pending)");
  expect(result.content).toContain("worker (pending)");
  expect(f.children).toHaveLength(1);
  expect(reloadWouldInterrupt(f.sessionId)).toBe(true);
});

// Break: the result guesses a name instead of returning the name stored for the first run.
it("returns the first step's generated name and interpolated task", async () => {
  const f = fixture();
  const result = await f.handler({ task: "Check environment", chain: [{ agent: "worker" }] }, f.ctx);
  expect(result.details.runs?.[0], "first step reports its generated name and task").toMatchObject({ name: "worker:check-environment", task: "Check environment", status: "running" });
  expect(result.content).toContain(`worker:check-environment — ${f.children[0].id} (running)`);
});

// Break: a started chain reaches the card without the runs the card renders.
it("renders the actual started chain rather than an empty card", async () => {
  const f = fixture();
  const chain = [{ name: "build", agent: "worker", task: "Build" }, { name: "check", agent: "reviewer", task: "Check" }];
  const result = await f.handler({ chain }, f.ctx);
  const card = renderSpiderResult({ details: result.details, content: [{ type: "text", text: result.content }] }, {}, {},
    { args: { action: "run", chain } }).render(120).join("\n");
  expect(card, "a started chain has run rows").not.toContain("(no runs)");
  expect(card).toMatch(/ 1  build/u);
  expect(card).toMatch(/ 2  check/u);
});

it("shows an unavailable route on its pending step without hiding overrides or thinking adjustments", async () => {
  const f = fixture();
  const routine = { provider: "github-copilot", id: "gpt-6.1-terra", reasoning: true, thinkingLevelMap: { xhigh: "xhigh" } };
  const manual = { provider: "other", id: "manual", reasoning: false };
  const models = [routine, manual];
  const modelRegistry = {
    getProvider: () => ({}), getProviderAuthStatus: () => ({ configured: true }),
    getAvailable: () => models,
    find: (provider: string, id: string) => models.find(m => m.provider === provider && m.id === id),
  };
  const chain = [{ task: "First", model: "other/manual", thinking: "high" }, { task: "Review", agent: "reviewer" }, { task: "Finish" }];
  const result = await f.handler({ chain }, { ...f.ctx, parentModel: "github-copilot/parent", modelRegistry,
    workerPolicy: { kind: "on", routes: { routine: "github-copilot/gpt-6.1-terra:xhigh" }, premiumLimit: 8 } });
  expect(result.details.thinkingDiagnostics[0]).toMatchObject({ requested: "high", effective: "off" });
  expect(result.content.split("\n")[0]).toMatch(/routing fallback.*3.*unavailable/i);
  for (const expanded of [false, true]) {
    const lines = renderSpiderResult({ details: result.details, content: [{ type: "text", text: result.content }] },
      { expanded }, {}, { args: { action: "run", chain } }).render(80);
    const text = lines.join("\n");
    expect(lines.find(line => line.includes(" 3 "))).toContain("no answer, routine →");
    expect(text).toMatch(/override.*[\s\S]*thinking is off/i);
    expect(text).not.toContain("Routing fallback");
    expect(text).not.toContain("worker fallback");
  }
});

// Break: the choice list is rendered separately instead of on the selected run.
it.each([
  ["classified", "routine", "routine →"], ["planner", "architecture", "architecture →"],
  ["uncertain", "routine", "not sure, routine →"], ["insufficient", "routine", "not sure, routine →"],
  ["unavailable", "routine", "no answer, routine →"], ["timeout", "routine", "no answer, routine →"],
  ["error", "routine", "no answer, routine →"], ["malformed", "routine", "no answer, routine →"],
])("shows %s on its own run line", (reason, slot, label) => {
  const agent = reason === "planner" ? "planner" : "worker";
  const model = reason === "planner" ? "gpt-6.3-astra" : "gpt-6.1-terra";
  const thinking = reason === "planner" ? "medium" : "xhigh";
  const details = { run: { name: "stock", agent, model: `github-copilot/${model}`, thinking },
    routeDiagnostics: [{ item: 1, slot, reason, copies: 1 }] };
  const lines = renderSpiderResult({ details }, {}, {}, { args: { action: "run", agent } }).render(100);
  expect(lines).toHaveLength(1);
  expect(lines[0]).toContain(`stock · ${agent}`);
  expect(lines[0]).toContain(`${label} ${model} · ${thinking}`);
});

// Break: copies of a manual item shift the choice to the wrong worker.
it("matches parallel copies and leaves manual and other-role runs unchanged", () => {
  const tasks = [{ agent: "worker", model: "other/manual", count: 2 }, { agent: "worker", count: 3 }, { agent: "reviewer" }, { agent: "worker" }];
  const runs = ["manual-1", "manual-2", "copy-1", "copy-2", "copy-3", "review", "last"].map((name, i) => ({
    name, agent: i === 5 ? "reviewer" : "worker", model: i < 2 ? "other/manual" : "github-copilot/gpt-6.1-terra", thinking: "high",
  }));
  const details = { runs, routeDiagnostics: [
    { item: 2, slot: "integration", reason: "classified", copies: 3 },
    { item: 4, slot: "routine", reason: "timeout", copies: 1 },
  ] };
  for (const expanded of [false, true]) {
    const lines = renderSpiderResult({ details }, { expanded }, {}, { args: { action: "run", tasks } }).render(100);
    const row = (name: string) => lines.find(line => line.includes(name))!;
    for (const name of ["manual-1", "manual-2", "review"]) expect(row(name)).not.toContain(" → ");
    for (const name of ["copy-1", "copy-2", "copy-3"]) expect(row(name)).toContain("integration → gpt-6.1-terra · high");
    expect(row("last")).toContain("no answer, routine → gpt-6.1-terra · high");
    expect(lines.join("\n")).not.toMatch(/Automatic:|Routing fallback/);
  }
});

// Break: the result from a real dispatch shifts an automatic choice past manual copies.
it("renders the actual parallel dispatch after manual copies", async () => {
  const f = fixture();
  const models = [{ provider: "github-copilot", id: "gpt-6.1-terra", reasoning: true, thinkingLevelMap: { xhigh: "xhigh" } },
    { provider: "other", id: "manual", reasoning: false }];
  const modelRegistry = { getProvider: () => ({}), getProviderAuthStatus: () => ({ configured: true }),
    getAvailable: () => models, find: (provider: string, id: string) => models.find(m => m.provider === provider && m.id === id) };
  const tasks = [{ name: "manual", task: "Manual work", model: "other/manual", count: 2 },
    { name: "automatic", task: "Automatic work", count: 3 }];
  const result = await f.handler({ tasks }, { ...f.ctx, parentModel: "github-copilot/parent", modelRegistry,
    workerPolicy: { kind: "on", routes: { routine: "github-copilot/gpt-6.1-terra:xhigh" }, premiumLimit: 8 } });
  const lines = renderSpiderResult({ details: result.details }, {}, {}, { args: { action: "run", tasks } }).render(100);
  expect(lines.filter(line => line.includes("manual"))).toHaveLength(2);
  expect(lines.filter(line => line.includes("manual")).every(line => !line.includes(" → "))).toBe(true);
  const automatic = lines.filter(line => line.includes("automatic"));
  expect(automatic).toHaveLength(3);
  expect(automatic.every(line => line.includes("no answer, routine → gpt-6.1-terra · xhigh"))).toBe(true);
});

// Break: a pending step is labelled from the wrong item or from unused tasks, or a hidden step leaks onto the card.
it.each(["chain", "pipeline"] as const)("matches the shown prefix of a %s", mode => {
  const items = [{ name: "first", agent: "worker" }, { name: "manual", agent: "worker", profile: "regular" }, { name: "later", agent: "worker" }];
  const routes = [{ item: 1, slot: "routine", reason: "classified", copies: 1 }, { item: 3, slot: "difficult", reason: "uncertain", copies: 1 }];
  const runs = items.map((item, i) => ({ name: item.name, agent: item.agent, status: i ? "pending" : "running", model: "p/model", thinking: "high" }));
  const render = (rows: typeof runs) => renderSpiderResult({ details: { runs: rows, routeDiagnostics: routes } }, {}, {},
    { args: { action: "run", [mode]: items, tasks: [{ count: 2 }, {}] } }).render(100);
  const lines = render(runs);
  expect(lines.find(line => line.includes("first"))).toContain("routine → model · high");
  expect(lines.find(line => line.includes("manual"))).not.toContain(" → ");
  expect(lines.find(line => line.includes("later"))).toContain("not sure, difficult → model · high");
  expect(render(runs.slice(0, 1)).join("\n")).not.toContain("difficult");
});

// Break: an incomplete or inconsistent saved card is assigned a guessed route.
it("leaves unmatched and old cards unchanged", () => {
  const run = { name: "manual", agent: "worker", model: "p/model", thinking: "high" };
  const render = (details: object, args: object) => renderSpiderResult({ details }, {}, {}, { args: { action: "run", ...args } }).render(100);
  const old = render({ runs: [run] }, { tasks: [{ model: "p/model" }] });
  const routeDiagnostics = [{ item: 2, slot: "routine", reason: "classified", copies: 1 }];
  expect(render({ runs: [run], routeDiagnostics }, {})).toEqual(old);
  expect(render({ runs: [run], routeDiagnostics }, { tasks: [{ count: 2 }, {}] })).toEqual(old);
});

// Break: a narrow card loses the hint before the kind, crowds out existing details, or wraps.
it.each([["uncertain", "not sure"], ["timeout", "no answer"], ["classified", ""]] as const)("shortens the route for %s to its hint, then drops it, before existing details at every width", (reason, hint) => {
  const full = hint ? `${hint}, routine →` : "routine →", short = hint ? `${hint} →` : full;
  const run = { name: "stock", agent: "worker", status: "done", token_count: 1000, model: "github-copilot/gpt-6.1-terra", thinking: "xhigh" };
  const routeDiagnostics = [{ item: 1, slot: "routine", reason, copies: 1 }];
  const render = (routed: boolean, width: number, expanded: boolean) => renderSpiderResult(
    { details: { run, ...(routed ? { routeDiagnostics } : {}) } }, { expanded }, {}, { args: { action: "run" }, iconStyle: "text" }).render(width);
  const wide = render(true, 100, false)[0];
  expect(wide).toContain(`${full} gpt-6.1-terra · xhigh`);
  const widths = Array.from({ length: 111 }, (_, i) => i + 20);
  const rows = widths.map(width => ({ width, routed: render(true, width, false), old: render(false, width, false) }));
  expect(rows.some(({ routed }) => routed[0].includes(short))).toBe(true);
  expect(rows.some(({ routed, old }) => routed[0] === old[0])).toBe(true);
  for (const expanded of [false, true]) for (const width of widths) {
    const routed = render(true, width, expanded), old = render(false, width, expanded);
    expect(routed).toHaveLength(old.length);
    for (const line of routed) expect(visibleWidth(line), `width ${width}`).toBeLessThanOrEqual(width);
    if (!routed[0].includes(" → ")) expect(routed).toEqual(old);
    else {
      expect(routed[0].includes(full) || routed[0].includes(short)).toBe(true);
      expect(routed.join("\n")).toContain("xhigh");
      expect(routed.join("\n")).toContain("1.0k");
    }
  }
});

// Break: uncertain routes are painted as warnings or plain icons omit the arrow.
it("uses ordinary text for the kind and dim text for the prefix and arrow", () => {
  const codes: Record<string, string> = { toolOutput: "31", text: "31", dim: "32", muted: "34", warning: "33" };
  const theme = { fg: (token: string, value: string) => `\x1b[${codes[token] ?? "37"}m${value}\x1b[0m` };
  const details = { run: { agent: "worker", name: "stock", model: "p/model", thinking: "high" },
    routeDiagnostics: [{ item: 1, slot: "routine", reason: "uncertain", copies: 1 }] };
  const [line] = renderSpiderResult({ details }, {}, theme, { args: { action: "run" }, iconStyle: "text" }).render(100);
  expect(stripTerminalSequences(line)).toContain("not sure, routine → model · high");
  expect(line).toContain("\x1b[32mnot sure, ");
  expect(line).toContain("\x1b[31mroutine");
  expect(line).toContain("\x1b[32m → ");
  expect(line).toContain("\x1b[34mmodel");
  expect(line).not.toContain("\x1b[33m");
});

it("shows local routing readiness and the planning flow separately from manual defaults", () => {
  const assignments = [{ role: "worker", model: "other/manual", source: "global" }];
  const planner = "github-copilot/gpt-6.3-astra:medium";
  const routing: { enabled: boolean; eligible: boolean; premiumLimit: number;
    candidates: Array<{ slot: string; ref: string; ready: boolean }>; planner: string } = {
    enabled: true, eligible: true, premiumLimit: 0, planner,
    candidates: [
      { slot: "routine", ref: "github-copilot/gpt-6.1-terra:xhigh", ready: true },
      { slot: "intensive", ref: "github-copilot/gpt-6.1-terra:max", ready: true },
      { slot: "integration", ref: "github-copilot/gpt-6.2-sol:high", ready: true },
      { slot: "difficult", ref: "github-copilot/gpt-6.2-sol:xhigh", ready: true },
      { slot: "architecture", ref: planner, ready: false },
    ],
  };
  const render = (policy?: typeof routing) => renderSpiderResult({ details: { assignments, routing: policy } }, {}, {},
    { args: { action: "control", command: "models" } }).render(80).join("\n");
  const text = render(routing);
  expect(text).toContain(render());
  expect(text).toMatch(/automatic.*on.*eligible.*limit.*0/i);
  expect(text).toMatch(/local readiness/i);
  expect(text).toMatch(/routine.*ready[\s\S]*intensive.*ready[\s\S]*integration.*ready[\s\S]*difficult.*ready[\s\S]*architecture.*not ready/i);
  expect(text).toMatch(/writing-plans.*github-copilot\/gpt-6.3-astra:medium/i);
  expect(render({ ...routing, enabled: false })).not.toContain("architecture");
  expect(render({ ...routing, eligible: false })).not.toContain("architecture");
});

// Break: the title claims pending steps have already started or counts a lower-priority mode.
it("labels chain counts as steps, not started children", () => {
  const title = (args: object) => renderSpiderCall({ action: "run", ...args }, {}, {}).render(120).join("\n");
  expect(title({ chain: [{}, {}], tasks: [{}] }), "chain title counts steps, not started runs").toContain("chain · 2 steps");
  expect(title({ chain: [{}] })).toContain("chain · 1 step");
  expect(title({ chain: [] })).toContain("chain · 0 steps");
  expect(title({ tasks: [{}, {}] })).toContain("parallel · 2 started");
  expect(title({ pipeline: [{}, {}, {}], chain: [{}], tasks: [{}] })).toContain("pipeline · 3 started");
});

// Break: dispatch returns while creation of the first durable row is still blocked.
it("waits for the first row but not for its completion", async () => {
  const f = fixture();
  const create = deferred<void>();
  const finish = deferred<void>();
  const finished = deferred<void>();
  let invoked = false;
  f.cleanups.push(async () => {
    create.resolve();
    finish.resolve();
    if (invoked) await finished.promise;
  });
  const handler = makeRunHandler({ makeStore: () => f.store, makeRunner: () => ({
    runForeground: async (opts: any, onStarted?: (row: RunRow) => void) => {
      invoked = true;
      try {
        await create.promise;
        const { id } = f.store.create({ sessionId: f.sessionId, agent: opts.agent, name: opts.name, task: opts.task });
        f.store.start(id);
        onStarted?.(f.store.get(id)!);
        await finish.promise;
        f.store.finish(id, { status: "failed", result: "fixture stopped" });
        return f.store.get(id)!;
      } finally { finished.resolve(); }
    },
  }) as any });
  const call = handler({ chain: [{ name: "held", task: "work" }] }, f.ctx);
  const returnedBeforeCreate = await Promise.race([call.then(() => true, () => true), nextTurn().then(() => false)]);
  expect(returnedBeforeCreate, "dispatch stays pending until the first row exists").toBe(false);
  expect((f.db.prepare("SELECT * FROM runs WHERE session_id = ? ORDER BY started_at, id").all(f.sessionId) as ReturnType<RunStore["listActive"]>)).toEqual([]);
  create.resolve();
  const result = await Promise.race([call, nextTurn().then(() => undefined)]);
  expect(result, "dispatch returns without waiting for the child to finish").toBeDefined();
  expect(result?.details.runs[0]).toMatchObject({ id: (f.db.prepare("SELECT * FROM runs WHERE session_id = ? ORDER BY started_at, id").all(f.sessionId) as ReturnType<RunStore["listActive"]>)[0].id, status: "running" });
});

// Break: a completed first snapshot incorrectly marks later steps as not started.
it("keeps later steps pending when the first launch snapshot is done", async () => {
  const f = fixture();
  const release = deferred<void>();
  const finished = deferred<void>();
  let firstInvoked = false;
  f.cleanups.push(async () => {
    release.resolve();
    if (firstInvoked) await finished.promise;
    await nextTurn();
  });
  const handler = makeRunHandler({ makeStore: () => f.store, makeRunner: () => ({
    runForeground: async (opts: any, onStarted?: (row: RunRow) => void) => {
      if (onStarted) firstInvoked = true;
      try {
        const { id } = f.store.create({ sessionId: f.sessionId, agent: opts.agent, name: opts.name, task: opts.task });
        f.store.start(id);
        f.store.finish(id, { status: opts.phase === "step-1" ? "done" : "failed", result: "fixture result" });
        const row = f.store.get(id)!;
        if (onStarted) { onStarted(row); await release.promise; }
        return row;
      } finally { if (onStarted) finished.resolve(); }
    },
  }) as any });
  const result = await handler({ chain: [{ name: "build", task: "Build" }, { name: "check", task: "Check" }] }, f.ctx);
  expect(result.details.runs[0]).toMatchObject({ name: "build", status: "done" });
  expect(result.details.runs.slice(1), "later step remains pending after a done snapshot").toMatchObject([{ name: "check", status: "pending" }]);
  expect(result.content).toContain("check (pending)");
  expect(result.content).not.toContain("later steps not started");
});

// Break: the returned ID cannot address the first child for messaging or cancellation.
it("messages and kills the first step by its returned ID", async () => {
  const f = fixture();
  const result = await f.handler({ chain: [{ name: "build", task: "Build" }, { name: "check", task: "Must not start" }] }, f.ctx);
  const firstId = result.details.runs?.[0]?.id;
  expect(firstId, "the first step has an addressable ID").toBe(f.children[0].id);
  const message = await makeMessageHandler()({ to: firstId, message: "Continue carefully" }, f.ctx);
  expect(message.details).toMatchObject({ runId: firstId, delivery: "delivered" });
  expect(f.children[0].steers).toEqual(["Continue carefully"]);
  const killed = await makeKillHandler()({ id: firstId }, f.ctx);
  expect(killed.details.killed).toMatchObject([{ runId: firstId, outcome: "killed" }]);
  await nextTurn();
  expect(f.store.get(firstId)?.status).toBe("cancelled");
  expect(f.children).toHaveLength(1);
  expect(reloadWouldInterrupt(f.sessionId)).toBe(false);
});

// Break: a later step's name stops resolving or the previous result is not handed forward.
it("messages and kills a later step by name after the previous result is handed forward", async () => {
  const f = fixture();
  await f.handler({ chain: [
    { name: "build", task: "Build" },
    { name: "check", task: "Review: {previous}" },
    { name: "later", task: "Must not start" },
  ] }, f.ctx);
  f.children[0].finish({ exitCode: 0, result: "built artifact" });
  const second = await f.secondStarted.promise;
  expect(f.store.get(second.id)?.task).toBe("Review: built artifact");
  const secondMessage = await makeMessageHandler()({ to: "check", message: "Inspect the output" }, f.ctx);
  expect(secondMessage.details).toMatchObject({ runId: second.id, delivery: "delivered" });
  expect(second.steers).toEqual(["Inspect the output"]);
  const killed = await makeKillHandler()({ id: "check" }, f.ctx);
  expect(killed.details.killed).toMatchObject([{ runId: second.id, outcome: "killed" }]);
  await nextTurn();
  expect(f.store.get(second.id)?.status).toBe("cancelled");
  expect(f.children).toHaveLength(2);
  expect(reloadWouldInterrupt(f.sessionId)).toBe(false);
});

// Break: a failed step starts the next step or loses its stopped-chain notice.
it("stops the sequential chain after a child fails", async () => {
  const f = fixture();
  await f.handler({ chain: [{ name: "build", task: "Build" }, { name: "check", task: "Must not start" }] }, f.ctx);
  f.children[0].finish({ exitCode: 1, result: "build failed" });
  await f.chainStopped.promise;
  await nextTurn();
  expect(f.children).toHaveLength(1);
  expect(f.store.get(f.children[0].id)?.status).toBe("failed");
  expect(f.notices[0].details.chain).toMatchObject({ outcome: "stopped", step: 1, total: 2, notStarted: ["check"] });
  expect(reloadWouldInterrupt(f.sessionId)).toBe(false);
});

// Break: a launch failure leaves the initial-row promise unresolved or invents a running child.
it("returns the failed first row when the child cannot launch", async () => {
  const f = fixture();
  const handler = makeRunHandler({ spawner: () => { throw new Error("fixture launch refused"); } });
  const chain = [{ name: "build", task: "Build" }, { name: "check", task: "Must not start" }, { agent: "scout" }, {}];
  const result = await handler({ chain }, f.ctx);
  const row = (f.db.prepare("SELECT * FROM runs WHERE session_id = ? ORDER BY started_at, id").all(f.sessionId) as ReturnType<RunStore["listActive"]>)[0];
  expect(result.details.runs?.[0]).toMatchObject({ id: row.id, name: "build", status: "failed" });
  expect(result.details.runs).toHaveLength(1);
  expect(result.content).toContain("not started");
  expect(result.content).toContain("later steps not started: check, scout, worker");
  expect(result.content).toContain(`build — ${row.id} (failed)`);
  const card = renderSpiderResult({ details: result.details, content: [{ type: "text", text: result.content }] }, {}, {},
    { args: { action: "run", chain } }).render(120).join("\n");
  expect(card).not.toContain("check");
  expect(card).not.toContain("pending");
  expect((f.db.prepare("SELECT * FROM runs WHERE session_id = ? ORDER BY started_at, id").all(f.sessionId) as ReturnType<RunStore["listActive"]>)).toHaveLength(1);
});

// Break: a failed single-step chain reports an empty list of later steps.
it("omits the later-steps line when a single-step launch fails", async () => {
  const f = fixture();
  const handler = makeRunHandler({ spawner: () => { throw new Error("fixture launch refused"); } });
  const result = await handler({ chain: [{ name: "build", task: "Build" }] }, f.ctx);
  expect(result.details.runs).toMatchObject([{ name: "build", status: "failed" }]);
  expect(result.content, "no later steps exist").not.toContain("later steps not started");
});

// Break: a row-creation error is swallowed and dispatch waits forever for a nonexistent row.
it("reports a first-row creation error and releases chain tracking", async () => {
  const f = fixture();
  const handler = makeRunHandler({ makeRunner: () => ({ runForeground: async () => { throw new Error("fixture row creation failed"); } }) as any });
  await expect(handler({ chain: [{ name: "build", task: "Build" }] }, f.ctx)).rejects.toThrow("fixture row creation failed");
  await nextTurn();
  expect(reloadWouldInterrupt(f.sessionId)).toBe(false);
  expect((f.db.prepare("SELECT * FROM runs WHERE session_id = ? ORDER BY started_at, id").all(f.sessionId) as ReturnType<RunStore["listActive"]>)).toEqual([]);
});

// Break: an empty chain waits forever for a first row that cannot exist.
it("reports an empty chain without starting a run", async () => {
  const f = fixture();
  const result = await f.handler({ chain: [] }, f.ctx);
  expect(result.content).toContain("no steps");
  expect(result.details.runs).toEqual([]);
  expect((f.db.prepare("SELECT * FROM runs WHERE session_id = ? ORDER BY started_at, id").all(f.sessionId) as ReturnType<RunStore["listActive"]>)).toEqual([]);
  expect(reloadWouldInterrupt(f.sessionId)).toBe(false);
});
