import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { openDb, paths, resolveProjectReadOnlyIn, type Db } from "@spider/db-core";
import { installLedgerDb } from "./fixtures/ledger-db";
import { scratchDbPath } from "@spider/db-core/testutil";
import type { SessionId } from "../../../herdr/src/contracts.js";
import { bindReportMilestones, type DraftPart, commitChange, previousRow, type Receipt } from "@spider/ledger";
import { createLedgerAuthority, type LedgerHostSession } from "../ledger/authority";
import { createReportFlow, type ReportOutcome } from "../ledger/report-flow";
import type { ReporterModel, ReporterModels } from "../ledger/reporter";
import { readNotifications } from "../notifications/store";

// The fixture is a plain directory. Only replace Git discovery, not store authority.
vi.mock(import("../../../db-core/src/native-paths"), () => ({ discoverGit: () => ({ checkedAt: 0, fingerprint: "" }) }));

const refresh = { kind: "status-request", eventId: "refresh:1" } as const;
const overview: DraftPart = { kind: "overview", text: "Waiting for review", unresolvedReviewCount: 0 };
const section = (work: Receipt): DraftPart => ({ kind: "section", id: work.id, sourceRevision: work.revision,
  text: "Review remains open", referenceIds: "all" });
const summary = (text = overview.text) => JSON.stringify({ text });
const models = (editor: ReporterModel): ReporterModels => ({ overview: editor });

function reportDiagnostics() {
  const file = join(paths.globalRoot, "logs", "ledger", "host.log");
  const size = () => statSync(file, { throwIfNoEntry: false })?.size ?? 0;
  const offset = size();
  return () => size() === offset ? [] : readFileSync(file).subarray(offset).toString().trim().split("\n")
    .map(line => JSON.parse(line));
}

function fixture(timeoutMs = 30_000, maxTurns = 12) {
  const root = realpathSync(mkdtempSync(join(dirname(scratchDbPath("ledger")), "report-flow-")));
  const handles: Db[] = [];
  const lifetime = new AbortController();
  onTestFinished(() => {
    lifetime.abort();
    vi.unstubAllEnvs();
    try { for (const db of handles.reverse()) db.close(); }
    finally { rmSync(root, { recursive: true, force: true }); }
  });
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
  const jobs: Promise<ReportOutcome>[] = [];
  const model: { resolve(): ReporterModels | undefined } = { resolve: () => undefined };
  const flow = createReportFlow(grant, {
    historyDbPath: dbPath, noticeAuthor: () => "Quill", signal: lifetime.signal, maxTurns, timeoutMs,
    skills: { "status-report": "Report", unslop: "Edit", bro: "Plain" },
    resolveModel: () => model.resolve(), track: job => jobs.push(job),
  });
  const add = () => commitChange(db, grant.owner, { op: "add", operationId: "add", goal: "Ship", doneWhen: "Verified", next: "Review" });
  const notices = () => readNotifications(db, "parent" as SessionId, Date.now());
  const pending = () => db.prepare("SELECT group_id,urgent,lease_id FROM ledger_pending").get();
  return { db, host, grant, current, flow, jobs, model, lifetime, add, notices, pending };
}

it("groups committed causes on the store request and delivers just one local occurrence", async () => {
  const { db, flow, jobs, model, add, notices, pending } = fixture();
  const calls: boolean[] = [];
  const group = db.transaction(() => {
    add();
    const id = db.prepare("SELECT group_id FROM ledger_pending").pluck().get();
    model.resolve = () => ({
      overview: async () => { calls.push(db.raw.inTransaction); return summary(); },
    });
    flow.request({ kind: "started", eventId: "parent:add" });
    flow.request(refresh);
    flow.request(refresh);
    expect(jobs).toHaveLength(0);
    expect(pending()).toEqual({ group_id: id, urgent: 1, lease_id: null });
    return id;
  })();
  await Promise.all(jobs);
  expect(jobs).toHaveLength(1);
  expect(calls).toEqual([false]);
  const row = db.prepare(`SELECT publication_id,group_id,version,acknowledged_at FROM ledger_publications
    JOIN ledger_notice_intents USING(publication_id)`).get() as { publication_id: string };
  expect(row).toMatchObject({ group_id: group, version: 1, acknowledged_at: expect.stringMatching(/Z$/) });
  expect(notices()).toMatchObject([{ id: `status:${row.publication_id}`, message: overview.text }]);
  expect(pending()).toBeUndefined();
  expect(flow.request(refresh)).toBe(false);
  expect(flow.request({ kind: "started", eventId: "parent:add" })).toBe(false);
  expect(pending()).toBeUndefined();
});

