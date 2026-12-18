import { SCHEMA_VERSION } from "../schema-version";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { assertRecordChange, isRoamUuid, parseRoamJson, storeScope } from "./codec";
import { DESCRIPTORS } from "./descriptors";
import { validUnicode } from "./hlc";
import { isLedgerEntity } from "./ledger-codec";
import type { RecordChange } from "./types";
import type { ScopedFrame, ScopedHeader, ScopedIntent, ScopedParent } from "./scoped-types";

declare const validatedScopedBrand: unique symbol;
type DeepReadonly<T> = T extends object ? { readonly [K in keyof T]: DeepReadonly<T[K]> } : T;
export type ValidatedScopedExchange = Exchange<ScopedHeader, RecordChange>;
type Exchange<H extends ScopedHeader, R extends RecordChange> = Readonly<{
  header: DeepReadonly<H>; records: readonly Readonly<R>[]; sha256: string;
}> & { readonly [validatedScopedBrand]: true };

export class ScopedBoundsError extends Error {}
export const SCOPED_PAGE_BYTES: number = 256 * 1024;
export const SCOPED_PAGED_MAX_BYTES: number = 32 * 1024 * 1024;

type StartupVersion = NonNullable<ScopedIntent["startup"]>["version"];

export function scopedRowLimit(version: StartupVersion): number {
  return version === 2 ? 20_000 : 256;
}

export function scopedByteLimit(maxBytes: number, version?: StartupVersion): number {
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) throw new ScopedBoundsError("Invalid scoped byte limit");
  return Math.min(maxBytes, version === 2 ? SCOPED_PAGED_MAX_BYTES : SCOPED_PAGE_BYTES);
}

function keys<K extends string>(value: unknown, ...expected: K[]): value is Record<K, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === expected.length && expected.every(key => Object.hasOwn(value, key));
}

function id(value: unknown): value is string {
  return validUnicode(value) && value.trim().length > 0 && !/[\u0000-\u001f\u007f]/.test(value);
}
function digest(value: unknown): value is string { return typeof value === "string" && /^[a-f0-9]{64}$/.test(value); }
function position(value: unknown): value is number { return typeof value === "number" && Number.isSafeInteger(value) && value >= 0; }
function sha256(bytes: Buffer): string { return createHash("sha256").update(bytes).digest("hex"); }

function stream(value: unknown): value is ScopedIntent["cursor"]["sender"] {
  return keys(value, "storeKey", "machineId", "stream") && isRoamUuid(value.machineId) && isRoamUuid(value.stream) && !!storeScope(value.storeKey);
}

