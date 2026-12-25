import { setImmediate } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import type { Db } from "../db";
import { SESSION_ROW_ENTITIES } from "../session-row-keys";
import { SCHEMA_VERSION } from "../schema-version";
import { HARD_BATCH_BYTES, isRoamUuid, storeScope } from "./codec";
import { DESCRIPTORS } from "./descriptors";
import { validUnicode } from "./hlc";
import { LEDGER_DESCRIPTORS, LEDGER_ENTITIES, ledgerOwnerSql } from "./ledger-descriptors";
import { LEDGER_SEED_ORDER } from "./ledger-seed";
import { sessionRowsActive, validateRoamLayout } from "./layout";
import { localEntries, readLocal, writeLocal } from "./local-state";
import { seedSession } from "./seed";
import { readSeedConflict } from "./upgrade-readback";
import { assertLocalUnprovedRows } from "./upgrade-state";
import type { Descriptor, MachineId, StoreKey } from "./types";

export interface SessionStart { rows: number; ledger: number }
type Input = { key: StoreKey; root: string; epoch: number; machine: MachineId; globalDb: Db;
  reusable(start: SessionStart): boolean; pause?(): Promise<void> };
type Phase = "seed" | "preseed" | "events" | "ledger" | "done";
type Progress = { version: 1; key: StoreKey; root: string; epoch: number; machine: MachineId; stream: string;
  phase: Phase; rows: number; cursor: string | null; ledger: number | null; layout: number };
type Meta = { machine_id: string; stream_id: string; store_key: string | null; capture_enabled: number;
  importing: number; roamable: number; problem: string | null; hlc_ms: number; hlc_count: number };
type Candidate = { rowid: string; row_key: string; body_json: string; version_id: string | null; version_deleted: number | null;
  version_ms: number | null; version_count: number | null; version_machine: string | null; version_stream: string | null;
  change_id: string | null; change_entity: string | null; change_key: string | null; change_op: string | null;
  change_ms: number | null; change_count: number | null; change_machine: string | null; change_stream: string | null;
  writer_session: string | null; writer_epoch: number | null; schema_version: number | null; change_body: string | null; wire_json: string | null };

const KIND = "session-start-v1";
const PAGE_ROWS = 128;
const CHECKPOINT_INTERVAL = 32;
const PAGE_BYTES = 2 * 1024 * 1024;
const token = (input: Input) => JSON.stringify([input.key, input.root, input.machine]);
const integer = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
const rowid = (value: unknown): value is string => typeof value === "string" && /^-?(0|[1-9]\d*)$/.test(value) &&
  BigInt(value) >= -(1n << 63n) && BigInt(value) < (1n << 63n);

function through(db: Db): number {
  const value = db.prepare("SELECT coalesce(max(seq),0) FROM roam_changes").pluck().get();
  if (!integer(value)) throw new Error("Invalid roaming sequence");
  return value;
}

function schemaVersion(db: Db): number {
  const version = db.raw.pragma("schema_version", { simple: true });
  if (!integer(version)) throw new Error("Invalid SQLite schema version");
  return version;
}

function assertProgress(value: Progress, input: Input, meta: Meta, head: number, layout: number, changed = false): void {
  if (!value || value.version !== 1 || value.key !== input.key || value.root !== input.root || value.machine !== input.machine ||
      value.epoch !== input.epoch || value.stream !== meta.stream_id || !["seed", "preseed", "events", "ledger", "done"].includes(value.phase) ||
      !integer(value.rows) || value.rows > head || !integer(value.layout) || (!changed && value.layout !== layout) ||
      (value.cursor !== null && !rowid(value.cursor)) ||
      (value.ledger !== null && (!integer(value.ledger) || value.ledger < value.rows || value.ledger > head)) ||
      (value.phase === "done") !== (value.ledger !== null)) throw new Error("Invalid session start progress");
}

