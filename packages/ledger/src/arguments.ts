import type { ReadRequest } from "./query";
import { MAX_ENTRY_LENGTH } from "./review-context";
import type { Add, Change, Disposition, Reference } from "./types";

type Read = Exclude<ReadRequest, { op: "search" }>;
export type LedgerRequest = Read | Change;

type WithCallId<T> = T extends Change ? Omit<T, "operationId"> & { operationId?: string } : never;
type List = Extract<Read, { op: "list" }>;
export type LedgerArgs = { action?: "ledger" } & (WithCallId<Change> |
  Exclude<Read, List> | (Omit<List, "state"> & { state?: List["state"] | "active" }));

export class LedgerInputError extends Error {}
class FieldInputError extends LedgerInputError {
  constructor(readonly field: string, readonly issue: "missing" | "invalid" | "unexpected") { super(); }
}
function invalid(): never { throw new LedgerInputError("Check the Ledger operation, required fields and selectors."); }

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return invalid();
  return Object.fromEntries(Object.entries(value));
}

type Rules = Record<string, (input: unknown) => unknown>;
type Parsed<T extends Rules> = { [K in keyof T]: ReturnType<T[K]> };

// Reject unknown keys at every level. Omit absent optionals so the digest is
// independent of transport defaults and child selectors cannot appear by accident.
function fields<R extends Rules, O extends Rules>(input: Record<string, unknown>, required: R, optional: O): Parsed<R> & Partial<Parsed<O>> {
  const result: Record<string, unknown> = {};
  const parse = (key: string, parser: (value: unknown) => unknown) => {
    try { return parser(input[key]); }
    catch (error) {
      if (error instanceof FieldInputError) throw new FieldInputError(`${key}.${error.field}`, error.issue);
      if (error instanceof LedgerInputError) throw new FieldInputError(key, input[key] === undefined ? "missing" : "invalid");
      throw error;
    }
  };
  for (const key of Object.keys(required)) result[key] = parse(key, required[key]);
  for (const key of Object.keys(input)) {
    if (Object.hasOwn(optional, key)) result[key] = parse(key, optional[key]);
    else if (!Object.hasOwn(required, key)) throw new FieldInputError(key, "unexpected");
  }
  return result as Parsed<R> & Partial<Parsed<O>>;
}

function text(value: unknown): string {
  if (typeof value !== "string" || value.length > MAX_ENTRY_LENGTH || !value.trim() || value.includes("\0")) invalid();
  return value;
}
function positive(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) invalid();
  return value;
}
function flag(value: unknown): boolean {
  if (typeof value !== "boolean") invalid();
  return value;
}
function cursor(value: unknown): string {
  if (typeof value !== "string" || !value || value.length > 4096) invalid();
  return value;
}
function timestamp(value: unknown): string {
  const date = text(value);
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(date)) invalid();
  const iso = date.replace(/(\d\d:\d\d:\d\d)Z$/, "$1.000Z");
  if (!Number.isFinite(Date.parse(iso)) || new Date(iso).toISOString() !== iso) invalid();
  return iso;
}
function oneOf<T extends string>(...values: T[]) {
  return (input: unknown): T => values.find(value => value === input) ?? invalid();
}
function array<T>(parse: (value: unknown) => T) {
  return (value: unknown): T[] => {
    if (!Array.isArray(value) || value.length > 100) invalid();
    return Array.from(value, parse);
  };
}
function reference(value: unknown): Reference {
  return fields(object(value), { kind: text, destination: text, label: text }, { state: text });
}
function verification(value: unknown): Reference {
  try { return reference(value); }
  catch (error) {
    if (error instanceof LedgerInputError) throw new LedgerInputError(
      "Delivery requires verification with kind, destination and label. If work is Next, record a checkpoint first.");
    throw error;
  }
}
function disposition(value: unknown): Disposition {
  const { disposition, ...rest } = object(value);
  if (disposition === "completed") return { disposition, ...fields(rest, { stepId: text, result: text }, {}) };
  if (disposition === "removed") return { disposition, ...fields(rest, { stepId: text, reason: text }, {}) };
  return invalid();
}
const facts = {
  references: array(reference),
  dependency: (value: unknown) => fields(object(value), { owner: text, outcome: text, reference }, {}),
};
const page = { cursor, limit: positive };
const scope = { ...page, sessionId: text };
const windowFields = { since: timestamp, until: timestamp };
const edit = { id: text, expectedRevision: positive };
const dispositions = array(disposition);
const selector = { eventId: text, stepId: text, referenceId: text };
const readRules = {
  list: { required: {}, optional: { ...scope, ...windowFields, id: text,
    state: oneOf("active", "all", "next", "ongoing", "blocked", "paused", "delivered", "abandoned") } },
  view: { required: { id: text }, optional: scope },
  steps: { required: { id: text }, optional: scope },
  history: { required: { id: text }, optional: { ...scope, ...windowFields } },
  evidence: { required: { id: text }, optional: { ...scope, eventId: selector.eventId } },
} as const;
const writeRules = {
  add: { required: { goal: text, doneWhen: text, next: text }, optional: { ...facts, steps: array(text) } },
  update: { required: { ...edit, reason: text }, optional: { ...facts, goal: text, doneWhen: text, next: text, addSteps: array(text), dispositions } },
  record: { required: { ...edit, checkpoint: text }, optional: { ...facts, next: text, milestone: flag, dispositions } },
  block: { required: { ...edit, reason: text, waitingFor: text, next: text }, optional: facts },
  pause: { required: { ...edit, reason: text, resumeWhen: text }, optional: facts },
  resume: { required: { ...edit, reason: text, next: text }, optional: facts },
  reopen: { required: { ...edit, reason: text, next: text }, optional: facts },
  deliver: { required: { ...edit, outcome: text, verification }, optional: { ...facts, dispositions } },
  abandon: { required: { ...edit, reason: text }, optional: { ...facts, replacement: reference } },
} as const;

