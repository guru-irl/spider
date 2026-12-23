import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { installLedgerSchema, openDb, WORKTREE_SCHEMA, type Db } from "@spider/db-core";
import { GENERATED_TRIGGERS } from "@spider/db-core/roam/generated";
import { addRoamSchema } from "@spider/db-core/roam/schema";
import { scratchDbPath } from "@spider/db-core/testutil";
import { commitChange, readWork, type Owner } from "@spider/ledger";
import { makeRunHandler } from "../../../subagents/src/actions/run";
import { teardownCoordinators } from "../../../subagents/src/coordinators";
import { emitEscalation, emitLog, emitStatus } from "../../../subagents/src/run-events";
import { RunStore, type RunLedgerBinding } from "../../../subagents/src/run-store";
import { createLedgerAssignments } from "../ledger/assignments";

const owner: Owner = { project: "worktree:example:main", sessionId: "parent" };
const worker = { sessionId: owner.sessionId, agent: "worker", name: "Builder" };

function fixture() {
  const root = mkdtempSync(join(dirname(scratchDbPath("ledger")), "host-"));
  let handle: Db | undefined;
  onTestFinished(() => {
    try { handle?.close(); } finally { rmSync(root, { recursive: true, force: true }); }
  });
  const db = handle = openDb(join(root, "fixture.db"));
  db.exec(WORKTREE_SCHEMA);
  addRoamSchema(db, "worktree", "local");
  for (const trigger of GENERATED_TRIGGERS.worktree) db.exec(trigger.sql);
  db.exec(`CREATE INDEX idx_run_events_run_id ON run_events(run_id,id);
    INSERT INTO sessions(id,started_at) VALUES ('parent',1),('other',1)`);
  db.prepare("UPDATE roam_meta SET store_key=?").run(owner.project);
  installLedgerSchema(db);
  const { id } = commitChange(db, owner, { op: "add", operationId: "add", goal: "Ship", doneWhen: "Verified",
    next: "Check", steps: ["Verify", "Publish"] });
  const work = () => readWork(db, owner, id);
  const target = { id, stepId: work().steps[0].id, expectedRevision: 1 };
  const binding: RunLedgerBinding = { stageId: "parallel-0", target };
  const scope: { current?: { db: Db; owner: Owner; assertCanWrite?(): void } } = { current: { db, owner } };
  const port = createLedgerAssignments(() => scope.current);
  const store = new RunStore(db, undefined, port.bindLedger);
  const assign = () => store.create({ ...worker, binding }).id;
  const facts = () => db.prepare(`SELECT actor,result,late,source_event_id AS source FROM ledger_events
    WHERE phase IN ('blocker','result') ORDER BY revision`).all();
  return { root, db, work, target, binding, scope, port, store, assign, facts };
}

it("rolls back queued assignments without current authority for this database and session", () => {
  const f = fixture();
  const other = fixture();
  f.scope.current = undefined;
  expect(f.assign).toThrow(/authorized/i);
  f.scope.current = other.scope.current;
  expect(f.assign).toThrow(/authorized/i);
  f.scope.current = { db: f.db, owner };
  expect(() => f.store.create({ ...worker, sessionId: "other", binding: f.binding })).toThrow(/authorized/i);
  expect(f.db.prepare("SELECT id FROM runs").all()).toEqual([]);
  expect(f.work().revision).toBe(1);
  expect(f.store.create(worker).id).toBeTruthy();
});

