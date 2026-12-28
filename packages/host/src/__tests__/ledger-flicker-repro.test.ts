import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ExtensionContext, ExtensionUIContext, Theme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, type Component, type TUI } from "@earendil-works/pi-tui";
import { openDb, type ProjectInfo } from "@spider/db-core";
import { scratchDbPath } from "@spider/db-core/testutil";
import { commitChange, requestReport } from "@spider/ledger";
import { expect, onTestFinished, test, vi } from "vitest";
import { installLedgerDb } from "./fixtures/ledger-db";
import { createLedgerAuthority } from "../ledger/authority";
import { registerHumanLedger } from "../ledger/human";
import { DecisionSession } from "../decisions/session";
import { openDecisionStore } from "../decisions/store";
import { parsePullRequest } from "../decisions/pull-requests";

const owner = { project: "example", sessionId: "parent" };
const add = (goal: string) => ({ op: "add" as const, operationId: goal, goal, doneWhen: `Verified ${goal}`, next: "Check" });
const esc = "\x1b", right = "\x1b[C", pageDown = "\x1b[6~";

function fixture(rows = 12, compact = false) {
  vi.stubEnv("PI_SUBAGENT_CHILD", "0");
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  vi.setSystemTime(new Date("2026-01-02T00:00:00Z"));
  const root = mkdtempSync(join(dirname(scratchDbPath("ledger")), "flicker-"));
  const db = openDb(join(root, "panel.db"));
  installLedgerDb(db, "local");
  db.prepare("UPDATE roam_meta SET store_key=?").run(owner.project);
  db.exec("INSERT INTO sessions(id,started_at,origin_machine) VALUES ('parent',1,'local'),('other',1,'local')");
  const count = compact ? 1 : 105;
  const ids = Array.from({ length: count }, (_, i) => commitChange(db, owner, {
    ...add(`Work ${i + 1}`), ...(!compact && i === 104 ? { steps: Array.from({ length: 35 }, (_, n) => `Step ${n + 1}: ${"long wrapping detail ".repeat(4)}`) } : {}),
  }).id);
  db.prepare("INSERT INTO ledger_publications VALUES('pub', 'example', 'parent', 1, 'draft', 1, '2026-01-01T12:00:00Z', 'Report', 0, 0, NULL)").run();
  const insert = db.prepare("INSERT INTO ledger_report_sections VALUES('pub',?,?,?)");
  insert.run(0, "overview", JSON.stringify({ kind: "overview", text: "Report" }));
  insert.run(1, ids[count - 1], JSON.stringify({ kind: "section", id: ids[count - 1], state: "ongoing", goal: `Work ${count}`, text: compact ? "detail" : "detail ".repeat(90), references: Array.from({ length: compact ? 0 : 7 }, (_, i) => ({ id: `ref-${i}`, label: `Proof ${i}`, destination: "https://example.org" })) }));
  const writer = openDb(db.raw.name);
  const ctx = { cwd: root, mode: "tui", hasUI: true, sessionManager: { getSessionId: () => owner.sessionId } } as ExtensionContext;
  const project = { dbPath: db.raw.name, projectKey: owner.project } as unknown as ProjectInfo;
  const resolve = createLedgerAuthority(() => ({ kind: "parent", db, ctx, project }));
  let reads = 0, failStamp = 0, allowed = true;
  const observed = { ...db, prepare(sql: string) {
    if (failStamp && sql.includes("AS pending") && --failStamp === 0) throw new Error("Stamp unavailable");
    if (sql.includes("SELECT w.id, owner_revision") || sql.includes("SELECT p.version, p.publication_id AS publicationId") || sql.includes("SELECT r.value->>'id' AS id")) reads++;
    return db.prepare(sql);
  } };
  let failAssertion = 0;
  const current = () => {
    const grant = allowed ? resolve() : undefined;
    return grant && { ...grant, db: observed, assertCanWrite() {
      if (failAssertion && --failAssertion === 0) throw new Error("Grant retired");
      grant.assertCanWrite();
    } };
  };
  const store = openDecisionStore(db, owner.sessionId);
  const session = new DecisionSession(owner.sessionId as never, ctx, { store, close() {} }, () => true, () => {},
    async () => ({ kind: "unavailable" }));
  const human = registerHumanLedger({ registerCommand() {} }, current, () => session, "text");
  let component!: Component;
  let requests = 0;
  const tui = { terminal: { rows, columns: 78 }, requestRender() { requests++; } } as unknown as TUI;
  const theme = { fg: (_: string, text: string) => text, bg: (_: string, text: string) => text, bold: (text: string) => text } as Theme;
  const custom: ExtensionUIContext["custom"] = factory => new Promise(resolve => {
    component = factory(tui, theme, {} as never, resolve) as Component;
  });
  Object.assign(ctx, { ui: { custom } });
  const controller = new AbortController();
  onTestFinished(() => { controller.abort(); human.dispose(); session.close(); writer.close(); db.close(); vi.useRealTimers(); vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }); });
  const frame = () => stripTerminalSequences(component.render(78).join("\n"));
  const key = (...keys: string[]) => { for (const k of keys) component.handleInput?.(k); return frame(); };
  const tick = (n: number) => {
    commitChange(n % 2 ? db : writer, { ...owner, sessionId: "other" }, add(`Unrelated ${n}`));
    vi.advanceTimersByTime(1000);
  };
  const counters = () => ({ reads, requests });
  return { db, writer, store, session, ids, human, ctx, controller, frame, key, tick, counters, current,
    revoke: () => { allowed = false; }, restore: () => { allowed = true; }, failStamp: (at = 1) => { failStamp = at; },
    failFinalAssertion: () => { failAssertion = 3; }, advance: () => vi.advanceTimersByTime(1000) };
}