it("starts one new report for ordinary progress once the last report is 30 minutes old", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  onTestFinished(() => { vi.useRealTimers(); });
  vi.setSystemTime(new Date("2026-01-01T12:00:00Z"));
  const f = fixture();
  const work = f.add();
  const started = commitChange(f.db, f.grant.owner, { op: "record", id: work.id, expectedRevision: 1,
    operationId: "start", checkpoint: "Work started" });
  f.flow.request(refresh, { revision: started.ownerRevision, parts: [overview, section(started)] });
  expect(await f.jobs[0]).toMatchObject({ status: "published" });
  const unbind = bindReportMilestones(f.db, f.grant.owner, f.flow.request);
  onTestFinished(unbind);
  f.model.resolve = () => ({ overview: async () => summary() });
  vi.setSystemTime(new Date("2026-01-01T12:29:59.999Z"));
  commitChange(f.db, f.grant.owner, { op: "record", id: work.id, expectedRevision: 2,
    operationId: "recent", checkpoint: "First result" });
  expect(f.jobs).toHaveLength(1);
  vi.setSystemTime(new Date("2026-01-01T12:30:00Z"));
  f.db.transaction(() => {
    for (let revision = 3; revision < 7; revision++) commitChange(f.db, f.grant.owner, {
      op: "record", id: work.id, expectedRevision: revision, operationId: `more-${revision}`, checkpoint: `Result ${revision}`,
    });
  })();
  expect(f.jobs).toHaveLength(2);
  expect(await f.jobs[1]).toMatchObject({ status: "published", publication: { version: 2, coveredRevision: 7 } });
  expect(f.db.prepare("SELECT count(*) FROM ledger_publications").pluck().get()).toBe(2);
  expect(f.notices()).toHaveLength(1);
  expect(await f.flow.reconcile()).toEqual({ pending: 0 });
  vi.setSystemTime(new Date("2026-01-01T12:31:00Z"));
  commitChange(f.db, f.grant.owner, { op: "record", id: work.id, expectedRevision: 7,
    operationId: "after-second-report", checkpoint: "Another result" });
  expect(f.jobs).toHaveLength(2);
});

it("publishes only the latest report when progress arrives during a draft", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  onTestFinished(() => { vi.useRealTimers(); });
  vi.setSystemTime(new Date("2026-01-01T12:00:00Z"));
  const f = fixture();
  const work = f.add();
  const started = commitChange(f.db, f.grant.owner, { op: "record", id: work.id, expectedRevision: 1,
    operationId: "start", checkpoint: "Work started" });
  f.flow.request(refresh, { revision: started.ownerRevision, parts: [overview, section(started)] });
  expect(await f.jobs[0]).toMatchObject({ status: "published" });
  const unbind = bindReportMilestones(f.db, f.grant.owner, f.flow.request);
  onTestFinished(unbind);
  let notify!: () => void, release!: (text: string) => void;
  const entered = new Promise<void>(resolve => { notify = resolve; });
  const delayed = new Promise<string>(resolve => { release = resolve; });
  onTestFinished(() => release(JSON.stringify({ text: "Old result" })));
  let first = true;
  f.model.resolve = () => ({ overview: async () => {
    if (first) { first = false; notify(); return delayed; }
    return summary();
  } });
  vi.setSystemTime(new Date("2026-01-01T12:01:00Z"));
  commitChange(f.db, f.grant.owner, { op: "record", id: work.id, expectedRevision: 2,
    operationId: "first", checkpoint: "First result", milestone: true });
  await entered;
  f.db.transaction(() => {
    for (let revision = 3; revision < 6; revision++) commitChange(f.db, f.grant.owner, {
      op: "record", id: work.id, expectedRevision: revision, operationId: `more-${revision}`, checkpoint: `Result ${revision}`,
    });
  })();
  release(JSON.stringify({ text: "Old result" }));
  const outcomes = await Promise.all(f.jobs);
  expect(outcomes).toMatchObject([{ status: "published" }, { status: "pending" },
    { status: "published", publication: { version: 2, coveredRevision: 6 } }]);
  expect(f.db.prepare("SELECT count(*) FROM ledger_publications").pluck().get()).toBe(2);
  expect(f.notices()).toHaveLength(2);
});

it("keeps a milestone notification when a routine update joins its draft", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  onTestFinished(() => { vi.useRealTimers(); });
  vi.setSystemTime(new Date("2026-01-01T12:00:00Z"));
  const f = fixture(), work = f.add();
  const started = commitChange(f.db, f.grant.owner, { op: "record", id: work.id, expectedRevision: 1,
    operationId: "start-mixed", checkpoint: "Started" });
  f.flow.request(refresh, { revision: started.ownerRevision, parts: [overview, section(started)] });
  await f.jobs[0];
  const unbind = bindReportMilestones(f.db, f.grant.owner, f.flow.request);
  onTestFinished(unbind);
  f.model.resolve = () => models(async () => summary("Mixed update"));
  vi.setSystemTime(new Date("2026-01-01T12:30:00Z"));
  f.db.transaction(() => {
    commitChange(f.db, f.grant.owner, { op: "record", id: work.id, expectedRevision: 2,
      operationId: "routine-mixed", checkpoint: "Progress" });
    commitChange(f.db, f.grant.owner, { op: "record", id: work.id, expectedRevision: 3,
      operationId: "milestone-mixed", checkpoint: "Milestone", milestone: true });
  })();
  expect(await f.jobs[1]).toMatchObject({ status: "published" });
  expect(f.notices().map(notice => notice.message)).toEqual(["Mixed update", "Waiting for review"]);
});

