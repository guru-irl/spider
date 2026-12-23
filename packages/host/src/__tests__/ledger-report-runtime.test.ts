import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ExtensionContext, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth, type Component, type TUI } from "@earendil-works/pi-tui";
import { createReportOutbox, postStatusFile, reportCatalog } from "../reports";
import { expect, it, onTestFinished, vi } from "vitest";
import { openDb, resolveProjectReadOnlyIn, type Db } from "@spider/db-core";
import { installLedgerDb } from "./fixtures/ledger-db";
import { scratchDbPath } from "@spider/db-core/testutil";
import type { SessionId } from "../../../herdr/src/contracts.js";
import { commitChange, readWork } from "@spider/ledger";
import { createLedgerAuthority, type LedgerHostSession } from "../ledger/authority";
import { createReportRuntime, type ReportRuntime } from "../ledger/report-runtime";
import { createLedgerAssignments } from "../ledger/assignments";
import { RunStore } from "../../../subagents/src/run-store";
import { readNotifications } from "../notifications/store";
import { registerHumanLedger } from "../ledger/human";
import { DecisionSession } from "../decisions/session";
import { openDecisionStore } from "../decisions/store";
import { accentFixtureTheme } from "./fixtures/accent-theme";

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
  installLedgerDb(globalDb, machine, "global");
  const cwd = join(root, "selected");
  mkdirSync(cwd);
  const project = resolveProjectReadOnlyIn(globalDb, cwd, "parent");
  const { dbPath } = project;
  const db = openDb(dbPath);
  handles.push(db);
  installLedgerDb(db, machine);
  db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES ('parent',1,?)").run(machine);
  const host: LedgerHostSession & { admission: { kind: string; home: null; blockers: never[] } } = { kind: "parent", db, project, ctx: { cwd, sessionManager: { getSessionId: () => "parent" } },
    admission: { kind: "ordinary", home: null, blockers: [] } };
  const current = createLedgerAuthority(() => host.admission.kind === "ordinary" ? host : undefined);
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
  function activate(share?: Parameters<typeof createReportRuntime>[1]["share"], warnShareFailed?: () => void) {
    const runtime = createReportRuntime(current, { historyDbPath: dbPath, noticeAuthor: () => "Quill", signal: lifetime.signal, share, warnShareFailed,
      registry: () => fake.available ? fake : undefined, config: () => ({}), maxTurns: 12, timeoutMs: 30_000 });
    if (runtime) runtimes.push(runtime);
    return runtime;
  }
  const causes = () => db.prepare("SELECT event_id FROM ledger_report_causes ORDER BY event_id").pluck().all();
  const notices = () => readNotifications(db, "parent" as SessionId, Date.now());
  const add = () => commitChange(db, grant.owner, command);
  return { root, activate, grant, current, db, add, host, lifetime, signals, requestedIds, fake, calls, causes, notices };
}

function mountStatus(f: ReturnType<typeof fixture>, runtime: ReportRuntime, sessionId = ctx.sessionId) {
  const lifetime = new AbortController();
  const paints: string[] = [];
  const terminal = { rows: 44, columns: 100 };
  let component: Component | undefined;
  const render = () => component!.render(terminal.columns);
  const text = () => stripTerminalSequences(render().join("\n"));
  const tui = { terminal, requestRender() { if (component) paints.push(text()); } } as unknown as TUI;
  const sessionManager = { getSessionId: () => sessionId };
  const custom: ExtensionUIContext["custom"] = factory => new Promise(resolve => {
    component = factory(tui, accentFixtureTheme(), {} as never, resolve) as Component;
  });
  const context = { cwd: f.host.ctx.cwd, sessionManager, mode: "tui", hasUI: true, ui: { custom } } as unknown as ExtensionContext;
  const session = new DecisionSession(sessionId, context, { store: openDecisionStore(f.db, sessionId), close() {} }, () => true, () => {});
  const current = sessionId === ctx.sessionId ? f.current : createLedgerAuthority(() => ({ ...f.host, ctx: context }));
  const human = registerHumanLedger({ registerCommand() {} }, current, () => session, "text", undefined,
    grant => runtime.refreshFor(grant));
  const done = human.status.open(context, lifetime.signal, { onHandle() {}, onDismiss() {} });
  onTestFinished(async () => { lifetime.abort(); await done; human.dispose(); session.close(); });
  const press = (...keys: string[]) => { for (const key of keys) component!.handleInput?.(key); return text(); };
  return { terminal, render, text, press, paints, done };
}

