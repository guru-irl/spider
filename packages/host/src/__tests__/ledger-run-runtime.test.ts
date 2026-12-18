import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { bus, GLOBAL_SCHEMA, installLedgerSchema, openDb, resolveProjectReadOnlyIn, WORKTREE_SCHEMA, type Db } from "@spider/db-core";
import { GENERATED_TRIGGERS } from "@spider/db-core/roam/generated";
import { addRoamSchema } from "@spider/db-core/roam/schema";
import { scratchDbPath } from "@spider/db-core/testutil";
import { commitChange, readWork } from "@spider/ledger";
import { registerSubagentActions, RunStore, teardownCoordinators, emitEscalation, emitLog, emitStatus } from "../../../subagents/src/index";
import { defaultSpawner } from "../../../subagents/src/spawn-default";
import { createLedgerAuthority, type LedgerHostSession } from "../ledger/authority";
import { createLedgerRunRuntime } from "../ledger/run-runtime";

vi.mock("../../../subagents/src/spawn-default", () => ({ defaultSpawner: vi.fn() }));

const machine = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const sessionId = "parent";

function fixture(managed = false) {
  const root = realpathSync(mkdtempSync(join(dirname(scratchDbPath("ledger")), "runtime-")));
  const handles: Db[] = [];
  onTestFinished(() => {
    teardownCoordinators(sessionId);
    vi.mocked(defaultSpawner).mockReset();
    vi.unstubAllEnvs();
    try { for (const db of handles.reverse()) db.close(); }
    finally { rmSync(root, { recursive: true, force: true }); }
  });
  vi.stubEnv("GIT_CEILING_DIRECTORIES", root);
  const open = (file: string) => {
    const db = openDb(file);
    handles.push(db);
    return db;
  };
  const cwd = join(root, "project");
  mkdirSync(cwd);
  const globalDb = open(join(root, "catalog.db"));
  globalDb.exec(GLOBAL_SCHEMA);
  addRoamSchema(globalDb, "global", machine);
  const project = resolveProjectReadOnlyIn(globalDb, cwd, sessionId);
  const db = open(project.dbPath);
  db.exec(WORKTREE_SCHEMA);
  addRoamSchema(db, "worktree", machine);
  for (const trigger of GENERATED_TRIGGERS.worktree) db.exec(trigger.sql);
  db.exec("CREATE INDEX idx_run_events_run_id ON run_events(run_id,id)");
  installLedgerSchema(db);
  db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES (?,1,?)").run(sessionId, machine);
  const host: LedgerHostSession = { kind: "parent", ctx: { cwd, sessionManager: { getSessionId: () => sessionId } },
    db, globalDb, admission: { kind: "ordinary", home: null, blockers: [] } };
  if (managed) {
    db.exec("UPDATE roam_meta SET store_key='worktree:example:main',capture_enabled=1");
    db.exec("INSERT INTO roam_sessions(session_id,epoch,state) VALUES ('parent',2,'active')");
    globalDb.prepare("INSERT INTO roam_workspace_maps(repo_key,workspace_id,path) VALUES ('example','main',?)").run(cwd);
    globalDb.prepare("INSERT INTO session_homes(session_id,machine_id,epoch,updated_at,state) VALUES ('parent',?,2,1,'running')").run(machine);
    const home = { sessionId, machineId: machine, epoch: 2, updatedAt: 1, moveId: null, state: "running", destination: null };
    host.admission.home = home;
  }
  const owner = createLedgerAuthority(() => host)()!.owner;
  const { id } = commitChange(db, owner, { op: "add", operationId: "add", goal: "Ship", doneWhen: "Verified",
    next: "Check", steps: ["Check", "Publish"] });
  const work = () => readWork(db, owner, id);
  const target = (step = 0) => ({ id, stepId: work().steps[step].id, expectedRevision: work().revision });
  const actionDb = open(project.dbPath);
  const turns: (() => void)[] = [];
  function activate() {
    const runtime = createLedgerRunRuntime(() => host, task => turns.push(task));
    onTestFinished(() => runtime.dispose());
    return runtime;
  }
  const runtime = activate();
  const turn = () => turns.shift()!();
  const drain = () => {
    for (let i = 0; turns.length && i < 100; i++) turn();
    expect(turns).toHaveLength(0);
  };
  const actions = new Map<string, (args: unknown, ctx: unknown) => Promise<unknown>>();
  registerSubagentActions({ registerAction: (name, fn) => actions.set(name, fn) }, {}, runtime);
  const launches: string[] = [];
  const messages: unknown[] = [];
  let notify: (() => void) | undefined;
  const delivered = (count: number) => new Promise<void>(resolve => {
    notify = () => { if (messages.length >= count) resolve(); };
    notify();
  });
  const pi = { sendMessage(message: unknown) { messages.push(message); notify?.(); } };
  const dispatch = (args: unknown) => actions.get("run")!(args,
    { sessionId, cwd, db: actionDb, globalDb, project, pi });
  vi.mocked(defaultSpawner).mockImplementation(spec => {
    const runId = spec.env.PI_SUBAGENT_RUN_ID!;
    launches.push(runId);
    return { wait: async () => ({ exitCode: 0, result: "complete" }), detach() {}, kill() {} };
  });
  const store = new RunStore(actionDb, globalDb, runtime.forDispatch(actionDb, sessionId));
  const assign = () => store.create({ sessionId, agent: "worker", name: "Builder",
    binding: { stageId: "single", target: target() } }).id;
  const facts = () => db.prepare(`SELECT actor,result,late FROM ledger_events
    WHERE phase IN ('blocker','result') ORDER BY revision`).all();
  return { db, host, actionDb, runtime, activate, dispatch, turns, turn, drain, launches, messages, delivered, store, assign, work, target, facts };
}

