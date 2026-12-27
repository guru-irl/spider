import { SCHEMA_VERSION } from "../schema-version";
import { createHash } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import type { Db } from "../db";
import { assertStoredRecord, isRoamUuid, normalizeHomeProjection, parseRoamJson, storeScope } from "./codec";
import { compareHlc } from "./hlc";
import { readUpgrade } from "./upgrade-state";
import type { ValidatedScopedExchange } from "./scoped-codec";
import type { ScopedCursor, ScopedParent, ScopedPresentReceiver, ScopedStream } from "./scoped-types";
import type { JsonObject, RecordChange, StoredRecord, StoreKey } from "./types";


function snapshot<T>(db: Db, read: () => T): T {
  return db.raw.inTransaction ? read() : db.raw.transaction(read)();
}

export function scopedFileIdentity(name: string): { path: string; dev: string; ino: string; birthtimeNs: string | null; instance: string } {
  const path = realpathSync(name);
  const stat = statSync(path, { bigint: true });
  if (!stat.isFile()) throw new Error("Scoped store is not a file");
  const dev = String(stat.dev), ino = String(stat.ino);
  const birthtimeNs = stat.birthtimeNs === 0n ? null : String(stat.birthtimeNs);
  const fields = [path, dev, ino];
  if (birthtimeNs !== null) fields.push(birthtimeNs);
  const instance = createHash("sha256").update(JSON.stringify(fields)).digest("hex");
  return { path, dev, ino, birthtimeNs, instance };
}

function deviceMajor(dev: bigint, platform: string): bigint | null {
  return platform === "darwin" ? dev & ~0xffffffn : platform === "linux" ? dev & 0xfffff000000fff00n : null;
}

export function possibleDeviceRenumber(previous: string, current: string, platform: string = process.platform): boolean {
  if (!/^(0|[1-9][0-9]*)$/.test(previous) || !/^(0|[1-9][0-9]*)$/.test(current)) return false;
  const old = BigInt(previous), now = BigInt(current), major = deviceMajor(now, platform);
  return major !== null && deviceMajor(old, platform) === major && (old & ~major) < 256n;
}

export function matchingSavedFileIdentity(file: ReturnType<typeof scopedFileIdentity>, saved: string,
  platform: string = process.platform): ReturnType<typeof scopedFileIdentity> | undefined {
  if (file.instance === saved) return file;
  if (file.birthtimeNs === null || !/^[0-9a-f]{64}$/.test(saved) || !/^(0|[1-9][0-9]*)$/.test(file.dev)) return;
  const major = deviceMajor(BigInt(file.dev), platform);
  if (major === null) return;
  // a block-level copy of the whole volume can't be told apart, before or after this change
  for (let minor = 0n; minor < 256n; minor++) {
    const previous = String(major | minor);
    const instance = createHash("sha256").update(JSON.stringify([file.path, previous, file.ino, file.birthtimeNs])).digest("hex");
    if (instance === saved) return { ...file, dev: previous, instance };
  }
}

/** Compare a saved inode across publication's temporary-to-final rename. */
export function samePublishedFile(previous: ReturnType<typeof scopedFileIdentity>, current: ReturnType<typeof scopedFileIdentity>): boolean {
  if (previous.ino !== current.ino || previous.birthtimeNs !== current.birthtimeNs) return false;
  if (previous.dev === current.dev) return true;
  if (previous.birthtimeNs === null) return false;
  const saved = matchingSavedFileIdentity({ ...current, path: previous.path, instance: "" }, previous.instance);
  return saved?.dev === previous.dev;
}

function savedFileIdentity(db: Db, file: ReturnType<typeof scopedFileIdentity>): ReturnType<typeof scopedFileIdentity> | undefined {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='roam_ledger_upgrade'").get()) return;
  if (!db.prepare("SELECT 1 FROM main.roam_ledger_upgrade WHERE k=?").get('["store"]')) return;
  const proof = readUpgrade(db), saved = matchingSavedFileIdentity(file, proof.instance);
  if (!saved) return;
  const meta = db.prepare("SELECT machine_id,stream_id,store_key FROM roam_meta WHERE id=1").get() as
    { machine_id: string; stream_id: string | null; store_key: string | null } | undefined;
  if (!meta || proof.machine !== meta.machine_id || proof.stream !== meta.stream_id ||
      proof.kind === "upgrade" && proof.key !== meta.store_key ||
      meta.store_key !== null && proof.scope !== storeScope(meta.store_key)) throw new Error("Store proof does not match local metadata");
  return saved;
}

/** A matching proof is needed when accepting a renumbered saved locator. */
export function scopedSavedFileIdentity(db: Db, source: string = db.raw.name): ReturnType<typeof scopedFileIdentity> | undefined {
  return savedFileIdentity(db, scopedFileIdentity(source));
}

