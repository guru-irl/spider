import { validUnicode } from "./hlc";
import { LEDGER_DESCRIPTORS, type LedgerEntity } from "./ledger-descriptors";
import type { StoreKey } from "./types";

export function isLedgerEntity(entity: string): entity is LedgerEntity {
  return Object.hasOwn(LEDGER_DESCRIPTORS, entity);
}

type Row = Record<string, unknown>;
type Rule = (value: unknown) => boolean;
type Rules = Record<string, Rule>;
type Parse = (source: unknown) => unknown;

function object(value: unknown): value is Row {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function unicode(value: unknown): value is string { return validUnicode(value) && !value.includes("\0"); }
function text(value: unknown): value is string { return unicode(value) && !!value.trim(); }
function count(value: unknown): value is number { return typeof value === "number" && Number.isSafeInteger(value) && value >= 0; }
function positive(value: unknown): value is number { return count(value) && value > 0; }
function digest(value: unknown): boolean { return unicode(value) && /^[a-f0-9]{64}$/.test(value); }
function utc(value: unknown): boolean {
  if (!unicode(value) || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value)) return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value.replace(/(\d\d:\d\d:\d\d)Z$/, "$1.000Z");
}
function stage(value: unknown): boolean {
  if (value === "single") return true;
  const match = unicode(value) && /^(parallel|stage|step)-(0|[1-9]\d*)$/.exec(value);
  return !!match && Number.isSafeInteger(Number(match[2])) && value !== "step-0";
}
function nullable(rule: Rule): Rule { return value => value === null || rule(value); }
function array(rule: Rule): Rule { return value => Array.isArray(value) && value.every(rule); }
function oneOf(...values: unknown[]): Rule { return value => values.includes(value); }
function shape(required: Rules, optional: Rules = {}): Rule {
  return value => object(value) && Object.keys(required).every(k => Object.hasOwn(value, k) && required[k](value[k])) &&
    Object.keys(value).every(k => Object.hasOwn(required, k) || (Object.hasOwn(optional, k) && optional[k](value[k])));
}

const optionalText = nullable(text);
const state = oneOf("next", "ongoing", "blocked", "paused", "delivered", "abandoned");
const role = oneOf("dependency", "evidence", "replacement", "verification");
const flag = oneOf(0, 1);
const reviewRevision = oneOf(1, 2);

// The descriptor is the exact portable projection. Unlisted columns are required nonblank text.
const fields: Record<LedgerEntity, Rules> = {
  ledger_owners: { revision: positive, next_number: positive },
  ledger_work: { display_number: positive, revision: positive, owner_revision: positive, created_at: utc, updated_at: utc,
    state, next: optionalText, checkpoint: optionalText, reason: optionalText, waiting_for: optionalText, resume_when: optionalText,
    outcome: optionalText, warning: optionalText },
  ledger_steps: { position: count, disposition: oneOf("pending", "completed", "removed"), result: optionalText, reason: optionalText },
  ledger_assignments: { generation: positive, assigned_at: utc, ended_at: nullable(utc), stage_id: nullable(stage) },
  ledger_events: { step_id: optionalText, revision: positive, owner_revision: positive, late: flag, time: utc,
    reason: unicode, step_facts: unicode },
  ledger_references: { role, state: optionalText, dependency_owner: optionalText, required_outcome: optionalText },
  ledger_operations: { digest, review_json: optionalText },
  ledger_reviews: { revision: reviewRevision, source_version: count, source_digest: digest, input_digest: digest,
    owner_revision: positive, time: utc, disposition: oneOf("pending-review", "completed", "obsolete", "withdrawn", "carry"), work_id: optionalText },
  ledger_pending: { first_revision: positive, requested_revision: positive, urgent: flag },
  ledger_report_causes: {},
  ledger_publications: { version: positive, covered_revision: positive, published_at: utc, unresolved: count,
    paused_count: count, corrects: optionalText },
  ledger_report_sections: { position: count },
  ledger_notice_intents: { acknowledged_at: nullable(utc) },
};

