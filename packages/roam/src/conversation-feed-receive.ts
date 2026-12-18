import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { loadavg } from "node:os";
import { SCHEMA_VERSION, openDb, type Db } from "@spider/db-core";
import { applyConversationPage, beginConversationFeed, decodeConversationPage, type ConversationFeedPosition } from "@spider/db-core/roam/conversation-feed";
import { CONVERSATION_FEED_MAX_LOAD, CONVERSATION_PAGE_BYTES, CONVERSATION_WIRE_BYTES } from "@spider/db-core/roam/conversation-feed-limits";
import { readLocal, writeLocal } from "@spider/db-core/roam/local-state";
import { openLinkedStore, readLocalStorePlacement, readStoreLink, withStoreLinkFence } from "@spider/db-core/roam/store-links";
import { assertPinnedMoveLinks, localContextPlacement } from "./relocate/context-placement";
import { hasMovingHome, readManagedHome } from "./relocate/home";
import { MoveRefusal } from "./relocate/logical-path";
import { readLocalArrival } from "./relocate/journal";
import { assertMoveSpace, readMoveSpaceFloor } from "./relocate/move-policy";
import type { RelocateAdapterOptions } from "./relocate/types";
import { readConversationArtifact } from "./bulk-transfer";
import { conversationTransferId, isConversationArtifact, parseConversationFeedRequest, type ConversationFeedOffer, type ConversationFeedRequest } from "./conversation-feed-protocol";
import { cacheConversationCoverage } from "./conversation-feed-status";
import { acquireTransferLease, conversationStagingRoot, movePriorityTransferActive, openStaging } from "./staging";

const activeOffer = "conversation-feed-offer";
const reserveBytes = 3n * BigInt(CONVERSATION_WIRE_BYTES + CONVERSATION_PAGE_BYTES);
const moveStagingRoot = (options: RelocateAdapterOptions) => join(options.root, "roam", "staging");

export function boxConversationPaused(options: RelocateAdapterOptions): boolean {
  return movePriorityTransferActive(moveStagingRoot(options)) || hasMovingHome(options.globalDb, options.config.machineId);
}

function pending(options: RelocateAdapterOptions): ConversationFeedOffer | undefined {
  const source = options.config.hubMachineId;
  const offer = readLocal<ConversationFeedOffer>(options.globalDb, activeOffer, source);
  if (offer) parseConversationFeedRequest({ version: 1, kind: "conversation-feed", sourceMachine: source, action: "offer", offer });
  return offer;
}

function receivingStore(offer: ConversationFeedOffer, options: RelocateAdapterOptions) {
  const { config, globalDb } = options;
  const home = readManagedHome(globalDb, offer.sessionId);
  if (!config.enabled || config.role !== "box" || !home || home.state === "moving" || home.machineId !== config.machineId ||
      home.epoch !== offer.epoch || home.moveId !== offer.moveId || options.cutover?.globalBlockers.length ||
      options.cutover?.sessionBlockers[offer.sessionId] || options.cutover?.blockedStores.includes(offer.storeKey))
    throw new Error("Conversation feed no longer matches the receiving home");
  const placement = readLocalStorePlacement(globalDb, offer.sessionId), link = readStoreLink(globalDb, offer.storeKey);
  if (placement?.repoKey !== offer.storeKey || !link || link.storage !== "private" || link.machineId !== config.machineId || link.streamId !== offer.targetStream)
    throw new Error("Conversation feed no longer matches the receiving store");
  return { home, link };
}

/** Called under the same peer transfer lease as the offer and the local apply. */
export function acceptsConversationArtifact(id: unknown, operationId: string, options: RelocateAdapterOptions): boolean {
  if (boxConversationPaused(options) || !isConversationArtifact(id) || operationId !== conversationTransferId(id)) return false;
  const saved = pending(options);
  if (saved?.artifactId !== id) return false;
  receivingStore(saved, options);
  assertMoveSpace(readMoveSpaceFloor(options.root), reserveBytes, options.root);
  return true;
}

