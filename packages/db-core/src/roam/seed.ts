import { createHash } from "node:crypto";
import type { Db } from "../db";
import { isSessionRowEntity, SESSION_ROW_ENTITIES, type SessionRowEntity } from "../session-row-keys";
import { assertRecordChange, HARD_BATCH_BYTES } from "./codec";
import { DESCRIPTORS } from "./descriptors";
import {
  assertPreparedSessionRows, auditSessionRows, namedSchemaObject, releaseBatchHeaderBytes, releaseDigest, releaseJson,
  repairTodoSequenceIndex, SESSION_ROW_AUDIT_BYTES, SESSION_ROW_AUDIT_ROWS, SESSION_ROW_RECEIPTS, SessionRowHold,
  sessionRowHoldCode, sessionRowsActive, validateRoamLayout, withSessionRowEffect,
  type PrepareStoreRequest, type SessionRowHoldCode, type SessionRowPin, type SessionRowStep,
  type SessionRowStore, type StoredSessionRowReceipt,
} from "./layout";
import type { Descriptor, Entity, RecordChange, Scope, StoreKey } from "./types";

type SessionEntity = "sessions" | "todos" | "runs" | "run_events" | SessionRowEntity;
const SESSION_ENTITIES: readonly SessionEntity[] = ["sessions", "todos", "runs", "run_events", ...SESSION_ROW_ENTITIES];
const BULK_ENTITIES: readonly SessionEntity[] = ["runs", "run_events", "sessions", "todos", ...SESSION_ROW_ENTITIES];
const RECENT_CANCELLATION_MS = 10 * 60 * 1000;
const DUPLICATE = "Duplicate todo sequence for row IDs ";

export type SeedResult = { complete: boolean; through: number; retryable?: false }
  | { complete: false; through: number; retryable: true; reason: "session too busy to seed" };

class SessionTooBusy extends Error {}

interface SeedCandidate { row_key: string; bytes: number }

function projection(descriptor: Descriptor): string {
  return descriptor.columns.map(column => `'${column}', source.${column}`).join(", ");
}

function seedCandidates(db: Db, entity: SessionEntity, sessionId: string, recentSince?: number): IterableIterator<SeedCandidate> {
  const descriptor = DESCRIPTORS[entity];
  const runIsActive = (alias: string) => `(${alias}.status IN ('queued', 'running', 'paused', 'waiting')
    OR (${alias}.status = 'cancelled' AND (${alias}.ended_at IS NULL OR ${alias}.ended_at >= ?)))`;
  const predicate = recentSince === undefined ? ""
    : entity === "runs" ? ` AND ${runIsActive("source")}`
    : entity === "run_events" ? ` AND EXISTS (SELECT 1 FROM runs AS run
        WHERE run.id = source.run_id AND run.session_id = source.session_id AND ${runIsActive("run")})` : "";
  const params: Array<string | number> = [sessionId];
  if (recentSince !== undefined && (entity === "runs" || entity === "run_events")) params.push(recentSince);
  params.push(entity);
  return db.prepare(`SELECT source.${descriptor.key} AS row_key,
      length(CAST(json_object(${projection(descriptor)}) AS BLOB)) AS bytes
    FROM ${descriptor.table} AS source WHERE source.${descriptor.sessionColumn} = ?${predicate}
      AND NOT EXISTS (SELECT 1 FROM roam_versions AS version
        WHERE version.entity = ? AND version.row_key = source.${descriptor.key})
    ORDER BY source.rowid`).iterate(...params) as IterableIterator<SeedCandidate>;
}

function hasUnversionedRows(db: Db, sessionId: string, entities: readonly SessionEntity[]): boolean {
  return entities.some(entity => {
    const descriptor = DESCRIPTORS[entity];
    return Boolean(db.prepare(`SELECT 1 FROM ${descriptor.table} AS source
      WHERE source.${descriptor.sessionColumn} = ? AND NOT EXISTS (
        SELECT 1 FROM roam_versions AS version WHERE version.entity = ? AND version.row_key = source.${descriptor.key}
      ) LIMIT 1`).get(sessionId, entity));
  });
}

function markProgress(db: Db, sessionId: string, entities: readonly SessionEntity[], complete: boolean): void {
  db.prepare(`INSERT INTO roam_seed_progress (session_id, entity, complete) VALUES ${entities.map(() => "(?, ?, ?)").join(", ")}
    ON CONFLICT(session_id, entity) DO UPDATE SET last_key = NULL, complete = excluded.complete`)
    .run(...entities.flatMap(entity => [sessionId, entity, Number(complete)]));
}