function quiet(f: ReturnType<typeof fixture>, before: string) {
  let reads = 0, requests = 0, jumps = 0, blanks = 0;
  for (let i = 0; i < 10; i++) {
    const previous = f.counters();
    f.tick(i);
    const current = f.counters(); // before Pi asks for a paint
    reads += current.reads - previous.reads;
    requests += current.requests - previous.requests;
    const frame = f.frame();
    jumps += Number(frame !== before);
    blanks += Number(frame.includes("unavailable"));
  }
  expect({ reads, requests, jumps, blanks }).toEqual({ reads: 0, requests: 0, jumps: 0, blanks: 0 });
}

test("Ledger keeps a scrolled work item without reading or painting on another session's writes", async () => {
  const f = fixture();
  const done = f.human.command.openWork(f.ctx, f.ids[104], f.controller.signal);
  const initial = f.frame();
  expect(initial).toContain("Work 105");
  const before = f.key(pageDown);
  expect(before).not.toBe(initial);
  quiet(f, before);
  f.controller.abort(); await done;
});

test("Ledger keeps its second list page and continuation on another session's writes", async () => {
  const f = fixture();
  const done = f.human.command.handler("", f.ctx);
  expect(f.frame()).toContain("Work 105");
  const page = f.key(right);
  expect(page).toContain("Work 55");
  const before = f.key(...Array(12).fill("\x1b[B"));
  expect(before).not.toBe(page);
  quiet(f, before);
  commitChange(f.writer, { ...owner, sessionId: "other" }, add("Between render and key"));
  expect(f.key(right)).toContain("Work 5");
  f.key(esc); await done;
});

test("paging continues from its place after the owner's own write", async () => {
  const f = fixture();
  const done = f.human.command.handler("", f.ctx);
  expect(f.key(right)).toContain("Work 55");
  commitChange(f.writer, owner, add("Owner while paging"));
  const last = f.key(right);
  expect(last).toContain("Work 5");
  expect(last).not.toContain("Work 55");
  f.advance();
  expect(f.frame()).toContain("Work 5");
  f.key(esc); await done;
});