it("notifies when a blocker replaces an already-running routine draft", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  onTestFinished(() => { vi.useRealTimers(); });
  vi.setSystemTime(new Date("2026-01-01T12:00:00Z"));
  const f = fixture(), work = f.add();
  const started = commitChange(f.db, f.grant.owner, { op: "record", id: work.id, expectedRevision: 1,
    operationId: "start-active", checkpoint: "Started" });
  f.flow.request(refresh, { revision: started.ownerRevision, parts: [overview, section(started)] });
  await f.jobs[0];
  const unbind = bindReportMilestones(f.db, f.grant.owner, f.flow.request);
  onTestFinished(unbind);
  let notify!: () => void, release!: (text: string) => void;
  const entered = new Promise<void>(resolve => { notify = resolve; });
  const delayed = new Promise<string>(resolve => { release = resolve; });
  onTestFinished(() => release(summary()));
  let first = true;
  f.model.resolve = () => models(async () => { if (first) { first = false; notify(); return delayed; } return summary("Blocked"); });
  vi.setSystemTime(new Date("2026-01-01T12:30:00Z"));
  commitChange(f.db, f.grant.owner, { op: "record", id: work.id, expectedRevision: 2,
    operationId: "routine-active", checkpoint: "Progress" });
  await entered;
  commitChange(f.db, f.grant.owner, { op: "block", id: work.id, expectedRevision: 3,
    operationId: "block-active", reason: "Access needed", waitingFor: "Access", next: "Request access" });
  release(summary("Obsolete"));
  expect(await Promise.all(f.jobs)).toMatchObject([{ status: "published" }, { status: "pending" }, { status: "published" }]);
  expect(f.notices().map(notice => notice.message)).toEqual(expect.arrayContaining(["Blocked", "Waiting for review"]));
  expect(f.notices()).toHaveLength(2);
});

it("retries a failed first report when another progress note arrives", async () => {
  const f = fixture(), work = f.add();
  const unbind = bindReportMilestones(f.db, f.grant.owner, f.flow.request);
  onTestFinished(unbind);
  f.model.resolve = () => models(async () => "not json");
  commitChange(f.db, f.grant.owner, { op: "record", id: work.id, expectedRevision: 1,
    operationId: "first-start", checkpoint: "Started" });
  expect(await f.jobs[0]).toEqual({ status: "pending" });
  f.model.resolve = () => models(async () => summary("Retried"));
  commitChange(f.db, f.grant.owner, { op: "record", id: work.id, expectedRevision: 2,
    operationId: "retry-progress", checkpoint: "Finished the first check" });
  expect(await f.jobs[1]).toMatchObject({ status: "published", publication: { version: 1, coveredRevision: 3 } });
  expect(f.notices()).toHaveLength(1);
});

it.each([true, false])("notifies when an imported blocker joins a quiet progress report, more progress: %s", async (more) => {
  vi.useFakeTimers({ toFake: ["Date"] });
  onTestFinished(() => { vi.useRealTimers(); });
  vi.setSystemTime(new Date("2026-01-01T12:00:00Z"));
  const f = fixture(), work = f.add();
  const started = commitChange(f.db, f.grant.owner, { op: "record", id: work.id, expectedRevision: 1,
    operationId: "start-import", checkpoint: "Started" });
  f.flow.request(refresh, { revision: started.ownerRevision, parts: [overview, section(started)] });
  await f.jobs[0];
  onTestFinished(bindReportMilestones(f.db, f.grant.owner, f.flow.request));
  vi.setSystemTime(new Date("2026-01-01T12:31:00Z"));
  commitChange(f.db, f.grant.owner, { op: "record", id: work.id, expectedRevision: 2,
    operationId: "quiet-progress", checkpoint: "Progress" });
  // Importing a worker's blocker marks the waiting report urgent without telling the flow.
  f.db.prepare("UPDATE ledger_pending SET urgent=1").run();
  f.model.resolve = () => models(async () => summary("The worker is blocked"));
  if (more) commitChange(f.db, f.grant.owner, { op: "record", id: work.id, expectedRevision: 3,
    operationId: "later-progress", checkpoint: "More progress" });
  await Promise.all(f.jobs);
  expect(f.notices().map(notice => notice.message)).toContain("The worker is blocked");
});

it("notifies conservatively when a pending report outlives its activation", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  onTestFinished(() => { vi.useRealTimers(); });
  vi.setSystemTime(new Date("2026-01-01T12:00:00Z"));
  const f = fixture(), work = f.add();
  const started = commitChange(f.db, f.grant.owner, { op: "record", id: work.id, expectedRevision: 1,
    operationId: "start-restart", checkpoint: "Started" });
  f.flow.request(refresh, { revision: started.ownerRevision, parts: [overview, section(started)] });
  await f.jobs[0];
  const unbind = bindReportMilestones(f.db, f.grant.owner, f.flow.request);
  onTestFinished(unbind);
  vi.setSystemTime(new Date("2026-01-01T12:30:00Z"));
  commitChange(f.db, f.grant.owner, { op: "record", id: work.id, expectedRevision: 2,
    operationId: "failed-routine", checkpoint: "Progress" });
  expect(await f.jobs[1]).toEqual({ status: "pending" });
  unbind();
  const jobs: Promise<ReportOutcome>[] = [];
  const replacement = createReportFlow(f.grant, { historyDbPath: f.db.raw.name, noticeAuthor: () => "Quill",
    signal: f.lifetime.signal, maxTurns: 12, timeoutMs: 30_000,
    skills: { "status-report": "Report", unslop: "Edit", bro: "Plain" },
    resolveModel: () => models(async () => summary("Recovered")), track: job => jobs.push(job) });
  const stop = bindReportMilestones(f.db, f.grant.owner, replacement.request);
  onTestFinished(stop);
  commitChange(f.db, f.grant.owner, { op: "record", id: work.id, expectedRevision: 3,
    operationId: "after-restart", checkpoint: "More progress" });
  expect(await jobs[0]).toMatchObject({ status: "published", delivery: "acknowledged" });
  expect(f.notices().map(notice => notice.message)).toEqual(expect.arrayContaining(["Recovered", "Waiting for review"]));
});

