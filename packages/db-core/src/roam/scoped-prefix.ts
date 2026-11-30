import { createHash } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import type { Db } from "../db";
import { assertRecordChange, isRoamUuid, normalizeHomeProjection, parseRoamJson, storeScope } from "./codec";
import { compareHlc } from "./hlc";
import type { ValidatedScopedExchange } from "./scoped-codec";
import type { ScopedCursor, ScopedParent, ScopedPresentReceiver, ScopedStream } from "./scoped-types";
import type { Entity, JsonObject, RecordChange } from "./types";

function snapshot<T>(db: Db, read: () => T): T {
  return db.raw.inTransaction ? read() : db.raw.transaction(read)();
}

export function readScopedStoreIdentity(db: Db): ScopedPresentReceiver {
  return snapshot(db, () => {
    if (!db.raw.name || db.raw.name === ":memory:" || db.pragma("user_version") !== 14) throw new Error("Scoped exchange requires a file-backed schema 14 store");
    const meta = db.prepare(`SELECT machine_id AS machineId, stream_id AS stream, store_key AS storeKey,
      roamable, importing, problem FROM roam_meta WHERE id = 1`).get() as
      (ScopedStream & { roamable: number; importing: number; problem: string | null }) | undefined;
    if (!meta || meta.roamable !== 1 || meta.problem !== null || meta.importing !== 0 || !isRoamUuid(meta.machineId) || !isRoamUuid(meta.stream)) {
      throw new Error("Scoped store is not ready");
    }
    const { machineId, stream, storeKey } = meta;
    storeScope(storeKey);
    const file = realpathSync(db.raw.name);
    const stat = statSync(file, { bigint: true });
    if (!stat.isFile()) throw new Error("Scoped store is not a file");
    const fields = [file, String(stat.dev), String(stat.ino)];
    if (stat.birthtimeNs !== 0n) fields.push(String(stat.birthtimeNs));
    const instance = createHash("sha256").update(JSON.stringify(fields)).digest("hex");
    return { kind: "present", store: { machineId, stream, storeKey }, instance };
  });
}

export function readScopedCursor(db: Db, sender: ScopedStream, receiver: ScopedPresentReceiver): ScopedCursor {
  return snapshot(db, () => {
    if (!isRoamUuid(sender.machineId) || !isRoamUuid(sender.stream) || sender.storeKey !== receiver.store.storeKey ||
      !isDeepStrictEqual(readScopedStoreIdentity(db), receiver)) throw new Error("Scoped cursor store identity changed");
    const row = db.prepare("SELECT last_seq FROM roam_cursors WHERE peer_machine = ? AND peer_stream = ?")
      .get(sender.machineId, sender.stream) as { last_seq: number } | undefined;
    const after = row?.last_seq ?? 0;
    if (!Number.isSafeInteger(after) || after < 0) throw new Error("Invalid scoped cursor position");
    return { sender, receiver, after };
  });
}

export interface ScopedLedgerRow {
  seq: number; change_id: string; entity: Entity; row_key: string; op: "put" | "delete";
  hlc_ms: number; hlc_count: number; origin_machine: string; origin_stream: string;
  writer_session: string | null; writer_epoch: number | null; schema_version: number;
  portable_json: string | null;
}

export function portableEnvelope(row: ScopedLedgerRow): RecordChange {
  let body: JsonObject | null;
  try { body = row.portable_json === null ? null : parseRoamJson(row.portable_json) as JsonObject; }
  catch { throw new Error("Invalid roaming row JSON"); }
  return {
    seq: row.seq, changeId: row.change_id, entity: row.entity, rowKey: row.row_key, op: row.op,
    clock: { ms: row.hlc_ms, count: row.hlc_count, machine: row.origin_machine, stream: row.origin_stream },
    writerSession: row.writer_session, writerEpoch: row.writer_epoch, schema: row.schema_version as 14,
    body: row.entity === "session_homes" && body !== null ? normalizeHomeProjection(body) : body,
  };
}