function authority(db: Db, input: Input, allowUnseeded: boolean): Meta {
  const meta = db.prepare(`SELECT machine_id,stream_id,store_key,capture_enabled,importing,roamable,problem,hlc_ms,hlc_count
    FROM roam_meta WHERE id=1`).get() as Meta | undefined;
  const global = input.globalDb.prepare("SELECT machine_id,store_key,importing,roamable,problem FROM roam_meta WHERE id=1").get() as
    { machine_id: string; store_key: string | null; importing: number; roamable: number; problem: string | null } | undefined;
  if (!meta || !global || !isRoamUuid(meta.machine_id) || !isRoamUuid(meta.stream_id) || global.machine_id !== meta.machine_id ||
      global.store_key !== "global" || global.importing !== 0 || global.roamable !== 1 || global.problem !== null ||
      meta.importing !== 0 || meta.roamable !== 1 || meta.problem !== null ||
      (meta.store_key !== input.key && !(allowUnseeded && meta.store_key === null)) ||
      (!allowUnseeded && meta.capture_enabled !== 1) || !integer(meta.hlc_ms) || !integer(meta.hlc_count)) {
    throw new Error("Session start store is not ready");
  }
  const session = db.prepare("SELECT parent_session_id,origin_machine FROM sessions WHERE id=?").get(input.root) as
    { parent_session_id: string | null; origin_machine: string } | undefined;
  const state = db.prepare("SELECT epoch,state FROM roam_sessions WHERE session_id=?").get(input.root) as
    { epoch: number; state: string } | undefined;
  if (!session || session.parent_session_id !== null || !isRoamUuid(session.origin_machine) ||
      (state ? state.epoch !== input.epoch || !["active", "frozen"].includes(state.state) : !allowUnseeded || input.epoch !== 1)) {
    throw new Error("Session start requires the current active or frozen owner");
  }
  const home = input.globalDb.prepare("SELECT machine_id,epoch,state,destination FROM session_homes WHERE session_id=?").get(input.root) as
    { machine_id: string; epoch: number; state: string | null; destination: string | null } | undefined;
  if (home && (home.machine_id !== meta.machine_id || home.epoch !== input.epoch || home.destination !== null ||
      (state?.state === "frozen" ? home.state !== "stopped" : home.state !== "running" && home.state !== null))) {
    throw new Error("Session start has a foreign or unsettled home");
  }
  if (!home && input.epoch !== 1) throw new Error("Session start has no current home");
  if (meta.store_key === input.key && readSeedConflict(db, input.key, meta.machine_id, input.root)) throw new Error("Session start has a seed conflict");
  return meta;
}

function atomic<T>(db: Db, input: Input, fn: () => T): T {
  return input.globalDb.raw.transaction(() => db.raw.transaction(fn).immediate()).immediate();
}

function selection(descriptor: Pick<Descriptor, "columns" | "table" | "key">, entity: string, predicate: string, order: string): string {
  const body = descriptor.columns.map(column => `'${column}',source.${column}`).join(",");
  return `SELECT CAST(source.rowid AS TEXT) AS rowid,source.${descriptor.key} AS row_key,json_object(${body}) AS body_json,
    v.change_id AS version_id,v.deleted AS version_deleted,v.hlc_ms AS version_ms,v.hlc_count AS version_count,
    v.origin_machine AS version_machine,v.origin_stream AS version_stream,
    c.change_id,c.entity AS change_entity,c.row_key AS change_key,c.op AS change_op,c.hlc_ms AS change_ms,
    c.hlc_count AS change_count,c.origin_machine AS change_machine,c.origin_stream AS change_stream,
    c.writer_session,c.writer_epoch,c.schema_version,c.body_json AS change_body,c.wire_json
    FROM ${descriptor.table} source LEFT JOIN roam_versions v ON v.entity='${entity}' AND v.row_key=source.${descriptor.key}
    LEFT JOIN roam_changes c ON c.change_id=v.change_id WHERE ${predicate} ORDER BY ${order}`;
}