function checkKey(key: StoreKey, scope: Scope): void {
  const worktree = key.startsWith("worktree:") ? key.slice("worktree:".length) : "";
  const separator = worktree.lastIndexOf(":");
  if ((scope === "global" && key !== "global") ||
      (scope === "repo" && (!key.startsWith("repo:") || key.length === 5)) ||
      (scope === "worktree" && (separator < 1 || separator === worktree.length - 1))) {
    throw new Error("Invalid roaming store key for scope");
  }
}

function enableStore(db: Db, key: StoreKey): void {
  const meta = db.prepare("SELECT store_key, importing FROM roam_meta WHERE id = 1").get() as { store_key: string | null; importing: number };
  if (meta.importing !== 0) throw new Error("Cannot enable roaming capture during import");
  if (meta.store_key !== null && meta.store_key !== key) throw new Error("Roaming store key cannot change");
  db.prepare("UPDATE roam_meta SET store_key = ?, capture_enabled = 1 WHERE id = 1").run(key);
}

/** Returns an error instead of throwing so a newly diagnosed trigger drift persists. */
function checkLayout(db: Db, scope: Scope): string | null {
  let layout = validateRoamLayout(db, scope);
  if (scope === "worktree" && layout.diagnostic?.startsWith(DUPLICATE) && !layout.diagnostic.includes("; ")) {
    repairTodoSequenceIndex(db);
    layout = validateRoamLayout(db, scope);
  }
  return layout.captureSafe ? null : layout.diagnostic ?? "Store is not roamable";
}

function advanceSeedClock(db: Db): void {
  db.exec(`UPDATE roam_meta SET (hlc_ms, hlc_count) = (
    WITH sample(ms) AS (SELECT CAST(unixepoch('subsec') * 1000 AS INTEGER))
    SELECT max(roam_meta.hlc_ms, sample.ms),
      CASE WHEN sample.ms > roam_meta.hlc_ms THEN 0 ELSE roam_meta.hlc_count + 1 END FROM sample
  ) WHERE id = 1`);
}

function appendSeed(db: Db, entity: Entity, descriptor: Descriptor, rowKey: string, sessionId: string | null, epoch: number | null): void {
  advanceSeedClock(db);
  db.prepare(`INSERT INTO roam_changes
    (change_id, entity, row_key, op, hlc_ms, hlc_count, origin_machine, origin_stream, writer_session, writer_epoch, schema_version, body_json)
    SELECT lower(hex(randomblob(16))), ?, source.${descriptor.key}, 'put', meta.hlc_ms, meta.hlc_count,
      meta.machine_id, meta.stream_id, ?, ?, 14, json_object(${projection(descriptor)})
    FROM ${descriptor.table} AS source CROSS JOIN roam_meta AS meta
    WHERE source.${descriptor.key} = ? AND meta.id = 1`).run(entity, sessionId, epoch, rowKey);
  db.exec(`INSERT INTO roam_versions
    SELECT entity, row_key, change_id, hlc_ms, hlc_count, origin_machine, origin_stream, 0
    FROM roam_changes WHERE seq = last_insert_rowid()`);
}

function through(db: Db): number {
  const seq = (db.prepare("SELECT coalesce(max(seq), 0) AS seq FROM roam_changes").get() as { seq: number }).seq;
  if (!Number.isSafeInteger(seq) || seq < 0) throw new Error("Roaming sequence out of range");
  return seq;
}

