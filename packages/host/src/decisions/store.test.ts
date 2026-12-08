import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { SessionManager, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { openDbAt, paths, type Db } from "@spider/db-core";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createReplica } from "@spider/db-core/testutil";
import { assertRecordChange } from "@spider/db-core/roam/codec";
import { GENERATED_SESSION_ROW_TRIGGERS } from "@spider/db-core/roam/generated";
import { portableEnvelope, type ScopedLedgerRow } from "@spider/db-core/roam/scoped-prefix";
import { seedSession } from "@spider/db-core/roam/seed";
import { parsePullRequest } from "./pull-requests";
import { createHostSessionFixture } from "../__tests__/fixtures/pi-events";
import { windowedHistory } from "../__tests__/fixtures/windowed-session";
import { registerDecisionSessions } from "./session";
import { openDecisionStore } from "./store";
import type { AnswerDraft, DecisionFields, DecisionId, StatusReport } from "./types";

const fields: DecisionFields = {
  title: "Cache strategy",
  why: "The cache choice changes the write path and what clients see.",
  question: "Which strategy?",
  options: [
    { label: "Write-through", effect: "Update the cache on each write." },
    { label: "No cache", effect: "Read the current value on every request." },
  ],
  multiSelect: false,
  waiting: false,
};
const report: StatusReport = { headline: "Cache planning", done: [], now: ["Measure writes"], next: ["Choose a strategy"] };
const date = 1_798_000_000_000;
const emptyHistory = (sessionId: string) => ({ getSessionId: () => sessionId, getEntries: () => [] });

function draft(id: DecisionId, revision = 1): AnswerDraft {
  return { id, revision, answer: { kind: "options", labels: ["Write-through"] }, note: "Keep counts fresh." };
}

describe("decision store", () => {
  let path: string;
  let db: Db;
  let peer: Db;
  const parent = () => openDecisionStore(db, "parent", emptyHistory("parent"), () => date);
  const fork = () => openDecisionStore(peer, "fork", emptyHistory("fork"), () => date);
  function reopen() {
    db.close();
    db = openDbAt(path, "worktree");
    return parent();
  }
  beforeEach(() => {
    path = join(paths.globalRoot, `decisions-${randomUUID()}.db`);
    db = openDbAt(path, "worktree");
    peer = openDbAt(path, "worktree");
  });
  afterEach(() => { db.close(); peer.close(); });

  it("isolates session numbers and prunes reports", () => {
    expect([parent().post(fields).id, fork().post({ ...fields, title: "Fork's choice" }).id]).toEqual(["D1", "D1"]);
    expect(parent().list().map(row => row.title)).toEqual(["Cache strategy"]);
    const other = openDecisionStore(db, "new", emptyHistory("new"));
    expect(other.list()).toEqual([]);
    expect(other.viewStatus()).toBeNull();
    for (let n = 1; n <= 6; n++) parent().setStatus({ ...report, headline: `Report ${n}` });
    fork().setStatus(report);
    expect(reopen().viewStatus()).toEqual({ version: 6, report: { ...report, headline: "Report 6" }, createdAt: date });
    const versions = (sessionId: string) => db.prepare("SELECT version FROM status_reports WHERE session_id = ? ORDER BY version").pluck().all(sessionId);
    expect(versions("parent")).toEqual([2, 3, 4, 5, 6]);
    expect(versions("fork")).toEqual([1]);
  });

  it("keeps a stable order and refuses a ninth open decision", () => {
    for (let n = 1; n <= 8; n++) expect(parent().post(fields).id).toBe(`D${n}`);
    expect(() => parent().post(fields)).toThrow(/8 open.*(withdraw|wait)/i);
    expect(parent().withdraw("D1", "No longer needed.")).toMatchObject({ state: "withdrawn", withdrawReason: "No longer needed." });
    expect(parent().post(fields).id).toBe("D9");
    expect(parent().list().filter(row => row.state === "open").map(row => row.id)).toEqual(["D2", "D3", "D4", "D5", "D6", "D7", "D8", "D9"]);
    expect(fork().post(fields).id).toBe("D1");
  });

  it("cannot submit a stale revision or answer twice", () => {
    const store = parent();
    store.post(fields);
    const second = store.post({ ...fields, recommended: { label: "Write-through", reason: "Fresher counts." } });
    const third = store.post(fields);
    const otherWriter = openDecisionStore(peer, "parent", emptyHistory("parent"), () => date);
    expect(otherWriter.update(second.id, { waiting: false }).revision).toBe(1);
    const updated = otherWriter.update(second.id, { question: "Should writes update cache?", recommended: null });
    expect(updated).toMatchObject({ revision: 2, seenRevision: 0 });
    expect(updated.recommended).toBeUndefined();
    store.markSeen(second.id, 1);
    store.markSeen(second.id, 99);
    expect(store.list()[1]).toMatchObject({ revision: 2, seenRevision: 1 });
    expect(() => store.answer(draft(second.id))).toThrow(/updated.*review/i);
    const answeredAgain = draft(second.id, 2);
    otherWriter.answer(draft(third.id));
    store.answer(answeredAgain);
    const recovered = reopen();
    expect(recovered.pendingAnswers().map(row => row.id)).toEqual(["D3", "D2"]);
    expect(recovered.pendingAnswers().map(row => row.answeredAt)).toEqual([date, date]);
    expect(() => recovered.answer(answeredAgain)).toThrow(/open decision/i);
    recovered.markDelivered(third.id);
    expect(recovered.pendingAnswers().map(row => row.id)).toEqual(["D2"]);
    expect(recovered.list()[2]).toMatchObject({ state: "answered", deliveredAt: date });
  });

  it("writes only valid answers and stores selections in option order", () => {
    const store = parent();
    store.post(fields);
    store.post({ ...fields, multiSelect: true });
    expect(() => store.answer({ ...draft("D1"), answer: { kind: "options", labels: ["No cache", "Write-through"] } })).toThrow(/one option/i);
    for (const labels of [[], ["Unknown"], ["No cache", "No cache"]]) {
      expect(() => store.answer({ ...draft("D2"), answer: { kind: "options", labels } })).toThrow();
    }
    expect(() => store.answer({ ...draft("D1"), answer: { kind: "custom", text: "   " } })).toThrow(/custom answer/i);
    expect(() => store.answer({ ...draft("D1"), note: "\x1b[0m" })).toThrow(/control/i);
    expect(store.list().map(row => row.state)).toEqual(["open", "open"]);
    expect(store.answer({ ...draft("D2"), answer: { kind: "options", labels: ["No cache", "Write-through"] } }).answer)
      .toEqual({ kind: "options", labels: ["Write-through", "No cache"] });
    expect(store.answer({ ...draft("D1"), answer: { kind: "custom", text: "  Pilot first.\nThen compare.  " } }).answer)
      .toEqual({ kind: "custom", text: "Pilot first.\nThen compare." });
  });
});

