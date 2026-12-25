import { SCHEMA_VERSION } from "../schema-version";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { performance } from "node:perf_hooks";
import { setImmediate } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import type { Db } from "../db";
import type { ValidatedScopedExchange } from "./scoped-codec";
import {
  portableEnvelope, proveCommittedScopedClosure,
  proveScopedPrefix, readScopedCursor, scopedFileIdentity,
} from "./scoped-prefix";
import { readScopedReceipt, writeScopedReceipt, type ScopedReceipt } from "./scoped-receipts";
import type { ScopedPresentReceiver } from "./scoped-types";
import { parseRoamJson, assertBatchHeader, batchRecord, isRoamUuid, normalizeHomeProjection, openPrivateBatch, storeScope } from "./codec";
import { HARD_BULK_APPLY_ROWS, HARD_BULK_BYTES, HARD_BULK_ROWS, InvalidBulkPayload, readBulkWindow, scanBulkFile, type RawBulkFile } from "./bulk-codec";
import { DESCRIPTORS } from "./descriptors";
import { assertClockWithinSkew, compareHlc, FutureRoamingClockError, observeHlc } from "./hlc";
import { localEntries, readLocal, writeLocal } from "./local-state";
import { isMemoryReplay, MEMORY_REPLAY_PREFIX, sameMemoryVersion } from "./memory-replay";
import { stableLedgerHome, frozenLedgerOwner, ledgerImportOwner, hubMayPublishHome, isMemoryEntity, peerMayRecordOriginConflict, peerMayWrite, peerRowSkip } from "./row-authority";
import type {
  ApplyReceipt, BatchArtifact, BatchHeader, BatchRecord, Change, OrdinaryChange, ReplicaWriter, StoredRecord, Descriptor, Hlc, JsonObject,
  LedgerChange, MachineId, RecordChange, ReplicaEffects, ReplicationHome, StoreKey, ValidatedBatch,
} from "./types";
import { applyLedgerWinner } from "./ledger-apply";
import { isLedgerEntity } from "./ledger-codec";
import { LEDGER_DESCRIPTORS } from "./ledger-descriptors";
import { assertImportStore, assertLedgerLoser, isLedgerChange } from "./ledger-import";
import { assertRecordedGap, recordUnresolved } from "./upgrade-readback";
import { runningEpochsAtHome } from "./upgrade-history";


// Match the memory package's default without making replication enforce write limits.
const DEFAULT_MEMORY_CHAR_CAP = 8000;

// The empty machine is outside the sender UUID namespace and cannot be a receive cursor.
export const FENCE_MACHINE = "";
export const FENCE_STREAM = "mapping-fence";
export const FENCE_TARGET = "mapping-fence-target";
export const PEER_ORIGIN_CONFLICT = "peer-origin-conflict";
export interface MappingFenceTarget { file: string; device: string; inode: string; clearOnCancel: boolean }

const PEER_ROW_SKIPS = "peer-row-skips";
export interface RowSkipCounts { relayed: number; home: number; unauthorized: number }

export function addRowSkips(a: RowSkipCounts, b: RowSkipCounts): RowSkipCounts {
  const add = (x: number, y: number) => Math.min(x + y, Number.MAX_SAFE_INTEGER);
  return { relayed: add(a.relayed, b.relayed), home: add(a.home, b.home), unauthorized: add(a.unauthorized, b.unauthorized) };
}

export function readPeerRowSkips(db: Db): ReadonlyMap<MachineId, RowSkipCounts> {
  const result = new Map<MachineId, RowSkipCounts>();
  const valid = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
  for (const { key, value } of localEntries<Partial<RowSkipCounts> | null>(db, PEER_ROW_SKIPS)) {
    if (!isRoamUuid(key) || !value || !valid(value.relayed) || !valid(value.home) || !valid(value.unauthorized)) continue;
    result.set(key, { relayed: value.relayed, home: value.home, unauthorized: value.unauthorized });
  }
  return result;
}

export class CursorMismatchError extends Error {
  constructor() { super("Roaming cursor does not match the batch sequence"); this.name = "CursorMismatchError"; }
}

/** The hub may ask for the original records after an otherwise valid omission lacks local proof. */
export class MissingRelayProofError extends Error {
  constructor() { super("Unproved relayed roaming row: change is not in the destination ledger"); this.name = "MissingRelayProofError"; }
}

export class MappingFenceError extends Error {
  readonly code = "ROAM_MAPPING_FENCED";
  readonly retryable = true;
  readonly storeKey: StoreKey;
  constructor(storeKey: StoreKey) {
    super(`Mapping fenced replica ${storeKey}. Re-resolve placement and retry.`);
    this.name = "MappingFenceError";
    this.storeKey = storeKey;
  }
}

export function fenceReplicaForMapping(db: Db, storeKey: StoreKey, target?: MappingFenceTarget): void {
  db.raw.transaction(() => {
    const meta = db.prepare("SELECT store_key FROM roam_meta WHERE id = 1").get() as { store_key: StoreKey | null } | undefined;
    if (!meta || meta.store_key !== storeKey) throw new Error("Mapping fence store does not match the replica");
    if (target) {
      const existing = readLocal<unknown>(db, FENCE_TARGET, storeKey);
      if (existing !== undefined) {
        if (!existing || typeof existing !== "object" || Array.isArray(existing)) throw new Error("Conflicting mapping fence target");
        const hint = existing as Partial<MappingFenceTarget>;
        if (hint.file !== target.file || hint.device !== target.device || hint.inode !== target.inode || typeof hint.clearOnCancel !== "boolean")
          throw new Error("Conflicting mapping fence target");
      } else writeLocal(db, FENCE_TARGET, storeKey, target);
    }
    db.prepare("INSERT OR IGNORE INTO roam_cursors(peer_machine,peer_stream,last_seq) VALUES (?, ?, 0)").run(FENCE_MACHINE, FENCE_STREAM);
  }).immediate();
}

interface Meta {
  machine_id: string; stream_id: string; store_key: StoreKey | null; hlc_ms: number; hlc_count: number;
  importing: number; roamable: number; problem: string | null;
}
interface ClockRow { hlc_ms: number; hlc_count: number; origin_machine: string; origin_stream: string }
interface Version extends ClockRow { change_id: string; deleted: number; writer_session: string | null }
interface StoredChange extends ClockRow {
  seq: number; change_id: string; entity: StoredRecord["entity"]; row_key: string; op: "put" | "delete"; writer_session: string | null;
  writer_epoch: number | null; schema_version: StoredRecord["schema"]; portable_json: string | null;
}
type BaseRow = { rowid: number; body: JsonObject };
type SessionHome = (sessionId: string) => ReplicationHome;

/** Read the private snapshot again so replacement after validation cannot change the import. */
function readChanges(batch: ValidatedBatch): BatchRecord[] {
  assertBatchHeader(batch.header);
  const directory = lstatSync(dirname(batch.file));
  if (!directory.isDirectory() || (directory.mode & 0o7777) !== 0o700 ||
      (typeof process.getuid === "function" && directory.uid !== process.getuid())) throw new Error("Unsafe roaming batch directory");
  const fd = openSync(batch.file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let bytes: Buffer;
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || (stat.mode & 0o7777) !== 0o600 || stat.size !== batch.byteLength ||
        (typeof process.getuid === "function" && stat.uid !== process.getuid())) throw new Error("Unsafe roaming batch file or length");
    bytes = readFileSync(fd);
  } finally { closeSync(fd); }
  if (bytes.length !== batch.byteLength || createHash("sha256").update(bytes).digest("hex") !== batch.sha256) {
    throw new Error("Roaming batch digest or length changed after validation");
  }
  const lines = bytes.toString("utf8").slice(0, -1).split("\n");
  const header = JSON.parse(lines[0]) as unknown;
  if (!isDeepStrictEqual(header, batch.header)) throw new Error("Roaming batch header changed after validation");
  return lines.slice(1).map(line => batchRecord(parseRoamJson(line), batch.header.storeKey));
}

