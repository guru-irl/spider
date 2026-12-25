import { SCHEMA_VERSION } from "../schema-version";
import type { Db } from "../db";
import { isSessionRowEntity, SESSION_ROW_ENTITIES, type SessionRowEntity } from "../session-row-keys";
import { DESCRIPTORS, ordinaryDescriptors } from "./descriptors";
import { sessionRowsActive, validateRoamLayout } from "./layout";
import { validUnicode } from "./hlc";
import { LEDGER_DESCRIPTORS, LEDGER_ENTITIES, ledgerOwnerSql, type LedgerEntity } from "./ledger-descriptors";
import { assignStoreKey, ledgerSeedAll, ledgerSeedPage, type LedgerSeedCandidate, type LedgerSeedOwner } from "./ledger-seed";
import { assertLocalUnprovedRows, assertUnprovedSeed, closeNativeEnrollment, isUnprovedSeed, nativeSeedProject, readUpgrade } from "./upgrade-state";
import { acknowledgeStore, nativePrefix } from "./upgrade-readback";
import { canonicalScopedJson, readScopedStoreIdentity } from "./scoped-prefix";
import type { Completion, SeedRange } from "./upgrade-contracts";
import type { Descriptor, Entity, Scope, StoreKey } from "./types";

type SessionEntity = "sessions" | "runs" | "run_events" | SessionRowEntity;
const SESSION_ENTITIES: readonly SessionEntity[] = ["sessions", "runs", "run_events", ...SESSION_ROW_ENTITIES];
const BULK_ENTITIES: readonly SessionEntity[] = ["runs", "run_events", "sessions", ...SESSION_ROW_ENTITIES];
const HARD_BATCH_BYTES = 16 * 1024 * 1024;
const SEED_PAGE_BYTES = 2 * 1024 * 1024;
const SEED_PAGE_ROWS = 1024;
const RECENT_CANCELLATION_MS = 10 * 60 * 1000;

export type SeedResult = { complete: boolean; through: number; retryable?: false }
  | { complete: false; through: number; retryable: true; reason: "session too busy to seed" };

class SessionTooBusy extends Error {}

interface SeedCandidate { row_key: string; bytes: number; position: number }

// Pages seed rows in rowid order and a version is never removed, so the next page can start after the last
// committed row. The final check still reads every row; if it finds an earlier one, the next page starts over.
const seededThrough = new WeakMap<Db, Map<string, Map<SessionEntity, number>>>();

function projection(descriptor: Descriptor): string {
  return descriptor.columns.map(column => `'${column}', source.${column}`).join(", ");
}