export function seedSession(db: Db, sessionId: string, epoch: number, key: StoreKey, limit: number): SeedResult {
  checkKey(key, "worktree");
  if (!sessionId || !Number.isSafeInteger(epoch) || epoch < 1 || !Number.isSafeInteger(limit) || limit < 1) {
    throw new Error("Invalid session seed arguments");
  }
  let result: SeedResult | { error: string };
  try {
    result = db.raw.transaction(() => {
      const problem = checkLayout(db, "worktree");
      if (problem) return { error: problem } as const;
      enableStore(db, key);
      const optionalActive = sessionRowsActive(db);
      const captured = (entity: SessionEntity) => optionalActive || !isSessionRowEntity(entity);
      const sessionEntities = SESSION_ENTITIES.filter(captured);
      const state = db.prepare("SELECT epoch, state FROM roam_sessions WHERE session_id = ?").get(sessionId) as { epoch: number; state: string } | undefined;
      if (state && (state.epoch !== epoch || state.state !== "active")) throw new Error("Session membership is not active at the requested epoch");
      if (!state) db.prepare("INSERT INTO roam_sessions (session_id, epoch, state) VALUES (?, ?, 'active')").run(sessionId, epoch);
      const started = db.prepare("SELECT 1 FROM roam_seed_progress WHERE session_id = ? LIMIT 1").get(sessionId);
      if (!started) {
        const recentSince = Date.now() - RECENT_CANCELLATION_MS;
        let bytes = 0;
        const candidates: Array<{ entity: SessionEntity; rowKey: string }> = [];
        for (const entity of sessionEntities) {
          for (const row of seedCandidates(db, entity, sessionId, recentSince)) {
            bytes += row.bytes;
            if (bytes > HARD_BATCH_BYTES) throw new SessionTooBusy();
            candidates.push({ entity, rowKey: row.row_key });
          }
        }
        for (const { entity, rowKey } of candidates) {
          appendSeed(db, entity, DESCRIPTORS[entity], rowKey, sessionId, epoch);
        }
        const complete = !hasUnversionedRows(db, sessionId, sessionEntities);
        markProgress(db, sessionId, sessionEntities, complete);
        return { complete, through: through(db) } as const;
      }
      const target = Math.min(limit, HARD_BATCH_BYTES);
      let bytes = 0;
      const candidates: Array<{ entity: SessionEntity; rowKey: string }> = [];
      select: for (const entity of BULK_ENTITIES.filter(captured)) {
        for (const row of seedCandidates(db, entity, sessionId)) {
          if (row.bytes > HARD_BATCH_BYTES) throw new Error(`Roaming row ${entity}/${row.row_key} exceeds the hard seed limit`);
          if (candidates.length > 0 && bytes + row.bytes > target) break select;
          candidates.push({ entity, rowKey: row.row_key });
          bytes += row.bytes;
          if (bytes >= target) break select;
        }
      }
      for (const { entity, rowKey } of candidates) {
        appendSeed(db, entity, DESCRIPTORS[entity], rowKey, sessionId, epoch);
      }
      const complete = !hasUnversionedRows(db, sessionId, sessionEntities);
      markProgress(db, sessionId, sessionEntities, complete);
      return { complete, through: through(db) } as const;
    }).immediate();
  } catch (error) {
    if (error instanceof SessionTooBusy) {
      return { complete: false, through: through(db), retryable: true, reason: "session too busy to seed" };
    }
    throw error;
  }
  if ("error" in result) throw new Error(`Roaming capture is unsafe: ${result.error}`);
  return result;
}

type SeedHome = { sessionId: string; machineId: string; homeEpoch: number; moveId: string | null };
type SeedCut = { source: SessionRowPin; through: number; projectionDigest: string };
export type SeedStoreRequest = Omit<PrepareStoreRequest, "request"> & { request: {
  action: "seed-store"; phase: "apply" | "first-home"; activationDigest: string; prepareReceiptDigest: string;
  home: SeedHome; seedCut: SeedCut; ownerProofDigest: string; step: SessionRowStep;
} };
type SeedPoint = { family: "decisions" | "status_reports"; through: number }
  | { family: "status_pull_requests"; through: string };
type SeedBoundary = SeedPoint & { committedRows: number };
type SeedProgress = { status: "progress"; boundary: SeedBoundary } | { status: "complete"; boundary: SeedBoundary | null };
type SeedBase = { version: 1; action: "seed-store"; releaseId: string; requestDigest: string };
type SeedReceipt = SeedBase & SessionRowStep & SeedProgress & {
  target: SessionRowPin; proof: { home: SeedHome; sourceCut: SeedCut; seedDigest: string }; receiptDigest: string;
};
export type SeedStoreResult = SeedReceipt | (SeedBase & { target: SessionRowStore; status: "held";
  code: SessionRowHoldCode; lastReceiptDigest: string | null; feed: null });

type SeedReadBack = { after: number; projectionDigest: string; versionsDigest: string };
type SavedSeed = { receipt: SeedReceipt; readBack: SeedReadBack };
type SeedReceiptRow = StoredSessionRowReceipt & { step_index: number };
type SeedVersion = { rowKey: string; changeId: string; deleted: number; seq: number | null; epoch: number | null;
  ms: number; count: number; machine: string; stream: string };
type ReleaseSeedCandidate = { point: SeedPoint; rowKey: string; bodyDigest: string | null; wireBytes: number; previousChangeId: string | null };
type SeedEffect = { seq: number; family: SessionRowEntity; rowKey: string; changeId: string; ms: number; count: number; bodyDigest: string | null };

const SEED_ITEMS = 256;
const SEED_TARGET_BYTES = 1024 * 1024;
const SEED_STEPS = 16_384;
const SEED_RECEIPT_BYTES = 512 * 1024;
const SEED_HOME_INDEX = "idx_roam_session_row_seed_home_v1";
const SEED_HOME_KEY = "json_extract(binding_json, '$.homeKey')";
const SEED_START = "action='seed-store' AND step_index=0";
const CREATE_SEED_HOME_INDEX = `CREATE UNIQUE INDEX ${SEED_HOME_INDEX} ON ${SESSION_ROW_RECEIPTS}(${SEED_HOME_KEY}) WHERE ${SEED_START}`;
const digest = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
const counter = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const bodyDigest = (body: Buffer): string => createHash("sha256").update(body).digest("hex");

