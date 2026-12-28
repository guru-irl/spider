import { SCHEMA_VERSION } from "../schema-version";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fchmodSync, openSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { setImmediate } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import type { Db } from "../db";
import { isSessionRowEntity, SESSION_ROW_ENTITIES } from "../session-row-keys";
import {
  assertBatchHeader, assertRecordChange, HARD_BATCH_BYTES, isRoamUuid, privateBatchDirectory, storeScope, writePrivateBatch,
} from "./codec";
import { HARD_BULK_BYTES, HARD_BULK_ROWS, HARD_BULK_APPLY_ROWS } from "./bulk-codec";
import { isLedgerEntity } from "./ledger-codec";
import { LEDGER_ENTITIES } from "./ledger-descriptors";
import { inspectRoamLayoutV15 } from "./ledger-layout";
import { readLocal, writeLocal } from "./local-state";
import { isMemoryReplay, MEMORY_REPLAY_PREFIX, REPO_START_PREFIX } from "./memory-replay";
import { readUpgrade } from "./upgrade-store-proof";
import { peerRowSkip } from "./row-authority";
import { encodeScopedFrame, ScopedBoundsError, scopedByteLimit, scopedRowLimit } from "./scoped-codec";
import {
  portableEnvelope, readScopedStoreIdentity, scopedChangeDigest,
  scopedHomeDigest, scopedParentRun, scopedRunRoots, type ScopedLedgerRow,
} from "./scoped-prefix";
import type { ScopedFrame, ScopedIntent, ScopedParent, ScopedStream } from "./scoped-types";
import type { BatchArtifact, BatchHeader, ExportPolicy, MachineId, RecordChange, StoredRecord, StoreKey } from "./types";

interface Meta { machine_id: string; stream_id: string; store_key: StoreKey | null; roamable: number; problem: string | null }
interface ChangeRow extends ScopedLedgerRow { wire_json: string | null; run_origin: string | null }

function changeRows(db: Db, storeKey: StoreKey, where: string) {
  const runOrigin = storeScope(storeKey) === "worktree" ? `CASE WHEN entity = 'run_events' AND op = 'put' AND json_valid(body_json)
    THEN (SELECT origin_machine FROM runs WHERE runs.id = json_extract(roam_changes.body_json, '$.run_id')) ELSE NULL END` : "NULL";
  return db.prepare(`SELECT seq, change_id, entity, row_key, op, hlc_ms, hlc_count, origin_machine, origin_stream,
    writer_session, writer_epoch, schema_version, wire_json, coalesce(wire_json, body_json) AS portable_json,
    ${runOrigin} AS run_origin FROM roam_changes WHERE ${where} ORDER BY seq`);
}

function project(row: ChangeRow, store: ScopedStream, policy: ExportPolicy): { record: RecordChange; cache: string | null } {
  const record = portableEnvelope(row, store.storeKey);
  if (record.schema !== SCHEMA_VERSION) throw new Error("Historical roaming changes require a pre-upgrade sync");
  if (!isLedgerEntity(record.entity) && record.body && row.wire_json === null && row.origin_machine === store.machineId && row.origin_stream === store.stream) {
    const original = record.body;
    const origin = record.entity === "sessions" || record.entity === "runs"
      ? original.origin_machine : row.run_origin ?? record.clock.machine;
    if (!isRoamUuid(origin)) throw new Error("Invalid roaming row origin");
    const converted = policy.encode(record.entity, structuredClone(original), origin);
    const candidate = { ...record, body: converted };
    assertRecordChange(candidate, store.storeKey);
    if (!isDeepStrictEqual(original, converted)) return { record: candidate, cache: JSON.stringify(converted) };
  }
  return { record, cache: null };
}

function flushWireCache(db: Db, caches: ReadonlyMap<number, string>): void {
  if (caches.size === 0) return;
  const update = db.prepare("UPDATE roam_changes SET wire_json = ? WHERE seq = ? AND wire_json IS NULL");
  for (const [seq, json] of caches) {
    if (update.run(json, seq).changes !== 1) throw new Error("Roaming wire cache changed during export");
  }
}

function headAtCursor(db: Db, after: number): number {
  const max = (db.prepare("SELECT coalesce(max(seq), 0) AS seq FROM roam_changes").get() as { seq: number }).seq;
  if (!Number.isSafeInteger(max) || max < 0 || after > max) throw new Error("Roaming export cursor is ahead of the sequence");
  if (after > 0 && !db.prepare("SELECT 1 FROM roam_changes WHERE seq = ?").get(after)) {
    throw new Error("Roaming export cursor points to a sequence gap");
  }
  return max;
}

