import type { Db } from "@spider/db-core";
import { readTodoReviewContext, type TodoReviewEntry } from "./review-context";
import { parseTodoVerdict, type TodoProposal, type TodoReviewVerdict } from "./review-verdict";
import { commitTodoReview, type TodoCommitDecision } from "./store";
import type { Todo } from "./types";

export type TodoReviewRequest = Omit<TodoProposal, "source"> & (
  { source: "tool" } | { source: "learner"; runningTasks: readonly string[] }
);
export type TodoReviewer = (request: TodoReviewRequest, entries: readonly TodoReviewEntry[], signal: AbortSignal) => Promise<unknown>;

type ReviewerUnavailable = "reviewer disabled" | "reviewer unavailable";
type ReviewSkipped = ReviewerUnavailable | "aborted" | `timeout after ${number} ms` |
  "invalid reviewer verdict" | "candidate too long to review" | "review context changed";

export interface TodoReviewOptions {
  reviewer?: TodoReviewer;
  timeoutMs?: unknown;
  signal?: AbortSignal;
  getRunningTasks?: () => readonly string[];
  assertCanWrite?: () => void;
  skipReason?: ReviewerUnavailable;
}

type AffectedTodo = { todo: Todo; sessionId: string };
export type TodoAddOutcome =
  | (AffectedTodo & { status: "added" | "updated" | "duplicate"; targetRejected?: true })
  | (AffectedTodo & { status: "review_skipped"; reviewSkipped: ReviewSkipped })
  | { status: "dropped"; reviewSkipped: ReviewSkipped }
  | { status: "not_actionable" };

type ReviewerReply = { ok: true; raw: unknown } | { ok: false; reason: ReviewSkipped };

async function callReviewer(
  reviewer: TodoReviewer, request: TodoReviewRequest, entries: readonly TodoReviewEntry[], opts: TodoReviewOptions,
): Promise<ReviewerReply> {
  const { timeoutMs, signal } = opts;
  const ms = typeof timeoutMs === "number" && Number.isInteger(timeoutMs) && timeoutMs >= 1_000 && timeoutMs <= 120_000
    ? timeoutMs : 45_000;
  const controller = new AbortController();
  let resolveCancellation!: (reply: ReviewerReply) => void;
  const cancelled = new Promise<ReviewerReply>(resolve => { resolveCancellation = resolve; });
  const cancel = (reason: ReviewSkipped) => {
    resolveCancellation({ ok: false, reason });
    controller.abort();
  };
  const onAbort = () => cancel("aborted");
  if (signal?.aborted) return { ok: false, reason: "aborted" };
  signal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => cancel(`timeout after ${ms} ms`), ms);
  const invoke = async (): Promise<ReviewerReply> => {
    try {
      return { ok: true, raw: await reviewer(request, entries, controller.signal) };
    } catch {
      return { ok: false, reason: "reviewer unavailable" };
    }
  };
  try {
    return await Promise.race([cancelled, invoke()]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

export async function reviewedAddTodo(db: Db, proposal: TodoProposal, opts: TodoReviewOptions = {}): Promise<TodoAddOutcome> {
  const { source, sessionId, text } = proposal;
  const { reviewer, assertCanWrite, skipReason } = opts;
  const fallback = (reason: ReviewSkipped): TodoAddOutcome => {
    if (source === "learner") return { status: "dropped", reviewSkipped: reason };
    const result = commitTodoReview(db, sessionId, text, { kind: "insert" }, assertCanWrite);
    if (result.status === "stale") throw new Error("Unreviewed todo insert cannot be stale");
    return result.status === "duplicate" ? result : { ...result, status: "review_skipped", reviewSkipped: reason };
  };

  const tooLong = text.length > 8_000;
  const context = readTodoReviewContext(db, sessionId, text, !tooLong && !!reviewer && !opts.signal?.aborted);
  if (context.kind === "exact") {
    const { sessionId, seq, text } = context.target;
    return { status: "duplicate", sessionId, todo: { seq, text, done: false } };
  }
  if (tooLong) return fallback("candidate too long to review");
  if (!reviewer) return fallback(skipReason ?? "reviewer unavailable");
  if (opts.signal?.aborted) return fallback("aborted");

  const request: TodoReviewRequest = source === "learner"
    ? { source, sessionId, text, runningTasks: opts.getRunningTasks?.() ?? [] }
    : { source, sessionId, text };
  const entries = context.entries.map(({ sessionId, seq, text }) => ({ sessionId, seq, text }));
  const reply = await callReviewer(reviewer, request, entries, opts);
  if (!reply.ok) return fallback(reply.reason);

  let verdict: TodoReviewVerdict;
  try {
    verdict = parseTodoVerdict(reply.raw, proposal, context.entries);
  } catch {
    return fallback("invalid reviewer verdict");
  }
  let decision: TodoCommitDecision;
  switch (verdict.verdict) {
    case "not_actionable": return { status: "not_actionable" };
    case "add":
      // An unrelated verdict does not need its shortlist to stay current.
      decision = verdict.targetRejected ? { kind: "insert" } : { kind: "insert", expected: context.entries };
      break;
    case "duplicate": decision = { kind: "duplicate", target: verdict.target }; break;
    case "update": decision = { kind: "merge", target: verdict.target, detail: verdict.detail }; break;
  }
  const result = commitTodoReview(db, sessionId, text, decision, assertCanWrite);
  if (result.status === "stale") return fallback("review context changed");
  return verdict.verdict === "add" && verdict.targetRejected ? { ...result, targetRejected: true } : result;
}