function seedPoint(family: SessionRowEntity, key: string): SeedPoint {
  // The codec already proved the PR key against the put URL or delete key.
  if (family === "status_pull_requests") return { family, through: key };
  if (/^[1-9]\d*$/.test(key) && counter(Number(key))) {
    return { family, through: Number(key) };
  }
  throw new SessionRowHold("nonportable-row");
}

function compareSeedPoints(a: SeedPoint, b: SeedPoint): number {
  return SESSION_ROW_ENTITIES.indexOf(a.family) - SESSION_ROW_ENTITIES.indexOf(b.family) ||
    (a.through < b.through ? -1 : a.through > b.through ? 1 : 0);
}

// Verify the winning pointer against the original ledger, not a version ID
// alone. The prefix range uses roam_versions' (entity, row_key) primary key.
const VERSION_LEDGER_MATCH = `c.change_id=v.change_id AND c.entity=v.entity AND c.row_key=v.row_key
  AND c.hlc_ms=v.hlc_ms AND c.hlc_count=v.hlc_count AND c.origin_machine=v.origin_machine AND c.origin_stream=v.origin_stream
  AND c.schema_version=14 AND c.op=CASE v.deleted WHEN 0 THEN 'put' WHEN 1 THEN 'delete' END`;
function seedVersions(db: Db, sessionId: string, checkDeadline: () => void,
  visit?: (family: SessionRowEntity, version: SeedVersion) => void): string {
  const scan = db.prepare(`SELECT CASE WHEN octet_length(v.row_key) + octet_length(v.change_id) <= ? THEN v.row_key END AS rowKey,
    CASE WHEN octet_length(v.change_id) <= ? THEN v.change_id END AS changeId,
    v.deleted, v.hlc_ms AS ms, v.hlc_count AS count, v.origin_machine AS machine, v.origin_stream AS stream,
    c.seq, c.writer_epoch AS epoch
    FROM main.roam_versions AS v LEFT JOIN main.roam_changes AS c ON ${VERSION_LEDGER_MATCH} AND c.writer_session=?
    WHERE v.entity=? AND v.row_key >= ? AND v.row_key < ? ORDER BY v.row_key LIMIT ?`);
  const hash = createHash("sha256");
  let rows = 0, bytes = 0;
  for (const family of SESSION_ROW_ENTITIES) {
    const versions = scan.iterate(HARD_BATCH_BYTES, HARD_BATCH_BYTES, sessionId, family, `${sessionId}/`, `${sessionId}0`, SESSION_ROW_AUDIT_ROWS - rows + 1) as IterableIterator<SeedVersion>;
    for (const row of versions) {
      checkDeadline();
      if (!row.rowKey || !row.changeId || ++rows > SESSION_ROW_AUDIT_ROWS) throw new SessionRowHold("limit-exceeded");
      if (!counter(row.seq) || row.seq === 0 || !counter(row.epoch) || row.epoch === 0) throw new SessionRowHold("cut-changed");
      const fact = releaseJson([family, row]);
      bytes += Buffer.byteLength(fact);
      if (bytes > SESSION_ROW_AUDIT_BYTES) throw new SessionRowHold("limit-exceeded");
      hash.update(fact).update("\n");
      visit?.(family, row);
    }
  }
  return hash.digest("hex");
}

function isFirstHomeWinner(args: SeedStoreRequest, version: SeedVersion): boolean {
  const { phase, seedCut, home } = args.request;
  return phase === "first-home" && version.machine === args.target.machineId && version.stream === args.target.streamId &&
    version.seq !== null && version.seq <= seedCut.through && version.epoch !== null && version.epoch <= home.homeEpoch;
}

