import { isDeepStrictEqual } from "node:util";
import type { Db } from "@spider/db-core";
import type { SessionNeeds } from "@spider/herdr";
import { readSessionNeeds } from "./needs";
import type { AnswerDraft, AnsweredDecision, Decision, DecisionAnswer, DecisionFields, DecisionId, DecisionPatch, OpenDecision, StatusReport, StoredStatus, WithdrawnDecision } from "./types";

export class DecisionInputError extends Error {
  constructor(readonly field: string, fix: string) {
    super(`${field}: ${fix}`);
    this.name = "DecisionInputError";
  }
}

export class DecisionDatabaseError extends Error {}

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

function flag(value: unknown, field: string): boolean {
  if (value === undefined) return false;
  if (typeof value !== "boolean") throw new DecisionInputError(field, "Use true or false.");
  return value;
}

export const DECISION_FIELD_NAMES = ["title", "why", "question", "options", "recommended", "multiSelect", "waiting"] as const;
const RESERVED_LABELS = new Set(["other", "type something.", "next"]);
const OPEN_LIMIT = 8;
const REPORT_LIMIT = 5;

export function validateDecisionFields(value: unknown): DecisionFields {
  const f = decisionObject(value, "decision");
  const title = decisionText(f.title, "title", { singleLine: true, max: 60 });
  const why = decisionText(f.why, "why", { min: 40 });
  const question = decisionText(f.question, "question");
  if (!Array.isArray(f.options) || f.options.length < 2 || f.options.length > 4) {
    throw new DecisionInputError("options", "Provide 2 to 4 options.");
  }
  const labels = new Set<string>();
  const options = f.options.map((value: unknown, index: number) => {
    const field = `options[${index}]`;
    const raw = decisionObject(value, field, ["label", "effect", "preview"]);
    const label = decisionText(raw.label, `${field}.label`, { singleLine: true, max: 60 });
    const folded = label.toLowerCase();
    if (RESERVED_LABELS.has(folded)) throw new DecisionInputError(`${field}.label`, "Choose a label other than Other, Type something., or Next.");
    if (labels.has(folded)) throw new DecisionInputError(`${field}.label`, "Choose a unique option label.");
    labels.add(folded);
    const effect = decisionText(raw.effect, `${field}.effect`, { min: 20 });
    const preview = raw.preview === undefined ? undefined : decisionText(raw.preview, `${field}.preview`);
    return { label, effect, ...(preview === undefined ? {} : { preview }) };
  });
  let recommended: DecisionFields["recommended"];
  if (f.recommended !== undefined) {
    const raw = decisionObject(f.recommended, "recommended", ["label", "reason"]);
    const label = decisionText(raw.label, "recommended.label", { singleLine: true, max: 60 });
    if (!options.some(option => option.label === label)) {
      throw new DecisionInputError("recommended.label", "Use the exact label of one of the options.");
    }
    recommended = { label, reason: decisionText(raw.reason, "recommended.reason") };
  }
  return { title, why, question, options, recommended, multiSelect: flag(f.multiSelect, "multiSelect"), waiting: flag(f.waiting, "waiting") };
}

function validateAnswer(answer: DecisionAnswer, decision: DecisionFields): DecisionAnswer {
  if (answer.kind === "custom") return { kind: "custom", text: decisionText(answer.text, "custom answer") };
  const selected = new Set(answer.labels);
  if (!selected.size || (!decision.multiSelect && selected.size !== 1)) {
    throw new DecisionInputError("answer", decision.multiSelect ? "Select at least one option." : "Select one option.");
  }
  if (selected.size !== answer.labels.length) throw new DecisionInputError("answer", "Select each option at most once.");
  const labels = decision.options.map(option => option.label).filter(label => selected.has(label));
  if (labels.length !== selected.size) throw new DecisionInputError("answer", "Select only the current option labels.");
  return { kind: "options", labels };
}

export interface DecisionStore {
  list(): Decision[];
  post(fields: DecisionFields): OpenDecision;
  update(id: DecisionId, patch: DecisionPatch): OpenDecision;
  withdraw(id: DecisionId, reason: string): WithdrawnDecision;
  answer(draft: AnswerDraft): AnsweredDecision;
  markSeen(id: DecisionId, revision: number): void;
  pendingAnswers(): AnsweredDecision[];
  markDelivered(id: DecisionId): void;
  setStatus(report: StatusReport): StoredStatus;
  viewStatus(): StoredStatus | null;
  listProjectStatus(): ProjectStatus[];
  readNeeds(): SessionNeeds | undefined;
}

type ProjectStatus = StoredStatus & { sessionId: string; sessionName: string | null };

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