function holdModel(f: ReturnType<typeof fixture>) {
  let signalStarted!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { signalStarted = resolve; });
  const wait = new Promise<void>(resolve => { release = resolve; });
  f.fake.hold = async () => { signalStarted(); await wait; };
  onTestFinished(release);
  return { started, release };
}

const statusCauses = (f: ReturnType<typeof fixture>) => f.causes().filter(id => String(id).startsWith("status:"));
const esc = "\x1b";

it("refreshes the mounted briefing once across repeat presses and keeps the selected work", async () => {
  const f = fixture();
  f.add();
  const second = commitChange(f.db, f.grant.owner, { ...command, operationId: "second", goal: "Second workstream" });
  const runtime = f.activate()!;
  expect(runtime.status({ action: "status", op: "refresh" }, { ...ctx, toolCallId: "seed" }).details.requested).toBe(true);
  await runtime.drain();
  commitChange(f.db, f.grant.owner, { op: "update", id: second.id, expectedRevision: second.revision,
    operationId: "changed-goal", goal: "Check the revised workstream", reason: "Revised" });
  const p = mountStatus(f, runtime);
  const model = holdModel(f);
  expect(p.press("\x1b[B")).toMatch(/▌ ○ Second workstream/);
  expect(p.press("r")).toMatch(/Status +Report requested/);
  p.press("r");
  await model.started;
  expect(p.press("r")).toMatch(/Status +Writing a new report/);
  expect(p.text()).not.toContain("r refresh");
  expect(statusCauses(f)).toHaveLength(2); // One seed, one press.
  model.release();
  await runtime.drain();
  expect(p.paints.at(-1)).toMatch(/Status +just now[\s\S]*▌ ○ Check the revised workstream/);
  expect(f.db.prepare("SELECT count(*) FROM ledger_publications").pluck().get()).toBe(2);
});

it("returns the handler's access reason when a refresh is refused", async () => {
  const f = fixture();
  let refuse = false;
  const restricted = { ...f.grant, assertCanWrite() {
    if (refuse) throw Error("Ledger authority changed.");
    f.grant.assertCanWrite();
  } };
  const runtime = createReportRuntime(() => restricted, { historyDbPath: f.db.raw.name, noticeAuthor: () => "Quill", signal: f.lifetime.signal,
    registry: () => undefined, config: () => ({}), maxTurns: 12, timeoutMs: 30_000 })!;
  onTestFinished(() => runtime.shutdown());
  await runtime.drain();
  const port = runtime.refreshFor(restricted)!;
  refuse = true;
  const receipt = port.request();
  expect(receipt).toEqual({ kind: "failed", reason: "Status access unavailable." });
});

it("says when the report is current without adding a request", async () => {
  const f = fixture(), runtime = f.activate()!;
  f.add();
  await runtime.drain();
  const p = mountStatus(f, runtime);
  expect(p.press("r")).toMatch(/Status +Already up to date/);
  expect(p.text()).toContain(overview.text);
  expect(statusCauses(f)).toEqual([]);
});