function asClock(row: ClockRow): Hlc {
  return { ms: row.hlc_ms, count: row.hlc_count, machine: row.origin_machine, stream: row.origin_stream };
}

type EnvelopeMatch = "exact" | "stored-staged" | "incoming-staged" | "different";

function matchEnvelope(row: StoredChange, change: Change, hubMachine: MachineId): EnvelopeMatch {
  const original = {
    changeId: row.change_id, entity: row.entity, rowKey: row.row_key, op: row.op,
    clock: asClock(row), writerSession: row.writer_session, writerEpoch: row.writer_epoch,
    schema: row.schema_version, body: row.portable_json === null ? null : JSON.parse(row.portable_json) as JsonObject,
  };
  if (original.schema === 14 && original.entity === "session_homes" && original.body !== null) original.body = normalizeHomeProjection(original.body);
  // A replay carries the current schema under a new ID, even when the
  // winning memory predates this upgrade. Compare its unchanged projection.
  if (original.schema === 14 && isMemoryReplay(original.entity, change.changeId)) {
    original.schema = SCHEMA_VERSION;
  }
  const equal = () => isDeepStrictEqual(JSON.parse(JSON.stringify(original)), JSON.parse(JSON.stringify(change)));
  if (equal()) return "exact";
  // Older hubs rewrote active peer puts to staged under the original ID.
  // Tolerate only that exact projection; staged writes at a new clock are real.
  if (isMemoryEntity(original.entity) && original.clock.machine !== hubMachine && original.body && change.body) {
    const before = original.body.status, incoming = change.body.status;
    if ((before === "staged" && incoming === "active") || (before === "active" && incoming === "staged")) {
      original.body.status = incoming;
      if (equal()) return before === "staged" ? "stored-staged" : "incoming-staged";
    }
  }
  return "different";
}

function baseRow(db: Db, descriptor: Pick<Descriptor, "columns" | "table" | "key">, key: string): BaseRow | null {
  const selected = db.prepare(`SELECT rowid AS __roam_rowid, ${descriptor.columns.join(", ")} FROM ${descriptor.table} WHERE ${descriptor.key} = ?`)
    .get(key) as (Record<string, unknown> & { __roam_rowid: number }) | undefined;
  if (!selected) return null;
  const body: JsonObject = {};
  for (const column of descriptor.columns) body[column] = selected[column] as JsonObject[string];
  return { rowid: selected.__roam_rowid, body };
}

function checkIdentity(db: Db, change: OrdinaryChange, old: Version | undefined): void {
  if (!old || change.op !== "put" || change.body === null) return;
  const descriptor = DESCRIPTORS[change.entity];
  const columns = descriptor.immutable.filter(column => column !== descriptor.key);
  if (columns.length === 0) return;
  let previous = old.deleted === 0 ? baseRow(db, descriptor, change.rowKey)?.body : undefined;
  if (!previous) {
    const historical = db.prepare(`SELECT writer_session, coalesce(wire_json, body_json) AS body
      FROM roam_changes WHERE entity = ? AND row_key = ?
      ORDER BY CASE WHEN op = 'put' THEN 0 ELSE 1 END, seq LIMIT 1`)
      .get(change.entity, change.rowKey) as { writer_session: string | null; body: string | null } | undefined;
    if (historical?.writer_session !== null && historical?.writer_session !== undefined &&
        descriptor.sessionColumn !== null && historical.writer_session !== change.writerSession) {
      throw new Error(`Roaming immutable session identity changed for ${change.entity}/${change.rowKey}`);
    }
    if (historical?.body) previous = JSON.parse(historical.body) as JsonObject;
  }
  if (previous && columns.some(column => previous![column] !== change.body![column])) {
    throw new Error(`Roaming immutable identity changed for ${change.entity}/${change.rowKey}`);
  }
}

function authorizePeerChange(db: Db, change: OrdinaryChange, old: Version | undefined, sender: MachineId,
  hub: MachineId, sessionHome: SessionHome, recordConflict: boolean): boolean {
  const descriptor = DESCRIPTORS[change.entity];
  const column = descriptor.sessionColumn;
  const before = !old || column !== null ? baseRow(db, descriptor, change.rowKey) : null;
  // A delete has no body. For a tombstone, recover the stored session from
  // its winning envelope. The incoming writerSession is not proof of ownership.
  const existing = old || before ? {
    author: old?.origin_machine ?? null,
    sessionId: column === null ? null : (before?.body[column] as string | undefined) ?? old?.writer_session ?? null,
  } : null;
  const sessionId = existing ? existing.sessionId : change.writerSession;
  const home = sessionId === null ? null : sessionHome(sessionId);
  const unhomed = home === null || home === "conflict";
  const unhomedSession = unhomed && change.entity === "sessions" && change.op === "put";
  if (!existing && sessionId !== null && unhomed && change.op === "put") {
    if (unhomedSession) {
      if (change.body!.origin_machine !== sender) return false;
    } else {
      const session = db.prepare("SELECT origin_machine FROM sessions WHERE id=?").get(sessionId) as { origin_machine: string } | undefined;
      if (session ? session.origin_machine !== sender : home === "conflict") return false;
    }
  }
  if (peerMayWrite(sender, change, existing, unhomed ? null : home)) return true;
  if (recordConflict && unhomedSession && before && typeof before.body.origin_machine === "string" &&
      peerMayRecordOriginConflict(sender, hub, change.body!.origin_machine as string,
        { origin: before.body.origin_machine, author: old?.origin_machine ?? null })) {
    // Two independent peer copies can indicate a first-home conflict without
    // either peer overwriting the other. Keep evidence in the apply transaction.
    writeLocal(db, PEER_ORIGIN_CONFLICT, JSON.stringify([change.rowKey, sender]), { id: change.rowKey, origin: sender });
  }
  return false;
}

function checkHome(db: Db, change: OrdinaryChange): void {
  if (change.op !== "put" || change.body === null) throw new Error("Roaming home cannot be deleted");
  const current = db.prepare("SELECT machine_id, epoch, move_id, state, destination FROM session_homes WHERE session_id = ?")
    .get(change.rowKey) as { machine_id: string; epoch: number; move_id: string | null; state: string | null; destination: string | null } | undefined;
  if (!current) return;
  const next = change.body;
  // Initialization preserves an ordinary legacy home's epoch. This is not a
  // managed-state transition: a null-state home was never runnable under v0.
  const legacyAdoption = current.state === null && current.destination === null && current.move_id === null &&
    next.state === "running" && next.destination === null && next.move_id === null;
  if ((next.epoch as number) < current.epoch ||
      (next.epoch === current.epoch && (next.machine_id !== current.machine_id || next.move_id !== current.move_id ||
        (!legacyAdoption && (next.state !== current.state || next.destination !== current.destination))))) {
    throw new Error(`Roaming home epoch or owner conflicts for ${change.rowKey}`);
  }
}

