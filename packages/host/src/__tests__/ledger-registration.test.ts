import { convertNative, installHome } from "./fixtures/ledger-upgrade";
import { dirname } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { expect, it, onTestFinished, vi } from "vitest";
import { openDbReadOnlyAt, type Db } from "@spider/db-core";
import { openDecisionStore } from "../decisions/store";
import { parsePullRequest } from "../decisions/pull-requests";
import { emitStatus, RunStore } from "@spider/subagents";
import type { SessionId } from "../../../herdr/src/contracts.js";
import { commitChange, fitReply, readWork, searchLedger } from "@spider/ledger";
import { readNotifications } from "../notifications/store";
import { getAction, type SpiderArgs } from "../dispatch";
import { createLedgerAssignments } from "../ledger/assignments";
import { readLedgerScreen } from "../ledger/screen-read";
import { registerStructuredTools, type AdapterTool } from "../structured-results";
import { fixture, sessionId, add, machine } from "./ledger-parent-fixture";

it("reports the store when a conversion is unfinished and accepts work after recovery", async () => {
  const f = fixture();
  const proof = f.db.prepare("SELECT proof FROM roam_ledger_upgrade WHERE k=?").pluck().get('["store"]');
  f.db.prepare("UPDATE roam_ledger_upgrade SET proof=? WHERE k=?").run('{"kind":"native"}', '["store"]');
  await f.start();
  await expect(f.execute(add)).rejects.toThrow(`Ledger conversion unfinished in ${f.db.raw.name}`);
  expect(f.db.prepare("SELECT count(*) FROM ledger_work").pluck().get()).toBe(0);
  f.db.prepare("UPDATE roam_ledger_upgrade SET proof=? WHERE k=?").run(proof, '["store"]');
  await f.beforeTurn();
  expect((await f.execute(add)).details.rows).toHaveLength(1);
});

it.each([false, true])("explains empty Ledger lists without adding rows (fresh parent=%s)", async fresh => {
  const f = fixture(15, false, false, fresh);
  await f.start();
  const reply = await f.execute({ action: "ledger", op: "list", state: "all" });
  expect(reply.isError).not.toBe(true);
  expect(reply.details).toEqual({ rows: [] });
  expect(reply.content).toEqual([{ type: "text", text: "No results for this selection." }]);
});

it("returns a readable empty Ledger search page", () => {
  const f = fixture();
  const reader = { kind: "parent", owner: f.owner, indexRevision: 1 } as const;
  const reply = fitReply(searchLedger(f.db, reader, { query: "missing", kind: "ledger" }), 128);
  expect(reply.isError).not.toBe(true);
  expect(reply.details).toEqual({ rows: [] });
  expect(reply.content).toEqual([{ type: "text", text: "No results for this selection." }]);
});

it("registers a new parent on its first add and closes the worktree on shutdown", async () => {
  const f = fixture(15, false, false, true);
  expect(f.db.prepare("SELECT id FROM sessions").all()).toEqual([]);
  await f.start();
  expect(f.db.prepare("SELECT id FROM sessions").all()).toEqual([]);
  const created = await f.execute(add, "first");
  expect(created.details.rows).toHaveLength(1);
  expect(f.db.prepare("SELECT id FROM sessions").pluck().all()).toEqual([sessionId]);
  expect(await f.execute(add, "first")).toEqual(created);
  const previous = f.opened.at(-1)!;
  await f.start();
  expect(previous.raw.open).toBe(false);
  expect((await f.execute({ action: "ledger", op: "list" })).details.rows).toHaveLength(1);
  const current = f.opened.at(-1)!;
  await f.stop();
  expect(current.raw.open).toBe(false);
});

it("replays the Pi call ID and continues one bounded field on the admitted connection", async () => {
  const f = fixture();
  await f.start();
  const input = { ...add, next: "\u0001界".repeat(950) };
  const receipt = await f.execute(input, "first");
  expect(receipt.details.rows).toHaveLength(1);
  expect(await f.execute(input, "first")).toEqual(receipt);
  expect(f.db.prepare("SELECT operation_id FROM ledger_operations").pluck().all()).toEqual(["tool:first"]);
  const field = { action: "ledger", op: "field", id: "L1", field: "next" } as const;
  const first = await f.execute(field);
  expect(first.details.cursor).toBeTruthy();
  const second = await f.execute({ ...field, cursor: first.details.cursor });
  expect(second.details.rows[0].text).toContain("界");
  expect(second.details.cursor).not.toBe(first.details.cursor);
  for (const reply of [receipt, first, second]) expect(Buffer.byteLength(JSON.stringify(reply))).toBeLessThanOrEqual(8192);
  expect(f.opened).toHaveLength(1);
  await f.stop();
  expect(f.opened[0].raw.open).toBe(false);
  expect(await f.execute(add)).toMatchObject({ isError: true, details: { rows: [] } });
});

