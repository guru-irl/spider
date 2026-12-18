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
import { type DraftPart, commitChange } from "@spider/ledger";
import { createLedgerAuthority, type LedgerHostSession } from "../ledger/authority";
import { createReportFlow, type ReportOutcome } from "../ledger/report-flow";
import type { ReporterModel } from "../ledger/reporter";
import { readNotifications } from "../notifications/store";
import { makeStatusAction } from "../ledger/status-action";
import { toToolResult } from "../result";

// A standalone native folder, with no Git probe or managed-home services.
vi.mock("../../../db-core/src/native-paths", () => ({ discoverGit: (cwd: string) => ({ root: cwd }) }));
vi.mock("@spider/roam/relocate/home", () => ({ readExactHome: () => ({ kind: "absent" }) }));
// Plain fixture headlines need no scrubbing. Keep the real notice receiver and store.
vi.mock("../notifications/action.js", () => ({ cleanNotificationText: (text: string) => text }));

const overview = { kind: "overview", text: "Waiting for review", unresolvedReviewCount: 0 } as const;
const submit = (part: DraftPart) => JSON.stringify({ submit: part, notes: "" });

function fixture() {
  const root = realpathSync(mkdtempSync(join(dirname(scratchDbPath("ledger")), "status-action-")));
  const handles: Db[] = [];
  const lifetime = new AbortController();
  const jobs: Promise<ReportOutcome>[] = [];
  onTestFinished(async () => {
    lifetime.abort();
    await Promise.allSettled(jobs);
    vi.unstubAllEnvs();
    try { for (const db of handles.reverse()) db.close(); }
    finally { rmSync(root, { recursive: true, force: true }); }
  });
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
  installLedgerSchema(db);
  installLedgerReviewSchema(db);
  installLedgerSnapshotSchema(db);
  installLedgerPublicationSchema(db);
  db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES ('parent',1,?)").run(machine);
  const host: LedgerHostSession = { kind: "parent", db, globalDb, ctx: { cwd, sessionManager: { getSessionId: () => "parent" } },
    admission: { kind: "ordinary", home: null, blockers: [] } };
  const current = createLedgerAuthority(() => host);
  const grant = current()!;
  const model: { resolve(): ReporterModel | undefined } = { resolve: () => undefined };
  const flow = createReportFlow(grant, {
    historyDbPath: dbPath, signal: lifetime.signal, maxTurns: 12, timeoutMs: 30_000,
    skills: { "status-report": "Report", "show-me-your-work": "Evidence", unslop: "Edit", bro: "Plain" },
    resolveModel: () => model.resolve(), track: job => jobs.push(job),
  });
  const handle = makeStatusAction(grant, current, flow);
  const call = (args: Record<string, unknown>, toolCallId?: string, sessionId = "parent") => {
    const reply = handle({ action: "status", ...args }, { sessionId, toolCallId });
    const pi = toToolResult(reply);
    expect(Buffer.byteLength(JSON.stringify(pi))).toBeLessThanOrEqual(8192);
    expect(pi.content[0].text).toBe(reply.text);
    return reply;
  };
  const add = (label = "Check") => {
    const work = commitChange(db, grant.owner, { op: "add", operationId: "add", goal: "Ship", doneWhen: "Verified",
      next: "Review", references: [{ kind: "check", label, destination: "check:1" }] });
    const referenceIds = db.prepare("SELECT id FROM ledger_references WHERE work_id=?").pluck().all(work.id) as string[];
    const section = { kind: "section", id: work.id, sourceRevision: work.revision, text: "Review open", referenceIds } as const;
    return { work, section, direct: { op: "set", ownerRevision: work.ownerRevision, parts: [overview, section] } };
  };
  const notices = () => readNotifications(db, "parent" as SessionId, Date.now());
  return { call, add, jobs, notices, host, model, db, grant, flow };
}

it("reads only published reports and records an explicit refresh once, not a publication receipt", async () => {
  const { call, add, jobs, model, notices, db } = fixture();
  const { section } = add();
  const prompts = [section, overview];
  model.resolve = () => async () => submit(prompts.shift()!);
  for (const op of ["view", "history"]) {
    expect(call({ op }).text).toMatch(/no .*report/i);
  }
  expect(jobs).toHaveLength(0);
  expect(notices()).toHaveLength(0);
  expect(call({ op: "refresh" })).toMatchObject({ isError: true });
  const receipt = call({ op: "refresh" }, "refresh");
  expect(receipt.details).toMatchObject({ requested: true });
  expect(receipt.text).not.toMatch(/published|saved/i);
  expect(call({ op: "view" }).details.rows).toEqual([]);
  expect(await jobs[0]).toMatchObject({ status: "published" });
  expect(call({ op: "refresh" }, "refresh").details).toMatchObject({ requested: false });
  const view = call({ op: "view" });
  expect(view.text).toContain(overview.text);
  expect(view.text).toContain("newer facts: no");
  expect(view.details.rows[0].info).toMatchObject({ version: 1, newerFacts: false });
  expect(jobs).toHaveLength(1);
  expect(notices()).toHaveLength(1);
  expect(db.prepare("SELECT count(*) FROM status_reports").pluck().get()).toBe(0);
});