function scanSeedOwner(db: Db, args: SeedStoreRequest, after: SeedBoundary | null, checkDeadline: () => void) {
  const { target, request: { home } } = args;
  const versions = new Map(SESSION_ROW_ENTITIES.map(family => [family, new Map<string, SeedVersion>()]));
  const versionsDigest = seedVersions(db, home.sessionId, checkDeadline, (family, version) => versions.get(family)!.set(version.rowKey, version));
  const oldChange = db.prepare("SELECT 1 FROM main.roam_changes WHERE entity=? AND row_key=? LIMIT 1");
  const live: ReleaseSeedCandidate[] = [];
  const projection = createHash("sha256");
  auditSessionRows(db, target, checkDeadline, { sessionId: home.sessionId, visit: (family, record, body, wireBytes) => {
    const fingerprint = bodyDigest(body);
    projection.update(releaseJson([family, record.rowKey, fingerprint])).update("\n");
    const version = versions.get(family)!.get(record.rowKey);
    if (!version && oldChange.get(family, record.rowKey)) throw new SessionRowHold("cut-changed");
    if (live.length > SEED_ITEMS || (version && (version.deleted !== 0 || !isFirstHomeWinner(args, version)))) return;
    const point = seedPoint(family, record.rowKey.slice(home.sessionId.length + 1));
    if (!after || compareSeedPoints(point, after) > 0) {
      live.push({ point, rowKey: record.rowKey, bodyDigest: fingerprint, wireBytes, previousChangeId: version?.changeId ?? null });
    }
  } });
  // A missing base row alone never proves a deletion. For first home, use
  // only a winning native tombstone at or below the original admitted cut.
  const deletes: ReleaseSeedCandidate[] = [];
  if (args.request.phase === "first-home") {
    for (const [family, winners] of versions) {
      const { key: column } = DESCRIPTORS[family];
      const base = db.prepare(`SELECT 1 FROM main.${family} WHERE ${column}=?`);
      for (const version of winners.values()) {
        checkDeadline();
        if (version.deleted !== 1 || !isFirstHomeWinner(args, version) || base.get(version.rowKey)) continue;
        const max = Number.MAX_SAFE_INTEGER;
        const record: RecordChange = { seq: max, entity: family, rowKey: version.rowKey, changeId: "0".repeat(32), op: "delete", body: null,
          writerSession: home.sessionId, writerEpoch: max, schema: 14, clock: { ms: max, count: max, machine: target.machineId, stream: target.streamId } };
        try { assertRecordChange(record, target.storeKey); } catch { throw new SessionRowHold("nonportable-row"); }
        const point = seedPoint(family, version.rowKey.slice(home.sessionId.length + 1));
        if (after && compareSeedPoints(point, after) <= 0) continue;
        deletes.push({ point, rowKey: version.rowKey, bodyDigest: null, wireBytes: Buffer.byteLength(JSON.stringify(record)) + 1,
          previousChangeId: version.changeId });
      }
    }
  }
  return { projectionDigest: projection.digest("hex"), versionsDigest,
    candidates: live.concat(deletes).sort((a, b) => compareSeedPoints(a.point, b.point)) };
}

function seedBatch(candidates: readonly ReleaseSeedCandidate[], target: SessionRowPin): ReleaseSeedCandidate[] {
  const headerBytes = releaseBatchHeaderBytes(target);
  let bytes = headerBytes + String(SEED_ITEMS).length - 1; // Reserve the wider count in a multi-row header.
  const batch: ReleaseSeedCandidate[] = [];
  for (const row of candidates) {
    if (headerBytes + row.wireBytes > HARD_BATCH_BYTES) throw new SessionRowHold("limit-exceeded");
    if (batch.length === SEED_ITEMS || (batch.length && bytes + row.wireBytes > SEED_TARGET_BYTES)) break;
    bytes += row.wireBytes;
    batch.push(row);
  }
  return batch;
}

function appendReleaseSeed(db: Db, home: SeedHome, rows: readonly ReleaseSeedCandidate[], after: number, checkDeadline: () => void): void {
  const append = db.prepare(`INSERT INTO main.roam_changes
    (change_id, entity, row_key, op, hlc_ms, hlc_count, origin_machine, origin_stream, writer_session, writer_epoch, schema_version, body_json)
    SELECT lower(hex(randomblob(16))), ?, ?, ?, hlc_ms, hlc_count, machine_id, stream_id, ?, ?, 14, ? FROM main.roam_meta WHERE id=1`);
  const version = db.prepare(`INSERT INTO main.roam_versions
    SELECT entity, row_key, change_id, hlc_ms, hlc_count, origin_machine, origin_stream, op='delete' FROM main.roam_changes WHERE seq=?
    ON CONFLICT(entity,row_key) DO UPDATE SET change_id=excluded.change_id, hlc_ms=excluded.hlc_ms, hlc_count=excluded.hlc_count,
      origin_machine=excluded.origin_machine, origin_stream=excluded.origin_stream
    WHERE roam_versions.change_id=? AND roam_versions.deleted=excluded.deleted
      AND (roam_versions.hlc_ms, roam_versions.hlc_count) < (excluded.hlc_ms, excluded.hlc_count)`);
  const puts = new Map(SESSION_ROW_ENTITIES.map(family => {
    const descriptor = DESCRIPTORS[family];
    return [family, db.prepare(`SELECT json_object(${projection(descriptor)}) FROM main.${family} AS source WHERE source.${descriptor.key}=?`).pluck()];
  }));
  let seq = after;
  for (const row of rows) {
    checkDeadline();
    const { family } = row.point;
    const body = row.bodyDigest === null ? null : puts.get(family)!.get(row.rowKey);
    if (body !== null && typeof body !== "string") throw new SessionRowHold("cut-changed");
    advanceSeedClock(db);
    const op = body === null ? "delete" : "put";
    const added = append.run(family, row.rowKey, op, home.sessionId, home.homeEpoch, body);
    if (added.changes !== 1 || Number(added.lastInsertRowid) !== ++seq || version.run(seq, row.previousChangeId).changes !== 1) {
      throw new SessionRowHold("cut-changed");
    }
  }
}