it("binds parallel siblings on the invocation handle and consumes persisted child outcomes at settlement", async () => {
  const f = fixture();
  const visible: string[] = [];
  vi.mocked(defaultSpawner).mockImplementation(spec => {
    const runId = spec.env.PI_SUBAGENT_RUN_ID!;
    visible.push(f.db.prepare("SELECT run_id FROM ledger_assignments WHERE run_id=?").pluck().get(runId) as string);
    return { detach() {}, kill() {}, async wait() {
      f.drain(); // Consume the running status before the child commits.
      // Another process commits the outcome without publishing to this bus.
      f.store.finish(runId, { status: "done", result: "complete" });
      f.db.prepare(`INSERT INTO run_events(run_id,session_id,ts,type,payload) VALUES (?, ?, 1, 'status', ?)`)
        .run(runId, sessionId, JSON.stringify({ status: "done" }));
      return { exitCode: 0 };
    } };
  });
  await f.dispatch({ tasks: [0, 1].map(i => ({ agent: "worker", name: `Builder ${i}`, task: "verify", ledger: f.target(i) })) });
  expect(visible).toEqual([expect.any(String), expect.any(String)]);
  await f.delivered(2);
  expect(f.messages).toHaveLength(2);
  f.drain();
  expect(f.facts()).toEqual([0, 1].map(i => ({ actor: `Builder ${i}`, result: "done", late: 0 })));
  expect(f.work().steps.map(s => s.disposition)).toEqual(["pending", "pending"]);
});

it("rolls back when admission changes inside the queued insert, without disabling ordinary runs", async () => {
  const f = fixture();
  f.actionDb.raw.function("retire", () => { f.host.admission.kind = "control-only"; return 1; });
  f.actionDb.exec("CREATE TEMP TRIGGER retire AFTER INSERT ON runs BEGIN SELECT retire(); END");
  await expect(f.dispatch({ task: "verify", ledger: f.target() })).rejects.toThrow(/author/i);
  expect(f.db.prepare("SELECT id FROM runs").all()).toEqual([]);
  expect(f.work().revision).toBe(1);
  expect(f.launches).toEqual([]);
  await f.dispatch({ task: "ordinary" });
  await f.delivered(1);
  expect(f.messages).toHaveLength(1);
  f.drain();
  expect(f.facts()).toEqual([]);
});

it("treats delivery as a wakeup and never trusts a bus claim or a retired activation", () => {
  const f = fixture();
  const runId = f.assign();
  const event = { sessionId, runId, severity: "blocked" as const, summary: "wait" };
  bus.emit({ ...event, type: "escalation", ts: 1, payload: { severity: "blocked" } });
  f.drain();
  expect(f.facts()).toEqual([]);
  emitEscalation(f.db, event);
  f.drain();
  expect(f.facts()).toEqual([{ actor: "Builder", result: "blocked", late: 0 }]);
  emitEscalation(f.db, event);
  f.runtime.dispose();
  f.drain();
  expect(f.facts()).toHaveLength(1);
  expect(f.assign).toThrow(/author/i);
});

it("resumes a bounded page past noise, stops on loss of authority and recovers after restart", () => {
  const f = fixture();
  const runId = f.assign();
  for (let i = 0; i < 40; i++) emitLog(f.db, { sessionId, runId });
  f.store.finish(runId, { status: "done" });
  emitStatus(f.db, { sessionId, runId, status: "done" });
  f.turn();
  expect(f.facts()).toEqual([]);
  expect(f.turns).toHaveLength(1);
  f.host.admission.kind = "control-only";
  f.drain();
  expect(f.facts()).toEqual([]);
  f.runtime.dispose();
  f.host.admission.kind = "ordinary";
  const next = f.activate();
  next.recover();
  for (let i = 0; i < 8; i++) { next.recover(); f.turn(); }
  f.drain();
  expect(f.facts()).toEqual([{ actor: "Builder", result: "done", late: 0 }]);
  emitEscalation(f.db, { sessionId, runId, severity: "blocked", summary: "late append" });
  f.turn();
  expect(f.facts()).toHaveLength(2);
});