function validateWinner(row: Candidate, entity: string, input: Input, meta: Meta): void {
  if (typeof row.row_key !== "string" || !row.row_key || typeof row.body_json !== "string" || Buffer.byteLength(row.body_json) > HARD_BATCH_BYTES) {
    throw new Error(`Invalid session start row in ${entity}`);
  }
  if (row.version_id === null) throw new Error(`Unproved session start version in ${entity}`);
  if (row.change_id !== row.version_id || row.change_entity !== entity || row.change_key !== row.row_key || row.change_op !== "put" ||
      row.version_deleted !== 0 || row.version_ms !== row.change_ms || row.version_count !== row.change_count ||
      row.version_machine !== row.change_machine || row.version_stream !== row.change_stream ||
      (row.writer_session !== input.root && !(row.schema_version === 14 && row.writer_session === null)) ||
      (row.writer_epoch !== null && (!integer(row.writer_epoch) || row.writer_epoch < 1 || row.writer_epoch > input.epoch)) ||
      (row.schema_version !== 14 && (row.schema_version !== SCHEMA_VERSION || row.writer_epoch === null)) ||
      (entity.startsWith("ledger_") && row.schema_version !== SCHEMA_VERSION) ||
      (row.schema_version === SCHEMA_VERSION && row.writer_epoch === input.epoch &&
        (row.change_machine !== meta.machine_id || row.change_stream !== meta.stream_id)) ||
      !integer(row.version_ms) || !integer(row.version_count) || row.version_ms > meta.hlc_ms ||
      (row.version_ms === meta.hlc_ms && row.version_count > meta.hlc_count)) throw new Error(`Unproved session start version in ${entity}`);
  if (row.body_json === row.change_body) return;
  const live = JSON.parse(row.body_json) as Record<string, unknown>;
  const prior = row.change_body === null ? null : JSON.parse(row.change_body) as Record<string, unknown>;
  if (entity === "run_events" && prior && live.type === prior.type &&
      ["child_transcript", "child_supervisor", "chain_steps"].includes(String(live.type))) {
    for (const column of ["tool", "summary", "payload"]) { delete live[column]; delete prior[column]; }
  }
  if (!isDeepStrictEqual(live, prior)) throw new Error(`Unproved session start content in ${entity}`);
}

function writer(db: Db, input: Input, meta: Meta) {
  let ms = Math.max(Date.now(), meta.hlc_ms), count = ms === meta.hlc_ms ? meta.hlc_count : -1;
  const append = db.prepare(`INSERT INTO roam_changes(change_id,entity,row_key,op,hlc_ms,hlc_count,origin_machine,origin_stream,
    writer_session,writer_epoch,schema_version,body_json,wire_json) VALUES (lower(hex(randomblob(16))),?,?,'put',?,?,?,?,?,?,?, ?,?)`);
  const version = db.prepare(`INSERT INTO roam_versions(entity,row_key,change_id,hlc_ms,hlc_count,origin_machine,origin_stream,deleted)
    SELECT entity,row_key,change_id,hlc_ms,hlc_count,origin_machine,origin_stream,0 FROM roam_changes WHERE seq=?
    ON CONFLICT(entity,row_key) DO UPDATE SET change_id=excluded.change_id,hlc_ms=excluded.hlc_ms,hlc_count=excluded.hlc_count,
      origin_machine=excluded.origin_machine,origin_stream=excluded.origin_stream,deleted=0`);
  return {
    put(entity: string, row: Candidate) {
      validateWinner(row, entity, input, meta);
      if (!Number.isSafeInteger(++count)) throw new Error("Session start clock overflow");
      // An imported event body is already portable. The live row can still hold this machine's own local fields.
      const wire = entity === "run_events" ? row.wire_json ?? (row.change_machine && row.change_machine !== meta.machine_id ? row.change_body : null) : null;
      const result = append.run(entity, row.row_key, ms, count, meta.machine_id, meta.stream_id, input.root, input.epoch,
        SCHEMA_VERSION, row.body_json, wire);
      version.run(result.lastInsertRowid);
    },
    finish() { db.prepare("UPDATE roam_meta SET hlc_ms=?,hlc_count=? WHERE id=1").run(ms, Math.max(0, count)); },
  };
}

