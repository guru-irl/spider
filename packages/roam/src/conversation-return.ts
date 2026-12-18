import { lstatSync, type BigIntStats } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { catchUpFile, preflightCatchUpFile } from "@spider/context/conversations/catch-up";
import { SCHEMA_VERSION, openDb, openDbReadOnly } from "@spider/db-core";
import { isConversationGeneration } from "@spider/db-core/roam/conversation-feed";
import { readLocal, writeLocal } from "@spider/db-core/roam/local-state";
import { openLinkedStore, readStoreLink, withStoreLinkFence } from "@spider/db-core/roam/store-links";
import { assertPinnedMoveLinks, localContextPlacement } from "./relocate/context-placement";
import { verifyNativeReturn } from "./relocate/folder-registry";
import { readManagedHome, sameManagedHome } from "./relocate/home";
import { arrivalNoteTarget, readLocalArrival } from "./relocate/journal";
import type { RelocateAdapterOptions, RelocateId, SessionId } from "./relocate/types";
import { sameTranscriptStat, verifyStoppedArrivalTranscript } from "./session-file";

const indexedReturns = "conversation-return-indexed";
const generationSql = "SELECT generation FROM conversation_meta WHERE id=1";
const RETRY_MS = 60 * 60 * 1_000;
const BUSY_TIMEOUT_MS = 250;
type Terminal = "indexed" | "duplicate" | "not-member" | "header";
type ReturnMarker = { moveId: RelocateId } & ({ kind: "done"; key: string[]; outcome: Terminal } | { kind: "retry"; after: number });

export function createStoppedReturnIndexer(options: RelocateAdapterOptions): () => Promise<void> {
  const { globalDb, config, limits, journal, clock } = options;
  // A busy catalog can also refuse the retry marker. Keep the same delay in memory in that case.
  const backoff = new Map<RelocateId, number>();
  return async () => {
    if (!config.enabled || config.role !== "hub" || config.machineId !== config.hubMachineId || options.cutover?.globalBlockers.length) return;
    const now = clock.now();
    for (const [move, after] of backoff) if (after <= now) backoff.delete(move);
    const rows = globalDb.prepare(`SELECT session_id AS id,move_id AS moveId FROM session_homes
      WHERE machine_id=? AND state='stopped' AND move_id IS NOT NULL ORDER BY session_id`).all(config.machineId) as { id: SessionId; moveId: RelocateId }[];
    for (const { id, moveId } of rows) {
      if (backoff.has(moveId) || options.cutover?.sessionBlockers[id]) continue;
      try {
        const saved = readLocal<ReturnMarker>(globalDb, indexedReturns, id);
        if (saved?.moveId === moveId && saved.kind === "retry" && saved.after > now) continue;
        const home = readManagedHome(globalDb, id);
        if (home?.state !== "stopped" || home.machineId !== config.machineId || home.moveId !== moveId) continue;
        const placement = localContextPlacement(id, options);
        if (!placement?.nativeOrigin || placement.historyMachine !== config.machineId) continue;
        const arrival = readLocalArrival(journal, home, placement);
        if (!arrival?.finalized || arrival.plan.source.machineId === config.machineId || arrival.plan.source.state !== "stopped") continue;
        const repo = placement.stores[1], link = readStoreLink(globalDb, repo);
        if (options.cutover?.blockedStores.includes(repo) || link?.storage !== "native") continue;
        const assertCurrent = () => {
          if (!config.enabled || !sameManagedHome(readManagedHome(globalDb, id), home) || !isDeepStrictEqual(link, readStoreLink(globalDb, repo)))
            throw new Error("The stopped return or its index store changed");
        };
        const file = placement.file;
        const before = lstatSync(file, { bigint: true });
        if (!before.isFile()) throw new Error("The stopped return is not a regular file");
        const sameSource = (sessionId: string, opened: BigIntStats) => {
          if (sessionId !== id || !sameTranscriptStat(before, opened) || !sameTranscriptStat(before, lstatSync(file, { bigint: true })))
            throw new Error("The verified conversation source changed");
        };
        const isMember = (cwd: string) => cwd === placement.cwd;
        const current = openLinkedStore(globalDb, link, path => openDbReadOnly(path, { busyTimeoutMs: BUSY_TIMEOUT_MS }));
        let generation: string, key: string[], preflight: ReturnType<typeof preflightCatchUpFile>;
        try {
          const value = current.prepare(generationSql).pluck().get();
          if (!isConversationGeneration(value)) continue;
          generation = value;
          key = [link.streamId, generation, ...[before.dev, before.ino, before.size, before.ctimeNs, before.mtimeNs].map(String)];
          if (saved?.moveId === moveId && saved.kind === "done" && isDeepStrictEqual(saved.key, key)) continue;
          assertPinnedMoveLinks(arrival.plan, "destination", options);
          verifyNativeReturn(placement.nativeOrigin);
          preflight = preflightCatchUpFile(current, file, { expectedSessionId: id, isMember, verifySource: sameSource });
        } finally { current.close(); }
        const finish = (outcome: Terminal) => withStoreLinkFence(globalDb, () => {
          assertCurrent();
          sameSource(id, before);
          writeLocal<ReturnMarker>(globalDb, indexedReturns, id, { moveId, kind: "done", key, outcome });
        });
        if (preflight !== "index") { finish(preflight); continue; }

        const stat = await verifyStoppedArrivalTranscript(arrivalNoteTarget(moveId, arrival.installed), limits);
        sameSource(id, stat);
        const db = withStoreLinkFence(globalDb, () => {
          assertCurrent();
          return openLinkedStore(globalDb, link, path => openDb(path, {
            fileMustExist: true, checkpointOnClose: false, busyTimeoutMs: BUSY_TIMEOUT_MS, maxCoreSchemaVersion: SCHEMA_VERSION,
          }));
        });
        try {
          const verified = await catchUpFile(db, file, {
            isMember,
            verifySource(sessionId, opened) {
              assertCurrent();
              sameSource(sessionId, opened);
              if (db.prepare(generationSql).pluck().get() !== generation) throw new Error("The conversation index generation changed");
            },
          });
          if (verified.status === "indexed") finish("indexed");
          else if (verified.reason === "duplicate" || verified.reason === "not-member" || verified.reason === "header") finish(verified.reason);
          else throw new Error("The stopped return could not be indexed yet");
        } finally { db.close(); }
      } catch {
        const after = clock.now() + RETRY_MS;
        backoff.set(moveId, after);
        try {
          withStoreLinkFence(globalDb, () => {
            if (readManagedHome(globalDb, id)?.moveId === moveId)
              writeLocal<ReturnMarker>(globalDb, indexedReturns, id, { moveId, kind: "retry", after });
          });
        } catch { /* Nothing on the move or sync paths depends on a successful catch-up. */ }
      }
    }
  };
}
