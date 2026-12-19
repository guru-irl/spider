import { installLedgerDb } from "./fixtures/ledger-db";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { appendRunEvent, openDb, type Db } from "@spider/db-core";
import { scratchDbPath } from "@spider/db-core/testutil";
import { commitChange, readWork, type Owner } from "@spider/ledger";
import { makeRunHandler } from "../../../subagents/src/actions/run";
import { trackChain, type SessionCoordinators } from "../../../subagents/src/coordinators";
import { RunEventTailer } from "../../../subagents/src/event-tailer";
import { emitEscalation, emitStatus } from "../../../subagents/src/run-events";
import { RunStore, type RunRow } from "../../../subagents/src/run-store";
import type { Runner, RunOpts } from "../../../subagents/src/runner";
import { createLedgerAssignments } from "../ledger/assignments";

// Only the run store and stage coordinators execute. Never load a worker or adoption adapter.
vi.mock("../../../subagents/src/runner", () => ({}));
vi.mock("../../../subagents/src/spawn-default", () => ({ defaultSpawner: () => { throw Error("Unexpected spawn"); } }));
vi.mock("../../../subagents/src/durable-adoption", () => ({}));
vi.mock("../../../subagents/src/coordinators", () => ({ trackChain: vi.fn() }));
vi.mock("../../../subagents/src/child-registry", () => ({
  CHAIN_STEPS_QUERY: "SELECT payload FROM run_events WHERE run_id=? AND type='chain_steps' ORDER BY id DESC LIMIT 1",
}));

const owner: Owner = { project: "worktree:example:main", sessionId: "parent", home: "native" };
const { sessionId } = owner;