const receipt = shape({ id: text, displayNumber: positive, revision: positive, ownerRevision: positive }, { warning: text });
const add = shape({ kind: oneOf("add") }, { warning: text });
const duplicate = shape({ kind: oneOf("duplicate"), id: text }, { expectedRevision: positive });
const refine = shape({ kind: oneOf("refine"), id: text, expectedRevision: positive, detail: text });
const review: Rule = value => add(value) || duplicate(value) || refine(value);
const referenceFields = { kind: text, destination: text, label: text };
const reference = shape(referenceFields, { state: text });
const evidence = array(shape({ role, ref: reference }));
const facts = { references: array(reference), dependency: shape({ owner: text, outcome: text, reference }) };
const completed = shape({ stepId: text, disposition: oneOf("completed"), result: text });
const removed = shape({ stepId: text, disposition: oneOf("removed"), reason: text });
const dispositions = array(value => completed(value) || removed(value));
const edit = { op: text, operationId: text, id: text, expectedRevision: positive };
const commands: Rules = {
  add: shape({ op: text, operationId: text, goal: text, doneWhen: text, next: text }, { ...facts, steps: array(text) }),
  update: shape({ ...edit, reason: text }, { ...facts, goal: text, doneWhen: text, next: text, addSteps: array(text), dispositions }),
  record: shape({ ...edit, checkpoint: text }, { ...facts, next: text, milestone: v => typeof v === "boolean", dispositions }),
  block: shape({ ...edit, reason: text, waitingFor: text, next: text }, facts),
  pause: shape({ ...edit, reason: text, resumeWhen: text }, facts),
  resume: shape({ ...edit, reason: text, next: text }, facts),
  reopen: shape({ ...edit, reason: text, next: text }, facts),
  deliver: shape({ ...edit, outcome: text, verification: reference }, { ...facts, dispositions }),
  abandon: shape({ ...edit, reason: text }, { ...facts, replacement: reference }),
};
const assignment = shape({ id: text, workId: text, stepId: text, runId: text, stageId: stage, generation: positive, workerName: text });
const assigned = shape({ assignment });
const result = shape({ assignment, result: oneOf("done", "failed", "cancelled", "blocked") });
const parentChange = shape({ command: object }, { review });

function event(row: Row, change: unknown): boolean {
  if (!object(change)) return false;
  if (row.phase === "assign" || row.phase === "result" || row.phase === "blocker") {
    const binding = change.assignment;
    if (!object(binding) || binding.workId !== row.work_id || binding.stepId !== row.step_id) return false;
    if (row.phase === "assign") return assigned(change) && row.late === 0 && row.actor === row.session_id &&
      row.source_event_id === `assign:${binding.runId}` && row.result === binding.workerName;
    return result(change) && row.actor === binding.workerName && row.result === change.result &&
      (row.phase === "blocker") === (change.result === "blocked") && /^run-event:[a-zA-Z0-9_-]{1,128}$/.test(String(row.source_event_id));
  }
  const command = change.command;
  if (!parentChange(change) || !object(command) || !text(command.op) || !Object.hasOwn(commands, command.op) ||
      !commands[command.op](command) || row.actor !== row.session_id || row.late !== 0 ||
      row.source_event_id !== `parent:${command.operationId}`) return false;
  if (command.op !== "add") return command.id === row.work_id && change.review === undefined && row.phase === command.op;
  if (row.phase === "refine") return object(change.review) && refine(change.review) && change.review.id === row.work_id;
  return row.phase === "add" && (change.review === undefined || add(change.review));
}

const overview = shape({ kind: oneOf("overview"), text, version: positive, publishedAt: utc, coveredRevision: positive,
  unresolvedReviewCount: count, pausedCount: count, corrects: optionalText });
const linkShape = shape({ ...referenceFields, role, id: text, eventId: text, revision: positive, state: optionalText,
  dependencyOwner: optionalText, requiredOutcome: optionalText });
function dependency(role: unknown, owner: unknown, outcome: unknown): boolean {
  return (role === "dependency") === (owner !== null) && (role === "dependency") === (outcome !== null);
}
function publishedLink(value: unknown): boolean {
  return object(value) && linkShape(value) && dependency(value.role, value.dependencyOwner, value.requiredOutcome);
}
const section = shape({ kind: oneOf("section", "paused"), id: text, sourceRevision: positive, text: optionalText,
  goal: text, state, nextAction: optionalText, blocker: optionalText, reason: optionalText, waitingFor: optionalText,
  resumeWhen: optionalText, outcome: optionalText, decisionIds: array(text), references: array(publishedLink) });