it("keeps direct coverage explicit and rejects bullets, mixed modes, ambiguous selectors and target overrides", () => {
  const { call, add, jobs } = fixture();
  const { direct, section } = add();
  for (const input of [
    { op: "set", headline: "Ready", now: ["Ready"], next: ["Ship"] }, { ...direct, done: [] },
    { op: "set", parts: direct.parts }, { ...direct, parts: [section] }, { ...direct, parts: [overview, section, section] },
    { ...direct, parts: [overview, { ...section, referenceIds: undefined }] },
    { ...direct, parts: [overview, { ...section, referenceIds: "all" }] },
    { op: "view", sectionId: "overview" }, { op: "view", version: 1, reportId: "other" }, { op: "view", version: 0 },
    { op: "history", version: 1 }, { op: "refresh", session: "other" }, { op: "refresh", toolCallId: "forged" },
    { op: "pr", add: [1] }, { op: "history", cursor: "x".repeat(9000) },
  ]) expect(call(input, "invalid").isError).toBe(true);
  expect(jobs).toHaveLength(0);
});

it("checks direct owner revision, sources, coverage and evidence through publication, never filling gaps", async () => {
  const { call, add, jobs, notices, db, grant } = fixture();
  const { direct, section } = add();
  const other = commitChange(db, grant.owner, { op: "add", operationId: "another", goal: "Document", doneWhen: "Read", next: "Edit" });
  const sibling = { ...section, id: other.id, sourceRevision: other.revision, referenceIds: [] };
  const draft = { ...direct, ownerRevision: other.ownerRevision, parts: [overview, section, sibling] };
  for (const invalid of [
    { ...draft, ownerRevision: other.revision }, { ...draft, parts: [overview, section] },
    { ...draft, parts: [overview, { ...section, referenceIds: [] }, sibling] },
    { ...draft, parts: [overview, { ...section, sourceRevision: 9 }, sibling] },
    { ...draft, parts: [{ ...overview, unresolvedReviewCount: 1 }, section, sibling] },
  ]) {
    expect(call(invalid, `attempt-${jobs.length}`).details).toMatchObject({ requested: true });
    expect(await jobs.at(-1)).toEqual({ status: "pending" });
    expect(call({ op: "history" }).details.rows).toEqual([]);
    expect(notices()).toHaveLength(0);
  }
  expect(call(draft, "valid").details).toMatchObject({ requested: true });
  expect(await jobs.at(-1)).toMatchObject({ status: "published" });
  expect(call({ op: "view" }).text).toContain(section.referenceIds[0]);
  expect(call({ ...draft, parts: [{ ...overview, text: "Reword" }, section, sibling] }, "repeat").details)
    .toMatchObject({ requested: false });
  expect(jobs).toHaveLength(6);
  expect(notices()).toHaveLength(1);
});

it("pages dated history and exact immutable versions without waking the reporter", async () => {
  const { call, add, jobs, notices, db, grant } = fixture();
  const { direct, section, work } = add();
  let revision = work;
  for (let i = 1; i <= 6; i++) {
    if (i > 1) revision = commitChange(db, grant.owner, { op: "record", operationId: `record-${i}`, id: work.id,
      expectedRevision: revision.revision, checkpoint: `Step ${i}` });
    call({ ...direct, ownerRevision: revision.ownerRevision, parts: [{ ...overview, text: `Milestone ${i}` },
      { ...section, sourceRevision: revision.revision }] }, `set-${i}`);
    expect(await jobs[i - 1]).toMatchObject({ status: "published" });
  }
  const first = call({ op: "history" });
  expect(first.details.rows.map(row => row.info?.version)).toEqual([6, 5, 4, 3, 2]);
  expect(first.details.cursor).toBeTruthy();
  expect(call({ op: "view", cursor: first.details.cursor }).isError).toBe(true);
  const last = call({ op: "history", cursor: first.details.cursor });
  const [old] = last.details.rows;
  expect(old.info).toMatchObject({ version: 1, newerFacts: true, publishedAt: expect.stringMatching(/Z$/) });
  expect(last.text).toContain(old.info!.publishedAt);
  expect(last.text).toContain("newer facts: yes");
  expect(last.text).toContain("v1");
  const exact = call({ op: "view", version: 1 });
  expect(exact.text).toContain("Milestone 1");
  expect(call({ op: "view", reportId: old.id }).details).toEqual(exact.details);
  expect(call({ op: "view", reportId: old.id, sectionId: work.id }).details.rows).toEqual([exact.details.rows[1]]);
  expect(call({ op: "view" }).text).toContain("Milestone 6");
  expect(jobs).toHaveLength(6);
  expect(notices()).toHaveLength(6);
});