function requireCurrentSource(db: Db): void {
  const version = db.pragma("user_version");
  if (version !== SCHEMA_VERSION) throw new Error(`Roaming export requires schema ${SCHEMA_VERSION}, found schema ${version}`);
}

/** Re-publish the box's current winners already past the hub's cursor. The
 * alias adds a delivery position, not a new clock or a new logical edit. */
export function enqueueMemoryReplay(db: Db, after: number): void {
  const metadata = db.prepare("SELECT machine_id, stream_id, store_key, roamable, problem FROM roam_meta WHERE id = 1");
  const readMeta = () => {
    requireCurrentSource(db);
    const meta = metadata.get() as Meta;
    if (!meta.store_key || meta.roamable !== 1 || meta.problem !== null) throw new Error("Roaming store is not ready for export");
    const scope = storeScope(meta.store_key);
    if (scope === "worktree") throw new Error("Memory replay requires a memory store");
    return { meta, scope };
  };
  const marker = "memory-replay-v1";
  if (readLocal(db, marker, readMeta().meta.stream_id) === true) return;
  db.raw.transaction(() => {
    const { meta, scope } = readMeta();
    if (readLocal(db, marker, meta.stream_id) === true) return;
    headAtCursor(db, after);
    if (after > 0) db.prepare(`INSERT INTO roam_changes
      (change_id, entity, row_key, op, hlc_ms, hlc_count, origin_machine, origin_stream,
       writer_session, writer_epoch, schema_version, body_json, wire_json)
      SELECT ? || c.change_id, c.entity, c.row_key, c.op, c.hlc_ms, c.hlc_count, c.origin_machine, c.origin_stream,
        c.writer_session, c.writer_epoch, ${SCHEMA_VERSION}, c.body_json, c.wire_json
      FROM roam_versions v JOIN roam_changes c ON c.change_id = v.change_id
      WHERE v.entity = ? AND c.origin_machine = ? AND c.seq <= ? AND substr(c.change_id, 1, ?) <> ?
        AND NOT EXISTS (SELECT 1 FROM roam_changes r WHERE r.change_id = ? || c.change_id)
      ORDER BY c.seq`).run(MEMORY_REPLAY_PREFIX, scope === "global" ? "global_memory" : "memory",
        meta.machine_id, after, MEMORY_REPLAY_PREFIX.length, MEMORY_REPLAY_PREFIX, MEMORY_REPLAY_PREFIX);
    writeLocal(db, marker, meta.stream_id, true);
  }).immediate();
}