/** Retain the saved instance only when it describes this physical file. */
export function scopedStoreFileIdentity(db: Db, source: string = db.raw.name): ReturnType<typeof scopedFileIdentity> {
  const file = scopedFileIdentity(source);
  return savedFileIdentity(db, file) ?? file;
}

export function readScopedStoreIdentity(db: Db): ScopedPresentReceiver {
  return snapshot(db, () => {
    if (!db.raw.name || db.raw.name === ":memory:" || db.pragma("user_version") !== SCHEMA_VERSION) throw new Error(`Scoped exchange requires a file-backed schema ${SCHEMA_VERSION} store`);
    const meta = db.prepare(`SELECT machine_id AS machineId, stream_id AS stream, store_key AS storeKey,
      roamable, importing, problem FROM roam_meta WHERE id = 1`).get() as
      (ScopedStream & { roamable: number; importing: number; problem: string | null }) | undefined;
    if (!meta || meta.roamable !== 1 || meta.problem !== null || meta.importing !== 0 || !isRoamUuid(meta.machineId) || !isRoamUuid(meta.stream)) {
      throw new Error("Scoped store is not ready");
    }
    const { machineId, stream, storeKey } = meta;
    storeScope(storeKey);
    return { kind: "present", store: { machineId, stream, storeKey }, instance: scopedStoreFileIdentity(db).instance };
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
  seq: number; change_id: string; entity: StoredRecord["entity"]; row_key: string; op: "put" | "delete";
  hlc_ms: number; hlc_count: number; origin_machine: string; origin_stream: string;
  writer_session: string | null; writer_epoch: number | null; schema_version: number;
  portable_json: string | null;
}

function envelope(row: ScopedLedgerRow) {
  let body: JsonObject | null;
  try { body = row.portable_json === null ? null : parseRoamJson(row.portable_json) as JsonObject; }
  catch { throw new Error("Invalid roaming row JSON"); }
  return {
    seq: row.seq, changeId: row.change_id, entity: row.entity, rowKey: row.row_key, op: row.op,
    clock: { ms: row.hlc_ms, count: row.hlc_count, machine: row.origin_machine, stream: row.origin_stream },
    writerSession: row.writer_session, writerEpoch: row.writer_epoch, schema: row.schema_version, body,
  };
}

export function portableEnvelope(row: ScopedLedgerRow, storeKey: StoreKey): StoredRecord {
  const record = envelope(row);
  assertStoredRecord(record, storeKey);
  return record;
}

export function canonicalScopedJson(value: unknown): string {
  return JSON.stringify(value, (_key, item) => item && typeof item === "object" && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
}

function canonicalEnvelope({ seq: _localSequence, ...change }: StoredRecord): string {
  if (change.schema === 14 && change.entity === "session_homes" && change.body !== null) change.body = normalizeHomeProjection(change.body);
  return canonicalScopedJson(change);
}

export function scopedChangeDigest(record: StoredRecord): string {
  return createHash("sha256").update(canonicalEnvelope(record)).digest("hex");
}

export function scopedHomeDigest(records: Iterable<StoredRecord>): { count: number; sha256: string } {
  const hash = createHash("sha256");
  let count = 0;
  for (const record of records) {
    hash.update(canonicalEnvelope(record)).update("\n");
    count++;
  }
  return { count, sha256: hash.digest("hex") };
}

export function scopedParentRun(record: StoredRecord): string | null {
  const { entity, body } = record;
  if (!body) return null;
  if (entity === "ledger_events") {
    // The codec validates the binding. A worker fact may be the only new row for this run.
    if (body.phase !== "assign" && body.phase !== "result" && body.phase !== "blocker") return null;
    const change = parseRoamJson(body.change_json as string) as { assignment: { runId: string } };
    return change.assignment.runId;
  }
  const value = entity === "runs" ? body.parent_run_id :
    entity === "run_events" || entity === "ledger_assignments" ? body.run_id : null;
  return typeof value === "string" ? value : null;
}

/** A put followed by a winning delete in the same delta does not require a live parent. */
export function scopedRunRoots(records: readonly RecordChange[]): Set<string> {
  const selected = new Map<string, StoredRecord>();
  for (const record of records) {
    if (record.schema !== records[0].schema) throw new Error("Mixed scoped parent schemas");
    if (record.entity !== "runs" && record.entity !== "run_events" &&
      record.entity !== "ledger_assignments" && record.entity !== "ledger_events") continue;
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

type ReadEnvelope = (row: ScopedLedgerRow) => StoredRecord;

function proveScopedHomes(db: Db, exchange: ValidatedScopedExchange, committed: boolean, read: ReadEnvelope): void {
  const { intent, prefix: { home } } = exchange.header;
  if (!home) return;
  const chain = db.prepare(`SELECT ${ledgerColumns} FROM roam_changes
    WHERE entity = 'session_homes' AND row_key = ? AND origin_machine = ? ORDER BY seq LIMIT ? OFFSET ?`);
  const { sessionId, hubMachine } = intent;
  const prefix = chain.iterate(sessionId, hubMachine, home.count, 0) as IterableIterator<ScopedLedgerRow>;
  let lastPrefix: StoredRecord | undefined;
  const actual = scopedHomeDigest((function* () {
    for (const row of prefix) {
      lastPrefix = read(row);
      yield lastPrefix;
    }
  })());
  if (!isDeepStrictEqual(actual, home)) throw new Error("Scoped home prefix does not match stored history");
  const suffix = exchange.records.filter(record => record.entity === "session_homes");
  const seen = chain.all(sessionId, hubMachine, suffix.length + 1, home.count) as ScopedLedgerRow[];
  if (seen.length > suffix.length || (committed && seen.length !== suffix.length) ||
    seen.some((row, i) => scopedChangeDigest(read(row)) !== scopedChangeDigest(suffix[i]))) {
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

function proveScopedParents(db: Db, exchange: ValidatedScopedExchange, committed: boolean, read: ReadEnvelope): void {
  const { intent, prefix } = exchange.header;
  if (intent.role !== "worktree") return;
  const { sessionId } = intent;
  const parents = new Map(prefix.parents.map(parent => [`${parent.entity}:${parent.rowKey}`, parent]));
  const delta = new Map<string, StoredRecord>(exchange.records.map(record => [record.changeId, record] as const));
  const findChange = db.prepare(`SELECT ${ledgerColumns} FROM roam_changes WHERE change_id = ?`);
  const findSession = db.prepare(`SELECT v.change_id, s.id AS session_id, s.origin_machine, NULL AS parent_run_id FROM sessions s
    JOIN roam_versions v ON v.entity = 'sessions' AND v.row_key = s.id AND v.deleted = 0 WHERE s.id = ?`);
  const findRun = db.prepare(`SELECT v.change_id, r.session_id, r.origin_machine, r.parent_run_id FROM runs r
    JOIN roam_versions v ON v.entity = 'runs' AND v.row_key = r.id AND v.deleted = 0 WHERE r.id = ?`);
  const stored = (changeId: string) => {
    const row = findChange.get(changeId) as ScopedLedgerRow | undefined;
    return row && read(row);
  };
  const prove = (entity: ScopedParent["entity"], rowKey: string): string | null => {
    const key = `${entity}:${rowKey}`;
    const parent = parents.get(key);
    if (!parent) throw new Error("Missing required scoped parent proof");
    parents.delete(key);
    const mustBeStored = parent.evidence === "prefix" || committed;
    const matches = (record: StoredRecord) => record.entity === entity && record.rowKey === rowKey && record.op === "put" &&
      record.writerSession === sessionId && record.body?.origin_machine === parent.originMachine;
    const record = mustBeStored ? stored(parent.changeId) : delta.get(parent.changeId);
    if (!record || !matches(record) || scopedChangeDigest(record) !== parent.sha256) {
      throw new Error("Scoped parent envelope does not match proof");
    }
    const ancestor = scopedParentRun(record);
    if (mustBeStored) {
      const live = (entity === "sessions" ? findSession : findRun).get(rowKey) as
        { change_id: string; session_id: string; origin_machine: string; parent_run_id: string | null } | undefined;
      if (live?.session_id !== sessionId || live.origin_machine !== parent.originMachine || live.parent_run_id !== ancestor) {
        throw new Error("Scoped parent is not live with the proved identity");
      }
      // A newer local winner may differ in mutable fields, but must still prove the same parent.
      if (live.change_id !== parent.changeId) {
        const winner = stored(live.change_id);
        if (!winner || !matches(winner) || scopedParentRun(winner) !== ancestor) {
          throw new Error("Scoped parent winner does not match the proved identity");
        }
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

function prove(db: Db, exchange: ValidatedScopedExchange, committed: boolean, schema: typeof SCHEMA_VERSION, read: ReadEnvelope): void {
  if (exchange.header.schema !== schema || db.pragma("user_version") !== schema) throw new Error("Scoped prefix schema mismatch");
  proveScopedHomes(db, exchange, committed, read);
  proveScopedParents(db, exchange, committed, read);
}

function proveCurrent(db: Db, exchange: ValidatedScopedExchange, committed: boolean): void {
  prove(db, exchange, committed, SCHEMA_VERSION, row => portableEnvelope(row, exchange.header.intent.cursor.sender.storeKey));
}

export function proveScopedPrefix(db: Db, exchange: ValidatedScopedExchange): void {
  proveCurrent(db, exchange, false);
}

export function proveCommittedScopedClosure(db: Db, exchange: ValidatedScopedExchange): void {
  proveCurrent(db, exchange, true);
}