function assertIntent(value: unknown): asserts value is ScopedIntent {
  const hasStartup = value !== null && typeof value === "object" && Object.hasOwn(value, "startup");
  if (!keys(value, "phase", "role", "planDigest", "operationId", "sessionId", "moveId", "expectedHome",
    "hubMachine", "sourceMachine", "destinationMachine", "cursor", ...(hasStartup ? ["startup"] as const : []))) throw new Error("Invalid scoped intent");
  const { phase, role, hubMachine: hub, sourceMachine: source, destinationMachine: destination, moveId, sessionId, expectedHome: home, cursor } = value;
  if (!digest(value.planDigest) || !digest(value.operationId) || !id(sessionId) ||
    typeof moveId !== "string" || !moveId.startsWith("v0-") || !isRoamUuid(moveId.slice(3)) ||
    !isRoamUuid(hub) || !isRoamUuid(source) || !isRoamUuid(destination) || source === destination ||
    !keys(cursor, "sender", "receiver", "after") || !stream(cursor.sender) || !position(cursor.after) ||
    !keys(home, "sessionId", "machineId", "epoch", "moveId", "updatedAt", "state", "destination") ||
    home.sessionId !== sessionId || home.moveId !== moveId || !position(home.epoch) || home.epoch === 0 || !position(home.updatedAt)) {
    throw new Error("Invalid scoped identity or home");
  }
  const { sender, receiver } = cursor;
  const returning = phase === "mark-moving" || phase === "pull-source";
  if ((returning ? destination : source) !== hub) throw new Error("Invalid scoped direction");
  if (phase === "commit-home"
    ? home.state !== "running" || home.machineId !== destination || home.destination !== null
    : home.state !== "moving" || home.machineId !== source || home.destination !== destination) throw new Error("Invalid scoped phase home");
  const scope = storeScope(sender.storeKey);
  const phaseRole = phase === "pull-source" ? role === "worktree"
    : phase === "mark-moving" || phase === "commit-home" ? role === "home"
    : phase === "push-destination" && (role === "worktree" || role === "outward-global" || role === "outward-repo");
  if (!phaseRole || scope !== (role === "worktree" ? "worktree" : role === "outward-repo" ? "repo" : "global")) {
    throw new Error("Invalid scoped phase or store role");
  }
  if (hasStartup) {
    const { startup } = value;
    if (phase !== "push-destination" || (role !== "worktree" && role !== "outward-repo") ||
        !keys(startup, "version", "through", "sourceInstance", "capture") || (startup.version !== 1 && startup.version !== 2) ||
        !position(startup.through) || startup.through < cursor.after || !digest(startup.sourceInstance) || !digest(startup.capture))
      throw new Error("Invalid scoped startup profile");
  }
  const receiverMachine = phase === "mark-moving" ? source : destination;
  if (sender.machineId !== (phase === "pull-source" ? source : hub)) throw new Error("Invalid scoped sender");
  if (keys(receiver, "kind", "store", "instance") && receiver.kind === "present" && stream(receiver.store) && digest(receiver.instance) &&
    receiver.store.storeKey === sender.storeKey && receiver.store.machineId === receiverMachine) return;
  if (!hasStartup && keys(receiver, "kind", "storeKey", "machineId", "placement") && receiver.kind === "absent" &&
    role === "worktree" && id(receiver.placement) && cursor.after === 0 &&
    receiver.storeKey === sender.storeKey && receiver.machineId === receiverMachine) return;
  throw new Error("Invalid scoped receiver");
}

function assertParent(value: unknown, sessionId: string): asserts value is ScopedParent {
  if (!keys(value, "entity", "rowKey", "originMachine", "changeId", "sha256", "evidence") ||
    (value.entity !== "runs" && (value.entity !== "sessions" || value.rowKey !== sessionId)) ||
    !id(value.rowKey) || !isRoamUuid(value.originMachine) || !id(value.changeId) || !digest(value.sha256) ||
    (value.evidence !== "delta" && value.evidence !== "prefix")) throw new Error("Invalid scoped parent proof");
}

function assertHeader(value: unknown): asserts value is ScopedHeader {
  if (!keys(value, "version", "schema", "intent", "cut", "count", "prefix") || value.version !== 1 || value.schema !== SCHEMA_VERSION ||
    !position(value.cut) || !position(value.count) || !keys(value.prefix, "home", "parents") || !Array.isArray(value.prefix.parents)) {
    throw new Error("Invalid scoped header");
  }
  assertIntent(value.intent);
  const { role, cursor, sessionId, startup } = value.intent;
  const { home, parents } = value.prefix;
  if (value.cut < cursor.after || value.count > value.cut - cursor.after || (startup && value.cut !== startup.through))
    throw new Error("Invalid scoped cut");
  if (startup && value.count + parents.length > scopedRowLimit(startup.version)) throw new ScopedBoundsError("Scoped startup exceeds row limit");
  if (role === "home" || role === "outward-global") {
    if (!keys(home, "count", "sha256") || !position(home.count) || home.count > cursor.after || !digest(home.sha256)) {
      throw new Error("Invalid scoped home prefix");
    }
  } else if (home !== null) throw new Error("Unexpected scoped home proof");
  if (role !== "worktree" && parents.length !== 0) throw new Error("Unexpected scoped parent proof");
  const seen = new Set<string>();
  for (const parent of parents) {
    assertParent(parent, sessionId);
    const key = `${parent.entity}:${parent.rowKey}`;
    if (seen.has(key)) throw new Error("Duplicate scoped parent key");
    seen.add(key);
  }
}