function clearDecisionCollision(db: Db, change: OrdinaryChange, localMachine: MachineId, sessionHome: SessionHome, peer: MachineId | null): void {
  if (change.entity !== "decisions" || change.op !== "put" || !change.body || change.body.answer_seq === null) return;
  const sessionId = change.writerSession!;
  const collision = db.prepare("SELECT * FROM decisions WHERE session_id = ? AND answer_seq = ? AND roam_key <> ?")
    .get(sessionId, change.body.answer_seq, change.rowKey) as ({ roam_key: string } & JsonObject) | undefined;
  if (!collision) return;
  const tracked = db.prepare(`SELECT 1 FROM roam_changes WHERE entity = 'decisions' AND row_key = ?
    UNION ALL SELECT 1 FROM roam_versions WHERE entity = 'decisions' AND row_key = ? LIMIT 1`).get(collision.roam_key, collision.roam_key);
  const home = tracked ? null : sessionHome(sessionId);
  const foreign = home !== null && typeof home === "object" && home.sessionId === sessionId &&
    isRoamUuid(home.machineId) && home.machineId !== localMachine && (peer === null || home.machineId === peer);
  if (tracked || !foreign) {
    throw new Error(`Roaming decision answer collision between ${collision.roam_key} and ${change.rowKey}`);
  }
  // Keep the whole legacy row locally, including its original delivery identity.
  // Renumbering can make an answer already in the transcript look undelivered.
  writeLocal(db, "decision-answer-collision", change.changeId, collision);
  db.prepare("DELETE FROM decisions WHERE roam_key = ?").run(collision.roam_key);
}

function hasLocalEventFields(type: unknown): boolean {
  return type === "child_transcript" || type === "child_supervisor" || type === "chain_steps";
}

function writeWinner(db: Db, change: OrdinaryChange, meta: Meta, effects: ReplicaWriter, sessionHome: SessionHome, peer: MachineId | null): void {
  const descriptor = DESCRIPTORS[change.entity];
  const before = baseRow(db, descriptor, change.rowKey);
  if (change.op === "delete") {
    if (before) db.prepare(`DELETE FROM ${descriptor.table} WHERE ${descriptor.key} = ?`).run(change.rowKey);
    effects.winning(before, null, change);
    return;
  }
  clearDecisionCollision(db, change, meta.machine_id, sessionHome, peer);
  const body = change.body!;
  if (before) {
    const localEvent = change.entity === "run_events" && before.body.type === body.type && hasLocalEventFields(body.type);
    const columns = descriptor.columns.filter(column => column !== descriptor.key &&
      !(localEvent && (column === "tool" || column === "summary" || column === "payload")));
    const clearLocal = change.entity === "runs" && body.origin_machine !== meta.machine_id
      ? ", pid = NULL, host_pid = NULL, pid_start_time = NULL, intercom_session = NULL"
      : change.entity === "status_pull_requests" && before.body.generation !== body.generation
        ? ", title = NULL, state = NULL, last_attempt = NULL, rate_limited = 0" : "";
    db.prepare(`UPDATE ${descriptor.table} SET ${columns.map(column => `${column} = ?`).join(", ")}${clearLocal} WHERE ${descriptor.key} = ?`)
      .run(...columns.map(column => body[column]), change.rowKey);
  } else {
    const columns = descriptor.generatedKey ? descriptor.columns.filter(column => column !== descriptor.key) : descriptor.columns;
    db.prepare(`INSERT INTO ${descriptor.table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`)
      .run(...columns.map(column => body[column]));
  }
  const after = baseRow(db, descriptor, change.rowKey);
  if (!after) throw new Error("Roaming row was not written");
  effects.winning(before, { rowid: after.rowid }, change);
}

type ApplyOptions = {
  hubMachine: MachineId; effects: ReplicaEffects; now: number; sessionHome: SessionHome;
  /** The receiver's own global store, never a peer-supplied history. */
  homeHistoryDb?: () => Db;
};
export type ScopedAdmission = { receiver: ScopedPresentReceiver; assertCurrent: () => void };

function assertApplyOptions(options: ApplyOptions): void {
  if (!Number.isSafeInteger(options.now) || options.now < 0 || !isRoamUuid(options.hubMachine) ||
      typeof options.sessionHome !== "function" || typeof options.effects?.begin !== "function" || typeof options.effects?.committed !== "function") {
    throw new Error("Invalid roaming apply options");
  }
}

function assertAuthorAndClock(change: Change, sender: MachineId, options: ApplyOptions): void {
  if (change.entity === "session_homes" && !hubMayPublishHome(options.hubMachine, sender, change.clock.machine))
    throw new Error("Roaming home change did not originate on the hub");
  assertClockWithinSkew(change.clock.ms, options.now);
}

function checkBatchAuthor(change: Change, sender: MachineId, options: ApplyOptions, receivingOnHub: boolean): "relayed" | "home" | null {
  if (receivingOnHub) {
    const skip = sender === options.hubMachine ? (change.entity === "session_homes" ? "home" : null)
      : peerRowSkip(sender, change.clock.machine, change.entity);
    if (skip) return skip;
  }
  assertAuthorAndClock(change, sender, options);
  return null;
}

function prepareChangeLookup(db: Db) {
  return db.prepare(`SELECT seq, change_id, entity, row_key, op, hlc_ms, hlc_count, origin_machine, origin_stream,
    writer_session, writer_epoch, schema_version, coalesce(wire_json, body_json) AS portable_json
    FROM roam_changes WHERE change_id = ?`);
}

function prepareVersionLookup(db: Db) {
  return db.prepare(`SELECT v.change_id, v.hlc_ms, v.hlc_count, v.origin_machine, v.origin_stream, v.deleted, c.writer_session
    FROM roam_versions v LEFT JOIN roam_changes c ON c.change_id = v.change_id WHERE v.entity = ? AND v.row_key = ?`);
}

function assertScopedOwner(db: Db, change: OrdinaryChange, old: Version | undefined): void {
  const descriptor = DESCRIPTORS[change.entity];
  if (descriptor.sessionColumn === null) return;
  // In particular, a delete's incoming writer is not evidence about the target.
  const before = baseRow(db, descriptor, change.rowKey)?.body;
  if ((before && before[descriptor.sessionColumn] !== change.writerSession) ||
    (old && old.writer_session !== change.writerSession)) throw new Error("Scoped row ownership does not match the session");
  if (before && change.body && descriptor.immutable.some(column => before[column] !== change.body![column])) {
    throw new Error("Scoped immutable row ownership changed");
  }
}

type MergeMode = { kind: "normal"; mapping: boolean; skipped: RowSkipCounts; header: BatchHeader }
  | { kind: "scoped"; moving?: ValidatedScopedExchange["header"]["intent"]["expectedHome"] };