test("Status keeps a scrolled report without reading or painting on another session's writes", async () => {
  const f = fixture();
  const done = f.human.status.open(f.ctx, f.controller.signal, { onHandle() {}, onDismiss() {} });
  const initial = f.frame();
  expect(initial).toContain("Work 105");
  const before = f.key(pageDown);
  expect(before).not.toBe(initial);
  quiet(f, before);
  f.controller.abort(); await done;
});

test("Status keeps its second evidence page on another session's writes", async () => {
  const f = fixture();
  const done = f.human.status.open(f.ctx, f.controller.signal, { onHandle() {}, onDismiss() {} });
  expect(f.frame()).toContain("Work 105");
  expect(f.key("v")).toContain("Proof 0");
  const before = f.key(right);
  expect(before).toContain("Proof 5");
  quiet(f, before);
  commitChange(f.writer, { ...owner, sessionId: "other" }, add("Between render and key"));
  expect(f.key("\x1b[D")).toContain("Proof 0");
  f.controller.abort(); await done;
});


test("an owner write refreshes Ledger once and the next idle tick is quiet", async () => {
  const f = fixture();
  const done = f.human.command.handler("", f.ctx);
  expect(f.frame()).toContain("Work 105");
  const before = f.counters().requests;
  commitChange(f.writer, owner, add("Owner update"));
  f.advance();
  expect(f.counters().requests).toBe(before + 1);
  expect(f.frame()).toContain("Owner update");
  const after = f.counters();
  f.advance();
  expect(f.counters()).toEqual(after);
  f.key(esc); await done;
});

test("pending and publication changes refresh Status without another write", async () => {
  const f = fixture();
  f.db.prepare("DELETE FROM ledger_pending WHERE project=? AND session_id=?").run(owner.project, owner.sessionId);
  const done = f.human.status.open(f.ctx, f.controller.signal, { onHandle() {}, onDismiss() {} });
  expect(f.frame()).not.toContain("Draft pending");
  let before = f.counters().requests;
  requestReport(f.writer, owner, { eventId: "draft", ready: false });
  f.advance();
  expect(f.counters().requests).toBe(before + 1);
  expect(f.frame()).toContain("Draft pending");
  before = f.counters().requests;
  f.writer.prepare("DELETE FROM ledger_pending WHERE project=? AND session_id=?").run(owner.project, owner.sessionId);
  f.writer.prepare("INSERT INTO ledger_publications VALUES('pub2', 'example', 'parent', 2, 'draft2', 105, '2026-01-02T00:00:00Z', 'New report', 0, 0, NULL)").run();
  f.writer.prepare("INSERT INTO ledger_report_sections VALUES('pub2',0,'overview',?)")
    .run(JSON.stringify({ kind: "overview", text: "New report" }));
  f.advance();
  expect(f.counters().requests).toBe(before + 1);
  expect(f.frame()).toContain("New report");
  expect(f.frame()).not.toContain("Draft pending");
  const after = f.counters();
  f.advance();
  expect(f.counters()).toEqual(after);
  f.controller.abort(); await done;
});

test("a due boundary refreshes Ledger without a write", async () => {
  const f = fixture();
  commitChange(f.db, owner, { op: "pause", id: f.ids[104], operationId: "pause", expectedRevision: 1,
    reason: "Waiting", resumeWhen: "2026-01-02T00:00:02Z" });
  const done = f.human.command.handler("", f.ctx);
  expect(f.frame()).not.toContain("1 due to resume");
  f.advance();
  expect(f.frame()).not.toContain("1 due to resume");
  const before = f.counters().requests;
  f.advance();
  expect(f.counters().requests).toBe(before + 1);
  expect(f.frame()).toContain("1 due to resume");
  const after = f.counters();
  f.advance();
  expect(f.counters()).toEqual(after);
  f.key(esc); await done;
});