it.each(["blocked", "status-request"] as const)("keeps a %s notice when it joins a routine report", async kind => {
  vi.useFakeTimers({ toFake: ["Date"] });
  onTestFinished(() => { vi.useRealTimers(); });
  vi.setSystemTime(new Date("2026-01-01T12:00:00Z"));
  const f = fixture(), work = f.add();
  const started = commitChange(f.db, f.grant.owner, { op: "record", id: work.id, expectedRevision: 1,
    operationId: "start-urgent", checkpoint: "Started" });
  f.flow.request(refresh, { revision: started.ownerRevision, parts: [overview, section(started)] });
  await f.jobs[0];
  const unbind = bindReportMilestones(f.db, f.grant.owner, f.flow.request);
  onTestFinished(unbind);
  f.model.resolve = () => models(async () => summary("Urgent update"));
  vi.setSystemTime(new Date("2026-01-01T12:30:00Z"));
  f.db.transaction(() => {
    commitChange(f.db, f.grant.owner, { op: "record", id: work.id, expectedRevision: 2,
      operationId: "routine-urgent", checkpoint: "Progress" });
    if (kind === "blocked") commitChange(f.db, f.grant.owner, { op: "block", id: work.id, expectedRevision: 3,
      operationId: "block-urgent", reason: "Access needed", waitingFor: "Access", next: "Request access" });
    else f.flow.request({ kind, eventId: "requested-urgent" });
  })();
  expect(await f.jobs[1]).toMatchObject({ status: "published" });
  expect(f.notices().map(notice => notice.message)).toEqual(expect.arrayContaining(["Urgent update", "Waiting for review"]));
  expect(f.notices()).toHaveLength(2);
});

function addBacklog({ db, grant }: ReturnType<typeof fixture>): Receipt[] {
  return db.transaction(() => Array.from({ length: 98 }, (_, i) => commitChange(db, grant.owner, {
    op: "add", operationId: `add-${i}`, goal: `Verify sample ${i} ${"description ".repeat(12 + i % 53).trim()}`,
    doneWhen: "Checks pass", next: "Run the checks",
  })))();
}

function seedBulkClosure(f: ReturnType<typeof fixture>): void {
  const { db, grant, flow } = f;
  const works = addBacklog(f);
  const legacy = db.prepare(`INSERT INTO status_reports(session_id,version,report_json,created_at)
    VALUES ('parent',?,'{"headline":"Earlier status"}',1)`);
  for (let version = 100; version <= 104; version++) legacy.run(version);
  // Start retaining causes at revision 98, then coalesce one bulk cleanup.
  db.prepare("DELETE FROM ledger_pending").run();
  const unbind = bindReportMilestones(db, grant.owner, flow.request);
  db.transaction(() => {
    for (let i = 0; i < 30; i++) flow.request({ ...refresh, eventId: `earlier-refresh-${i}` });
    works.forEach(({ id }, i) => {
      let expectedRevision = 1;
      if (i < 75) {
        commitChange(db, grant.owner, { op: "update", id, expectedRevision, operationId: `update-${i}`,
          next: "Check whether to keep this item", reason: "Preparing a cleanup" });
        expectedRevision++;
      }
      if (i < 76) {
        commitChange(db, grant.owner, { op: "abandon", id, expectedRevision, operationId: `close-${i}`,
          reason: "Superseded by the current plan" });
      } else if (i < 84) {
        commitChange(db, grant.owner, { op: "record", id, expectedRevision, operationId: `start-${i}`,
          checkpoint: "Checked the current result" });
        if (i < 82) commitChange(db, grant.owner, { op: "deliver", id, expectedRevision: expectedRevision + 1,
          operationId: `finish-${i}`, outcome: "Checks passed", verification: { kind: "test", label: "Fixture check", destination: "fixture.txt" } });
      } else if (i < 95) {
        commitChange(db, grant.owner, { op: "pause", id, expectedRevision, operationId: `pause-${i}`,
          reason: "Waiting for samples", resumeWhen: "When samples arrive" });
      }
    });
  })();
  unbind();
}