it("searches the admitted parent's work through both tools only while the caller matches", async () => {
  const f = fixture();
  await f.start();
  expect((await f.execute(add, "create")).details.rows).toHaveLength(1);
  const tools = new Map<string, AdapterTool>();
  registerStructuredTools({ registerTool: tool => tools.set(tool.name, tool) }, f.tool as AdapterTool,
    () => ({ secretScrub: true, injectionScan: true }));
  const search = { action: "search", query: "Ship", kinds: ["ledger"], limit: 1 } satisfies SpiderArgs;
  const first = await f.executePrepared(search);
  expect(first.details).toMatchObject({ cursor: expect.any(String), rows: [
    { kind: "ledger", snippet: "Ship", info: { source: "event", sessionId } },
  ] });
  const next = await tools.get("spider_search")!.execute("next", { ...search, cursor: first.details.cursor }, undefined, undefined, f.ctx);
  expect(next).toMatchObject({ structuredContent: { outcome: "ok", hits: [
    { kind: "ledger", snippet: "Ship", info: { source: "work", sessionId } },
  ] } });
  const denied = { isError: true, details: { rows: [] } };
  const wrongProject = await f.executePrepared(search, "cwd", undefined, { ...f.ctx, cwd: dirname(f.ctx.cwd) });
  expect(wrongProject).toMatchObject(denied);
  const wrongSession = await f.executePrepared(search, "session", undefined, { ...f.ctx, sessionManager: { getSessionId: () => "other" } });
  expect(wrongSession).toMatchObject(denied);
  const retired = await f.executePrepared(search, "retired", undefined, { ...f.ctx, sessionManager: { getSessionId() { throw Error("Retired"); } } });
  expect(retired).toMatchObject(denied);
  await f.stop();
  const closed = await f.executePrepared(search);
  expect(closed).toMatchObject(denied);
  for (const reply of [first, next, wrongProject, wrongSession, retired, closed]) {
    expect(Buffer.byteLength(JSON.stringify(reply))).toBeLessThanOrEqual(8192);
  }
});

it("reacquires storage after admission resumes but keeps healthy pages across turns", async () => {
  const f = fixture();
  f.gate.kind = "blocked";
  await f.start();
  expect(f.opened).toHaveLength(0);
  f.gate.kind = "ordinary";
  await f.beforeTurn();
  expect((await f.execute(add)).details.rows).toHaveLength(1);
  await f.beforeTurn();
  expect(f.opened).toHaveLength(1);
  f.opened[0].close();
  await f.beforeTurn();
  expect((await f.execute({ action: "ledger", op: "list" })).details.rows).toHaveLength(1);
  expect(f.opened).toHaveLength(2);
});

it("retires the previous pair at rebind and denies a stale Pi manager", async () => {
  const f = fixture();
  await f.start();
  const old = f.opened[0];
  await getAction("control")!({ action: "control", command: "bind", path: f.ctx.cwd }, f.actionCtx);
  expect(old.raw.open).toBe(false);
  expect((await f.execute(add)).details.rows).toHaveLength(1);
  const stale = { ...f.ctx, sessionManager: { getSessionId() { throw Error("Retired session"); } } };
  expect(await f.execute(add, "stale", undefined, stale)).toMatchObject({ isError: true, details: { rows: [] } });
});

it("keeps a missing Ledger closed without creating tables or upgrading the store", async () => {
  const f = fixture(14);
  const schema = () => f.db.prepare("SELECT name FROM sqlite_master ORDER BY name").pluck().all();
  const before = schema();
  await f.start();
  expect(await f.execute(add)).toMatchObject({ isError: true, details: { rows: [] } });
  expect(schema()).toEqual(before);
  expect(f.db.raw.pragma("user_version", { simple: true })).toBe(14);
});