test("refreshes a title at constant count", async () => {
  const f = fixture(24, true);
  const external = openDecisionStore(f.writer, owner.sessionId);
  const decision = external.post({ title: "Original title", why: "The next step depends on the chosen direction.",
    question: "Which option?", options: [{ label: "First", effect: "This selects the first available path." },
      { label: "Second", effect: "This selects the second available path." }], multiSelect: false, waiting: false });
  const done = f.human.status.open(f.ctx, f.controller.signal, { onHandle() {}, onDismiss() {} });
  expect(f.frame()).toContain("Original title");
  expect(f.frame()).not.toContain("Which option?");
  external.update(decision.id, { title: "Revised title" });
  f.advance();
  expect(f.frame()).toContain("Revised title");
  expect(f.frame()).not.toContain("Original title");
  const after = f.counters();
  f.advance();
  expect(f.counters()).toEqual(after);
  expect(f.store.list()[0].seenRevision).toBe(0);
  f.controller.abort(); await done;
});

test("a saved pause moves to due now without a write", async () => {
  const f = fixture(24, true);
  const id = f.ids[0], resumeWhen = "2026-01-02T00:00:02Z";
  commitChange(f.db, owner, { op: "pause", id, operationId: "pause-status", expectedRevision: 1, reason: "Waiting", resumeWhen });
  f.db.prepare("DELETE FROM ledger_report_sections WHERE publication_id='pub' AND position=1").run();
  f.db.prepare("INSERT INTO ledger_report_sections VALUES('pub',1,?,?)")
    .run(id, JSON.stringify({ kind: "paused", id, state: "paused", goal: "Scheduled task", reason: "Waiting", resumeWhen, references: [] }));
  const done = f.human.status.open(f.ctx, f.controller.signal, { onHandle() {}, onDismiss() {} });
  expect(f.frame()).toContain("WAITING FOR A DATE");
  f.advance();
  expect(f.frame()).not.toContain("DUE NOW");
  f.advance();
  expect(f.frame()).toContain("DUE NOW");
  const after = f.counters();
  f.advance();
  expect(f.counters()).toEqual(after);
  f.controller.abort(); await done;
});

test("removes stale titles when native reads fail and restores them on recovery", async () => {
  const f = fixture(24, true);
  const external = openDecisionStore(f.writer, owner.sessionId);
  const decision = external.post({ title: "First title", why: "The next step depends on the chosen direction.",
    question: "Which option?", options: [{ label: "First", effect: "This selects the first available path." },
      { label: "Second", effect: "This selects the second available path." }], multiSelect: false, waiting: false });
  const done = f.human.status.open(f.ctx, f.controller.signal, { onHandle() {}, onDismiss() {} });
  expect(f.frame()).toContain("First title");
  external.update(decision.id, { title: "Recovered title" });
  const failing = vi.spyOn(f.store, "list").mockImplementation(() => { throw new Error("Native unavailable"); });
  const failingStamp = vi.spyOn(f.store, "needsStamp").mockImplementation(() => { throw new Error("Native unavailable"); });
  f.advance();
  expect(f.frame()).not.toMatch(/First title|Recovered title/);
  expect(f.frame()).toContain("Report");
  failing.mockRestore();
  failingStamp.mockRestore();
  f.advance();
  expect(f.frame()).toContain("Recovered title");
  f.controller.abort(); await done;
});

test("idle Status ticks do not resample native values", async () => {
  const f = fixture();
  const needs = vi.spyOn(f.store, "list");
  const prs = vi.spyOn(f.store, "listPullRequests");
  const reports = vi.spyOn(f.store, "retainedStatuses");
  const done = f.human.status.open(f.ctx, f.controller.signal, { onHandle() {}, onDismiss() {} });
  expect(f.frame()).toContain("Work 105");
  needs.mockClear(); prs.mockClear(); reports.mockClear();
  const transaction = vi.spyOn(f.db.raw, "transaction");
  f.advance(); f.advance();
  expect(needs).not.toHaveBeenCalled();
  expect(prs).not.toHaveBeenCalled();
  expect(reports).not.toHaveBeenCalled();
  expect(transaction).toHaveBeenCalledTimes(4); // access and revision, once per tick each
  transaction.mockRestore();
  f.controller.abort(); await done;
});