function readSeedEffects(db: Db, args: SeedStoreRequest, after: number, count: number, checkDeadline: () => void): SeedEffect[] {
  if (!counter(after + count)) throw new SessionRowHold("cut-changed");
  const { target, request: { home } } = args;
  const statement = db.prepare(`SELECT c.seq,c.entity AS family,c.row_key AS rowKey,c.change_id AS changeId,c.hlc_ms AS ms,c.hlc_count AS count,c.op,
    CASE WHEN octet_length(c.body_json)<=? THEN CAST(c.body_json AS BLOB) END AS body
    FROM main.roam_changes AS c CROSS JOIN main.roam_versions AS v ON ${VERSION_LEDGER_MATCH}
    WHERE c.seq>? AND c.seq<=? AND c.origin_machine=? AND c.origin_stream=? AND c.writer_session=? AND c.writer_epoch=? ORDER BY c.seq`);
  const effects: SeedEffect[] = [];
  let bytes = 0;
  for (const row of statement.iterate(HARD_BATCH_BYTES, after, after + count, target.machineId, target.streamId, home.sessionId, home.homeEpoch) as
    IterableIterator<Omit<SeedEffect, "bodyDigest"> & { op: string; body: Buffer | null }>) {
    checkDeadline();
    const { op, body, ...effect } = row;
    bytes += body?.length ?? 0;
    if (bytes > HARD_BATCH_BYTES || !isSessionRowEntity(effect.family) || !effect.rowKey.startsWith(`${home.sessionId}/`) ||
        effect.seq !== after + effects.length + 1 || !counter(effect.ms) || !counter(effect.count) ||
        (op === "put" ? !Buffer.isBuffer(body) : op !== "delete" || body !== null)) throw new SessionRowHold("cut-changed");
    effects.push({ ...effect, bodyDigest: body ? bodyDigest(body) : null });
  }
  if (effects.length !== count) throw new SessionRowHold("cut-changed");
  return effects;
}

function seedReceipt(args: SeedStoreRequest, progress: SeedProgress, readBack: SeedReadBack, effects: SeedEffect[]): SeedReceipt {
  const { target, releaseId, requestDigest, request: { home, seedCut, step } } = args;
  const unsigned = { version: 1, action: "seed-store", target, releaseId, requestDigest, ...step, ...progress,
    proof: { home, sourceCut: seedCut, seedDigest: releaseDigest("seed", { readBack, effects }) } } as const;
  return { ...unsigned, receiptDigest: releaseDigest("receipt", unsigned) };
}

function decodeStoredSeed(row: SeedReceiptRow): SeedProgress & { readBack: SeedReadBack } {
  try {
    if (typeof row.receipt_json !== "string") throw new Error("invalid receipt size");
    const { receipt: { status, boundary }, readBack: { after, projectionDigest, versionsDigest } } = JSON.parse(row.receipt_json) as SavedSeed;
    if (!counter(after) || !digest(projectionDigest) || !digest(versionsDigest)) throw new Error("invalid seed state");
    const readBack = { after, projectionDigest, versionsDigest };
    if (status === "complete" && boundary === null && row.step_index === 0) return { status, boundary, readBack };
    if (!boundary || (status !== "progress" && status !== "complete")) throw new Error("invalid seed status");
    const { family, through, committedRows } = boundary;
    if (!counter(committedRows) || committedRows > SEED_ITEMS || (status === "progress" && committedRows === 0) ||
        !isSessionRowEntity(family) || (family === "status_pull_requests" ? typeof through !== "string" || !through : !counter(through) || through === 0)) {
      throw new Error("invalid seed boundary");
    }
    return { status, boundary: { family, through, committedRows } as SeedBoundary, readBack };
  } catch {
    throw new SessionRowHold("step-conflict");
  }
}

