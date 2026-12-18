import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { validateToolArguments, type ToolCall } from "@earendil-works/pi-ai";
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
import { expect, it, onTestFinished, vi } from "vitest";
import { commitChange } from "@spider/ledger";
import { SPIDER_PARAMETERS, SPIDER_TOOL_INPUT } from "../extension";
import { createLedgerAuthority, type LedgerHostSession } from "../ledger/authority";
import { createReportFlow, type ReportOutcome } from "../ledger/report-flow";
import { makeStatusAction } from "../ledger/status-action";
import { toToolResult } from "../result";

const tool = { ...SPIDER_TOOL_INPUT, description: "" };
function validate(args: ToolCall["arguments"]) {
  const prepared = SPIDER_TOOL_INPUT.prepareArguments(args) as ToolCall["arguments"];
  return validateToolArguments(tool, { type: "toolCall", id: "call", name: tool.name, arguments: prepared });
}
const overview = { kind: "overview", text: "Review open", unresolvedReviewCount: 0 } as const;

function fixture(label = "Proof") {
  const root = realpathSync(mkdtempSync(join(dirname(scratchDbPath("ledger")), "status-contract-")));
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
  installLedgerSchema(db);
  installLedgerReviewSchema(db);
  installLedgerSnapshotSchema(db);
  installLedgerPublicationSchema(db);
  db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES ('parent',1,?)").run(machine);
  const host: LedgerHostSession = { kind: "parent", db, globalDb, ctx: { cwd, sessionManager: { getSessionId: () => "parent" } },
    admission: { kind: "ordinary", home: null, blockers: [] } };
  const current = createLedgerAuthority(() => host);
  const grant = current()!;
  const flow = createReportFlow(grant, {
    historyDbPath: dbPath, signal: lifetime.signal, maxTurns: 12, timeoutMs: 30_000,
    skills: { "status-report": "Report", "show-me-your-work": "Evidence", unslop: "Edit", bro: "Plain" },
    resolveModel: () => undefined, track: job => jobs.push(job),
  });
  const handle = makeStatusAction(grant, current, flow);
  const callValidated = (parsed: ReturnType<typeof validate>, toolCallId = "call") => {
    const reply = handle(parsed, { sessionId: "parent", toolCallId });
    expect(Buffer.byteLength(JSON.stringify(toToolResult(reply)))).toBeLessThanOrEqual(8192);
    return reply;
  };
  const call = (args: ToolCall["arguments"], toolCallId = "call") => callValidated(validate(args), toolCallId);
  const work = commitChange(db, grant.owner, { op: "add", operationId: "add", goal: "Ship", doneWhen: "Verified",
    next: "Review", references: [{ kind: "check", label, destination: "check:1" }] });
  const referenceIds = db.prepare("SELECT id FROM ledger_references WHERE work_id=?").pluck().all(work.id) as string[];
  const section = { kind: "section", id: work.id, sourceRevision: work.revision, text: "Review open", referenceIds } as const;
  const draft = { action: "status", op: "set", ownerRevision: work.ownerRevision, parts: [overview, section] };
  return { call, callValidated, draft, section, db, jobs, work, grant };
}

it("passes explicit direct evidence through Pi and reads the published version and its section", async () => {
  const { call, draft, section, jobs } = fixture();
  expect(validate(draft)).toEqual(draft);
  expect(call(draft, "first").details).toMatchObject({ requested: true });
  expect(await jobs[0]).toMatchObject({ status: "published" });
  const history = call({ action: "status", op: "history" });
  expect(history.details.rows[0].info).toMatchObject({ version: 1, newerFacts: false });
  const reportId = history.details.rows[0].id;
  const latest = call({ action: "status", op: "view" });
  expect(latest.text).toContain("Review open");
  expect(call({ action: "status", op: "view", version: 1 })).toEqual(latest);
  expect(call({ action: "status", op: "view", reportId, sectionId: section.id }).text).toContain(section.referenceIds[0]);
  expect(call({ ...draft, corrects: reportId }, "correct").details).toMatchObject({ requested: true });
  expect(await jobs[1]).toMatchObject({ status: "published" });
  expect(call({ action: "status", op: "view" }).details.rows[0].info).toMatchObject({ version: 2, corrects: reportId });
});

it("leaves reports unpublished when a structurally valid draft omits evidence or has a stale owner revision", async () => {
  const { call, draft, section, jobs } = fixture();
  const missingEvidence = { ...draft, parts: [overview, { ...section, referenceIds: [] }] };
  const stale = { ...draft, ownerRevision: draft.ownerRevision + 1 };
  for (const [i, request] of [missingEvidence, stale].entries()) {
    expect(call(request, `bad-${i}`).details).toMatchObject({ requested: true });
    expect(await jobs[i]).toEqual({ status: "pending" });
    expect(call({ action: "status", op: "history" }).details.rows).toEqual([]);
  }
  expect(call(draft, "complete").details).toMatchObject({ requested: true });
  expect(await jobs[2]).toMatchObject({ status: "published" });
  expect(call({ action: "status", op: "view" }).text).toContain(section.referenceIds[0]);
});