test("native-only PR and decision title changes reach Status", async () => {
  const f = fixture(24, true);
  const ref = parsePullRequest("https://github.com/example/repo/pull/42")!;
  f.store.editPullRequests([ref], []);
  const row = f.store.listPullRequests()[0];
  f.store.savePullRequestResult(row, { kind: "open", title: "First title" }, 1);
  const done = f.human.status.open(f.ctx, f.controller.signal, { onHandle() {}, onDismiss() {} });
  expect(f.key("p")).toContain("First title");
  const external = openDecisionStore(f.writer, owner.sessionId);
  let before = f.counters().requests;
  external.savePullRequestResult(external.listPullRequests()[0], { kind: "open", title: "Updated title" }, 2);
  f.advance();
  expect(f.counters().requests).toBe(before + 1);
  expect(f.frame()).toContain("Updated title");
  f.key(esc);
  before = f.counters().requests;
  external.post({ title: "Pick a path", why: "The implementation needs a decision before the next change can proceed.",
    question: "Which path?", options: [{ label: "First", effect: "This selects the first available path." },
      { label: "Second", effect: "This selects the second available path." }], multiSelect: false, waiting: false });
  f.advance();
  expect(f.counters().requests).toBe(before + 1);
  expect(f.frame()).toContain("Pick a path");
  const after = f.counters();
  f.advance();
  expect(f.counters()).toEqual(after);
  f.controller.abort(); await done;
});

test("PR changes reach Status while decisions cannot be read", async () => {
  const f = fixture(24, true);
  f.store.editPullRequests([parsePullRequest("https://github.com/example/repo/pull/42")!], []);
  f.store.savePullRequestResult(f.store.listPullRequests()[0], { kind: "open", title: "First title" }, 1);
  const done = f.human.status.open(f.ctx, f.controller.signal, { onHandle() {}, onDismiss() {} });
  expect(f.key("p")).toContain("First title");
  vi.spyOn(f.store, "list").mockImplementation(() => { throw new Error("Unreadable decision"); });
  const external = openDecisionStore(f.writer, owner.sessionId);
  external.savePullRequestResult(external.listPullRequests()[0], { kind: "open", title: "Updated title" }, 2);
  f.advance();
  expect(f.frame()).toContain("Updated title");
  expect(f.key(esc)).toContain("Decisions can't be read right now");
  f.controller.abort(); await done;
});

test("a retained native report refreshes Status once", async () => {
  const f = fixture();
  const insert = f.writer.prepare("INSERT INTO status_reports(session_id,version,report_json,created_at) VALUES(?,?,?,?)");
  insert.run(owner.sessionId, 1, JSON.stringify({ headline: "Earlier report", done: [], now: [], next: [], risks: [] }), 1);
  const done = f.human.status.open(f.ctx, f.controller.signal, { onHandle() {}, onDismiss() {} });
  expect(f.key("l")).toContain("Earlier report");
  const before = f.counters().requests;
  insert.run(owner.sessionId, 2, JSON.stringify({ headline: "Another report", done: [], now: [], next: [], risks: [] }), 2);
  f.advance();
  expect(f.counters().requests).toBe(before + 1);
  expect(f.frame()).toContain("Another report");
  f.advance();
  expect(f.counters().requests).toBe(before + 1);
  f.controller.abort(); await done;
});

test("Ledger reloads when a failed assertion has recovered by authorization", async () => {
  const f = fixture();
  const done = f.human.command.openWork(f.ctx, f.ids[104], f.controller.signal);
  expect(f.frame()).toContain("Work 105");
  const before = f.counters().requests;
  commitChange(f.writer, owner, add("Own change"));
  f.failFinalAssertion();
  f.advance();
  expect(f.counters().requests).toBe(before + 1);
  expect(f.frame()).toContain("Work 105");
  f.controller.abort(); await done;
});


