import { existsSync, lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { Clock, RoamConfig } from "../contracts";
import { readPeerReservationDatabase } from "../journal";
import { isMachineId } from "../machine-id";
import { acquireSweepLease, acquireTransferLease, openOutgoingStaging, openStaging, privateDirectory } from "../staging";
import { errorDiagnostic, object, parseCheckpoint, parseMoveId, preparedDeltaId, sessionArtifactForMove } from "./journal";
import type { RelocateCheckpoint } from "./types";

const yieldTurn = () => new Promise<void>(resolve => setImmediate(resolve));
const daily = 24 * 60 * 60_000;
const busy = (error: unknown) => /SQLITE_BUSY|SQLITE_LOCKED|database is locked/i.test(`${(error as { code?: string })?.code ?? ""} ${error instanceof Error ? error.message : ""}`);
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

async function finishedMoves(root: string): Promise<RelocateCheckpoint[]> {
  const finished: RelocateCheckpoint[] = [], journal = join(root, "roam", "journal.db");
  let after = "v0-";
  for (;;) {
    const rows = readPeerReservationDatabase(journal, db => {
      const page = db.prepare(`SELECT operation_id,kind,result_json,completed_at FROM roam_operations
        WHERE operation_id > ? AND operation_id < 'v0.' ORDER BY operation_id LIMIT 128`).all(after) as
        { operation_id: string; kind: string; result_json: string | null; completed_at: number | null }[];
      for (const row of page) {
        if (row.kind !== "relocate-v0") continue;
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
export async function sweepOldMoveCopies(root: string, config: RoamConfig, now: number): Promise<void> {
  let removed = 0, fileCount = 0, bytes = 0;
  try {
    const stage = join(root, "roam", "staging"), allowed = new Map<string, Set<string>>();
    if (config.role === "hub") {
      const moves = await finishedMoves(root), latest = new Map<string, number>();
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
      const directory = peer === null ? join(stage, "outgoing") : join(incoming, peer);
      if (!existsSync(join(directory, "quota.db"))) continue;
      const seen = new Set<string>();
      let busyPool = false;
      for (;;) {
        const release = peer === null ? acquireSweepLease(stage, config.limits.peerConcurrency) : acquireTransferLease(stage, peer, config.limits.peerConcurrency);
        if (!release) { busyPool = true; break; }
        let examined = false, wrapped = false, details: Totals | undefined, deleted: string[];
        try {
          const store = peer === null ? openOutgoingStaging(stage, config.limits, false, 0) : openStaging(stage, peer, config.limits, 0);
          try {
            deleted = store.sweep(config.role === "hub" ? Number.MAX_SAFE_INTEGER : Math.max(0, now - 1), (id, kind) => {
              examined = true;
              if (seen.has(id)) { wrapped = true; return true; }
              seen.add(id);
              if (kind !== "session" || (config.role === "hub" ? !allowed.get(peer ?? "outgoing")?.has(id) : !moveName(id))) return true;
              details = files(join(directory, ...(peer === null ? [id] : ["artifacts", id])), config.role === "hub" ? Infinity : now - config.limits.retentionMs);
              return !details.old;
            }, 1);
          } finally { store.close(); }
        } catch (error) {
          if (busy(error)) { busyPool = true; break; }
          throw error;
        } finally { release(); }
        if (deleted.length) { removed += deleted.length; fileCount += details!.files; bytes += details!.bytes; }
        if (!examined || wrapped) break;
        await yieldTurn();
      }
      if (config.role === "hub" && !busyPool) for (const id of allowed.get(peer ?? "outgoing") ?? []) {
        await yieldTurn();
        if (seen.has(id)) continue;
        const path = join(directory, ...(peer === null ? [id] : ["artifacts", id]));
        if (!existsSync(path)) continue;
        const release = peer === null ? acquireSweepLease(stage, config.limits.peerConcurrency) : acquireTransferLease(stage, peer, config.limits.peerConcurrency);
        if (!release) break;
        try {
          const row = readPeerReservationDatabase(join(directory, "quota.db"), db => db.prepare(
            `SELECT id FROM ${peer === null ? "outgoing_artifacts" : "staging_artifacts"} WHERE id=?`).get(id), 0);
          if (row !== undefined) continue;
          const detail = files(path, Infinity);
          if (peer === null) { const store = openOutgoingStaging(stage, config.limits, false, 0); try { store.remove(id); } finally { store.close(); } }
          else { const store = openStaging(stage, peer, config.limits, 0); try { store.discard(id, () => true); } finally { store.close(); } }
          removed++; fileCount += detail.files; bytes += detail.bytes;
        } catch (error) { if (busy(error)) break; throw error; } finally { release(); }
      }
    }
    if (removed) console.error(`Roam move copy cleanup removed ${removed} artifacts, ${fileCount} files, ${bytes} bytes.`);
  } catch (error) { console.error(`Roam move copy cleanup failed after ${fileCount} files, ${bytes} bytes: ${errorDiagnostic(error).message}`); }
}

export function scheduleOldMoveCopies(root: string, config: RoamConfig, clock: Clock): () => Promise<void> {
  let stopped = false, pending = Promise.resolve(), cancel: (() => void) | undefined;
  const run = () => { pending = sweepOldMoveCopies(root, config, clock.now()).finally(() => { if (!stopped) cancel = clock.later(daily, run); }); };
  cancel = clock.later(0, run);
  return async () => { stopped = true; cancel?.(); await pending; };
}