/** Publish old repository winners once, without changing their versions or clocks. */
export function enqueueRepoMemoryStart(db: Db, hub: MachineId, key: StoreKey, stream: string, cut: number): number {
  const marker = "repo-memory-start-v1", markerKey = JSON.stringify([stream, cut]);
  function check(): number {
    requireCurrentSource(db);
    const meta = db.prepare(`SELECT machine_id,stream_id,store_key,roamable,problem,capture_enabled,importing
      FROM roam_meta WHERE id=1`).get() as (Meta & { capture_enabled: number; importing: number }) | undefined;
    if (!meta || meta.machine_id !== hub || meta.stream_id !== stream || meta.store_key !== key || storeScope(key) !== "repo" ||
        meta.roamable !== 1 || meta.problem !== null || meta.capture_enabled !== 1 || meta.importing !== 0 ||
        !Number.isSafeInteger(cut) || cut < 0 || !inspectRoamLayoutV15(db, "repo").captureSafe ||
        db.prepare("SELECT 1 FROM roam_cursors WHERE peer_machine='' AND peer_stream='mapping-fence'").get())
      throw new Error("Repository memory start source is not ready");
    const proof = readUpgrade(db);
    if (proof.kind === "upgrade" ? !proof.cut || proof.machine !== hub || proof.key !== key || proof.stream !== stream ||
        proof.cut.machine !== hub || proof.cut.key !== key || proof.cut.stream !== stream || proof.cut.through !== cut : cut !== 0)
      throw new Error("Repository memory start seal changed");
    return headAtCursor(db, cut);
  }
  const existing = db.raw.transaction(() => {
    const head = check();
    if (!cut) return 0;
    const saved = readLocal<number>(db, marker, markerKey);
    if (saved !== undefined && (!Number.isSafeInteger(saved) || saved < cut || saved > head))
      throw new Error("Invalid repository memory start marker");
    return saved;
  })();
  if (existing !== undefined) return existing;
  return db.raw.transaction(() => {
    const head = check(), saved = readLocal<number>(db, marker, markerKey);
    if (saved !== undefined) {
      if (!Number.isSafeInteger(saved) || saved < cut || saved > head) throw new Error("Invalid repository memory start marker");
      return saved;
    }
    if (db.prepare(`SELECT 1 FROM roam_versions v LEFT JOIN roam_changes c ON c.change_id=v.change_id
      WHERE v.entity='memory' AND (c.change_id IS NULL OR c.entity<>v.entity OR c.row_key<>v.row_key OR
        c.hlc_ms<>v.hlc_ms OR c.hlc_count<>v.hlc_count OR c.origin_machine<>v.origin_machine OR
        c.origin_stream<>v.origin_stream OR v.deleted<>(c.op='delete')) LIMIT 1`).get())
      throw new Error("Unproved repository memory version");
    const rows = db.prepare(`SELECT c.seq,c.change_id FROM roam_versions v JOIN roam_changes c ON c.change_id=v.change_id
      WHERE v.entity='memory' AND c.seq<=? ORDER BY c.seq`).all(cut) as Array<{ seq: number; change_id: string }>;
    const insert = db.prepare(`INSERT INTO roam_changes
      (change_id,entity,row_key,op,hlc_ms,hlc_count,origin_machine,origin_stream,writer_session,writer_epoch,schema_version,body_json,wire_json)
      SELECT ?,entity,row_key,op,hlc_ms,hlc_count,origin_machine,origin_stream,writer_session,writer_epoch,?,body_json,wire_json
      FROM roam_changes WHERE seq=?`);
    for (const row of rows) {
      const base = row.change_id.startsWith(MEMORY_REPLAY_PREFIX) ? row.change_id.slice(MEMORY_REPLAY_PREFIX.length) : row.change_id;
      if (!base || base.startsWith(MEMORY_REPLAY_PREFIX) || base.startsWith("repo-cut-v1:"))
        throw new Error("Invalid repository memory start identity");
      insert.run(REPO_START_PREFIX + base, SCHEMA_VERSION, row.seq);
    }
    const end = headAtCursor(db, cut);
    writeLocal(db, marker, markerKey, end);
    return end;
  }).immediate();
}

function encodedHeader(header: BatchHeader): Buffer { return Buffer.from(`${JSON.stringify(header)}\n`); }