test.each(["Ledger", "Status"] as const)("%s blanks when its grant is lost", async view => {
  const f = fixture();
  const done = view === "Ledger" ? f.human.command.openWork(f.ctx, f.ids[104], f.controller.signal)
    : f.human.status.open(f.ctx, f.controller.signal, { onHandle() {}, onDismiss() {} });
  expect(f.frame()).toContain("Work 105");
  const before = f.counters().requests;
  f.revoke();
  f.human.reconcile();
  expect(f.counters().requests).toBe(before + 1);
  expect(f.frame()).toContain(`${view} unavailable`);
  f.controller.abort(); await done;
});

test.each(["Ledger", "Status"] as const)("%s blanks after its initial stamp read failed and access is lost", async view => {
  const f = fixture();
  f.failStamp(2); // Initial authorization succeeds; the subscription's first sample fails.
  const done = view === "Ledger" ? f.human.command.openWork(f.ctx, f.ids[104], f.controller.signal)
    : f.human.status.open(f.ctx, f.controller.signal, { onHandle() {}, onDismiss() {} });
  expect(f.frame()).toContain("Work 105");
  const before = f.counters().requests;
  f.revoke();
  f.human.reconcile();
  expect(f.counters().requests).toBe(before + 1);
  expect(f.frame()).toContain(`${view} unavailable`);
  f.controller.abort(); await done;
});

test.each(["Ledger", "Status"] as const)("%s recovers on a healthy tick after a paint or key sample fails", async view => {
  const f = fixture(24);
  const done = view === "Ledger" ? f.human.command.handler("", f.ctx)
    : f.human.status.open(f.ctx, f.controller.signal, { onHandle() {}, onDismiss() {} });
  expect(f.frame()).toContain("Work 105");
  for (const action of [() => f.frame(), () => f.key("\x1b[B")]) {
    f.failStamp();
    expect(action()).toContain(`${view} unavailable`);
    expect(f.frame()).toContain(`${view} unavailable`);
    f.advance();
    expect(f.frame()).toContain("Work 105");
  }
  f.revoke();
  expect(f.frame()).toContain(`${view} unavailable`);
  f.advance(); f.advance();
  expect(f.frame()).not.toContain("Work 105");
  expect(f.key("\x1b[B")).toContain(`${view} unavailable`);
  f.restore();
  f.advance();
  expect(f.frame()).toContain("Work 105");
  if (view === "Ledger") f.key(esc); else f.controller.abort();
  await done;
});

test("a failed stamp read is retried on the next tick", async () => {
  const f = fixture();
  f.db.prepare("DELETE FROM ledger_pending WHERE project=? AND session_id=?").run(owner.project, owner.sessionId);
  const done = f.human.status.open(f.ctx, f.controller.signal, { onHandle() {}, onDismiss() {} });
  expect(f.frame()).not.toContain("Draft pending");
  requestReport(f.writer, owner, { eventId: "retry", ready: false });
  f.failStamp();
  const before = f.counters().requests;
  f.advance();
  expect(f.counters().requests).toBe(before);
  f.advance();
  expect(f.counters().requests).toBe(before + 1);
  expect(f.frame()).toContain("Draft pending");
  f.controller.abort(); await done;
});

test("a refresh returning false is retried on the next tick", () => {
  const f = fixture();
  let attempts = 0;
  const off = f.human.subscribeIntro(() => { if (++attempts === 1) return false; }, f.current);
  commitChange(f.writer, owner, add("Retry refresh"));
  f.advance();
  expect(attempts).toBe(1);
  f.advance();
  expect(attempts).toBe(2);
  f.advance();
  expect(attempts).toBe(2);
  off();
});