it("rejects a repeated revision even on a different step and retains one late result after replacement", () => {
  const f = fixture();
  const first = f.assign();
  expect(f.assign).toThrow(/changed/i);
  const next = { ...f.target, stepId: f.work().steps[1].id };
  expect(() => f.store.create({ ...worker, binding: { stageId: "parallel-1", target: next } })).toThrow(/changed/i);
  expect(f.db.prepare("SELECT id FROM runs").all()).toEqual([{ id: first }]);
  const replacement = f.store.create({ ...worker, name: "Verifier", binding: { stageId: "step-2",
    target: { ...f.target, expectedRevision: 2 } } });
  const consume = f.port.resultsFor(f.db, first);
  expect(f.store.cancel(first)).toBe(true);
  consume();
  consume();
  f.port.resultsFor(f.db, first)();
  const { uuid } = f.db.prepare("SELECT uuid FROM run_events WHERE run_id=?").get(first) as { uuid: string };
  expect(f.facts()).toEqual([{ source: `run-event:${uuid}`, actor: "Builder", result: "cancelled", late: 1 }]);
  expect(f.db.prepare(`SELECT run_id,stage_id,generation FROM ledger_assignments WHERE ended_at IS NULL`).all())
    .toEqual([{ run_id: replacement.id, stage_id: "step-2", generation: 2 }]);
  expect(f.work()).toMatchObject({ revision: 4, state: "next" });
  expect(f.work().steps[0].disposition).toBe("pending");
});

it("rechecks the owner, database and activation before consuming a delayed terminal event", () => {
  const f = fixture();
  const runId = f.assign();
  const consume = f.port.resultsFor(f.db, runId);
  f.store.cancel(runId);
  f.scope.current = undefined;
  expect(consume()).toBeUndefined();
  f.scope.current = fixture().scope.current;
  expect(consume()).toBeUndefined();
  f.scope.current = { db: f.db, owner: { ...owner, sessionId: "other" } };
  expect(consume()).toBeUndefined();
  expect(f.facts()).toEqual([]);
  f.scope.current = { db: f.db, owner };
  commitChange(f.db, owner, { op: "abandon", operationId: "stop", id: f.target.id, expectedRevision: 2, reason: "Retired" });
  consume();
  expect(f.facts()).toMatchObject([{ result: "cancelled", late: 1 }]);
  expect(f.work().state).toBe("abandoned");
});

it("rejects a delayed result after a new activation for the same owner", () => {
  const f = fixture();
  const runId = f.assign();
  let active = true;
  f.scope.current = { db: f.db, owner, assertCanWrite() { if (!active) throw Error("retired activation"); } };
  const consume = f.port.resultsFor(f.db, runId);
  f.store.cancel(runId);
  active = false;
  f.scope.current = { db: f.db, owner, assertCanWrite() {} };
  expect(consume).toThrow(/retired activation/);
  expect(f.facts()).toEqual([]);
});

it("projects only durable blockers and matching outcomes, never a transcript or claimed identity", () => {
  const f = fixture();
  const runId = f.assign();
  const event = { sessionId: owner.sessionId, runId, summary: "private transcript" };
  const unbound = f.store.create(worker);
  f.store.cancel(unbound.id);
  expect(f.port.resultsFor(f.db, unbound.id)()).toBeUndefined();
  emitEscalation(f.db, { ...event, severity: "warning" });
  emitEscalation(f.db, { ...event, sessionId: "other", severity: "blocked" });
  emitEscalation(f.db, { ...event, severity: "blocked", payload: { actor: "other", stepId: "other", link: "private" } });
  emitStatus(f.db, { ...event, status: "waiting", wait: { severity: "question", waitId: "why" } });
  emitStatus(f.db, { ...event, status: "failed" });
  f.store.finish(runId, { status: "done", result: "private transcript" });
  emitStatus(f.db, { ...event, status: "done" });
  f.port.resultsFor(f.db, runId)();
  expect(f.facts()).toMatchObject(["blocked", "blocked", "done"].map(result => ({ actor: "Builder", result, late: 0 })));
  expect(JSON.stringify(f.db.prepare("SELECT * FROM ledger_events").all())).not.toContain("private");
  expect(f.work().steps[0].disposition).toBe("pending");
});

