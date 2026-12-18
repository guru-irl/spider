import { installLedgerDb } from "./fixtures/ledger-db";
const processAttempt = vi.hoisted(() => vi.fn((): never => { throw Error("Unexpected external operation"); }));
vi.mock("../../../subagents/src/kill-process.js", () => ({
  isProcessAlive: processAttempt, killProcessGroup: processAttempt,
  isProcessGroupAlive: processAttempt, isProcessOrGroupAlive: processAttempt,
}));

import * as native from "../../../db-core/src/native-paths";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { validateToolArguments, type ToolCall } from "@earendil-works/pi-ai";
import { afterAll, expect, it, onTestFinished, vi } from "vitest";
import {
  GLOBAL_SCHEMA,
  openDb,
  paths,
  resolveProjectReadOnlyIn,
  setGlobalDbPathForTests,
  type Db,
} from "@spider/db-core";
import { addRoamSchema } from "@spider/db-core/roam/schema";
import { scratchDbPath } from "@spider/db-core/testutil";
import type { LedgerArgs, ToolReply } from "@spider/ledger";
import * as models from "@spider/models";
import { emitStatus, RunStore } from "@spider/subagents";
import * as reminder from "../decisions/ledger-reminder";
import * as sessions from "../decisions/session";
import { openDecisionStore } from "../decisions/store";
import { clearActions, getAction, type SpiderArgs } from "../dispatch";
import spiderExtension from "../extension";
import { createLedgerAssignments } from "../ledger/assignments";
import { readLedgerSummary } from "../ledger/summary";
import * as admission from "../roam/admission";
import * as history from "../session-run-db";
import { createHostSessionFixture, hostUnitPorts } from "./fixtures/pi-events";

afterAll(() => { expect(processAttempt).not.toHaveBeenCalled(); });

const machine = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const sessionId = "parent";