it("publishes a dormant bulk closure on the first new request", async () => {
  const f = fixture(120_000, 64);
  const { db, flow, model, jobs, notices } = f;
  seedBulkClosure(f);
  // An unavailable provider leaves a committed report request without a lease.
  expect(await jobs[0]).toEqual({ status: "pending" });
  expect(db.prepare("SELECT state,count(*) AS count FROM ledger_work GROUP BY state ORDER BY state").all()).toEqual([
    { state: "abandoned", count: 76 }, { state: "delivered", count: 6 }, { state: "next", count: 3 },
    { state: "ongoing", count: 2 }, { state: "paused", count: 11 },
  ]);
  expect(db.prepare("SELECT count(*) FROM ledger_events").pluck().get()).toBe(274);
  const requiredIds = db.prepare("SELECT id FROM ledger_work WHERE state<>'abandoned' ORDER BY id").pluck().all();
  const pending = db.prepare("SELECT group_id,first_revision,requested_revision,urgent,lease_id FROM ledger_pending").get() as { group_id: string };
  expect(pending).toEqual({ group_id: expect.any(String), first_revision: 98, requested_revision: 274, urgent: 1, lease_id: null });
  expect(db.prepare("SELECT count(*) FROM ledger_report_causes WHERE group_id=(SELECT group_id FROM ledger_pending)").pluck().get()).toBe(131);
  expect(db.prepare("SELECT count(*) FROM ledger_publications").pluck().get()).toBe(0);

  const overviewModel = vi.fn(async () => summary("Work is ready to check"));
  model.resolve = () => ({ overview: overviewModel });
  expect(flow.request(refresh)).toBe(true);
  expect(await jobs[1]).toMatchObject({ status: "published", publication: { version: 1, coveredRevision: 274 } });
  expect(overviewModel).toHaveBeenCalledOnce();
  expect(db.prepare("SELECT group_id FROM ledger_publications").get()).toMatchObject({ group_id: pending.group_id });
  expect(db.prepare("SELECT section_id FROM ledger_report_sections WHERE position>0 ORDER BY section_id").pluck().all()).toEqual(requiredIds);
  expect(notices()).toMatchObject([{ message: expect.stringContaining("76 items were closed.") }]);
  expect(f.pending()).toBeUndefined();
});

it("publishes every live item in a large backlog with one overview call", async () => {
  const f = fixture(120_000, 64);
  const works = addBacklog(f);
  const complete = vi.fn(async () => summary());
  f.model.resolve = () => ({ overview: complete });
  expect(f.flow.request(refresh)).toBe(true);
  expect(await f.jobs[0]).toMatchObject({ status: "published", publication: { version: 1, coveredRevision: 98 } });
  expect(f.db.prepare("SELECT section_id FROM ledger_report_sections WHERE position>0 ORDER BY section_id").pluck().all())
    .toEqual(works.map(work => work.id).sort());
  expect(complete).toHaveBeenCalledOnce();
  expect(f.pending()).toBeUndefined();
});

it("writes current work after a legacy publication full of closed sections", async () => {
  const { db, grant, add, flow, model, jobs } = fixture(120_000, 64);
  db.transaction(() => {
    let revision = 0;
    for (let i = 0; i < 270; i++) {
      const work = commitChange(db, grant.owner, { op: "add", operationId: `legacy-add-${i}`,
        goal: `Old item ${i}`, doneWhen: "Checks pass", next: "Check" });
      revision = commitChange(db, grant.owner, { op: "abandon", operationId: `legacy-close-${i}`,
        id: work.id, expectedRevision: work.revision, reason: "Superseded" }).ownerRevision;
    }
    // Older builds stored a section for every closure in the first report.
    const { project, sessionId } = grant.owner;
    db.prepare(`INSERT INTO ledger_publications(publication_id,project,session_id,version,group_id,covered_revision,
      published_at,headline,unresolved,paused_count) VALUES ('legacy',?,?,1,'legacy-group',?,?,'Old overview',0,0)`)
      .run(project, sessionId, revision, new Date().toISOString());
    db.exec(`INSERT INTO ledger_report_sections(publication_id,position,section_id,payload)
      VALUES ('legacy',0,'overview','{"kind":"overview","text":"Old overview"}')`);
    db.prepare(`INSERT INTO ledger_report_sections(publication_id,position,section_id,payload)
      SELECT 'legacy',display_number,id,json_object('kind','section','id',id,'state',state,'text',?)
      FROM ledger_work WHERE project=? AND session_id=?`).run("Old facts. ".repeat(390), project, sessionId);
    db.prepare("DELETE FROM ledger_pending WHERE project=? AND session_id=?").run(project, sessionId);
  })();
  const work = add();
  const overviewModel = vi.fn(async () => summary());
  model.resolve = () => ({ overview: overviewModel });
  expect(flow.request(refresh)).toBe(true);
  const outcome = await jobs[0];
  expect(outcome).toMatchObject({ status: "published", publication: { version: 2, coveredRevision: work.ownerRevision } });
  if (outcome.status !== "published") return;
  expect(overviewModel).toHaveBeenCalledOnce();
  expect(db.prepare("SELECT section_id FROM ledger_report_sections WHERE publication_id=? ORDER BY position").pluck()
    .all(outcome.publication.publicationId)).toEqual(["overview", work.id]);
});

