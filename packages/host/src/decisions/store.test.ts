import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { openDbAt, paths, type Db } from "@spider/db-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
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

  it("isolates session numbers and prunes reports", () => {
    expect([parent().post(fields).id, fork().post({ ...fields, title: "Fork's choice" }).id]).toEqual(["D1", "D1"]);
    expect(parent().list().map(row => row.title)).toEqual(["Cache strategy"]);
    const other = openDecisionStore(db, "new");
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