function withReceiver<T>(options: RelocateAdapterOptions, offer: ConversationFeedOffer, run: (db: Db) => T): T {
  return withStoreLinkFence(options.globalDb, () => {
    if (boxConversationPaused(options)) throw new Error("A move has priority over the conversation feed");
    const { home, link } = receivingStore(offer, options);
    const placement = localContextPlacement(home.sessionId, options);
    const arrival = placement && readLocalArrival(options.journal, home, placement);
    if (!arrival?.finalized || arrival.plan.source.machineId !== options.config.hubMachineId) throw new Error("Conversation feed has no finalized receiving move");
    assertPinnedMoveLinks(arrival.plan, "destination", options);
    const { proof } = arrival.installed;
    const sourceCut = proof.startupRows ? proof.startupRows.cuts[1] : proof.stores[1].cursor;
    if (sourceCut?.key !== offer.storeKey || sourceCut.streamId !== offer.sourceStream || proof.stores[1].streamId !== link.streamId)
      throw new Error("Conversation feed streams differ from the settled move");
    const floor = readMoveSpaceFloor(options.root);
    assertMoveSpace(floor, reserveBytes, options.root);
    assertMoveSpace(floor, reserveBytes, dirname(link.file));
    const db = openLinkedStore(options.globalDb, link, file => openDb(file, {
      fileMustExist: true, checkpointOnClose: false, busyTimeoutMs: 0, maxCoreSchemaVersion: SCHEMA_VERSION,
    }));
    try {
      if (!db.prepare("SELECT 1 FROM conversation_meta WHERE id=1").get()) throw new Error("The conversation index is unavailable");
      return run(db);
    } finally { db.close(); }
  });
}

export function receiveConversationFeed(request: ConversationFeedRequest, options: RelocateAdapterOptions & { readConversationFeedLoad?: () => number }): {
  artifactId: string; position: ConversationFeedPosition;
} {
  const { config, globalDb, limits } = options, source = request.sourceMachine;
  if (!config.enabled || config.role !== "box" || source !== config.hubMachineId)
    throw new Error("Only the enrolled hub can share conversation pages");
  const load = options.readConversationFeedLoad?.() ?? loadavg()[0];
  if (load >= CONVERSATION_FEED_MAX_LOAD)
    throw new MoveRefusal("sync-failed", `Conversation feed paused: load ${load} is at or above ${CONVERSATION_FEED_MAX_LOAD}`);
  if (boxConversationPaused(options)) throw new Error("A move has priority over the conversation feed");
  const stagingRoot = conversationStagingRoot(moveStagingRoot(options));
  const release = acquireTransferLease(stagingRoot, source, limits.peerConcurrency);
  if (!release) throw new Error("Conversation feed transfer is busy");
  try {
    const saved = pending(options);
    if (request.action === "offer") {
      const { offer } = request;
      const position = withReceiver(options, offer, db => {
        // A previous attempt can be discarded: only the transaction in the
        // repo proves that rows and their cursor were committed together.
        if (saved && existsSync(join(stagingRoot, "incoming", source, "quota.db"))) {
          const staging = openStaging(stagingRoot, source, limits);
          try { staging.discard(saved.artifactId, () => true); } finally { staging.close(); }
        }
        const position = beginConversationFeed(db, offer);
        writeLocal(globalDb, activeOffer, source, position.collision === null && position.cursor < position.head ? offer : undefined);
        cacheConversationCoverage(globalDb, config.machineId, offer, position);
        return position;
      });
      return { artifactId: offer.artifactId, position };
    }
    if (saved?.artifactId !== request.artifactId) throw new Error("Conversation feed offer expired");
    const offer = saved;
    receivingStore(offer, options);
    const staging = openStaging(stagingRoot, source, limits);
    try {
      const manifest = staging.manifestFor(conversationTransferId(offer.artifactId));
      if (manifest.kind !== "conversation-feed" || manifest.id !== offer.artifactId ||
          manifest.byteLength !== request.byteLength || manifest.sha256 !== request.sha256)
        throw new Error("Conversation feed artifact differs from the offer");
      const raw = readConversationArtifact(staging.assemble(manifest), request);
      const page = decodeConversationPage(raw, offer, request.after);
      const position = withReceiver(options, offer, db => {
        const position = applyConversationPage(db, offer, page);
        cacheConversationCoverage(globalDb, config.machineId, offer, position);
        return position;
      });
      try {
        staging.discard(offer.artifactId, () => true);
        withStoreLinkFence(globalDb, () => writeLocal(globalDb, activeOffer, source, undefined));
      } catch { /* The next offer can clean up without changing this receipt. */ }
      return { artifactId: offer.artifactId, position };
    } finally { staging.close(); }
  } finally { release(); }
}