it("captures one note per draft and bypasses guidance for direct drafts", async () => {
  const f = fixture();
  const added = f.add();
  const work = commitChange(f.db, f.grant.owner, { op: "record", id: added.id, expectedRevision: added.revision,
    operationId: "started", checkpoint: "Work started" });
  let preference = "Use short sentences about the launch", reads = 0, resolutions = 0;
  const calls: { role: string; system: string; prompt: string }[] = [];
  let first = true;
  const model: ReporterModels = {
    overview: async (system, prompt) => {
      calls.push({ role: "overview", system, prompt });
      if (first) { preference = "Put open checks before outcomes"; first = false; }
      return summary("Published update");
    },
  };
  const jobs: Promise<ReportOutcome>[] = [];
  const flow = createReportFlow(f.grant, {
    historyDbPath: f.db.raw.name, noticeAuthor: () => "Quill", signal: f.lifetime.signal, maxTurns: 12, timeoutMs: 30_000,
    skills: { "status-report": "Report", unslop: "Edit", bro: "Plain" },
    resolveModel: () => { resolutions++; return model; }, track: job => jobs.push(job),
    writingInstructions: () => { reads++; return preference; },
  });
  flow.request({ kind: "started", eventId: "milestone" });
  expect(await jobs[0]).toMatchObject({ status: "published" });
  expect(reads).toBe(1);
  expect(calls.map(call => call.role)).toEqual(["overview"]);
  expect(calls.map(call => JSON.parse(call.prompt).writingInstructions)).toEqual(["Use short sentences about the launch"]);
  expect(calls.every(call => !call.system.includes("Use short sentences about the launch"))).toBe(true);

  flow.request({ ...refresh, eventId: "refresh:next" });
  expect(await jobs[1]).toMatchObject({ status: "published" });
  expect(reads).toBe(2);
  expect(calls.slice(1).map(call => call.role)).toEqual(["overview"]);
  expect(calls.slice(1).map(call => JSON.parse(call.prompt).writingInstructions)).toEqual(["Put open checks before outcomes"]);

  const directOverview: DraftPart = { kind: "overview", text: "Parent wording", unresolvedReviewCount: 0 };
  flow.request({ ...refresh, eventId: "refresh:direct" }, { revision: work.ownerRevision, parts: [section(work), directOverview] });
  expect(await jobs[2]).toMatchObject({ status: "published" });
  expect(reads).toBe(2);
  expect(resolutions).toBe(2);
  expect(calls).toHaveLength(2);
  function row(version: number, position: number) {
    let text = "";
    for (;;) {
      const part = previousRow(f.db, f.grant.owner, version, position, Array.from(text).length)!;
      text += part.text;
      if (!part.moreText) return JSON.parse(text);
    }
  }
  for (const version of [1, 2]) {
    expect(row(version, 0).text).toBe("Published update");
    expect(row(version, 1).text).toBe("Work started");
  }
  expect(row(3, 0).text).toBe("Parent wording");
  expect(row(3, 1).text).toBe("Review remains open");
  expect(JSON.stringify(f.notices())).not.toContain("Use short sentences about the launch");
  expect(JSON.stringify(f.notices())).not.toContain("Put open checks before outcomes");
});

it.each(["open", "closed"])("publishes complete facts after an omitted-note warning with the UI %s", async ui => {
  async function draft(goal: string, note: string) {
    const f = fixture();
    const work = commitChange(f.db, f.grant.owner, { op: "add", operationId: "large", goal, next: "Check", doneWhen: "Verified" });
    commitChange(f.db, f.grant.owner, { op: "record", id: work.id, expectedRevision: work.revision,
      operationId: "started", checkpoint: "Work started" });
    const calls: { role: string; system: string; prompt: string }[] = [];
    const warn = vi.fn(() => { if (ui === "closed") throw Error("UI closed"); });
    const jobs: Promise<ReportOutcome>[] = [];
    const flow = createReportFlow(f.grant, {
      historyDbPath: f.db.raw.name, noticeAuthor: () => "Quill", signal: f.lifetime.signal, maxTurns: 12, timeoutMs: 30_000,
      skills: { "status-report": "Report", unslop: "Edit", bro: "Plain" },
      resolveModel: () => ({
        overview: async (system, prompt) => { calls.push({ role: "overview", system, prompt }); return summary("Checked"); },
      }),
      track: job => jobs.push(job),
      writingInstructions: () => note, warnInstructionsOmitted: warn,
    });
    flow.request(refresh);
    const outcome = await jobs[0];
    return { calls, warn, outcome };
  }
  const sample = await draft("𝄞", "");
  expect(sample.outcome).toMatchObject({ status: "published" });
  const full = "𝄞" + "x".repeat(7900 - Buffer.byteLength(sample.calls[0].prompt));
  const note = "n".repeat(512);
  const result = await draft(full, note);
  expect(result.outcome).toMatchObject({ status: "published" });
  expect(result.calls.map(call => call.role)).toEqual(["overview"]);
  expect(Buffer.byteLength(result.calls[0].prompt)).toBe(7900);
  expect(JSON.parse(result.calls[0].prompt).sections[0].goal).toBe(full);
  expect(JSON.parse(result.calls[0].prompt)).not.toHaveProperty("writingInstructions");
  expect(result.warn).toHaveBeenCalledOnce();
  expect(result.warn).toHaveBeenCalledWith();
});

it("does not wake dormant work on lifecycle, reads, immaterial checks or rollback", () => {
  const { db, add, flow, jobs, pending } = fixture();
  add();
  const before = pending();
  for (const kind of ["session-start", "parent-resume", "compaction", "status-view", "task-switch", "reporter-finished", "redraft"] as const) {
    expect(flow.request({ kind, eventId: kind })).toBe(false);
  }
  expect(flow.request({ kind: "check", eventId: "check", material: false })).toBe(false);
  expect(() => db.transaction(() => { flow.request(refresh); throw Error("rollback"); })()).toThrow("rollback");
  expect(pending()).toEqual(before);
  expect(db.prepare("SELECT * FROM ledger_report_causes").all()).toEqual([]);
  expect(jobs).toEqual([]);
});

