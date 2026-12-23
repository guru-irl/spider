import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { openDb, type Db } from "@spider/db-core";
import { expect, it, onTestFinished, vi } from "vitest";
import { readReviewContext, type ReviewCandidate } from "../review-context";
import { buildReviewRequest, reviewCandidates } from "../review-candidates";
import { parseReviewVerdict } from "../review-verdict";

const owner = { project: "project-a", sessionId: "parent-a" };
const proposal = { goal: "Check the manifest", doneWhen: "The manifest is verified" };
const addReply = { verdict: "add", reason: "different work" };

function fixture() {
  const parent = join(process.cwd(), ".spider", "scratch");
  mkdirSync(parent, { recursive: true });
  const root = mkdtempSync(join(parent, "ledger-review-"));
  let db: Db | undefined;
  onTestFinished(() => {
    try { db?.close(); } finally { rmSync(root, { recursive: true, force: true }); }
  });
  db = openDb(join(root, "test.db"));
  // The interim work table's relevant columns, without other lanes' schema APIs.
  db.exec(`CREATE TABLE ledger_work (
    id TEXT PRIMARY KEY, project TEXT NOT NULL, session_id TEXT NOT NULL,
    display_number INTEGER NOT NULL, goal TEXT NOT NULL, normalized_goal TEXT NOT NULL,
    done_when TEXT NOT NULL, state TEXT NOT NULL, revision INTEGER NOT NULL
  )`);
  const insert = db.prepare(`INSERT INTO ledger_work
    (id, project, session_id, display_number, goal, normalized_goal, done_when, state, revision)
    VALUES (@id, @project, @sessionId, @displayNumber, @goal, @normalizedGoal, @doneWhen, @state, @revision)`);
  function seed(item: Partial<ReviewCandidate> & { id: string; goal: string; project?: string; sessionId?: string; normalizedGoal?: string; state?: string }) {
    insert.run({
      project: owner.project, sessionId: owner.sessionId, displayNumber: 1,
      normalizedGoal: item.goal, doneWhen: proposal.doneWhen, state: "next", revision: 1,
      ...item,
    });
  }
  return { db, seed };
}

function target(overrides: Partial<ReviewCandidate> = {}): ReviewCandidate {
  return { id: "work-1", displayNumber: 1, goal: proposal.goal, doneWhen: proposal.doneWhen, revision: 7, ...overrides };
}

it("finds a normalized exact match only in the owning project and session, including paused", () => {
  const { db, seed } = fixture();
  seed({ id: "elsewhere", project: "project-b", goal: "Check Café manifest" });
  seed({ id: "other-parent", sessionId: "parent-b", goal: "Check Café manifest" });
  seed({ id: "ended", goal: "Check Café manifest", state: "delivered" });
  seed({ id: "paused", goal: "Check Café manifest", normalizedGoal: "Check Café manifest", state: "paused", revision: 8 });
  // This is the normalized key produced by the store, not a second normalization API.
  expect(readReviewContext(db, owner, "Check Café manifest")).toMatchObject({
    kind: "exact", target: { id: "paused", revision: 8 },
  });
  expect(readReviewContext(db, { project: "project-b", sessionId: "parent-b" }, "Check Café manifest", false))
    .toEqual({ kind: "shortlist", entries: [] });
});

it("finds an exact match even when the goal is too long for a shortlist", () => {
  const { db, seed } = fixture();
  const goal = "Manifest ".padEnd(2_100, "x");
  seed({ id: "long", goal, state: "paused" });
  expect(readReviewContext(db, owner, goal, false)).toMatchObject({ kind: "exact", target: { id: "long" } });
});