/** Shared row merger. The caller owns the transaction and its acknowledgment. */
function mergeChanges(db: Db, records: readonly RecordChange[], meta: Meta, options: ApplyOptions,
  sender: MachineId, peer: MachineId | null, mode: MergeMode): { changed: boolean; changedMemory: boolean } {
  db.prepare("UPDATE roam_meta SET importing = 1 WHERE id = 1").run();
  // A first scoped handoff can consist wholly of already-synced rows. The
  // receiver's old draft must not survive that handoff. Receipt replay never
  // re-enters the merger and cannot invalidate a subsequently issued lease.
  if (mode.kind === "scoped" && mode.moving) {
    const owner = frozenLedgerOwner(options.sessionHome(mode.moving.sessionId), mode.moving);
    db.prepare("UPDATE ledger_pending SET lease_id=NULL WHERE project=? AND session_id=? AND lease_id IS NOT NULL")
      .run(meta.store_key, owner.sessionId);
  }
  let local: Hlc = { ms: meta.hlc_ms, count: meta.hlc_count, machine: meta.machine_id, stream: meta.stream_id };
  let changed = false;
  let changedMemory = false;
  const writer = options.effects.begin(db);
  const findChange = prepareChangeLookup(db);
  const findVersion = prepareVersionLookup(db);
  const append = db.prepare(`INSERT INTO roam_changes
    (change_id, entity, row_key, op, hlc_ms, hlc_count, origin_machine, origin_stream, writer_session, writer_epoch, schema_version, body_json, wire_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`);
  const version = db.prepare(`INSERT INTO roam_versions
    (entity, row_key, change_id, hlc_ms, hlc_count, origin_machine, origin_stream, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(entity, row_key) DO UPDATE SET change_id = excluded.change_id, hlc_ms = excluded.hlc_ms,
    hlc_count = excluded.hlc_count, origin_machine = excluded.origin_machine, origin_stream = excluded.origin_stream, deleted = excluded.deleted`);
  // An exact replay already imported at handoff needs no new write authority.
  let replayMembership: ReturnType<Db["prepare"]> | undefined;
  function canReceiptPeerReplay(change: LedgerChange, home: ReplicationHome): boolean {
    if (!home || typeof home !== "object" || home.sessionId !== change.writerSession || !isRoamUuid(home.machineId) ||
        !Number.isSafeInteger(home.epoch) || home.epoch <= change.writerEpoch ||
        sender !== change.clock.machine ||
        !stableLedgerHome(home)) return false;
    replayMembership ??= db.prepare(`SELECT 1 FROM roam_sessions s JOIN roam_changes c ON c.writer_session=s.session_id
      WHERE c.change_id=? AND (c.wire_json IS NULL OR c.wire_json IS c.body_json) AND s.freeze_seq IS NULL
        AND ((s.state='retired' AND s.epoch<=? AND s.move_id IS NULL)
          OR (s.state='active' AND s.epoch=? AND ?=? AND (s.move_id IS NULL OR s.move_id IS ?)))`);
    return !!replayMembership.get(change.changeId, home.epoch, home.epoch, home.machineId, meta.machine_id, home.moveId);
  }
  type KnownHome = Extract<ReplicationHome, object>;
  const histories = new Map<string, { home: KnownHome; epochs: ReadonlySet<number> }>();
  function provedRunningEpoch(home: KnownHome, epoch: number): boolean {
    if (!options.homeHistoryDb) return false;
    const cached = histories.get(home.sessionId);
    if (cached && isDeepStrictEqual(cached.home, home)) return cached.epochs.has(epoch);
    const epochs = runningEpochsAtHome(options.homeHistoryDb(), options.hubMachine, home);
    histories.set(home.sessionId, { home, epochs });
    return epochs.has(epoch);
  }
  function rememberWriter(session: string, epoch: number | null): void {
    db.prepare(`INSERT INTO roam_sessions(session_id, epoch, state) VALUES (?, ?, 'retired')
      ON CONFLICT(session_id) DO NOTHING`).run(session, epoch);
  }
  for (const record of records) {
    const { seq: _sequence, ...change } = record;
    if (mode.kind === "scoped") assertAuthorAndClock(change, sender, options);
    const seen = findChange.get(change.changeId) as StoredChange | undefined;
    const match = seen && matchEnvelope(seen, change, options.hubMachine);
    let owner: ReturnType<typeof ledgerImportOwner> | undefined;
    let historyEpoch: number | undefined;
    if (isLedgerChange(change)) {
      const home = options.sessionHome(change.writerSession);
      if (mode.kind === "normal" && match === "exact" &&
          (home === null && sender === options.hubMachine && change.writerEpoch === 1 && db.prepare(`SELECT 1 FROM sessions s
            JOIN roam_sessions r ON r.session_id=s.id WHERE s.id=? AND s.parent_session_id IS NULL
              AND s.origin_machine=? AND r.epoch=1 AND r.state IN ('active','retired')`).get(change.writerSession, change.clock.machine) ||
            peer !== null && canReceiptPeerReplay(change, home))) continue;
      const current = home && typeof home === "object" ? home : undefined;
      const fromHomePeer = peer !== null && current?.machineId === peer && change.clock.machine === peer;
      // Undo can restore the source two epochs later; Stop advances it once.
      const restoredSource = fromHomePeer && (change.writerEpoch === current.epoch - 2 ||
        current.state === "stopped" && change.writerEpoch === current.epoch - 1);
      const hubHistory = sender === options.hubMachine && (meta.machine_id !== sender || (mode.kind === "normal" && mode.mapping));
      if (mode.kind === "normal" && current && stableLedgerHome(current) && current.sessionId === change.writerSession &&
          isRoamUuid(current.machineId) && Number.isSafeInteger(current.epoch) && change.writerEpoch < current.epoch &&
          (hubHistory || fromHomePeer && (current.moveId && restoredSource || provedRunningEpoch(current, change.writerEpoch)))) {
        // An older row may be a loser to a newer winner, but cannot replace it.
        owner = { sessionId: change.writerSession, epoch: change.writerEpoch };
        historyEpoch = current.epoch;
      } else if (mode.kind === "normal" && home === null && change.writerEpoch === 1 &&
          (sender === options.hubMachine || sender === change.clock.machine) && db.prepare(`SELECT 1 FROM sessions s
            JOIN roam_sessions r ON r.session_id=s.id WHERE s.id=? AND s.parent_session_id IS NULL
              AND s.origin_machine=? AND r.state='retired' AND r.epoch=1`).get(change.writerSession, change.clock.machine)) {
        // Like other session rows, a first-epoch writer may replicate before a
        // home is registered. Never infer a later move or override a local writer.
        owner = { sessionId: change.writerSession, epoch: change.writerEpoch };
      } else {
        const moving = mode.kind === "scoped" ? mode.moving :
          current?.state === "moving" && current.machineId === sender ? current : undefined;
        owner = ledgerImportOwner(change, home, sender, options.hubMachine, moving);
      }
    }
    if (seen) {
      if (match === "exact" || (match === "incoming-staged" && sender === options.hubMachine)) continue;
      if (match !== "stored-staged" || change.changeId.startsWith(MEMORY_REPLAY_PREFIX))
        throw new Error(`Roaming change ID ${change.changeId} has a different envelope`);
      // A scoped or ordinary export can supply the original before the replay
      // reaches us. Keep the historical envelope and append its correction.
      change.changeId = MEMORY_REPLAY_PREFIX + change.changeId;
      const replay = findChange.get(change.changeId) as StoredChange | undefined;
      if (replay) {
        if (matchEnvelope(replay, change, options.hubMachine) !== "exact")
          throw new Error(`Roaming change ID ${change.changeId} has a different envelope`);
        continue;
      }
    }
    const old = findVersion.get(change.entity, change.rowKey) as Version | undefined;
    if (isLedgerChange(change)) {
      if (!owner || !meta.store_key) throw new Error("Missing Ledger import authority");
      const order = old ? compareHlc(change.clock, asClock(old)) : 1;
      // A late loser can trail a winner from the new home, never the reverse.
      const maxPriorEpoch = order < 0 && historyEpoch !== undefined ? historyEpoch : owner.epoch;
      if (old) {
        const prior = findChange.get(old.change_id) as StoredChange | undefined;
        if (!prior || prior.entity !== change.entity || prior.row_key !== change.rowKey || prior.schema_version !== SCHEMA_VERSION ||
            prior.writer_session !== owner.sessionId || !prior.writer_epoch || prior.writer_epoch < 1 || prior.writer_epoch > maxPriorEpoch ||
            old.deleted !== (prior.op === "delete" ? 1 : 0) || compareHlc(asClock(old), asClock(prior)) !== 0) {
          throw new Error("Unproved Ledger version owner or identity");
        }
      }
      if (!order) throw new Error("Equal Ledger clocks conflict");
      rememberWriter(owner.sessionId, owner.epoch);
      local = observeHlc(local, change.clock, options.now);
      // Neither the candidate nor its version may prove its own identity.
      if (order > 0) applyLedgerWinner(db, change, meta.store_key, owner);
      else assertLedgerLoser(db, change, meta.store_key, maxPriorEpoch);
      appendChange(change, order > 0);
      continue;
    }
    if (mode.kind === "scoped") {
      if (peer !== null && peerRowSkip(peer, change.clock.machine, change.entity)) {
        throw new Error("Unproved relayed scoped row");
      }
      assertScopedOwner(db, change, old);
    }
    if (peer !== null && !authorizePeerChange(db, change, old, peer, options.hubMachine, options.sessionHome, mode.kind === "normal")) {
      if (mode.kind === "scoped") throw new Error("Scoped row lacks peer authority");
      recordUnresolved(db, mode.header, record, "unauthorized");
      mode.skipped.unauthorized++;
      continue;
    }
    if (change.entity === "session_homes") checkHome(db, change);
    if (change.writerSession !== null) rememberWriter(change.writerSession, change.writerEpoch);
    checkIdentity(db, change, old);
    const comparison = old ? compareHlc(change.clock, asClock(old)) : 1;
    let repair = false;
    if (old && comparison === 0) {
      const winner = sameMemoryVersion(change.entity, old.change_id, change.changeId)
        ? findChange.get(old.change_id) as StoredChange | undefined : undefined;
      const match = winner ? matchEnvelope({ ...winner, change_id: change.changeId }, change, options.hubMachine) : "different";
      if (match === "different") throw new Error(`Equal roaming clocks conflict for ${change.entity}/${change.rowKey}`);
      repair = match === "stored-staged";
    }
    // Normal pulls can receipt a redundant alias without republishing it.
    // Scoped receipts instead prove each received envelope on read-back.
    if (mode.kind === "normal" && meta.machine_id === options.hubMachine &&
        isMemoryReplay(change.entity, change.changeId) && comparison <= 0 && !repair) continue;
    if (change.entity === "session_homes" && old && comparison < 0) {
      const existing = baseRow(db, DESCRIPTORS.session_homes, change.rowKey);
      if (existing && (change.body!.epoch as number) > (existing.body.epoch as number)) {
        throw new Error(`Roaming home epoch conflicts with its clock for ${change.rowKey}`);
      }
    }
    local = observeHlc(local, change.clock, options.now);
    appendChange(change, comparison > 0 || repair);
  }
  function appendChange(change: Change, wins: boolean): void {
    append.run(change.changeId, change.entity, change.rowKey, change.op, change.clock.ms, change.clock.count,
      change.clock.machine, change.clock.stream, change.writerSession, change.writerEpoch, change.schema,
      change.body === null ? null : JSON.stringify(change.body));
    if (wins) {
      if (!isLedgerChange(change)) writeWinner(db, change, meta, writer, options.sessionHome, peer);
      version.run(change.entity, change.rowKey, change.changeId, change.clock.ms, change.clock.count,
        change.clock.machine, change.clock.stream, change.op === "delete" ? 1 : 0);
      changed = true;
      if (isMemoryEntity(change.entity)) changedMemory = true;
    }
  }
  db.prepare("UPDATE roam_meta SET importing = 0, hlc_ms = ?, hlc_count = ? WHERE id = 1").run(local.ms, local.count);
  return { changed, changedMemory };
}