it("logs an unavailable model once and accepts a later explicit refresh", async () => {
  const { db, flow, model, jobs, pending, notices } = fixture();
  const diagnostics = reportDiagnostics();
  flow.request(refresh);
  expect(await jobs[0]).toEqual({ status: "pending" });
  expect(diagnostics()).toEqual([expect.objectContaining({ area: "status", frames: expect.arrayContaining([
    expect.stringMatching(/^report-flow\.ts:\d+:\d+$/),
  ]) })]);
  expect(pending()).toMatchObject({ urgent: 1, lease_id: null });
  expect(db.prepare("SELECT * FROM ledger_publications").all()).toEqual([]);
  expect(notices()).toEqual([]);
  for (let i = 0; i < 3; i++) {
    expect(flow.request({ kind: "observation", eventId: `idle-${i}` })).toBe(false);
    expect(flow.request({ kind: "status-view", eventId: `view-${i}` })).toBe(false);
    expect(flow.request(refresh)).toBe(false);
  }
  expect(jobs).toHaveLength(1);
  expect(diagnostics()).toHaveLength(1);
  expect(flow.request({ ...refresh, eventId: "refresh:2" })).toBe(true);
  expect(await jobs[1]).toEqual({ status: "pending" });
  expect(diagnostics()).toHaveLength(2);
  model.resolve = () => models(async () => summary());
  expect(flow.request({ ...refresh, eventId: "refresh:3" })).toBe(true);
  expect(await jobs[2]).toMatchObject({ status: "published", delivery: "acknowledged" });
  expect(diagnostics()).toHaveLength(2);
  expect(notices()).toHaveLength(1);
});

it("requires complete coverage and current revisions from both the parent and the reporter", async () => {
  const { flow, model, jobs, add, pending, notices, db, grant } = fixture();
  const added = add();
  const work = commitChange(db, grant.owner, { op: "record", id: added.id, expectedRevision: added.revision,
    operationId: "started", checkpoint: "Work started" });
  model.resolve = () => models(async () => "{}");
  flow.request(refresh);
  expect(await jobs[0]).toEqual({ status: "pending" });
  const parts = [section(work), overview];
  flow.request({ ...refresh, eventId: "missing" }, { revision: work.ownerRevision, parts: [overview] });
  expect(await jobs[1]).toEqual({ status: "pending" });
  flow.request({ ...refresh, eventId: "stale" }, { revision: work.ownerRevision + 1, parts });
  expect(await jobs[2]).toEqual({ status: "pending" });
  expect(pending()).toMatchObject({ lease_id: null });
  expect(notices()).toEqual([]);
  flow.request({ ...refresh, eventId: "complete" }, { revision: work.ownerRevision, parts });
  expect(await jobs[3]).toMatchObject({ status: "published", delivery: "acknowledged" });
  expect(notices()).toHaveLength(1);
});

function holdModel() {
  const f = fixture();
  let begin!: (signal: AbortSignal) => void, finish!: (value: string) => void;
  const started = new Promise<AbortSignal>(resolve => { begin = resolve; });
  const answer = new Promise<string>(resolve => { finish = resolve; });
  f.model.resolve = () => models((_system, _prompt, signal) => { begin(signal); return answer; });
  f.flow.request(refresh);
  return { ...f, started: Promise.race([started, f.jobs[0].then((): never => { throw Error("No overview"); })]), finish };
}

it("does not let a lost and restored parent grant publish a late answer", async () => {
  const { host, current, started, finish, jobs, flow, pending, notices } = holdModel();
  await started;
  const lease = (pending() as { lease_id: string }).lease_id;
  expect(lease).toEqual(expect.any(String));
  host.kind = "worker";
  expect(current()).toBeUndefined();
  host.kind = "parent";
  expect(current()).toBeDefined();
  finish(summary());
  expect(await jobs[0]).toEqual({ status: "pending" });
  expect(() => flow.request({ ...refresh, eventId: "old" })).toThrow();
  expect(pending()).toMatchObject({ lease_id: lease });
  expect(notices()).toEqual([]);
});

it("cancels a stalled provider and refuses its late answer", async () => {
  const { lifetime, started, finish, jobs, pending, notices } = holdModel();
  const diagnostics = reportDiagnostics();
  const signal = await started;
  const lease = (pending() as { lease_id: string }).lease_id;
  expect(lease).toEqual(expect.any(String));
  lifetime.abort();
  expect(signal.aborted).toBe(true);
  expect(await jobs[0]).toEqual({ status: "pending" });
  finish(summary());
  expect(pending()).toMatchObject({ lease_id: lease });
  expect(notices()).toEqual([]);
  expect(diagnostics()).toEqual([]);
});

it("lets a new milestone replace a stalled run without holding a write lock", async () => {
  const { db, started, finish, flow, jobs, add, notices } = holdModel();
  const diagnostics = reportDiagnostics();
  const signal = await started;
  expect(db.raw.inTransaction).toBe(false);
  const work = add();
  flow.request({ kind: "started", eventId: "parent:add" }, { revision: work.ownerRevision, parts: [section(work), overview] });
  expect(signal.aborted).toBe(true);
  expect(await jobs[1]).toMatchObject({ status: "published" });
  finish(summary("Obsolete"));
  await jobs[0];
  expect(db.prepare("SELECT headline FROM ledger_publications").pluck().all()).toEqual([overview.text]);
  expect(notices()).toHaveLength(1);
  expect(diagnostics()).toEqual([]);
});

it("keeps a committed version and reconciles its receipt without rerunning the reporter", async () => {
  const { db, jobs, model, flow, notices } = fixture();
  db.exec("CREATE TRIGGER refuse BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT, 'offline'); END");
  model.resolve = () => models(async () => summary());
  flow.request(refresh);
  expect(await jobs[0]).toMatchObject({ status: "published", delivery: "pending" });
  expect(notices()).toEqual([]);
  db.exec("DROP TRIGGER refuse");
  expect(await flow.reconcile()).toEqual({ pending: 0 });
  expect(notices()).toHaveLength(1);
  expect(jobs).toHaveLength(1);
});

