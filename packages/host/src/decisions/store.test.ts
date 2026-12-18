import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDbAt, paths, type Db } from "@spider/db-core";
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from "vitest";
import { createReplica } from "@spider/db-core/testutil";
import { assertRecordChange } from "@spider/db-core/roam/codec";
import { GENERATED_V15_SESSION_ROW_TRIGGERS } from "@spider/db-core/roam/generated-v15";
import { portableEnvelope, type ScopedLedgerRow } from "@spider/db-core/roam/scoped-prefix";
import { seedSession } from "@spider/db-core/roam/seed";
import { parsePullRequest } from "./pull-requests";
import { DecisionDatabaseError, openDecisionStore } from "./store";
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

function seedReport(db: Db, sessionId: string, version: number, saved: StatusReport) {
  db.prepare("INSERT INTO status_reports (session_id, version, report_json, created_at) VALUES (?, ?, ?, ?)")
    .run(sessionId, version, JSON.stringify(saved), date);
}

function draft(id: DecisionId, revision = 1): AnswerDraft {
  return { id, revision, answer: { kind: "options", labels: ["Write-through"] }, note: "Keep counts fresh." };
}

describe("decision store", () => {
  let path: string;
  let db: Db;
  let peer: Db;
  const parent = () => openDecisionStore(db, "parent", () => date);
  const fork = () => openDecisionStore(peer, "fork", () => date);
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

  it("isolates session numbers and reads historical reports without pruning or offering a writer", () => {
    expect([parent().post(fields).id, fork().post({ ...fields, title: "Fork's choice" }).id]).toEqual(["D1", "D1"]);
    expect(parent().list().map(row => row.title)).toEqual(["Cache strategy"]);
    const other = openDecisionStore(db, "new");
    expect(other.list()).toEqual([]);
    expect(other.viewStatus()).toBeNull();
    for (let n = 1; n <= 6; n++) seedReport(db, "parent", n, { ...report, headline: `Report ${n}` });
    seedReport(peer, "fork", 7, report);
    expect(fork().viewStatus()).toEqual({ version: 7, report, createdAt: date });
    expect(reopen().viewStatus()).toEqual({ version: 6, report: { ...report, headline: "Report 6" }, createdAt: date });
    const versions = (sessionId: string) => db.prepare("SELECT version FROM status_reports WHERE session_id = ? ORDER BY version").pluck().all(sessionId);
    expect(versions("parent")).toEqual([1, 2, 3, 4, 5, 6]);
    expect(versions("fork")).toEqual([7]);
    expect(parent()).not.toHaveProperty("setStatus");
  });

  it("isolates corrupt historical JSON from decisions and tracked PRs", () => {
    db.prepare("INSERT INTO status_reports (session_id, version, report_json, created_at) VALUES (?, 1, ?, ?)")
      .run("parent", "not-json", date);
    const store = parent();
    expect(() => store.viewStatus()).toThrow(DecisionDatabaseError);
    expect(store.post(fields).id).toBe("D1");
    expect(store.listPullRequests()).toEqual([]);
    expect(fork().viewStatus()).toBeNull();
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
    const otherWriter = openDecisionStore(peer, "parent", () => date);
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

it("reads only the newest five retained reports for each session without writing", () => {
  const dir = mkdtempSync(join(tmpdir(), "retained-status-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "project.db");
  const db = openDbAt(path, "worktree");
  onTestFinished(() => db.close());
  const peer = openDbAt(path, "worktree");
  onTestFinished(() => peer.close());
  for (let n = 1; n <= 7; n++) seedReport(db, "parent", n, { ...report, headline: `Parent ${n}` });
  for (const n of [3, 7, 11]) seedReport(db, "fork", n, { ...report, headline: `Fork ${n}` });
  const rows = () => db.prepare("SELECT session_id, version, report_json, created_at FROM status_reports ORDER BY session_id, version").all();
  const changes = (connection: Db) => connection.prepare("SELECT total_changes()").pluck().get();
  const before = rows(), parentChanges = changes(db), forkChanges = changes(peer);
  db.raw.pragma("query_only = ON");
  peer.raw.pragma("query_only = ON");

  expect(openDecisionStore(db, "parent").retainedStatuses?.()).toEqual([7, 6, 5, 4, 3].map(version => ({
    version, report: { ...report, headline: `Parent ${version}` }, createdAt: date,
  })));
  expect(openDecisionStore(peer, "fork").retainedStatuses?.()).toEqual([11, 7, 3].map(version => ({
    version, report: { ...report, headline: `Fork ${version}` }, createdAt: date,
  })));
  expect(openDecisionStore(db, "empty").retainedStatuses?.()).toEqual([]);
  expect(rows()).toEqual(before);
  expect(changes(db)).toEqual(parentChanges);
  expect(changes(peer)).toEqual(forkChanges);
});

it("validates each portable change captured from the local decision store", () => {
  const fixture = createReplica("worktree", "11111111-1111-4111-8111-111111111111");
  onTestFinished(() => fixture.close());
  const { db, storeKey } = fixture;
  db.raw.pragma("synchronous = OFF");
  seedSession(db, "session-a", 1, storeKey, 4096);
  db.raw.transaction(() => {
    for (const trigger of GENERATED_V15_SESSION_ROW_TRIGGERS) db.exec(trigger.sql);
  }).immediate();
  const store = openDecisionStore(db, "session-a", () => date);
  const pr = parsePullRequest("https://dev.azure.com/example/Mixed%20Project/_git/MixedRepo/pullrequest/42");
  if (!pr) throw new Error("Invalid fixture pull request");
  const ledger = db.prepare("SELECT *, body_json AS portable_json FROM roam_changes WHERE seq > ? ORDER BY seq");
  let through = 0;
  function validateNew(expected: string[]) {
    const rows = (ledger.all(through) as ScopedLedgerRow[]).map(row => portableEnvelope(row, storeKey));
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
  // Older stores captured both publication and retention changes.
  seedReport(db, "session-a", 1, report);
  validateNew(["status_reports:put"]);
  expect(store.viewStatus()?.report).toEqual(report);
  validateNew([]);
  db.prepare("DELETE FROM status_reports WHERE session_id = ? AND version = 1").run("session-a");
  validateNew(["status_reports:delete"]);
  const [tracked] = store.editPullRequests([pr], []);
  validateNew(["status_pull_requests:put"]);
  store.savePullRequestResult(tracked, { kind: "open", title: "Local refresh" }, date);
  validateNew([]);
  store.editPullRequests([], [pr]);
  validateNew(["status_pull_requests:delete"]);
});
