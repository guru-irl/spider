import { MAX_ENTRY_LENGTH, normalizeTodoText, type OpenTodoSnapshot } from "./review-context";

export type TodoProposal = { source: "tool" | "learner"; sessionId: string; text: string };
export type TodoReviewVerdict = { reason: string } & (
  | { verdict: "add" }
  | { verdict: "not_actionable" }
  | { verdict: "duplicate"; target: OpenTodoSnapshot }
  | { verdict: "update"; target: OpenTodoSnapshot; detail: string }
);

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
  if (verdict === "duplicate") return { verdict, reason, target };

  const { detail } = reply;
  if (typeof detail !== "string" || !detail || detail !== detail.trim() || detail.length > 512 ||
    !proposal.text.includes(detail) || normalizeTodoText(target.text).includes(normalizeTodoText(detail))) invalidVerdict();
  if (target.text.length + 2 + detail.length > MAX_ENTRY_LENGTH) return { verdict: "duplicate", reason, target };
  return { verdict, reason, target, detail };
}