export function canonicalScopedJson(value: unknown): string {
  return JSON.stringify(value, (_key, item) => item && typeof item === "object" && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
}

function canonicalEnvelope({ seq: _localSequence, ...change }: RecordChange): string {
  if (change.entity === "session_homes" && change.body !== null) change.body = normalizeHomeProjection(change.body);
  return canonicalScopedJson(change);
}

export function scopedChangeDigest(record: RecordChange): string {
  return createHash("sha256").update(canonicalEnvelope(record)).digest("hex");
}

export function scopedHomeDigest(records: Iterable<RecordChange>): { count: number; sha256: string } {
  const hash = createHash("sha256");
  let count = 0;
  for (const record of records) {
    hash.update(canonicalEnvelope(record)).update("\n");
    count++;
  }
  return { count, sha256: hash.digest("hex") };
}

export function scopedParentRun(record: RecordChange): string | null {
  const column = record.entity === "run_events" ? "run_id" : record.entity === "runs" ? "parent_run_id" : null;
  const value = column && record.body?.[column];
  return typeof value === "string" ? value : null;
}

/** A put followed by a winning delete in the same delta does not require a live parent. */
export function scopedRunRoots(records: readonly RecordChange[]): Set<string> {
  const selected = new Map<string, RecordChange>();
  for (const record of records) {
    if (record.entity !== "runs" && record.entity !== "run_events") continue;
    const key = `${record.entity}:${record.rowKey}`;
    const earlier = selected.get(key);
    if (!earlier || compareHlc(record.clock, earlier.clock) > 0) selected.set(key, record);
  }
  const runs = new Set<string>();
  for (const selectedPut of selected.values()) {
    const parent = scopedParentRun(selectedPut);
    if (parent !== null) runs.add(parent);
  }
  return runs;
}

const ledgerColumns = `seq, change_id, entity, row_key, op, hlc_ms, hlc_count, origin_machine, origin_stream,
  writer_session, writer_epoch, schema_version, coalesce(wire_json, body_json) AS portable_json`;

function proveScopedHomes(db: Db, exchange: ValidatedScopedExchange, committed: boolean): void {
  const { intent, prefix: { home } } = exchange.header;
  if (!home) return;
  const chain = db.prepare(`SELECT ${ledgerColumns} FROM roam_changes
    WHERE entity = 'session_homes' AND row_key = ? AND origin_machine = ? ORDER BY seq LIMIT ? OFFSET ?`);
  const { sessionId, hubMachine } = intent;
  const prefix = chain.iterate(sessionId, hubMachine, home.count, 0) as IterableIterator<ScopedLedgerRow>;
  let lastPrefix: RecordChange | undefined;
  const actual = scopedHomeDigest((function* () {
    for (const row of prefix) {
      lastPrefix = portableEnvelope(row);
      yield lastPrefix;
    }
  })());
  if (!isDeepStrictEqual(actual, home)) throw new Error("Scoped home prefix does not match stored history");
  const suffix = exchange.records.filter(record => record.entity === "session_homes");
  const seen = chain.all(sessionId, hubMachine, suffix.length + 1, home.count) as ScopedLedgerRow[];
  if (seen.length > suffix.length || (committed && seen.length !== suffix.length) ||
    seen.some((row, i) => scopedChangeDigest(portableEnvelope(row)) !== scopedChangeDigest(suffix[i]))) {
    throw new Error("Scoped home suffix does not match stored history");
  }
  if (committed) {
    const { machineId, epoch, moveId, updatedAt, state, destination } = intent.expectedHome;
    const expected = { session_id: sessionId, machine_id: machineId, epoch, move_id: moveId, updated_at: updatedAt, state, destination };
    const current = db.prepare(`SELECT session_id, machine_id, epoch, move_id, updated_at, state, destination
      FROM session_homes WHERE session_id = ?`).get(sessionId);
    const last = suffix.at(-1) ?? lastPrefix;
    if (!isDeepStrictEqual(last?.body, expected) || !isDeepStrictEqual(current, expected)) {
      throw new Error("Scoped expected home is not the exact durable home");
    }
  }
}

function proveScopedParents(db: Db, exchange: ValidatedScopedExchange, committed: boolean): void {
  const { intent, prefix } = exchange.header;
  if (intent.role !== "worktree") return;
  const { sessionId, cursor: { sender } } = intent;
  const parents = new Map(prefix.parents.map(parent => [`${parent.entity}:${parent.rowKey}`, parent]));
  const delta = new Map(exchange.records.map(record => [record.changeId, record]));
  const findChange = db.prepare(`SELECT ${ledgerColumns} FROM roam_changes WHERE change_id = ?`);
  const findSession = db.prepare(`SELECT s.id AS session_id, s.origin_machine, NULL AS parent_run_id FROM sessions s
    JOIN roam_versions v ON v.entity = 'sessions' AND v.row_key = s.id AND v.deleted = 0 WHERE s.id = ?`);
  const findRun = db.prepare(`SELECT r.session_id, r.origin_machine, r.parent_run_id FROM runs r
    JOIN roam_versions v ON v.entity = 'runs' AND v.row_key = r.id AND v.deleted = 0 WHERE r.id = ?`);
  const prove = (entity: ScopedParent["entity"], rowKey: string): string | null => {
    const key = `${entity}:${rowKey}`;
    const parent = parents.get(key);
    if (!parent) throw new Error("Missing required scoped parent proof");
    parents.delete(key);
    const mustBeStored = parent.evidence === "prefix" || committed;
    const stored = mustBeStored ? findChange.get(parent.changeId) as ScopedLedgerRow | undefined : undefined;
    const record = mustBeStored ? stored && portableEnvelope(stored) : delta.get(parent.changeId);
    if (!record || record.entity !== entity || record.rowKey !== rowKey || record.op !== "put" ||
      record.writerSession !== sessionId || record.body?.origin_machine !== parent.originMachine || scopedChangeDigest(record) !== parent.sha256) {
      throw new Error("Scoped parent envelope does not match proof");
    }
    if (stored) assertRecordChange(record, sender.storeKey);
    const ancestor = scopedParentRun(record);
    if (mustBeStored) {
      const live = (entity === "sessions" ? findSession : findRun).get(rowKey) as
        { session_id: string; origin_machine: string; parent_run_id: string | null } | undefined;
      if (live?.session_id !== sessionId || live.origin_machine !== parent.originMachine || live.parent_run_id !== ancestor) {
        throw new Error("Scoped parent is not live with the proved identity");
      }
    }
    return ancestor;
  };
  prove("sessions", sessionId);
  const runs = scopedRunRoots(exchange.records);
  for (const id of runs) {
    const ancestor = prove("runs", id);
    if (ancestor !== null) runs.add(ancestor);
  }
  if (parents.size !== 0) throw new Error("Unexpected scoped parent proof");
}

export function proveScopedPrefix(db: Db, exchange: ValidatedScopedExchange): void {
  proveScopedHomes(db, exchange, false);
  proveScopedParents(db, exchange, false);
}

export function proveCommittedScopedClosure(db: Db, exchange: ValidatedScopedExchange): void {
  proveScopedHomes(db, exchange, true);
  proveScopedParents(db, exchange, true);
}
