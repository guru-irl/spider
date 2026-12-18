import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { openDbAt } from "@spider/db-core";
import { expect, it, onTestFinished } from "vitest";
import { makeRunHandler } from "../actions/run";
import { teardownCoordinators } from "../coordinators";
import { RunStore, type BindRunLedger } from "../run-store";
import { testScratchPath } from "./helpers/testutil";

const ledger = { id: "work", stepId: "build", expectedRevision: 2 };
const review = { id: "other", stepId: "verify", expectedRevision: 4 };
const worker = { agent: "worker", task: "compile", name: "builder", profile: "complex" };

function fixture(bindLedger?: BindRunLedger, expected = 1) {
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
    bindLedger: bindLedger && ((tx, run, target) => {
      tx.afterCommit(() => committed.push(run.runId));
      return bindLedger(tx, run, target);
    }),
    spawner(spec) {
      const id = spec.env.PI_SUBAGENT_RUN_ID!;
      spawned.push(id);
      beforeSpawn.push(committed.includes(id));
      return { wait: async () => ({ exitCode: 0, result: "complete" }), detach() {}, kill() {} };
    },
  });
  const dispatch = (args: unknown) => handler(args, {
    db, sessionId, cwd, project: { dbPath }, modelDefaults: { worker_complex: "provider/large" },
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