function verifyStoredSeed(db: Db, args: SeedStoreRequest, binding: string, row: SeedReceiptRow, previous: SeedReceiptRow | undefined,
  checkDeadline: () => void): SavedSeed {
  if (row.binding_json !== binding) throw new SessionRowHold("step-conflict");
  const { readBack, status, boundary } = decodeStoredSeed(row);
  const predecessor = previous && decodeStoredSeed(previous);
  if (row.step_index === 0 ? readBack.after !== args.request.seedCut.through :
      !predecessor || predecessor.status !== "progress" || previous?.binding_json !== binding ||
      !digest(previous?.receipt_digest) || readBack.after !== predecessor.readBack.after + predecessor.boundary.committedRows) {
    throw new SessionRowHold("step-conflict");
  }
  const { requestDigest: _digest, ...base } = args;
  const atStep = { ...base, request: { ...args.request, step: { workId: args.request.step.workId,
    index: row.step_index, previousReceiptDigest: previous?.receipt_digest ?? null } } };
  const requestDigest = releaseDigest("request", atStep);
  if (row.request_digest !== requestDigest) throw new SessionRowHold("step-conflict");
  const effects = readSeedEffects(db, args, readBack.after, boundary?.committedRows ?? 0, checkDeadline);
  const last = effects.at(-1);
  const point = last ? seedPoint(last.family, last.rowKey.slice(args.request.home.sessionId.length + 1)) : predecessor?.boundary ?? null;
  if (point?.family !== boundary?.family || point?.through !== boundary?.through) throw new SessionRowHold("cut-changed");
  const progress: SeedProgress = status === "progress" && boundary ? { status, boundary } : { status: "complete", boundary };
  const receipt = seedReceipt({ ...atStep, requestDigest }, progress, readBack, effects);
  if (receipt.receiptDigest !== row.receipt_digest || releaseJson({ receipt, readBack }) !== row.receipt_json) throw new SessionRowHold("cut-changed");
  return { receipt, readBack };
}

/** Seed one bounded step for the fenced owner. The adapter proves the physical
 * pin, approved cut projection, and E evidence. Only this operation's own
 * receipted ledger suffix may differ from that original cut on continuation. */
