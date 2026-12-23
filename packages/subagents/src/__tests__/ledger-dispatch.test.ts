import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { openDbAt } from "@spider/db-core";
import { expect, it, onTestFinished, vi } from "vitest";
import { makeRunHandler, type RunLedgerRuntime } from "../actions/run";
import { teardownCoordinators } from "../coordinators";
import { RunStore, type BindRunLedger } from "../run-store";
import type { Spawner } from "../runner";
import { parseWorkerPolicy } from "../worker-policy";
import { registryWith, result } from "./helpers/decision-fixtures";
import { deferred } from "./helpers/deferred";
import { testScratchPath } from "./helpers/testutil";

const ledger = { id: "work", stepId: "build", expectedRevision: 2 };
const review = { id: "other", stepId: "verify", expectedRevision: 4 };
const worker = { agent: "worker", task: "compile", name: "builder", profile: "complex" };

const automatic = { agent: "worker", task: "inspect" };

function integration() {
  return result({ type: "choice", choice: "integration", confidence: .95,
    probabilities: { routine: 0, intensive: 0, integration: 1, difficult: 0, architecture: 0 } });
}

function routing(limit = 1) {
  const classify = vi.fn<ModelRegistry["classify"]>(async () => integration());
  const model = { provider: "github-copilot", id: "gpt-6.2-sol", reasoning: true };
  const modelRegistry = {
    ...registryWith(classify), getProvider: () => ({}), getProviderAuthStatus: () => ({ configured: true }),
    getAvailable: () => [model], find: (provider: string, id: string) => provider === model.provider && id === model.id ? model : undefined,
  };
  const lookup = vi.spyOn(modelRegistry, "getAvailableOfType");
  const context = { modelRegistry, parentModel: "github-copilot/parent", workerPolicy: parseWorkerPolicy(true, limit) };
  return { classify, lookup, context };
}

function fixture(bindLedger?: BindRunLedger, expected = 1, context?: ReturnType<typeof routing>["context"],
  options: { runtime?: RunLedgerRuntime; spawner?: Spawner } = {}) {
  const cwd = mkdtempSync(testScratchPath("ledger-"));
  const sessionId = randomUUID();
  const dbPath = join(cwd, "fixture.db");
  const db = openDbAt(dbPath, "project");
  onTestFinished(() => {
    teardownCoordinators(sessionId);
    db.close();
    rmSync(cwd, { recursive: true, force: true });
  });
  const store = new RunStore(db);
  const spawned: string[] = [];
  const committed: string[] = [];
  const beforeSpawn: boolean[] = [];
  let finish!: () => void;
  const finished = new Promise<void>(resolve => { finish = resolve; });
  const handler = makeRunHandler({
    ledger: options.runtime,
    bindLedger: bindLedger && ((tx, run, target) => {
      tx.afterCommit(() => committed.push(run.runId));
      return bindLedger(tx, run, target);
    }),
    spawner(spec) {
      const id = spec.env.PI_SUBAGENT_RUN_ID!;
      spawned.push(id);
      beforeSpawn.push(committed.includes(id));
      return options.spawner?.(spec) ?? { wait: async () => ({ exitCode: 0, result: "complete" }), detach() {}, kill() {} };
    },
  });
  const dispatch = (args: unknown) => handler(args, {
    ...context, db, sessionId, cwd, project: { dbPath }, modelDefaults: { worker_complex: "provider/large" },
    pi: { sendMessage() { if (--expected === 0) finish(); } },
  });
  return { db, sessionId, dispatch, store, spawned, committed, beforeSpawn, finished };
}

it("commits a queued run and its host binding before spawning the named worker", async () => {
  const f = fixture((db, run, target) => {
    expect(db).toBe(f.db);
    expect(target).toEqual(ledger);
    expect(run).toEqual({ sessionId: f.sessionId, runId: expect.any(String), stageId: "single", workerName: "builder" });
    expect(f.store.get(run.runId)).toMatchObject({ status: "queued", model: "provider/large", name: "builder" });
    return true;
  });
  const { details } = await f.dispatch({ ...worker, ledger, sessionId: "other", runId: "fake", stageId: "fake" });
  await f.finished;
  expect(f.committed).toEqual([details.run.id]);
  expect(f.beforeSpawn).toEqual([true]);
  expect(f.store.get(details.run.id)).toMatchObject({ status: "done", result: "complete" });
});