type ReadBackOptions = Pick<ApplyOptions, "hubMachine" | "sessionHome"> & ScopedAdmission;
type ScopedInput = { exchange: ValidatedScopedExchange; options: ReadBackOptions };

function assertScopedAdmission(db: Db, { exchange, options }: ScopedInput): void {
  if (exchange.header.schema !== SCHEMA_VERSION) throw new Error("Unexpected scoped schema");
  const { hubMachine, cursor } = exchange.header.intent;
  const { sender, receiver } = cursor;
  const admitted = options.receiver;
  if (hubMachine !== options.hubMachine || (receiver.kind === "present" ? !isDeepStrictEqual(receiver, admitted) :
    receiver.machineId !== admitted.store.machineId || receiver.storeKey !== admitted.store.storeKey)) {
    throw new Error("Scoped receiver identity does not match admission");
  }
  assertImportStore(db, sender.storeKey);
  const current = readScopedCursor(db, sender, admitted);
  if (db.prepare("SELECT 1 FROM roam_cursors WHERE peer_machine = ? AND peer_stream = ?").get(FENCE_MACHINE, FENCE_STREAM)) {
    throw new MappingFenceError(sender.storeKey);
  }
  if (current.after < cursor.after) throw new CursorMismatchError();
  options.assertCurrent();
}

/** Prove committed state after scoped apply or normal sync, without relying on a receipt. */
export function assertScopedReadBack(db: Db, exchange: ValidatedScopedExchange, options: ReadBackOptions): void {
  readBack(db, { exchange, options });
}

function assertReadBackWriter(input: ScopedInput, change: LedgerChange): void {
  const { cursor, expectedHome } = input.exchange.header.intent;
  ledgerImportOwner(change, input.options.sessionHome(change.writerSession), cursor.sender.machineId, input.options.hubMachine, expectedHome);
}

function readBack(db: Db, input: ScopedInput): void {
  const { exchange, options } = input;
  const read = () => {
    assertScopedAdmission(db, input);
    proveCommittedScopedClosure(db, input.exchange);
    const findChange = prepareChangeLookup(db);
    const findVersion = prepareVersionLookup(db);
    const affected = new Map<string, RecordChange>();
    for (const record of exchange.records) {
      const { seq: _sequence, ...change } = record;
      if (isLedgerChange(change)) {
        assertReadBackWriter(input, change);
      }
      const seen = findChange.get(change.changeId) as StoredChange | undefined;
      const match = seen && matchEnvelope(seen, change, options.hubMachine);
      if (match !== "exact" && match !== "incoming-staged") {
        const id = MEMORY_REPLAY_PREFIX + change.changeId;
        const replay = match === "stored-staged" ? findChange.get(id) as StoredChange | undefined : undefined;
        if (!replay || matchEnvelope(replay, { ...change, changeId: id }, options.hubMachine) !== "exact")
          throw new Error("Scoped ledger envelope is not durable");
      }
      const key = `${record.entity}:${record.rowKey}`;
      const previous = affected.get(key);
      if (!previous || compareHlc(record.clock, previous.clock) > 0) affected.set(key, record);
    }
    for (const record of affected.values()) {
      const version = findVersion.get(record.entity, record.rowKey) as Version | undefined;
      if (!version) throw new Error("Missing winning scoped row version");
      if (!isLedgerEntity(record.entity)) assertScopedOwner(db, { ...record, entity: record.entity }, version);
      const row = findChange.get(version.change_id) as StoredChange | undefined;
      const winner = row && portableEnvelope(row, options.receiver.store.storeKey);
      const comparison = compareHlc(asClock(version), record.clock);
      if (!row || !winner || winner.entity !== record.entity || winner.rowKey !== record.rowKey ||
        version.deleted !== (winner.op === "delete" ? 1 : 0) || compareHlc(winner.clock, asClock(version)) !== 0 || comparison < 0) {
        throw new Error("Unproved winning scoped version");
      }
      if (comparison === 0 && winner.changeId !== record.changeId) {
        const { seq: _sequence, ...change } = record;
        if (isLedgerEntity(record.entity) || !sameMemoryVersion(record.entity, winner.changeId, record.changeId) ||
            matchEnvelope({ ...row, change_id: record.changeId }, change, options.hubMachine) === "different") {
          throw new Error("Unproved winning scoped version");
        }
      }
      if (isLedgerEntity(record.entity)) {
        if (winner.schema !== SCHEMA_VERSION || !isLedgerChange(winner) || winner.writerSession !== record.writerSession) throw new Error("Unproved Ledger scoped winner");
        assertReadBackWriter(input, winner);
        const current = baseRow(db, LEDGER_DESCRIPTORS[record.entity], record.rowKey)?.body ?? null;
        if (!isDeepStrictEqual(current, winner.body)) throw new Error("Ledger scoped projection or tombstone is not durable");
        continue;
      }
      const current = baseRow(db, DESCRIPTORS[record.entity], record.rowKey)?.body ?? null;
      if (isDeepStrictEqual(current, winner.body)) continue;
      // A portable rewrite may win without replacing a previously stored local
      // child body. Prove the retained fields against an earlier envelope.
      if (winner.entity === "run_events" && current && winner.body && current.type === winner.body.type && hasLocalEventFields(current.type) &&
          isDeepStrictEqual({ ...current, tool: winner.body.tool, summary: winner.body.summary, payload: winner.body.payload }, winner.body) &&
          db.prepare(`SELECT 1 FROM roam_changes WHERE entity='run_events' AND row_key=? AND op='put' AND seq<? AND json_valid(body_json)
            AND json_extract(body_json,'$.type')=? AND json_extract(body_json,'$.tool') IS ?
            AND json_extract(body_json,'$.summary') IS ? AND json_extract(body_json,'$.payload') IS ? LIMIT 1`)
            .get(winner.rowKey, winner.seq, current.type, current.tool, current.summary, current.payload)) continue;
      // A store can already hold its own local body when the frame relays its
      // portable envelope back to it. Only that same originating stream qualifies.
      if (winner.op === "put" && winner.clock.machine === options.receiver.store.machineId &&
        winner.clock.stream === options.receiver.store.stream) {
        const local = db.prepare("SELECT body_json FROM roam_changes WHERE change_id = ?").pluck().get(winner.changeId) as string | null;
        if (local && isDeepStrictEqual(current, JSON.parse(local))) continue;
      }
      throw new Error("Scoped winning projection or tombstone is not durable");
    }
    options.assertCurrent();
  };
  if (db.raw.inTransaction) read();
  else db.raw.transaction(read)();
}

