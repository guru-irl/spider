import { dispatchPeers } from "./peer-policy";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { openDbReadOnly, type Db } from "@spider/db-core";
import { conversationFeedHead, exportConversationPage, type ConversationFeedPosition, type ConversationScope } from "@spider/db-core/roam/conversation-feed";
import { openLinkedStore, readStoreLink, type StoreLink } from "@spider/db-core/roam/store-links";
import { stageConversationArtifact, transferArtifact } from "./artifacts";
import { encodeConversationArtifact } from "./bulk-transfer";
import { conversationArtifactJournal, conversationTransferId, parseConversationFeedPosition, type ConversationFeedOffer, type ConversationFeedRequest } from "./conversation-feed-protocol";
import { cacheConversationCoverage, cachedConversationCoverage, forgetConversationCoverage } from "./conversation-feed-status";
import type { Peer, Transport } from "./contracts";
import { hasMovingHome, readManagedHome, sameManagedHome } from "./relocate/home";
import { fields, type createRelocateJournal } from "./relocate/journal";
import { callV0 } from "./relocate/peer-call";
import { assertPinnedMoveLinks } from "./relocate/context-placement";
import { sameIntercomRoute } from "./relocate/intercom-routes";
import type { RelocateAdapterOptions, RelocateId, SessionId, SettledHome } from "./relocate/types";
import { conversationStagingRoot, hash, openOutgoingStaging } from "./staging";

type Feed = { home: SettledHome & { moveId: RelocateId }; source: StoreLink; target: StoreLink; scope: ConversationScope };