function destination(manager: SessionManager) {
  vi.stubEnv("PI_SUBAGENT_CHILD", "");
  const cwd = mkdtempSync(join(paths.globalRoot, "decision-floors-"));
  let db: Db | undefined;
  onTestFinished(() => { db?.close(); vi.unstubAllEnvs(); rmSync(cwd, { recursive: true, force: true }); });
  const target = db = openDbAt(join(cwd, "destination.db"), "worktree");
  const fixture = createHostSessionFixture({ cwd, sessionId: manager.getSessionId(), sessionManager: manager });
  const ctx = fixture.ctx as unknown as ExtensionContext;
  const sessions = registerDecisionSessions(fixture.pi as unknown as ExtensionAPI, () => true, {
    openStore(_cwd, sessionId, history) {
      return { store: openDecisionStore(target, sessionId, history, () => date), close() {} };
    },
  });
  onTestFinished(() => {
    for (const shutdown of fixture.hooks.get("session_shutdown") ?? []) shutdown({ type: "session_shutdown", reason: "quit" }, ctx);
  });
  return {
    db: target, manager: ctx.sessionManager,
    start() {
      for (const start of fixture.hooks.get("session_start") ?? []) start({ type: "session_start", reason: "resume" }, ctx);
      return sessions.active()!;
    },
  };
}

function appendReceipt(manager: SessionManager, id: DecisionId, answerSeq: number, sessionId = manager.getSessionId()) {
  return manager.appendCustomMessageEntry("spider.decision", `User decision ${id}: Cache strategy`, true,
    { sessionId, id, answerSeq, title: fields.title, answer: { kind: "options", labels: ["Write-through"] } });
}

it("allocates above this session's physical receipt floors and local maxima", () => {
  const transcript = SessionManager.inMemory();
  appendReceipt(transcript, "D1", 1);
  const fork = transcript.getLeafId()!;
  const offBranch = appendReceipt(transcript, "D8", 4);
  transcript.branch(fork);
  appendReceipt(transcript, "D90", 90, "parent-session");
  expect(transcript.getBranch().map(row => row.id)).not.toContain(offBranch);

  const target = destination(transcript);
  Object.assign(target.manager, windowedHistory(() => transcript.getEntries(), () => transcript.getLeafId()));
  const session = target.start();
  expect(session.store.list()).toEqual([]);
  const first = session.store.post(fields);
  const firstAnswer = session.submit(draft(first.id));
  expect({ id: first.id, answerSeq: firstAnswer.answerSeq }).toEqual({ id: "D9", answerSeq: 5 });

  const other = openDecisionStore(target.db, "another-session", emptyHistory("another-session"));
  const unrelated = other.post(fields);
  other.answer(draft(unrelated.id));
  target.db.prepare("UPDATE decisions SET number = ?, answer_seq = ? WHERE session_id = ?").run(90, 90, "another-session");
  const next = session.store.post(fields);
  expect(session.submit(draft(next.id))).toMatchObject({ id: "D10", answerSeq: 6 });
});