it("ranks the bounded same-owner shortlist by the existing term-overlap rule", () => {
  const { db, seed } = fixture();
  seed({ id: "less-related", displayNumber: 2, goal: "Repair unrelated report" });
  seed({ id: "related", displayNumber: 3, goal: "Repair manifest" });
  seed({ id: "paused-related", displayNumber: 1, goal: "Repair manifest", state: "paused", revision: 4 });
  seed({ id: "other-owner", sessionId: "other", goal: "Repair manifest trailer notes" });
  seed({ id: "other-project", project: "other", goal: "Repair manifest trailer notes" });
  seed({ id: "finished", goal: "Repair manifest trailer notes", state: "abandoned" });
  seed({ id: "too-long", goal: "Repair manifest ".padEnd(2_001, "x") });
  const context = readReviewContext(db, owner, "Repair manifest and trailer");
  expect(context.kind).toBe("shortlist");
  if (context.kind !== "shortlist") throw new Error("Expected shortlist");
  expect(context.entries.map(entry => [entry.id, entry.revision])).toEqual([
    ["paused-related", 4], ["related", 1], ["less-related", 1],
  ]);
});

it("limits shortlist size and query terms without using another owner's work", () => {
  const { db, seed } = fixture();
  for (let i = 13; i >= 1; i--) seed({ id: `w${i}`, displayNumber: i, goal: "Check manifest trailer notes" });
  seed({ id: "term-25", displayNumber: 20, goal: "t25 unique" });
  const result = readReviewContext(db, owner, "Check manifest trailer");
  expect(result.kind).toBe("shortlist");
  if (result.kind !== "shortlist") throw new Error("Expected shortlist");
  expect(result.entries.map(entry => entry.id)).toEqual(Array.from({ length: 12 }, (_, i) => `w${i + 1}`));
  const terms = Array.from({ length: 25 }, (_, i) => `t${i + 1}`).join(" ");
  expect(readReviewContext(db, owner, terms)).toEqual({ kind: "shortlist", entries: [] });
});

it("keeps exact keys case-sensitive and can skip shortlist collection", () => {
  const { db, seed } = fixture();
  seed({ id: "one", goal: "Check Foo.ts" });
  expect(readReviewContext(db, owner, "Check foo.ts", false)).toEqual({ kind: "shortlist", entries: [] });
  expect(readReviewContext(db, owner, "Check foo.ts")).toMatchObject({ kind: "shortlist", entries: [{ id: "one" }] });
});

it("fits the serialized reviewer payload under 8192 bytes and cites only sent entries", () => {
  const candidates = Array.from({ length: 12 }, (_, i) => target({
    id: `id-${i}`, displayNumber: i + 1, goal: `Check ${i} ${"🚀\"\\".repeat(200)}`,
  }));
  const built = buildReviewRequest(proposal, candidates);
  expect(built.kind).toBe("ready");
  if (built.kind !== "ready") throw new Error("Expected reviewer request");
  expect(Buffer.byteLength(JSON.stringify({ system: built.system, payload: built.payload }), "utf8")).toBeLessThan(8_192);
  expect(built.system).toContain('"verdict":"update"');
  const payload = JSON.parse(built.payload) as { candidate: { goal: string }; open_entries: Array<{ id: string }> };
  expect(payload.candidate.goal).toBe(proposal.goal);
  expect(payload.open_entries.length).toBeGreaterThan(0);
  expect(payload.open_entries.length).toBeLessThan(candidates.length);
  expect(built.candidates.map(item => item.id)).toEqual(payload.open_entries.map(item => item.id));
  const omitted = candidates.find(item => !built.candidates.some(sent => sent.id === item.id));
  expect(omitted).toBeDefined();
  expect(() => parseReviewVerdict({ verdict: "duplicate", id: omitted!.id, reason: "same" }, proposal, built.candidates)).toThrow();
});

it("skips a candidate that cannot fit as encoded JSON rather than truncating it", () => {
  const result = buildReviewRequest({ goal: "🚀".repeat(2_100), doneWhen: "done" }, []);
  expect(result).toEqual({ kind: "skipped", reason: "candidate too long to review" });
});

it("skips review if no relevant entry fits in the request", () => {
  const result = buildReviewRequest(proposal, [target({ doneWhen: "\\".repeat(8_192) })]);
  expect(result).toEqual({ kind: "skipped", reason: "review context too large" });
});