it("fits escaped historical fragments after Pi normalization and rechecks the current grant on every call", async () => {
  const { call, add, jobs, host } = fixture();
  const label = '界"\\'.repeat(1100);
  const { direct, work } = add(label);
  call(direct, "set");
  expect(await jobs[0]).toMatchObject({ status: "published" });
  const reportId = call({ op: "history" }).details.rows[0].id;
  const target = { op: "view", reportId, sectionId: work.id };
  const first = call(target);
  expect(first.details.cursor).toBeTruthy();
  let page = first;
  let json = "";
  for (let i = 0; i < 12; i++) {
    json += page.details.rows[0].text;
    if (!page.details.cursor) break;
    page = call({ ...target, cursor: page.details.cursor });
  }
  expect(JSON.parse(json).references[0].label).toBe(label);
  expect(call(target, undefined, "another").isError).toBe(true);
  host.kind = "worker";
  for (const args of [target, { ...target, cursor: first.details.cursor }, { op: "history" }, direct, { op: "refresh" }]) {
    expect(call(args, "lost")).toMatchObject({ isError: true, details: { rows: [] } });
  }
  expect(jobs).toHaveLength(1);
});

it("allows the first refresh before any work exists", async () => {
  const { call, jobs, model, notices } = fixture();
  model.resolve = () => async () => submit(overview);
  expect(call({ op: "refresh" }, "initial").details.requested).toBe(true);
  expect(await jobs[0]).toMatchObject({ status: "published", publication: { version: 1 } });
  expect(notices()).toHaveLength(1);
});

it("skips fresh refresh calls for covered facts but still publishes a linked correction", async () => {
  const { call, add, jobs, notices, model, db } = fixture();
  const { direct, section } = add();
  call(direct, "first");
  expect(await jobs[0]).toMatchObject({ status: "published" });
  const original = call({ op: "view" });
  const corrects = call({ op: "history" }).details.rows[0].id;
  model.resolve = () => {
    const parts = [section, overview];
    return async (_, prompt) => JSON.parse(prompt).more ? JSON.stringify({ next: "" }) : submit(parts.shift()!);
  };
  for (const id of ["again", "once-more"]) {
    const { requested } = call({ op: "refresh" }, id).details;
    const pending = db.prepare("SELECT group_id FROM ledger_pending").get();
    await Promise.all(jobs);
    expect({ requested, pending, jobs: jobs.length, notices: notices().length,
      causes: db.prepare("SELECT event_id FROM ledger_report_causes").pluck().all(),
      versions: db.prepare("SELECT version FROM ledger_publications").pluck().all(),
      intents: db.prepare("SELECT count(*) FROM ledger_notice_intents").pluck().get(),
    }).toEqual({ requested: false, pending: undefined, jobs: 1, notices: 1, causes: ["status:first"], versions: [1], intents: 1 });
  }
  expect(call({ op: "view" })).toEqual(original);
  const correction = { ...direct, corrects, parts: [{ ...overview, text: "Review under way" }, section] };
  call(correction, "correct");
  expect(await jobs[1]).toMatchObject({ status: "published" });
  expect(call({ op: "view" }).details.rows[0].info).toMatchObject({ version: 2, corrects });
  expect(call({ op: "view", version: 1 })).toEqual(original);
  expect(notices()).toHaveLength(2);
});

it("retries an independent pending milestone at the covered revision", async () => {
  const { call, add, jobs, notices, db, flow } = fixture();
  const { direct, work } = add();
  call(direct, "first");
  expect(await jobs[0]).toMatchObject({ status: "published" });
  const original = call({ op: "view" });
  expect(flow.request({ kind: "decision", eventId: "decision:1" })).toBe(true);
  expect(await jobs[1]).toEqual({ status: "pending" });
  const pending = () => db.prepare("SELECT group_id, requested_revision FROM ledger_pending").get();
  const group = pending();
  expect(group).toMatchObject({ requested_revision: work.ownerRevision });
  expect(call({ op: "refresh" }, "unavailable").details.requested).toBe(true);
  expect(await jobs[2]).toEqual({ status: "pending" });
  expect(pending()).toEqual(group);
  expect(call({ op: "view" })).toEqual(original);
  expect(notices()).toHaveLength(1);
});

it("requests a refresh after a change that did not start a milestone", async () => {
  const { call, add, jobs, db, grant } = fixture();
  const { direct, work } = add();
  call(direct, "first");
  expect(await jobs[0]).toMatchObject({ status: "published" });
  const updated = commitChange(db, grant.owner, { op: "update", operationId: "clarify", id: work.id,
    expectedRevision: work.revision, next: "Review evidence", reason: "Clarify the review" });
  expect(db.prepare("SELECT group_id FROM ledger_pending").get()).toBeUndefined();
  expect(call({ op: "refresh" }, "changed").details.requested).toBe(true);
  expect(await jobs[1]).toEqual({ status: "pending" });
  expect(db.prepare("SELECT requested_revision FROM ledger_pending").pluck().get()).toBe(updated.ownerRevision);
});
