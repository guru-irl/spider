import { MAX_ENTRY_LENGTH, normalizeTodoText, type OpenTodoSnapshot } from "./review-context";

export type TodoProposal = { source: "tool" | "learner"; sessionId: string; text: string };
export type TodoReviewVerdict = { reason: string } & (
  | { verdict: "add"; targetRejected?: true }
  | { verdict: "not_actionable" }
  | { verdict: "duplicate"; target: OpenTodoSnapshot }
  | { verdict: "update"; target: OpenTodoSnapshot; detail: string }
);

const unrelatedTarget = { verdict: "add", reason: "Cited entry lacks evidence of the same task", targetRejected: true } as const;
// Ignore glue words, not action verbs, negation, or qualifiers like "old" and "new".
const glueWords = new Set(["a", "an", "and", "at", "for", "from", "in", "of", "on", "the", "to", "using", "with"]);

function taskEvidence(text: string) {
  const refs = new Set<string>();
  const withoutRefs = normalizeTodoText(text).toLowerCase().replace(
    /(?<![\p{L}\p{N}_])(?:pr\s*#\s*|pr\s+|#)(\d+)(?![\p{L}\p{N}_])/gu,
    (_, number: string) => { refs.add(number); return " "; },
  );
  const words = (withoutRefs.match(/[\p{L}\p{M}\p{N}]+(?:[-_][\p{L}\p{M}\p{N}]+)*/gu) ?? [])
    .filter(word => !glueWords.has(word));
  return { refs, words };
}

function isDuplicateTask(proposal: string, existing: string): boolean {
  const withoutFinalPeriod = (text: string) => normalizeTodoText(text).replace(/\.$/u, "");
  if (withoutFinalPeriod(proposal) === withoutFinalPeriod(existing)) return true;

  const a = taskEvidence(proposal);
  const b = taskEvidence(existing);
  if (a.refs.size === 0 || a.refs.size !== b.refs.size || [...a.refs].some(ref => !b.refs.has(ref))) return false;
  if (a.words.length !== b.words.length) return false;
  // A repeated word does not count as two clues about the task.
  if (a.words.length < 2 || a.words[0] === a.words[1] || a.words[0] !== b.words[0] || a.words[1] !== b.words[1]) return false;

  // A numbered reference can cover several tasks. Require most of the wording to match too.
  const distinct = new Set(a.words);
  const other = new Set(b.words);
  const shared = [...distinct].filter(word => other.has(word)).length;
  return 3 * shared >= 2 * Math.max(distinct.size, other.size);
}

function isUpdateRestatement(beforeDetail: string, existing: string): boolean {
  const restatement = normalizeTodoText(beforeDetail);
  const task = normalizeTodoText(existing);
  if (restatement === task) return true;
  const sentence = task.endsWith(".") ? task : `${task}.`;
  return restatement === sentence || restatement.startsWith(`${sentence} `);
}

function invalidVerdict(): never {
  throw new Error("invalid reviewer verdict");
}

function replyObject(raw: unknown): Record<string, unknown> {
  if (typeof raw === "string") {
    if (raw.length > 8_192) invalidVerdict();
    const fenced = /^\s*```(?:json)?\r?\n([\s\S]*?)\r?\n```\s*$/.exec(raw);
    try { raw = JSON.parse(fenced ? fenced[1] : raw); } catch { invalidVerdict(); }
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) invalidVerdict();
  const prototype = Object.getPrototypeOf(raw);
  if (prototype !== Object.prototype && prototype !== null) invalidVerdict();
  return raw as Record<string, unknown>;
}

export function parseTodoVerdict(
  raw: unknown, proposal: TodoProposal, entries: readonly OpenTodoSnapshot[],
): TodoReviewVerdict {
  const reply = replyObject(raw);
  const { verdict, reason } = reply;
  if (typeof reason !== "string" || reason.length > 240 || !reason.trim()) invalidVerdict();
  const keys = ["verdict", "reason"];
  if (verdict === "duplicate" || verdict === "update") keys.push("session_id", "seq");
  if (verdict === "update") keys.push("detail");
  if (Reflect.ownKeys(reply).length !== keys.length || !keys.every(key => Object.hasOwn(reply, key))) invalidVerdict();

  if (verdict === "add") return { verdict, reason };
  if (verdict === "not_actionable" && proposal.source === "learner") return { verdict, reason };
  if (verdict !== "duplicate" && verdict !== "update") invalidVerdict();

  const { session_id: sessionId, seq } = reply;
  if (typeof sessionId !== "string" || typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 1) invalidVerdict();
  const targets = entries.filter(entry => entry.sessionId === sessionId && entry.seq === seq);
  if (targets.length !== 1) invalidVerdict();
  const [target] = targets;
  if (verdict === "duplicate") {
    return isDuplicateTask(proposal.text, target.text) ? { verdict, reason, target } : unrelatedTarget;
  }

  const { detail } = reply;
  if (typeof detail !== "string" || !detail || detail !== detail.trim() || detail.length > 512) invalidVerdict();
  const detailStart = proposal.text.indexOf(detail);
  if (detailStart < 0) invalidVerdict();
  // The whole task must already be present before the detail. Don't splice across it.
  const beforeDetail = /\s/u.test(proposal.text.charAt(detailStart - 1)) ? proposal.text.slice(0, detailStart) : "";
  if (!isUpdateRestatement(beforeDetail, target.text)) return unrelatedTarget;
  if (normalizeTodoText(target.text).includes(normalizeTodoText(detail))) invalidVerdict();
  if (target.text.length + 2 + detail.length > MAX_ENTRY_LENGTH) return { verdict: "duplicate", reason, target };
  return { verdict, reason, target, detail };
}
