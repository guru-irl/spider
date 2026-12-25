import { SCHEMA_VERSION } from "../schema-version";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync, constants, fchmodSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync,
} from "node:fs";
import type { Stats } from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isPullRequestKey, parsePullRequest } from "../pull-request-ref";
import { isSessionRowEntity, SESSION_ROW_KEYS, type SessionRowEntity } from "../session-row-keys";
import { DESCRIPTORS, ordinaryDescriptors } from "./descriptors";
import { assertClockWithinSkew, assertHlc, validUnicode } from "./hlc";
import { assertLedgerFields, isLedgerEntity } from "./ledger-codec";
import { peerRowSkip } from "./row-authority";
import type {
  BatchArtifact, BatchHeader, BatchRecord, Entity, JsonObject, RecordChange,
  StoredRecord, Scope, StoreKey, ValidatedBatch,
} from "./types";

type Reader = { read(line: string): BatchRecord; finish(): void };

export const HARD_BATCH_BYTES: number = 16 * 1024 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const HEADER_KEYS = ["protocol", "schema", "batchId", "senderMachine", "senderStream", "storeKey", "after", "through", "count"];
const RECORD_KEYS = ["seq", "changeId", "entity", "rowKey", "op", "clock", "writerSession", "writerEpoch", "schema", "body"];
const CLOCK_KEYS = ["ms", "count", "machine", "stream"];

interface BodyShape { required: readonly string[]; integers: readonly string[]; reals?: readonly string[] }
const BODY_SHAPES: Readonly<Record<Entity, BodyShape>> = {
  global_memory: { required: ["uuid", "category", "content", "scope", "status", "source", "created_at"], integers: ["created_at", "updated_at"], reals: ["confidence"] },
  memory: { required: ["uuid", "category", "content", "status", "source", "created_at"], integers: ["created_at", "updated_at"], reals: ["confidence"] },
  sessions: { required: ["id", "started_at", "origin_machine"], integers: ["started_at", "ended_at"] },
  todos: { required: ["uuid", "session_id", "seq", "text", "done", "created_at"], integers: ["seq", "done", "created_at", "updated_at"] },
  runs: { required: ["id", "session_id", "agent", "status", "child_mode", "origin_machine"], integers: ["started_at", "ended_at", "step_count", "token_count"] },
  run_events: { required: ["uuid", "session_id", "ts", "type"], integers: ["ts"] },
  decisions: {
    required: ["roam_key", "session_id", "number", "title", "why", "question", "options_json", "multi_select", "waiting", "state", "revision", "created_at", "updated_at"],
    integers: ["number", "multi_select", "waiting", "revision", "created_at", "updated_at", "answer_seq", "answered_at", "delivered_at"],
  },
  status_reports: { required: ["roam_key", "session_id", "version", "report_json", "created_at"], integers: ["version", "created_at"] },
  status_pull_requests: { required: ["roam_key", "session_id", "key", "url", "generation"], integers: [] },
  session_homes: { required: ["session_id", "machine_id", "epoch", "updated_at"], integers: ["epoch", "updated_at"] },
};

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value);
  return actual.length === keys.length && actual.every(key => keys.includes(key));
}

function nonempty(value: unknown): value is string { return validUnicode(value) && value.length > 0; }
export function isRoamUuid(value: unknown): value is string { return typeof value === "string" && UUID.test(value); }
function nonnegative(value: unknown): value is number { return typeof value === "number" && Number.isSafeInteger(value) && value >= 0; }
function positive(value: unknown): value is number { return nonnegative(value) && value > 0; }

/** JSON.parse accepts duplicate keys, including differently escaped spellings. */
function assertUniqueJsonKeys(line: string): void {
  const scopes: Array<Set<string> | null> = [];
  for (let index = 0; index < line.length; index++) {
    const character = line[index];
    if (character === "{") scopes.push(new Set());
    else if (character === "[") scopes.push(null);
    else if (character === "}" || character === "]") scopes.pop();
    else if (character === '"') {
      let end = index + 1;
      for (;;) {
        end = line.indexOf('"', end);
        if (end < 0) throw new Error("Invalid roaming JSON string");
        let escapes = 0;
        for (let position = end - 1; position > index && line[position] === "\\"; position--) escapes++;
        if (escapes % 2 === 0) break;
        end++;
      }
      let next = end + 1;
      while (next < line.length && /\s/.test(line[next])) next++;
      if (line[next] === ":") {
        const keys = scopes.at(-1);
        if (!keys) throw new Error("Invalid roaming JSON object");
        const name = JSON.parse(line.slice(index, end + 1)) as string;
        if (keys.has(name)) throw new Error("Duplicate roaming JSON key");
        keys.add(name);
      }
      index = end;
    }
  }
}