export function seedStore(db: Db, args: SeedStoreRequest, guard: () => void): SeedStoreResult {
  const { target, releaseId, requestDigest, hubMachineId, manifestDigest, request } = args;
  const { activationDigest, prepareReceiptDigest, seedCut, ownerProofDigest, home, phase, step } = request;
  const { instanceDigest, ...store } = target;
  const base = { version: 1, action: "seed-store", releaseId, requestDigest } as const;
  let lastReceiptDigest: string | null = null;
  const held = (code: SessionRowHoldCode): SeedStoreResult => ({ ...base, target: store, status: "held", code, lastReceiptDigest, feed: null });
  if (!counter(step.index) || (step.index === 0) !== (step.previousReceiptDigest === null)) return held("step-conflict");
  if (step.index >= SEED_STEPS) return held("limit-exceeded");
  if (releaseJson(seedCut.source) !== releaseJson(target)) return held("store-changed");
  if (home.machineId !== target.machineId) return held("home-changed");
  try {
    return withSessionRowEffect(db, store, guard, ({ checkDeadline, recheck }) => {
      const { sessionId, homeEpoch } = home;
      if (!db.prepare("SELECT 1 FROM main.roam_sessions WHERE session_id=? AND state='active' AND epoch=?").get(sessionId, homeEpoch)) {
        throw new SessionRowHold("home-changed");
      }
      assertPreparedSessionRows(db, args, activationDigest, prepareReceiptDigest);
      const homeKey = releaseDigest("seed-home", [store.machineId, store.storeKey, store.streamId, instanceDigest, sessionId, homeEpoch]);
      const binding = releaseJson({ target, hubMachineId, manifestDigest, phase, activationDigest, prepareReceiptDigest, home, seedCut, ownerProofDigest, homeKey });
      const index = namedSchemaObject(db, SEED_HOME_INDEX);
      if (index ? index.sql !== CREATE_SEED_HOME_INDEX : db.prepare(`SELECT 1 FROM main.${SESSION_ROW_RECEIPTS} WHERE action='seed-store' LIMIT 1`).get()) {
        throw new SessionRowHold("layout-drift");
      }
      const fact = index && db.prepare(`SELECT release_id,work_id FROM main.${SESSION_ROW_RECEIPTS}
        WHERE ${SEED_START} AND ${SEED_HOME_KEY}=?`).get(homeKey) as { release_id: string; work_id: string } | undefined;
      if (fact && (fact.release_id !== releaseId || fact.work_id !== step.workId)) throw new SessionRowHold("step-conflict");
      const work = [releaseId, step.workId] as const;
      const rows = `SELECT step_index, request_digest, receipt_digest, binding_json,
        CASE WHEN octet_length(receipt_json)<=${SEED_RECEIPT_BYTES} THEN receipt_json END AS receipt_json
        FROM main.${SESSION_ROW_RECEIPTS} WHERE release_id=? AND action='seed-store' AND work_id=?`;
      const find = db.prepare(`${rows} AND step_index=?`);
      const read = (index: number) => find.get(...work, index) as SeedReceiptRow | undefined;
      const latest = db.prepare(`${rows} ORDER BY step_index DESC LIMIT 1`).get(...work) as SeedReceiptRow | undefined;
      if (Boolean(latest) !== Boolean(fact) || (latest &&
          (!counter(latest.step_index) || latest.step_index >= SEED_STEPS ||
           db.prepare(`SELECT count(*) FROM main.${SESSION_ROW_RECEIPTS} WHERE release_id=? AND action='seed-store' AND work_id=?`).pluck().get(...work) !== latest.step_index + 1))) {
        throw new SessionRowHold("step-conflict");
      }
      const tip = latest && verifyStoredSeed(db, args, binding, latest, read(latest.step_index - 1), checkDeadline);
      const replay = latest && step.index <= latest.step_index ? read(step.index) : undefined;
      if (latest && step.index <= latest.step_index && replay?.request_digest !== requestDigest) throw new SessionRowHold("step-conflict");
      if (!replay && (tip ? tip.receipt.status !== "progress" || step.index !== tip.receipt.index + 1 ||
          step.previousReceiptDigest !== tip.receipt.receiptDigest : step.index !== 0)) throw new SessionRowHold("step-conflict");
      const after = tip ? tip.readBack.after + (tip.receipt.boundary?.committedRows ?? 0) : seedCut.through;
      const head = through(db);
      if (head !== after || after - seedCut.through > SEED_STEPS * SEED_ITEMS ||
          (seedCut.through !== 0 && !db.prepare("SELECT 1 FROM main.roam_changes WHERE seq=?").get(seedCut.through)) ||
          db.prepare("SELECT count(*) FROM main.roam_changes WHERE seq>?").pluck().get(seedCut.through) !== after - seedCut.through) {
        throw new SessionRowHold("cut-changed");
      }
      const { projectionDigest, versionsDigest, candidates } = scanSeedOwner(db, args, tip?.receipt.boundary ?? null, checkDeadline);
      if (tip && (tip.readBack.projectionDigest !== projectionDigest || tip.readBack.versionsDigest !== versionsDigest)) {
        throw new SessionRowHold("cut-changed");
      }
      lastReceiptDigest = tip?.receipt.receiptDigest ?? null;
      if (replay) return tip?.receipt.index === step.index ? tip.receipt : verifyStoredSeed(db, args, binding, replay, read(step.index - 1), checkDeadline).receipt;
      const batch = seedBatch(candidates, target);
      const more = batch.length < candidates.length;
      if (more && step.index + 1 === SEED_STEPS) throw new SessionRowHold("limit-exceeded");
      const point = batch.at(-1)?.point ?? tip?.receipt.boundary ?? null;
      const boundary = point ? { ...point, committedRows: batch.length } : null;
      const progress: SeedProgress = more && boundary ? { status: "progress", boundary } : { status: "complete", boundary };
      recheck();
      if (!index) db.exec(CREATE_SEED_HOME_INDEX);
      appendReleaseSeed(db, home, batch, after, checkDeadline);
      const effects = readSeedEffects(db, args, after, batch.length, checkDeadline);
      if (effects.some((row, i) => row.family !== batch[i].point.family || row.rowKey !== batch[i].rowKey || row.bodyDigest !== batch[i].bodyDigest)) {
        throw new SessionRowHold("cut-changed");
      }
      const readBack = { after, projectionDigest, versionsDigest: batch.length ? seedVersions(db, sessionId, checkDeadline) : versionsDigest };
      const receipt = seedReceipt(args, progress, readBack, effects);
      const saved = releaseJson({ receipt, readBack });
      db.prepare(`INSERT INTO main.${SESSION_ROW_RECEIPTS}
        (release_id,action,work_id,step_index,request_digest,receipt_digest,binding_json,receipt_json) VALUES (?,?,?,?,?,?,?,?)`)
        .run(releaseId, base.action, step.workId, step.index, requestDigest, receipt.receiptDigest, binding, saved);
      const observed = read(step.index);
      if (!observed || observed.request_digest !== requestDigest || observed.binding_json !== binding ||
          observed.receipt_digest !== receipt.receiptDigest || observed.receipt_json !== saved) throw new SessionRowHold("step-conflict");
      return receipt;
    });
  } catch (error) {
    return held(sessionRowHoldCode(error));
  }
}

export function enableMemoryCapture(db: Db, key: StoreKey): void {
  const scope: Scope = key === "global" ? "global" : "repo";
  checkKey(key, scope);
  const entity: Entity = scope === "global" ? "global_memory" : "memory";
  const descriptor = DESCRIPTORS[entity];
  const problem = db.raw.transaction(() => {
    const unsafe = checkLayout(db, scope);
    if (unsafe) return unsafe;
    enableStore(db, key);
    const rows = db.prepare(`SELECT source.${descriptor.key} AS row_key FROM ${descriptor.table} AS source
      WHERE NOT EXISTS (SELECT 1 FROM roam_versions AS version WHERE version.entity = ? AND version.row_key = source.${descriptor.key})
      ORDER BY source.${descriptor.key}`).all(entity) as Array<{ row_key: string }>;
    for (const row of rows) appendSeed(db, entity, descriptor, row.row_key, null, null);
    through(db);
    return null;
  }).immediate();
  if (problem) throw new Error(`Roaming capture is unsafe: ${problem}`);
}
