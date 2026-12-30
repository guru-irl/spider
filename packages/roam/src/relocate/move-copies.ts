import { existsSync, lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { Db } from "@spider/db-core";
import { DEFAULT_LIMITS, type Clock, type RoamConfig } from "../contracts";
import { pruneJournal, readPeerReservationDatabase } from "../journal";
import { readPendingSync } from "../rebind-evidence";
import { isMachineId } from "../machine-id";
import { acquireSweepLease, acquireTransferLease, openOutgoingStaging, openStaging, privateDirectory } from "../staging";
import { errorDiagnostic, object, parseCheckpoint, parseMoveId, preparedDeltaId, sessionArtifactForMove } from "./journal";
import type { RelocateCheckpoint } from "./types";

const yieldTurn = () => new Promise<void>(resolve => setImmediate(resolve));
const daily = 24 * 60 * 60_000;
const busy = (error: unknown) => /SQLITE_BUSY|SQLITE_LOCKED|database is locked/i.test(`${(error as { code?: string })?.code ?? ""} ${error instanceof Error ? error.message : ""}`);
const databaseError = (error: unknown) => typeof (error as { code?: unknown })?.code === "string" && (error as { code: string }).code.startsWith("SQLITE_");
const logFailure = (kind: string, name: string, error: unknown) => console.error(
  `Roam move copy cleanup skipped ${kind} ${name.replace(/[^A-Za-z0-9._-]/g, "?").slice(0, 128)}: ${errorDiagnostic(error).message}`);
type Totals = { files: number; bytes: number; old: boolean };

function files(path: string, cutoff: number): Totals {
  const total = { files: 0, bytes: 0, old: true };
  const visit = (entry: string) => {
    const stat = lstatSync(entry, { throwIfNoEntry: false });
    if (!stat) return;
    if (stat.isSymbolicLink() || (!stat.isFile() && !stat.isDirectory()) ||
        (process.platform !== "win32" && typeof process.getuid === "function" && stat.uid !== process.getuid())) throw new Error("Unsafe staged artifact");
    if (stat.isDirectory()) { for (const child of readdirSync(entry)) visit(join(entry, child)); }
    else { total.files++; total.bytes += stat.size; if (stat.mtimeMs >= cutoff || stat.ctimeMs >= cutoff) total.old = false; }
  };
  visit(path);
  return total;
}

function moveName(id: string): boolean {
  if (/^(?:tail-)?session-[a-f0-9]{64}$/.test(id)) return true;
  try { parseMoveId(id); return true; } catch { return false; }
}

async function finishedMoves(root: string, stopped: () => boolean): Promise<RelocateCheckpoint[]> {
  const finished: RelocateCheckpoint[] = [], journal = join(root, "roam", "journal.db");
  let after = "v0-";
  for (;;) {
    if (stopped()) return finished;
    const rows = readPeerReservationDatabase(journal, db => {
      const page = db.prepare(`SELECT operation_id,kind,result_json,completed_at FROM roam_operations
        WHERE operation_id > ? AND operation_id < 'v0.' ORDER BY operation_id LIMIT 128`).all(after) as
        { operation_id: string; kind: string; result_json: string | null; completed_at: number | null }[];
      for (const row of page) {
        if (row.kind !== "relocate-v0") continue;
        try {
          parseMoveId(row.operation_id);
          if ((row.result_json === null) !== (row.completed_at === null)) throw new Error("Invalid move journal state");
          if (row.result_json === null) continue;
          const result = object(JSON.parse(row.result_json));
          if (result.cancelled === true) continue;
          if (result.refusal !== undefined) {
            const refusal = object(result.refusal);
            if (![refusal.code, refusal.message, refusal.nextStep].every(value => typeof value === "string" && value.length)) throw new Error("Invalid move refusal");
            continue;
          }
          const saved = db.prepare(`SELECT result_json FROM roam_operation_actions WHERE operation_id=? AND action='relocate-checkpoint'
            ORDER BY seq DESC LIMIT 1`).get(row.operation_id) as { result_json: string } | undefined;
          const checkpoint = parseCheckpoint(object(JSON.parse(saved?.result_json ?? "null")).checkpoint);
          if (checkpoint.plan.moveId !== row.operation_id || !checkpoint.result || !isDeepStrictEqual(checkpoint.result, result.result))
            throw new Error("Invalid saved move result");
          if (checkpoint.plan.version === 1 && checkpoint.result.disposition === "relocated") finished.push(checkpoint);
        } catch (error) {
          if (databaseError(error) || busy(error)) throw error;
          logFailure("move", row.operation_id, error);
        }
      }
      return page;
    }, 0);
    if (!rows) throw new Error("Move journal unavailable");
    if (!rows.length) return finished;
    after = rows[rows.length - 1].operation_id;
    await yieldTurn();
  }
}

/** A missing or unreadable hub journal fails closed; boxes use file and quota age only. */
export async function sweepOldMoveCopies(root: string, config: RoamConfig, now: number, stopped: () => boolean = () => false): Promise<void> {
  let removed = 0, fileCount = 0, bytes = 0;
  try {
    const stage = join(root, "roam", "staging"), allowed = new Map<string, Set<string>>();
    if (config.role === "hub") {
      const moves = await finishedMoves(root, stopped), latest = new Map<string, number>();
      if (stopped()) return;
      for (const move of moves) latest.set(move.plan.source.sessionId, Math.max(latest.get(move.plan.source.sessionId) ?? 0, move.result!.home.epoch));
      for (const move of moves) {
        const result = move.result!;
        if (result.home.state === "stopped" && result.home.epoch >= latest.get(move.plan.source.sessionId)!) continue;
        for (const pool of new Set(["outgoing", move.plan.source.machineId, config.hubMachineId])) {
          const ids = allowed.get(pool) ?? new Set<string>();
          for (const name of [sessionArtifactForMove(move.plan.moveId), preparedDeltaId(move.plan.moveId), move.plan.moveId]) ids.add(name);
          allowed.set(pool, ids);
        }
      }
    }
    const incoming = join(stage, "incoming"), pools: (string | null)[] = [null];
    if (existsSync(incoming)) { privateDirectory(incoming); pools.push(...readdirSync(incoming).filter(isMachineId)); }
    for (const peer of pools) {
      if (stopped()) break;
      const directory = peer === null ? join(stage, "outgoing") : join(incoming, peer);
      if (!existsSync(join(directory, "quota.db"))) continue;
      const table = peer === null ? "outgoing_artifacts" : "staging_artifacts", cutoff = now - config.limits.retentionMs;
      const names = allowed.get(peer ?? "outgoing"), database = join(directory, "quota.db");
      if (config.role === "hub" && !names?.size) continue;
      const wanted = (id: string, kind: string, updated: number) => kind === "session" && (config.role === "hub" ? names?.has(id) === true : updated < cutoff && moveName(id));
      try {
        const rows = readPeerReservationDatabase(database, db => (config.role === "hub"
          ? db.prepare(`SELECT id,kind,updated FROM ${table} WHERE id IN (SELECT value FROM json_each(?))`).all(JSON.stringify([...names!]))
          : db.prepare(`SELECT id,kind,updated FROM ${table} WHERE kind='session' AND updated < ? AND
              (id GLOB 'v0-*' OR id GLOB 'session-*' OR id GLOB 'tail-session-*')`).all(cutoff)) as { id: string; kind: string; updated: number }[], 0);
        if (!rows) throw new Error("Staging database unavailable");
        const known = new Set(rows.map(row => row.id)), path = (id: string) => join(directory, ...(peer === null ? [id] : ["artifacts", id]));
        const ids = [...rows.filter(row => wanted(row.id, row.kind, row.updated)).map(row => row.id), ...[...names ?? []].filter(id => !known.has(id) && existsSync(path(id)))];
        for (const id of ids) {
          await yieldTurn();
          if (stopped()) break;
          let release: (() => void) | null = null;
          try {
            if (!files(path(id), config.role === "hub" ? Infinity : cutoff).old) continue;
            release = peer === null ? acquireSweepLease(stage, config.limits.peerConcurrency) : acquireTransferLease(stage, peer, config.limits.peerConcurrency);
            if (!release) break;
            const checked = readPeerReservationDatabase(database, db => ({ row: db.prepare(`SELECT kind,updated FROM ${table} WHERE id=?`).get(id) as { kind: string; updated: number } | undefined }), 0);
            if (!checked) throw new Error("Staging database unavailable");
            if (checked.row ? !wanted(id, checked.row.kind, checked.row.updated) : config.role !== "hub") continue;
            const detail = files(path(id), config.role === "hub" ? Infinity : cutoff);
            if (!detail.old) continue;
            if (peer === null) { const store = openOutgoingStaging(stage, config.limits, false, 0); try { store.remove(id); } finally { store.close(); } }
            else { const store = openStaging(stage, peer, config.limits, 0); try { store.discard(id, () => true); } finally { store.close(); } }
            removed++; fileCount += detail.files; bytes += detail.bytes;
          } catch (error) {
            if (busy(error)) break;
            logFailure("artifact", id, error);
          } finally { release?.(); }
        }
      } catch (error) { if (!busy(error)) logFailure("pool", peer ?? "outgoing", error); }
    }
    if (removed) console.error(`Roam move copy cleanup removed ${removed} artifacts, ${fileCount} files, ${bytes} bytes.`);
  } catch (error) { console.error(`Roam move copy cleanup failed after ${fileCount} files, ${bytes} bytes: ${errorDiagnostic(error).message}`); }
}

export function scheduleOldMoveCopies(root: string, config: RoamConfig, clock: Clock, globalDb: Db): () => Promise<void> {
  let stopped = false, pending = Promise.resolve(), cancel: (() => void) | undefined;
  const shutdown = new AbortController();
  const run = () => {
    const now = clock.now();
    pending = (async () => {
      await sweepOldMoveCopies(root, config, now, () => stopped);
      if (stopped) return;
      try {
        const { batchIds } = readPendingSync(globalDb, config.machineId);
        const count = await pruneJournal(join(root, "roam", "journal.db"), now - Math.max(config.limits.retentionMs, DEFAULT_LIMITS.retentionMs), config.role, batchIds, () => stopped, shutdown.signal);
        if (count) console.error(`Roam journal cleanup removed ${count} operations.`);
      } catch { console.error("Roam journal cleanup skipped: evidence or database unavailable."); }
    })().finally(() => { if (!stopped) cancel = clock.later(daily, run); });
  };
  cancel = clock.later(0, run);
  return async () => { stopped = true; shutdown.abort(); cancel?.(); await pending; };
}