function safeIntegerLiteral(source: string): boolean {
  const match = /^-?(0|[1-9]\d*)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(source);
  if (!match) return false;
  const fraction = match[2] ?? "";
  let digits = (match[1] + fraction).replace(/^0+/, "");
  if (!digits) return true;
  const exponent = Number(match[3] ?? "0");
  if (!Number.isSafeInteger(exponent)) return false;
  const scale = exponent - fraction.length;
  if (!Number.isSafeInteger(scale)) return false;
  if (scale < 0) {
    const trailing = -scale;
    if (trailing > digits.length || /[^0]/.test(digits.slice(-trailing))) return false;
    digits = digits.slice(0, -trailing);
  } else if (scale > 0) {
    if (digits.length + scale > 16) return false;
    digits += "0".repeat(scale);
  }
  return digits.length < 16 || (digits.length === 16 && digits <= "9007199254740991");
}

/** Parse numeric source text before JavaScript can round it into a valid integer. */
export function parseRoamJson(text: string): unknown {
  const parse = JSON.parse as unknown as (input: string, reviver: (key: string, value: unknown, context?: { source?: string }) => unknown) => unknown;
  const result = parse(text, (key, value, context) => {
    if (typeof value === "number" && key !== "confidence" &&
        (!context?.source || !safeIntegerLiteral(context.source))) throw new Error("Invalid roaming integer literal");
    return value;
  });
  assertUniqueJsonKeys(text);
  return result;
}

/** Journal metadata may contain reals. Proof subtrees retain source-literal integer checks. */
export function parseJournalJson(text: string, proofFields: readonly string[] = []): unknown {
  const invalid = new WeakMap<object, Set<string>>();
  const parse = JSON.parse as unknown as (input: string, reviver: (this: object, key: string, value: unknown, context?: { source?: string }) => unknown) => unknown;
  const result = parse(text, function (key, value, context) {
    if (typeof value === "number") {
      if (!Number.isFinite(value)) throw new Error("Invalid journal number");
      if (!context?.source || !safeIntegerLiteral(context.source)) {
        const keys = invalid.get(this) ?? new Set<string>();
        keys.add(key); invalid.set(this, keys);
      }
    }
    return value;
  });
  assertUniqueJsonKeys(text);
  const verify = (value: unknown, strict: boolean): void => {
    if (value === null || typeof value !== "object") return;
    for (const [key, child] of Object.entries(value)) {
      const proof = strict || value === result && proofFields.includes(key);
      if (proof && invalid.get(value)?.has(key)) throw new Error("Invalid roaming integer literal");
      verify(child, proof);
    }
  };
  if (proofFields.length) verify(result, false);
  return result;
}

export function storeScope(key: unknown): Scope {
  if (!validUnicode(key)) throw new Error("Invalid roaming store key");
  if (key === "global") return "global";
  if (typeof key === "string" && key.startsWith("repo:") && key.length > 5) return "repo";
  if (typeof key === "string" && key.startsWith("worktree:")) {
    const rest = key.slice("worktree:".length);
    const separator = rest.lastIndexOf(":");
    if (separator > 0 && separator < rest.length - 1) return "worktree";
  }
  throw new Error("Invalid roaming store key");
}

export function assertBatchHeader(value: unknown): asserts value is BatchHeader {
  if (!object(value) || !exactKeys(value, HEADER_KEYS) || value.protocol !== 1 || value.schema !== SCHEMA_VERSION ||
      !nonempty(value.batchId) || !isRoamUuid(value.senderMachine) || !isRoamUuid(value.senderStream) ||
      !nonnegative(value.after) || !nonnegative(value.through) || !nonnegative(value.count) ||
      value.through < value.after || value.through - value.after !== value.count) {
    throw new Error("Invalid roaming batch header");
  }
  storeScope(value.storeKey);
}

/** Only the exact old five-column projection may omit the v0 fields. */
export function normalizeHomeProjection(body: JsonObject): JsonObject {
  const legacy = ["session_id", "machine_id", "epoch", "move_id", "updated_at"];
  return exactKeys(body, legacy) ? { ...body, state: null, destination: null } : body;
}