function assertScope(record: RecordChange, intent: ScopedIntent): void {
  if (intent.startup && record.writerEpoch !== null && record.writerEpoch >= intent.expectedHome.epoch)
    throw new Error("Out-of-scope scoped startup row");
  if (record.entity === "session_homes") {
    if (record.op !== "put" || record.rowKey !== intent.sessionId || record.clock.machine !== intent.hubMachine) {
      throw new Error("Out-of-scope scoped home");
    }
  } else if (intent.role === "worktree") {
    if (record.writerSession !== intent.sessionId) throw new Error("Out-of-scope scoped writer");
    // Direct owners were checked by the wire codec. Only apply can resolve indirect parents.
    if (isLedgerEntity(record.entity)) return;
    const sessionColumn = DESCRIPTORS[record.entity].sessionColumn!;
    // Restates the writer and record-validator invariant if either check changes.
    if ((record.body && record.body[sessionColumn] !== intent.sessionId) ||
      (record.entity === "sessions" && record.rowKey !== intent.sessionId)) throw new Error("Out-of-scope scoped row");
  } else if (record.entity !== (intent.role === "outward-global" ? "global_memory" : intent.role === "outward-repo" ? "memory" : null) ||
    record.writerSession !== null) throw new Error("Out-of-scope scoped memory");
}

function freeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

export function validateScopedFrame(frame: ScopedFrame, expected: ScopedIntent, maxBytes: number): ValidatedScopedExchange {
  const limit = scopedByteLimit(maxBytes, expected.startup?.version);
  if (!keys(frame, "bytes", "byteLength", "sha256") || !Buffer.isBuffer(frame.bytes) ||
    !position(frame.byteLength) || frame.byteLength === 0 || frame.bytes.length !== frame.byteLength || !digest(frame.sha256)) {
    throw new Error("Invalid scoped frame manifest");
  }
  if (frame.byteLength > limit) throw new ScopedBoundsError("Scoped frame exceeds byte limit");
  const bytes = Buffer.from(frame.bytes);
  if (sha256(bytes) !== frame.sha256) throw new Error("Scoped frame digest does not match");
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  if (!text.endsWith("\n") || text.includes("\r")) throw new Error("Invalid scoped framing");
  const [headerLine, ...lines] = text.slice(0, -1).split("\n");
  const header = parseRoamJson(headerLine);
  assertHeader(header);
  if (!isDeepStrictEqual(header.intent, expected) || header.count !== lines.length) throw new Error("Scoped intent or count does not match");
  const { intent, cut, prefix } = header;
  const changes = new Map<string, RecordChange>();
  let after = intent.cursor.after;
  const records = lines.map(line => {
    const record = parseRoamJson(line);
    assertRecordChange(record, intent.cursor.sender.storeKey);
    if (record.seq <= after || record.seq > cut || changes.has(record.changeId)) throw new Error("Invalid scoped sequence or duplicate change");
    assertScope(record, intent);
    after = record.seq;
    changes.set(record.changeId, record);
    return record;
  });
  for (const parent of prefix.parents) {
    if (parent.evidence !== "delta") continue;
    const record = changes.get(parent.changeId);
    if (!record || record.entity !== parent.entity || record.rowKey !== parent.rowKey ||
      record.op !== "put" || record.body?.origin_machine !== parent.originMachine) throw new Error("Missing scoped delta parent");
  }
  return freeze({ header, records, sha256: frame.sha256 }) as unknown as ValidatedScopedExchange;
}

export function encodeScopedFrame(header: ScopedHeader, records: readonly RecordChange[], maxBytes: number): ScopedFrame {
  const frame = encodeFrame(header, records, maxBytes);
  validateScopedFrame(frame, header.intent, maxBytes);
  return frame;
}

function encodeFrame(header: ScopedHeader, records: readonly RecordChange[], maxBytes: number): ScopedFrame {
  const limit = scopedByteLimit(maxBytes, header.intent.startup?.version);
  const chunks: Buffer[] = [];
  let byteLength = 0;
  for (const row of [header, ...records]) {
    const line = JSON.stringify(row) + "\n";
    byteLength += Buffer.byteLength(line);
    if (byteLength > limit) throw new ScopedBoundsError("Scoped frame exceeds byte limit");
    chunks.push(Buffer.from(line));
  }
  const bytes = Buffer.concat(chunks, byteLength);
  return { bytes, byteLength, sha256: sha256(bytes) };
}
