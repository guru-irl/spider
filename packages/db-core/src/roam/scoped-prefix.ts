import { createHash } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import type { Db } from "../db";
import { isRoamUuid, normalizeHomeProjection, parseRoamJson, storeScope } from "./codec";
import { compareHlc } from "./hlc";
import type { ScopedCursor, ScopedPresentReceiver, ScopedStream } from "./scoped-types";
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
    const instance = createHash("sha256").update(JSON.stringify([file, String(stat.dev), String(stat.ino)])).digest("hex");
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
  return column ? record.body?.[column] as string | null ?? null : null;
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