it("recovers already delivered and superseded runs beyond the first assignment page exactly once", () => {
  const f = fixture();
  const ids = Array.from({ length: 21 }, () => f.assign());
  f.runtime.dispose();
  for (const runId of ids) {
    f.store.finish(runId, { status: "done" });
    emitStatus(f.db, { sessionId, runId, status: "done" });
    f.db.prepare(`INSERT INTO run_events(run_id,session_id,ts,type) VALUES (?, ?, 1, 'completion_delivered')`).run(runId, sessionId);
  }
  const next = f.activate();
  next.recover();
  f.turn();
  expect(f.facts().length).toBeLessThan(ids.length);
  f.drain();
  next.recover();
  f.drain();
  expect(f.facts()).toHaveLength(ids.length);
  expect(f.facts().filter(row => (row as { late: number }).late)).toHaveLength(20);
  expect(f.messages).toHaveLength(0);
});

it("refuses to bind a previously committed queued run outside the insert transaction", () => {
  const f = fixture();
  const runId = f.store.create({ sessionId, agent: "worker" }).id;
  const bind = f.runtime.forDispatch(f.actionDb, sessionId);
  expect(bind(f.actionDb, { sessionId, runId, stageId: "single", workerName: "worker" }, f.target())).toBe(false);
  expect(f.work().revision).toBe(1);
});

it("checks the original grant again before committing a binding", async () => {
  const f = fixture();
  f.actionDb.raw.function("retire", () => { f.host.admission.kind = "control-only"; return 1; });
  f.actionDb.exec("CREATE TEMP TRIGGER retire AFTER INSERT ON ledger_assignments BEGIN SELECT retire(); END");
  await expect(f.dispatch({ task: "verify", ledger: f.target() })).rejects.toThrow(/author/i);
  expect(f.db.prepare("SELECT id FROM runs").all()).toEqual([]);
  expect(f.work().revision).toBe(1);
  expect(f.launches).toEqual([]);
});

it("rolls back a whole result page if admission is lost before commit, then retries on recovery", () => {
  const f = fixture();
  const runId = f.assign();
  f.db.raw.function("retire", () => { f.host.admission.kind = "control-only"; return 1; });
  f.db.exec("CREATE TEMP TRIGGER retire AFTER INSERT ON ledger_events BEGIN SELECT retire(); END");
  emitEscalation(f.db, { sessionId, runId, severity: "blocked", summary: "waiting" });
  f.drain();
  expect(f.host.admission.kind).toBe("control-only");
  expect(f.facts()).toEqual([]);
  f.db.exec("DROP TRIGGER temp.retire");
  f.host.admission.kind = "ordinary";
  f.runtime.recover();
  f.drain();
  expect(f.facts()).toEqual([{ actor: "Builder", result: "blocked", late: 0 }]);
});

it("pins deferred binders to their own invocation, not the most recent connection", () => {
  const f = fixture();
  const other = new RunStore(f.db, undefined, f.runtime.forDispatch(f.db, sessionId));
  const first = f.assign();
  const second = other.create({ sessionId, agent: "worker", binding: { stageId: "step-2", target: f.target(1) } });
  expect(f.db.prepare("SELECT run_id FROM ledger_assignments ORDER BY stage_id").pluck().all()).toEqual([first, second.id]);
  f.host.db = f.actionDb;
  expect(f.assign).toThrow(/author/i);
  expect(() => f.runtime.forDispatch(f.actionDb, "foreign")).toThrow(/author/i);
});

it("reconsiders an early durable outcome when only completion delivery reaches the bus", () => {
  const f = fixture();
  const runId = f.assign();
  emitStatus(f.db, { sessionId, runId, status: "done" });
  f.drain();
  expect(f.facts()).toEqual([]);
  f.store.finish(runId, { status: "done" });
  bus.emit({ sessionId, runId, ts: 1, type: "completion_delivered", payload: { status: "failed" } });
  f.drain();
  expect(f.facts()).toEqual([{ actor: "Builder", result: "done", late: 0 }]);
});

it("rejects the old global home even while the local epoch remains active, then recovers at the new epoch", () => {
  const f = fixture(true);
  const runId = f.assign();
  emitEscalation(f.db, { sessionId, runId, severity: "blocked", summary: "waiting" });
  f.host.globalDb.exec("UPDATE session_homes SET epoch=3");
  f.drain();
  expect(f.facts()).toEqual([]);
  expect(f.assign).toThrow(/author/i);
  f.db.exec("UPDATE roam_sessions SET epoch=3");
  f.host.admission.home!.epoch = 3;
  f.runtime.recover();
  f.drain();
  expect(f.facts()).toEqual([{ actor: "Builder", result: "blocked", late: 0 }]);
});

it("honors recovery requested during a sweep when an earlier run just received imported events", () => {
  const f = fixture();
  const ids = Array.from({ length: 21 }, () => f.assign());
  for (const runId of ids) f.store.finish(runId, { status: "done" });
  f.runtime.recover();
  f.turn();
  f.turn();
  // Import does not publish on the local bus. Some runs have already been visited.
  f.db.exec(`INSERT INTO run_events(run_id,session_id,ts,type,payload)
    SELECT id,session_id,1,'status','{"status":"done"}' FROM runs`);
  f.runtime.recover();
  f.drain();
  expect(f.facts()).toHaveLength(ids.length);
});