it("preserves refresh intent and accepts paused work and empty explicit evidence", async () => {
  const { call, draft, jobs } = fixture();
  expect(call({ action: "status", op: "refresh" }, "refresh").details).toMatchObject({ requested: true });
  expect(await jobs[0]).toEqual({ status: "pending" });
  expect(call({ action: "status", op: "refresh" }, "refresh").details).toMatchObject({ requested: false });
  const paused = { kind: "paused", id: "work-id", sourceRevision: 1 };
  const section = { kind: "section", id: "second-id", sourceRevision: 1, text: "Working", referenceIds: [] };
  const args = { ...draft, parts: [{ ...overview, text: "Line one\nLine two" }, paused, section] };
  expect(validate(args)).toEqual(args);
});

it("exposes the registered input definition and direct draft fields to the calling model", () => {
  expect(SPIDER_TOOL_INPUT.prepareArguments).toBeTypeOf("function");
  expect(SPIDER_TOOL_INPUT.parameters).toBe(SPIDER_PARAMETERS);
  for (const key of ["version", "reportId", "sectionId", "ownerRevision", "parts", "corrects"]) {
    expect(SPIDER_PARAMETERS.properties).toHaveProperty(key);
  }
});

it("pages immutable history through Pi without mixing selectors or following cursors automatically", async () => {
  const { call, draft, section, db, jobs, work, grant } = fixture();
  let revision = work;
  for (let i = 1; i <= 6; i++) {
    if (i > 1) revision = commitChange(db, grant.owner, { op: "record", operationId: `record-${i}`, id: work.id,
      expectedRevision: revision.revision, checkpoint: `Step ${i}` });
    const request = { ...draft, ownerRevision: revision.ownerRevision,
      parts: [{ ...overview, text: `Milestone ${i}` }, { ...section, sourceRevision: revision.revision }] };
    expect(call(request, `set-${i}`).details).toMatchObject({ requested: true });
    expect(await jobs[i - 1]).toMatchObject({ status: "published" });
  }
  const first = call({ action: "status", op: "history" });
  expect(first.details.rows.map(row => row.info?.version)).toEqual([6, 5, 4, 3, 2]);
  expect(first.details.cursor).toBeTruthy();
  const last = call({ action: "status", op: "history", cursor: first.details.cursor! });
  expect(last.details.rows.map(row => row.info?.version)).toEqual([1]);
  expect(last.details.rows[0].info).toMatchObject({ version: 1, newerFacts: true, publishedAt: expect.stringMatching(/Z$/) });
  expect(call({ action: "status", op: "view", reportId: last.details.rows[0].id }).text).toContain("Milestone 1");
  expect(call({ action: "status", op: "view", cursor: first.details.cursor! }).isError).toBe(true);
  expect(jobs).toHaveLength(6);
});

it("reconstructs a large escaped section from selector-bound, byte-limited pages", async () => {
  const label = '界"\\\\'.repeat(1100);
  const { call, draft, jobs, section } = fixture(label);
  call(draft, "set");
  expect(await jobs[0]).toMatchObject({ status: "published" });
  const reportId = call({ action: "status", op: "history" }).details.rows[0].id;
  const target = { action: "status", op: "view", reportId, sectionId: section.id };
  let page = call(target);
  expect(page.details.cursor).toBeTruthy();
  let json = "";
  for (let i = 0; i < 12; i++) {
    json += page.details.rows[0].text;
    if (!page.details.cursor) break;
    page = call({ ...target, cursor: page.details.cursor });
  }
  expect(page.details.cursor).toBeUndefined();
  expect(JSON.parse(json).references[0].label).toBe(label);
  expect(jobs).toHaveLength(1);
});

it("rejects mixed selectors, wrong operation fields and authority overrides at the public boundary", () => {
  const cases: ToolCall["arguments"][] = [
    { action: "status" }, { action: "status", op: "post" },
    { action: "status", op: "view", sectionId: "work" },
    { action: "status", op: "view", version: 1, reportId: "report" },
    { action: "status", op: "history", version: 1 }, { action: "status", op: "refresh", cursor: "page" },
    { action: "status", op: "refresh", session: "other" }, { action: "status", op: "view", owner: "other" },
    { action: "status", op: "refresh", add: null },
    { action: "status", op: "refresh", session: null }, { action: "status", op: "history", limit: null },
    { action: "status", op: "set", headline: "Ready", now: ["Working"], next: ["Ship"] },
  ];
  for (const args of cases) expect(() => validate(args), JSON.stringify(args)).toThrow(/Validation failed/);
});