test("a native sample failure does not hide a Ledger change and retries a PR change", async () => {
  const f = fixture(24);
  const ref = parsePullRequest("https://github.com/example/repo/pull/42")!;
  f.store.editPullRequests([ref], []);
  f.store.savePullRequestResult(f.store.listPullRequests()[0], { kind: "open", title: "First title" }, 1);
  const done = f.human.status.open(f.ctx, f.controller.signal, { onHandle() {}, onDismiss() {} });
  expect(f.key("p")).toContain("First title");
  const external = openDecisionStore(f.writer, owner.sessionId);
  external.savePullRequestResult(external.listPullRequests()[0], { kind: "open", title: "Recovered title" }, 2);
  const spy = vi.spyOn(f.store, "needsStamp").mockImplementationOnce(() => { throw new Error("Native unavailable"); });
  f.advance();
  expect(spy).toHaveBeenCalled();
  expect(f.frame()).toContain("First title");
  f.advance();
  expect(f.frame()).toContain("Recovered title");
  f.key(esc);
  f.db.prepare("DELETE FROM ledger_pending WHERE project=? AND session_id=?").run(owner.project, owner.sessionId);
  f.advance();
  spy.mockImplementationOnce(() => { throw new Error("Native unavailable"); });
  requestReport(f.writer, owner, { eventId: "native-failure", ready: false });
  f.advance();
  expect(f.frame()).toContain("Draft pending");
  f.controller.abort(); await done;
});

test("Status reloads when a failed assertion has recovered by authorization", async () => {
  const f = fixture();
  const done = f.human.status.open(f.ctx, f.controller.signal, { onHandle() {}, onDismiss() {} });
  expect(f.frame()).toContain("Work 105");
  const before = f.counters().requests;
  commitChange(f.writer, owner, add("Own change"));
  f.failFinalAssertion();
  f.advance();
  expect(f.counters().requests).toBe(before + 1);
  expect(f.frame()).toContain("Work 105");
  f.controller.abort(); await done;
});


test("a losing replica row does not refresh the mounted owner's Ledger", async () => {
  const f = fixture(24);
  f.db.prepare("INSERT INTO roam_sessions(session_id,epoch,state) VALUES ('parent',1,'active')").run();
  f.db.prepare("UPDATE roam_meta SET capture_enabled=1").run();
  f.db.prepare("UPDATE ledger_steps SET disposition='completed',result='Done' WHERE work_id=? AND position=0").run(f.ids[104]);
  const done = f.human.command.openWork(f.ctx, f.ids[104], f.controller.signal);
  const before = f.frame(), counts = f.counters();
  f.writer.prepare(`INSERT INTO roam_changes(change_id,entity,row_key,op,hlc_ms,hlc_count,origin_machine,origin_stream,
    writer_session,writer_epoch,schema_version,body_json,wire_json)
    SELECT 'losing-change',entity,row_key,op,hlc_ms,hlc_count,origin_machine,origin_stream,
    writer_session,writer_epoch,schema_version,body_json,wire_json FROM roam_changes
    WHERE writer_session='parent' AND entity='ledger_steps' LIMIT 1`).run();
  f.advance();
  expect(f.counters()).toEqual(counts);
  expect(f.frame()).toBe(before);
  f.controller.abort(); await done;
});


test("Status reloads if native admission recovers by authorization", async () => {
  const f = fixture();
  const done = f.human.status.open(f.ctx, f.controller.signal, { onHandle() {}, onDismiss() {} });
  expect(f.frame()).toContain("Work 105");
  const before = f.counters().requests;
  vi.spyOn(f.session, "admitted").mockReturnValueOnce(true).mockReturnValueOnce(false).mockReturnValue(true);
  f.advance();
  expect(f.counters().requests).toBe(before + 1);
  expect(f.frame()).toContain("Work 105");
  f.controller.abort(); await done;
});


test("a native read failure cannot hide admission loss during the same tick", async () => {
  const f = fixture();
  const done = f.human.status.open(f.ctx, f.controller.signal, { onHandle() {}, onDismiss() {} });
  expect(f.frame()).toContain("Work 105");
  const before = f.counters().requests;
  vi.spyOn(f.store, "needsStamp").mockImplementationOnce(() => { f.session.close(); throw new Error("Native unavailable"); });
  f.advance();
  expect(f.counters().requests).toBeGreaterThan(before);
  expect(f.frame()).toContain("Status unavailable");
  f.controller.abort(); await done;
});
