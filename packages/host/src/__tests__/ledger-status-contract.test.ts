import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ExtensionContext, SessionEntry, SessionHeader } from "@earendil-works/pi-coding-agent";
import { validateToolArguments, type ToolCall } from "@earendil-works/pi-ai";
import { openDb, resolveProjectReadOnlyIn, type Db } from "@spider/db-core";
import { installLedgerDb } from "./fixtures/ledger-db";
import { scratchDbPath } from "@spider/db-core/testutil";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { commitChange } from "@spider/ledger";
import { SPIDER_PARAMETERS, SPIDER_TOOL_INPUT } from "../extension";
import { createLedgerAuthority, type LedgerHostSession } from "../ledger/authority";
import { createReportFlow, type ReportOutcome } from "../ledger/report-flow";
import { createReportPreferences } from "../ledger/report-preferences";
import { billingTime, windowedHistory } from "./fixtures/windowed-session";
import { makeStatusAction } from "../ledger/status-action";
import { toToolResult } from "../result";

// The synthetic project is a plain directory. Do not probe the enclosing checkout.
vi.mock(import("../../../db-core/src/native-paths"), () => ({ discoverGit: () => ({ checkedAt: 0, fingerprint: "" }) }));

beforeEach(() => { vi.stubEnv("PI_SUBAGENT_CHILD", "0"); });
afterEach(() => { vi.unstubAllEnvs(); });

const tool = { ...SPIDER_TOOL_INPUT, description: "" };
function validate(args: ToolCall["arguments"]) {
  const prepared = SPIDER_TOOL_INPUT.prepareArguments(args) as ToolCall["arguments"];
  return validateToolArguments(tool, { type: "toolCall", id: "call", name: tool.name, arguments: prepared });
}
const overview = { kind: "overview", text: "Review open", unresolvedReviewCount: 0 } as const;