function seedCandidates(db: Db, entity: SessionEntity, sessionId: string, recentSince?: number, after = Number.MIN_SAFE_INTEGER): IterableIterator<SeedCandidate> {
  const descriptor = DESCRIPTORS[entity];
  const runIsActive = (alias: string) => `(${alias}.status IN ('queued', 'running', 'paused', 'waiting')
    OR (${alias}.status = 'cancelled' AND (${alias}.ended_at IS NULL OR ${alias}.ended_at >= ?)))`;
  const predicate = recentSince === undefined ? ""
    : entity === "runs" ? ` AND ${runIsActive("source")}`
    : entity === "run_events" ? ` AND EXISTS (SELECT 1 FROM runs AS run
        WHERE run.id = source.run_id AND run.session_id = source.session_id AND ${runIsActive("run")})` : "";
  const params: Array<string | number> = [sessionId, after];
  if (recentSince !== undefined && (entity === "runs" || entity === "run_events")) params.push(recentSince);
  params.push(entity);
  return db.prepare(`SELECT source.${descriptor.key} AS row_key, source.rowid AS position,
      length(CAST(json_object(${projection(descriptor)}) AS BLOB)) AS bytes
    FROM ${descriptor.table} AS source WHERE source.${descriptor.sessionColumn} = ? AND source.rowid > ?${predicate}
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

function markProgress(db: Db, sessionId: string, entities: readonly (SessionEntity | LedgerEntity)[], complete: boolean): void {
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
  if (meta.store_key === null) assignStoreKey(db, key);
  db.exec("UPDATE roam_meta SET capture_enabled = 1 WHERE id = 1");
}

/** Returns an error instead of throwing so a newly diagnosed trigger drift persists. */
function checkLayout(db: Db, scope: Scope): string | null {
  const version = db.pragma("user_version");
  if (version !== SCHEMA_VERSION) throw new Error(`Roaming capture requires schema ${SCHEMA_VERSION}`);
  const layout = validateRoamLayout(db, scope);
  return layout.captureSafe ? null : layout.diagnostic ?? "Store is not roamable";
}

function appendSeed(db: Db, row: { entity: Entity; row_key: string } | LedgerSeedCandidate,
  sessionId: string | null, epoch: number | null): void {
  db.exec(`UPDATE roam_meta SET (hlc_ms, hlc_count) = (
    WITH sample(ms) AS (SELECT CAST(unixepoch('subsec') * 1000 AS INTEGER))
    SELECT max(roam_meta.hlc_ms, sample.ms),
      CASE WHEN sample.ms > roam_meta.hlc_ms THEN 0 ELSE roam_meta.hlc_count + 1 END FROM sample
  ) WHERE id = 1`);
  const insert = `INSERT INTO roam_changes
    (change_id, entity, row_key, op, hlc_ms, hlc_count, origin_machine, origin_stream, writer_session, writer_epoch, schema_version, body_json)
    SELECT lower(hex(randomblob(16))), ?, ?, 'put', meta.hlc_ms, meta.hlc_count,
      meta.machine_id, meta.stream_id, ?, ?, ?, `;
  const args = [row.entity, row.row_key, sessionId, epoch, SCHEMA_VERSION];
  if ("body_json" in row) {
    db.prepare(`${insert}? FROM roam_meta AS meta WHERE meta.id = 1`).run(...args, row.body_json);
  } else {
    const descriptor = DESCRIPTORS[row.entity];
    db.prepare(`${insert}json_object(${projection(descriptor)})
      FROM ${descriptor.table} AS source CROSS JOIN roam_meta AS meta
      WHERE source.${descriptor.key} = ? AND meta.id = 1`).run(...args, row.row_key);
  }
  db.exec(`INSERT INTO roam_versions
    SELECT entity, row_key, change_id, hlc_ms, hlc_count, origin_machine, origin_stream, 0
    FROM roam_changes WHERE seq = last_insert_rowid()
    ON CONFLICT(entity, row_key) DO UPDATE SET change_id=excluded.change_id, hlc_ms=excluded.hlc_ms, hlc_count=excluded.hlc_count,
      origin_machine=excluded.origin_machine, origin_stream=excluded.origin_stream, deleted=0`);
}

function through(db: Db): number {
  const seq = (db.prepare("SELECT coalesce(max(seq), 0) AS seq FROM roam_changes").get() as { seq: number }).seq;
  if (!Number.isSafeInteger(seq) || seq < 0) throw new Error("Roaming sequence out of range");
  return seq;
}

export function seedSession(db: Db, sessionId: string, epoch: number, key: StoreKey, limit: number, global?: Db): SeedResult {
  if (!validUnicode(sessionId) || !validUnicode(key)) throw new Error("Invalid Ledger seed identity");
  checkKey(key, "worktree");
  if (!sessionId || !Number.isSafeInteger(epoch) || epoch < 1 || !Number.isSafeInteger(limit) || limit < 1) {
    throw new Error("Invalid session seed arguments");
  }
  const nested = db.raw.inTransaction;
  const absent = isUnprovedSeed(db, key, sessionId);
  // Fresh fleets and older standalone callers keep their original local seed
  // path. An upgraded catalog must instead prove absence under both locks.
  const localFresh = absent && readUpgrade(db).kind === "fresh";
  const globalKind = localFresh && global ? readUpgrade(global).kind : undefined;
  const standalone = localFresh && (!global || globalKind === "fresh" || globalKind === "noLegacy");
  const unproved = absent && !standalone;
  if (unproved && (!global || global.raw.inTransaction || nested)) throw new Error("Unproved seed requires an independent global store");
  let enrollment: Completion | undefined;
  let result: { complete: boolean; through: number; positions?: Map<SessionEntity, number> } | { error: string };
  // Read the settled history before taking the write lock, not while others wait for it.
  // The transaction repeats every check and reports the first real failure.
  if (!nested && !absent) try { if (nativeSeedProject(db)) nativePrefix(db, key); } catch { /* reported below */ }
  try {
    const page = () => db.raw.transaction(() => {
      const problem = checkLayout(db, "worktree");
      if (problem) return { error: problem } as const;
      if (!absent && readUpgrade(db).kind === "fresh") {
        const assigned = db.prepare("SELECT store_key FROM roam_meta WHERE id=1").pluck().get();
        if (assigned !== null && assigned !== key) throw new Error("Roaming store key cannot change");
        throw new Error("Fresh store absence proof is unavailable");
      }
      if ((unproved || standalone) && !isUnprovedSeed(db, key, sessionId)) throw new Error("Seed authority changed");
      if (unproved) assertUnprovedSeed(db, global!, sessionId, epoch, key);
      else if (standalone && epoch === 1) assertLocalUnprovedRows(db, sessionId, readUpgrade(db).machine);
      const project = nativeSeedProject(db);
      if (project && nested) throw new Error("Native enrollment requires its own commit");
      enableStore(db, key);
      const optionalActive = sessionRowsActive(db);
      const descriptors = ordinaryDescriptors(SCHEMA_VERSION);
      const captured = (entity: SessionEntity) => Object.hasOwn(descriptors, entity) && (optionalActive || !isSessionRowEntity(entity));
      const sessionEntities = SESSION_ENTITIES.filter(captured);
      const state = db.prepare("SELECT epoch, state FROM roam_sessions WHERE session_id = ?").get(sessionId) as { epoch: number; state: string } | undefined;
      if (state && (state.epoch !== epoch || state.state !== "active")) throw new Error("Session membership is not active at the requested epoch");
      if (!state) db.prepare("INSERT INTO roam_sessions (session_id, epoch, state) VALUES (?, ?, 'active')").run(sessionId, epoch);
      const started = db.prepare("SELECT 1 FROM roam_seed_progress WHERE session_id = ? LIMIT 1").get(sessionId);
      // The first active set is atomic. Drain older runs before their Ledger bindings.
      const target = Math.min(limit, unproved ? SEED_PAGE_BYTES : HARD_BATCH_BYTES);
      const entities = started ? BULK_ENTITIES.filter(captured) : sessionEntities;
      const recentSince = started ? undefined : Date.now() - RECENT_CANCELLATION_MS;
      let bytes = 0;
      const candidates: Array<{ entity: SessionEntity; row_key: string }> = [];
      const positions = new Map(started ? seededThrough.get(db)?.get(sessionId) : undefined);
      let left = false;
      select: for (const entity of entities) {
        for (const row of seedCandidates(db, entity, sessionId, recentSince, positions.get(entity))) {
          if (!started && (bytes + row.bytes > (unproved ? SEED_PAGE_BYTES : HARD_BATCH_BYTES) ||
              unproved && candidates.length >= SEED_PAGE_ROWS)) throw new SessionTooBusy();
          if (row.bytes > (unproved ? SEED_PAGE_BYTES : HARD_BATCH_BYTES)) {
            throw new Error(`Roaming row ${entity}/${row.row_key} exceeds the ${unproved ? "seed" : "hard seed"} limit`);
          }
          if (started && candidates.length && (bytes + row.bytes > target || unproved && candidates.length >= SEED_PAGE_ROWS)) { left = true; break select; }
          candidates.push({ entity, row_key: row.row_key });
          if (started) positions.set(entity, row.position);
          bytes += row.bytes;
          if (started && bytes >= target) break select;
        }
      }
      for (const row of candidates) appendSeed(db, row, sessionId, epoch);
      const ordinary = !left && !hasUnversionedRows(db, sessionId, sessionEntities);
      markProgress(db, sessionId, sessionEntities, ordinary);
      let complete: boolean;
      const enrolled = db.prepare("SELECT 1 FROM main.roam_ledger_upgrade WHERE k=?").get(canonicalScopedJson(["root", key, sessionId]));
      if (project && !unproved && !enrolled) {
        const owner = { project: key, sessionId, epoch };
        const rows = ordinary ? ledgerSeedAll(db, owner) : ledgerSeedPage(db, owner, 1, 1).rows, after = through(db);
        if (ordinary) for (const row of rows) appendSeed(db, row, sessionId, epoch);
        complete = ordinary;
        markProgress(db, sessionId, LEDGER_ENTITIES, complete);
        if (complete) enrollment = closeNativeEnrollment(db, project, key, sessionId, after);
      } else {
        // Even a full ordinary page must validate the owner before committing membership.
        const remaining = target - bytes;
        const slots = unproved ? SEED_PAGE_ROWS - candidates.length : 256;
        const page = ledgerSeedPage(db, { project: key, sessionId, epoch }, ordinary ? Math.max(1, remaining) : 1, Math.min(256, Math.max(1, slots)));
        if (unproved && page.rows.some(row => row.bytes > SEED_PAGE_BYTES)) throw new Error("Ledger row exceeds the seed limit");
        // A first row can exceed the soft target only on an otherwise empty page.
        const fits = (!unproved || slots > 0 || !page.rows.length) && (!bytes || !page.rows.length || page.rows[0].bytes <= remaining);
        if (ordinary && fits) {
          for (const row of page.rows) appendSeed(db, row, sessionId, epoch);
        }
        complete = ordinary && fits && page.complete;
        markProgress(db, sessionId, LEDGER_ENTITIES, complete);
        if (complete && project && !unproved) enrollment = closeNativeEnrollment(db, project, key, sessionId);
      }
      return { complete, through: through(db), positions: candidates.length ? positions : undefined } as const;
    }).immediate();
    result = unproved ? global!.raw.transaction(page).immediate() : page();
  } catch (error) {
    if (error instanceof SessionTooBusy) {
      return { complete: false, through: through(db), retryable: true, reason: "session too busy to seed" };
    }
    throw error;
  }
  if ("error" in result) throw new Error(`Roaming capture is unsafe: ${result.error}`);
  if (enrollment) {
    const ack = acknowledgeStore(db, [enrollment], readScopedStoreIdentity(db));
    if (ack.entries[0]?.kind !== "verified") throw new Error("Native enrollment readback held");
  }
  // An outer transaction can still undo a nested page.
  if (!nested) {
    let sessions = seededThrough.get(db);
    if (!sessions) seededThrough.set(db, sessions = new Map());
    if (result.positions && !result.complete) sessions.set(sessionId, result.positions);
    else sessions.delete(sessionId);
  }
  return { complete: result.complete, through: result.through };
}

export function enableMemoryCapture(db: Db, key: StoreKey): void {
  if (!validUnicode(key)) throw new Error("Invalid Ledger seed identity");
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
    for (const row of rows) appendSeed(db, { entity, row_key: row.row_key }, null, null);
    through(db);
    return null;
  }).immediate();
  if (problem) throw new Error(`Roaming capture is unsafe: ${problem}`);
}

/** Seed exactly one converted home inside its caller's migration transaction. */
export function seedConvertedWork(db: Db, owner: LedgerSeedOwner): SeedRange {
  if (!db.raw.inTransaction) throw new Error("Converted seed requires a transaction");
  const after = through(db);
  const meta = db.prepare("SELECT machine_id,stream_id FROM roam_meta WHERE id=1").get() as
    { machine_id: string; stream_id: string } | undefined;
  if (!meta?.machine_id || !meta.stream_id) throw new Error("Converted seed has no origin");
  const ledgerPlaceholders = LEDGER_ENTITIES.map(() => "?").join(",");
  if (db.prepare(`SELECT 1 FROM roam_changes WHERE writer_session=? AND entity IN (${ledgerPlaceholders}) LIMIT 1`)
      .get(owner.sessionId, ...LEDGER_ENTITIES)) throw new Error("Converted seed already has Ledger history");
  if (db.prepare(`SELECT 1 FROM roam_versions v LEFT JOIN roam_changes c ON c.change_id=v.change_id
      WHERE v.entity IN (${ledgerPlaceholders}) AND (c.change_id IS NULL OR c.entity<>v.entity OR c.row_key<>v.row_key) LIMIT 1`)
      .get(...LEDGER_ENTITIES)) throw new Error("Converted seed has an untraceable Ledger version");

  const counts = new Map<LedgerEntity, number>();
  for (const entity of LEDGER_ENTITIES) {
    const descriptor = LEDGER_DESCRIPTORS[entity];
    const where = `${ledgerOwnerSql(descriptor.owner, "source", "project")} = ? AND
      ${ledgerOwnerSql(descriptor.owner, "source", "session_id")} = ?`;
    const count = db.prepare(`SELECT count(*) FROM ${descriptor.table} AS source WHERE ${where}`).pluck()
      .get(owner.project, owner.sessionId) as number;
    counts.set(entity, count);
    if (db.prepare(`SELECT 1 FROM ${descriptor.table} AS source JOIN roam_versions AS v
      ON v.entity = ? AND v.row_key = source.${descriptor.key} WHERE ${where} LIMIT 1`)
      .get(entity, owner.project, owner.sessionId)) throw new Error("Converted seed already has versions");
  }
  const n = counts.get("ledger_work")!;
  for (const entity of LEDGER_ENTITIES) {
    const expected = entity === "ledger_owners" ? Number(n > 0)
      : entity === "ledger_work" || entity === "ledger_events" || entity === "ledger_operations" ? n : 0;
    if (counts.get(entity) !== expected) throw new Error("Invalid converted seed rows");
  }
  if (n) {
    const state = db.prepare("SELECT revision,next_number FROM ledger_owners WHERE project=? AND session_id=?")
      .get(owner.project, owner.sessionId) as { revision: number; next_number: number } | undefined;
    if (!state || state.revision !== n || state.next_number !== n + 1) throw new Error("Invalid converted seed owner");
  }

  for (;;) {
    const page = ledgerSeedPage(db, owner, HARD_BATCH_BYTES);
    for (const row of page.rows) appendSeed(db, row, owner.sessionId, owner.epoch);
    if (page.complete) break;
  }
  const end = through(db);
  const rows = db.prepare(`SELECT c.seq,c.change_id,c.origin_machine,c.origin_stream,c.writer_session,c.writer_epoch,c.schema_version,
    v.change_id AS version_id,v.deleted AS tombstone
    FROM roam_changes c LEFT JOIN roam_versions v ON v.entity=c.entity AND v.row_key=c.row_key
    WHERE c.seq>? ORDER BY c.seq`).all(after) as Array<{
      seq: number; change_id: string; origin_machine: string; origin_stream: string; writer_session: string;
      writer_epoch: number; schema_version: number; version_id: string | null; tombstone: number | null;
    }>;
  const expected = n ? 1 + 3 * n : 0;
  if (rows.length !== expected || end !== after + expected || rows.some((row, i) => row.seq !== after + i + 1 ||
      row.origin_machine !== meta.machine_id || row.origin_stream !== meta.stream_id || row.writer_session !== owner.sessionId ||
      row.writer_epoch !== owner.epoch || row.schema_version !== SCHEMA_VERSION || row.version_id !== row.change_id || row.tombstone !== 0) ||
      new Set(rows.map(row => row.change_id)).size !== rows.length) throw new Error("Incomplete converted seed");
  return { after, through: end, ids: rows.map(row => row.change_id) };
}
