import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import {
  GLOBAL_SCHEMA,
  installLedgerSchema,
  openDb,
  resolveProjectReadOnlyIn,
  WORKTREE_SCHEMA,
  type Db,
  installLedgerPublicationSchema,
  installLedgerReviewSchema,
  installLedgerSnapshotSchema,
} from "@spider/db-core";
import { addRoamSchema } from "@spider/db-core/roam/schema";
import { scratchDbPath } from "@spider/db-core/testutil";
import type { SessionId } from "../../../herdr/src/contracts.js";
import { commitChange, readWork, prepareAdd, commitPreparedAdd } from "@spider/ledger";
import { createLedgerAuthority, type LedgerHostSession } from "../ledger/authority";
import { createReportRuntime, type ReportRuntime } from "../ledger/report-runtime";
import { GENERATED_TRIGGERS } from "@spider/db-core/roam/generated";
import { createLedgerAssignments } from "../ledger/assignments";
import { RunStore } from "../../../subagents/src/run-store";
import { readNotifications } from "../notifications/store";

const command = { op: "add", operationId: "add", goal: "Ship", doneWhen: "Verified", next: "Review", steps: ["Verify"] } as const;
const ctx = { sessionId: "parent", toolCallId: "refresh" };
const overview = { text: "Waiting for review", unresolvedReviewCount: 0 };