for (const [mode, first, last] of [["tasks", "parallel-0", "parallel-2"], ["chain", "step-1", "step-3"], ["pipeline", "stage-0", "stage-2"]]) {
  it(`binds only the requested ${mode} stages using dispatch positions`, async () => {
    const bindings: unknown[] = [];
    const f = fixture((_db, run, target) => {
      bindings.push([run.runId, run.stageId, run.workerName, target]);
      return true;
    }, 3);
    await f.dispatch({ [mode]: [
      { ...worker, ledger }, { agent: "worker", task: "inspect" },
      { agent: "reviewer", task: "verify", phase: "custom", ledger: review },
    ] });
    await f.finished;
    expect(f.beforeSpawn).toEqual([true, false, true]);
    expect(bindings).toEqual([
      [f.spawned[0], first, "builder", ledger],
      [f.spawned[2], last, f.store.get(f.spawned[2])!.name, review],
    ]);
  });
}

it("allows unassigned dispatch but refuses assigned runs without a host", async () => {
  const f = fixture();
  await f.dispatch(worker);
  await f.finished;
  await expect(f.dispatch({ ...worker, ledger })).rejects.toThrow(/ledger/i);
  expect(f.spawned).toHaveLength(1);
  expect(f.db.prepare("SELECT id FROM runs").all()).toEqual([{ id: f.spawned[0] }]);
});

it("rolls back both the run and commit effects when authorization fails", async () => {
  const f = fixture((db, run) => {
    expect(db.raw.inTransaction).toBe(true);
    expect(f.store.get(run.runId)?.status).toBe("queued");
    return false;
  });
  await expect(f.dispatch({ ...worker, ledger })).rejects.toThrow(/ledger/i);
  expect(f.committed).toEqual([]);
  expect(f.spawned).toEqual([]);
  expect(f.db.prepare("SELECT id FROM runs").all()).toEqual([]);
});

it("rejects malformed or impersonating targets even on a future stage", async () => {
  const f = fixture(() => true);
  for (const invalid of [null, { ...ledger, stepId: " " }, { ...ledger, expectedRevision: 1.5 }, { ...ledger, actor: "other" }, { ...ledger, runId: "other" }]) {
    await expect(f.dispatch({ chain: [worker, { ...worker, ledger: invalid }] })).rejects.toThrow(/ledger/i);
  }
  await expect(f.dispatch({ tasks: [worker], ledger })).rejects.toThrow(/ledger/i);
  expect(f.spawned).toEqual([]);
});

it("keeps the validated target while waiting for a previous stage", async () => {
  const targets: unknown[] = [];
  const f = fixture((_db, _run, target) => {
    targets.push(target);
    return true;
  }, 2);
  const later = { ...review };
  const dispatch = f.dispatch({ chain: [worker, { ...worker, ledger: later }] });
  later.stepId = "changed";
  await dispatch;
  await f.finished;
  expect(targets).toEqual([review]);
});

it("refuses to launch before an enclosing transaction commits", async () => {
  const f = fixture(() => true);
  let dispatch!: ReturnType<typeof f.dispatch>;
  f.db.transaction(() => { dispatch = f.dispatch({ ...worker, ledger }); })();
  await expect(dispatch).rejects.toThrow(/ledger/i);
  expect(f.spawned).toEqual([]);
  expect(f.db.prepare("SELECT id FROM runs").all()).toEqual([]);
});

it("refuses an assigned automatic worker inside a transaction before sending its task to the classifier", async () => {
  const { context, classify } = routing();
  const f = fixture(() => true, 1, context);
  let dispatch!: ReturnType<typeof f.dispatch>;
  f.db.transaction(() => { dispatch = f.dispatch({ ...automatic, ledger }); })();
  const outcome = await dispatch.then(async () => { await f.finished; return "launched"; }, error => error);
  expect(classify).not.toHaveBeenCalled();
  expect(outcome).toBeInstanceOf(Error);
  expect(outcome.message).toMatch(/ledger.*own transaction/i);
  expect(f.spawned).toEqual([]);
  expect(f.db.prepare("SELECT id FROM runs").all()).toEqual([]);
});

it("refuses to create a bound run in an enclosing transaction while allowing a committed binding", () => {
  const f = fixture();
  const bind = vi.fn<BindRunLedger>(() => true);
  const store = new RunStore(f.db, undefined, bind);
  const input = { sessionId: f.sessionId, agent: "worker", name: "builder",
    binding: { stageId: "single" as const, target: ledger } };
  const committed = store.create(input);
  expect(bind).toHaveBeenCalledOnce();
  expect(f.db.prepare("SELECT id FROM runs").all()).toEqual([{ id: committed.id }]);
  expect(() => f.db.transaction(() => store.create(input))()).toThrow(/ledger.*own transaction/i);
  expect(bind).toHaveBeenCalledOnce();
  expect(f.db.prepare("SELECT id FROM runs").all()).toEqual([{ id: committed.id }]);
});

