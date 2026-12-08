import { isDeepStrictEqual } from "node:util";
import { randomUUID } from "node:crypto";
import { parsePullRequest, type PullRequestRef, type PullRequestResult, type PullRequestState, type StoredPullRequest } from "./pull-requests";
import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import type { Db } from "@spider/db-core";
import { DESCRIPTORS } from "@spider/db-core/roam/descriptors";
import { validUnicode } from "@spider/db-core/roam/hlc";
import type { SessionNeeds } from "@spider/herdr";
import { sessionHistory } from "../session-history";
import { readSessionNeeds } from "./needs";
import type { AnswerDraft, AnsweredDecision, Decision, DecisionAnswer, DecisionFields, DecisionId, DecisionPatch, OpenDecision, StatusReport, StoredStatus, WithdrawnDecision } from "./types";

export class DecisionInputError extends Error {
  constructor(readonly field: string, fix: string, options?: ErrorOptions) {
    super(`${field}: ${fix}`, options);
    this.name = "DecisionInputError";
  }
}

// The pane already forwards actionable input errors rather than replacing them
// with database advice. Keep history failures distinct while using that path.
export class DecisionHistoryError extends DecisionInputError {
  constructor(options?: ErrorOptions) {
    super("history", "Spider can't read this session's earlier history. New decisions are on hold to protect their numbers. Reopen the session and retry when its earlier history is readable.", options);
    this.name = "DecisionHistoryError";
  }
}

export class DecisionDatabaseError extends Error {}

export const DECISION_MESSAGE_TYPE = "spider.decision";
export type DecisionReceiptHistory = Pick<ExtensionContext["sessionManager"], "getSessionId" | "getEntries">;
export type DecisionReceipt = {
  id: DecisionId; number: number; answerSeq: number;
  content: unknown; title: unknown; answer: unknown; note: unknown;
};

export function readDecisionReceipts<T>(manager: DecisionReceiptHistory, sessionId: string,
  consume: (receipts: Iterable<DecisionReceipt>) => T): T {
  function* receipts(entries: Iterable<SessionEntry>): Iterable<DecisionReceipt> {
    for (const entry of entries) {
      if (entry.type !== "custom_message" || entry.customType !== DECISION_MESSAGE_TYPE) continue;
      const details = entry.details as Record<string, unknown> | null | undefined;
      if (typeof details?.sessionId !== "string" || !details.sessionId) throw Error("Unattributed decision receipt");
      // A Pi fork inherits entries but not the original session's decisions.
      if (details.sessionId !== sessionId) continue;
      const { id, answerSeq } = details;
      const number = typeof id === "string" ? Number(id.slice(1)) : NaN;
      const canonicalId = `D${number}` as const;
      if (!Number.isSafeInteger(number) || number < 1 || id !== canonicalId ||
          typeof answerSeq !== "number" || !Number.isSafeInteger(answerSeq) || answerSeq < 1) {
        throw Error("Invalid decision receipt identity");
      }
      const { title, answer, note } = details;
      yield { id: canonicalId, number, answerSeq, content: entry.content, title, answer, note };
    }
  }
  try {
    if (manager.getSessionId() !== sessionId) throw Error("Decision history belongs to a different session");
    const history = sessionHistory(manager);
    // No leaf selector: a delivered answer remains evidence on an abandoned branch.
    if (history.kind === "windowed") {
      const read = history.entries({ select: [{ type: "custom_message", customType: DECISION_MESSAGE_TYPE }] }, entries => consume(receipts(entries)));
      if (read.kind === "known") return read.value;
    } else if (history.kind === "stock") {
      return consume(receipts(manager.getEntries()));
    }
  } catch (cause) {
    throw new DecisionHistoryError({ cause });
  }
  throw new DecisionHistoryError();
}

function parseStoredJson<T>(json: string): T {
  try { return JSON.parse(json) as T; }
  catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new DecisionDatabaseError("Invalid JSON in a saved decision or status report.", { cause: error });
  }
}

export function decisionObject(value: unknown, field: string, keys?: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new DecisionInputError(field, "Provide an object.");
  const object = value as Record<string, unknown>;
  if (keys) for (const key of Object.keys(object)) {
    if (!keys.includes(key)) throw new DecisionInputError(`${field}.${key}`, "Remove this unknown field.");
  }
  return object;
}