export interface SessionStart { rows: number; ledger: number }
type ExportPosition = { after: number; batchId: string; relayRefs?: true; sessions?: Readonly<Record<string, SessionStart>> | null };
function assertExportPosition(db: Db, request: ExportPosition, policy: ExportPolicy): void {
  if (!Number.isSafeInteger(request.after) || request.after < 0 || typeof request.batchId !== "string" || !request.batchId ||
      !policy || typeof policy.encode !== "function") throw new Error("Invalid roaming export request");
  if (request.sessions != null && (typeof request.sessions !== "object" || Array.isArray(request.sessions) ||
      Object.entries(request.sessions).some(([root, start]) => !root || !start || !Number.isSafeInteger(start.rows) || start.rows < 0 ||
        !Number.isSafeInteger(start.ledger) || start.ledger < 0))) throw new Error("Invalid roaming session filter");
  if (db.raw.inTransaction) throw new Error("Cannot export from an open transaction");
  if (!db.raw.name || db.raw.name === ":memory:") throw new Error("Roaming export requires a file-backed store");
}
function openExport(db: Db, request: ExportPosition): {
  head: number; sender: ScopedStream; header: BatchHeader;
} {
  requireCurrentSource(db);
  const meta = db.prepare("SELECT machine_id, stream_id, store_key, roamable, problem FROM roam_meta WHERE id = 1").get() as Meta | undefined;
  if (!meta || meta.store_key === null || meta.roamable !== 1 || meta.problem !== null) throw new Error("Roaming store is not ready for export");
  if (!inspectRoamLayoutV15(db, storeScope(meta.store_key)).captureSafe) throw new Error("Unsafe roaming layout");
  if (!db.prepare("SELECT 1 FROM roam_meta WHERE id=1 AND importing=0").get()) throw new Error("Cannot export during import");
  const head = headAtCursor(db, request.after);
  const sender = { storeKey: meta.store_key, machineId: meta.machine_id, stream: meta.stream_id };
  const header: BatchHeader = {
    protocol: 1, schema: SCHEMA_VERSION, batchId: request.batchId, senderMachine: meta.machine_id, senderStream: meta.stream_id,
    storeKey: meta.store_key, after: request.after, through: request.after, count: 0,
  };
  assertBatchHeader(header);
  if (encodedHeader(header).length > HARD_BATCH_BYTES) throw new Error("Roaming batch header exceeds the hard limit");
  return { head, sender, header };
}
function encodedChange(row: ChangeRow, header: BatchHeader, sender: ScopedStream, policy: ExportPolicy,
  relayRefs?: true, sessions?: Readonly<Record<string, SessionStart>> | null) {
  if (row.entity === "todos" || row.schema_version !== header.schema) throw new Error("Historical roaming changes require a pre-upgrade sync");
  const ledger = isLedgerEntity(row.entity);
  const sessionRow = ledger || row.entity === "sessions" || row.entity === "runs" || row.entity === "run_events";
  const start = sessions && row.writer_session && Object.hasOwn(sessions, row.writer_session) ? sessions[row.writer_session] : undefined;
  // Questions, reports and pull requests are not part of a start, so an admitted session sends all of them.
  const withheld = sessions != null && (sessionRow ? !start || row.seq <= (ledger ? start.ledger : start.rows)
    : isSessionRowEntity(row.entity) && !start);
  const relay = relayRefs === true && (isLedgerEntity(row.entity) ? sender.machineId !== row.origin_machine
    : peerRowSkip(sender.machineId, row.origin_machine, row.entity) === "relayed");
  const { record, cache } = withheld ? { record: { seq: row.seq, withheld: true }, cache: null } : relay
    ? { record: { seq: row.seq, relayedChangeId: row.change_id }, cache: null }
    : project(row, sender, policy);
  const line = Buffer.from(`${JSON.stringify(record)}\n`);
  const singleton = { ...header, after: row.seq - 1, through: row.seq, count: 1 };
  if (encodedHeader(singleton).length + line.length > HARD_BATCH_BYTES) {
    throw new Error(`Roaming row ${row.entity}/${row.row_key} exceeds the hard wire limit`);
  }
  return { line, cache };
}

export async function exportBatch(
  db: Db,
  request: ExportPosition & { targetBytes: number },
  policy: ExportPolicy,
): Promise<BatchArtifact> {
  assertExportPosition(db, request, policy);
  if (!Number.isSafeInteger(request.targetBytes) || request.targetBytes < 1) throw new Error("Invalid roaming export request");
  const target = Math.min(request.targetBytes, HARD_BATCH_BYTES);
  const snapshot = db.raw.transaction(() => {
    const { sender, header: initial } = openExport(db, request);
    let header = initial;
    const records: Buffer[] = [];
    const caches = new Map<number, string>();
    let recordBytes = 0;
    let memoryReplay = false;
    let last = request.after;
    const rows = changeRows(db, sender.storeKey, "seq > ?").iterate(request.after) as IterableIterator<ChangeRow>;
    for (const row of rows) {
      if (!Number.isSafeInteger(row.seq) || row.seq !== last + 1) throw new Error("Roaming change sequence has a gap");
      const { line, cache } = encodedChange(row, header, sender, policy, request.relayRefs, request.sessions);
      const next: BatchHeader = { ...header, through: row.seq, count: records.length + 1 };
      const size = encodedHeader(next).length + recordBytes + line.length;
      if (cache !== null) caches.set(row.seq, cache);
      if (records.length > 0 && (size > target || size > HARD_BATCH_BYTES)) break;
      records.push(line);
      memoryReplay ||= isMemoryReplay(row.entity, row.change_id);
      recordBytes += line.length;
      header = next;
      last = row.seq;
      if (size >= target) break;
    }
    flushWireCache(db, caches);
    return { header, memoryReplay, bytes: Buffer.concat([encodedHeader(header), ...records]) };
  }).immediate();
  const directory = join(dirname(resolve(db.raw.name)), ".roam-batches");
  privateBatchDirectory(directory);
  const file = writePrivateBatch(directory, snapshot.bytes);
  return { file, byteLength: snapshot.bytes.length, sha256: createHash("sha256").update(snapshot.bytes).digest("hex"),
    header: snapshot.header, ...(snapshot.memoryReplay && { memoryReplay: true }) };
}