it("recovers a headless parent's saved outcome and retires pending work on reload", async () => {
  const f = fixture();
  const { db, owner, globalDb } = f;
  const { id } = commitChange(db, owner, { ...add, operationId: "seed", steps: ["Verify"] });
  const target = { id, stepId: readWork(db, owner, id).steps[0].id, expectedRevision: 1 };
  const store = new RunStore(db, globalDb, createLedgerAssignments(() => ({ db, owner })).bindLedger);
  const runId = store.create({ sessionId, agent: "worker", name: "Builder", binding: { stageId: "single", target } }).id;
  store.finish(runId, { status: "done" });
  emitStatus(db, { sessionId, runId, status: "done" });
  await f.start();
  f.drain();
  const results = () => db.prepare("SELECT actor,result FROM ledger_events WHERE phase='result'").all();
  expect(results()).toEqual([{ actor: "Builder", result: "done" }]);
  // A foreign invocation must be rejected by the registered runtime before any launch.
  await expect(getAction("run")!({ action: "run", task: "Verify", ledger: target },
    { ...f.actionCtx, sessionId: "other" })).rejects.toThrow(/not authorized/i);
  emitStatus(db, { sessionId, runId, status: "done" });
  await f.stop();
  f.drain();
  expect(results()).toHaveLength(1);
});