it("stops at a stale pipeline assignment without losing the previous result", async () => {
  const attempts: string[] = [];
  const f = fixture((_db, run) => {
    attempts.push(run.stageId);
    throw Error("revision changed");
  });
  await f.dispatch({ pipeline: [worker, { ...worker, ledger }, worker] });
  await f.finished;
  expect(attempts).toEqual(["stage-1"]);
  expect(f.committed).toEqual([]);
  expect(f.spawned).toHaveLength(1);
  expect(f.db.prepare("SELECT id, status, result FROM runs").all()).toEqual([
    { id: f.spawned[0], status: "done", result: "complete" },
  ]);
});

it("refuses an unauthorized automatic assignment before classifier discovery", async () => {
  const { context, classify, lookup } = routing();
  const forDispatch = vi.fn<RunLedgerRuntime["forDispatch"]>(() => { throw Error("Ledger assignment not authorized."); });
  const runtime: RunLedgerRuntime = { forDispatch, settled() {} };
  const f = fixture(undefined, 1, context, { runtime });

  await expect(f.dispatch({ ...automatic, ledger })).rejects.toThrow(/ledger.*not authorized/i);
  expect(forDispatch).toHaveBeenCalledExactlyOnceWith(f.db, f.sessionId);
  expect(lookup).not.toHaveBeenCalled();
  expect(classify).not.toHaveBeenCalled();
  expect(f.db.prepare("SELECT id FROM runs").all()).toEqual([]);
  expect(f.spawned).toEqual([]);

  await f.dispatch(worker);
  await f.finished;
  expect(forDispatch).toHaveBeenCalledOnce();
  expect(f.spawned).toHaveLength(1);
});

it("rechecks pinned authority at insertion after routing changes it", async () => {
  const { context, classify } = routing();
  let authority = "original";
  const runtime: RunLedgerRuntime = {
    forDispatch() {
      const pinned = authority;
      return () => authority === pinned;
    },
    settled() {},
  };
  classify.mockImplementation(async () => {
    authority = "revoked";
    return integration();
  });
  const f = fixture(undefined, 1, context, { runtime });
  const outcome = await f.dispatch({ ...automatic, ledger }).then(async () => {
    await f.finished;
    return "launched";
  }, error => error);

  expect(outcome).toBeInstanceOf(Error);
  expect(String(outcome)).toMatch(/ledger/i);
  expect(classify).toHaveBeenCalledOnce();
  expect(f.db.prepare("SELECT id FROM runs").all()).toEqual([]);
  expect(f.spawned).toEqual([]);
});

it("rejects malformed future targets and repeated assignments before classifier discovery", async () => {
  const { context, classify, lookup } = routing();
  const f = fixture(() => true, 1, context);
  await expect(f.dispatch({ chain: [automatic, { ...automatic, ledger: { ...ledger, actor: "other" } }] })).rejects.toThrow(/ledger/i);
  await expect(f.dispatch({ tasks: [{ ...automatic, ledger, count: 2 }] })).rejects.toThrow(/exactly one/i);
  await expect(f.dispatch({ tasks: [{ ...automatic, ledger }, { ...automatic, ledger }] })).rejects.toThrow(/only once/i);
  expect(lookup).not.toHaveBeenCalled();
  expect(classify).not.toHaveBeenCalled();
  expect(f.spawned).toEqual([]);
});

it("does not bind even the first step when routing denies the group", async () => {
  const { context, classify } = routing(0);
  const bind = vi.fn(() => true);
  const f = fixture(bind, 1, context);
  await expect(f.dispatch({ pipeline: [{ ...worker, ledger }, automatic] })).rejects.toThrow(/premium limit/i);
  expect(classify).toHaveBeenCalledOnce();
  expect(bind).not.toHaveBeenCalled();
  expect(f.db.prepare("SELECT id FROM runs").all()).toEqual([]);
  expect(f.spawned).toEqual([]);
});