function fixture() {
  const root = realpathSync(mkdtempSync(join(dirname(scratchDbPath("ledger")), "report-runtime-")));
  const handles: Db[] = [];
  const lifetime = new AbortController();
  const runtimes: ReportRuntime[] = [];
  onTestFinished(async () => {
    lifetime.abort();
    await Promise.all(runtimes.map(runtime => runtime.shutdown()));
    vi.unstubAllEnvs();
    try { for (const db of handles.reverse()) db.close(); }
    finally { rmSync(root, { recursive: true, force: true }); }
  });
  vi.stubEnv("GIT_CEILING_DIRECTORIES", root);
  vi.stubEnv("PI_SUBAGENT_CHILD", "0");
  const machine = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const globalDb = openDb(join(root, "catalog.db"));
  handles.push(globalDb);
  globalDb.exec(GLOBAL_SCHEMA);
  addRoamSchema(globalDb, "global", machine);
  const cwd = join(root, "selected");
  mkdirSync(cwd);
  const { dbPath } = resolveProjectReadOnlyIn(globalDb, cwd, "parent");
  const db = openDb(dbPath);
  handles.push(db);
  db.exec(WORKTREE_SCHEMA);
  addRoamSchema(db, "worktree", machine);
  for (const trigger of GENERATED_TRIGGERS.worktree) db.exec(trigger.sql);
  db.exec("CREATE INDEX idx_run_events_run_id ON run_events(run_id,id)");
  installLedgerSchema(db);
  installLedgerReviewSchema(db);
  installLedgerSnapshotSchema(db);
  installLedgerPublicationSchema(db);
  db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES ('parent',1,?)").run(machine);
  const host: LedgerHostSession = { kind: "parent", db, globalDb, ctx: { cwd, sessionManager: { getSessionId: () => "parent" } },
    admission: { kind: "ordinary", home: null, blockers: [] } };
  const current = createLedgerAuthority(() => host);
  const grant = current()!;
  const luna = { provider: "github-copilot", id: "gpt-6-luna", reasoning: true, input: ["text"], contextWindow: 128_000 };
  const terra = { ...luna, id: "gpt-6.1-terra" };
  const requestedIds: string[] = [];
  const calls: boolean[] = [];
  const signals: AbortSignal[] = [];
  const fake = {
    available: true,
    hold: undefined as undefined | ((signal: AbortSignal) => Promise<void>),
    catalog: [luna, terra],
    getAvailable: () => fake.catalog,
    find: (_provider: string, id: string) => fake.catalog.find(m => m.id === id),
    streamSimple(model: typeof luna, context: { messages: { content: string }[] }, options: { signal: AbortSignal }) {
      calls.push(db.raw.inTransaction);
      signals.push(options.signal);
      requestedIds.push(model.id);
      const input = JSON.parse(context.messages[0].content);
      const answer = model === luna ? { text: `Review remains open: ${input.work?.goal}` } : overview;
      return { result: async () => {
        await fake.hold?.(options.signal);
        return { role: "assistant", content: [{ type: "text", text: JSON.stringify(answer) }],
          api: "openai-completions", provider: model.provider, model: model.id, stopReason: "stop", timestamp: 1,
          usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
      } };
    },
  };
  function activate() {
    const runtime = createReportRuntime(current, { historyDbPath: dbPath, signal: lifetime.signal,
      registry: () => fake.available ? fake : undefined, config: () => ({}), maxTurns: 12, timeoutMs: 30_000 });
    if (runtime) runtimes.push(runtime);
    return runtime;
  }
  const causes = () => db.prepare("SELECT event_id FROM ledger_report_causes ORDER BY event_id").pluck().all();
  const notices = () => readNotifications(db, "parent" as SessionId, Date.now());
  const add = () => commitChange(db, grant.owner, command);
  return { activate, grant, current, db, add, host, lifetime, signals, requestedIds, fake, calls, causes, notices };
}

it("requests inside a reviewed add, then publishes and acknowledges once after commit", async () => {
  const { activate, db, grant, calls, requestedIds, causes, notices } = fixture();
  const runtime = activate()!;
  const prepared = await prepareAdd(db, grant.owner, command, { assertCanWrite: grant.assertCanWrite });
  const add = () => commitPreparedAdd(db, grant.owner, prepared);
  expect(() => db.transaction(() => {
    add();
    expect(causes()).toEqual(["parent:add"]);
    throw Error("rollback");
  })()).toThrow("rollback");
  await runtime.drain();
  expect(causes()).toEqual([]);
  expect(calls).toEqual([]);
  const work = add();
  await runtime.drain();
  expect(calls).toEqual([false, false]);
  expect(requestedIds).toEqual(["gpt-6-luna", "gpt-6.1-terra"]);
  expect(causes()).toEqual(["parent:add"]);
  expect(db.prepare("SELECT acknowledged_at FROM ledger_notice_intents").pluck().all()).toEqual([expect.any(String)]);
  expect(notices()).toMatchObject([{ message: overview.text }]);
  expect(add()).toEqual(work);
  commitChange(db, grant.owner, { ...command, operationId: "duplicate" });
  expect(runtime.status({ action: "status", op: "view" }, ctx).text).toContain(overview.text);
  await runtime.drain();
  expect(causes()).toEqual(["parent:add"]);
  expect(calls).toHaveLength(2);
});

it("leaves unavailable work dormant across activation and recovers only committed receipts", async () => {
  const { activate, db, add, fake, calls, notices, causes } = fixture();
  fake.available = false;
  const first = activate()!;
  add();
  await first.drain();
  expect(db.prepare("SELECT urgent FROM ledger_pending").pluck().all()).toEqual([0]);
  await first.shutdown();
  fake.available = true;
  const second = activate()!;
  await second.drain();
  expect(calls).toEqual([]);
  expect(first.status({ action: "status", op: "view" }, ctx).isError).toBe(true);
  db.exec("CREATE TRIGGER refuse BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT, 'offline'); END");
  const refresh = () => second.status({ action: "status", op: "refresh" }, ctx).details.requested;
  expect(refresh()).toBe(true);
  await second.drain();
  expect(refresh()).toBe(false);
  expect(notices()).toEqual([]);
  expect(db.prepare("SELECT acknowledged_at FROM ledger_notice_intents").pluck().all()).toEqual([null]);
  await second.shutdown();
  db.exec("DROP TRIGGER refuse");
  await activate()!.drain();
  expect(notices()).toHaveLength(1);
  expect(causes()).toEqual(["parent:add", "status:refresh"]);
  expect(calls).toHaveLength(2);
});

it("distinguishes material progress and state changes from repeated observations", async () => {
  const { activate, db, add, grant, causes, fake } = fixture();
  fake.available = false;
  const runtime = activate()!;
  const { id } = add();
  for (const [index, operationId] of ["start", "observation", "milestone"].entries()) {
    commitChange(db, grant.owner, { id, op: "record", operationId, expectedRevision: index + 1,
      checkpoint: operationId, milestone: operationId === "milestone" });
  }
  commitChange(db, grant.owner, { id, op: "block", operationId: "hold", expectedRevision: 4,
    reason: "Needs review", waitingFor: "Reviewer", next: "Check" });
  expect(causes()).toEqual(["parent:add", "parent:hold", "parent:milestone", "parent:start"]);
  expect(db.prepare("SELECT urgent FROM ledger_pending").pluck().all()).toEqual([1]);
  await runtime.drain();
});

it.each([false, true])("reports a durable worker outcome once unless replicated (foreign=%s)", async foreign => {
  const { activate, db, add, grant, current, causes, calls, notices } = fixture();
  const { id } = add();
  const runtime = activate()!;
  const port = createLedgerAssignments(current);
  const store = new RunStore(db, undefined, port.bindLedger);
  const work = () => readWork(db, grant.owner, id);
  const run = store.create({ sessionId: "parent", agent: "worker", name: "Builder", binding: {
    stageId: "single", target: { id, stepId: work().steps[0].id, expectedRevision: 1 } } });
  expect(store.cancel(run.id)).toBe(true);
  // A replicated event retains the local run ID but has a foreign writer.
  if (foreign) db.prepare(`INSERT INTO roam_versions
    SELECT 'run_events', uuid, 'change', 1, 0, 'remote', 'other', 0 FROM run_events WHERE run_id=?`).run(run.id);
  expect(causes()).toEqual([]);
  port.resultsFor(db, run.id)();
  expect(work().revision).toBe(3);
  await runtime.drain();
  port.resultsFor(db, run.id)();
  await runtime.drain();
  const source = db.prepare("SELECT source_event_id FROM ledger_events WHERE phase='result'").pluck().get();
  expect(causes()).toEqual(foreign ? [] : [source]);
  expect(calls).toHaveLength(foreign ? 0 : 2);
  expect(notices()).toHaveLength(foreign ? 0 : 1);
});

it("rolls back a source change if the original parent grant is gone", async () => {
  const { activate, host, db, add, causes } = fixture();
  host.kind = "worker";
  expect(activate()).toBeUndefined();
  host.kind = "parent";
  const runtime = activate()!;
  host.kind = "reporter";
  expect(add).toThrow();
  expect(db.prepare("SELECT id FROM ledger_work").all()).toEqual([]);
  expect(causes()).toEqual([]);
  expect(runtime.status({ action: "status", op: "refresh" }, ctx).isError).toBe(true);
});

it.each(["revoke", "lost authority", "shutdown"])("aborts and drains an unresponsive provider on %s", async reason => {
  const { activate, add, fake, lifetime, notices, db, host } = fixture();
  let start!: (signal: AbortSignal) => void;
  const started = new Promise<AbortSignal>(resolve => { start = resolve; });
  fake.hold = signal => new Promise(() => start(signal));
  const runtime = activate()!;
  add();
  const signal = await started;
  if (reason === "revoke") lifetime.abort();
  else if (reason === "lost authority") {
    host.kind = "worker";
    expect(runtime.status({ action: "status", op: "view" }, ctx).isError).toBe(true);
  } else await runtime.shutdown();
  expect(signal.aborted).toBe(true);
  await runtime.drain();
  expect(runtime.status({ action: "status", op: "refresh" }, ctx).isError).toBe(true);
  expect(db.prepare("SELECT lease_id FROM ledger_pending").pluck().all()).toEqual([null]);
  expect(notices()).toEqual([]);
});

it("keeps separate parents on one handle and never hands a stale binding to a new activation", async () => {
  const { activate, db, grant, add, causes, fake } = fixture();
  fake.available = false;
  const first = activate()!;
  expect(activate).toThrow();
  db.exec("INSERT INTO sessions(id,started_at,origin_machine) SELECT 'other',1,machine_id FROM roam_meta");
  commitChange(db, { ...grant.owner, sessionId: "other" }, command);
  expect(causes()).toEqual([]);
  await first.shutdown();
  const next = activate()!;
  await first.shutdown();
  add();
  await next.drain();
  expect(causes()).toEqual(["parent:add"]);
});

it("rejects a late answer after the host loses authority without an explicit abort", async () => {
  const { activate, host, add, calls, fake, notices } = fixture();
  const runtime = activate()!;
  fake.hold = async () => { host.kind = "worker"; };
  add();
  await runtime.drain();
  expect(calls).toHaveLength(1);
  expect(notices()).toEqual([]);
});

it("leaves the request unleased when Terra is missing and never starts on reactivation", async () => {
  const { activate, add, fake, db, calls, notices } = fixture();
  const terra = fake.catalog.pop()!;
  const first = activate()!;
  add();
  await first.drain();
  expect(db.prepare("SELECT lease_id FROM ledger_pending").pluck().all()).toEqual([null]);
  await first.shutdown();
  fake.catalog.push(terra);
  await activate()!.drain();
  expect(calls).toEqual([]);
  expect(notices()).toEqual([]);
});