const overview = { kind: "overview", text: "Verification is pending", unresolvedReviewCount: 0 };
function section(db: Db) {
  // The fixture has added one work item. Its plucked primary key is TEXT NOT NULL.
  const id = db.prepare("SELECT id FROM ledger_work").pluck().get() as string;
  return { kind: "section", id, sourceRevision: 1, text: "Check delivery", referenceIds: [] };
}
function reporter(f: ReturnType<typeof fixture>) {
  const luna = { provider: "github-copilot", id: "gpt-6-luna", reasoning: true, input: ["text"], contextWindow: 128_000 };
  const terra = { ...luna, id: "gpt-6.1-terra" };
  const requestedIds: string[] = [];
  const signals: AbortSignal[] = [];
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  onTestFinished(() => release());
  const appendUsage = vi.fn();
  Object.assign(f.ctx.sessionManager, { appendUsage });
  Object.assign(f.ctx, { modelRegistry: {
    getAvailable: () => [luna, terra],
    find: (_provider: string, id: string) => [luna, terra].find(m => m.id === id),
    streamSimple(model: typeof luna, context: { messages: { content: string }[] }, { signal }: { signal: AbortSignal }) {
      signals.push(signal);
      requestedIds.push(model.id);
      const input = JSON.parse(context.messages[0].content);
      const answer = model === luna ? { text: `Check delivery: ${input.work?.goal}` }
        : { text: overview.text, unresolvedReviewCount: input.unresolvedReviewCount };
      return { result: async () => {
        await ready;
        return { role: "assistant", content: [{ type: "text", text: JSON.stringify(answer) }],
          api: "openai-completions", provider: model.provider, model: model.id, stopReason: "stop", timestamp: 1,
          usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
      } };
    },
  } });
  return { signals, release, appendUsage, requestedIds };
}
const notices = (db: Db) => readNotifications(db, sessionId as SessionId, Date.now());
const refresh = { action: "status", op: "refresh" } as const;
const view = { action: "status", op: "view" } as const;
const bullets = { action: "status", op: "set", headline: "Legacy", done: [], now: ["Check"], next: ["Verify"] } as const;

it("keeps the committed Ledger session available while a milestone drafts and publishes once", async () => {
  const f = fixture();
  const model = reporter(f);
  await f.start();
  // Only the activation has the reporter registry, not the add's review context.
  await f.execute(add, "ship", undefined, { ...f.ctx, modelRegistry: undefined });
  expect(f.db.prepare("SELECT event_id FROM ledger_report_causes").pluck().all()).toEqual(["parent:tool:ship"]);
  expect(model.signals).toHaveLength(1);
  await f.beforeTurn();
  expect((await f.execute(view)).details.rows).toEqual([]);
  expect(f.opened).toHaveLength(1);
  model.release();
  await nextTurn(); // Drain the in-process completion promise chain.
  const latest = await f.execute(view);
  expect(latest.content[0].text).toContain(overview.text);
  expect(Buffer.byteLength(JSON.stringify(latest))).toBeLessThanOrEqual(8192);
  expect((await f.execute({ action: "status", op: "history" })).details.rows).toMatchObject([{ info: { version: 1 } }]);
  expect(model.signals).toHaveLength(2);
  expect(model.requestedIds).toEqual(["gpt-6-luna", "gpt-6.1-terra"]);
  expect(model.appendUsage.mock.calls.map(call => call[4])).toEqual(["ledger-report", "ledger-report"]);
  expect(notices(f.db)).toMatchObject([{ message: overview.text }]);
});

it("recovers a missed direct notice on restart without drafting dormant work", async () => {
  const f = fixture();
  await f.start();
  await f.execute(add);
  f.db.exec("CREATE TRIGGER refuse BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT, 'offline'); END");
  const direct = { action: "status", op: "set", ownerRevision: 1, parts: [overview, section(f.db)] } as const;
  expect(await f.execute(direct, "write")).toMatchObject({ details: { requested: true } });
  expect(await f.execute(direct, "write")).toMatchObject({ details: { requested: false } });
  expect(f.db.prepare("SELECT acknowledged_at FROM ledger_notice_intents").pluck().all()).toEqual([null]);
  expect(notices(f.db)).toEqual([]);
  f.db.exec("DROP TRIGGER refuse");
  expect(await f.execute(refresh, "unchanged")).toMatchObject({ details: { requested: false } });
  expect(f.db.prepare("SELECT count(*) FROM ledger_pending").pluck().get()).toBe(0);
  expect(f.db.prepare("SELECT version FROM ledger_publications").pluck().all()).toEqual([1]);
  expect(notices(f.db)).toEqual([]);
  const changed = await f.execute({ action: "ledger", op: "update", id: "L1", expectedRevision: 1,
    next: "Publish", reason: "Reviewed" }, "revise");
  expect(changed.details.rows[0].info).toMatchObject({ revision: 2, ownerRevision: 2 });
  expect(await f.execute(refresh, "update")).toMatchObject({ details: { requested: true } });
  expect(f.db.prepare("SELECT requested_revision FROM ledger_pending").pluck().all()).toEqual([2]);
  const model = reporter(f);
  await f.start();
  await f.start();
  expect(notices(f.db)).toMatchObject([{ message: overview.text }]);
  expect(f.db.prepare("SELECT count(*) FROM ledger_pending").pluck().get()).toBe(1);
  expect(await f.execute(refresh, "update")).toMatchObject({ details: { requested: false } });
  expect(model.signals).toEqual([]);
});

it("aborts a running refresh before closing the borrowed store and denies stale calls", async () => {
  const f = fixture();
  await f.start();
  await f.execute(add);
  const model = reporter(f);
  expect(await f.execute(refresh, "cancel", AbortSignal.abort())).toMatchObject({ isError: true });
  expect(await f.execute({ ...refresh, toolCallId: "forged" })).toMatchObject({ isError: true });
  expect(await f.execute({ ...view, sessionId: "other" })).toMatchObject({ isError: true });
  expect(await f.execute(refresh, "foreign", undefined, { ...f.ctx, sessionManager: { getSessionId: () => "other" } }))
    .toMatchObject({ isError: true });
  expect(await f.execute(refresh, "update")).toMatchObject({ details: { requested: true } });
  expect(f.db.prepare("SELECT event_id FROM ledger_report_causes WHERE event_id LIKE 'status:%'").pluck().all()).toEqual(["status:update"]);
  expect(model.signals).toHaveLength(1);
  const lease = () => f.db.prepare("SELECT lease_id FROM ledger_pending").pluck().all();
  expect(lease()).toEqual([expect.any(String)]);
  const originalLease = lease();
  const open: boolean[] = [];
  model.signals[0].addEventListener("abort", () => open.push(f.opened[0].raw.open));
  await f.stop();
  expect(open).toEqual([true]);
  expect(lease()).toEqual(originalLease); // A later run can replace this lease.
  expect(f.opened[0].raw.open).toBe(false);
  model.release();
  await nextTurn();
  expect(await f.execute(view)).toMatchObject({ isError: true });
  expect(notices(f.db)).toEqual([]);
});

it("keeps PRs and decisions separate and refuses the old status writer even with decision access", async () => {
  const f = fixture();
  await f.start();
  const store = openDecisionStore(f.db, sessionId);
  const ctx = { ...f.actionCtx, decisionAccess: { store, canPost: false, onChange: vi.fn() } };
  const status = getAction("status")!;
  const ask = getAction("ask")!;
  expect(await status(f.prepare({ action: "status", op: "pr" }), ctx)).toMatchObject({ text: "No pull requests." });
  expect(await ask(f.prepare({ action: "ask", op: "list" }), ctx)).toMatchObject({ details: { open: [], closed: [] } });
  await status(bullets, ctx);
  expect(store.viewStatus()).toBeNull();
  expect(ctx.decisionAccess.onChange).not.toHaveBeenCalled();
  expect(await f.execute(bullets)).toMatchObject({ isError: true });
  await expect(f.executePrepared(bullets)).rejects.toThrow(/Validation failed/);

  const pr = "https://github.com/example/project/pull/42";
  expect(await status(f.prepare({ action: "status", op: "pr", add: pr }), ctx)).toMatchObject({ text: "#42 title pending (unknown)" });
  expect(store.listPullRequests()).toMatchObject([{ ref: { url: pr } }]);
  expect(await status(f.prepare({ action: "status", op: "pr", remove: [pr] }), ctx)).toMatchObject({ text: "No pull requests." });
  store.post({ title: "Choose a path", why: "The chosen path changes the release and its next steps.", question: "Which path?",
    options: [{ label: "First", effect: "Ship the first option today." }, { label: "Second", effect: "Ship the second option later." }],
    recommended: { label: "First", reason: "It is ready." }, multiSelect: false, waiting: false });
  expect(await ask(f.prepare({ action: "ask", op: "update", id: "D1", recommended: null }), ctx))
    .toMatchObject({ details: { id: "D1", state: "open" } });
  expect(store.list()[0].recommended).toBeUndefined();
});

it("rebinds reporting on a new activation, not an unrelated catalog change", async () => {
  const f = fixture();
  await f.start();
  await f.execute(add);
  const model = reporter(f);
  expect(await f.execute(refresh, "first")).toMatchObject({ details: { requested: true } });
  f.globalDb.exec("UPDATE roam_meta SET importing=1");
  expect(await f.execute(view)).toMatchObject({ isError: false });
  expect(model.signals[0].aborted).toBe(false);
  f.globalDb.exec("UPDATE roam_meta SET importing=0");
  await f.start();
  expect(model.signals[0].aborted).toBe(true);
  expect(await f.execute(refresh, "second")).toMatchObject({ details: { requested: true } });
  expect(model.signals).toHaveLength(2);
  expect(model.requestedIds).toEqual(["gpt-6-luna", "gpt-6-luna"]);
});

const esc = "\x1b", down = "\x1b[B", right = "\x1b[C";

function historicalStatus(db: Db, session: string, version: number, headline: string, now: string[] = []) {
  db.prepare("INSERT INTO status_reports(session_id,version,report_json,created_at) VALUES(?,?,?,?)")
    .run(session, version, JSON.stringify({ headline, done: [], now, next: [] }), version);
}

function published() {
  const f = fixture(15, false, true);
  const { id } = commitChange(f.db, f.owner, { ...add, operationId: "ship" });
  f.db.prepare(`INSERT INTO ledger_publications VALUES('pub', ?, 'parent', 1, 'draft', 1, '2026-01-01T12:00:00Z', 'Released', 0, 0, NULL)`)
    .run(f.owner.project);
  const insert = f.db.prepare("INSERT INTO ledger_report_sections VALUES('pub',?,?,?)");
  insert.run(0, "overview", JSON.stringify({ kind: "overview", text: "Released" }));
  insert.run(1, id, JSON.stringify({ kind: "section", id, goal: "Ship", state: "next", references: [
    { id: "proof", label: "Evidence A", destination: "https://example.org/then" },
    { id: "unsafe", label: "Evidence B", destination: "file:///private/archive" },
  ] }));
  return f;
}

it("reads publications, copied evidence, retained reports and current PR pages without writing or fetching", async () => {
  const f = published();
  historicalStatus(f.db, sessionId, 1, "Earlier");
  historicalStatus(f.db, sessionId, 2, "Retained");
  f.store.editPullRequests(Array.from({ length: 6 }, (_, i) => parsePullRequest(`https://github.com/example/repo/pull/${i + 1}`)!), []);
  await f.start();
  const writes = () => [f.db, ...f.opened].map(db => db.prepare("SELECT total_changes()").pluck().get());
  const before = writes();
  const status = f.commands.get("status")!;
  await status.handler("", { ...f.ctx, cwd: "another" });
  expect(f.text()).toBe("");
  void status.handler("", f.ctx);
  expect(f.text()).toContain("Released");
  expect(f.text()).not.toContain("Retained");
  expect(f.text("p")).toContain("#1");
  expect(f.text()).not.toContain("#6");
  expect(f.text(right)).toContain("#6");
  vi.advanceTimersByTime(2000);
  expect(f.text()).toContain("#6");
  expect(f.text(esc, "l")).toContain("Earlier");
  expect(f.text()).toContain("Retained");
  expect(f.text(esc, down, "v", "\r")).toContain("https://example.org/then");
  expect(f.text(esc, down, "\r")).toContain("Link unavailable");
  expect(f.text()).not.toContain("private");
  expect(f.fetchPullRequest).not.toHaveBeenCalled();
  expect(f.actionCtx.pi.appendEntry).not.toHaveBeenCalled();
  expect(f.sent).toEqual([]);
  expect(writes()).toEqual(before);
  f.gate.kind = "blocked";
  expect(f.text()).toContain("unavailable");
});

it("opens the selected work from a publication and clears content on shutdown", async () => {
  const f = published();
  await f.start();
  void f.commands.get("status")!.handler("", f.ctx);
  expect(f.text()).toContain("Released");
  f.text(down, "\r");
  await vi.advanceTimersByTimeAsync(0);
  expect(f.text()).toContain("Verified");
  await f.stop();
  expect(f.text()).not.toContain("Verified");
  f.text(esc);
});

it("keeps the command picker style and shows Herdr the latest publication, not a retained report", async () => {
  const f = published();
  historicalStatus(f.db, sessionId, 1, "Obsolete");
  await f.start();
  const needs = f.herdr.dataSource!.needs!;
  const id = sessionId as Parameters<typeof needs.read>[0];
  expect(needs.read(id)).toMatchObject({ openDecisions: 0, status: { headline: "Released", at: Date.parse("2026-01-01T12:00:00Z") } });
  expect(f.commands.get("ledger")?.description).toMatch(/(◆|\u{F0BCA}).*Ledger/u);
  f.herdr.notificationScreens!.openStatus();
  expect(f.text()).toContain("Released");
  const stamp = needs.stamp?.(id);
  f.gate.kind = "blocked";
  expect(needs.stamp?.(id)).not.toEqual(stamp);
  expect(needs.read(id)).toBeUndefined();
});

it("drops the work transition when the session loses admission while the status overlay closes", async () => {
  const f = published();
  await f.start();
  void f.commands.get("status")!.handler("", f.ctx);
  f.text(down, "\r");
  f.gate.kind = "blocked";
  await vi.advanceTimersByTimeAsync(0);
  expect(f.text()).toBe("");
});

it("keeps Decisions usable without a Ledger grant and exposes no retired status as current", async () => {
  const f = fixture(14, false, true);
  historicalStatus(f.db, sessionId, 1, "Obsolete");
  await f.start();
  await f.commands.get("status")!.handler("", f.ctx);
  expect(f.text()).toBe("");
  await f.commands.get("decisions")!.handler("", f.ctx);
  expect(f.text()).toContain("Decisions");
  const needs = f.herdr.dataSource!.needs!;
  expect(needs.read(sessionId as Parameters<typeof needs.read>[0])?.status).toBeUndefined();
});

it("keeps copied evidence selected when a repaint precedes the commit signal", async () => {
  const f = published();
  await f.start();
  void f.commands.get("status")!.handler("", f.ctx);
  expect(f.text(down, "v")).toContain("Evidence A");
  commitChange(f.db, f.owner, { ...add, goal: "New goal", operationId: "new-goal" });
  expect(f.text()).toContain("Evidence A");
  vi.advanceTimersByTime(2000);
  expect(f.text("\r")).toContain("https://example.org/then");
  f.text(esc, esc, esc);
});

it("pages a long retained report without exposing other sessions or requesting a report", async () => {
  const f = fixture(15, false, true);
  f.db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES ('other',1,?)").run(machine);
  historicalStatus(f.db, "other", 1, "Foreign");
  historicalStatus(f.db, sessionId, 1, "First", ["界".repeat(2000) + "End of report"]);
  await f.start();
  const before = f.db.prepare("SELECT total_changes()").pluck().get();
  void f.commands.get("status")!.handler("", f.ctx);
  expect(f.text()).toContain("No published report");
  expect(f.text("l")).toContain("First");
  expect(f.text()).not.toMatch(/Foreign|End of report/);
  expect(f.text(right)).toContain("End of report");
  expect(f.text()).not.toContain("Foreign");
  expect(f.db.prepare("SELECT total_changes()").pluck().get()).toBe(before);
  expect(f.db.prepare("SELECT * FROM ledger_pending").all()).toEqual([]);
  f.text(esc, esc);
});

it("reads selected sessions inside screen snapshots without proof readiness", () => {
  const f = fixture();
  const home = installHome(f.db, f.globalDb, f.ctx.cwd);
  home.release();
  const selection = { db: f.db, ownerLabel: "Parent", staleReport: false,
    reader: { kind: "human" as const, readerId: "human:parent", project: home.key, sessionId, indexRevision: 1 } };
  const readonly = openDbReadOnlyAt(f.db.raw.name)!;
  try {
    for (const db of [f.db, readonly]) {
      const observed: Db = { ...db, prepare(sql) {
        if (!db.raw.inTransaction) throw Error("Read outside the screen snapshot");
        return db.prepare(sql);
      } };
      expect(readLedgerScreen({ ...selection, db: observed }, { kind: "active" })).toMatchObject({ rows: [] });
    }
    selection.reader.sessionId = "sibling";
    for (const db of [f.db, readonly]) {
      expect(readLedgerScreen({ ...selection, db }, { kind: "active" })).toMatchObject({ rows: [] });
    }
    home.verifySibling();
    for (const db of [f.db, readonly]) {
      expect(readLedgerScreen({ ...selection, db }, { kind: "active" })).toMatchObject({ rows: [] });
    }
  } finally { readonly.close(); }
});

it("opens an admitted session without a Ledger proof hold or notification", async () => {
  const f = fixture(15, false, true);
  const notices: string[] = [];
  f.ctx.ui.notify = message => { notices.push(message); };
  const home = installHome(f.db, f.globalDb, f.ctx.cwd, true);
  f.gate.home = home.admission;
  await f.start();
  const created = await f.execute(add, "without-proof");
  expect(created.isError).not.toBe(true);
  expect((await f.execute({ action: "ledger", op: "list" })).details.rows.map(row => row.text)).toContain("Ship");
  void f.commands.get("ledger")!.handler("", f.ctx);
  expect(f.text()).toContain("Parent");
  expect(notices).toEqual([]);
  f.text("\u001b");
});

it("does not expose unproved native legacy work on restart", async () => {
  const f = fixture(14, false, false, true);
  f.db.prepare("INSERT INTO todos(uuid,session_id,seq,text,created_at) VALUES (?,?,1,'Calibrate',1)").run("a".repeat(32), sessionId);
  for (let turn = 0; turn < 2; turn++) {
    await f.start();
    const result = await f.execute({ action: "ledger", op: "list" });
    expect(result).toMatchObject({ isError: true, details: { rows: [] } });
    expect(JSON.stringify(result)).not.toContain("Calibrate");
    expect(f.db.pragma("user_version")).toBe(14);
    expect(f.db.prepare("SELECT text FROM todos").pluck().all()).toEqual(["Calibrate"]);
  }
});

it("opens historical work for the normal parent and keeps both items on restart", async () => {
  const f = fixture(14, false, false, true);
  f.db.prepare("INSERT INTO todos(uuid,session_id,seq,text,created_at) VALUES (?,?,1,'Calibrate',1)").run("a".repeat(32), sessionId);
  f.db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES (?,1,?)").run(sessionId, machine);
  convertNative(f.db, f.owner.project, sessionId, machine);
  await f.start();
  const list = async () => (await f.execute({ action: "ledger", op: "list" })).details.rows;
  expect(await list()).toMatchObject([{ text: "Calibrate" }]);
  const created = await f.execute(add, "new-work");
  expect(await f.execute(add, "new-work")).toEqual(created);
  await f.start();
  expect(await list()).toHaveLength(2);
});