// These fields are rendered in the receiving session, sometimes without another
// parse. Validate the stored shape and terminal-safe text here.
function rowText(value: unknown, singleLine = false): value is string {
  return validUnicode(value) && !!value.trim() && !/[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(value) &&
    (!singleLine || !/[\t\n\u2028\u2029]/.test(value));
}

function rowJson(value: unknown): unknown {
  if (typeof value !== "string") throw new Error("Invalid roaming session row JSON");
  try { return parseRoamJson(value); } catch { throw new Error("Invalid roaming session row JSON"); }
}

const RESERVED_DECISION_LABELS = new Set(["other", "type something.", "next"]);

function assertDecisionBody(body: Record<string, unknown>): void {
  if (!rowText(body.title, true) || [...body.title.trim()].length > 60 || !rowText(body.why) || !rowText(body.question) ||
      !positive(body.number) || !positive(body.revision) || !nonnegative(body.created_at) || !nonnegative(body.updated_at) ||
      (body.waiting !== 0 && body.waiting !== 1) || (body.multi_select !== 0 && body.multi_select !== 1)) {
    throw new Error("Invalid roaming decision fields");
  }
  const options = rowJson(body.options_json);
  if (!Array.isArray(options) || options.length < 2 || options.length > 4) throw new Error("Invalid roaming decision options");
  const labels = new Set<string>();
  const foldedLabels = new Set<string>();
  for (const option of options) {
    if (!object(option) || !exactKeys(option, Object.hasOwn(option, "preview") ? ["label", "effect", "preview"] : ["label", "effect"]) ||
        !rowText(option.label, true) || [...option.label.trim()].length > 60 || !rowText(option.effect) || ("preview" in option && !rowText(option.preview))) {
      throw new Error("Invalid roaming decision option");
    }
    const folded = option.label.trim().toLowerCase();
    if (RESERVED_DECISION_LABELS.has(folded) || foldedLabels.has(folded)) throw new Error("Invalid roaming decision option label");
    foldedLabels.add(folded);
    labels.add(option.label);
  }
  if (body.recommended_json !== null) {
    const recommended = rowJson(body.recommended_json);
    if (!object(recommended) || !exactKeys(recommended, ["label", "reason"]) ||
        typeof recommended.label !== "string" || !labels.has(recommended.label) || !rowText(recommended.reason)) {
      throw new Error("Invalid roaming decision recommendation");
    }
  }
  if (body.state === "answered") {
    if (!positive(body.answer_seq) || !nonnegative(body.answered_at) || (body.delivered_at !== null && !nonnegative(body.delivered_at)) ||
        (body.note !== null && !rowText(body.note)) || body.withdraw_reason !== null) throw new Error("Invalid roaming decision answer fields");
    const answer = rowJson(body.answer_json);
    if (object(answer)) {
      if (answer.kind === "custom" && exactKeys(answer, ["kind", "text"]) && rowText(answer.text)) return;
      if (answer.kind === "options" && exactKeys(answer, ["kind", "labels"]) && Array.isArray(answer.labels) && answer.labels.length > 0 &&
          (body.multi_select === 1 || answer.labels.length === 1) && new Set(answer.labels).size === answer.labels.length &&
          answer.labels.every(label => typeof label === "string" && labels.has(label))) return;
    }
    throw new Error("Invalid roaming decision answer");
  }
  if (body.answer_json !== null || body.answer_seq !== null || body.answered_at !== null || body.delivered_at !== null || body.note !== null ||
      !(body.state === "open" && body.withdraw_reason === null || body.state === "withdrawn" && rowText(body.withdraw_reason))) {
    throw new Error("Invalid roaming decision state");
  }
}

function assertSessionRowBody(entity: SessionRowEntity, body: Record<string, unknown>): void {
  switch (entity) {
    case "decisions":
      assertDecisionBody(body);
      break;
    case "status_reports": {
      const report = rowJson(body.report_json);
      const bullets = (value: unknown) => Array.isArray(value) && value.every(item => rowText(item, true));
      if (!positive(body.version) || !nonnegative(body.created_at) || !object(report) ||
          !exactKeys(report, Object.hasOwn(report, "risks") ? ["headline", "done", "now", "next", "risks"] : ["headline", "done", "now", "next"]) ||
          !rowText(report.headline, true) || !bullets(report.done) || !bullets(report.now) || !bullets(report.next) || ("risks" in report && !bullets(report.risks))) {
        throw new Error("Invalid roaming status report");
      }
      break;
    }
    case "status_pull_requests": {
      const pr = parsePullRequest(body.url);
      if (!pr || pr.url !== body.url || pr.key !== body.key || !rowText(body.generation, true)) throw new Error("Invalid roaming pull request identity");
      break;
    }
  }
}

/** Validate an entire row projection before it can reach an apply transaction. */
export function assertRecordChange(value: unknown, key: StoreKey): asserts value is RecordChange {
  assertWireChange(value, key, SCHEMA_VERSION);
}

/** Only stored change rows may use the frozen descriptor set. */
export function assertStoredRecord(value: unknown, key: StoreKey): asserts value is StoredRecord {
  assertWireChange(value, key, object(value) && value.schema === 14 ? 14 : SCHEMA_VERSION);
}

function assertWireChange(value: unknown, key: StoreKey, schema: 14 | typeof SCHEMA_VERSION): void {
  if (!object(value) || !exactKeys(value, RECORD_KEYS) || !nonnegative(value.seq) || value.seq === 0 ||
      !nonempty(value.changeId) || !nonempty(value.rowKey) || value.schema !== schema ||
      (value.op !== "put" && value.op !== "delete") || !nonempty(value.entity)) {
    throw new Error("Invalid roaming record envelope");
  }
  if (!object(value.clock) || !exactKeys(value.clock, CLOCK_KEYS)) throw new Error("Invalid roaming record clock");
  assertHlc(value.clock);
  if (!isRoamUuid(value.clock.machine) || !isRoamUuid(value.clock.stream)) throw new Error("Invalid roaming origin identity");
  if (schema === SCHEMA_VERSION && isLedgerEntity(value.entity)) {
    if (storeScope(key) !== "worktree" || !nonempty(value.writerSession) || !positive(value.writerEpoch)) {
      throw new Error("Invalid Ledger store or writer");
    }
    assertLedgerFields(value.entity, key, value.writerSession, value.rowKey, value.op, value.body, rowJson);
    return;
  }
  if (!Object.hasOwn(ordinaryDescriptors(schema), value.entity)) throw new Error("Invalid roaming record envelope");
  const entity = value.entity as Entity;
  const descriptor = DESCRIPTORS[entity];
  if (descriptor.scope !== storeScope(key)) throw new Error("Roaming record belongs to another store");
  if (descriptor.sessionColumn === null) {
    if (value.writerSession !== null || value.writerEpoch !== null) throw new Error("Invalid roaming writer");
  } else if (!nonempty(value.writerSession) || !nonnegative(value.writerEpoch) || value.writerEpoch === 0) {
    throw new Error("Invalid roaming writer");
  }
  let sessionRowIdentity: string | undefined;
  if (isSessionRowEntity(entity)) {
    const prefix = `${value.writerSession}/`;
    if (!rowText(value.writerSession, true) || value.writerSession.includes("/") || !value.rowKey.startsWith(prefix)) throw new Error("Invalid roaming session row key");
    sessionRowIdentity = value.rowKey.slice(prefix.length);
  }
  if (value.op === "delete") {
    if (value.body !== null) throw new Error("Invalid roaming delete body");
    if (sessionRowIdentity !== undefined && (entity === "status_pull_requests" ? !isPullRequestKey(sessionRowIdentity)
      : !/^[1-9]\d*$/.test(sessionRowIdentity) || !positive(Number(sessionRowIdentity)))) throw new Error("Invalid roaming session row tombstone key");
    return;
  }
  if (schema === 14 && entity === "session_homes" && object(value.body)) value.body = normalizeHomeProjection(value.body as JsonObject);
  if (!object(value.body) || !exactKeys(value.body, descriptor.columns) || value.body[descriptor.key] !== value.rowKey ||
      (descriptor.sessionColumn !== null && value.body[descriptor.sessionColumn] !== value.writerSession)) {
    throw new Error("Invalid roaming row projection or key");
  }
  const shape = BODY_SHAPES[entity];
  for (const column of descriptor.columns) {
    const field = value.body[column];
    if (field === null) {
      if (shape.required.includes(column)) throw new Error("Invalid null roaming row field");
    } else if (shape.integers.includes(column)) {
      if (typeof field !== "number" || !Number.isSafeInteger(field)) throw new Error("Invalid roaming row integer");
    } else if (shape.reals?.includes(column)) {
      if (typeof field !== "number" || !Number.isFinite(field) || (Number.isInteger(field) && !Number.isSafeInteger(field))) {
        throw new Error("Invalid roaming row number");
      }
    } else if (!validUnicode(field)) throw new Error("Invalid roaming row field");
  }
  if (isSessionRowEntity(entity)) {
    if (String(value.body[SESSION_ROW_KEYS[entity]]) !== sessionRowIdentity) throw new Error("Invalid roaming session row key");
    assertSessionRowBody(entity, value.body);
  }
  if ((entity === "sessions" || entity === "runs") && !isRoamUuid(value.body.origin_machine)) throw new Error("Invalid roaming row origin");
  if ((entity === "global_memory" || entity === "memory") && value.body.machine_id !== null && !isRoamUuid(value.body.machine_id)) {
    throw new Error("Invalid roaming memory machine");
  }
  if (entity === "session_homes") {
    if ((value.body.epoch as number) < 1) throw new Error("Invalid roaming home epoch");
    if (value.body.machine_id === "") {
      if (value.body.epoch !== 1 || value.body.move_id !== null) throw new Error("Invalid roaming home conflict marker");
    } else if (!isRoamUuid(value.body.machine_id)) throw new Error("Invalid roaming home machine");
    const { state, destination, move_id: moveId } = value.body;
    if (state === null) {
      if (destination !== null) throw new Error("Invalid legacy roaming home destination");
    } else {
      if (!nonempty(value.body.session_id) || !value.body.session_id.trim() ||
          /[\u0000-\u001f\u007f]/.test(value.body.session_id) || (value.body.updated_at as number) < 0 ||
          !isRoamUuid(value.body.machine_id) ||
          (moveId !== null && (typeof moveId !== "string" || !moveId.startsWith("v0-") || !isRoamUuid(moveId.slice(3))))) {
        throw new Error("Invalid v0 roaming home identity");
      }
      if (state === "moving") {
        if (moveId === null || !isRoamUuid(destination)) throw new Error("Invalid moving roaming home");
      } else if ((state !== "running" && state !== "stopped") || destination !== null) {
        throw new Error("Invalid settled roaming home");
      }
    }
  }
}

export function batchRecord(value: unknown, key: StoreKey): BatchRecord {
  if (object(value) && "withheld" in value) {
    if (!exactKeys(value, ["seq", "withheld"]) || !positive(value.seq) || value.withheld !== true)
      throw new Error("Invalid withheld roaming record");
    return { seq: value.seq, withheld: true };
  }
  if (object(value) && "relayedChangeId" in value) {
    if (!exactKeys(value, ["seq", "relayedChangeId"]) || !nonnegative(value.seq) || value.seq === 0 || !nonempty(value.relayedChangeId)) {
      throw new Error("Invalid relayed roaming record");
    }
    return { seq: value.seq, relayedChangeId: value.relayedChangeId };
  }
  assertRecordChange(value, key);
  return value;
}

function owned(stat: Stats, mode: number, kind: "file" | "directory"): void {
  if ((typeof process.getuid === "function" && stat.uid !== process.getuid()) ||
      (stat.mode & 0o7777) !== mode || !(kind === "file" ? stat.isFile() : stat.isDirectory())) {
    throw new Error(`Unsafe roaming ${kind}`);
  }
}

export function privateBatchDirectory(path: string): void {
  try { mkdirSync(path, { mode: 0o700 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  owned(lstatSync(path), 0o700, "directory");
}

/** Publish under a unique name so no exporter or validator shares a write target. */
export function writePrivateBatch(directory: string, bytes: Buffer): string {
  owned(lstatSync(directory), 0o700, "directory");
  const file = join(directory, `${randomUUID()}.ndjson`);
  const fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    fchmodSync(fd, 0o600);
    owned(fstatSync(fd), 0o600, "file");
    writeFileSync(fd, bytes);
    fsyncSync(fd);
  } catch (error) {
    closeSync(fd);
    unlinkSync(file);
    throw error;
  }
  closeSync(fd);
  try {
    const parent = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try { fsyncSync(parent); } finally { closeSync(parent); }
  } catch (error) {
    unlinkSync(file);
    throw error;
  }
  return file;
}

export function openPrivateBatch(file: string, length: number): number {
  owned(lstatSync(dirname(file)), 0o700, "directory");
  owned(lstatSync(file), 0o600, "file");
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    owned(stat, 0o600, "file");
    if (stat.size !== length) throw new Error("Roaming batch length does not match");
    return fd;
  } catch (error) { closeSync(fd); throw error; }
}

function readPrivateBatch(file: string, length: number): Buffer {
  const fd = openPrivateBatch(file, length);
  try {
    const bytes = readFileSync(fd);
    if (bytes.length !== length) throw new Error("Roaming batch length does not match");
    return bytes;
  } finally { closeSync(fd); }
}

export interface BatchExpectation {
  storeKey: StoreKey; senderMachine: string; senderStream: string; now: number; peerToHub?: boolean;
}

export function validateBatchHeaderLine(line: string, advertised: BatchHeader, expected: BatchExpectation): BatchHeader {
  let header: unknown;
  try { header = parseRoamJson(line); } catch { throw new Error("Invalid roaming batch header JSON"); }
  assertBatchHeader(header);
  if (!isDeepStrictEqual(header, advertised) || !matchesSender(header, expected)) {
    throw new Error("Roaming batch header or identity does not match");
  }
  return header;
}

function matchesSender(header: BatchHeader, expected: BatchExpectation): boolean {
  return header.storeKey === expected.storeKey && header.senderMachine === expected.senderMachine &&
    header.senderStream === expected.senderStream;
}

/** Keep one duplicate check across the entire artifact, including all bulk windows. */
export function batchRecordValidator(header: BatchHeader, expected: BatchExpectation,
  keyForId = (id: string): string => id): Reader {
  assertBatchHeader(header);
  if (!matchesSender(header, expected) || !nonnegative(expected.now)) throw new Error("Invalid roaming batch expectation");
  const changes = new Set<string>();
  let through = header.after;
  return {
    read(line: string): BatchRecord {
      let value: unknown;
      try { value = parseRoamJson(line); } catch { throw new Error("Invalid roaming record JSON"); }
      const record = batchRecord(value, header.storeKey);
      const id = "withheld" in record ? null : keyForId("relayedChangeId" in record ? record.relayedChangeId : record.changeId);
      if (record.seq !== ++through || through > header.through || (id !== null && changes.has(id))) throw new Error("Invalid roaming sequence or duplicate change");
      if ("withheld" in record) return record;
      if ("relayedChangeId" in record) {
        if (expected.peerToHub !== true) throw new Error("Unexpected relayed roaming record");
      } else {
        const skip = expected.peerToHub && (isLedgerEntity(record.entity)
          ? record.clock.machine !== expected.senderMachine
          : peerRowSkip(expected.senderMachine, record.clock.machine, record.entity));
        if (!skip) assertClockWithinSkew(record.clock.ms, expected.now);
      }
      if (id !== null) changes.add(id);
      return record;
    },
    finish(): void { if (through !== header.through) throw new Error("Roaming batch record count does not match"); },
  };
}

/** Check the whole artifact without opening or mutating a destination database. */
export async function validateBatch(artifact: BatchArtifact, expected: BatchExpectation): Promise<ValidatedBatch> {
  if (!artifact || typeof artifact.file !== "string" || !artifact.file ||
      !nonnegative(artifact.byteLength) || artifact.byteLength === 0 || artifact.byteLength > HARD_BATCH_BYTES ||
      typeof artifact.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(artifact.sha256) ||
      !nonnegative(expected.now) || !nonempty(expected.senderMachine) || !nonempty(expected.senderStream)) {
    throw new Error("Invalid roaming batch manifest or size limit");
  }
  storeScope(expected.storeKey);
  assertBatchHeader(artifact.header);
  const bytes = readPrivateBatch(artifact.file, artifact.byteLength);
  if (createHash("sha256").update(bytes).digest("hex") !== artifact.sha256) throw new Error("Roaming batch digest does not match");
  let text: string;
  try { text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { throw new Error("Invalid UTF-8 roaming batch"); }
  if (!text.endsWith("\n")) throw new Error("Incomplete roaming batch");
  const rows = text.slice(0, -1).split("\n");
  const header = validateBatchHeaderLine(rows[0], artifact.header, expected);
  if (rows.length - 1 !== header.count) throw new Error("Roaming batch header or identity does not match");
  const validator = batchRecordValidator(header, expected);
  for (let index = 1; index < rows.length; index++) validator.read(rows[index]);
  validator.finish();
  const file = writePrivateBatch(dirname(artifact.file), bytes);
  return Object.freeze({ file, byteLength: bytes.length, sha256: artifact.sha256, header: Object.freeze({ ...header }) }) as ValidatedBatch;
}