it("preserves the last publication and the new work when the leased revision changes without another launch", async () => {
  const { db, model, flow, jobs, add, pending, notices } = fixture();
  model.resolve = () => models(async () => summary());
  flow.request(refresh);
  expect(await jobs[0]).toMatchObject({ status: "published" });
  model.resolve = () => models(async () => {
    add();
    return summary("Stale revision");
  });
  flow.request({ ...refresh, eventId: "refresh:2" });
  expect(await jobs[1]).toEqual({ status: "pending" });
  expect(db.prepare("SELECT headline FROM ledger_publications").pluck().all()).toEqual([overview.text]);
  expect(db.prepare("SELECT goal FROM ledger_work").pluck().all()).toEqual(["Ship"]);
  expect(pending()).toMatchObject({ urgent: 1, lease_id: null });
  expect(db.prepare("SELECT first_revision,requested_revision FROM ledger_pending").get()).toEqual({
    first_revision: 1, requested_revision: 2,
  });
  expect(notices()).toHaveLength(1);
});

it("redacts an invalid overview and accepts a later refresh", async () => {
  const { flow, model, jobs, add, pending, notices, db } = fixture();
  add();
  const diagnostics = reportDiagnostics();
  const privateText = "private model response, never log this";
  const invalid = vi.fn(async () => privateText);
  model.resolve = () => ({ overview: invalid });
  flow.request(refresh);
  expect(await jobs[0]).toEqual({ status: "pending" });
  expect(diagnostics()).toEqual([expect.objectContaining({ area: "status", type: "SyntaxError", frames: expect.arrayContaining([
    expect.stringMatching(/^reporter\.ts:\d+:\d+$/),
  ]) })]);
  expect(JSON.stringify(diagnostics())).not.toContain(privateText);
  expect(invalid).toHaveBeenCalledOnce();
  expect(pending()).toMatchObject({ lease_id: null });
  expect(notices()).toEqual([]);
  expect(db.prepare("SELECT * FROM ledger_publications").all()).toEqual([]);
  model.resolve = () => models(async () => summary());
  flow.request({ ...refresh, eventId: "again" });
  expect(await jobs[1]).toMatchObject({ status: "published" });
  expect(notices()).toHaveLength(1);
  expect(db.prepare("SELECT headline FROM ledger_publications").pluck().all()).toEqual([overview.text]);
});

it.each([30_000, 180_000])("caps the overview deadline (host %i)", async budget => {
  const { flow, model, jobs, add, pending, notices, db, grant } = fixture(budget);
  const work = add();
  commitChange(db, grant.owner, { op: "record", id: work.id, expectedRevision: work.revision,
    operationId: "started", checkpoint: "Work started" });
  const deadline = new AbortController();
  const timer = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
  onTestFinished(() => { timer.mockRestore(); });
  const signals: AbortSignal[] = [];
  model.resolve = () => ({
    overview: async (_, __, signal) => { signals.push(signal); deadline.abort(); return summary(); },
  });
  flow.request(refresh);
  expect(await jobs[0]).toEqual({ status: "pending" });
  expect(timer.mock.calls).toEqual([[Math.min(120_000, budget)]]);
  expect(signals).toHaveLength(1);
  expect(signals.every(signal => signal.aborted)).toBe(true);
  expect(pending()).toMatchObject({ lease_id: null });
  expect(notices()).toEqual([]);
});

it.each([29_999, 30_001])("logs thrown errors and reports the right reason at time %i", async elapsed => {
  const { flow, model, jobs } = fixture();
  const diagnostics = reportDiagnostics();
  const clock = vi.spyOn(performance, "now").mockReturnValue(0);
  const privateText = "private resolution error, never log this";
  onTestFinished(() => clock.mockRestore());
  model.resolve = () => {
    clock.mockReturnValue(elapsed);
    const error = Error(privateText);
    error.stack += "\n    at file:///private-install/dist/extension.js?build=private-build-key:1234:56";
    throw error;
  };
  flow.request(refresh);
  expect(await jobs[0]).toEqual({ status: "pending" });
  const records = diagnostics();
  expect(records).toEqual([expect.objectContaining({ area: "status", frames: expect.arrayContaining([
    expect.stringMatching(/^report-flow\.ts:\d+:\d+$/), "extension.js:1234:56",
  ]) })]);
  expect(JSON.stringify(records)).not.toMatch(/private resolution|private-install|private-build-key/);
  expect(flow.progress()).toMatchObject({ kind: "failed", reason: elapsed >= 30_000
    ? "The report took too long." : "The report could not be saved." });
});

it("includes synchronous resolution even if the deadline timer has not fired", async () => {
  const { flow, model, jobs, pending } = fixture();
  const clock = vi.spyOn(performance, "now").mockReturnValue(0);
  onTestFinished(() => { clock.mockRestore(); });
  const editor = vi.fn(async () => summary());
  model.resolve = () => { clock.mockReturnValue(30_001); return models(editor); };
  flow.request(refresh);
  expect(await jobs[0]).toEqual({ status: "pending" });
  expect(editor).not.toHaveBeenCalled();
  expect(pending()).toMatchObject({ lease_id: null });
});