function writeHead(db: Db, input: Input, meta: Meta): void {
  const append = writer(db, input, meta);
  // A machine without this session may have passed its questions, reports and pull requests as withheld.
  const optional: readonly string[] = sessionRowsActive(db) ? SESSION_ROW_ENTITIES : [];
  for (const entity of ["sessions", "runs", ...(optional as typeof SESSION_ROW_ENTITIES)] as const) {
    const d = DESCRIPTORS[entity];
    let cursor: string | null = null;
    for (;;) {
      const predicate = `source.${d.sessionColumn}=?` + (cursor === null ? "" : " AND source.rowid>CAST(? AS INTEGER)") +
        (optional.includes(entity) ? " AND v.change_id IS NOT NULL" : "");
      const query = selection(d, entity, predicate, "source.rowid") + ` LIMIT ${PAGE_ROWS}`;
      const page = db.prepare(query).all(...(cursor === null ? [input.root] : [input.root, cursor])) as Candidate[];
      if (!page.length) break;
      for (const row of page) append.put(entity, row);
      cursor = page[page.length - 1].rowid;
    }
  }
  append.finish();
}

function seedNeeded(db: Db, root: string): boolean {
  if (db.prepare("SELECT 1 FROM roam_versions WHERE entity='sessions' AND row_key=?").get(root)) return false;
  return !db.prepare(`SELECT 1 FROM roam_changes WHERE writer_session=? AND
    (entity IN ('sessions','runs','run_events') OR entity LIKE 'ledger_%') LIMIT 1`).get(root);
}

// Activation can commit membership before its first seed. A row with old
// history but no winner is damaged, not an unseeded local row.
function interruptedActivation(db: Db, input: Input, meta: Meta): boolean {
  const root = input.root;
  if (input.epoch !== 1 || !db.prepare(`SELECT 1 FROM sessions s JOIN roam_sessions r ON r.session_id=s.id
    WHERE s.id=? AND s.origin_machine=? AND r.epoch=1 AND r.state='active' AND r.move_id IS NULL AND r.freeze_seq IS NULL`)
      .get(root, meta.machine_id) || db.prepare("SELECT 1 FROM roam_seed_progress WHERE session_id=?").get(root) ||
      db.prepare("SELECT 1 FROM roam_versions WHERE entity='sessions' AND row_key=?").get(root) ||
      db.prepare("SELECT 1 FROM roam_changes WHERE entity='sessions' AND row_key=?").get(root)) return false;
  assertLocalUnprovedRows(db, root, meta.machine_id);
  for (const entity of ["runs", "run_events", ...(sessionRowsActive(db) ? SESSION_ROW_ENTITIES : [])] as const) {
    const d = DESCRIPTORS[entity];
    if (db.prepare(`SELECT 1 FROM ${d.table} source WHERE source.${d.sessionColumn}=? AND NOT EXISTS
      (SELECT 1 FROM roam_versions v WHERE v.entity=? AND v.row_key=source.${d.key} AND v.deleted=0) AND EXISTS
      (SELECT 1 FROM roam_changes c WHERE c.entity=? AND c.row_key=source.${d.key}) LIMIT 1`).get(root, entity, entity)) return false;
  }
  for (const entity of LEDGER_ENTITIES) {
    const d = LEDGER_DESCRIPTORS[entity];
    if (db.prepare(`SELECT 1 FROM ${d.table} source WHERE ${ledgerOwnerSql(d.owner, "source", "session_id")}=? AND NOT EXISTS
      (SELECT 1 FROM roam_versions v WHERE v.entity=? AND v.row_key=source.${d.key} AND v.deleted=0) AND EXISTS
      (SELECT 1 FROM roam_changes c WHERE c.entity=? AND c.row_key=source.${d.key}) LIMIT 1`).get(root, entity, entity)) return false;
  }
  return true;
}