it("never turns malformed status values into a different request or fabricated evidence", () => {
  const { callValidated, draft, section, db, jobs } = fixture();
  const malformed: ToolCall["arguments"][] = [
    { action: "status", op: "view", version: "1" }, { action: "status", op: "view", version: 1.5 },
    { action: "status", op: "view", version: 0 }, { action: "status", op: "view", version: Number.MAX_SAFE_INTEGER + 1 },
    { action: "status", op: "view", version: null }, { action: "status", op: "view", reportId: null },
    { action: "status", op: "view", cursor: null }, { action: "status", op: "view", cursor: " " },
    { action: "status", op: "view", cursor: "x".repeat(4097) }, { action: "status", op: "view", reportId: 5 },
    { ...draft, ownerRevision: String(draft.ownerRevision) }, { ...draft, ownerRevision: 0 },
    { ...draft, ownerRevision: Number.MAX_SAFE_INTEGER + 1 }, { ...draft, corrects: null },
    { ...draft, next: null }, { ...draft, headline: null }, { ...draft, done: null },
    { ...draft, parts: overview }, { ...draft, parts: [] }, { ...draft, parts: [section] },
    { ...draft, parts: [{ ...overview, unresolvedReviewCount: "0" }, section] },
    { ...draft, parts: [{ ...overview, unresolvedReviewCount: -1 }, section] },
    { ...draft, parts: [{ kind: "overview", text: "Review" }, section] },
    { ...draft, parts: [overview, { ...section, sourceRevision: "1" }] },
    { ...draft, parts: [overview, { ...section, sourceRevision: Number.MAX_SAFE_INTEGER + 1 }] },
    { ...draft, parts: [overview, { ...section, id: 5 }] },
    { ...draft, parts: [overview, { ...section, text: true }] },
    { ...draft, parts: [overview, { ...section, referenceIds: section.referenceIds[0] }] },
    { ...draft, parts: [overview, { ...section, referenceIds: [17] }] },
    { ...draft, parts: [overview, { ...section, referenceIds: [null] }] },
    { ...draft, parts: [overview, { ...section, referenceIds: ["  "] }] },
    { ...draft, parts: [overview, { ...section, referenceIds: "all" }] },
    { ...draft, parts: [overview, { ...section, referenceIds: null }] },
    { ...draft, parts: [overview, { ...section, extra: true }] },
    { ...draft, parts: [overview, { kind: "section", id: section.id, sourceRevision: 1, text: "Work" }] },
    { ...draft, parts: [overview, { kind: "paused", id: section.id }] },
    { ...draft, parts: [{ ...overview, text: "   " }, section] },
    { ...draft, parts: [{ ...overview, text: '"\\\\'.repeat(5000) }, section] },
    { ...draft, parts: [overview, { ...section, id: "a\0b" }] },
    { ...draft, parts: [overview, overview, section] },
  ];
  const before = db.prepare("SELECT total_changes()").pluck().get();
  for (const args of malformed) {
    let parsed: ReturnType<typeof validate> | undefined;
    try { parsed = validate(args); } catch (error) {
      expect(error, JSON.stringify(args)).toBeInstanceOf(Error);
      expect((error as Error).message, JSON.stringify(args)).toContain("Validation failed");
      continue;
    }
    expect(callValidated(parsed, "invalid"), JSON.stringify(args)).toMatchObject({ isError: true });
  }
  expect(jobs).toHaveLength(0);
  expect(db.prepare("SELECT total_changes()").pluck().get()).toBe(before);
});

it("keeps PR lists and decisions distinct from direct reports", () => {
  const calls: ToolCall["arguments"][] = [
    { action: "status", op: "pr" }, { action: "status", op: "pr", add: ["12"], remove: ["10"] },
    { action: "ask", op: "update", id: "D1", recommended: null },
    { action: "search", query: "report", kinds: ["status"], cursor: "next" },
  ];
  for (const args of calls) expect(validate(args)).toEqual(args);
  expect(validate({ action: "status", op: "pr", add: null })).toEqual({ action: "status", op: "pr" });
  expect(validate({ action: "status", op: "pr", add: "12" })).toEqual({ action: "status", op: "pr", add: ["12"] });
  expect(validate({ action: "search", query: "report", cursor: 42 })).toEqual({ action: "search", query: "report", cursor: "42" });
  expect(validate({ action: "search", query: "report", cursor: null })).toEqual({ action: "search", query: "report" });
  expect(validate({ action: "ask", op: "update", id: "D1", title: null })).toEqual({ action: "ask", op: "update", id: "D1" });
});