function workState(row: Row, next: unknown, waitingFor: unknown, resumeWhen: unknown): boolean {
  switch (row.state) {
    case "next": case "ongoing": return next !== null;
    case "blocked": return next !== null && row.reason !== null && waitingFor !== null;
    case "paused": return row.reason !== null && resumeWhen !== null;
    case "delivered": return next === null && row.outcome !== null;
    case "abandoned": return next === null && row.reason !== null;
    default: return false;
  }
}

function validBody(entity: LedgerEntity, row: Row, parse: Parse): boolean {
  switch (entity) {
    case "ledger_work":
      return workState(row, row.next, row.waiting_for, row.resume_when) &&
        text(row.goal) && row.normalized_goal === row.goal.normalize("NFC").replace(/\s+/gu, " ").trim();
    case "ledger_steps":
      return (row.disposition === "completed") === (row.result !== null) && (row.disposition === "removed") === (row.reason !== null);
    case "ledger_events":
      return evidence(parse(row.evidence)) && event(row, parse(row.change_json));
    case "ledger_references":
      return dependency(row.role, row.dependency_owner, row.required_outcome);
    case "ledger_operations": {
      const saved = parse(row.receipt_json);
      if (!object(saved) || !receipt(saved)) return false;
      if (row.review_json === null) return true;
      const verdict = parse(row.review_json);
      return object(verdict) && review(verdict) && (verdict.kind === "add" || verdict.id === saved.id);
    }
    case "ledger_reviews":
      return (row.disposition === "carry") === (row.work_id !== null) && (row.revision === 1 || row.disposition !== "pending-review");
    case "ledger_pending":
      return positive(row.first_revision) && positive(row.requested_revision) && row.first_revision <= row.requested_revision;
    case "ledger_publications":
      return row.corrects !== row.publication_id && (row.version !== 1 || row.corrects === null);
    case "ledger_report_sections": {
      const payload = parse(row.payload);
      if (row.position === 0) return row.section_id === "overview" && overview(payload);
      return row.section_id !== "overview" && object(payload) && section(payload) && payload.id === row.section_id &&
        workState(payload, payload.nextAction, payload.waitingFor, payload.resumeWhen) &&
        (payload.state === "blocked" ? payload.blocker === payload.reason : payload.blocker === null) &&
        (payload.kind === "paused" ? payload.text === null && payload.state === "paused" : payload.text !== null);
    }
    default: return true;
  }
}

/** Check what the wire proves. Indirect owners and prior identities require the apply transaction. */
export function assertLedgerFields(entity: LedgerEntity, project: StoreKey, writer: string, rowKey: string,
  op: "put" | "delete", body: unknown, parse: Parse): void {
  const descriptor = LEDGER_DESCRIPTORS[entity];
  if (!text(writer) || !text(project) || !text(rowKey)) throw new Error("Invalid Ledger identity");
  if (descriptor.generatedKey) {
    const parts = parse(rowKey);
    if (!Array.isArray(parts) || parts.length !== descriptor.primaryKey.length ||
        !descriptor.primaryKey.every((name, i) => (fields[entity][name] ?? text)(parts[i])) || JSON.stringify(parts) !== rowKey ||
        (descriptor.owner === "direct" && (parts[0] !== project || parts[1] !== writer))) throw new Error("Invalid Ledger tuple key");
    if (entity === "ledger_reviews") {
      const [, session, source, original] = parts;
      if (Buffer.byteLength(JSON.stringify([source, session, original])) > 768) throw new Error("Ledger source identity too large");
    }
  }
  if (op === "delete") {
    if (body !== null) throw new Error("Invalid Ledger delete body");
    return;
  }
  if (!object(body) || Object.keys(body).length !== descriptor.columns.length ||
      !descriptor.columns.every(name => Object.hasOwn(body, name) && (fields[entity][name] ?? text)(body[name])) ||
      body[descriptor.key] !== rowKey || (descriptor.owner === "direct" && (body.project !== project || body.session_id !== writer)) ||
      (descriptor.generatedKey && JSON.stringify(descriptor.primaryKey.map(name => body[name])) !== rowKey) || !validBody(entity, body, parse)) {
    throw new Error(`Invalid Ledger projection for ${entity}`);
  }
}