/** Writes a start without changing the source rows or exposing an incomplete checkpoint. */
export async function writeSessionStart(db: Db, input: Input): Promise<SessionStart> {
  if (db.raw === input.globalDb.raw || db.raw.inTransaction || input.globalDb.raw.inTransaction || !validUnicode(input.root) || !input.root ||
      !validUnicode(input.key) || storeScope(input.key) !== "worktree" || !Number.isSafeInteger(input.epoch) || input.epoch < 1 ||
      !isRoamUuid(input.machine) || typeof input.reusable !== "function" || (input.pause !== undefined && typeof input.pause !== "function")) {
    throw new Error("Invalid session start request");
  }
  if (db.pragma("user_version") !== SCHEMA_VERSION || !validateRoamLayout(db, "worktree", "inspect").captureSafe) {
    throw new Error("Unsafe session start layout");
  }
  const checkpoint = db.raw.pragma("wal_autocheckpoint", { simple: true });
  if (!integer(checkpoint)) throw new Error("Invalid SQLite checkpoint configuration");
  if (checkpoint) db.raw.pragma("wal_autocheckpoint=0");
  try { return await runStart(db, input, checkpoint !== 0); }
  finally { if (checkpoint) db.raw.pragma(`wal_autocheckpoint=${checkpoint}`); }
}