it.each(["unreadable", "unattributed", "invalid identity"] as const)("does not allocate from %s receipt evidence", mode => {
  const transcript = SessionManager.inMemory();
  const target = destination(transcript);
  const local = openDecisionStore(target.db, transcript.getSessionId(), transcript);
  const existing = local.post(fields);
  const receipt = mode === "unattributed"
    ? transcript.appendCustomMessageEntry("spider.decision", "Unknown answer", true, { id: "D1", answerSeq: 1 })
    : appendReceipt(transcript, "D8", mode === "invalid identity" ? 1.5 : 4);
  let unreadable = mode === "unreadable";
  Object.assign(target.manager, windowedHistory(() => transcript.getEntries(), () => transcript.getLeafId(), {
    readBody(row) { if (unreadable && row.id === receipt) throw Error("Fixture receipt unreadable"); },
  }));
  const session = target.start();
  expect(() => session.store.post(fields)).toThrow(/history.*unavailable/i);
  expect(() => session.submit(draft(existing.id))).toThrow(/history.*unavailable/i);
  expect(session.store.list()).toEqual([existing]);
  if (mode === "unreadable") {
    unreadable = false;
    const reopened = target.start();
    expect(reopened.submit(draft(existing.id))).toMatchObject({ id: "D1", answerSeq: 5, deliveredAt: null });
    const next = reopened.store.post(fields);
    expect(reopened.submit(draft(next.id))).toMatchObject({ id: "D9", answerSeq: 6, deliveredAt: null });
  }
});

it("validates each portable change captured from the local decision store", () => {
  const fixture = createReplica("worktree", "11111111-1111-4111-8111-111111111111");
  onTestFinished(() => fixture.close());
  const { db, storeKey } = fixture;
  db.raw.pragma("synchronous = OFF");
  seedSession(db, "session-a", 1, storeKey, 4096);
  db.raw.transaction(() => {
    for (const trigger of GENERATED_SESSION_ROW_TRIGGERS) db.exec(trigger.sql);
  }).immediate();
  const store = openDecisionStore(db, "session-a", emptyHistory("session-a"), () => date);
  const pr = parsePullRequest("https://dev.azure.com/example/Mixed%20Project/_git/MixedRepo/pullrequest/42");
  if (!pr) throw new Error("Invalid fixture pull request");
  const ledger = db.prepare("SELECT *, body_json AS portable_json FROM roam_changes WHERE seq > ? ORDER BY seq");
  let through = 0;
  function validateNew(expected: string[]) {
    const rows = (ledger.all(through) as ScopedLedgerRow[]).map(portableEnvelope);
    expect(rows.map(({ entity, op }) => `${entity}:${op}`)).toEqual(expected);
    for (const row of rows) assertRecordChange(row, storeKey);
    through = rows.at(-1)?.seq ?? through;
  }
  const first = store.post({ ...fields, recommended: { label: "Write-through", reason: "Fresher counts." } });
  validateNew(["decisions:put"]);
  const updated = store.update(first.id, { question: "Should writes update cache?" });
  validateNew(["decisions:put"]);
  store.markSeen(first.id, updated.revision);
  validateNew([]);
  store.answer(draft(first.id, updated.revision));
  validateNew(["decisions:put"]);
  store.markDelivered(first.id);
  validateNew(["decisions:put"]);
  const second = store.post(fields);
  validateNew(["decisions:put"]);
  store.withdraw(second.id, "No longer needed.");
  validateNew(["decisions:put"]);
  for (let n = 0; n < 5; n++) {
    store.setStatus(report);
    validateNew(["status_reports:put"]);
  }
  store.setStatus(report);
  validateNew(["status_reports:put", "status_reports:delete"]);
  const [tracked] = store.editPullRequests([pr], []);
  validateNew(["status_pull_requests:put"]);
  store.savePullRequestResult(tracked, { kind: "open", title: "Local refresh" }, date);
  validateNew([]);
  store.editPullRequests([], [pr]);
  validateNew(["status_pull_requests:delete"]);
});