function fixture({ projectResults = true, otherWorker = false, notify = true } = {}) {
  const cwd = mkdtempSync(join(dirname(scratchDbPath("ledger")), "deferred-"));
  let handle: Db | undefined;
  const pipelines: SessionCoordinators["pipelines"] = [];
  onTestFinished(() => {
    for (const pipeline of [...pipelines]) pipeline.dispose();
    vi.mocked(trackChain).mockReset();
    try { handle?.close(); } finally { rmSync(cwd, { recursive: true, force: true }); }
  });
  const db = handle = openDb(join(cwd, "fixture.db"));
  installLedgerDb(db, "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
  db.exec("INSERT INTO sessions(id,started_at) VALUES ('parent',1)");
  db.prepare("UPDATE roam_meta SET store_key=?").run(owner.project);
  const { id } = commitChange(db, owner, { op: "add", operationId: "add", goal: "Ship", doneWhen: "Verified",
    next: "Build", steps: otherWorker ? ["Build", "Verify", "Other"] : ["Build", "Verify"] });
  const work = () => readWork(db, owner, id);
  const other = otherWorker && new RunStore(db, undefined, createLedgerAssignments(() => ({ db, owner })).bindLedger)
    .create({ sessionId, agent: "worker", name: "Other", binding: { stageId: "single",
      target: { id, stepId: work().steps[2].id, expectedRevision: 1 } } });
  const expectedRevision = work().revision;
  const stages = work().steps.slice(0, 2).map(step => ({ agent: "worker", name: step.requiredResult, task: step.requiredResult,
    ledger: { id, stepId: step.id, expectedRevision } }));
  let live = true;
  const port = createLedgerAssignments(() => live ? { db, owner } : undefined);
  const notices: { content: string; details: { chain?: { outcome: string } } }[] = [];
  const started: RunRow[] = [];
  let finishFirst!: () => RunRow;
  let release!: (row: RunRow) => void;
  const first = new Promise<RunRow>(resolve => { release = resolve; });
  const drained = new Promise<void>(resolve => { vi.mocked(trackChain).mockReturnValue(() => resolve()); });
  const dispatch = makeRunHandler({
    ledger: { forDispatch: () => port.bindLedger, settled() {} },
    getCoordinators: () => ({ pipelines, children: new Map(), tailer: new RunEventTailer(db) }),
    makeRunner(_db, _session, _cwd, { store, onComplete }: {
      store: RunStore; onComplete(row: RunRow, status: "done", result: string): void;
    }): Pick<Runner, "runAsync" | "runForeground"> {
      function start(opts: RunOpts) {
        const { id: runId } = store.create({ ...opts, sessionId });
        if (opts.remainingSteps) appendRunEvent(db, { sessionId, runId, ts: 1, type: "chain_steps",
          payload: { remainingNames: opts.remainingSteps, stopOnFailure: true } });
        store.start(runId);
        const row = store.get(runId)!;
        started.push(row);
        if (started.length === 1) finishFirst = () => {
          // Result projection can run before the pipeline receives the committed status.
          db.transaction(() => {
            store.finish(runId, { status: "done", result: "built" });
            emitStatus(db, { sessionId, runId, status: "done" });
            if (projectResults) {
              port.resultsFor(db, runId)();
              port.resultsFor(db, runId)();
            }
          })();
          const done = store.get(runId)!;
          if (notify) onComplete(done, "done", "built");
          return done;
        };
        return row;
      }
      return {
        runAsync: start,
        async runForeground(opts, onStarted) {
          const row = start(opts);
          onStarted?.(row);
          if (started.length === 1) return first;
          store.finish(row.id, { status: "done", result: "verified" });
          const done = store.get(row.id)!;
          onComplete(done, "done", "verified");
          return done;
        },
      };
    },
  });
  const ctx = { db, cwd, sessionId, runScratchProject: { storage: "native", stateRoot: cwd },
    pi: { sendMessage: (notice: typeof notices[number]) => notices.push(notice) } };
  return { db, other, stages, started, work, notices, port, pipelines, revoke: () => { live = false; },
    dispatch: (mode: string) => dispatch({ [mode]: stages }, ctx),
    async finish(mode: string) { release(finishFirst()); if (mode === "chain") await drained; } };
}

it("uses a v15 worktree without retired todo storage", () => {
  const { db } = fixture();
  expect({
    version: db.pragma("user_version"),
    retired: db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name IN ('todos','todos_fts') ORDER BY name").all(),
  }).toEqual({ version: 15, retired: [] });
});

it("keeps a refusal on the prior chain row even without a completion callback", async () => {
  const f = fixture({ notify: false });
  await f.dispatch("chain");
  f.revoke();
  await f.finish("chain");
  expect(f.notices).toEqual([]);
  expect(f.db.prepare("SELECT run_id,summary FROM run_events WHERE type='warning'").all()).toEqual([
    { run_id: f.started[0].id, summary: expect.stringMatching(/step 2 did not start.*ledger/i) },
  ]);
});

for (const mode of ["chain", "pipeline"]) {
  it(`${mode} binds step two over its committed assignment, blocker and replayed result`, async () => {
    const f = fixture();
    await f.dispatch(mode);
    const runId = f.started[0].id;
    emitEscalation(f.db, { sessionId, runId, severity: "question", summary: "Check" });
    f.port.resultsFor(f.db, runId)();
    await f.finish(mode);
    expect(f.started.map(row => row.name)).toEqual(["Build", "Verify"]);
    expect(f.db.prepare("SELECT run_id, step_id, stage_id FROM ledger_assignments ORDER BY rowid").all()).toEqual(
      f.started.map((row, i) => ({ run_id: row.id, step_id: f.stages[i].ledger.stepId,
        stage_id: mode === "chain" ? `step-${i + 1}` : `stage-${i}` })));
    expect(f.notices.map(notice => notice.details.chain?.outcome)).toEqual(mode === "chain" ? ["running", "complete"] : [undefined]);
    expect(f.work().revision).toBe(5);
    expect(f.work().steps.map(step => step.disposition)).toEqual(["pending", "pending"]);
  });

  it(`${mode} can bind before result projection without inventing a result`, async () => {
    const f = fixture({ projectResults: false });
    await f.dispatch(mode);
    await f.finish(mode);
    expect(f.started.map(row => row.name)).toEqual(["Build", "Verify"]);
    expect(f.work().revision).toBe(3);
  });

  it(`${mode} rejects inconsistent observations before the first assignment`, async () => {
    const f = fixture();
    f.stages[1].ledger.expectedRevision = 3;
    await expect(f.dispatch(mode)).rejects.toThrow(/revision/i);
    expect(f.started).toEqual([]);
  });

  for (const change of ["checkpoint", "replacement", "revocation", "another worker result"]) {
    it(`${mode} reports the unstarted stage after ${change} without a new run or handoff`, async () => {
      const f = fixture({ otherWorker: change === "another worker result" });
      await f.dispatch(mode);
      if (f.other) {
        expect(new RunStore(f.db).cancel(f.other.id)).toBe(true);
        f.port.resultsFor(f.db, f.other.id)();
        expect(f.work().revision).toBe(4);
      }
      const { id, stepId } = f.stages[0].ledger;
      if (change === "checkpoint") commitChange(f.db, owner, { op: "record", checkpoint: "Edited", operationId: "edit", id, expectedRevision: 2 });
      if (change === "replacement") new RunStore(f.db, undefined, f.port.bindLedger).create({ sessionId, agent: "worker", name: "Other",
        binding: { stageId: "single", target: { id, stepId, expectedRevision: 2 } } });
      if (change === "revocation") f.revoke();
      await f.finish(mode);
      expect(f.started).toHaveLength(1);
      expect(f.pipelines).toHaveLength(0);
      expect(f.db.prepare("SELECT result FROM runs WHERE name!='Other'").all()).toEqual([{ result: "built" }]);
      expect(f.db.prepare("SELECT type FROM run_events WHERE type IN ('handoff','completion_delivered')").all()).toEqual([]);
      expect(f.db.prepare("SELECT run_id,summary FROM run_events WHERE type='warning'").all()).toEqual([
        { run_id: f.started[0].id, summary: expect.stringMatching(/ledger/i) },
      ]);
      expect(f.notices).toHaveLength(1);
      expect(f.notices[0].content).toMatch(/not start.*Ledger/i);
      if (mode === "chain") expect(f.notices[0].details.chain?.outcome).toBe("stopped");
    });
  }
}