function fixture(label = "Proof", sessionId = "parent") {
  const root = realpathSync(mkdtempSync(join(dirname(scratchDbPath("ledger")), "status-contract-")));
  const handles: Db[] = [];
  const lifetime = new AbortController();
  const jobs: Promise<ReportOutcome>[] = [];
  onTestFinished(async () => {
    lifetime.abort();
    await Promise.allSettled(jobs);
    try { for (const db of handles.reverse()) db.close(); }
    finally { rmSync(root, { recursive: true, force: true }); }
  });
  const machine = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const globalDb = openDb(join(root, "catalog.db"));
  handles.push(globalDb);
  installLedgerDb(globalDb, machine, "global");
  const cwd = join(root, "selected");
  mkdirSync(cwd);
  const project = resolveProjectReadOnlyIn(globalDb, cwd, sessionId);
  const { dbPath } = project;
  const db = openDb(dbPath);
  handles.push(db);
  installLedgerDb(db, machine);
  db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES (?,1,?)").run(sessionId, machine);
  const host: LedgerHostSession & { admission: { kind: string; home: null; blockers: never[] } } = { kind: "parent", db, project, ctx: { cwd, sessionManager: { getSessionId: () => sessionId } },
    admission: { kind: "ordinary", home: null, blockers: [] } };
  const current = createLedgerAuthority(() => host.admission.kind === "ordinary" ? host : undefined);
  const grant = current()!;
  const resolveModel = vi.fn(() => undefined);
  const flow = createReportFlow(grant, {
    historyDbPath: dbPath, noticeAuthor: () => "Quill", signal: lifetime.signal, maxTurns: 12, timeoutMs: 30_000,
    skills: { "status-report": "Report", "show-me-your-work": "Evidence", unslop: "Edit", bro: "Plain" },
    resolveModel, track: job => jobs.push(job),
  });
  const handle = makeStatusAction(grant, current, flow);
  const callValidated = (parsed: ReturnType<typeof validate>, toolCallId = "call") => {
    const reply = handle(parsed, { sessionId, toolCallId });
    expect(Buffer.byteLength(JSON.stringify(toToolResult(reply)))).toBeLessThanOrEqual(8192);
    return reply;
  };
  const call = (args: ToolCall["arguments"], toolCallId = "call") => callValidated(validate(args), toolCallId);
  const work = commitChange(db, grant.owner, { op: "add", operationId: "add", goal: "Ship", doneWhen: "Verified",
    next: "Review", references: [{ kind: "check", label, destination: "check:1" }] });
  const referenceIds = db.prepare("SELECT id FROM ledger_references WHERE work_id=?").pluck().all(work.id) as string[];
  const section = { kind: "section", id: work.id, sourceRevision: work.revision, text: "Review open", referenceIds } as const;
  const draft = { action: "status", op: "set", ownerRevision: work.ownerRevision, parts: [overview, section] };
  return { call, callValidated, draft, section, db, jobs, work, grant, host, current, flow, resolveModel };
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

const preferences = { action: "status", op: "preferences" } as const;
const defaults = { instructions: "", table: false };
const note = { instructions: "Lead with blockers.", table: true };

it("passes status preferences through Pi without converting false or dropping the empty reset", () => {
  const patches: ToolCall["arguments"][] = [{}, note, { table: false }, { instructions: "" }, defaults, { instructions: ` ${"界".repeat(170)}ab ` }];
  for (const patch of patches) {
    const args = { ...preferences, ...patch };
    expect(validate(args)).toEqual(args);
  }
  expect(SPIDER_PARAMETERS.properties.op.description).toContain("preferences");
  expect(() => validate({ action: "search", op: "preferences" })).toThrow(/Validation failed/);
  for (const op of ["view", "refresh", "pr"]) expect(() => validate({ action: "status", op, table: false })).toThrow(/Validation failed/);
});

it("saves only for the current parent without requesting a report or disclosing the note on write", () => {
  const { grant, current, flow, db, jobs, resolveModel, host } = fixture();
  const { store, entries, notify } = session();
  const handle = makeStatusAction(grant, current, flow, store);
  const ctx = { sessionId: "parent", toolCallId: "save" };
  const update = { ...preferences, ...note };
  const before = db.prepare("SELECT total_changes()").pluck().get();
  const saved = handle(update, ctx);
  expect(saved.isError, saved.text).not.toBe(true);
  expect(JSON.stringify(saved)).not.toContain(note.instructions);
  expect(JSON.parse(handle(preferences, ctx).text)).toEqual(note);
  expect(handle({ ...preferences, table: false }, { sessionId: "parent" }).isError).toBe(true);
  const revoked = makeStatusAction({ ...grant, assertCanWrite() { throw Error("retired"); } }, current, flow, store);
  expect(revoked({ ...preferences, table: false }, ctx).isError).toBe(true);
  for (const args of [preferences, update]) {
    expect(handle(args, { ...ctx, sessionId: "other" }).isError).toBe(true);
  }
  host.kind = "worker";
  for (const args of [preferences, update]) expect(handle(args, ctx).isError).toBe(true);
  host.kind = "parent";
  expect(current()).toBeDefined();
  for (const args of [preferences, update]) expect(handle(args, ctx).isError).toBe(true);
  expect(entries).toHaveLength(1);
  expect(notify).not.toHaveBeenCalled();
  expect(db.prepare("SELECT total_changes()").pluck().get()).toBe(before);
  expect(jobs).toHaveLength(0);
  expect(resolveModel).not.toHaveBeenCalled();
});

it("rejects invalid preference patches before Pi can coerce them and again at direct dispatch", () => {
  const { grant, current, flow } = fixture();
  const { store, entries } = session();
  const handle = makeStatusAction(grant, current, flow, store);
  for (const patch of [
    { table: "false" }, { table: 1 }, { table: null }, { instructions: true }, { instructions: null },
    { instructions: "\ud800" }, { instructions: "界".repeat(171) }, { instructions: "\u001b[31m" }, { instructions: "a\u0085b" },
    { sessionId: "parent" }, { session: "other" }, { cursor: "next" }, { extra: true },
  ]) {
    const args = { ...preferences, ...note, ...patch };
    expect(() => SPIDER_TOOL_INPUT.prepareArguments(args), JSON.stringify(patch)).toThrow(/Validation failed/);
    expect(handle(args, { sessionId: "parent", toolCallId: "save" }).isError).toBe(true);
  }
  expect(entries).toHaveLength(0);
  expect(store.read()).toEqual(defaults);
});

function session(entries: SessionEntry[] = [], header: Partial<SessionHeader> = {}, windowed = false) {
  const identity: SessionHeader = { type: "session", id: "parent", cwd: "/project", timestamp: billingTime, ...header };
  const notify = vi.fn();
  const manager = {
    getSessionId: () => identity.id,
    getHeader: () => identity,
    getSessionFile: (): string | undefined => "/sessions/active.jsonl",
    getEntries: () => {
      if (windowed) throw Error("Stock history not available");
      return entries.slice();
    },
    ...(windowed ? windowedHistory(() => entries, () => entries.at(-1)?.id ?? null) : {}),
  };
  const ctx = { sessionManager: manager, ui: { notify } } as unknown as ExtensionContext;
  const pi = { appendEntry(customType: string, data?: unknown) {
    entries.push({ type: "custom", id: String(entries.length), parentId: entries.at(-1)?.id ?? null,
      timestamp: billingTime, customType, data: structuredClone(data) });
  } };
  const activate = () => createReportPreferences(pi, ctx);
  return { store: activate(), activate, entries, manager, pi, notify, identity };
}

it("does not scan the session at startup or reread it for each report section", () => {
  const { store, manager, activate } = session();
  store.update(note);
  const history = vi.spyOn(manager, "getEntries");
  const resumed = activate();
  expect(history).not.toHaveBeenCalled();
  expect(resumed.read()).toEqual(note);
  expect(resumed.read()).toEqual(note);
  expect(history).toHaveBeenCalledOnce();
});

it.each([false, true])("round trips trimmed notes and a reset across compaction (windowed: %s)", windowed => {
  const { grant, current, flow } = fixture();
  const { entries, store } = session([], {}, windowed);
  const handle = makeStatusAction(grant, current, flow, store);
  const call = (patch: ToolCall["arguments"]) => {
    const reply = handle(validate({ ...preferences, ...patch }), { sessionId: "parent", toolCallId: "prefs" });
    expect(reply.isError, reply.text).not.toBe(true);
    return reply.text;
  };
  const long = "界".repeat(170) + "ab";
  expect(JSON.parse(call({}))).toEqual(defaults);
  call({ instructions: `  ${long} `, table: true });
  call({ instructions: long });
  expect(entries).toHaveLength(1);
  expect(JSON.parse(call({}))).toEqual({ instructions: long, table: true });
  call({ table: false });
  expect(JSON.parse(call({}))).toEqual({ instructions: long, table: false });
  call({ instructions: note.instructions });
  call({ table: true });
  entries.push({ type: "custom", customType: "other", id: "kept", parentId: entries.at(-1)!.id, timestamp: billingTime },
    { type: "compaction", id: "compact", parentId: "kept", firstKeptEntryId: "kept", summary: "Summary", tokensBefore: 50, timestamp: billingTime });
  const resumed = session(structuredClone(entries), { cwd: "/moved" }, windowed);
  expect(resumed.store.read()).toEqual(note);
  resumed.store.update({ instructions: "" });
  expect(resumed.store.read()).toEqual({ instructions: "", table: true });
  resumed.store.update(defaults);
  expect(resumed.activate().read()).toEqual(defaults);
});

it("keeps two active parents independent even if the second can see copied entries", () => {
  const first = fixture();
  const second = fixture("Proof", "other");
  const primary = session();
  const save = makeStatusAction(first.grant, first.current, first.flow, primary.store);
  expect(save({ ...preferences, ...note }, { sessionId: "parent", toolCallId: "one" }).isError).not.toBe(true);
  const other = session(structuredClone(primary.entries), { id: "other" });
  const handle = makeStatusAction(second.grant, second.current, second.flow, other.store);
  const ctx = { sessionId: "other", toolCallId: "two" };
  expect(JSON.parse(handle(preferences, ctx).text)).toEqual(defaults);
  expect(handle({ ...preferences, table: true }, ctx).isError).not.toBe(true);
  expect(other.activate().read()).toEqual({ ...defaults, table: true });
  expect(primary.activate().read()).toEqual(note);
});

it("isolates copied history by session and header, including a fork that reuses the parent ID", () => {
  const parent = session();
  parent.store.update(note);
  const copied = structuredClone(parent.entries);
  expect(session().store.read()).toEqual(defaults);
  expect(session(copied, { id: "other" }).store.read()).toEqual(defaults);
  expect(session(copied, { timestamp: "2026-10-05T12:00:00.000Z" }).store.read()).toEqual(defaults);
  const timestamp = "2026-10-06T12:00:00.000Z";
  const fork = session(copied, { timestamp, parentSession: "/private/parent.jsonl" });
  expect(fork.store.read()).toEqual(defaults);
  const own = { instructions: "List checks first.", table: true };
  fork.store.update({ table: true });
  expect(fork.activate().read()).toEqual({ instructions: "", table: true });
  fork.store.update(own);
  expect(fork.activate().read()).toEqual(own);
  expect(JSON.stringify(copied)).not.toContain("/private/");
  expect(session(copied).store.read()).toEqual(note);
  expect(session(copied, { timestamp: "2026-10-07T12:00:00.000Z", parentSession: "/private/other.jsonl" }).store.read()).toEqual(defaults);
  for (const header of [{ timestamp, cwd: "/moved", parentSession: "/new/parent.jsonl" }, { timestamp, cwd: "/moved" }]) {
    expect(session(structuredClone(copied), header).store.read()).toEqual(own);
  }
  parent.identity.timestamp = "2026-10-05T12:00:00.000Z";
  expect(parent.store.read()).toEqual(defaults);
  expect(() => parent.store.update(defaults)).toThrow();
  expect(parent.entries).toHaveLength(1);
});

it("does not expose or modify copied history from a child process", () => {
  const { store, entries, activate } = session();
  store.update(note);
  vi.stubEnv("PI_SUBAGENT_CHILD", "1");
  const child = activate();
  expect(child.read()).toEqual(defaults);
  expect(() => child.update(defaults)).toThrow();
  expect(entries).toHaveLength(1);
});

it("refuses invalid values before appending even on the storage boundary", () => {
  const { store, entries } = session();
  store.update(note);
  expect(() => store.update({ instructions: "a".repeat(513), table: false })).toThrow();
  expect(entries).toHaveLength(1);
  expect(store.read()).toEqual(note);
});

it("reports unavailable preferences safely and retries until history recovers", () => {
  const { grant, current, flow } = fixture();
  const { manager, store, activate, notify } = session();
  store.update(note);
  const history = manager.getEntries;
  manager.getEntries = () => { throw Error(note.instructions); };
  const resumed = activate();
  const handle = makeStatusAction(grant, current, flow, resumed);
  const read = () => handle(preferences, { sessionId: "parent" });
  for (let i = 0; i < 2; i++) {
    const result = read();
    expect(result).toMatchObject({ isError: true, text: expect.stringMatching(/cannot.*preferences/i) });
    expect(JSON.stringify(result)).not.toContain(note.instructions);
    expect(resumed.read()).toEqual(defaults);
  }
  expect(notify).toHaveBeenCalledOnce();
  manager.getEntries = history;
  expect(JSON.parse(read().text)).toEqual(note);
  expect(resumed.read()).toEqual(note);
  expect(notify).toHaveBeenCalledOnce();
});

it("refuses to describe a damaged reset as known defaults until repaired", () => {
  const { grant, current, flow } = fixture();
  const { entries, store, activate, notify } = session();
  store.update(note);
  store.update(defaults);
  const reset = entries.at(-1)!;
  if (reset.type !== "custom") throw Error("Expected reset");
  reset.data = { ...reset.data as object, table: null };
  const resumed = activate();
  const handle = makeStatusAction(grant, current, flow, resumed);
  const ctx = { sessionId: "parent", toolCallId: "repair" };
  expect(resumed.read()).toEqual(defaults);
  const result = handle(preferences, ctx);
  expect(result).toMatchObject({ isError: true, text: expect.stringMatching(/cannot.*preferences/i) });
  expect(JSON.stringify(result)).not.toContain(note.instructions);
  expect(handle({ ...preferences, table: true }, ctx).isError).toBe(true);
  expect(notify).toHaveBeenCalledOnce();
  expect(handle({ ...preferences, ...defaults }, ctx).isError).not.toBe(true);
  expect(JSON.parse(handle(preferences, ctx).text)).toEqual(defaults);
  expect(activate().read()).toEqual(defaults);
});

it("does not resurrect a previous note behind a malformed latest snapshot", () => {
  const { entries, store } = session();
  store.update(note);
  const last = entries.at(-1)!;
  if (last.type !== "custom") throw Error("Expected a persisted custom entry");
  expect(last.data).toMatchObject({ version: 1, sessionId: "parent", ...note });
  for (const change of [{ extra: true }, { version: 2 }, { instructions: "a\0b" }, { table: "false" }, { lineage: null }, { sessionId: null }]) {
    const data = { ...last.data as object, ...change };
    const restored = session([...entries, { ...last, id: "bad", parentId: last.id, data }]);
    expect(restored.store.read()).toEqual(defaults);
    expect(restored.notify).toHaveBeenCalledWith(expect.any(String), "warning");
    expect(JSON.stringify(restored.notify.mock.calls)).not.toContain(note.instructions);
    expect(() => restored.store.update({ table: false })).toThrow();
    expect(restored.entries).toHaveLength(2);
    restored.store.update(defaults);
    expect(restored.entries).toHaveLength(3);
    expect(restored.activate().read()).toEqual(defaults);
  }
});

it("refuses ephemeral and unreadable storage and warns without exposing underlying errors", () => {
  const partial = session([], {}, true);
  partial.manager.iterateHistoryMetadata = () => { throw Error("Incomplete history"); };
  const windowed = partial.activate();
  expect(windowed.read()).toEqual(defaults);
  expect(partial.notify).toHaveBeenCalledWith(expect.any(String), "warning");
  expect(() => windowed.update(note)).toThrow();
  expect(partial.entries).toHaveLength(0);
  const { manager, activate, notify, entries } = session();
  manager.getEntries = () => { throw Error(note.instructions); };
  const unavailable = activate();
  expect(unavailable.read()).toEqual(defaults);
  expect(notify).toHaveBeenCalledWith(expect.any(String), "warning");
  expect(JSON.stringify(notify.mock.calls)).not.toContain(note.instructions);
  expect(() => unavailable.update({ table: true })).toThrow();
  expect(() => unavailable.update(note)).toThrow();
  manager.getEntries = () => [];
  manager.getSessionFile = () => undefined;
  expect(() => activate().update(note)).toThrow();
  expect(entries).toHaveLength(0);
});

it("does not acknowledge an ignored append or one that leaves a different latest entry", () => {
  const { grant, current, flow } = fixture();
  const { pi, store, activate } = session();
  store.update(note);
  const append = pi.appendEntry;
  for (const replacement of [() => {}, () => { throw Error(note.instructions); },
    (type: string, data?: unknown) => append(type, { ...data as object, instructions: "Different" })]) {
    pi.appendEntry = replacement;
    const handle = makeStatusAction(grant, current, flow, activate());
    const reply = handle({ ...preferences, ...defaults }, { sessionId: "parent", toolCallId: "save" });
    expect(reply.isError).toBe(true);
    expect(JSON.stringify(reply)).not.toContain(note.instructions);
    expect(activate().read()).not.toEqual(defaults);
  }
});