export function openDecisionStore(db: Db, sessionId: string, now: () => number = () => Date.now()): DecisionStore {
  const write = <T>(fn: () => T): T => db.withRetry(() => db.raw.transaction(fn).immediate());
  function expectOpen(id: DecisionId): OpenDecision {
    const row = db.prepare("SELECT * FROM decisions WHERE session_id = ? AND number = ? AND state = 'open'")
      .get(sessionId, Number(id.slice(1))) as DecisionRow | undefined;
    if (!row) throw new DecisionInputError("id", `Choose an open decision in this session. ${id} is not open.`);
    return fromRow(row) as OpenDecision;
  }
  const latestStatus = () => db.prepare("SELECT version, report_json, created_at FROM status_reports WHERE session_id = ? ORDER BY version DESC LIMIT 1")
    .get(sessionId) as StatusRow | undefined;
  return {
    readNeeds: () => readSessionNeeds(db, sessionId),
    list() {
      const rows = db.prepare("SELECT * FROM decisions WHERE session_id = ? ORDER BY number").all(sessionId) as DecisionRow[];
      return rows.map(fromRow);
    },
    post(fields) {
      return write(() => {
        const { number, open } = db.prepare(`SELECT COALESCE(max(number), 0) + 1 AS number,
          count(*) FILTER (WHERE state = 'open') AS open FROM decisions WHERE session_id = ?`).get(sessionId) as { number: number; open: number };
        if (open >= OPEN_LIMIT) throw new DecisionInputError("decisions", `There are already ${OPEN_LIMIT} open decisions. Withdraw one or wait for an answer.`);
        const time = now();
        db.prepare(`INSERT INTO decisions
          (session_id, number, title, why, question, options_json, recommended_json, multi_select, waiting, created_at, updated_at)
          VALUES (@sessionId, @number, @title, @why, @question, @options, @recommended, @multiSelect, @waiting, @time, @time)`)
          .run({ ...fieldParams(fields), sessionId, number, time });
        return { ...fields, id: `D${number}`, state: "open", sessionId, number, revision: 1, seenRevision: 0, createdAt: time, updatedAt: time };
      });
    },
    update(id, patch) {
      if (!Object.keys(patch).length) throw new DecisionInputError("update", "Provide at least one decision field to update.");
      return write(() => {
        const current = expectOpen(id);
        const previous = fieldsOf(current);
        const fields = validateDecisionFields({ ...previous, ...patch, ...(patch.recommended === null ? { recommended: undefined } : {}) });
        if (isDeepStrictEqual(previous, fields)) return current;
        const revision = current.revision + 1;
        const updatedAt = now();
        db.prepare(`UPDATE decisions SET title = @title, why = @why, question = @question, options_json = @options,
          recommended_json = @recommended, multi_select = @multiSelect, waiting = @waiting, revision = @revision, updated_at = @updatedAt
          WHERE session_id = @sessionId AND number = @number`)
          .run({ ...fieldParams(fields), sessionId, number: current.number, revision, updatedAt });
        return { ...current, ...fields, revision, updatedAt };
      });
    },
    withdraw(id, reason) {
      return write(() => {
        const current = expectOpen(id);
        const withdrawReason = decisionText(reason, "reason");
        const updatedAt = now();
        db.prepare("UPDATE decisions SET state = 'withdrawn', withdraw_reason = ?, updated_at = ? WHERE session_id = ? AND number = ?")
          .run(withdrawReason, updatedAt, sessionId, current.number);
        return { ...current, state: "withdrawn", withdrawReason, updatedAt };
      });
    },
    answer(draft) {
      return write(() => {
        const current = expectOpen(draft.id);
        if (current.revision !== draft.revision) throw new DecisionInputError("revision", "This decision was updated. Review it before answering.");
        const answer = validateAnswer(draft.answer, current);
        const note = draft.note === undefined || draft.note === "" ? undefined : decisionText(draft.note, "note");
        const answerSeq = db.prepare("SELECT COALESCE(max(answer_seq), 0) + 1 FROM decisions WHERE session_id = ?").pluck().get(sessionId) as number;
        const answeredAt = now();
        db.prepare(`UPDATE decisions SET state = 'answered', answer_json = ?, note = ?, answer_seq = ?, answered_at = ?, updated_at = ?
          WHERE session_id = ? AND number = ?`).run(JSON.stringify(answer), note ?? null, answerSeq, answeredAt, answeredAt, sessionId, current.number);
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
    setStatus(report) {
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
    listProjectStatus() {
      const rows = db.prepare(`SELECT report.session_id, report.version, report.report_json, report.created_at, sessions.name
        FROM (SELECT session_id, MAX(version) AS version FROM status_reports GROUP BY session_id) latest
        JOIN status_reports report ON report.session_id = latest.session_id AND report.version = latest.version
        LEFT JOIN sessions ON sessions.id = report.session_id
        ORDER BY report.created_at DESC, report.session_id ASC`).all() as (StatusRow & { session_id: string; name: string | null })[];
      return rows.map(row => ({ ...statusFromRow(row), sessionId: row.session_id, sessionName: row.name }));
    },
  };
}