export function createConversationSender(options: RelocateAdapterOptions, checkpoints: ReturnType<typeof createRelocateJournal>,
  transport: Transport, stagingRoot: string, hasQueuedOrActiveMove: (machineId: string) => boolean) {
  const { globalDb, config, limits } = options;
  const feedRoot = conversationStagingRoot(stagingRoot);
  const offset = new Map<string, number>();
  // A timed-out offer may have switched the box's scope. Trust ready
  // coverage only after this sender has confirmed the active mode.
  const confirmedRepoMode = new Map<string, boolean>();
  const sharedRepo = () => config.shareRepoConversations === true;
  const enrolled = (peer: Peer) => config.enabled && dispatchPeers(config).some(current => sameIntercomRoute(current, peer));
  const mayShare = (peer: Peer) => enrolled(peer) && !hasQueuedOrActiveMove(peer.machineId) && !hasMovingHome(globalDb, peer.machineId);
  async function candidates(peer: Peer): Promise<Feed[]> {
    const rows = globalDb.prepare("SELECT session_id FROM session_homes WHERE machine_id=? AND move_id IS NOT NULL AND state IN ('stopped','running') ORDER BY session_id")
      .pluck().all(peer.machineId) as SessionId[];
    const feeds: Feed[] = [], seen = new Set<string>(), repo = sharedRepo();
    for (const sessionId of rows) try {
      const home = readManagedHome(globalDb, sessionId);
      if (!home?.moveId || home.state === "moving" || home.machineId !== peer.machineId || options.cutover?.sessionBlockers[sessionId]) continue;
      const saved = await checkpoints.load(home.moveId);
      const result = saved?.result, plan = saved?.plan;
      if (!result || result.disposition !== "relocated" || result.home.sessionId !== sessionId || result.home.machineId !== peer.machineId ||
          result.home.epoch > home.epoch || plan?.version !== 1 || plan.source.machineId !== config.machineId || !saved?.installed?.proof ||
          !saved.captured || !("sourceCuts" in saved.captured)) continue;
      const key = plan.sourcePlacement.stores[1];
      if (options.cutover?.blockedStores.includes(key) || repo && seen.has(key)) continue;
      const source = readStoreLink(globalDb, key), target = saved.installed.proof.stores[1];
      if (!source || source.machineId !== config.machineId || source.storage !== "native" || source.streamId !== saved.captured.sourceCuts[1]?.streamId ||
          target.key !== key || target.machineId !== peer.machineId || target.storage !== "private") continue;
      assertPinnedMoveLinks(plan, "source", options);
      feeds.push({ home: { ...home, moveId: home.moveId }, source, target, scope: repo ? null : sessionId });
      seen.add(key);
    } catch { /* A missing or superseded proof never authorizes a feed. */ }
    return feeds;
  }

  async function call(peer: Peer, request: ConversationFeedRequest | { version: 1; kind: "hello" }) {
    const reply = await callV0(options.transport, peer, request, {
      replyBytes: Math.min(limits.replyBytes, 4096), controlMs: Math.min(limits.controlMs, limits.fileMs),
    });
    return reply.ok ? reply.value : undefined;
  }

  function readPosition(value: unknown, offer: ConversationFeedOffer): ConversationFeedPosition {
    const row = fields(value, "version", "artifactId", "position");
    if (row.version !== 1 || row.artifactId !== offer.artifactId) throw new Error("Conversation feed reply has a different offer");
    return parseConversationFeedPosition(row.position, offer.head);
  }

  async function share(peer: Peer, feed: Feed): Promise<"no-page" | "more" | "finished" | "deferred"> {
    const { home, source, target, scope } = feed;
    const assertCurrent = () => {
      if (!mayShare(peer) || sharedRepo() !== (scope === null) || !sameManagedHome(readManagedHome(globalDb, home.sessionId), home) ||
          !isDeepStrictEqual(readStoreLink(globalDb, source.key), source)) throw new Error("Conversation feed authorization changed");
    };
    function readSource<T>(run: (db: Db) => T): T {
      assertCurrent();
      const db = openLinkedStore(globalDb, source, file => openDbReadOnly(file, { busyTimeoutMs: 0 }));
      try { return run(db); } finally { db.close(); }
    }
    const offer: ConversationFeedOffer = { ...readSource(db => conversationFeedHead(db, scope)), scope,
      storeKey: source.key as ConversationFeedOffer["storeKey"], sourceStream: source.streamId, targetStream: target.streamId,
      sessionId: home.sessionId, moveId: home.moveId, epoch: home.epoch, artifactId: `conversation-${randomUUID()}` };
    const cached = cachedConversationCoverage(globalDb, peer.machineId, offer);
    const prior = cached?.position;
    const sameHome = cached !== undefined && cached.sessionId === home.sessionId && cached.epoch === home.epoch && cached.moveId === home.moveId;
    const modeKey = `${peer.machineId}:${target.streamId}`, repoMode = scope === null;
    if (prior?.collision && confirmedRepoMode.get(modeKey) === repoMode) {
      // Only a new feed identity or an operator clearing the repaired receipt and
      // its cached coverage can reopen this range. New rows alone do not fix it.
      if (!sameHome || prior.head < offer.head)
        cacheConversationCoverage(globalDb, peer.machineId, offer, { ...prior, head: Math.max(prior.head, offer.head) });
      return "no-page";
    }
    if (sameHome && prior?.cursor === offer.head && prior.head === offer.head && confirmedRepoMode.get(modeKey) === repoMode)
      return "no-page";
    confirmedRepoMode.delete(modeKey);
    const base = { version: 1, kind: "conversation-feed", sourceMachine: config.machineId } as const;
    const position = readPosition(await call(peer, { ...base, action: "offer", offer }), offer);
    assertCurrent();
    cacheConversationCoverage(globalDb, peer.machineId, offer, position);
    confirmedRepoMode.set(modeKey, repoMode);
    if (position.collision || position.cursor === offer.head) return "no-page";
    // A receiver requests the next range with its own durable cursor. The hub
    // selects the store, scope, generation, bounds and every byte of the page.
    const { bytes: raw, through } = readSource(db => exportConversationPage(db, offer, position.cursor));
    const wire = encodeConversationArtifact(raw);
    try {
      const manifest = stageConversationArtifact(wire, limits, feedRoot, offer.artifactId);
      const guardedTransport: Transport = { ...transport,
        resolve(...args) { assertCurrent(); return transport.resolve(...args); },
        exec(...args) { assertCurrent(); return transport.exec(...args); },
      };
      const received = await transferArtifact(peer, manifest, { transport: guardedTransport, journal: conversationArtifactJournal,
        limits: { ...limits, transferMs: Math.min(limits.transferMs, limits.fileMs), retryDelaysMs: [] },
        root: feedRoot, operationId: conversationTransferId(offer.artifactId) });
      if (received.code !== 0) return "deferred";
      assertCurrent();
      const applied = readPosition(await call(peer, { ...base, action: "apply", artifactId: offer.artifactId,
        after: position.cursor, byteLength: manifest.byteLength, sha256: manifest.sha256, rawBytes: raw.length, rawSha256: hash(raw) }), offer);
      if (applied.collision === null ? applied.cursor !== through : applied.cursor !== position.cursor || applied.collision.through !== through)
        throw new Error("Conversation feed reply does not cover the exact page");
      assertCurrent();
      cacheConversationCoverage(globalDb, peer.machineId, offer, applied);
      return !applied.collision && applied.cursor < applied.head ? "more" : "finished";
    } finally {
      // The next attempt re-exports only what the box still needs. A crashed
      // sender's unreferenced artifact is eligible for the normal staging sweep.
      try {
        const outgoing = openOutgoingStaging(feedRoot, limits, false);
        try { outgoing.remove(offer.artifactId); } finally { outgoing.close(); }
      } catch { /* Staging cleanup cannot undo a committed page. */ }
    }
  }

  return async function syncConversation(peer: Peer): Promise<boolean> {
    if (!mayShare(peer) || options.cutover?.globalBlockers.length) return false;
    const feeds = await candidates(peer);
    if (!feeds.length) { offset.delete(peer.machineId); return false; }
    if (!mayShare(peer)) return false;
    const handle = await options.transport.resolve(peer, { timeoutMs: limits.controlMs });
    if (!sameIntercomRoute(peer, handle) || !mayShare(handle)) return false;
    const hello = await call(handle, { version: 1, kind: "hello" });
    if (!mayShare(handle) || hello?.version !== 1 || hello.machineId !== peer.machineId) return false;
    if (hello.conversationFeedV1 !== 1) {
      for (const feed of feeds) if (sameManagedHome(readManagedHome(globalDb, feed.home.sessionId), feed.home))
        forgetConversationCoverage(globalDb, peer.machineId, feed.source.key, feed.scope);
      return false;
    }
    const first = (offset.get(peer.machineId) ?? 0) % feeds.length;
    for (let i = 0; i < feeds.length; i++) {
      if (!mayShare(handle)) return false;
      const index = (first + i) % feeds.length;
      offset.set(peer.machineId, (index + 1) % feeds.length);
      try {
        const result = await share(handle, feeds[index]);
        if (result !== "no-page") return result === "more" || result === "finished" && i + 1 < feeds.length;
      } catch { /* This range can retry without blocking another approved store. */ }
    }
    return false;
  };
}