it("copies a deferred target before routing and shares only the static brief", async () => {
  const { context, classify } = routing();
  const entered = deferred();
  const release = deferred();
  classify.mockImplementation(async () => {
    entered.resolve();
    await release.promise;
    return integration();
  });
  const bind = vi.fn<BindRunLedger>(() => true);
  const f = fixture(bind, 2, context);
  const target = { ...review };
  const dispatch = f.dispatch({ pipeline: [worker, { ...automatic, ledger: target }] });
  target.stepId = "changed";
  try {
    await Promise.race([entered.promise, dispatch]);
    target.expectedRevision++;
    expect(classify.mock.calls.map(([, request]) => request.state)).toEqual([{ brief: "inspect" }]);
    expect(bind).not.toHaveBeenCalled();
    expect(f.db.prepare("SELECT id FROM runs").all()).toEqual([]);
    expect(f.spawned).toEqual([]);
  } finally {
    release.resolve();
  }
  await dispatch;
  await f.finished;
  expect(bind).toHaveBeenCalledExactlyOnceWith(f.db, expect.objectContaining({ stageId: "stage-1", runId: f.spawned[1] }), review);
  expect(f.store.get(f.spawned[1])).toMatchObject({ model: "github-copilot/gpt-6.2-sol", thinking: "high" });
});

it("settles a bound automatic stage once when its exact launch drifts", async () => {
  const { context, classify } = routing();
  const release = deferred();
  const bound: Array<{ runId: string; stageId: string; target: typeof ledger }> = [];
  const settled: string[] = [];
  const runtime: RunLedgerRuntime = {
    forDispatch() {
      const bind: BindRunLedger = (tx, run, target) => {
        expect(tx.raw.inTransaction).toBe(true);
        tx.afterCommit(() => bound.push({ runId: run.runId, stageId: run.stageId, target }));
        return true;
      };
      bind.forDeferred = () => bind;
      return bind;
    },
    settled(_sessionId, runId) { settled.push(runId); },
  };
  const f = fixture(undefined, 2, context, { runtime, spawner: () => ({
    async wait() { await release.promise; return { exitCode: 0, result: "complete" }; },
    kill() { release.resolve(); }, detach() {},
  }) });
  let firstId: string;
  let started = false;
  try {
    const { details } = await f.dispatch({ pipeline: [worker, { ...automatic, ledger }, worker] });
    started = true;
    firstId = details.firstRunId;
    expect(f.spawned).toEqual([firstId]);
    expect(bound).toEqual([]);
  } finally {
    context.modelRegistry.getAvailable = () => [];
    release.resolve();
    if (started) await f.finished;
  }

  const rows = (f.db.prepare("SELECT * FROM runs WHERE session_id = ? ORDER BY started_at, id").all(f.sessionId) as ReturnType<RunStore["listActive"]>);
  expect(rows).toHaveLength(2);
  const failed = rows.find(row => row.id !== firstId)!;
  expect(failed).toMatchObject({ status: "failed", started_at: null, model: "github-copilot/gpt-6.2-sol",
    thinking: "high", result: expect.stringMatching(/launch failed: .*exact worker assignment/i) });
  expect(bound).toEqual([{ runId: failed.id, stageId: "stage-1", target: ledger }]);
  expect(f.spawned).toEqual([firstId]);
  expect(settled.filter(id => id === failed.id)).toHaveLength(1);
  expect(settled.filter(id => id === firstId)).toHaveLength(1);
  expect(classify).toHaveBeenCalledOnce();
});

it.each([true, false])("rejects a transaction before classifier discovery with routing enabled=%s", async enabled => {
  const { context, classify, lookup } = routing();
  const f = fixture(() => true, 2, { ...context, workerPolicy: parseWorkerPolicy(enabled, 1) });
  let dispatch!: ReturnType<typeof f.dispatch>;
  f.db.transaction(() => { dispatch = f.dispatch({ chain: [automatic, { ...worker, ledger }] }); })();
  await expect(dispatch.then(() => f.finished)).rejects.toThrow(/ledger.*transaction/i);
  expect(lookup).not.toHaveBeenCalled();
  expect(classify).not.toHaveBeenCalled();
  expect(f.spawned).toEqual([]);
  expect(f.db.prepare("SELECT id FROM runs").all()).toEqual([]);
});

it("refuses a revision that went stale during routing without launching", async () => {
  const { context, classify } = routing();
  let revision = ledger.expectedRevision;
  classify.mockImplementation(async () => {
    revision++;
    return integration();
  });
  const bind = vi.fn<BindRunLedger>((_db, _run, target) => target.expectedRevision === revision);
  const f = fixture(bind, 1, context);
  await expect(f.dispatch({ ...automatic, ledger })).rejects.toThrow(/ledger/i);
  expect(classify).toHaveBeenCalledOnce();
  expect(bind).toHaveBeenCalledOnce();
  expect(f.committed).toEqual([]);
  expect(f.spawned).toEqual([]);
  expect(f.db.prepare("SELECT id FROM runs").all()).toEqual([]);
});
