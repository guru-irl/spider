import type { Db } from "@spider/db-core";
import type { ConversationFeedPosition, ConversationScope } from "@spider/db-core/roam/conversation-feed";
import { readLocal, writeLocal } from "@spider/db-core/roam/local-state";
import { readLocalStorePlacement, readStoreLink } from "@spider/db-core/roam/store-links";
import type { StoreKey } from "@spider/db-core/roam/types";
import type { RoamConfig } from "./contracts";
import { readManagedHome } from "./relocate/home";
import type { SessionId } from "./relocate/types";
import { parseConversationFeedPosition, type ConversationFeedOffer } from "./conversation-feed-protocol";

type Observation = Pick<ConversationFeedOffer, "epoch" | "moveId" | "sessionId" | "scope" | "storeKey" | "targetStream"> & {
  machineId: string; position: ConversationFeedPosition;
};
export type ConversationCoverage = { sessionId: string } & (
  { state: "not shared" } | { state: "ready" | "syncing"; position: ConversationFeedPosition }
);
const sessionCoverage = "conversation-feed-coverage", repoCoverage = "conversation-feed-repo-coverage";
const repoKey = (machine: string, store: StoreKey) => `${machine}:${store}`;

export function cacheConversationCoverage(db: Db, config: RoamConfig, machineId: string, offer: ConversationFeedOffer, position: ConversationFeedPosition): void {
  const { sessionId, epoch, moveId, scope, storeKey, targetStream } = offer;
  const value: Observation = { sessionId, machineId, epoch, moveId, scope, storeKey, targetStream, position };
  if (scope === null) writeLocal(db, repoCoverage, repoKey(machineId, storeKey), value);
  else {
    writeLocal(db, sessionCoverage, sessionId, value);
    if (config.role === "box") writeLocal(db, repoCoverage, repoKey(machineId, storeKey), undefined);
  }
}

export function forgetConversationCoverage(db: Db, machineId: string, store: StoreKey, scope: ConversationScope): void {
  if (scope === null) writeLocal(db, repoCoverage, repoKey(machineId, store), undefined);
  else writeLocal(db, sessionCoverage, scope, undefined);
}

export function readConversationCoverage(db: Db, config: RoamConfig, sessionId: SessionId): ConversationCoverage {
  const unavailable = { sessionId, state: "not shared" } as const;
  if (!config.enabled) return unavailable;
  try {
    const home = readManagedHome(db, sessionId);
    if (!home || home.state === "moving") return unavailable;
    const box = config.role === "box";
    if (box ? home.machineId !== config.machineId : !config.peers.some(peer => peer.machineId === home.machineId)) return unavailable;
    const wide = config.shareRepoConversations === true;
    const store = (box || wide) ? readLocalStorePlacement(db, sessionId)?.repoKey : undefined;
    const repo = store && readLocal<Observation>(db, repoCoverage, repoKey(home.machineId, store));
    const own = box || !wide ? readLocal<Observation>(db, sessionCoverage, sessionId) : undefined;
    for (const active of [repo, own]) {
      if (!active || active.machineId !== home.machineId) continue;
      const anchor = active.scope === null ? readManagedHome(db, active.sessionId) : home;
      if (!anchor || anchor.state === "moving" || anchor.machineId !== home.machineId || anchor.moveId !== active.moveId || anchor.epoch !== active.epoch)
        continue;
      if (box && (store !== active.storeKey || readStoreLink(db, active.storeKey)?.streamId !== active.targetStream)) continue;
      const position = parseConversationFeedPosition(active.position, active.position.head);
      return { sessionId, state: position.cursor === position.head && position.collision === null ? "ready" : "syncing", position };
    }
    return unavailable;
  } catch { return unavailable; }
}