/** Spool one coherent prefix without building the whole raw backlog in memory. */
export async function exportBulkRows(db: Db, request: ExportPosition & { cutoffBytes: number; maxBytes: number },
  policy: ExportPolicy): Promise<Omit<BatchArtifact, "sha256"> | null> {
  assertExportPosition(db, request, policy);
  const { cutoffBytes, maxBytes } = request;
  if (!Number.isSafeInteger(cutoffBytes) || cutoffBytes < 1 || !Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > HARD_BULK_BYTES)
    throw new Error("Invalid roaming bulk export limits");
  if (cutoffBytes >= maxBytes) {
    requireCurrentSource(db);
    return null;
  }
  // Ledger rows are append-only. Later writers may add rows, but not to this prefix.
  const { sender, header, end, headerBytes } = db.raw.transaction(() => {
    const { head, sender, header } = openExport(db, request);
    const end = Math.min(head, header.after + HARD_BULK_ROWS);
    return { sender, header, end, headerBytes: encodedHeader({ ...header, through: end, count: end - header.after }).length };
  }).deferred();
  const statement = changeRows(db, sender.storeKey, "seq > ? AND seq <= ?");
  let through = header.after, recordBytes = 0, memoryReplay = false;
  const step = db.raw.transaction(() => {
    // Each chunk starts a new snapshot after yielding to other writers.
    requireCurrentSource(db);
    const lines: Buffer[] = [], caches = new Map<number, string>();
    let last = through, bytes = 0, capped = false, includesReplay = false;
    for (const row of statement.iterate(through, end) as IterableIterator<ChangeRow>) {
      if (!Number.isSafeInteger(row.seq) || row.seq !== last + 1) throw new Error("Roaming change sequence has a gap");
      const { line, cache } = encodedChange(row, header, sender, policy, request.relayRefs, request.sessions);
      if (headerBytes + recordBytes + bytes + line.length > maxBytes) { capped = true; break; }
      if (lines.length && bytes + line.length > HARD_BATCH_BYTES) break;
      if (cache !== null) caches.set(row.seq, cache);
      lines.push(line); bytes += line.length; last = row.seq;
      includesReplay ||= isMemoryReplay(row.entity, row.change_id);
      if (lines.length >= HARD_BULK_APPLY_ROWS) break;
    }
    if (!lines.length && !capped) throw new Error("Roaming change sequence has a gap");
    flushWireCache(db, caches);
    return { lines, bytes, last, capped, includesReplay };
  });
  const buffered: Buffer[] = [];
  const bufferLimit = Math.min(cutoffBytes, HARD_BATCH_BYTES);
  let file: string | undefined, fd: number | undefined, keep = false;
  try {
    while (through < end) {
      const { lines, bytes, last, capped, includesReplay } = step.immediate();
      memoryReplay ||= includesReplay;
      through = last;
      recordBytes += bytes;
      if ((through === end || capped) && recordBytes <= cutoffBytes) return null;
      if (fd === undefined && recordBytes <= bufferLimit) buffered.push(...lines);
      else if (bytes) {
        if (fd === undefined) {
          const directory = join(dirname(resolve(db.raw.name)), ".roam-batches");
          privateBatchDirectory(directory);
          const candidate = join(directory, `${randomUUID()}.ndjson`);
          fd = openSync(candidate, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
          file = candidate;
          fchmodSync(fd, 0o600);
          writeFileSync(fd, Buffer.alloc(headerBytes));
          if (buffered.length) writeFileSync(fd, Buffer.concat(buffered.splice(0)));
        }
        writeFileSync(fd, Buffer.concat(lines, bytes));
      }
      if (capped || through === end) break;
      await setImmediate();
    }
    if (fd === undefined || !file) return null;
    const final = { ...header, through, count: through - header.after };
    // JSON permits trailing spaces. Pad in bytes because store keys may contain non-ASCII text.
    const first = Buffer.alloc(headerBytes, 32);
    first.write(JSON.stringify(final));
    first[headerBytes - 1] = 10;
    if (writeSync(fd, first, 0, first.length, 0) !== first.length) throw new Error("Incomplete roaming bulk header write");
    keep = true;
    return { header: final, file, byteLength: headerBytes + recordBytes, ...(memoryReplay && { memoryReplay: true }) };
  } finally {
    try { if (fd !== undefined) closeSync(fd); }
    finally { if (!keep && file) unlinkSync(file); }
  }
}

function parentProofs(db: Db, intent: ScopedIntent, records: readonly RecordChange[],
  projectRow: (row: ChangeRow) => StoredRecord, reserveBytes: (value: unknown) => void): ScopedParent[] {
  const selected = new Map(records.map(record => [record.changeId, record]));
  const lookup = db.prepare(`SELECT c.*, coalesce(c.wire_json, c.body_json) AS portable_json, NULL AS run_origin
    FROM roam_versions v JOIN roam_changes c ON c.change_id = v.change_id
    WHERE v.entity = ? AND v.row_key = ? AND v.deleted = 0 AND c.op = 'put'`);
  const session = db.prepare("SELECT id AS session_id, origin_machine, NULL AS parent_run_id FROM sessions WHERE id = ?");
  const run = db.prepare("SELECT session_id, origin_machine, parent_run_id FROM runs WHERE id = ?");
  const parents: ScopedParent[] = [];
  const prove = (entity: ScopedParent["entity"], rowKey: string): string | null => {
    const base = (entity === "sessions" ? session : run).get(rowKey) as
      { session_id: string; origin_machine: string; parent_run_id: string | null } | undefined;
    const ledger = lookup.get(entity, rowKey) as ChangeRow | undefined;
    if (base?.session_id !== intent.sessionId || !ledger || ledger.entity !== entity || ledger.row_key !== rowKey ||
      ledger.writer_session !== intent.sessionId) throw new Error("Missing or out-of-scope scoped parent");
    const fromPrefix = ledger.seq <= intent.cursor.after;
    const record = fromPrefix ? projectRow(ledger) : selected.get(ledger.change_id);
    if (!record || record.body?.origin_machine !== base.origin_machine || scopedParentRun(record) !== base.parent_run_id) {
      throw new Error("Unproved live scoped parent");
    }
    const parent: ScopedParent = { entity, rowKey, originMachine: base.origin_machine, changeId: record.changeId,
      sha256: scopedChangeDigest(record), evidence: fromPrefix ? "prefix" : "delta" };
    reserveBytes(parent);
    parents.push(parent);
    return base.parent_run_id;
  };
  prove("sessions", intent.sessionId);
  const runs = scopedRunRoots(records);
  // Set iteration includes ancestors added as we walk the closure and visits each key once.
  for (const id of runs) {
    const ancestor = prove("runs", id);
    if (ancestor !== null) runs.add(ancestor);
  }
  return parents;
}

const STARTUP_ENTITIES = ["sessions", "runs", "run_events", ...LEDGER_ENTITIES];
function worktreeFilter(optionalActive: boolean): string {
  const names = [...STARTUP_ENTITIES, ...(optionalActive ? SESSION_ROW_ENTITIES : [])];
  return `entity IN ('${names.join("', '")}')`;
}

function startupIndex(optionalActive: boolean) {
  const base = optionalActive ? "idx_roam_changes_startup_session_rows" : "idx_roam_changes_startup_session";
  return { name: `${base}_ledger_v15`, predicate: worktreeFilter(optionalActive) };
}

export function ensureScopedStartupIndex(db: Db): void {
  db.raw.transaction(() => {
    requireCurrentSource(db);
    const { name, predicate } = startupIndex(inspectRoamLayoutV15(db, "worktree").sessionRowsActive);
    db.exec(`CREATE INDEX IF NOT EXISTS ${name} ON roam_changes(writer_session, seq) WHERE ${predicate}`);
  }).immediate();
}

function startupChangeRows(db: Db, worktree: boolean, optionalActive: boolean) {
  // The repo ledger contains only memory. Scan its sequence instead of
  // sorting every memory change before the bounded iterator gets a row.
  const { name, predicate } = startupIndex(optionalActive);
  const access = worktree ? `INDEXED BY ${name}` : "NOT INDEXED";
  const filter = worktree ? `${predicate} AND writer_session = ? AND (entity <> 'run_events' OR EXISTS (
    SELECT 1 FROM ledger_events e WHERE e.session_id=roam_changes.writer_session
      AND e.source_event_id='run-event:' || roam_changes.row_key AND e.phase IN ('result','blocker')))` : "entity = 'memory'";
  return db.prepare(`SELECT seq, change_id, entity, row_key, op, hlc_ms, hlc_count, origin_machine, origin_stream,
    writer_session, writer_epoch, schema_version, wire_json, coalesce(wire_json, body_json) AS portable_json,
    NULL AS run_origin FROM roam_changes ${access} WHERE seq > ? AND seq <= ? AND ${filter} ORDER BY seq`);
}

/** Export a single sparse, bounded snapshot or fail without publishing anything. */
export function exportScopedExchange(db: Db, intent: ScopedIntent, policy: ExportPolicy, maxBytes: number): ScopedFrame {
  const { role, cursor: { sender, after }, sessionId, hubMachine, startup } = intent;
  const limit = scopedByteLimit(maxBytes, startup?.version);
  const rowLimit = startup ? scopedRowLimit(startup.version) : Infinity;
  if (db.raw.inTransaction || !Number.isSafeInteger(after) || after < 0) throw new Error("Invalid scoped export cursor or transaction");
  return db.raw.transaction(() => {
    const identity = readScopedStoreIdentity(db);
    if (!isDeepStrictEqual(identity.store, sender) || (startup && identity.instance !== startup.sourceInstance))
      throw new Error("Scoped sender identity changed");
    const head = headAtCursor(db, after), cut = startup?.through ?? head;
    if (startup && (!Number.isSafeInteger(cut) || cut < after || cut > head ||
        (cut !== 0 && !db.prepare("SELECT 1 FROM roam_changes WHERE seq = ?").get(cut))))
      throw new Error("Scoped cut is not in the ledger");
    const home = "entity = 'session_homes' AND row_key = ? AND origin_machine = ?";
    if (db.prepare("SELECT count(*) FROM roam_changes WHERE seq BETWEEN 1 AND ?").pluck().get(cut) !== cut)
      throw new Error("Roaming change sequence has a gap");
    const layout = inspectRoamLayoutV15(db, storeScope(sender.storeKey));
    if (!layout.captureSafe) throw new Error("Unsafe roaming layout");
    const optionalActive = role === "worktree" && layout.sessionRowsActive;
    const filter = role === "worktree" ? `${worktreeFilter(optionalActive)} AND writer_session = ?`
      : role === "outward-repo" ? "entity = 'memory'"
      : role === "home" ? home : `(${home}) OR entity = 'global_memory'`;
    const params = role === "worktree" ? [sessionId] : role === "outward-repo" ? [] : [sessionId, hubMachine];
    const caches = new Map<number, string>();
    const projectRow = (row: ChangeRow): StoredRecord => {
      if (row.schema_version === 14) return portableEnvelope(row, sender.storeKey);
      const { record, cache } = project(row, sender, policy);
      if (cache !== null) caches.set(row.seq, cache);
      return record;
    };
    let bytes = 0, rows = 0;
    const reserveBytes = (value: unknown) => {
      if (startup && ++rows > rowLimit) throw new ScopedBoundsError("Scoped startup exceeds row limit");
      bytes += Buffer.byteLength(JSON.stringify(value)) + 1;
      if (bytes > limit) throw new ScopedBoundsError("Scoped export exceeds byte limit");
    };
    const records: RecordChange[] = [];
    const statement = startup ? startupChangeRows(db, role === "worktree", optionalActive)
      : changeRows(db, sender.storeKey, `seq > ? AND seq <= ? AND (${filter})`);
    const delta = statement.iterate(after, cut, ...params) as IterableIterator<ChangeRow>;
    for (const row of delta) {
      const record = projectRow(row);
      if (record.schema !== SCHEMA_VERSION) throw new Error("Historical roaming changes require a pre-upgrade sync");
      reserveBytes(record);
      records.push(record);
    }
    const homePrefix = role === "home" || role === "outward-global" ? scopedHomeDigest((function* () {
      const prefix = changeRows(db, sender.storeKey, `${home} AND seq <= ?`).iterate(sessionId, hubMachine, after) as IterableIterator<ChangeRow>;
      for (const row of prefix) yield projectRow(row);
    })()) : null;
    const parents = role === "worktree" ? parentProofs(db, intent, records, projectRow, reserveBytes) : [];
    const frame = encodeScopedFrame({ version: 1, schema: SCHEMA_VERSION, intent, cut, count: records.length,
      prefix: { home: homePrefix, parents } }, records, maxBytes);
    flushWireCache(db, caches);
    return frame;
  }).immediate();
}