it("advances by bounded raw pages through noise and catches a late append without rereading the prefix", () => {
  const f = fixture();
  const runId = f.assign();
  const consume = f.port.resultsFor(f.db, runId);
  const event = { runId, sessionId: owner.sessionId, summary: "noise" };
  for (let i = 0; i < 20; i++) emitLog(f.db, event);
  emitEscalation(f.db, { ...event, severity: "question" });
  expect(consume()).toEqual({ scanned: 20, more: true });
  expect(f.facts()).toEqual([]);
  expect(consume()).toEqual({ scanned: 1, more: false });
  expect(consume()).toEqual({ scanned: 0, more: false });
  f.store.cancel(runId);
  expect(consume()).toEqual({ scanned: 1, more: false });
  expect(f.facts()).toMatchObject([{ result: "blocked" }, { result: "cancelled" }]);
});

it("reconsiders an early terminal event once the run state catches up", () => {
  const f = fixture();
  const runId = f.assign();
  const consume = f.port.resultsFor(f.db, runId);
  emitStatus(f.db, { runId, sessionId: owner.sessionId, status: "done" });
  consume();
  expect(f.facts()).toEqual([]);
  expect(consume()).toEqual({ scanned: 0, more: false });
  f.store.finish(runId, { status: "done" });
  consume();
  expect(f.facts()).toMatchObject([{ result: "done" }]);
  expect(consume()).toEqual({ scanned: 0, more: false });
});

it("does not advance past a rolled back page", () => {
  const f = fixture();
  const runId = f.assign();
  const consume = f.port.resultsFor(f.db, runId);
  f.store.cancel(runId);
  f.db.exec(`CREATE TRIGGER reject_fact BEFORE INSERT ON ledger_references BEGIN SELECT RAISE(ABORT,'unavailable'); END`);
  expect(consume).toThrow(/unavailable/);
  expect(f.work().revision).toBe(2);
  f.db.exec("DROP TRIGGER reject_fact");
  consume();
  expect(f.facts()).toMatchObject([{ result: "cancelled" }]);
});

it("does not skip a new UUID when a failed wait notification frees the last local row ID", () => {
  const f = fixture();
  const runId = f.assign();
  const consume = f.port.resultsFor(f.db, runId);
  f.db.prepare(`INSERT INTO run_events(run_id,session_id,ts,type) VALUES (?, ?, 1, 'waiting_notice_delivered')`)
    .run(runId, owner.sessionId);
  consume();
  f.db.exec("DELETE FROM run_events WHERE type='waiting_notice_delivered'");
  f.store.cancel(runId);
  consume();
  expect(f.facts()).toMatchObject([{ result: "cancelled" }]);
});

function parallelFixture() {
  const f = fixture();
  onTestFinished(() => teardownCoordinators(owner.sessionId));
  const spawned: string[] = [];
  let afterFirst: (() => void) | undefined;
  const handler = makeRunHandler({
    bindLedger: f.port.bindLedger,
    spawner(spec) {
      spawned.push(spec.env.PI_SUBAGENT_RUN_ID!);
      if (spawned.length === 1) afterFirst?.();
      return { wait: async () => ({ exitCode: 0, result: "complete" }), detach() {}, kill() {} };
    },
  });
  const dispatch = async (tasks: unknown[], onFirst?: () => void) => {
    afterFirst = onFirst;
    const before = spawned.length;
    let completed = 0;
    let finish!: () => void;
    const finished = new Promise<void>(resolve => { finish = resolve; });
    try {
      return await handler({ tasks }, {
        db: f.db, sessionId: owner.sessionId, cwd: f.root, project: { dbPath: join(f.root, "fixture.db") },
        pi: { sendMessage() { if (++completed === spawned.length - before) finish(); } },
      });
    } finally {
      if (spawned.length > before) await finished;
    }
  };
  const first = { agent: "worker", task: "verify", ledger: f.target };
  const second = { agent: "worker", task: "publish", ledger: { ...f.target, stepId: f.work().steps[1].id } };
  return { ...f, spawned, dispatch, first, second };
}