export function applyScopedExchange(db: Db, exchange: ValidatedScopedExchange, options: ApplyOptions & ScopedAdmission): ScopedReceipt {
  return applyScoped(db, { exchange, options });
}

function applyScoped(db: Db, input: ScopedInput & { options: ApplyOptions & ScopedAdmission }): ScopedReceipt {
  const { exchange, options } = input;
  assertApplyOptions(options);
  if (db.raw.inTransaction) throw new Error("Cannot apply a scoped exchange inside an open transaction");
  const { intent, cut } = exchange.header;
  const { sender } = intent.cursor;
  const receipt: ScopedReceipt = { intent, receiver: options.receiver, cut, sha256: exchange.sha256 };
  const committed = db.raw.transaction(() => {
    assertScopedAdmission(db, input);
    const before = readScopedReceipt(db, intent.operationId);
    if (before) {
      if (!isDeepStrictEqual(before, receipt)) throw new Error("Conflicting scoped receipt for this operation");
      readBack(db, input);
      return before;
    }
    proveScopedPrefix(db, input.exchange);
    const meta = db.prepare("SELECT machine_id, stream_id, store_key, hlc_ms, hlc_count, importing, roamable, problem FROM roam_meta WHERE id = 1")
      .get() as Meta;
    const peer = meta.machine_id === options.hubMachine && sender.machineId !== options.hubMachine ? sender.machineId : null;
    mergeChanges(db, exchange.records, meta, options, sender.machineId, peer, { kind: "scoped", moving: intent.role === "worktree" ? intent.expectedHome : undefined });
    readBack(db, input);
    writeScopedReceipt(db, receipt);
    return receipt;
  }).immediate();
  // An effect can fail after commit. Replay validates the rows and repeats it.
  options.effects.committed(sender.storeKey);
  return committed;
}

/** Apply a snapshot validated against the transport's sender, and receipt it only after commit. */
export function applyBatch(db: Db, batch: ValidatedBatch, options: ApplyOptions): ApplyReceipt {
  return apply(db, batch, options, false);
}

/** Mapping may stage a merge into an unassigned target; only publication assigns its key. */
export function applyMappingBatch(db: Db, batch: ValidatedBatch, options: ApplyOptions): ApplyReceipt {
  return apply(db, batch, options, true);
}

function apply(db: Db, batch: ValidatedBatch, options: ApplyOptions, unassignedTarget: boolean): ApplyReceipt {
  const started = performance.now();
  assertApplyOptions(options);
  if (db.raw.inTransaction) throw new Error("Cannot apply a roaming batch inside an open transaction");
  const changes = readChanges(batch);
  if (batch.header.count === 0) throw new Error("Empty roaming batches are not imported");
  const outcome = applyRecords(db, batch, changes, options, unassignedTarget);
  notifyApply(outcome, batch.header, options);
  return applyReceipt(batch, outcome.kind === "replay" ? null : performance.now() - started);
}

type IncomingBatch = Pick<BatchArtifact, "header" | "sha256">;
type ApplyBulkOptions = ApplyOptions & {
  maxRows: number; beforeApply?: () => void | Promise<void>;
  withWindow?<T>(merge: () => T): T;
};
const bulkProgress = "bulk-apply";
const bulkKey = ({ senderMachine, senderStream }: BatchHeader) => JSON.stringify([senderMachine, senderStream]);

function bulkIdentity({ header, sha256 }: IncomingBatch, rawSha256: string) {
  return { batchId: header.batchId, after: header.after, through: header.through, sha256, rawSha256 };
}
function resumeThrough(db: Db, batch: IncomingBatch, rawSha256?: string): number {
  const progress = readLocal<ReturnType<typeof bulkIdentity> & { appliedThrough: number }>(db, bulkProgress, bulkKey(batch.header));
  if (progress === undefined || progress.after !== batch.header.after || progress.batchId !== batch.header.batchId) return batch.header.after;
  const { appliedThrough, ...identity } = progress;
  if (rawSha256 === undefined || !isDeepStrictEqual(identity, bulkIdentity(batch, rawSha256)) || !Number.isSafeInteger(appliedThrough) ||
      appliedThrough <= batch.header.after || appliedThrough >= batch.header.through) throw new CursorMismatchError();
  return appliedThrough;
}
function replayReceipt(db: Db, batch: IncomingBatch): boolean {
  const { header, sha256 } = batch;
  const receipt = db.prepare("SELECT peer_stream, after_seq, through_seq, sha256 FROM roam_receipts WHERE peer_machine = ? AND batch_id = ?")
    .get(header.senderMachine, header.batchId) as { peer_stream: string; after_seq: number; through_seq: number; sha256: string } | undefined;
  if (!receipt) return false;
  if (receipt.peer_stream !== header.senderStream || receipt.after_seq !== header.after || receipt.through_seq !== header.through || receipt.sha256 !== sha256) {
    throw new Error("Roaming batch receipt conflicts with this digest or range");
  }
  return true;
}
function relayLookup(db: Db) { return db.prepare("SELECT origin_machine, entity FROM roam_changes WHERE change_id = ?"); }
function proveRelayedRecord(lookup: ReturnType<typeof relayLookup>, peer: MachineId, id: string): void {
  const source = lookup.get(id) as { origin_machine: MachineId; entity: StoredRecord["entity"] } | undefined;
  if (!source) throw new MissingRelayProofError();
  if (peerRowSkip(peer, source.origin_machine, source.entity) !== "relayed") throw new Error("Unproved relayed roaming row: change belongs to the sender");
}
function applyReceipt({ header, sha256 }: IncomingBatch, applyMs: number | null): ApplyReceipt {
  return { batchId: header.batchId, stream: header.senderStream, through: header.through, sha256, applyMs };
}