async function runStart(db: Db, input: Input, manageCheckpoint: boolean): Promise<SessionStart> {
  const key = token(input);
  let wroteHead = false;
  let progress = atomic(db, input, () => {
    if (db.pragma("user_version") !== SCHEMA_VERSION || !validateRoamLayout(db, "worktree", "inspect").captureSafe)
      throw new Error("Unsafe session start layout");
    const meta = authority(db, input, true), head = through(db), layout = schemaVersion(db);
    const saved = readLocal<Progress>(db, KIND, key);
    if (saved && saved.epoch === input.epoch && saved.stream === meta.stream_id) {
      assertProgress(saved, input, meta, head, layout, true);
      if (saved.layout === layout && (saved.phase !== "done" || input.reusable({ rows: saved.rows, ledger: saved.ledger! }))) return saved;
    }
    for (const entry of localEntries<Progress>(db, KIND)) {
      const prior = entry.value;
      if (prior?.key !== input.key || prior.root !== input.root || prior.epoch !== input.epoch ||
          prior.stream !== meta.stream_id || prior.phase !== "done" || prior.layout !== layout) continue;
      assertProgress(prior, { ...input, machine: prior.machine }, meta, head, layout);
      if (input.reusable({ rows: prior.rows, ledger: prior.ledger! })) return prior;
    }
    const membership = db.prepare("SELECT state FROM roam_sessions WHERE session_id=?").get(input.root) as { state: string } | undefined;
    const first = membership?.state !== "frozen" && seedNeeded(db, input.root);
    const incomplete = membership?.state !== "frozen" && !!db.prepare("SELECT 1 FROM roam_seed_progress WHERE session_id=? AND complete=0 LIMIT 1").get(input.root);
    const interrupted = !first && !incomplete && interruptedActivation(db, input, meta);
    const next: Progress = { version: 1, key: input.key, root: input.root, epoch: input.epoch, machine: input.machine,
      stream: meta.stream_id, phase: first ? "seed" : incomplete || interrupted ? "preseed" : "events", rows: head, cursor: null, ledger: null, layout };
    if (next.phase === "events") { writeHead(db, input, authority(db, input, false)); wroteHead = true; }
    writeLocal(db, KIND, key, next);
    return next;
  });
  if (progress.phase === "done") return { rows: progress.rows, ledger: progress.ledger! };
  let pages = 0;
  const pause = async () => {
    if (input.pause) await input.pause(); else await setImmediate();
    if (manageCheckpoint && ++pages % CHECKPOINT_INTERVAL === 0) db.raw.pragma("wal_checkpoint(PASSIVE)");
  };
  if (wroteHead) await pause();
  while (progress.phase !== "done") {
    if (progress.phase === "seed" || progress.phase === "preseed") {
      const page = seedSession(db, input.root, input.epoch, input.key, PAGE_BYTES, input.globalDb);
      if (page.retryable) throw new Error(page.reason);
      progress = atomic(db, input, () => {
        const meta = authority(db, input, false), saved = readLocal<Progress>(db, KIND, key), layout = schemaVersion(db);
        if (!saved) throw new Error("Missing session start progress");
        assertProgress(saved, input, meta, through(db), layout, true);
        if (saved.layout !== layout && !validateRoamLayout(db, "worktree", "inspect").captureSafe) throw new Error("Unsafe session start layout");
        if (saved.phase !== "seed" && saved.phase !== "preseed") return saved;
        const next: Progress = !page.complete ? { ...saved, layout } : saved.phase === "preseed"
          ? { ...saved, rows: through(db), cursor: null, phase: "events", layout } : { ...saved, phase: "ledger", layout };
        if (page.complete && saved.phase === "preseed") writeHead(db, input, meta);
        writeLocal(db, KIND, key, next);
        return next;
      });
      await pause();
      continue;
    }
    progress = atomic(db, input, () => {
      const meta = authority(db, input, false), head = through(db), saved = readLocal<Progress>(db, KIND, key);
      if (!saved) throw new Error("Missing session start progress");
      assertProgress(saved, input, meta, head, schemaVersion(db));
      if (saved.phase === "done") return saved;
      const append = writer(db, input, meta);
      let next = { ...saved };
      if (saved.phase === "events") {
        const d = DESCRIPTORS.run_events;
        const predicate = "source.session_id=?" + (saved.cursor === null ? "" : " AND source.rowid>CAST(? AS INTEGER)");
        const query = selection(d, "run_events", predicate, "source.rowid") + ` LIMIT ${PAGE_ROWS}`;
        const page: Candidate[] = [];
        let bytes = 0, more = false;
        const params = saved.cursor === null ? [input.root] : [input.root, saved.cursor];
        for (const row of db.prepare(query).iterate(...params) as Iterable<Candidate>) {
          const size = Buffer.byteLength(row.body_json);
          if (page.length && bytes + size > PAGE_BYTES) { more = true; break; }
          page.push(row); bytes += size;
        }
        for (const row of page) append.put("run_events", row);
        if (page.length) next.cursor = page[page.length - 1].rowid;
        if (!more && page.length < PAGE_ROWS) next.phase = "ledger";
      } else if (saved.phase === "ledger") {
        const ledgerAfter = through(db);
        let count = 0;
        for (const entity of LEDGER_ENTITIES) {
          const d = LEDGER_DESCRIPTORS[entity];
          const predicate = `${ledgerOwnerSql(d.owner, "source", "project")}=? AND ${ledgerOwnerSql(d.owner, "source", "session_id") }=?`;
          const query = selection(d, entity, predicate, LEDGER_SEED_ORDER[entity] ?? "source.rowid") + ` LIMIT ${PAGE_ROWS} OFFSET ?`;
          for (let offset = 0;; offset += PAGE_ROWS) {
            const page = db.prepare(query).all(input.key, input.root, offset) as Candidate[];
            if (!page.length) break;
            for (const row of page) { append.put(entity, row); count++; }
          }
        }
        next.ledger = count || db.prepare("SELECT 1 FROM roam_changes WHERE writer_session=? AND entity LIKE 'ledger_%' AND seq>? LIMIT 1")
          .get(input.root, saved.rows) ? ledgerAfter : saved.rows;
        next.phase = "done";
      }
      append.finish();
      writeLocal(db, KIND, key, next);
      return next;
    });
    if (progress.phase !== "done") await pause();
  }
  if (manageCheckpoint) db.raw.pragma("wal_checkpoint(PASSIVE)");
  return { rows: progress.rows, ledger: progress.ledger! };
}