it("shows a newly committed correction when the refresh key beats the change signal", async () => {
  const f = fixture(), runtime = f.activate()!;
  f.add();
  await runtime.drain();
  const p = mountStatus(f, runtime);
  expect(p.text()).toContain(overview.text);
  const headline = "The review moved to tomorrow.";
  // Model a complete correction arriving through the store, before the screen is notified.
  f.db.transaction(() => {
    f.db.prepare(`INSERT INTO ledger_publications SELECT 'correction',project,session_id,version+1,'test-group',
      covered_revision,published_at,?,unresolved,paused_count,publication_id FROM ledger_publications WHERE version=1`).run(headline);
    f.db.prepare("INSERT INTO ledger_report_sections(publication_id,position,section_id,payload) VALUES('correction',0,'overview',?)")
      .run(JSON.stringify({ kind: "overview", text: headline }));
  })();
  const refreshed = p.press("r");
  expect(refreshed).toContain("Already up to date");
  expect(refreshed).toContain(headline);
  expect(statusCauses(f)).toEqual([]);
});

it("shows a report started elsewhere, leaves earlier reports open, and does not cancel on close", async () => {
  const f = fixture(), runtime = f.activate()!;
  f.add();
  await runtime.drain();
  const p = mountStatus(f, runtime);
  const model = holdModel(f);
  commitChange(f.db, f.grant.owner, { ...command, operationId: "other-work", goal: "Work added during the report" });
  await model.started;
  expect(p.paints.at(-1)).toMatch(/Status +Writing a new report/);
  expect(p.press("r")).not.toContain("r refresh");
  expect(p.press("h", "\r", "r")).toContain("earlier report");
  expect(p.text()).not.toMatch(/Writing a new report|r refresh|Work added during the report/);
  model.release();
  await runtime.drain();
  expect(p.text()).not.toContain("Work added during the report");
  expect(p.press(esc, esc)).toContain("Work added during the report");
  const last = holdModel(f);
  commitChange(f.db, f.grant.owner, { ...command, operationId: "close", goal: "Work survives closing" });
  await last.started;
  p.press(esc);
  await p.done;
  last.release();
  await runtime.drain();
  expect(statusCauses(f)).toEqual([]);
  expect(f.db.prepare("SELECT count(*) FROM ledger_publications").pluck().get()).toBe(3);
});