function assertWithheldAllowed(db: Db, header: BatchHeader, options: ApplyOptions): void {
  const joined = readLocal<{ id?: unknown; join?: { storeKey?: unknown; sourceMachine?: unknown; stream?: unknown } }>(db, "unplanned-join", header.storeKey);
  const meta = db.prepare("SELECT machine_id,stream_id FROM roam_meta WHERE id=1").get() as { machine_id: string; stream_id: string } | undefined;
  if (storeScope(header.storeKey) !== "worktree" || !meta) throw new Error("Withheld roaming record is not allowed in this store");
  if (joined && typeof joined.id === "string" && joined.id && joined.join?.storeKey === header.storeKey &&
      joined.join.sourceMachine === options.hubMachine && header.senderMachine === options.hubMachine &&
      joined.join.stream === header.senderStream && meta.machine_id !== options.hubMachine) return;
  // Box-born stores filter on the way to the hub. The hub's committed pair,
  // reservation and physical landing must all name this exact sender stream.
  if (meta.machine_id === options.hubMachine && header.senderMachine !== options.hubMachine && options.homeHistoryDb) {
    const global = options.homeHistoryDb(), name = JSON.stringify([header.senderMachine, header.storeKey]);
    const identity = global.prepare("SELECT machine_id,store_key FROM roam_meta WHERE id=1").get() as { machine_id: string; store_key: string } | undefined;
    const admission = readLocal<{ peer: string; key: StoreKey; hub: string; hubStream: string; hubInstance: string; operationId: string;
      birth: { root: string; stream: string; instance: string } }>(global, "box-birth-admission", name);
    const pair = readLocal<{ stream: string; receiver?: { stream: string; instance: string }; sessions?: Record<string, { rows: number; ledger: number }> }>(global, "unplanned-pair", name);
    const operation = readLocal<{ id: string }>(global, "unplanned-join-operation", name);
    if (identity?.machine_id === options.hubMachine && identity.store_key === "global" && admission && pair &&
        admission.peer === header.senderMachine && admission.key === header.storeKey && admission.hub === options.hubMachine &&
        admission.hubStream === meta.stream_id && admission.hubInstance === scopedFileIdentity(db.raw.name).instance &&
        admission.birth?.stream === header.senderStream && operation?.id === admission.operationId &&
        pair.stream === meta.stream_id && pair.receiver?.stream === header.senderStream &&
        pair.receiver.instance === admission.birth.instance &&
        isDeepStrictEqual(pair.sessions?.[admission.birth.root], { rows: 0, ledger: 0 })) return;
  }
  throw new Error("Withheld roaming record is not allowed in this store");
}

function replayEvidence(db: Db, header: BatchHeader, options: ApplyOptions): (row: BatchRecord) => void {
  const changes = prepareChangeLookup(db);
  const relays = relayLookup(db);
  let checkedWithheld = false;
  return row => {
    if ("withheld" in row) {
      if (!checkedWithheld) { assertWithheldAllowed(db, header, options); checkedWithheld = true; }
      return;
    }
    if (assertRecordedGap(db, header, row)) return;
    if ("relayedChangeId" in row) {
      proveRelayedRecord(relays, header.senderMachine, row.relayedChangeId);
      return;
    }
    const { seq: _seq, ...change } = row;
    let found = changes.get(change.changeId) as StoredChange | undefined;
    let candidate = change;
    if (!found && isMemoryReplay(change.entity, change.changeId)) {
      const originalId = change.changeId.slice(MEMORY_REPLAY_PREFIX.length);
      found = changes.get(originalId) as StoredChange | undefined;
      candidate = { ...change, changeId: originalId };
    }
    if (!found || matchEnvelope(found, candidate, options.hubMachine) === "different") {
      throw new Error("Missing gap or applied evidence for replayed roaming row");
    }
  };
}

/** A retry validates the same file, then starts after the last committed merge transaction. */
export async function applyBulkBatch(db: Db, artifact: Pick<BatchArtifact, "header" | "sha256">, raw: RawBulkFile, options: ApplyBulkOptions): Promise<ApplyReceipt> {
  const started = performance.now();
  assertApplyOptions(options);
  if (db.raw.inTransaction) throw new Error("Cannot apply a roaming batch inside an open transaction");
  // Bulk input is not a frozen ValidatedBatch. Keep the validated header
  // private across the asynchronous scan and all window callbacks.
  assertBatchHeader(artifact.header);
  const header = { ...artifact.header };
  const batch = { header, sha256: artifact.sha256 };
  if (header.count === 0 || header.count > HARD_BULK_ROWS || !Number.isSafeInteger(raw.byteLength) ||
      raw.byteLength < 1 || raw.byteLength > HARD_BULK_BYTES || !/^[a-f0-9]{64}$/.test(raw.sha256) ||
      !Number.isSafeInteger(options.maxRows) || options.maxRows < 1 || options.maxRows > HARD_BULK_APPLY_ROWS) {
    throw new Error("Invalid roaming bulk import limits");
  }
  const identity = db.prepare("SELECT machine_id, store_key FROM roam_meta WHERE id=1").get() as Pick<Meta, "machine_id" | "store_key"> | undefined;
  if (!identity || identity.store_key !== header.storeKey) throw new Error("Roaming destination store does not match this batch");
  const receivingOnHub = identity.machine_id === options.hubMachine;
  const peerToHub = receivingOnHub && header.senderMachine !== options.hubMachine;
  let relaySource: ReturnType<typeof relayLookup> | undefined;
  let checkedWithheld = false;
  const fd = openPrivateBatch(raw.file, raw.byteLength);
  try {
    const windows = await scanBulkFile(fd, raw, header, { storeKey: header.storeKey, senderMachine: header.senderMachine,
      senderStream: header.senderStream, now: options.now, peerToHub }, options.maxRows, record => {
      if ("withheld" in record) {
        if (!checkedWithheld) { assertWithheldAllowed(db, header, options); checkedWithheld = true; }
      } else if ("relayedChangeId" in record) {
        proveRelayedRecord(relaySource ??= relayLookup(db), header.senderMachine, record.relayedChangeId);
      } else {
        try { checkBatchAuthor(record, header.senderMachine, options, receivingOnHub); }
        catch (error) {
          if (error instanceof FutureRoamingClockError) throw error;
          throw new InvalidBulkPayload(error instanceof Error ? error.message : "Invalid roaming bulk record authority", { cause: error });
        }
      }
    });
    const readCheckpoint = db.raw.transaction(() => {
      assertImportStore(db, header.storeKey);
      const replay = replayReceipt(db, batch);
      const through = replay ? header.through : resumeThrough(db, batch, raw.sha256);
      if (through > header.after) {
        const checkEvidence = replayEvidence(db, header, options);
        for (const window of windows) {
          for (const row of readBulkWindow(fd, window, header.storeKey)) {
            if (row.seq <= through) checkEvidence(row);
          }
          if (window.through >= through) break;
        }
      }
      return replay ? null : through;
    });
    const through = readCheckpoint();
    if (through === null) return applyReceipt(batch, null);
    for (const window of windows) {
      if (window.through <= through) continue;
      const changes = readBulkWindow(fd, window, header.storeKey);
      await options.beforeApply?.();
      const merge = () => applyRecords(db, batch, changes, options, false, raw.sha256);
      const outcome = options.withWindow ? options.withWindow(merge) : merge();
      // The window can release the receiver after commit but before we
      // acknowledge a replay or send the post-commit notification.
      assertImportStore(db, header.storeKey);
      if (outcome.kind === "replay") {
        if (readCheckpoint() !== null) throw new Error("Roaming bulk receipt disappeared");
        return applyReceipt(batch, null);
      }
      notifyApply(outcome, header, options);
      if (window.through !== header.through) await setImmediate();
    }
    if (readCheckpoint() !== null) throw new Error("Roaming bulk apply did not commit its receipt");
    return applyReceipt(batch, performance.now() - started);
  } finally { closeSync(fd); }
}

