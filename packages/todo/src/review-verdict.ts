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
    .filter(word => !glueWords.has(word))
    .map(word => word === "inspect" ? "check" : word);
  return { refs, words };
}

function isSameTask(proposal: string, existing: string): boolean {
  const a = taskEvidence(proposal);
  const b = taskEvidence(existing);
  if (a.refs.size !== b.refs.size || [...a.refs].some(ref => !b.refs.has(ref))) return false;

  const [shorter, longer] = a.words.length <= b.words.length ? [a.words, b.words] : [b.words, a.words];
  if (shorter.length < 2 || shorter[0] === shorter[1] || shorter[0] !== longer[0] || shorter[1] !== longer[1]) return false;
  if (shorter.every((word, i) => word === longer[i])) return true;
  if (a.refs.size === 0) return false;

  // A numbered reference can cover several tasks. Require most of the wording to match too.
  const distinct = new Set(shorter);
  const other = new Set(longer);
  const shared = [...distinct].filter(word => other.has(word)).length;
  return 3 * shared >= 2 * Math.max(distinct.size, other.size);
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
    return isSameTask(proposal.text, target.text) ? { verdict, reason, target } : unrelatedTarget;
  }

  const { detail } = reply;
  if (typeof detail !== "string" || !detail || detail !== detail.trim() || detail.length > 512 ||
    !proposal.text.includes(detail)) invalidVerdict();
  // The detail to append cannot supply evidence that the original tasks match.
  if (!isSameTask(proposal.text.replaceAll(detail, " "), target.text)) return unrelatedTarget;
  if (normalizeTodoText(target.text).includes(normalizeTodoText(detail))) invalidVerdict();
  if (target.text.length + 2 + detail.length > MAX_ENTRY_LENGTH) return { verdict: "duplicate", reason, target };
  return { verdict, reason, target, detail };
}