it("validates duplicate and append-only update against the exact shortlisted ID and revision", () => {
  const entry = target();
  expect(parseReviewVerdict({ verdict: "duplicate", id: "work-1", reason: "same" },
    { ...proposal, goal: "Check the manifest." }, [entry])).toEqual({ verdict: "duplicate", target: entry, reason: "same" });
  const goal = "Check the manifest. Start after the schema check.";
  expect(parseReviewVerdict(JSON.stringify({ verdict: "update", id: "work-1", detail: "Start after the schema check.", reason: "new detail" }),
    { ...proposal, goal }, [entry])).toEqual({ verdict: "refine", target: entry, detail: "Start after the schema check.", reason: "new detail" });
});

it.each([
  ["unknown ID", { verdict: "duplicate", id: "other", reason: "same" }],
  ["missing ID", { verdict: "duplicate", reason: "same" }],
  ["invented detail", { verdict: "update", id: "work-1", detail: "invented", reason: "detail" }],
  ["completion edit", { verdict: "update", id: "work-1", detail: "Start tomorrow.", done_when: "changed", reason: "detail" }],
  ["learner verdict", { verdict: "not_actionable", reason: "no" }],
  ["blank reason", { verdict: "add", reason: "  " }],
  ["unknown key", { ...addReply, extra: null }],
  ["surrounding prose", "answer: {\"verdict\":\"add\",\"reason\":\"x\"}"],
  ["oversized encoded reply", JSON.stringify({ ...addReply, reason: "🚀".repeat(2_100) })],
])("rejects invalid reviewer output: %s", (_label, raw) => {
  expect(() => parseReviewVerdict(raw, { ...proposal, goal: "Check the manifest. Start tomorrow." }, [target()])).toThrow();
});

it("never permits duplicate shortlist IDs to address an ambiguous target", () => {
  expect(() => parseReviewVerdict({ verdict: "duplicate", id: "work-1", reason: "same" }, proposal,
    [target(), target({ revision: 8 })])).toThrow();
});

it("keeps different work distinct despite a reviewer claiming a shared numbered reference", () => {
  const entry = target({ goal: "Document rollback instructions for PR #431" });
  const goal = "Remove rollback instructions for PR 431";
  expect(parseReviewVerdict({ verdict: "duplicate", id: entry.id, reason: "same reference" },
    { ...proposal, goal }, [entry])).toMatchObject({ verdict: "add", targetRejected: true });
});

it("accepts equivalent wording for the same numbered reference", () => {
  const entry = target({ goal: "Review PR #431" });
  expect(parseReviewVerdict({ verdict: "duplicate", id: entry.id, reason: "same task" },
    { ...proposal, goal: "Review PR 431" }, [entry])).toMatchObject({ verdict: "duplicate", target: entry });
});

it("keeps a different completion condition instead of applying an update or duplicate", () => {
  const entry = target();
  const altered = { goal: "Check the manifest. Start tomorrow.", doneWhen: "Skip verification" };
  expect(parseReviewVerdict({ verdict: "update", id: entry.id, detail: "Start tomorrow.", reason: "same" },
    altered, [entry])).toMatchObject({ verdict: "add", targetRejected: true });
  expect(parseReviewVerdict({ verdict: "duplicate", id: entry.id, reason: "same" },
    { ...altered, goal: "Check the manifest." }, [entry])).toMatchObject({ verdict: "add", targetRejected: true });
});

it("does not refine unrelated work or accept a detail already present", () => {
  const entry = target({ goal: "Fix flaky roam test" });
  expect(parseReviewVerdict({ verdict: "update", id: entry.id, detail: "herdr snapshot test", reason: "same" },
    { ...proposal, goal: "Fix flaky herdr snapshot test" }, [entry])).toMatchObject({ verdict: "add", targetRejected: true });
  const repeated = target({ goal: "Check the manifest. Start tomorrow." });
  expect(parseReviewVerdict({ verdict: "update", id: repeated.id, detail: "Start tomorrow.", reason: "same" },
    { ...proposal, goal: "Check the manifest. Start tomorrow. Start tomorrow." }, [repeated]))
    .toMatchObject({ verdict: "add", targetRejected: true });
  const spaced = target({ goal: "Check the manifest. Start\ttomorrow." });
  expect(() => parseReviewVerdict({ verdict: "update", id: spaced.id, detail: "Start tomorrow.", reason: "same" },
    { ...proposal, goal: "Check the manifest. Start\ttomorrow. Start tomorrow." }, [spaced])).toThrow();
});

