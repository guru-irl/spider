import { describe, it, expect, afterEach, onTestFinished, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { openDbAt, bus, paths } from "@spider/db-core";
import { makeRunHandler } from "../actions/run";
import { makeMessageHandler } from "../actions/message";
import { makeKillHandler } from "../actions/kill";
import { SUBAGENT_RESULT_INTERCOM_EVENT, SUBAGENT_RESULT_INTERCOM_DELIVERY_EVENT } from "../intercom";
import { RunStore } from "../run-store";
import { parseWorkerPolicy } from "../worker-policy";
import { Runner, type Spawner } from "../runner";
import { teardownAll, teardownAllAsync, registerChild, getChild } from "../coordinators";
import { freshDb, testScratchPath } from "./helpers/testutil";
import { registerSubagentActions } from "../index";

function isolatedRunDb() {
  const scratch = paths.scratch("global");
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, "run-action-"));
  let db: ReturnType<typeof openDbAt> | undefined;
  onTestFinished(async () => {
    try {
      await teardownAllAsync();
      await new Promise<void>(resolve => setImmediate(resolve));
      db?.close();
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  db = openDbAt(join(root, "project.db"), "project");
  return db;
}

function fakeEvents() {
  const listeners = new Map<string, Array<(p: any) => void>>();
  return {
    on(evt: string, fn: (p: any) => void) {
      const arr = listeners.get(evt) ?? [];
      arr.push(fn);
      listeners.set(evt, arr);
      return () => {
        const cur = listeners.get(evt) ?? [];
        listeners.set(evt, cur.filter((f) => f !== fn));
      };
    },
    emit(evt: string, payload: any) {
      for (const fn of [...(listeners.get(evt) ?? [])]) fn(payload);
    },
  };
}

it("does not register a synchronous 'wait' action (subagents are async-only)", () => {
  const registered = new Map<string, unknown>();
  const host = { registerAction: (name: string, h: unknown) => registered.set(name, h) };
  const savedEnv = process.env.PI_SUBAGENT_CHILD;
  try {
    delete process.env.PI_SUBAGENT_CHILD;
    registerSubagentActions(host as never, {} as never);
    expect(registered.has("run")).toBe(true);
    expect(registered.has("message")).toBe(true);
    expect(registered.has("kill")).toBe(true);
    expect(registered.has("wait")).toBe(false);
  } finally {
    if (savedEnv !== undefined) process.env.PI_SUBAGENT_CHILD = savedEnv;
  }
});

describe("run action routing", () => {
  afterEach(() => teardownAll());
  it("stamps the parent's model + thinking on runs that don't name one; parses thinking from a model suffix; explicit wins", async () => {
    const db = freshDb();
    const store = new RunStore(db);
    const seen: any[] = [];
    const fakeRunner = () => ({
      runForeground: async (o: any) => { seen.push(o); const { id } = store.create({ sessionId: "s1", agent: o.agent, model: o.model, thinking: o.thinking, task: o.task }); store.start(id); store.finish(id, { status: "done" }); return store.get(id); },
      runAsync: (o: any) => { seen.push(o); const { id } = store.create({ sessionId: "s1", agent: o.agent, model: o.model, thinking: o.thinking }); return store.get(id); },
    });
    const handler = makeRunHandler({ makeRunner: fakeRunner as any, makeStore: () => store });
    // parent is on opus:low → children inherit base model 'opus' + thinking 'low'
    const ctx: any = { db, globalDb: db, sessionId: "s1", cwd: process.cwd(), project: { dbPath: testScratchPath("test.db") }, pi: { events: { on() {}, emit() {} } }, model: { id: "github-copilot/claude-opus-4.8:low" } };
    await handler({ agent: "worker", task: "x" } as any, ctx);
    expect(seen[0].model).toBe("github-copilot/claude-opus-4.8");
    expect(seen[0].thinking).toBe("low");
    // explicit model suffix parsed into base + thinking
    await handler({ agent: "worker", task: "y", model: "prov/m:high" } as any, ctx);
    expect(seen[1].model).toBe("prov/m");
    expect(seen[1].thinking).toBe("high");
    // explicit thinking param wins over the suffix
    await handler({ agent: "worker", task: "z", model: "prov/m:high", thinking: "minimal" } as any, ctx);
    expect(seen[2].thinking).toBe("minimal");
  });
  it("uses models.defaults[role] when no explicit model is given (role default precedence) — fails today: nothing ever reads models.defaults", async () => {
    const db = freshDb();
    const store = new RunStore(db);
    const seen: any[] = [];
    const fakeRunner = () => ({
      runForeground: async (o: any) => { throw new Error("must not run foreground"); },
      runAsync: (o: any) => { seen.push(o); const { id } = store.create({ sessionId: "s1", agent: o.agent, model: o.model, thinking: o.thinking }); return store.get(id); },
    });
    const handler = makeRunHandler({ makeRunner: fakeRunner as any, makeStore: () => store });
    // Parent is on opus 4.8 — the reviewer role default (opus 5) must win over inheritance.
    const ctx: any = {
      db, globalDb: db, sessionId: "s1", cwd: process.cwd(), project: { dbPath: testScratchPath("test.db") },
      pi: { events: { on() {}, emit() {} } },
      model: { id: "github-copilot/claude-opus-4.8" },
      modelDefaults: { reviewer: "github-copilot/claude-opus-5" },
    };
    await handler({ agent: "reviewer", task: "review it" } as any, ctx);
    expect(seen[0].model).toBe("github-copilot/claude-opus-5");
  });

  it("prefers an explicit model: over a configured role default", async () => {
    const db = freshDb();
    const store = new RunStore(db);
    const seen: any[] = [];
    const fakeRunner = () => ({
      runAsync: (o: any) => { seen.push(o); const { id } = store.create({ sessionId: "s1", agent: o.agent, model: o.model }); return store.get(id); },
    });
    const handler = makeRunHandler({ makeRunner: fakeRunner as any, makeStore: () => store });
    const ctx: any = {
      db, globalDb: db, sessionId: "s1", cwd: process.cwd(), project: { dbPath: testScratchPath("test.db") },
      pi: { events: { on() {}, emit() {} } },
      modelDefaults: { reviewer: "github-copilot/claude-opus-5" },
    };
    await handler({ agent: "reviewer", task: "review it", model: "explicit/model" } as any, ctx);
    expect(seen[0].model).toBe("explicit/model");
  });

  it("falls back to the parent model when no role default is configured (no regression)", async () => {
    const db = freshDb();
    const store = new RunStore(db);
    const seen: any[] = [];
    const fakeRunner = () => ({
      runAsync: (o: any) => { seen.push(o); const { id } = store.create({ sessionId: "s1", agent: o.agent, model: o.model }); return store.get(id); },
    });
    const handler = makeRunHandler({ makeRunner: fakeRunner as any, makeStore: () => store });
    const ctx: any = {
      db, globalDb: db, sessionId: "s1", cwd: process.cwd(), project: { dbPath: testScratchPath("test.db") },
      pi: { events: { on() {}, emit() {} } },
      model: { id: "github-copilot/claude-sonnet-5" },
      modelDefaults: {}, // nothing configured for 'reviewer'
    };
    await handler({ agent: "reviewer", task: "review it" } as any, ctx);
    expect(seen[0].model).toBe("github-copilot/claude-sonnet-5");
  });

  it("routes a single {agent,task} to a single async run (async-only)", async () => {
    const db = freshDb();
    const store = new RunStore(db);
    const calls: string[] = [];
    const fakeRunnerFactory = () => ({
      runForeground: async () => { throw new Error("must not run foreground — subagents are async-only"); },
      runAsync: (o: any) => {
        calls.push(`single:${o.agent}`);
        const { id } = store.create({ sessionId: "s1", agent: o.agent, task: o.task });
        store.start(id);
        return store.get(id);
      },
    });
    const handler = makeRunHandler({ makeRunner: fakeRunnerFactory as any, makeStore: () => store });
    const ctx: any = { db, globalDb: db, sessionId: "s1", cwd: process.cwd(), project: { dbPath: testScratchPath("test.db") }, pi: { events: { on() {}, emit() {} } } };
    const res = await handler({ agent: "worker", task: "do it" } as any, ctx);
    expect(calls).toContain("single:worker");
    expect((res as any).isError).not.toBe(true);
    expect((res as any).content).toContain("worker");
  });

  it("rejects invalid or misplaced profiles before launching any child", async () => {
    const handler = makeRunHandler({ makeStore: () => { throw Error("started setup"); } });
    const worker = { agent: "worker", task: "do" };
    for (const agent of ["worker_complex", "reviewer"]) {
      const bad = { ...worker, agent, profile: "complex" };
      for (const args of [bad, { ...worker, profile: "heavy" }, { tasks: [worker, bad] }, { chain: [worker, bad] }, { pipeline: [worker, bad] }, { profile: "complex", tasks: [worker] }]) {
        await expect(handler(args, { cwd: "." })).rejects.toThrow(/profile/i);
      }
    }
  });

  it("resolves each pipeline stage using the shared explicit, role-default, parent order", async () => {
    const db = isolatedRunDb();
    const store = new RunStore(db);
    let stages: any[] = [];
    const handler = makeRunHandler({
      makeStore: () => store,
      makeRunner: () => ({ runAsync: () => { throw new Error("stubbed coordinator"); } }) as any,
      makePipeline: () => ({ start: (o: any) => { stages = o.pipeline; return { pipelineId: "p", firstRunId: "r" }; }, dispose() {} }) as any,
    });
    const ctx: any = { db, globalDb: db, sessionId: "pipeline-model", cwd: process.cwd(), project: { dbPath: db.raw.name }, pi: { events: { on() {}, emit() {} } }, model: { id: "prov/parent:low" }, modelDefaults: { reviewer: "prov/reviewer:high" } };
    await handler({ pipeline: [{ agent: "reviewer", task: "review" }, { agent: "worker", task: "work" }, { agent: "reviewer", task: "explicit", model: "prov/explicit:medium" }] }, ctx);
    expect(stages.map(s => [s.model, s.thinking])).toEqual([["prov/reviewer", "high"], ["prov/parent", "low"], ["prov/explicit", "medium"]]);
    ctx.modelDefaults.worker_complex = "prov/complex:high";
    const result = await handler({ pipeline: [
      { agent: "worker", name: "build", task: "work", profile: "complex" },
      { agent: "reviewer", name: "verify", task: "review", model: "prov/other:low" },
    ] }, ctx);
    expect(stages[0]).toMatchObject({ agent: "worker", model: "prov/complex", thinking: "high" });
    expect(result.details.runs).toMatchObject([
      { name: "build", id: "r", model: "prov/complex" },
      { name: "verify", status: "pending", model: "prov/other", override: true },
    ]);
  });

  it("forwards resolved thinking to the runner for single, parallel and chain modes", async () => {
    const db = isolatedRunDb();
    const store = new RunStore(db);
    const seen: any[] = [];
    const makeRow = (o: any) => {
      seen.push(o);
      const { id } = store.create({ sessionId: "other-modes", agent: o.agent, model: o.model, thinking: o.thinking });
      store.start(id);
      return store.get(id)!;
    };
    const handler = makeRunHandler({ makeStore: () => store, makeRunner: () => ({ runAsync: makeRow, runForeground: async (o: any, onStarted: (row: any) => void) => {
      const row = makeRow(o);
      onStarted(row);
      store.finish(row.id, { status: "done", result: "ok" });
      return store.get(row.id)!;
    } }) as any });
    const ctx: any = { db, globalDb: db, sessionId: "other-modes", cwd: process.cwd(), runScratchProject: { stateRoot: dirname(db.raw.name), storage: "worktree" }, project: { dbPath: db.raw.name }, pi: { events: { on() {}, emit() {} } }, model: { id: "prov/parent:low" }, modelDefaults: { reviewer: "prov/review:high" } };
    await handler({ agent: "worker", task: "single", model: "prov/explicit:xhigh" }, ctx);
    await handler({ tasks: [{ agent: "reviewer", task: "parallel" }] }, ctx);
    await handler({ chain: [{ agent: "worker", task: "chain", model: "prov/chain:medium" }] }, ctx);
    expect(seen).toHaveLength(3);
    expect(seen.map(s => [s.model, s.thinking])).toEqual([["prov/explicit", "xhigh"], ["prov/review", "high"], ["prov/chain", "medium"]]);
    ctx.modelDefaults.worker = "prov/regular:medium";
    const task = { agent: "worker", profile: "complex", task: "compare" };
    expect((await handler(task, ctx)).details.run).toMatchObject({ model: "prov/regular", thinking: "medium", fallback: true });
    ctx.modelDefaults.worker_complex = "prov/complex:high";
    const parallel = await handler({ tasks: [{ ...task, count: 2 }, { ...task, profile: "regular", thinking: "medium" }] }, ctx);
    expect(parallel.details.runs.map((row: any) => !!row.override)).toEqual([false, false, true]);
    await handler({ chain: [task] }, ctx);
    expect(seen.slice(-3).map(s => [s.agent, s.model, s.thinking])).toEqual([["worker", "prov/complex", "high"], ["worker", "prov/regular", "medium"], ["worker", "prov/complex", "high"]]);
  });

  it("forwards resolved thinking through the real coordinator at initial and handoff stages", async () => {
    const db = freshDb();
    const store = new RunStore(db);
    const seen: any[] = [];
    const spawned: string[] = [];
    const handler = makeRunHandler({
      makeStore: () => store,
      makeRunner: () => ({ runAsync: (o: any) => {
        seen.push(o);
        const { id } = store.create({ sessionId: "pipeline-thinking", agent: o.agent, model: o.model, thinking: o.thinking });
        spawned.push(id);
        store.start(id);
        return store.get(id);
      } }) as any,
    });
    const ctx: any = { db, globalDb: db, sessionId: "pipeline-thinking", cwd: process.cwd(), project: { dbPath: testScratchPath("thinking.db") }, pi: { events: { on() {}, emit() {} } }, model: { id: "prov/parent:low" }, modelDefaults: { reviewer: "prov/reviewer:high" } };
    const stages = [
      { agent: "worker", task: "explicit", model: "prov/explicit:xhigh" },
      { agent: "reviewer", task: "review {previous}" },
      { agent: "worker", task: "override", model: "prov/explicit:low", thinking: "medium" },
    ];
    await handler({ pipeline: stages, handoff: "intercom" } as any, ctx);
    expect(seen[0]).toMatchObject({ model: "prov/explicit", thinking: "xhigh" });
    for (const [index, expected] of [[0, "high"], [1, "medium"]] as const) {
      const runId = spawned[index];
      store.finish(runId, { status: "done", result: "finished" });
      bus.emit({ runId, sessionId: "pipeline-thinking", ts: Date.now(), type: "status", payload: { status: "done" } });
      expect(seen[index + 1].thinking).toBe(expected);
    }
    expect(seen.map(s => s.model)).toEqual(["prov/explicit", "prov/reviewer", "prov/explicit"]);
  });

  it("routes {pipeline,handoff} to the pipeline coordinator", async () => {
    const db = freshDb();
    const store = new RunStore(db);
    let started = false;
    const handler = makeRunHandler({
      makeRunner: () => ({ runAsync: (o: any) => { const { id } = store.create({ sessionId: "s1", agent: o.agent }); store.start(id); return store.get(id); } }) as any,
      makeStore: () => store,
      makePipeline: () => ({ start: () => { started = true; return { pipelineId: "pl", firstRunId: "p0" }; }, dispose() {} }) as any,
    });
    const ctx: any = { db, globalDb: db, sessionId: "s1", cwd: process.cwd(), project: { dbPath: testScratchPath("test.db") }, pi: { events: { on() {}, emit() {} } } };
    await handler({ pipeline: [{ agent: "worker" }, { agent: "worker", role: "reviewer" }], handoff: "intercom" } as any, ctx);
    expect(started).toBe(true);
  });

  it("reuses ONE tailer across multiple run calls for the same session", async () => {
    const db = freshDb();
    const store = new RunStore(db);
    const tailers: any[] = [];
    const fakeRunner = { runAsync: (o: any) => { const { id } = store.create({ sessionId: "reuse", agent: o.agent }); store.start(id); return store.get(id); } };
    const handler = makeRunHandler({
      makeStore: () => store,
      makeRunner: (_db: any, _sid: string, _cwd: string, deps: any) => { tailers.push(deps.tailer); return fakeRunner as any; },
    });
    const ctx: any = { db, globalDb: db, sessionId: "reuse", cwd: process.cwd(), project: { dbPath: testScratchPath("test.db") }, pi: { events: { on() {}, emit() {} } } };
    await handler({ agent: "worker", task: "a" } as any, ctx);
    await handler({ agent: "worker", task: "b" } as any, ctx);
    expect(tailers).toHaveLength(2);
    expect(tailers[0]).toBe(tailers[1]);
  });

  it("disposes a pipeline coordinator registered via run on teardownAll()", async () => {
    const db = freshDb();
    const store = new RunStore(db);
    const disposeSpy = vi.fn();
    const handler = makeRunHandler({
      makeStore: () => store,
      makeRunner: () => ({ runAsync: (o: any) => { const { id } = store.create({ sessionId: "pl-sess", agent: o.agent }); store.start(id); return store.get(id); } }) as any,
      makePipeline: () => ({ start: () => ({ pipelineId: "pl", firstRunId: "p0" }), dispose: disposeSpy }) as any,
    });
    const ctx: any = { db, globalDb: db, sessionId: "pl-sess", cwd: process.cwd(), project: { dbPath: testScratchPath("test.db") }, pi: { events: { on() {}, emit() {} } } };
    await handler({ pipeline: [{ agent: "worker" }], handoff: "intercom" } as any, ctx);
    expect(disposeSpy).not.toHaveBeenCalled();
    teardownAll();
    expect(disposeSpy).toHaveBeenCalled();
  });
});

describe("message action handler", () => {
  function globalDb() {
    return openDbAt(testScratchPath(`msg-${randomUUID()}.db`), "global");
  }

  it("reports queued (not error) when intercom delivery times out (queue-first durability)", async () => {
    const gdb = globalDb();
    const handler = makeMessageHandler();
    const ctx: any = { pi: { events: fakeEvents() }, globalDb: gdb, sessionId: "from-sess" };
    const res: any = await handler({ to: "nobody", message: "hi", timeoutMs: 20 }, ctx);
    expect(res.content).toContain("message queued for nobody");
    expect(res.isError).toBe(false); // Queued is not an error — message is durable
    const row = gdb.prepare(`SELECT * FROM message_mirror ORDER BY id DESC LIMIT 1`).get() as any;
    expect(row.to_session).toBe("nobody");
  });

  it("reports broker acceptance without claiming recipient acknowledgement", async () => {
    const gdb = globalDb();
    const events = fakeEvents();
    // Auto-acknowledge: when the request is emitted, echo back a successful delivery.
    events.on(SUBAGENT_RESULT_INTERCOM_EVENT, (p: any) => {
      events.emit(SUBAGENT_RESULT_INTERCOM_DELIVERY_EVENT, { requestId: p.requestId, delivered: true });
    });
    const handler = makeMessageHandler();
    const ctx: any = { pi: { events }, globalDb: gdb, sessionId: "from-sess" };
    const res: any = await handler({ to: "peer", message: "hi", timeoutMs: 1000 }, ctx);
    expect(res.content).toContain("Broker accepted the message for peer");
    expect(res.details).toMatchObject({ delivery: "broker-accepted", recipientAcknowledged: false });
    expect(res.isError).toBe(false);
  });
});

describe("kill action", () => {
  it("kills all active runs and reports each", async () => {
    const db = freshDb();
    const store = new RunStore(db);
    const a = store.create({ sessionId: "s1", agent: "worker", name: "alpha", task: "t" });
    const b = store.create({ sessionId: "s1", agent: "worker", name: "beta", task: "t" });
    store.start(a.id); store.start(b.id);
    const handler = makeKillHandler();
    const res = await handler({ id: "all" }, { db, sessionId: "s1" });
    expect(res.details.killed).toHaveLength(2);
    expect(store.get(a.id)!.status).toBe("cancelled");
    expect(store.get(b.id)!.status).toBe("cancelled");
  });

  it("reports 'no active subagents' rather than erroring when none are running", async () => {
    const db = freshDb();
    const handler = makeKillHandler();
    const res = await handler({ id: "all" }, { db, sessionId: "s1" });
    expect(res.isError).toBeFalsy();
    expect(res.content).toMatch(/no active subagents/i);
  });

  it("returns an error result for an unmatched target instead of throwing", async () => {
    const db = freshDb();
    const handler = makeKillHandler();
    const res = await handler({ id: "ghost" }, { db, sessionId: "s1" });
    expect(res.isError).toBe(true);
    expect(res.content).toMatch(/no active run/i);
  });

  it("continues the kill loop on store.cancel failure and reports partial results", async () => {
    const db = freshDb();
    const store = new RunStore(db);
    const a = store.create({ sessionId: "s1", agent: "worker", name: "alpha", task: "t" });
    const b = store.create({ sessionId: "s1", agent: "worker", name: "beta", task: "t" });
    store.start(a.id); store.start(b.id);
    
    // Spy on killRun to throw on first call
    const killModule = await import("../kill");
    let callCount = 0;
    const originalKillRun = killModule.killRun;
    const spy = vi.spyOn(killModule, "killRun").mockImplementation(async (deps, sessionId, run) => {
      callCount++;
      if (callCount === 1) throw new Error("SQLITE_BUSY");
      return originalKillRun(deps, sessionId, run);
    });
    
    try {
      const handler = makeKillHandler();
      const res = await handler({ id: "all" }, { db, sessionId: "s1" });
      
      // Should report BOTH runs even though first failed
      expect(res.details.killed).toHaveLength(2);
      expect(res.isError).toBe(true);
      
      // First run should have failed outcome
      expect(res.details.killed[0].outcome).toBe("failed");
      expect(res.details.killed[0].error).toContain("SQLITE_BUSY");
      // Second run should be processed normally (no spawned process, so reconciled)
      expect(res.details.killed[1].outcome).toBe("no-process");
    } finally {
      spy.mockRestore();
    }
  });
});

describe("session_shutdown wiring", () => {
  afterEach(() => teardownAll());

  const fakeHandle = (): import("../runner").ChildHandle & { killed: boolean } => {
    const h = { pid: 111, killed: false, wait: async () => ({ exitCode: 0 }), kill() { h.killed = true; }, detach() {} };
    return h as import("../runner").ChildHandle & { killed: boolean };
  };

  it("registers a session_shutdown listener that kills registered children", async () => {
    const savedEnv = process.env.PI_SUBAGENT_CHILD;
    try {
      delete process.env.PI_SUBAGENT_CHILD; // Ensure we're in parent mode

      const listeners = new Map<string, Array<() => void | Promise<void>>>();
      const piDouble = {
        on: (event: string, handler: () => void | Promise<void>) => {
          const arr = listeners.get(event) ?? [];
          arr.push(handler);
          listeners.set(event, arr);
        },
      };
      const host = { registerAction: () => {} };
      registerSubagentActions(host as never, piDouble as never);

      // Assert the listener was registered
      expect(listeners.has("session_shutdown")).toBe(true);
      const handlers = listeners.get("session_shutdown") ?? [];
      expect(handlers).toHaveLength(1);

      // Register some fake children
      const h1 = fakeHandle();
      const h2 = fakeHandle();
      registerChild("shutdown-sess", "run-a", h1);
      registerChild("shutdown-sess", "run-b", h2);

      // Verify they're registered
      expect(getChild("shutdown-sess", "run-a")).toBe(h1);
      expect(getChild("shutdown-sess", "run-b")).toBe(h2);

      // Invoke the handler directly (it may be async, so await it)
      const result = handlers[0]();
      if (result instanceof Promise) {
        await result;
      }

      // Assert children were killed
      expect(h1.killed).toBe(true);
      expect(h2.killed).toBe(true);
    } finally {
      if (savedEnv !== undefined) process.env.PI_SUBAGENT_CHILD = savedEnv;
    }
  });
});


it("accepts max in single, tasks, chain, and pipeline without dropping it", async () => {
  const db = isolatedRunDb();
  const store = new RunStore(db);
  const seen: any[] = [];
  const save = (o: any) => { seen.push(o); const { id } = store.create({ sessionId: "max-surfaces", agent: o.agent, task: o.task, thinking: o.thinking, model: o.model }); store.start(id); return store.get(id)!; };
  const handler = makeRunHandler({ makeRunner: () => ({ runAsync: save, runForeground: async (o: any, onStarted: (row: any) => void) => {
    const row = save(o);
    onStarted(row);
    store.finish(row.id, { status: "done", result: "ok" });
    return store.get(row.id)!;
  } }), makeStore: () => store, makePipeline: () => ({ start: (o: any) => { seen.push(...o.pipeline); return { pipelineId: "p", firstRunId: "r" }; } }) });
  const ctx: any = { db, sessionId: "max-surfaces", cwd: process.cwd(), runScratchProject: { stateRoot: dirname(db.raw.name), storage: "worktree" }, project: { dbPath: db.raw.name }, pi: {} };
  await handler({ agent: "worker", task: "single", model: "acme/model:max" }, ctx);
  await handler({ tasks: [{ agent: "worker", task: "parallel", model: "acme/model", thinking: "max" }] }, ctx);
  await handler({ chain: [{ agent: "worker", task: "chain", model: "acme/model", thinking: "max" }] }, ctx);
  await handler({ pipeline: [{ agent: "worker", task: "pipeline", model: "acme/model", thinking: "max" }] }, ctx);
  expect(seen.map(o => o.thinking)).toEqual(["max", "max", "max", "max"]);
  expect(seen.map(o => o.model)).toEqual(["acme/model", "acme/model", "acme/model", "acme/model"]);
});


it("run tool result carries the cap notice produced by model resolution", async () => {
  const db = freshDb();
  const store = new RunStore(db);
  const handler = makeRunHandler({ makeStore: () => store, makeRunner: () => ({ runAsync: (o: any) => {
    const { id } = store.create({ sessionId: "cap-result", agent: o.agent, model: o.model, thinking: o.thinking });
    return store.get(id);
  } }) as any });
  const ctx: any = { db, sessionId: "cap-result", cwd: process.cwd(), project: { dbPath: testScratchPath("cap-result.db") }, pi: {},
    modelRegistry: { find: (provider: string, id: string) => provider === "acme" && id === "model" ? { reasoning: true, thinkingLevelMap: { xhigh: "extra", max: null } } : undefined } };
  try {
    const result = await handler({ agent: "worker", task: "fixture", model: "acme/model", thinking: "max" }, ctx);
    expect(result.details.thinkingDiagnostics?.[0]).toMatchObject({ requested: "max", effective: "xhigh", notice: expect.stringMatching(/thinking capped: requested max.*xhigh/) });
  } finally { teardownAll(); db.close(); }
});


it("delivers each chain step's thinking notice and retains all dispatch diagnostics", async () => {
  const db = freshDb();
  const notices: any[] = [];
  let resolveCompletion!: () => void;
  const completed = new Promise<void>(resolve => { resolveCompletion = resolve; });
  const handler = makeRunHandler({
    makeRunner: (db, sessionId, cwd, deps) => new Runner(db, sessionId, cwd, deps),
    spawner: () => ({ wait: async () => ({ exitCode: 0, result: "deliverable" }), kill() {}, detach() {} }),
  });
  const ctx: any = { db, sessionId: "chain-notices", cwd: process.cwd(), childMode: "print",
    project: { dbPath: testScratchPath("chain-notices.db") },
    pi: { sendMessage: (message: any) => { notices.push(message); if (message.details?.chain?.outcome === "complete") resolveCompletion(); } },
    modelRegistry: { find: (provider: string, id: string) => provider === "acme" && id === "model"
      ? { reasoning: true, thinkingLevelMap: { xhigh: "extra", max: null, minimal: null, low: null } } : undefined },
  };
  try {
    const result = await handler({ chain: [
      { task: "cap", model: "acme/model", thinking: "max" },
      { task: "raise", model: "acme/model", thinking: "low" },
      { task: "unchanged", model: "acme/model", thinking: "high" },
    ] }, ctx);
    await completed;
    const steps = notices.filter(message => message.customType === "spider.subagent_done");
    expect(steps).toHaveLength(3);
    expect(steps[0].content).toMatch(/thinking capped: requested max.*xhigh/);
    expect(steps[1].content).toMatch(/thinking adjusted: requested low.*medium/);
    expect(steps[2].content).not.toMatch(/thinking (adjusted|capped)/);
    expect(result.content).toMatch(/step 1: thinking capped: requested max.*xhigh/);
    expect(result.content).toMatch(/step 2: thinking adjusted: requested low.*medium/);
    expect(result.content).not.toMatch(/step 3: thinking/);
    expect(steps[2].details.chain).toMatchObject({ outcome: "complete", step: 3, total: 3, notStarted: [] });
    expect(notices).toHaveLength(3);
  } finally { teardownAll(); db.close(); }
});

it("verifies unknown capabilities even when the action context has no registry", async () => {
  const db = freshDb();
  let resolveCompletion!: (message: any) => void;
  const completed = new Promise<any>(resolve => { resolveCompletion = resolve; });
  const handler = makeRunHandler({ spawner: () => ({ wait: async () => ({ exitCode: 0, result: "ok" }), kill() {}, detach() {} }) });
  const ctx: any = { db, sessionId: "no-registry", cwd: process.cwd(), childMode: "print",
    project: { dbPath: testScratchPath("no-registry.db") }, pi: { sendMessage: (message: any) => resolveCompletion(message) } };
  try {
    const result = await handler({ task: "fixture", model: "acme/model", thinking: "max" }, ctx);
    const notice = await completed;
    expect(notice.content).toMatch(/thinking unverified: unknown model/);
    expect(new RunStore(db).get(result.details.run.id)?.thinking).toBeNull();
  } finally { teardownAll(); db.close(); }
});

describe("planner uses fresh writing-plans without classification", () => {
  const planner = { agent: "planner", task: "plan", skill: "writing-plans" };
  const astra = "github-copilot/gpt-6.3-astra";
  function fixture() {
    const db = isolatedRunDb();
    const path = join(dirname(db.raw.name), "SKILL.md");
    writeFileSync(path, "Follow this synthetic planning skill.", { flag: "wx" });
    const spawn = vi.fn<Spawner>(() => ({ wait: async () => ({ exitCode: 0, result: "done" }), kill() {}, detach() {} }));
    const run = makeRunHandler({ spawner: spawn });
    const model = { provider: "github-copilot", id: "gpt-6.3-astra", reasoning: true };
    const lookup = vi.fn(async () => []);
    const ctx = { db, cwd: process.cwd(), sessionId: randomUUID(), childMode: "print", project: { dbPath: db.raw.name },
      runScratchProject: { stateRoot: dirname(db.raw.name), storage: "worktree" },
      parentModel: "github-copilot/parent", workerPolicy: parseWorkerPolicy(true, 0), modelDefaults: { planner: "other/static:low" },
      pi: { getCommands: () => ["writing-plans", "other", "gone"].map(name => ({ source: "skill", name: `skill:${name}`,
        sourceInfo: { path: name === "gone" ? `${path}.missing` : path } })) },
      modelRegistry: { getProvider: () => ({}), getProviderAuthStatus: () => ({ configured: true }),
        getAvailableOfType: lookup, classify: vi.fn(), getAvailable: () => [model],
        find: (provider: string, id: string) => provider === model.provider && id === model.id ? model : undefined } };
    return { db, ctx, run, spawn, lookup, path };
  }

  it("uses the exact baseline, without a manual marker or a premium charge", async () => {
    const { db, ctx, run, spawn, lookup, path } = fixture();
    for (const configuredModels of [undefined, { planner: `${astra}:medium` }]) {
      const { details } = await run(planner, { ...ctx, configuredModels });
      expect(details.run).toMatchObject({ model: astra, thinking: "medium" });
      expect(details.run).not.toHaveProperty("override");
      expect(new RunStore(db).get(details.run.id)).toMatchObject({ model: astra, thinking: "medium" });
      const spec = spawn.mock.calls.at(-1)![0];
      expect(spec.model).toBe(astra);
      expect(spec.argv).toContain("medium");
      expect(spec.argv.join(" ")).toContain(path);
    }
    expect(lookup).not.toHaveBeenCalled();
  });

  it("rejects grouped, forked, missing and unavailable plans before any run", async () => {
    const { db, ctx, run, spawn, lookup } = fixture();
    for (const key of ["pipeline", "chain", "tasks"]) {
      await expect(run({ skill: planner.skill, [key]: [{ agent: "worker", task: "work" }, { agent: "planner", task: "plan" }] }, ctx))
        .rejects.toThrow(/standalone/i);
    }
    await expect(run({ ...planner, context: "fork" }, { ...ctx, parentSessionFile: "fixture" })).rejects.toThrow(/fresh/i);
    for (const skill of ["gone", "missing"]) {
      await expect(run({ pipeline: [{ agent: "worker" }, { ...planner, skill }] }, ctx)).rejects.toThrow(/skill/i);
    }
    await expect(run(planner, { ...ctx, modelRegistry: { ...ctx.modelRegistry, getAvailable: () => [] } })).rejects.toThrow(/exact worker assignment/);
    expect(lookup).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
    expect(db.prepare("SELECT count(*) n FROM runs").get()).toEqual({ n: 0 });
  });

  it("keeps legacy and deliberate overrides, including stage-specific skill precedence", async () => {
    const { ctx, run, spawn, lookup } = fixture();
    for (const patch of [{ workerPolicy: undefined }, { workerPolicy: parseWorkerPolicy(false, 0) },
      { parentModel: "other/id" }, { configuredModels: { planner: "other/static:low" } }]) {
      expect((await run(planner, { ...ctx, ...patch })).details.run.model).toBe("other/static");
    }
    for (const patch of [{ thinking: "high" }, { model: "other/custom" }]) {
      expect((await run({ ...planner, ...patch }, ctx)).details.run).toMatchObject({ model: patch.model ?? "other/static", override: true });
    }
    const { details } = await run({ skill: planner.skill, pipeline: [{ ...planner, skill: "other" }], chain: [{}] }, ctx);
    expect(details.runs[0].model).toBe("other/static");
    expect(spawn).toHaveBeenCalledTimes(7);
    expect(lookup).not.toHaveBeenCalled();
  });
});