it("starts both assigned siblings and refuses the same stale request on a separate call", async () => {
  const f = parallelFixture();
  const tasks = [f.first, f.second];
  await expect(f.dispatch(tasks)).resolves.toMatchObject({ details: { runs: [expect.anything(), expect.anything()] } });
  expect(f.spawned).toHaveLength(2);
  expect(f.work().revision).toBe(3);
  expect(f.second.ledger.expectedRevision).toBe(1);
  await expect(f.dispatch(tasks)).rejects.toThrow(/revision/i);
  expect(f.spawned).toHaveLength(2);
});

it("binds distinct parallel steps from one observation without counting unassigned launches", async () => {
  const f = parallelFixture();
  const other = commitChange(f.db, owner, { op: "add", operationId: "other", goal: "Build", doneWhen: "Built",
    next: "Compile", steps: ["Compile"] });
  const compile = { agent: "worker", task: "compile", ledger: { id: other.id, expectedRevision: other.revision,
    stepId: readWork(f.db, owner, other.id).steps[0].id } };
  const { details } = await f.dispatch([f.first, { agent: "worker", task: "inspect", count: 2 }, compile, f.second]);
  expect(f.spawned).toHaveLength(5);
  expect(details.runs.map((run: { id: string }) => run.id)).toEqual(f.spawned);
  expect(f.db.prepare("SELECT run_id,stage_id,step_id FROM ledger_assignments ORDER BY stage_id").all()).toEqual([
    { run_id: f.spawned[0], stage_id: "parallel-0", step_id: f.first.ledger.stepId },
    { run_id: f.spawned[3], stage_id: "parallel-3", step_id: compile.ledger.stepId },
    { run_id: f.spawned[4], stage_id: "parallel-4", step_id: f.second.ledger.stepId },
  ]);
  expect(f.work().revision).toBe(3);
  expect(readWork(f.db, owner, other.id).revision).toBe(2);
});

for (const conflict of ["repeated step", "count expansion", "different revision"]) {
  it(`rejects a parallel ${conflict} before launching any child`, async () => {
    const f = parallelFixture();
    const invalid = conflict === "repeated step" ? f.first : conflict === "count expansion"
      ? { ...f.second, count: 2 } : { ...f.second, ledger: { ...f.second.ledger, expectedRevision: 2 } };
    await expect(f.dispatch([f.first, invalid])).rejects.toThrow(/ledger/i);
    expect(f.spawned).toEqual([]);
    expect(f.db.prepare("SELECT id FROM runs").all()).toEqual([]);
    expect(f.work().revision).toBe(1);
  });
}

it("does not advance a sibling past an intervening parent checkpoint", async () => {
  const f = parallelFixture();
  await expect(f.dispatch([f.first, f.second], () => {
    commitChange(f.db, owner, { op: "record", id: f.target.id, operationId: "checkpoint", expectedRevision: 2, checkpoint: "Changed" });
  })).rejects.toThrow(/revision/i);
  expect(f.work()).toMatchObject({ revision: 3, checkpoint: "Changed" });
  expect(f.spawned).toHaveLength(1);
  expect(f.db.prepare("SELECT id FROM runs").all()).toEqual([{ id: f.spawned[0] }]);
});

it("does not carry a parallel observation into a new activation", async () => {
  const f = parallelFixture();
  let active = true;
  f.scope.current = { db: f.db, owner, assertCanWrite() { if (!active) throw Error("retired activation"); } };
  await expect(f.dispatch([f.first, f.second], () => {
    active = false;
    f.scope.current = { db: f.db, owner, assertCanWrite() {} };
  })).rejects.toThrow(/retired|authorized/i);
  expect(readWork(f.db, owner, f.target.id).revision).toBe(2);
  expect(f.spawned).toHaveLength(1);
});
