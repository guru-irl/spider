import type { Db } from "@spider/db-core";
import type { ConversationFeedPosition, ConversationScope } from "@spider/db-core/roam/conversation-feed";
import { readLocal, writeLocal } from "@spider/db-core/roam/local-state";
import { readLocalStorePlacement, readStoreLink } from "@spider/db-core/roam/store-links";
import type { StoreKey } from "@spider/db-core/roam/types";
import type { RoamConfig } from "./contracts";
import { readManagedHome } from "./relocate/home";
import type { SessionId } from "./relocate/types";
import { parseConversationFeedPosition, type ConversationFeedOffer } from "./conversation-feed-protocol";

type FeedIdentity = Pick<ConversationFeedOffer, "scope" | "storeKey" | "sourceStream" | "targetStream" | "generation">;
type Observation = FeedIdentity & Pick<ConversationFeedOffer, "epoch" | "moveId" | "sessionId"> & {
  machineId: string; position: ConversationFeedPosition;
};
export type ConversationCoverage = { sessionId: string } & (
  { state: "not shared" } | { state: "ready" | "syncing" | "blocked"; position: ConversationFeedPosition }
);
const sessionCoverage = "conversation-feed-coverage", repoCoverage = "conversation-feed-repo-coverage";
const repoKey = (machine: string, store: StoreKey) => `${machine}:${store}`;

export function cacheConversationCoverage(db: Db, machineId: string, offer: ConversationFeedOffer, position: ConversationFeedPosition): void {
  const { sessionId, epoch, moveId, scope, storeKey, sourceStream, targetStream, generation } = offer;
  const value: Observation = { sessionId, machineId, epoch, moveId, scope, storeKey, sourceStream, targetStream, generation, position };
  if (scope === null) writeLocal(db, repoCoverage, repoKey(machineId, storeKey), value);
  else {
    writeLocal(db, sessionCoverage, sessionId, value);
    writeLocal(db, repoCoverage, repoKey(machineId, storeKey), undefined);
  }
}

/** A block belongs to this exact feed. A scope change still needs an offer to switch the box's active receipt. */
export function cachedConversationCoverage(db: Db, machineId: string, feed: FeedIdentity): Observation | undefined {
  const wide = readLocal<Observation>(db, repoCoverage, repoKey(machineId, feed.storeKey));
  if (feed.scope !== null && wide?.targetStream === feed.targetStream) return;
  const saved = feed.scope === null ? wide : readLocal<Observation>(db, sessionCoverage, feed.scope);
  if (saved?.machineId === machineId && saved.storeKey === feed.storeKey && saved.scope === feed.scope &&
      saved.sourceStream === feed.sourceStream && saved.targetStream === feed.targetStream && saved.generation === feed.generation)
    return { ...saved, position: parseConversationFeedPosition(saved.position, saved.position.head) };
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
      return { sessionId, state: position.collision !== null ? "blocked" : position.cursor === position.head ? "ready" : "syncing", position };
    }
    return unavailable;
  } catch { return unavailable; }
}