function fixture() {
  const root = realpathSync(mkdtempSync(join(dirname(scratchDbPath("ledger")), "delivery-")));
  const previous = paths.globalRoot;
  const handles: Db[] = [];
  let stop: (() => Promise<void>) | undefined;
  onTestFinished(async () => {
    try { await stop?.(); }
    finally {
      clearActions();
      vi.restoreAllMocks();
      vi.useRealTimers();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      setGlobalDbPathForTests(null);
      paths.globalRoot = previous;
      for (const db of handles.reverse()) if (db.raw.open) db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
  vi.stubGlobal("fetch", processAttempt);
  vi.stubEnv("PI_SUBAGENT_CHILD", "");
  vi.stubEnv("GIT_CEILING_DIRECTORIES", root);
  const globalRoot = join(root, "global");
  mkdirSync(globalRoot);
  paths.globalRoot = globalRoot;
  setGlobalDbPathForTests(join(paths.globalRoot, "registry.db"));
  const cwd = join(root, "project");
  mkdirSync(cwd);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-01-02T09:00:00.000Z"));

  vi.spyOn(native, "discoverGit").mockReturnValue({ root: cwd, common: join(cwd, ".git"), checkedAt: 0, fingerprint: "" });
  function open(file: string) {
    const db = openDb(file);
    handles.push(db);
    return db;
  }
  const globalDb = open(join(root, "catalog.db"));
  globalDb.exec(GLOBAL_SCHEMA);
  addRoamSchema(globalDb, "global", machine);
  const project = resolveProjectReadOnlyIn(globalDb, cwd, sessionId);
  const db = open(project.dbPath);
  installLedgerDb(db, machine);
  db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES (?,1,?)").run(sessionId, machine);
  const owner = { project: project.projectKey, sessionId, home: "native" } as const;
  const gate: admission.Admission = { kind: "ordinary", home: null, blockers: [] };
  vi.spyOn(admission, "registerAdmission").mockImplementation((pi, ports) => {
    pi.on("session_start", (_, ctx) => ports.setContext?.(ctx));
    pi.on("session_shutdown", () => ports.setContext?.(undefined));
    pi.on("before_agent_start", () => {});
    return { inspect: () => gate, whenSettled: async () => gate, refreshInitialHome: async () => gate,
      close: async () => {}, freeze: async () => {}, unfreeze: async () => {} };
  });
  const { pi, hooks, ctx, sent } = createHostSessionFixture({ cwd, sessionId, hasUI: false });
  const store = openDecisionStore(db, sessionId);
  const pending: (() => void)[] = [];
  vi.spyOn(history, "openSessionHistoryDb").mockImplementation(() => ({ db: open(project.dbPath), dbPath: project.dbPath }));

  // Capture the real session and reminder hooks without starting other producers.
  const selected = new Map<string, NonNullable<ReturnType<typeof hooks.get>>>();
  function capture<T>(register: () => T) {
    const sizes = new Map(Array.from(hooks, ([name, list]) => [name, list.length] as const));
    const value = register();
    for (const [name, list] of hooks) {
      const added = list.slice(sizes.get(name) ?? 0);
      if (added.length) selected.set(name, [...selected.get(name) ?? [], ...added]);
    }
    return value;
  }
  const register = sessions.registerDecisionSessions, install = reminder.installLedgerReminder;
  vi.spyOn(sessions, "registerDecisionSessions").mockImplementation((...args) => capture(() => register(...args)));
  vi.spyOn(reminder, "installLedgerReminder").mockImplementation((...args) => capture(() => install(...args)));
  spiderExtension(pi, {
    ...hostUnitPorts,
    ledger: {
      open(directory, id) {
        if (directory !== cwd || id !== sessionId) throw Error("Unexpected project");
        return { db: open(project.dbPath), project, globalDb: open(globalDb.raw.name) };
      },
      schedule(task) { pending.push(task); },
    },
    decisions: { openStore: () => ({ store, close() {} }), fetchPullRequest: async () => ({ kind: "unavailable" } as const) },
  });
  async function lifecycle(name: string, reason: string) {
    const handlers = hooks.get(name)!;
    for (const handler of [handlers[0], handlers[name === "before_agent_start" ? 1 : 2], ...selected.get(name) ?? []]) {
      await handler({ type: name, reason }, ctx);
    }
  }
  stop = () => lifecycle("session_shutdown", "reload");
  async function compact() {
    const sourceEntry = { id: "summary", type: "compaction", summary: "Continue the reliability review" };
    Object.assign(ctx.sessionManager, { buildSessionProjection: () => ({ entries: [{ sourceEntry }], messages: [] }) });
    const before = sent.length;
    for (const handler of selected.get("session_compact") ?? []) await handler({ type: "session_compact", compactionEntry: sourceEntry }, ctx);
    expect(sent.slice(before)).toEqual([{ customType: "spider.ledger_reminder", display: false,
      content: "Check the Ledger for outstanding work. Search by topic or read one page of active items." }]);
  }

  type Tool = Parameters<Parameters<typeof spiderExtension>[0]["registerTool"]>[0];
  const tool = (pi as typeof pi & { getAllTools(): Tool[] }).getAllTools().find(t => t.name === "spider")!;
  let calls = 0;
  async function execute(args: SpiderArgs) {
    const id = `call-${++calls}`;
    const prepared = tool.prepareArguments!(args) as ToolCall["arguments"];
    const input = validateToolArguments(tool as Parameters<typeof validateToolArguments>[0],
      { type: "toolCall", id, name: tool.name, arguments: prepared }) as SpiderArgs;
    return await tool.execute(id, input, undefined, undefined, ctx) as ToolReply;
  }
  async function rows(args: SpiderArgs) {
    const reply = await execute(args);
    expect(reply.isError, reply.content[0].text).not.toBe(true);
    expect(reply.details.cursor).toBeUndefined();
    return reply.details.rows;
  }
  const ledger = (args: LedgerArgs) => rows({ ...args, action: "ledger" });
  async function track(edit: { add: string[] } | { remove: string[] }) {
    await getAction("status")!({ action: "status", op: "pr", ...edit }, {
      db, globalDb, repoDb: db, project, sessionId, cwd, pi, models,
      decisionAccess: { store, canPost: false, onChange() {} },
    });
    return store.listPullRequests().map(pr => pr.ref.url);
  }
  function verifyChange(target: { id: string; stepId: string; expectedRevision: number }) {
    const assignments = createLedgerAssignments(() => ({ db, owner }));
    const runs = new RunStore(db, globalDb, assignments.bindLedger);
    const runId = runs.create({ sessionId, agent: "worker", name: "Verifier", binding: { stageId: "single", target } }).id;
    runs.finish(runId, { status: "done" });
    emitStatus(db, { sessionId, runId, status: "done", summary: "Tests passed" });
    for (let i = 0; pending.length && i < 10; i++) pending.shift()!();
    expect(pending).toHaveLength(0);
    // A fresh consumer starts at the beginning of the same durable run, not a second status event.
    return assignments.resultsFor(db, runId);
  }
  return { start: () => lifecycle("session_start", "startup"), execute, rows, ledger, track, verifyChange, compact,
    counts: () => readLedgerSummary(db, owner, Date.now()).counts };
}

type Row = ToolReply["details"]["rows"][number];
function revision(row: Row, field = "revision") {
  const value = row.info?.[field];
  if (typeof value !== "number") throw Error(`Missing ${field} for ${row.id}`);
  return value;
}

it("keeps rollout visible after merge and compaction", async () => {
  const { start, execute, rows, ledger, track, verifyChange, compact, counts } = fixture();
  await start();
  const change = { kind: "pr", label: "Remote file tools", destination: "https://github.com/example/project/pull/42" };
  expect(await track({ add: [change.destination] })).toEqual([change.destination]);
  const [created] = await ledger({ op: "add", goal: "Ship remote file tools", next: "Verify the change",
    doneWhen: "Both running agents pass a live file check", references: [change],
    steps: ["Tests pass", "First agent reads and edits", "Second agent reads and edits"] });
  const { id } = created;
  const steps = () => ledger({ op: "steps", id });
  const evidence = () => ledger({ op: "evidence", id });
  const history = () => ledger({ op: "history", id, limit: 20 });
  const [tests, first, second] = await steps();
  const replay = verifyChange({ id, stepId: tests.id, expectedRevision: revision(created) });
  const verified = await history();
  expect(verified.filter(row => row.info?.phase === "result")).toMatchObject([
    { info: { stepId: tests.id, result: "done", time: "2026-01-02T09:00:00.000Z" } },
  ]);
  expect((await evidence()).map(row => row.info)).toContainEqual(expect.objectContaining({
    kind: "run-event", eventId: verified[0].id, destination: expect.stringMatching(/^run-event:.+/),
  }));
  expect((await steps())[0].info?.disposition).toBe("pending");
  expect(counts().active).toBe(1);

  vi.setSystemTime(new Date("2026-01-03T09:00:00.000Z"));
  const [merge] = await ledger({ op: "record", id, expectedRevision: revision(verified[0]),
    checkpoint: "Change merged", next: "Install on both machines",
    dispositions: [{ stepId: tests.id, disposition: "completed", result: "Tests passed" }] });
  expect(await track({ remove: [change.destination] })).toEqual([]);
  const merged = counts();
  expect(merged.active).toBe(1);
  expect(await ledger({ op: "list" })).toMatchObject([{ id, info: { state: "ongoing", next: "Install on both machines" } }]);
  const [installed] = await ledger({ op: "record", id, expectedRevision: revision(merge),
    checkpoint: "First machine installed build 2", next: "Install on second machine",
    dispositions: [{ stepId: first.id, disposition: "completed", result: "Build 2 passed live read and edit" }] });
  const reason = "Database check failed on second machine. Installation unchanged.";
  const next = "Check database state without repeating the install";
  const [blocked] = await ledger({ op: "block", id, expectedRevision: revision(installed), reason, next,
    waitingFor: "Database verification" });
  const [other] = await ledger({ op: "add", goal: "Fix test reliability", doneWhen: "Flaky test fixed", next: "Review the fix" });
  expect(counts().active).toBe(2);

  async function publish(latest: Row, rollout: Row, review: Row, headline: string) {
    const request = await execute({ action: "status", op: "set", ownerRevision: revision(latest, "ownerRevision"), parts: [
      { kind: "overview", text: headline, unresolvedReviewCount: 0 },
      { kind: "section", id, sourceRevision: revision(rollout), text: headline, referenceIds: (await evidence()).map(ref => ref.id) },
      { kind: "section", id: review.id, sourceRevision: revision(review), text: "Reliability fix in review", referenceIds: [] },
    ] });
    expect(request.details).toMatchObject({ requested: true });
    expect(counts().staleReport).toBe(false);
  }
  async function report(version?: number) {
    const page = await rows({ action: "status", op: "view", ...(version === undefined ? {} : { version }) });
    expect(page.map(row => row.id)).toContain(other.id);
    const section = page.find(row => row.id === id)!;
    expect(section.info?.newerFacts).toBe(version !== undefined);
    return JSON.parse(section.text);
  }
  await publish(other, blocked, other, "Remote tools merged. One machine still needs the update.");
  const current = await report();
  expect(current).toMatchObject({ state: "blocked", blocker: reason, nextAction: next });
  const originalLink = current.references.find((ref: { kind: string }) => ref.kind === "pr");
  expect(originalLink).toMatchObject(change);
  const recorded = await history();
  expect(replay()?.scanned).toBeGreaterThan(0);
  expect(await history()).toEqual(recorded);
  expect(counts().staleReport).toBe(false);
  expect(await rows({ action: "status", op: "history" })).toMatchObject([{ info: { version: 1, newerFacts: false } }]);

  const before = await ledger({ op: "list", state: "all" });
  await compact();
  expect(await ledger({ op: "list", state: "all" })).toEqual(before);
  expect(await rows({ action: "search", kinds: ["ledger"], query: "remote file tools" })).toContainEqual(
    expect.objectContaining({ id, info: expect.objectContaining({ source: "work" }) }));
  expect(await ledger({ op: "view", id })).toMatchObject([{ id, info: { state: "blocked", reason, next } }]);

  vi.setSystemTime(new Date("2026-01-04T09:00:00.000Z"));
  const [paused] = await ledger({ op: "pause", id: other.id, expectedRevision: revision(other),
    reason: "Review in progress", resumeWhen: "Reviewer replies" });
  const [resumed] = await ledger({ op: "resume", id, expectedRevision: revision(blocked),
    reason: "Database verified. Second install approved.", next: "Install second machine" });
  const [both] = await ledger({ op: "record", id, expectedRevision: revision(resumed),
    checkpoint: "Second machine installed build 2 but its agent still runs build 1", next: "Verify remaining agent" });
  const [remaining] = await ledger({ op: "list" });
  expect(remaining.id).toBe(id);
  const partial = remaining.info!;
  expect(partial.next).toBe("Verify remaining agent");
  expect(counts().active).toBe(1);
  const early = await execute({ action: "ledger", op: "deliver", id, expectedRevision: revision(both),
    outcome: "Both machines installed", verification: { kind: "install", label: "Files present", destination: "check:install" } });
  expect(early.isError).toBe(true);
  expect(early.content[0].text).toContain("Resolve every required step");
  expect((await steps())[2].info?.disposition).toBe("pending");
  expect(counts().ended).toBe(0);

  const verification = { kind: "live-use", label: "Build 2 read and edit on both agents", destination: "https://example.org/checks/live" };
  const outcome = "Both running agents loaded build 2 and passed read and edit checks";
  const [closed] = await ledger({ op: "deliver", id, expectedRevision: revision(both), outcome, verification,
    dispositions: [{ stepId: second.id, disposition: "completed", result: "Build 2 passed live read and edit" }] });
  const delivered = counts();
  expect(delivered.active).toBe(0);
  expect(delivered).toMatchObject({ paused: 1, ended: 1 });
  expect(await ledger({ op: "list" })).toEqual([]);
  expect((await steps()).map(row => row.info?.disposition)).toEqual(["completed", "completed", "completed"]);
  const events = await history();
  expect(events.slice(-recorded.length)).toEqual(recorded);
  expect(events[0].info).toMatchObject({ phase: "deliver", result: outcome, time: "2026-01-04T09:00:00.000Z" });
  expect(events).toContainEqual(expect.objectContaining({ text: "Change merged", info: expect.objectContaining({ time: "2026-01-03T09:00:00.000Z" }) }));
  expect(events).toContainEqual(expect.objectContaining({ info: expect.objectContaining({ phase: "block", reason }) }));
  expect(await ledger({ op: "evidence", id, eventId: events[0].id })).toMatchObject([
    { text: verification.label, info: { role: "verification", kind: verification.kind, destination: verification.destination } },
  ]);
  await publish(closed, closed, paused, "Done: both agents passed live file checks.");
  expect(await report()).toMatchObject({ state: "delivered", nextAction: null, outcome,
    references: expect.arrayContaining([expect.objectContaining({ ...verification, role: "verification" })]) });
  expect(await rows({ action: "status", op: "history" })).toMatchObject([
    { info: { version: 2, newerFacts: false, publishedAt: "2026-01-04T09:00:00.000Z" } },
    { info: { version: 1, newerFacts: true, publishedAt: "2026-01-03T09:00:00.000Z" } },
  ]);
  const historical = await report(1);
  expect(historical).toMatchObject({ state: "blocked", blocker: reason, nextAction: next });
  const historicalLink = historical.references.find((ref: { kind: string }) => ref.kind === "pr");
  expect(historicalLink).toEqual(originalLink);
});