function applyRecords(db: Db, batch: IncomingBatch, changes: readonly BatchRecord[], options: ApplyOptions,
  unassignedTarget: boolean, rawSha256?: string) {
  const header = batch.header;
  return db.raw.transaction(() => {
    const meta = db.prepare("SELECT machine_id, stream_id, store_key, hlc_ms, hlc_count, importing, roamable, problem FROM roam_meta WHERE id = 1")
      .get() as Meta | undefined;
    if (!meta || (meta.store_key !== header.storeKey && !(unassignedTarget && meta.store_key === null)))
      throw new Error("Roaming destination store does not match this batch");
    if (!isRoamUuid(meta.machine_id) || !isRoamUuid(meta.stream_id)) {
      throw new Error("Invalid Ledger receiver identity");
    }
    if (db.pragma("user_version") !== SCHEMA_VERSION) throw new Error(`Expected a schema ${SCHEMA_VERSION} store`);
    if (changes.some(change => "withheld" in change)) assertWithheldAllowed(db, header, options);
    if (replayReceipt(db, batch)) {
      const checkEvidence = replayEvidence(db, header, options);
      for (const row of changes) checkEvidence(row);
      return { kind: "replay" as const };
    }
    assertImportStore(db, header.storeKey);
    if (db.prepare("SELECT 1 FROM roam_cursors WHERE peer_machine = ? AND peer_stream = ?").get(FENCE_MACHINE, FENCE_STREAM)) {
      throw new MappingFenceError(header.storeKey);
    }
    if (meta.roamable !== 1 || meta.problem !== null || meta.importing !== 0) throw new Error("Roaming destination store is not ready for this batch");
    const receivingOnHub = !unassignedTarget && meta.machine_id === options.hubMachine;
    const peer = receivingOnHub && header.senderMachine !== options.hubMachine ? header.senderMachine : null;
    const cursor = db.prepare("SELECT last_seq FROM roam_cursors WHERE peer_machine = ? AND peer_stream = ?")
      .get(header.senderMachine, header.senderStream) as { last_seq: number } | undefined;
    if ((cursor?.last_seq ?? 0) !== header.after) throw new CursorMismatchError();
    const resume = resumeThrough(db, batch, rawSha256);
    const through = changes.at(-1)!.seq;
    if (through <= resume) return { kind: "checkpoint" as const };
    if (changes[0].seq > resume + 1 || through > header.through) throw new CursorMismatchError();
    const skipped: RowSkipCounts = { relayed: 0, home: 0, unauthorized: 0 };
    let relaySource: ReturnType<typeof relayLookup> | undefined;
    let relayChanges: ReturnType<typeof prepareChangeLookup> | undefined;
    const applicable: RecordChange[] = [];
    for (const change of changes) {
      if (change.seq <= resume) continue;
      if ("withheld" in change) continue;
      if ("relayedChangeId" in change) {
        if (peer === null) throw new Error("Unexpected relayed roaming record");
        proveRelayedRecord(relaySource ??= relayLookup(db), peer, change.relayedChangeId);
        skipped.relayed++;
        continue;
      }
      const skip = checkBatchAuthor(change, header.senderMachine, options, receivingOnHub);
      if (skip) {
        const { seq: _seq, ...envelope } = change;
        const local = (relayChanges ??= prepareChangeLookup(db)).get(change.changeId) as StoredChange | undefined;
        const exact = !!local && matchEnvelope(local, envelope, options.hubMachine) === "exact";
        if (isLedgerEntity(change.entity) && !exact) throw new Error("Unproved relayed Ledger change");
        if (!exact) recordUnresolved(db, header, change, skip);
        skipped[skip]++;
        continue;
      }
      applicable.push(change);
    }
    // A mapping stages into an unassigned store. Bind its key only inside
    // this transaction for the project guards; publication remains separate.
    const staging = meta.store_key === null;
    if (staging) {
      db.prepare("UPDATE roam_meta SET store_key=? WHERE id=1").run(header.storeKey);
      meta.store_key = header.storeKey;
    }
    const { changed, changedMemory } = mergeChanges(db, applicable, meta, options, header.senderMachine, peer,
      { kind: "normal", mapping: unassignedTarget, skipped, header });
    if (staging) db.prepare("UPDATE roam_meta SET store_key=NULL WHERE id=1").run();
    if (rawSha256 !== undefined && through < header.through) {
      writeLocal(db, bulkProgress, bulkKey(header), { ...bulkIdentity(batch, rawSha256), appliedThrough: through });
    } else {
      // An ordinary batch can replace an abandoned bulk artifact at the same cursor.
      writeLocal(db, bulkProgress, bulkKey(header), undefined);
      db.prepare(`INSERT INTO roam_cursors(peer_machine, peer_stream, last_seq) VALUES (?, ?, ?)
        ON CONFLICT(peer_machine, peer_stream) DO UPDATE SET last_seq = excluded.last_seq`)
        .run(header.senderMachine, header.senderStream, header.through);
      db.prepare("INSERT INTO roam_receipts(peer_machine, batch_id, peer_stream, after_seq, through_seq, sha256, applied_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(header.senderMachine, header.batchId, header.senderStream, header.after, header.through, batch.sha256, options.now);
    }
    if (peer !== null && (skipped.relayed || skipped.home || skipped.unauthorized)) {
      try {
        db.raw.transaction(() => {
          const previous = readPeerRowSkips(db).get(peer);
          writeLocal(db, PEER_ROW_SKIPS, peer, previous ? addRowSkips(previous, skipped) : skipped);
        })();
      } catch { /* The diagnostic savepoint must not block synchronization. */ }
    }
    const table = header.storeKey === "global" ? "global_memory" : header.storeKey.startsWith("repo:") ? "memory" : null;
    const memoryChars = changedMemory && table
      ? (db.prepare(`SELECT coalesce(sum(length(content)), 0) AS total FROM ${table} WHERE status = 'active'`).get() as { total: number }).total : null;
    return { kind: "applied" as const, changed, memoryChars, skipped };
  }).immediate();
}

function notifyApply(outcome: ReturnType<typeof applyRecords>, header: BatchHeader, options: ApplyOptions): void {
  if (outcome.kind === "applied") {
    const { relayed, home, unauthorized } = outcome.skipped;
    if (relayed || home || unauthorized) {
      try { console.warn(`Roaming skipped rows from ${header.senderMachine}: relayed=${relayed}, home=${home}, unauthorized=${unauthorized}`); }
      catch { /* Diagnostics cannot change a committed result. */ }
    }
    if (outcome.changed) {
      try { options.effects.committed(header.storeKey); }
      catch (error) { try { console.error("Post-commit roaming effect failed", error); } catch { /* diagnostic is best effort */ } }
    }
    if (outcome.memoryChars !== null && outcome.memoryChars > DEFAULT_MEMORY_CHAR_CAP) {
      try { console.warn(`Roaming memory exceeds the default active character cap (${outcome.memoryChars} of ${DEFAULT_MEMORY_CHAR_CAP}) in ${header.storeKey}`); }
      catch { /* diagnostic is best effort */ }
    }
  }
}
