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
import { createPullRequestFetcher, PullRequestRefresh } from "./pull-request-fetch";
import { sessionStatusView } from "./status-screen";
import { createHostSessionFixture } from "../__tests__/fixtures/pi-events";
import { windowedHistory } from "../__tests__/fixtures/windowed-session";
import { registerDecisionSessions } from "./session";
import { DecisionInputError, openDecisionStore } from "./store";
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

  it("rejects a slash in the session ID before opening a decision writer", () => {
    expect(() => openDecisionStore(db, "parent/child", emptyHistory("parent/child"))).toThrow(DecisionInputError);
    expect(db.prepare("SELECT count(*) FROM decisions").pluck().get()).toBe(0);
  });

  const over = `${"é".repeat(4096)}x`; // 8,193 UTF-8 bytes.
  const overFields: [string, DecisionFields][] = [
    ["61-code-point title", { ...fields, title: "😀".repeat(61) }],
    ["61-code-point option label", { ...fields, options: [{ ...fields.options[0]!, label: "界".repeat(61) }, fields.options[1]!] }],
    ["why", { ...fields, why: over }],
    ["question", { ...fields, question: over }],
    ["effect", { ...fields, options: [{ ...fields.options[0]!, effect: over }, fields.options[1]!] }],
    ["preview", { ...fields, options: [{ ...fields.options[0]!, preview: over }, fields.options[1]!] }],
    ["recommendation reason", { ...fields, recommended: { label: "Write-through", reason: over } }],
  ];
  it.each(overFields)("refuses an over-limit %s through the store writer", (_name, invalid) => {
    const store = parent();
    expect(() => store.post(invalid)).toThrow(DecisionInputError);
    expect(store.list()).toEqual([]);
  });

  it("rejects over-limit updates, answers, notes and withdrawal reasons atomically", () => {
    const store = parent();
    const first = store.post(fields);
    for (const patch of [
      { why: over }, { question: over },
      { options: [{ ...fields.options[0]!, effect: over }, fields.options[1]!] },
      { options: [{ ...fields.options[0]!, preview: over }, fields.options[1]!] },
      { recommended: { label: "Write-through", reason: over } },
    ]) expect(() => store.update(first.id, patch)).toThrow(DecisionInputError);
    expect(() => store.answer({ ...draft(first.id), answer: { kind: "custom", text: over } })).toThrow(DecisionInputError);
    expect(() => store.answer({ ...draft(first.id), note: over })).toThrow(DecisionInputError);
    expect(() => store.withdraw(first.id, over)).toThrow(DecisionInputError);
    expect(store.list()).toEqual([first]);
  });

  it("accepts exactly 8,192 UTF-8 bytes for each long decision field", () => {
    const edge = "é".repeat(4096);
    expect(Buffer.byteLength(edge)).toBe(8192);
    const store = parent();
    const first = store.post({ ...fields, why: edge, question: edge,
      options: [{ ...fields.options[0]!, effect: edge, preview: edge }, fields.options[1]!],
      recommended: { label: "Write-through", reason: edge } });
    const answered = store.answer({ id: first.id, revision: first.revision, answer: { kind: "custom", text: edge }, note: edge });
    expect(answered).toMatchObject({ why: edge, question: edge, answer: { text: edge }, note: edge });
    expect(store.list()[0]?.options[0]).toMatchObject({ effect: edge, preview: edge });
    expect(store.list()[0]?.recommended).toMatchObject({ reason: edge });
    const second = store.post(fields);
    expect(store.withdraw(second.id, edge).withdrawReason).toBe(edge);
  });

  it.each(["\u202e", "\u2066", "\u200b", "\u2060", "\ufeff", "\u061c"])(
    "refuses invisible format characters in new single-line fields (%s)", mark => {
      const store = parent();
      expect(() => store.post({ ...fields, title: `Cache${mark}strategy` })).toThrow(DecisionInputError);
      expect(() => store.post({ ...fields, options: [{ ...fields.options[0]!, label: `Write${mark}through` }, fields.options[1]!] })).toThrow(DecisionInputError);
      for (const bad of [
        { ...report, headline: `Cache${mark}work` }, { ...report, done: [`Done${mark}work`] },
        { ...report, now: [`Now${mark}work`] }, { ...report, next: [`Next${mark}work`] },
        { ...report, risks: [`Risk${mark}work`] },
      ]) expect(() => store.setStatus(bad)).toThrow(DecisionInputError);
      expect(store.list()).toEqual([]);
      expect(store.viewStatus()).toBeNull();
    },
  );

  const escaped = "\\".repeat(8192);
  const nearlyFull: DecisionFields = { ...fields, why: escaped, question: escaped,
    options: [{ ...fields.options[0]!, preview: escaped }, { ...fields.options[1]!, preview: escaped }],
    recommended: { label: "Write-through", reason: "\\".repeat(6000) } };

  it("rejects a decision whose combined JSON-encoded record exceeds the restore limit", () => {
    const store = parent();
    const oversized = { ...fields, why: escaped, question: escaped,
      options: ["A", "B", "C", "D"].map(label => ({ label, effect: escaped, preview: escaped })) };
    expect(() => store.post(oversized)).toThrow(/128.*(KiB|KB)|131,?072/i);
    expect(store.list()).toEqual([]);
  });

  it("rejects an update that makes a portable decision exceed the restore limit", () => {
    const store = parent();
    const first = store.post(nearlyFull);
    const options = nearlyFull.options.map(option => ({ ...option, effect: escaped }));
    expect(() => store.update(first.id, { options })).toThrow(/128.*(KiB|KB)|131,?072/i);
    expect(store.list()).toEqual([first]);
  });

  it("rejects an answer or withdrawal that would exceed the restore limit", () => {
    const store = parent();
    const first = store.post(nearlyFull);
    expect(() => store.answer({ id: first.id, revision: first.revision, answer: { kind: "custom", text: escaped }, note: escaped }))
      .toThrow(/128.*(KiB|KB)|131,?072/i);
    expect(() => store.withdraw(first.id, escaped)).toThrow(/128.*(KiB|KB)|131,?072/i);
    expect(store.list()).toEqual([first]);
  });

  it("accepts an exactly 128 KiB decision record and refuses one byte more", () => {
    const encodedSize = (input: DecisionFields) => Buffer.byteLength(JSON.stringify({
      session_id: "parent", number: 1, title: input.title, why: input.why, question: input.question,
      options_json: JSON.stringify(input.options), recommended_json: JSON.stringify(input.recommended),
      multi_select: 0, waiting: 0, state: "open", revision: 1, answer_json: null, note: null,
      withdraw_reason: null, created_at: date, updated_at: date, answer_seq: null, answered_at: null, delivered_at: null,
    }));
    const options = [{ ...nearlyFull.options[0]!, effect: "x".repeat(8192) }, nearlyFull.options[1]!];
    const partial = { ...nearlyFull, options };
    const padding = 131072 - encodedSize(partial);
    expect(padding).toBeGreaterThanOrEqual(0);
    const atLimit = { ...partial, options: [options[0]!, { ...options[1]!, effect: `${options[1]!.effect}${"x".repeat(padding)}` }] };
    expect(encodedSize(atLimit)).toBe(131072);
    const store = parent();
    const saved = store.post(atLimit);
    const tooLarge = { ...atLimit, options: [atLimit.options[0]!, { ...atLimit.options[1]!, effect: `${atLimit.options[1]!.effect}x` }] };
    expect(() => store.post(tooLarge)).toThrow(/128.*(KiB|KB)|131,?072/i);
    expect(store.list()).toEqual([saved]);
  });

  it("rejects malformed Unicode instead of saving a different portable value", () => {
    const store = parent();
    expect(() => store.post({ ...fields, why: `${fields.why}\ud800` })).toThrow(DecisionInputError);
    expect(() => store.setStatus({ ...report, headline: "Bad\ud800 headline" })).toThrow(DecisionInputError);
    expect(store.list()).toEqual([]);
    expect(store.viewStatus()).toBeNull();
  });

  it("accepts a 32,768-byte serialized report and rejects the next byte", () => {
    const store = parent();
    const skeleton = { headline: "", done: [], now: ["N"], next: ["X"] };
    const remaining = 32768 - Buffer.byteLength(JSON.stringify(skeleton));
    const headline = "é".repeat(Math.floor(remaining / 2)) + (remaining % 2 ? "x" : "");
    const atLimit = { ...skeleton, headline };
    expect(Buffer.byteLength(JSON.stringify(atLimit))).toBe(32768);
    expect(store.setStatus(atLimit)).toMatchObject({ version: 1, report: atLimit });
    expect(() => store.setStatus({ ...atLimit, headline: `${headline}x` })).toThrow(DecisionInputError);
    expect(store.viewStatus()).toMatchObject({ version: 1, report: atLimit });
  });

  it("escapes a legacy session name without changing the saved report", () => {
    const store = parent();
    store.setStatus(report);
    const session = { sessionId: "parent", store, ctx: { sessionManager: { getSessionName: () => "Café\u202eplan" } } } as unknown as Parameters<typeof sessionStatusView>[0];
    expect(sessionStatusView(session)?.sessionName).toBe("Café\\u202eplan");
    expect(store.viewStatus()?.report).toEqual(report);
  });

  it("never sends a foreign stored PR URL to gh or authenticated HTTP", async () => {
    const store = parent();
    const insert = db.prepare("INSERT INTO status_pull_requests (session_id, key, url, generation) VALUES (?, ?, ?, ?)");
    insert.run("parent", "github:a/b/1", "https://github.com.evil.example/a/b/pull/1", "old-gh");
    insert.run("parent", "ado:o/p/r/17", "https://dev.azure.com.evil.example/o/p/_git/r/pullrequest/17", "old-ado");
    const calls: string[] = [];
    const fetcher = createPullRequestFetcher({
      run: async program => {
        calls.push(program);
        return { ok: true, stderr: "", stdout: program === "az" ? "fixture-token" : JSON.stringify({ number: 42, title: "Good", state: "OPEN" }) };
      },
      request: async url => { calls.push(`http:${new URL(url).hostname}`); return Response.json({ status: "active", title: "Good" }); },
    });
    const service = new PullRequestRefresh(store, fetcher, { now: () => date, admitted: () => true, changed() {} });
    onTestFinished(() => service.close());
    await service.refresh();
    expect(store.listPullRequests()).toEqual([]);
    expect(calls).toEqual([]);
    const gh = parsePullRequest("https://github.com/example/repo/pull/42")!;
    const ado = parsePullRequest("https://dev.azure.com/example/sample/_git/repo/pullrequest/18")!;
    store.editPullRequests([gh, ado], []);
    await service.refresh();
    expect(calls).toEqual(["gh", "az", "http:dev.azure.com"]);
    expect(store.listPullRequests().map(row => row.title)).toEqual(["Good", "Good"]);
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
  expect(() => session.store.post(fields)).toThrow(/can't read.*earlier history/i);
  expect(() => session.submit(draft(existing.id))).toThrow(/can't read.*earlier history/i);
  expect(session.store.list()).toEqual([existing]);
  if (mode === "unreadable") {
    unreadable = false;
    const reopened = target.start();
    expect(reopened.submit(draft(existing.id))).toMatchObject({ id: "D1", answerSeq: 5, deliveredAt: null });
    const next = reopened.store.post(fields);
    expect(reopened.submit(draft(next.id))).toMatchObject({ id: "D9", answerSeq: 6, deliveredAt: null });
  }
});

it("writes 60 multibyte code points through the store and roaming codec", () => {
  const fixture = createReplica("worktree", "11111111-1111-4111-8111-111111111111");
  onTestFinished(() => fixture.close());
  const { db, storeKey } = fixture;
  db.raw.pragma("synchronous = OFF");
  seedSession(db, "session-a", 1, storeKey, 4096);
  db.raw.transaction(() => { for (const trigger of GENERATED_SESSION_ROW_TRIGGERS) db.exec(trigger.sql); }).immediate();
  const store = openDecisionStore(db, "session-a", emptyHistory("session-a"));
  const title = "界".repeat(60), label = "😀".repeat(60);
  const posted = store.post({ ...fields, title, options: [{ ...fields.options[0]!, label }, fields.options[1]!],
    recommended: { label, reason: "Fresher counts." } });
  expect(store.list()[0]).toMatchObject({ title, options: posted.options });
  const saved = db.prepare("SELECT *, body_json AS portable_json FROM roam_changes WHERE entity = 'decisions' ORDER BY seq DESC LIMIT 1").get() as ScopedLedgerRow;
  const change = portableEnvelope(saved);
  expect(() => assertRecordChange(change, storeKey)).not.toThrow();
  expect(change.body).toMatchObject({ title, options_json: JSON.stringify(posted.options) });
});

it("keeps legacy long and invisible-format text portable and unchanged on an unrelated update", () => {
  const fixture = createReplica("worktree", "11111111-1111-4111-8111-111111111111");
  onTestFinished(() => fixture.close());
  const { db, storeKey } = fixture;
  db.raw.pragma("synchronous = OFF");
  seedSession(db, "session-a", 1, storeKey, 4096);
  db.raw.transaction(() => { for (const trigger of GENERATED_SESSION_ROW_TRIGGERS) db.exec(trigger.sql); }).immediate();
  const store = openDecisionStore(db, "session-a", emptyHistory("session-a"));
  const posted = store.post(fields);
  const title = "Old\u202e title", why = `${"é".repeat(4096)}x`, label = "Old\u200b option";
  const options = [{ ...fields.options[0]!, label }, fields.options[1]!];
  db.prepare("UPDATE decisions SET title = ?, why = ?, options_json = ? WHERE session_id = ? AND number = ?")
    .run(title, why, JSON.stringify(options), "session-a", posted.number);
  const latest = () => portableEnvelope(db.prepare("SELECT *, body_json AS portable_json FROM roam_changes WHERE entity = 'decisions' ORDER BY seq DESC LIMIT 1").get() as ScopedLedgerRow);
  expect(() => assertRecordChange(latest(), storeKey)).not.toThrow();
  expect(store.update(posted.id, { waiting: true })).toMatchObject({ title, why, options, waiting: true });
  expect(store.list()[0]).toMatchObject({ title, why, options });
  expect(() => assertRecordChange(latest(), storeKey)).not.toThrow();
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