export function decisionText(value: unknown, field: string, rules: { min?: number; max?: number; singleLine?: boolean } = {}): string {
  if (typeof value !== "string") throw new DecisionInputError(field, "Provide nonblank text.");
  const normalized = value.replace(/\r\n/g, "\n");
  if (/[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(normalized)) {
    throw new DecisionInputError(field, "Remove terminal control characters.");
  }
  if (rules.singleLine && /[\t\n\u2028\u2029]/.test(normalized)) throw new DecisionInputError(field, "Use one line without tabs.");
  const trimmed = normalized.trim();
  if (!trimmed) throw new DecisionInputError(field, "Provide nonblank text.");
  const length = [...trimmed].length;
  if (rules.min !== undefined && length < rules.min) throw new DecisionInputError(field, `Use at least ${rules.min} characters.`);
  if (rules.max !== undefined && length > rules.max) throw new DecisionInputError(field, `Use at most ${rules.max} characters.`);
  return trimmed;
}

const LONG_TEXT_BYTES = 8 * 1024;
const REPORT_JSON_BYTES = 32 * 1024;
const DECISION_RECORD_BYTES = 128 * 1024;
type WriteTextRules = { min?: number; max?: number; singleLine?: boolean; maxBytes?: number };

function writeText(value: unknown, field: string, rules: WriteTextRules = {}, previous?: string): string {
  // An unrelated update must not normalize or reject an unchanged legacy value.
  if (typeof value === "string" && value === previous) return value;
  if (typeof value === "string") {
    if (!validUnicode(value)) throw new DecisionInputError(field, "Use valid Unicode text.");
    if (rules.singleLine && /\p{Cf}/u.test(value)) throw new DecisionInputError(field, "Remove invisible formatting characters.");
  }
  const text = decisionText(value, field, rules);
  if (rules.maxBytes !== undefined && Buffer.byteLength(text, "utf8") > rules.maxBytes) {
    throw new DecisionInputError(field, `Use at most ${rules.maxBytes} UTF-8 bytes.`);
  }
  return text;
}

function flag(value: unknown, field: string): boolean {
  if (value === undefined) return false;
  if (typeof value !== "boolean") throw new DecisionInputError(field, "Use true or false.");
  return value;
}

export const DECISION_FIELD_NAMES = ["title", "why", "question", "options", "recommended", "multiSelect", "waiting"] as const;
const RESERVED_LABELS = new Set(["other", "type something.", "next"]);
const OPEN_LIMIT = 8;
const REPORT_LIMIT = 5;

export function validateDecisionFields(value: unknown, previous?: DecisionFields): DecisionFields {
  const f = decisionObject(value, "decision");
  const title = writeText(f.title, "title", { singleLine: true, max: 60 }, previous?.title);
  const why = writeText(f.why, "why", { min: 40, maxBytes: LONG_TEXT_BYTES }, previous?.why);
  const question = writeText(f.question, "question", { maxBytes: LONG_TEXT_BYTES }, previous?.question);
  if (!Array.isArray(f.options) || f.options.length < 2 || f.options.length > 4) {
    throw new DecisionInputError("options", "Provide 2 to 4 options.");
  }
  const labels = new Set<string>();
  const options = f.options.map((value: unknown, index: number) => {
    const field = `options[${index}]`;
    const raw = decisionObject(value, field, ["label", "effect", "preview"]);
    const prior = previous?.options[index];
    const label = writeText(raw.label, `${field}.label`, { singleLine: true, max: 60 }, prior?.label);
    const folded = label.trim().toLowerCase();
    if (RESERVED_LABELS.has(folded)) throw new DecisionInputError(`${field}.label`, "Choose a label other than Other, Type something., or Next.");
    if (labels.has(folded)) throw new DecisionInputError(`${field}.label`, "Choose a unique option label.");
    labels.add(folded);
    const effect = writeText(raw.effect, `${field}.effect`, { min: 20, maxBytes: LONG_TEXT_BYTES }, prior?.effect);
    const preview = raw.preview === undefined ? undefined : writeText(raw.preview, `${field}.preview`, { maxBytes: LONG_TEXT_BYTES }, prior?.preview);
    return { label, effect, ...(preview === undefined ? {} : { preview }) };
  });
  let recommended: DecisionFields["recommended"];
  if (f.recommended !== undefined) {
    const raw = decisionObject(f.recommended, "recommended", ["label", "reason"]);
    const label = writeText(raw.label, "recommended.label", { singleLine: true, max: 60 }, previous?.recommended?.label);
    if (!options.some(option => option.label === label)) {
      throw new DecisionInputError("recommended.label", "Use the exact label of one of the options.");
    }
    recommended = { label, reason: writeText(raw.reason, "recommended.reason", { maxBytes: LONG_TEXT_BYTES }, previous?.recommended?.reason) };
  }
  return { title, why, question, options, recommended, multiSelect: flag(f.multiSelect, "multiSelect"), waiting: flag(f.waiting, "waiting") };
}

function validateStatusReport(value: unknown): StatusReport {
  const input = decisionObject(value, "report", ["headline", "done", "now", "next", "risks"]);
  const bullets = (value: unknown, field: string, requiredItem: boolean): string[] => {
    if (!Array.isArray(value) || (requiredItem && value.length === 0)) {
      throw new DecisionInputError(field, requiredItem ? "Provide an array with at least one bullet." : "Provide an array of bullets, or [].");
    }
    return value.map((item, index) => writeText(item, `${field}[${index}]`, { singleLine: true }));
  };
  const report: StatusReport = {
    headline: writeText(input.headline, "headline", { singleLine: true }),
    done: bullets(input.done, "done", false), now: bullets(input.now, "now", true), next: bullets(input.next, "next", true),
    ...(input.risks === undefined ? {} : { risks: bullets(input.risks, "risks", false) }),
  };
  if (Buffer.byteLength(JSON.stringify(report), "utf8") > REPORT_JSON_BYTES) {
    throw new DecisionInputError("report", `Keep the serialized report at or below ${REPORT_JSON_BYTES} UTF-8 bytes.`);
  }
  return report;
}

function validateAnswer(answer: DecisionAnswer, decision: DecisionFields): DecisionAnswer {
  if (answer.kind === "custom") return { kind: "custom", text: writeText(answer.text, "custom answer", { maxBytes: LONG_TEXT_BYTES }) };
  const selected = new Set(answer.labels);
  if (!selected.size || (!decision.multiSelect && selected.size !== 1)) {
    throw new DecisionInputError("answer", decision.multiSelect ? "Select at least one option." : "Select one option.");
  }
  if (selected.size !== answer.labels.length) throw new DecisionInputError("answer", "Select each option at most once.");
  const labels = decision.options.map(option => option.label).filter(label => selected.has(label));
  if (labels.length !== selected.size) throw new DecisionInputError("answer", "Select only the current option labels.");
  return { kind: "options", labels };
}

export interface NeedsStamp { source: object; dataVersion: number; changes: number }

export interface DecisionStore {
  list(): Decision[];
  post(fields: unknown): OpenDecision;
  update(id: DecisionId, patch: DecisionPatch): OpenDecision;
  withdraw(id: DecisionId, reason: string): WithdrawnDecision;
  answer(draft: AnswerDraft): AnsweredDecision;
  markSeen(id: DecisionId, revision: number): void;
  pendingAnswers(): AnsweredDecision[];
  markDelivered(id: DecisionId): void;
  setStatus(report: unknown): StoredStatus;
  viewStatus(): StoredStatus | null;
  listPullRequests(): StoredPullRequest[];
  editPullRequests(add: readonly PullRequestRef[], remove: readonly PullRequestRef[]): StoredPullRequest[];
  savePullRequestResult(row: StoredPullRequest, result: PullRequestResult, at: number): boolean;
  readNeeds(): SessionNeeds | undefined;
  needsStamp(): NeedsStamp;
}

type DecisionRow = {
  session_id: string; number: number; revision: number; seen_revision: number; created_at: number; updated_at: number;
  title: string; why: string; question: string; options_json: string; recommended_json: string | null;
  multi_select: 0 | 1; waiting: 0 | 1;
} & (
  | { state: "open" }
  | { state: "answered"; answer_json: string; note: string | null; answer_seq: number; answered_at: number; delivered_at: number | null }
  | { state: "withdrawn"; withdraw_reason: string }
);

type StatusRow = { version: number; report_json: string; created_at: number };

function statusFromRow(row: StatusRow): StoredStatus {
  return { version: row.version, report: parseStoredJson<StatusReport>(row.report_json), createdAt: row.created_at };
}

function fieldsOf({ title, why, question, options, recommended, multiSelect, waiting }: DecisionFields): DecisionFields {
  return { title, why, question, options, recommended, multiSelect, waiting };
}

function fromRow(row: DecisionRow): Decision {
  const base = {
    id: `D${row.number}` as const, sessionId: row.session_id, number: row.number, revision: row.revision,
    seenRevision: row.seen_revision, createdAt: row.created_at, updatedAt: row.updated_at,
    title: row.title, why: row.why, question: row.question,
    options: parseStoredJson<DecisionFields["options"]>(row.options_json),
    recommended: row.recommended_json === null ? undefined : parseStoredJson<DecisionFields["recommended"]>(row.recommended_json),
    multiSelect: row.multi_select === 1, waiting: row.waiting === 1,
  };
  switch (row.state) {
    case "open": return { ...base, state: "open" };
    case "withdrawn": return { ...base, state: "withdrawn", withdrawReason: row.withdraw_reason };
    case "answered": return {
      ...base, state: "answered", answer: parseStoredJson<DecisionAnswer>(row.answer_json),
      note: row.note ?? undefined, answerSeq: row.answer_seq, answeredAt: row.answered_at, deliveredAt: row.delivered_at,
    };
  }
}

function fieldParams(fields: DecisionFields) {
  return {
    ...fields, options: JSON.stringify(fields.options),
    recommended: fields.recommended ? JSON.stringify(fields.recommended) : null,
    multiSelect: Number(fields.multiSelect), waiting: Number(fields.waiting),
  };
}

export function openDecisionStore(db: Db, sessionId: string, history: DecisionReceiptHistory, now: () => number = () => Date.now()): DecisionStore {
  if (!validUnicode(sessionId) || !sessionId.trim() || /[\/\x00-\x1f\x7f-\x9f\u2028\u2029]/u.test(sessionId)) {
    throw new DecisionInputError("sessionId", "Use a nonblank session ID without slashes or control characters.");
  }
  let needsVersion: ReturnType<Db['prepare']> | undefined, needsChanges: ReturnType<Db['prepare']> | undefined;
  let restoreRow: ReturnType<Db['prepare']> | undefined;
  const write = <T>(fn: () => T): T => db.withRetry(() => db.raw.transaction(fn).immediate());
  function assertRestorable(number: number, reserveDelivery = false): void {
    // E transfers this exact portable projection, without its generated key.
    const columns = DESCRIPTORS.decisions.columns.filter(column => column !== "roam_key");
    restoreRow ??= db.prepare(`SELECT ${columns.map(column => `"${column}"`).join(", ")} FROM decisions WHERE session_id = ? AND number = ?`);
    const row = restoreRow.get(sessionId, number) as Record<string, unknown> | undefined;
    if (!row) throw new DecisionDatabaseError("Saved decision is unavailable.");
    // Delivery must never be blocked after Pi has saved a receipt. Reserve the
    // largest safe-integer timestamp while accepting the answer.
    const encoded = reserveDelivery ? { ...row, delivered_at: Number.MAX_SAFE_INTEGER } : row;
    if (Buffer.byteLength(JSON.stringify(encoded), "utf8") > DECISION_RECORD_BYTES) {
      throw new DecisionInputError("decision", "The encoded decision exceeds 128 KiB. Shorten its text so Spider can restore it.");
    }
  }
  function nextIdentity(field: "number" | "answerSeq", localMax: number): number {
    const highest = readDecisionReceipts(history, sessionId, receipts => {
      let max = localMax;
      for (const receipt of receipts) max = Math.max(max, receipt[field]);
      return max;
    });
    const next = highest + 1;
    if (!Number.isSafeInteger(next)) throw new DecisionDatabaseError("No unused decision identity is available.");
    return next;
  }
  function expectOpen(id: DecisionId): OpenDecision {
    const row = db.prepare("SELECT * FROM decisions WHERE session_id = ? AND number = ? AND state = 'open'")
      .get(sessionId, Number(id.slice(1))) as DecisionRow | undefined;
    if (!row) throw new DecisionInputError("id", `Choose an open decision in this session. ${id} is not open.`);
    return fromRow(row) as OpenDecision;
  }
  const latestStatus = () => db.prepare("SELECT version, report_json, created_at FROM status_reports WHERE session_id = ? ORDER BY version DESC LIMIT 1")
    .get(sessionId) as StatusRow | undefined;
  function listPullRequests(): StoredPullRequest[] {
    const rows = db.prepare(`SELECT key, url, generation, title, state, last_attempt, rate_limited
      FROM status_pull_requests WHERE session_id = ? ORDER BY rowid`).all(sessionId) as {
        key: string; url: string; generation: string; title: string | null; state: PullRequestState | null;
        last_attempt: number | null; rate_limited: number;
      }[];
    return rows.flatMap(row => {
      const ref = parsePullRequest(row.url);
      if (!ref || ref.key !== row.key) return [];
      return [{ ref, generation: row.generation, title: row.title, state: row.state,
        lastAttempt: row.last_attempt, rateLimited: row.rate_limited === 1 }];
    });
  }
  return {
    readNeeds: () => readSessionNeeds(db, sessionId),
    needsStamp() {
      needsVersion ??= db.prepare('PRAGMA data_version').pluck();
      needsChanges ??= db.prepare('SELECT total_changes()').pluck();
      return { source: db.raw, dataVersion: Number(needsVersion.get()), changes: Number(needsChanges.get()) };
    },
    list() {
      const rows = db.prepare("SELECT * FROM decisions WHERE session_id = ? ORDER BY number").all(sessionId) as DecisionRow[];
      return rows.map(fromRow);
    },
    post(input) {
      const fields = validateDecisionFields(input);
      return write(() => {
        const { maxNumber, open } = db.prepare(`SELECT COALESCE(max(number), 0) AS maxNumber,
          count(*) FILTER (WHERE state = 'open') AS open FROM decisions WHERE session_id = ?`).get(sessionId) as { maxNumber: number; open: number };
        if (open >= OPEN_LIMIT) throw new DecisionInputError("decisions", `There are already ${OPEN_LIMIT} open decisions. Withdraw one or wait for an answer.`);
        const number = nextIdentity("number", maxNumber);
        const time = now();
        db.prepare(`INSERT INTO decisions
          (session_id, number, title, why, question, options_json, recommended_json, multi_select, waiting, created_at, updated_at)
          VALUES (@sessionId, @number, @title, @why, @question, @options, @recommended, @multiSelect, @waiting, @time, @time)`)
          .run({ ...fieldParams(fields), sessionId, number, time });
        assertRestorable(number);
        return { ...fields, id: `D${number}`, state: "open", sessionId, number, revision: 1, seenRevision: 0, createdAt: time, updatedAt: time };
      });
    },
    update(id, patch) {
      if (!Object.keys(patch).length) throw new DecisionInputError("update", "Provide at least one decision field to update.");
      return write(() => {
        const current = expectOpen(id);
        const previous = fieldsOf(current);
        const fields = validateDecisionFields({ ...previous, ...patch, ...(patch.recommended === null ? { recommended: undefined } : {}) }, previous);
        if (isDeepStrictEqual(previous, fields)) return current;
        const revision = current.revision + 1;
        const updatedAt = now();
        db.prepare(`UPDATE decisions SET title = @title, why = @why, question = @question, options_json = @options,
          recommended_json = @recommended, multi_select = @multiSelect, waiting = @waiting, revision = @revision, updated_at = @updatedAt
          WHERE session_id = @sessionId AND number = @number`)
          .run({ ...fieldParams(fields), sessionId, number: current.number, revision, updatedAt });
        assertRestorable(current.number);
        return { ...current, ...fields, revision, updatedAt };
      });
    },
    withdraw(id, reason) {
      return write(() => {
        const current = expectOpen(id);
        const withdrawReason = writeText(reason, "reason", { maxBytes: LONG_TEXT_BYTES });
        const updatedAt = now();
        db.prepare("UPDATE decisions SET state = 'withdrawn', withdraw_reason = ?, updated_at = ? WHERE session_id = ? AND number = ?")
          .run(withdrawReason, updatedAt, sessionId, current.number);
        assertRestorable(current.number);
        return { ...current, state: "withdrawn", withdrawReason, updatedAt };
      });
    },
    answer(draft) {
      return write(() => {
        const current = expectOpen(draft.id);
        if (current.revision !== draft.revision) throw new DecisionInputError("revision", "This decision was updated. Review it before answering.");
        const answer = validateAnswer(draft.answer, current);
        const note = draft.note === undefined || draft.note === "" ? undefined : writeText(draft.note, "note", { maxBytes: LONG_TEXT_BYTES });
        const maxAnswerSeq = db.prepare("SELECT COALESCE(max(answer_seq), 0) FROM decisions WHERE session_id = ?").pluck().get(sessionId) as number;
        const answerSeq = nextIdentity("answerSeq", maxAnswerSeq);
        const answeredAt = now();
        db.prepare(`UPDATE decisions SET state = 'answered', answer_json = ?, note = ?, answer_seq = ?, answered_at = ?, updated_at = ?
          WHERE session_id = ? AND number = ?`).run(JSON.stringify(answer), note ?? null, answerSeq, answeredAt, answeredAt, sessionId, current.number);
        assertRestorable(current.number, true);
        return { ...current, state: "answered", answer, note, answerSeq, answeredAt, updatedAt: answeredAt, deliveredAt: null };
      });
    },
    markSeen(id, revision) {
      if (!Number.isSafeInteger(revision) || revision < 1) return;
      db.prepare(`UPDATE decisions SET seen_revision = @revision
        WHERE session_id = @sessionId AND number = @number AND state = 'open' AND seen_revision < @revision AND revision >= @revision`)
        .run({ sessionId, number: Number(id.slice(1)), revision });
    },
    pendingAnswers() {
      const rows = db.prepare(`SELECT * FROM decisions WHERE session_id = ? AND state = 'answered' AND delivered_at IS NULL ORDER BY answer_seq`)
        .all(sessionId) as DecisionRow[];
      return rows.map(fromRow) as AnsweredDecision[];
    },
    markDelivered(id) {
      db.prepare("UPDATE decisions SET delivered_at = ? WHERE session_id = ? AND number = ? AND state = 'answered' AND delivered_at IS NULL")
        .run(now(), sessionId, Number(id.slice(1)));
    },
    setStatus(input) {
      const report = validateStatusReport(input);
      return write(() => {
        const version = (latestStatus()?.version ?? 0) + 1;
        const createdAt = now();
        db.prepare("INSERT INTO status_reports (session_id, version, report_json, created_at) VALUES (?, ?, ?, ?)")
          .run(sessionId, version, JSON.stringify(report), createdAt);
        db.prepare("DELETE FROM status_reports WHERE session_id = ? AND version <= ?").run(sessionId, version - REPORT_LIMIT);
        return { version, report, createdAt };
      });
    },
    viewStatus() {
      const row = latestStatus();
      return row ? statusFromRow(row) : null;
    },
    listPullRequests,
    editPullRequests(add, remove) {
      return write(() => {
        const existing = new Set(listPullRequests().map(row => row.ref.key));
        const additions = new Map(add.map(ref => [ref.key, ref]));
        const deletions = new Set(remove.map(ref => ref.key));
        const wanted = new Set([...existing].filter(key => !deletions.has(key)));
        for (const key of additions.keys()) wanted.add(key);
        if (wanted.size > 20) throw new DecisionInputError("add", "Keep at most 20 pull requests in this session.");
        const drop = db.prepare("DELETE FROM status_pull_requests WHERE session_id = ? AND key = ?");
        const insert = db.prepare("INSERT INTO status_pull_requests (session_id, key, url, generation) VALUES (?, ?, ?, ?)");
        for (const key of existing) if (!wanted.has(key)) drop.run(sessionId, key);
        for (const [key, ref] of additions) if (!existing.has(key)) insert.run(sessionId, key, ref.url, randomUUID());
        return listPullRequests();
      });
    },
    savePullRequestResult(row, result, at) {
      return write(() => {
        const identity = [sessionId, row.ref.key, row.generation];
        const guard = "WHERE session_id = ? AND key = ? AND generation = ?";
        if (result.kind === "closed") return db.prepare(`DELETE FROM status_pull_requests ${guard}`).run(...identity).changes > 0;
        if (result.kind === "rate-limited") return db.prepare(`UPDATE status_pull_requests SET last_attempt = ?, rate_limited = 1 ${guard}`)
          .run(at, ...identity).changes > 0;
        if (result.kind === "unavailable") return db.prepare(`UPDATE status_pull_requests SET last_attempt = ?, rate_limited = 0 ${guard}`)
          .run(at, ...identity).changes > 0;
        if (!("title" in result)) return false;
        const title = result.title;
        const state = result.kind;
        const url = "url" in result ? parsePullRequest(result.url) : undefined;
        return db.prepare(`UPDATE status_pull_requests SET title = ?, state = ?, url = ?, last_attempt = ?, rate_limited = 0 ${guard}`)
          .run(title, state, url?.key === row.ref.key ? url.url : row.ref.url, at, ...identity).changes > 0;
      });
    },
  };
}