it("shows a plain failure reason and allows another press to publish", async () => {
  const f = fixture();
  f.add();
  const runtime = f.activate()!;
  f.fake.available = false;
  const p = mountStatus(f, runtime);
  expect(p.press("r")).toContain("Report requested");
  await runtime.drain();
  expect(p.paints.at(-1)).toMatch(/Status[\s\S]*Couldn't write the report[\s\S]*No report model is available/);
  expect(p.text()).toContain("r refresh");
  f.fake.available = true;
  p.press("r");
  await runtime.drain();
  expect(p.paints.at(-1)).toContain(overview.text);
  expect(statusCauses(f)).toHaveLength(2);
});

it("does not offer or send refresh for another session, even while the parent can refresh", async () => {
  const f = fixture(), runtime = f.activate()!;
  f.db.exec("INSERT INTO sessions(id,started_at,origin_machine) SELECT 'other',1,origin_machine FROM sessions WHERE id='parent'");
  const other = mountStatus(f, runtime, "other");
  expect(other.press("r")).toContain("No published report");
  expect(other.text()).not.toContain("r refresh");
  expect(statusCauses(f)).toEqual([]);
  const parent = mountStatus(f, runtime);
  expect(parent.text()).toContain("r refresh");
});

it("clears the briefing on access loss during a write, before any read notification", async () => {
  const f = fixture(), runtime = f.activate()!;
  f.add();
  await runtime.drain();
  const p = mountStatus(f, runtime);
  const model = holdModel(f);
  commitChange(f.db, f.grant.owner, { ...command, operationId: "revoked", goal: "Private work" });
  await model.started;
  expect(p.text()).toMatch(/Status +Writing a new report/);
  f.host.admission.kind = "held";
  const revoked = p.text();
  expect(revoked).toContain("Status unavailable");
  expect(revoked).not.toMatch(/Private work|Waiting for review|Writing a new report|r refresh/);
  expect(p.press("r")).toContain("Status unavailable");
  expect(statusCauses(f)).toEqual([]);
  model.release();
  await runtime.drain();
  expect(p.text()).not.toContain(overview.text);
});

it("keeps refresh in the two-line footer on narrow screens", async () => {
  const f = fixture(), runtime = f.activate()!;
  f.add();
  await runtime.drain();
  const p = mountStatus(f, runtime);
  for (const rows of [12, 24, 44]) {
    p.terminal.rows = rows;
    for (const columns of [40, 58, 78, 130]) {
      p.terminal.columns = columns;
      const lines = p.render();
      expect(lines).toHaveLength(rows);
      expect(lines.every(line => visibleWidth(line) <= columns)).toBe(true);
      const footer = stripTerminalSequences(lines.slice(-2).join("\n"));
      expect(footer).toContain("r refresh");
      expect(footer).toContain("Esc close");
      if (columns === 40) expect(footer).not.toContain("l earlier");
    }
  }
});

it.each([false, true])("exports only committed versions and retries a failed export on refresh (remote=%s)", async remote => {
  const { root, activate, db, add, notices, calls } = fixture();
  const outbox = join(root, "spider-share", "reports");
  const space = vi.fn(async () => "local");
  const catalog = reportCatalog(root, async () => {});
  let attempts = 0;
  const warn = vi.fn();
  const runtime = activate(async file => {
    attempts++;
    if (attempts === 1) throw Error("unavailable");
    await postStatusFile(file, { root, remote, space, agent: "Writer", owner: { sessionId: ctx.sessionId,
      generation: "a".repeat(32) } }, createReportOutbox(root));
  }, warn)!;
  add();
  await runtime.drain();
  expect(attempts).toBe(1);
  expect(warn).toHaveBeenCalledOnce();
  expect(notices()).toHaveLength(1);
  expect(runtime.status({ action: "status", op: "view" }, ctx).text).toContain(overview.text);
  expect(await catalog.list()).toEqual([]);
  if (remote) mkdirSync(outbox, { recursive: true, mode: 0o700 });
  for (const toolCallId of ["retry", "again"]) {
    expect(runtime.status({ action: "status", op: "refresh" }, { ...ctx, toolCallId }).details.requested).toBe(false);
    await runtime.drain();
  }
  expect(calls).toHaveLength(2);
  expect(warn).toHaveBeenCalledOnce();
  expect(db.prepare("SELECT count(*) FROM ledger_publications").pluck().get()).toBe(1);
  expect(notices()).toHaveLength(1);
  const directory = remote ? outbox : join(root, "reports");
  const ids = readdirSync(directory);
  expect(ids).toHaveLength(1);
  const text = readFileSync(join(directory, ids[0], "report.txt"), "utf8");
  expect(text).toContain(overview.text);
  expect(text).toContain("Review remains open: Ship");
  expect(text).toContain("Next: Review");
  if (remote) {
    expect(space).not.toHaveBeenCalled();
    expect(await catalog.list()).toEqual([]);
    expect(await createReportOutbox(root).readQueued(ids[0])).toMatchObject({ sessionId: ctx.sessionId, spaceId: null });
  } else expect(await catalog.list()).toMatchObject([{ id: ids[0], agent: "Writer", spaceId: "local", app: "Zed" }]);
});

it("requests inside an add, then publishes and acknowledges once after commit", async () => {
  const { activate, db, grant, calls, requestedIds, causes, notices } = fixture();
  const runtime = activate()!;
  const add = () => commitChange(db, grant.owner, command);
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
  const lease = db.prepare("SELECT lease_id FROM ledger_pending").pluck().all();
  expect(lease).toEqual([expect.any(String)]);
  if (reason === "revoke") lifetime.abort();
  else if (reason === "lost authority") {
    host.kind = "worker";
    expect(runtime.status({ action: "status", op: "view" }, ctx).isError).toBe(true);
  } else await runtime.shutdown();
  expect(signal.aborted).toBe(true);
  await runtime.drain();
  expect(runtime.status({ action: "status", op: "refresh" }, ctx).isError).toBe(true);
  expect(db.prepare("SELECT lease_id FROM ledger_pending").pluck().all()).toEqual(lease);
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
