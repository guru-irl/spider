import { lstatSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { catchUpFile } from "@spider/context/conversations/catch-up";
import { openDb, openDbReadOnly } from "@spider/db-core";
import { isConversationGeneration } from "@spider/db-core/roam/conversation-feed";
import { readLocal, writeLocal } from "@spider/db-core/roam/local-state";
import { openLinkedStore, readStoreLink, withStoreLinkFence } from "@spider/db-core/roam/store-links";
import { assertPinnedMoveLinks, localContextPlacement } from "./relocate/context-placement";
import { verifyNativeReturn } from "./relocate/folder-registry";
import { readManagedHome, sameManagedHome } from "./relocate/home";
import { arrivalNoteTarget, readLocalArrival } from "./relocate/journal";
import type { RelocateAdapterOptions, SessionId } from "./relocate/types";
import { sameTranscriptStat, verifyStoppedArrivalTranscript } from "./session-file";

const indexedReturns = "conversation-return-indexed";

export async function catchUpStoppedReturns(sourceMachine: string, options: RelocateAdapterOptions): Promise<void> {
  const { globalDb, config, limits, journal } = options;
  if (!config.enabled || config.role !== "hub" || config.machineId !== config.hubMachineId || options.cutover?.globalBlockers.length) return;
  const ids = globalDb.prepare("SELECT session_id FROM session_homes WHERE machine_id=? AND state='stopped' AND move_id IS NOT NULL ORDER BY session_id")
    .pluck().all(config.machineId) as SessionId[];
  for (const id of ids) try {
    const home = readManagedHome(globalDb, id);
    if (home?.state !== "stopped" || home.machineId !== config.machineId || options.cutover?.sessionBlockers[id]) continue;
    const placement = localContextPlacement(id, options);
    if (!placement?.nativeOrigin || placement.historyMachine !== config.machineId) continue;
    const arrival = readLocalArrival(journal, home, placement);
    if (!arrival?.finalized || arrival.plan.source.machineId !== sourceMachine || arrival.plan.source.state !== "stopped") continue;
    const repo = placement.stores[1], link = readStoreLink(globalDb, repo);
    if (options.cutover?.blockedStores.includes(repo) || link?.storage !== "native") continue;
    const assertCurrent = () => {
      if (!config.enabled || !sameManagedHome(readManagedHome(globalDb, id), home) || !isDeepStrictEqual(link, readStoreLink(globalDb, repo)))
        throw new Error("The stopped return or its index store changed");
    };
    assertPinnedMoveLinks(arrival.plan, "destination", options);
    const generationSql = "SELECT generation FROM conversation_meta WHERE id=1";
    const current = openLinkedStore(globalDb, link, file => openDbReadOnly(file, { busyTimeoutMs: 0 }));
    let generation: unknown;
    try { generation = current.prepare(generationSql).pluck().get(); } finally { current.close(); }
    if (!isConversationGeneration(generation)) continue;
    const marker = [arrival.plan.moveId, link.streamId, generation];
    if (isDeepStrictEqual(readLocal(globalDb, indexedReturns, id), marker)) continue;
    verifyNativeReturn(placement.nativeOrigin);
    const stat = await verifyStoppedArrivalTranscript(arrivalNoteTarget(arrival.plan.moveId, arrival.installed), limits);
    const db = withStoreLinkFence(globalDb, () => {
      assertCurrent();
      return openLinkedStore(globalDb, link, file => openDb(file, {
        fileMustExist: true, checkpointOnClose: false, busyTimeoutMs: 0, maxCoreSchemaVersion: 14,
      }));
    });
    try {
      const verified = await catchUpFile(db, placement.file, {
        isMember: cwd => cwd === placement.cwd,
        verifySource(sessionId, opened) {
          assertCurrent();
          if (sessionId !== id || !sameTranscriptStat(stat, opened) || !sameTranscriptStat(stat, lstatSync(placement.file, { bigint: true })) ||
              db.prepare(generationSql).pluck().get() !== generation) throw new Error("The verified conversation source changed");
        },
      });
      // A preferred copy at another path is not this verified return.
      if (verified.status === "indexed") withStoreLinkFence(globalDb, () => {
        assertCurrent();
        writeLocal(globalDb, indexedReturns, id, marker);
      });
    } finally { db.close(); }
  } catch { /* Nothing on the move or sync paths depends on a successful catch-up. */ }
}