it.each([
  ["new facts before the detail", "Check the manifest. Wait for approval. Start tomorrow.", "Start tomorrow."],
  ["new facts after the detail", "Check the manifest. Wait for approval. Start tomorrow.", "Wait for approval."],
])("keeps a separate commitment when an update would omit %s", (_label, goal, detail) => {
  expect(parseReviewVerdict({ verdict: "update", id: "work-1", detail, reason: "same" },
    { ...proposal, goal }, [target()])).toMatchObject({ verdict: "add", targetRejected: true });
});

it("returns a validated verdict or visible skip reason without leaking provider errors", async () => {
  let receivedSystem = "";
  expect(await reviewCandidates(proposal, [], { reviewer: async (_payload, _signal, system) => {
    receivedSystem = system;
    return addReply;
  } })).toEqual({ kind: "reviewed", verdict: addReply });
  expect(receivedSystem).toContain('"verdict":"update"');
  expect(await reviewCandidates(proposal, [], {})).toEqual({ kind: "skipped", reason: "reviewer unavailable" });
  expect(await reviewCandidates(proposal, [], { skipReason: "reviewer disabled" }))
    .toEqual({ kind: "skipped", reason: "reviewer disabled" });
  expect(await reviewCandidates(proposal, [], { reviewer: async () => { throw new Error("secret"); } }))
    .toEqual({ kind: "skipped", reason: "reviewer request failed" });
  expect(await reviewCandidates(proposal, [], { reviewer: async () => ({ ...addReply, extra: 1 }) }))
    .toEqual({ kind: "skipped", reason: "invalid reviewer verdict" });
});

it.each(["cancelled", "timeout"] as const)("ignores a late failure after %s", async cause => {
  vi.useFakeTimers();
  onTestFinished(() => { vi.useRealTimers(); });
  const controller = new AbortController();
  const onError = vi.fn();
  let reject!: (error: Error) => void;
  const pending = reviewCandidates(proposal, [], { signal: controller.signal, timeoutMs: 1000, onError,
    reviewer: () => new Promise((_resolve, fail) => { reject = fail; }) });
  if (cause === "cancelled") controller.abort();
  else await vi.advanceTimersByTimeAsync(1000);
  expect(await pending).toEqual(cause === "cancelled" ? { kind: "cancelled" } : { kind: "skipped", reason: "timeout after 1000 ms" });
  reject(Error("late provider failure"));
  await Promise.resolve();
  expect(onError).not.toHaveBeenCalled();
});

it("validates against the proposal and revisions actually sent even if caller objects change", async () => {
  const entry = target();
  const mutableProposal = { ...proposal, goal: "Check the manifest." };
  const result = await reviewCandidates(mutableProposal, [entry], {
    reviewer: async () => {
      entry.revision = 99;
      mutableProposal.doneWhen = "Different condition";
      return { verdict: "duplicate", id: "work-1", reason: "same" };
    },
  });
  expect(result).toMatchObject({ kind: "reviewed", verdict: { verdict: "duplicate", target: { revision: 7 } } });
});

it("distinguishes cancellation from a review timeout and aborts the reviewer", async () => {
  vi.useFakeTimers();
  const restoreTimers: () => void = () => vi.useRealTimers();
  onTestFinished(restoreTimers);
  let reviewSignal: AbortSignal | undefined;
  const reviewer = (_payload: string, signal: AbortSignal) => {
    reviewSignal = signal;
    return new Promise<unknown>(() => {});
  };
  const timed = reviewCandidates(proposal, [], { reviewer, timeoutMs: 1_000 });
  expect(reviewSignal?.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(await timed).toEqual({ kind: "skipped", reason: "timeout after 1000 ms" });
  expect(reviewSignal?.aborted).toBe(true);
  const controller = new AbortController();
  const cancelled = reviewCandidates(proposal, [], { reviewer, signal: controller.signal });
  controller.abort();
  expect(await cancelled).toEqual({ kind: "cancelled" });
  expect(reviewSignal?.aborted).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
  controller.abort();
  expect(await reviewCandidates(proposal, [], { reviewer, signal: controller.signal })).toEqual({ kind: "cancelled" });
});
