import type { ReviewCandidate } from "./review-context";

export type ReviewProposal = { goal: string; doneWhen: string };
export type ReviewVerdict = { reason: string } & (
  | { verdict: "add"; targetRejected?: true }
  | { verdict: "duplicate"; target: ReviewCandidate }
  | { verdict: "refine"; target: ReviewCandidate; detail: string }
);

const unrelatedTarget = {
  verdict: "add", reason: "Cited entry lacks evidence of the same task", targetRejected: true,
} as const;
const differentCompletion = {
  verdict: "add", reason: "Cited entry has a different completion condition", targetRejected: true,
} as const;

// Keep the todo reviewer's task evidence rule: ignore glue, not action words or qualifiers.
const glueWords = new Set(["a", "an", "and", "at", "for", "from", "in", "of", "on", "the", "to", "using", "with"]);
const normalize = (text: string) => text.normalize("NFC").replace(/\s+/gu, " ").trim();

function taskEvidence(text: string) {
  const refs = new Set<string>();
  const withoutRefs = normalize(text).toLowerCase().replace(
    /(?<![\p{L}\p{N}_])(?:pr\s*#\s*|pr\s+|#)(\d+)(?![\p{L}\p{N}_])/gu,
    (_, number: string) => { refs.add(number); return " "; },
  );
  const words = (withoutRefs.match(/[\p{L}\p{M}\p{N}]+(?:[-_][\p{L}\p{M}\p{N}]+)*/gu) ?? [])
    .filter(word => !glueWords.has(word));
  return { refs, words };
}

function isDuplicateTask(proposal: string, existing: string): boolean {
  const withoutFinalPeriod = (text: string) => normalize(text).replace(/\.$/u, "");
  if (withoutFinalPeriod(proposal) === withoutFinalPeriod(existing)) return true;
  const a = taskEvidence(proposal);
  const b = taskEvidence(existing);
  if (a.refs.size === 0 || a.refs.size !== b.refs.size || [...a.refs].some(ref => !b.refs.has(ref))) return false;
  return a.words.length > 0 && a.words.length === b.words.length && a.words.every((word, i) => word === b.words[i]);
}

function isUpdateRestatement(beforeDetail: string, existing: string): boolean {
  const restatement = normalize(beforeDetail);
  const task = normalize(existing);
  if (restatement === task) return true;
  const sentence = task.endsWith(".") ? task : `${task}.`;
  return restatement === sentence;
}

function invalidVerdict(): never { throw new Error("invalid reviewer verdict"); }

function replyObject(raw: unknown): Record<string, unknown> {
  if (typeof raw === "string") {
    if (Buffer.byteLength(raw, "utf8") > 8_192) invalidVerdict();
    const fenced = /^\s*```(?:json)?\r?\n([\s\S]*?)\r?\n```\s*$/.exec(raw);
    try { raw = JSON.parse(fenced ? fenced[1] : raw); } catch { invalidVerdict(); }
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) invalidVerdict();
  const prototype = Object.getPrototypeOf(raw);
  if (prototype !== Object.prototype && prototype !== null) invalidVerdict();
  return raw as Record<string, unknown>;
}

/** Parse only IDs actually sent to the reviewer; carry the observed revision with the target. */
export function parseReviewVerdict(
  raw: unknown, proposal: ReviewProposal, entries: readonly ReviewCandidate[],
): ReviewVerdict {
  const reply = replyObject(raw);
  const { verdict, reason } = reply;
  if (typeof reason !== "string" || reason.length > 240 || !reason.trim()) invalidVerdict();
  const keys = ["verdict", "reason"];
  if (verdict === "duplicate" || verdict === "update") keys.push("id");
  if (verdict === "update") keys.push("detail");
  if (Reflect.ownKeys(reply).length !== keys.length || !keys.every(key => Object.hasOwn(reply, key))) invalidVerdict();

  if (verdict === "add") return { verdict, reason };
  if (verdict !== "duplicate" && verdict !== "update") invalidVerdict();
  if (typeof reply.id !== "string" || !reply.id) invalidVerdict();
  const targets = entries.filter(entry => entry.id === reply.id);
  if (targets.length !== 1) invalidVerdict();
  const [target] = targets;
  if (verdict === "duplicate") {
    if (!isDuplicateTask(proposal.goal, target.goal)) return unrelatedTarget;
    if (normalize(proposal.doneWhen) !== normalize(target.doneWhen)) return differentCompletion;
    return { verdict, reason, target };
  }

  const { detail } = reply;
  if (typeof detail !== "string" || !detail || detail !== detail.trim() || detail.length > 512) invalidVerdict();
  const detailStart = proposal.goal.indexOf(detail);
  if (detailStart < 0) invalidVerdict();
  const beforeDetail = /\s/u.test(proposal.goal.charAt(detailStart - 1)) ? proposal.goal.slice(0, detailStart) : "";
  if (!isUpdateRestatement(beforeDetail, target.goal) || normalize(proposal.goal.slice(detailStart + detail.length))) {
    return unrelatedTarget;
  }
  if (normalize(target.goal).includes(normalize(detail))) invalidVerdict();
  if (normalize(proposal.doneWhen) !== normalize(target.doneWhen)) return differentCompletion;
  return { verdict: "refine", reason, target, detail };
}