function parseAdd(input: Record<string, unknown>, operationId: string): Add {
  return { op: "add", operationId, ...fields(input, writeRules.add.required, writeRules.add.optional) };
}

function field(input: Record<string, unknown>): Read {
  const base = { id: text };
  if ("eventId" in input) return { op: "field", ...fields(input, { ...base, eventId: selector.eventId,
    field: oneOf("decision", "reason", "evidence", "result", "stepFacts") }, scope) };
  if ("stepId" in input) return { op: "field", ...fields(input, { ...base, stepId: selector.stepId,
    field: oneOf("requiredResult", "result", "reason") }, scope) };
  if ("referenceId" in input) return { op: "field", ...fields(input, { ...base, referenceId: selector.referenceId,
    field: oneOf("label", "destination", "kind", "state", "dependencyOwner", "requiredOutcome") }, scope) };
  return { op: "field", ...fields(input, { ...base,
    field: oneOf("goal", "doneWhen", "next", "checkpoint", "reason", "waitingFor", "resumeWhen", "outcome", "warning") }, scope) };
}

function parse(input: unknown, toolCallId?: string): LedgerRequest {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new FieldInputError("op", "missing");
  const { action, op, ...args } = object(input);
  if (action !== undefined && action !== "ledger") throw new FieldInputError("action", "invalid");
  if (typeof op !== "string" || !(Object.hasOwn(readRules, op) || Object.hasOwn(writeRules, op) || op === "field")) {
    throw new FieldInputError("op", op === undefined ? "missing" : "invalid");
  }
  switch (op) {
    case "list": {
      const { state, ...filters } = fields(args, readRules.list.required, readRules.list.optional);
      return state === undefined || state === "active" ? { op, ...filters } : { op, state, ...filters };
    }
    case "view": return { op, ...fields(args, readRules.view.required, readRules.view.optional) };
    case "steps": return { op, ...fields(args, readRules.steps.required, readRules.steps.optional) };
    case "history": return { op, ...fields(args, readRules.history.required, readRules.history.optional) };
    case "evidence": return { op, ...fields(args, readRules.evidence.required, readRules.evidence.optional) };
    case "field": return field(args);
  }
  const { operationId: explicit, ...body } = args;
  let operationId: string;
  try { operationId = explicit === undefined ? `tool:${text(toolCallId)}` : text(explicit); }
  catch (error) {
    if (error instanceof LedgerInputError) throw new FieldInputError("operationId", explicit === undefined && toolCallId === undefined ? "missing" : "invalid");
    throw error;
  }
  switch (op) {
    case "add": return parseAdd(body, operationId);
    case "update": return { op, operationId, ...fields(body, writeRules.update.required, writeRules.update.optional) };
    case "record": return { op, operationId, ...fields(body, writeRules.record.required, writeRules.record.optional) };
    case "block": return { op, operationId, ...fields(body, writeRules.block.required, writeRules.block.optional) };
    case "pause": return { op, operationId, ...fields(body, writeRules.pause.required, writeRules.pause.optional) };
    case "resume": return { op, operationId, ...fields(body, writeRules.resume.required, writeRules.resume.optional) };
    case "reopen": return { op, operationId, ...fields(body, writeRules.reopen.required, writeRules.reopen.optional) };
    case "deliver": return { op, operationId, ...fields(body, writeRules.deliver.required, writeRules.deliver.optional) };
    case "abandon": return { op, operationId, ...fields(body, writeRules.abandon.required, writeRules.abandon.optional) };
    default: return invalid();
  }
}

export function parseLedger(input: unknown, toolCallId?: string): LedgerRequest {
  try { return parse(input, toolCallId); }
  catch (error) {
    if (!(error instanceof FieldInputError)) throw error;
    const value = input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : {};
    const op = typeof value.op === "string" && (Object.hasOwn(writeRules, value.op) ||
      Object.hasOwn(readRules, value.op) || value.op === "field") ? value.op : "operation";
    if (error.issue === "unexpected") {
      const target = Object.entries({ ...writeRules, ...readRules }).find(([name, rules]) => name !== op &&
        (Object.hasOwn(rules.required, error.field) || Object.hasOwn(rules.optional, error.field)))?.[0]
        ?? (Object.hasOwn(selector, error.field) && op !== "field" ? "field" : undefined);
      if (target) throw new LedgerInputError(`Ledger ${op} doesn't take ${error.field}; use ${target}.`);
      throw new LedgerInputError(`Ledger ${op} has an unsupported field.`);
    }
    const message = error.issue === "missing" ? `needs ${error.field}` : `has an invalid ${error.field}`;
    throw new LedgerInputError(`Ledger ${op} ${message}.`);
  }
}
