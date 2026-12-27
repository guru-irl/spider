import { AsyncLocalStorage } from "node:async_hooks";
import { beginPhase, SyncTimings, type PeerSyncTiming, type SyncTiming } from "./sync-timing";
import { isPlanned, readUpgrade } from "@spider/db-core/roam/upgrade-state";
import { assertDispatch, dispatchPeers } from "./peer-policy";
import { admittedSessions, convertLegacyPair, isJoinedPair, notePairCursor, repoStartNeeded, sessionFilterIdentity } from "./unplanned-join";
import { assertPeerAdmitted, checkHub, checkReply, checkStep, checkDelivery, checkPrefixReady, checkRecordedDelivery, GlobalProofFailures, HistoryRequired, proofFrameBytes, proveStore, sealedThrough, upgradePlan } from "./ledger-upgrade-sync";
import type { Pin, Plan } from "@spider/db-core/roam/upgrade-contracts";
import type { ExchangeSeed } from "./ledger-upgrade-contracts";
import { listStoreKeys, parseUngathered, type UngatheredStore } from "./store-inventory";
import { listStoreLinks, readStoreLink } from "@spider/db-core/roam/store-links";
import { BULK_REJECTED_CAUSE, causeCode, safeCauseCode, type AgentOperationKind } from "./cause-codes";
import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { existsSync, unlinkSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { SCHEMA_VERSION, type Db } from "@spider/db-core";
import { CursorMismatchError, MissingRelayProofError } from "@spider/db-core/roam/apply";
import { InvalidBulkPayload } from "@spider/db-core/roam/bulk-codec";
import { enqueueRepoMemoryStart } from "@spider/db-core/roam/export";
import { localEntries, readLocal, writeLocal } from "@spider/db-core/roam/local-state";
import { assertBatchHeader, isRoamUuid, parseRoamJson, storeScope } from "@spider/db-core/roam/codec";
import type { ApplyReceipt, Home, JsonObject, StoreBarrier, StoreKey } from "@spider/db-core/roam/types";
import { BULK_SLICE_PENDING, pullArtifact, readManifestPages, retryMoveArtifact, stageArtifact, transferArtifact } from "./artifacts";
import { BULK_MANIFEST_BYTES, bulkOffer, bulkStagingCap, bulkWireLimit, parseBulkEncoding, storeArtifactKind, type BulkEncoding } from "./bulk-format";
import { barrierWatermarks } from "./barriers";
import type { ArtifactManifest, Clock, Journal, Limits, Operation, Outcome, Peer, RoamConfig, StorePort, SyncOutcome, SyncService, Transport } from "./contracts";
import { appendMirror, type MirrorSource } from "./mirrors";
import { isRevoked, syncHandshake, type SyncHandshake } from "./revocation";
import { assignInitialHomeIfAbsent, markInitialConflict } from "./homes";
import { readOnlyOperation, releaseJournalArtifact, type ArtifactJournal } from "./journal";
import { agentFailureCode, isPeerConnectivityError, isPeerFailureReason, isSyncConnectivityFailure, MovePeerRefusal, peerFailureReason, RecoveryArtifactError, RecoveryResponseError, syncArtifactFailureReason } from "./peer-errors";
import { loadPeerState, receiptMatches, sizedBytes, type PeerState, type PendingBatch } from "./peer-state";
import { acquireBulkArtifactLease, acquireTransferLease, defaultStagingRoot, kindLimit, MissingStagedArtifactError, openOutgoingStaging, openStaging } from "./staging";
import { removeOutgoing, type StoreAdapter } from "./stores";
import { parseFirstHomeWithheld, type FirstHomeWithheld } from "./first-home-diagnostics";
import type { MoveSyncOptions, MoveTransportScope, StoreCut } from "./move-store-cuts";
import { ledgerAdmissionUnavailable, peerNotAdmitted, holderUnavailable, globalIncomplete, globalChanged, syncCauseCode, syncReason, syncStoreLabel, type SyncPhase } from "./sync-reason";

export interface SyncPorts {
  stagingRoot?: string;
  config: RoamConfig; globalDb: Db; transport: Transport; journal: Journal; clock: Clock; stores: StorePort;
  /** Leave actual first-home creation to fenced relocation on v0. */
  assignLegacyFirstHomes?: boolean;
  /** Hosting composition supplies the private hub journal and retire-only reconnect delivery. */
  revocationDb?: Db;
  retireOnly?(peer: Peer, reply: Extract<SyncHandshake, { kind: "retire-only" }>): Promise<void>;
  mirrors?: {
    root: string; homes(machine: string): readonly Home[];
    /** A local verified copy of the peer's exact installed session, never metadata replication. */
    source(home: Home, peer: Peer): Promise<MirrorSource>;
  };
  onPeerSync?(peer: Peer, results: readonly Outcome<ApplyReceipt>[]): void | Promise<void>;
  /** Hub-local work runs once per periodic or manual cycle, even if there are no peers. */
  onHubCycle?(): Promise<void>;
  /** Reads from other machines. Its own slot, so a slow machine never delays onHubCycle. */
  onHubPull?(active: () => boolean): Promise<void>;
  /** Return true after making progress when another conversation page is due. */
  onBackgroundFeed?(peer: Peer): Promise<boolean>;
}
export interface SyncAdapter extends SyncService {
  exchangeSeed: ExchangeSeed;
  sync(machine?: string, reportTiming?: (timing: SyncTiming) => void): Promise<readonly SyncOutcome[]>;
  drain(): Promise<void>;
  /** The public sync command may schedule index work; the move-facing sync method never does. */
  syncBackground(machine?: string, reportTiming?: (timing: SyncTiming) => void): Promise<readonly SyncOutcome[]>;
  /** Exchange the saved streams until the receiving cursors cover their cuts. */
  syncMoveCuts(peer: Peer, direction: "pull" | "push", cuts: readonly StoreCut[], move?: MoveSyncOptions): Promise<readonly StoreCut[]>;
  prepareJoinedSession(peer: Peer, key: StoreKey, stream: string): Promise<void>;
  syncGlobal(peer: Peer): Promise<void>;
  /** Schedule an enrolled peer now, or just after its current batch. */
  requestPeerSync(machineId: string): void;
}
type Remaining = () => number;
type MoveExchange = { kind: "global" } | { kind: "cut"; cut: StoreCut; remaining: Remaining; progress: () => void; move?: MoveSyncOptions };
class SyncFailure extends Error {
  readonly code: 1 | 2 | 3;
  readonly operationId: string | null;
  readonly causeCode?: string;
  readonly operationKind?: AgentOperationKind;
  constructor(code: 1 | 2 | 3, message: string, operationId: string | null = null, causeCode?: string, operationKind?: AgentOperationKind, cause?: unknown) {
    super(message, { cause }); this.code = code; this.operationId = operationId; this.causeCode = causeCode; this.operationKind = operationKind;
  }
}
class AttributedFailure {
  constructor(readonly error: unknown, readonly phase: SyncPhase, readonly key: StoreKey) {}
}
class QuarantinedStore extends SyncFailure {
  constructor(readonly sessions: string[]) { super(1, "Peer store is quarantined"); }
}
function object(value: unknown): value is JsonObject { return !!value && typeof value === "object" && !Array.isArray(value); }
function outcome(code: 0 | 1 | 2 | 3, reason: string, operationId: string, value: ApplyReceipt | null = null): Outcome<ApplyReceipt> {
  return { code, reason, operationId, home: null, epoch: null, repairCommand: null, value };
}
function failure(error: unknown, id: string, phase: SyncPhase = "gather", key?: StoreKey): SyncOutcome {
  if (error instanceof AttributedFailure) { phase = error.phase; key = error.key; error = error.error; }
  const cause = error instanceof Error ? error.cause : undefined;
  const unreachable = [error, cause].some(value => isPeerConnectivityError(value) || value instanceof Error && value.name === "HerdrError" &&
    "code" in value && ["machine-not-found", "connection-refused", "connection-closed", "cli-timeout", "peer-invalidated", "core-changed", "missing-hc", "spawn-error", "spawn_failed", "core-unavailable"].includes(String(value.code)));
  const tagged = (result: Outcome<ApplyReceipt>): SyncOutcome => key && !unreachable ? { ...result, storeKey: key } : result;
  if (error instanceof HistoryRequired) return tagged(outcome(1, error.message, id));
  const peerFailure = peerFailureReason(error);
  if (peerFailure) return tagged(outcome(1, peerFailure, id));
  if (isPeerConnectivityError(error) || error instanceof Error && error.name === "HerdrError")
    return outcome(3, "Peer operation is pending reconciliation", id);
  if (error instanceof RecoveryArtifactError) return tagged(outcome(error.code, error.message, id));
  if (error instanceof RecoveryResponseError) return tagged({ ...outcome(error.code, error.reason, error.operationId), operationKind: error.operationKind,
    ...(error.causeCode ? { causeCode: error.causeCode } : {}) });
  const causeCode = error instanceof SyncFailure ? error.causeCode : syncCauseCode(error);
  return tagged({ ...outcome(error instanceof SyncFailure ? error.code : error && typeof error === "object" && "retryable" in error && error.retryable ? 3 : 1,
    error instanceof SyncFailure ? error.message : syncReason(error, phase, key), error instanceof SyncFailure ? error.operationId ?? id : id),
    ...(causeCode ? { causeCode } : {}),
    ...(error instanceof SyncFailure && error.operationKind ? { operationKind: error.operationKind } : {}) });
}

/** Convert only sync work failures; control transport failures remain visible to callers. */
export async function syncOutcomes(work: () => Promise<readonly Outcome<ApplyReceipt>[]>): Promise<readonly Outcome<ApplyReceipt>[]> {
  try { return await work(); } catch (error) { return [failure(error, "")]; }
}
function discard(file: string): void { if (existsSync(file)) unlinkSync(file); }
function lostBulkOffer(pending: PendingBatch, offer: number | undefined): boolean {
  return pending.bulkBytes !== undefined && (offer === undefined || offer < pending.bulkBytes);
}
function bulkRejected(error: unknown): boolean {
  return error instanceof SyncFailure && error.code === 1 && error.causeCode === BULK_REJECTED_CAUSE;
}
function transferFailure(reason: string, fallback: string): string {
  return reason === BULK_SLICE_PENDING ? reason : syncArtifactFailureReason(reason, fallback);
}

type SyncSlots = { active: number; capacity: number };
type QueuedSync = { machineId?: string; slots: SyncSlots; run(): Promise<void> };
type SyncAdmission = { background: SyncSlots; machineId?: string } | { background?: never; machineId: string };
type CatalogQueue = {
  active: number;
  activePeers: Set<string>;
  moveSlots: SyncSlots;
  moves: QueuedSync[];
  background: QueuedSync[];
};
// Adapters for the same catalog share pending batches and artifacts. Claim a
// peer only when its work also has a slot, so a queued round cannot block a move.
const catalogQueues = new Map<string, CatalogQueue>();
function pumpSyncQueue(key: string, queue: CatalogQueue): void {
  const blockedPeers = new Set(queue.activePeers);
  for (const jobs of [queue.moves, queue.background]) {
    for (let i = 0; i < jobs.length;) {
      const job = jobs[i], { machineId, slots } = job;
      const peerBlocked = machineId !== undefined && blockedPeers.has(machineId);
      // A blocked job keeps its place for this peer only. Other peers can use free slots.
      if (machineId !== undefined) blockedPeers.add(machineId);
      if (peerBlocked || slots.active >= slots.capacity) { i++; continue; }
      jobs.splice(i, 1);
      slots.active++;
      queue.active++;
      if (machineId !== undefined) queue.activePeers.add(machineId);
      void job.run().finally(() => {
        if (machineId !== undefined) queue.activePeers.delete(machineId);
        slots.active--;
        queue.active--;
        pumpSyncQueue(key, queue);
      });
    }
  }
  if (!queue.active && !queue.moves.length && !queue.background.length) catalogQueues.delete(key);
}
function queueSync<T>(globalDb: Db, work: () => Promise<T>, { background, machineId }: SyncAdmission): Promise<T> {
  const key = globalDb.raw.name;
  let queue = catalogQueues.get(key);
  if (!queue) {
    queue = { active: 0, activePeers: new Set(), moveSlots: { active: 0, capacity: 1 }, moves: [], background: [] };
    catalogQueues.set(key, queue);
  }
  const slots = background ?? queue.moveSlots;
  const jobs = background ? queue.background : queue.moves;
  return new Promise<T>((resolve, reject) => {
    jobs.push({ machineId, slots, run: () => Promise.resolve().then(work).then(resolve, reject) });
    pumpSyncQueue(key, queue);
  });
}

export function createSync(ports: SyncPorts): SyncAdapter {
  const { config, stores, globalDb, transport, journal, clock } = ports;
  const syncRoot = () => ports.stagingRoot ?? defaultStagingRoot();
  let running = false;
  const inFlight = new Map<string, Promise<readonly Outcome<ApplyReceipt>[]>>();
  type PeerRound = {
    required?: StoreBarrier;
    cursor?: StoreBarrier;
    changedStream: boolean;
    globalPushed: boolean;
    globalFailed: boolean;
    holder?: Pin;
    previousSync?: number | null;
  };
  const peerRounds = new Map<string, PeerRound>();
  const scopedInFlight = new Set<Promise<unknown>>();
  async function trackScopedSync<T>(task: Promise<T>): Promise<T> {
    scopedInFlight.add(task);
    try { return await task; }
    finally { scopedInFlight.delete(task); }
  }
  const timers = new Map<string, () => void>();
  const feedTimers = new Map<string, () => void>();
  const feedWork = new Map<string, Promise<void>>();
  const feedSlots = { active: 0, capacity: 1 };
  const hubWork = new Map<"onHubCycle" | "onHubPull", Promise<void>>();
  let hubEpoch = 0;
  let cancelHubCycle: (() => void) | undefined;
  const requested = new Set<string>();
  const backgroundSlots = { active: 0, capacity: config.limits.peerConcurrency };
  // The trace follows the actual shared peer job, not the caller that joined it.
  const activeTiming = new AsyncLocalStorage<PeerSyncTiming>();
  function timePhase<T>(phase: "transport" | "apply", work: () => Promise<T>): Promise<T> {
    const timing = activeTiming.getStore();
    if (!timing) return work();
    const finish = beginPhase(timing, phase);
    return (async () => { try { return await work(); } finally { finish(); } })();
  }
  let roundTiming: SyncTimings | undefined;
  function queuePeer<T>(timing: PeerSyncTiming, work: () => Promise<T>, machineId?: string): Promise<T> {
    const dequeue = beginPhase(timing, "queue");
    return queueSync(globalDb, () => { dequeue(); return activeTiming.run(timing, work); }, { background: backgroundSlots, machineId });
  }

  function record(id: string, action: string, result: JsonObject): void {
    try { journal.record(id, action, result); }
    catch { throw new SyncFailure(3, "Operation journal result is pending reconciliation", id); }
  }
  function admitted(peer: Peer): boolean {
    try { assertDispatch(config, peer); assertPeerAdmitted(globalDb, peer.machineId); return true; } catch { return false; }
  }
  function assertNotRevoked(peer: Peer): void {
    assertDispatch(config, peer);
    assertPeerAdmitted(globalDb, peer.machineId);
    if (ports.revocationDb && isRevoked(ports.revocationDb, peer.machineId)) throw new SyncFailure(1, "machine-revoked");
  }
  function checkProofPeer(peer: Peer) {
    const matches = config.peers.filter(p => p.machineId === peer.machineId);
    if (!config.enabled || config.role !== "hub" || matches.length !== 1 || !isDeepStrictEqual(matches[0], peer))
      throw new SyncFailure(1, "Ledger proof peer changed");
  }
  async function remote(peer: Peer, kind: AgentOperationKind, args: JsonObject, id: string = randomUUID(), remaining?: Remaining, move?: MoveTransportScope): Promise<JsonObject> {
    assertNotRevoked(peer);
    const operation: Operation = { id, machineId: peer.machineId, expectedEpoch: null, kind, args };
    const readOnly = readOnlyOperation(kind);
    const saved = readOnly ? { kind: "new", result: null } as const : journal.begin(operation);
    if (saved.kind === "done" && kind !== "ledger-proof") {
      if (kind === "split" && typeof saved.result?.wire === "string") {
        const replay = JSON.parse(saved.result.wire) as { value: JsonObject };
        if (!object(replay.value)) throw new SyncFailure(1, "Invalid saved manifest page");
        return replay.value;
      }
      if (!object(saved.result?.value)) throw new SyncFailure(1, "Invalid journal result");
      return saved.result.value;
    }
    let decoded: unknown;
    let wire = "";
    try {
      const handle = transport.request ? undefined : await timePhase("transport", () => transport.resolve(peer, remaining ? { timeoutMs: Math.min(config.limits.fileMs, remaining()) } : undefined));
      if (handle && handle.machineId !== peer.machineId) throw new SyncFailure(1, "Enrolled machine identity does not match");
      const beforeSend = () => { assertNotRevoked(peer); if (kind === "ledger-proof") checkProofPeer(peer); };
      beforeSend();
      const { controlMs, exportMs, importMs, transferMs } = config.limits;
      // Bulk export also compresses and stages the snapshot before replying.
      const timeoutMs = kind === "export" ? (bulkOffer(args.bulkStoreV1) !== undefined ? Math.max(exportMs, Math.min(importMs, transferMs)) : exportMs)
        : kind === "import" ? importMs : controlMs;
      const argv = ["roam", "agent", JSON.stringify(operation)];
      const call = { timeoutMs: remaining ? Math.min(timeoutMs, remaining()) : timeoutMs,
        maxBytes: config.limits.replyBytes, beforeSend, ...(move && { move }) };
      const bytes = await timePhase("transport", () => transport.request ? transport.request(peer, argv, call) : transport.exec(handle!, argv, call));
      // A late mutation reply can reconcile work that already finished. A late read cannot prove a cut.
      if (readOnly) remaining?.();
      if (!Buffer.isBuffer(bytes) || bytes.length > config.limits.replyBytes) throw new Error("Invalid reply");
      const parse = JSON.parse as unknown as (text: string, reviver: (key: string, value: unknown, context?: { source?: string }) => unknown) => unknown;
      wire = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      decoded = parse(wire, (key, value, context) => {
        if (typeof value === "number" && key !== "applyMs" && key !== "confidence") {
          if (!context?.source) throw new Error("Missing numeric source");
          parseRoamJson(context.source);
        }
        return value;
      });
    } catch (error) {
      if (error instanceof SyncFailure || error instanceof MovePeerRefusal) throw error;
      const peerFailure = peerFailureReason(error);
      const operationKind = move ? kind : undefined;
      if (peerFailure) throw new SyncFailure(1, peerFailure, id, undefined, operationKind, error);
      throw new SyncFailure(3, "Peer operation is pending reconciliation", id, undefined, operationKind, error);
    }
    assertNotRevoked(peer);
    if (!object(decoded) || ![0, 1, 2, 3].includes(decoded.code as number) || decoded.operationId !== id) throw new SyncFailure(1, "Invalid peer outcome");
    if (decoded.code !== 0) {
      if (kind === "receipt" && decoded.code === 3 && decoded.reason === "Receipt is pending") return { pending: true };
      const reason = agentFailureCode(decoded.reason) ?? (typeof decoded.reason === "string" && (decoded.reason === "roaming-disabled" || decoded.reason === "history-required" || /^(?:Roaming row |Mapping fenced replica |Staging full \(quota\) at )/.test(decoded.reason))
        ? decoded.reason : `peer-${kind}-refused`);
      const cause = safeCauseCode(decoded.causeCode) ?? (reason === "agent-operation-failed" ? causeCode(null, kind) : undefined);
      throw new SyncFailure(decoded.code as 1 | 2 | 3, reason, id, cause, kind);
    }
    if (!object(decoded.value)) throw new SyncFailure(1, "Invalid peer value");
    if (!readOnly && saved.kind !== "done") record(id, "done", { value: decoded.value, ...(kind === "split" ? { wire } : {}) });
    return decoded.value;
  }
  function handshake(value: JsonObject, peer: Peer): void {
    if (value.protocol !== 1 || value.schema !== SCHEMA_VERSION || value.machineId !== peer.machineId) throw new SyncFailure(1, `Peer ${peer.machineId} protocol, schema or enrolled identity needs repair`);
  }
  function bulkBytes(capability: unknown): number | undefined {
    const cap = bulkOffer(capability);
    return cap === undefined ? undefined : bulkOffer(Math.min(cap, bulkStagingCap(config.limits)));
  }
  function needsRepoStart(key: StoreKey): boolean {
    return config.role === "hub" && repoStartNeeded(globalDb, key);
  }
  function requireRepoStart(peer: Peer, key: StoreKey, value: JsonObject): void {
    if (value.repoMemoryStartV1 !== true && needsRepoStart(key))
      throw new SyncFailure(1, `${peer.alias} has to be updated first`);
  }
  async function remoteCursor(peer: Peer, key: StoreKey, stream: string, remaining?: Remaining, move?: MoveTransportScope) {
    const value = await remote(peer, "cursor", { storeKey: key, sourceMachine: config.machineId, stream }, undefined, remaining, move);
    requireRepoStart(peer, key, value);
    if (typeof value.lastSeq !== "number" || !Number.isSafeInteger(value.lastSeq) || value.lastSeq < 0) throw new SyncFailure(1, "Invalid peer cursor");
    notePairCursor(globalDb, peer.machineId, key, stream, value.lastSeq);
    return { lastSeq: value.lastSeq, bulkBytes: bulkBytes(value.bulkStoreV1), memoryReplay: value.memoryReplayV1 === true,
      repoMemoryStartV1: value.repoMemoryStartV1 === true };
  }
  async function manifest(peer: Peer, value: JsonObject, pending: PendingBatch, bulk: BulkEncoding | undefined, remaining?: Remaining, move?: MoveTransportScope) {
    const descriptor = value.artifact, kind = storeArtifactKind(bulk);
    if (!object(descriptor) || descriptor.id !== pending.id || descriptor.kind !== kind || typeof descriptor.head !== "string" ||
        typeof descriptor.byteLength !== "number" || !Number.isSafeInteger(descriptor.byteLength) ||
        descriptor.byteLength < 1 || descriptor.byteLength > kindLimit(kind, config.limits) ||
        typeof descriptor.manifestDigest !== "string" || typeof descriptor.pageBytes !== "number" || !Number.isSafeInteger(descriptor.pageBytes) ||
        descriptor.pageBytes < 1 || descriptor.pageBytes > config.limits.manifestBytes || typeof descriptor.pageCount !== "number" ||
        !Number.isSafeInteger(descriptor.pageCount) || descriptor.pageCount < 1 || descriptor.pageCount > config.limits.hardBatchBytes) throw new SyncFailure(1, "Invalid export manifest descriptor");
    if (bulk && descriptor.byteLength > bulkWireLimit(bulk.rawBytes)) throw new InvalidBulkPayload("Bulk artifact exceeds its advertised wire limit");
    const pages: Buffer[] = [];
    let manifestBytes = 0;
    for (let index = 0; index < descriptor.pageCount; index++) {
      const page = await remote(peer, "split", { artifactId: pending.id, manifestDigest: descriptor.manifestDigest,
        head: descriptor.head, pageBytes: descriptor.pageBytes, index }, `${pending.id}-page-${index}`, remaining, move);
      if (!object(page.page)) throw new SyncFailure(1, "Invalid manifest page");
      const bytes = Buffer.from(JSON.stringify(page.page));
      manifestBytes += bytes.length;
      if (bulk && manifestBytes > BULK_MANIFEST_BYTES) throw new InvalidBulkPayload("Bulk artifact manifest exceeds size limit");
      pages.push(bytes);
    }
    const result = readManifestPages(descriptor.head, pages, config.limits);
    if (result.id !== descriptor.id || result.kind !== kind || result.sha256 !== descriptor.sha256 || result.byteLength !== descriptor.byteLength) throw new SyncFailure(1, "Conflicting export manifest");
    return result;
  }
  function updatePeerState<T>(peer: Peer, change: (state: PeerState) => T): T {
    return globalDb.raw.transaction(() => {
      const state = loadPeerState(globalDb, peer.machineId, config.limits.targetBatchBytes);
      const result = change(state);
      writeLocal(globalDb, "sync-peer", peer.machineId, state);
      return result;
    }).immediate();
  }
  function attempt(peer: Peer, direction: "pull" | "push", key: StoreKey, after: number, through?: number,
    capabilities?: Pick<PendingBatch, "relayRefs" | "bulkBytes" | "memoryReplayBefore" | "filterIdentity">): PendingBatch | undefined {
    const name = `${direction}:${key}`;
    return updatePeerState(peer, state => {
      if (state.pending[name]) return state.pending[name];
      if (through !== undefined && after >= through) return undefined;
      return state.pending[name] = { id: randomUUID(), key, after, targetBytes: state.targetBytes, batch: null, exported: null,
        ...capabilities };
    });
  }
  function checkpoint<T>(peer: Peer, direction: "pull" | "push", pending: PendingBatch, change: (current: PendingBatch) => T): T {
    return updatePeerState(peer, state => {
      const current = state.pending[`${direction}:${pending.key}`];
      if (current?.id !== pending.id) throw new SyncFailure(3, "Pending batch was superseded", pending.id);
      return change(current);
    });
  }
  function complete(peer: Peer, direction: "pull" | "push", pending: PendingBatch, receipt?: ApplyReceipt) {
    updatePeerState(peer, state => {
      const name = `${direction}:${pending.key}`, current = state.pending[name];
      if (!current) return;
      if (current.id !== pending.id) throw new SyncFailure(3, "Pending batch was superseded", pending.id);
      if (receipt) state.targetBytes = sizedBytes(state.targetBytes, receipt.applyMs, config.limits.applyTargetMs, config.limits.targetBatchBytes);
      delete state.pending[name];
    });
  }
  function abandonBulk(peer: Peer, direction: "pull" | "push", pending: PendingBatch): void {
    // Record the decision before removing a file the old attempt still names.
    checkpoint(peer, direction, pending, current => { current.abandonBulk = true; });
  }
  function discardPending(peer: Peer, pending: PendingBatch, movePriority: boolean): void {
    const root = syncRoot();
    const releaseArtifact = pending.bulkBytes === undefined ? null : acquireBulkArtifactLease(root, pending.id);
    if (pending.bulkBytes !== undefined && !releaseArtifact) throw new SyncFailure(3, "Superseded bulk artifact is still active", pending.id);
    let release: (() => void) | null = null;
    try {
      release = acquireTransferLease(root, peer.machineId, config.limits.peerConcurrency, movePriority);
      if (!release) throw new SyncFailure(3, "Superseded artifact cleanup is waiting for a peer slot", pending.id);
      if (existsSync(`${root}/incoming/${peer.machineId}/quota.db`)) {
        const staging = openStaging(root, peer.machineId, config.limits);
        try { staging.discard(pending.id, () => true); } finally { staging.close(); }
      }
      if (existsSync(`${root}/outgoing/quota.db`)) {
        const staging = openOutgoingStaging(root, config.limits, false);
        try { staging.remove(pending.id); } finally { staging.close(); }
      }
      if (pending.batch) discard(pending.batch.file);
      const artifactJournal = journal as Partial<ArtifactJournal>;
      for (const id of [pending.id, `accept-${pending.id}`, `pull-${pending.id}`, `send-${pending.id}`, `import-${pending.id}`]) artifactJournal.cancel?.(id);
      releaseJournalArtifact(journal, pending.id);
    } finally { try { release?.(); } finally { releaseArtifact?.(); } }
  }
  async function releaseExport(peer: Peer, pending: PendingBatch, sha256: string, remaining?: Remaining, move?: MoveTransportScope): Promise<void> {
    const id = `release-${pending.id}`;
    try { await remote(peer, "release-export", { exportId: pending.id, sha256 }, id, remaining, move); }
    catch (error) {
      // The local store decides what committed. A peer that no longer knows this export has nothing left to release.
      if (!(error instanceof SyncFailure) || error.code !== 1 || error.causeCode !== "unexpected-release-export") throw error;
      record(id, "done", { value: { released: null } });
    }
  }
  async function supersededPull(peer: Peer, pending: PendingBatch, value: JsonObject | null, movePriority: boolean, remaining?: Remaining, move?: MoveTransportScope): Promise<void> {
    const descriptor = value?.artifact;
    if (object(descriptor) && typeof descriptor.sha256 === "string") await releaseExport(peer, pending, descriptor.sha256, remaining, move);
    discardPending(peer, pending, movePriority); complete(peer, "pull", pending);
  }
  async function pull(peer: Peer, key: StoreKey, results: Outcome<ApplyReceipt>[], moveExchange?: MoveExchange, holder?: Pin) {
    const movePriority = moveExchange !== undefined;
    const exchange = moveExchange?.kind === "cut" ? moveExchange : undefined;
    const remaining = exchange?.remaining;
    const move = exchange?.move && { ...exchange.move.fence, storeKey: key };
    let info = await remote(peer, "inventory", { storeKey: key }, undefined, remaining, move); handshake(info, peer);
    requireRepoStart(peer, key, info);
    if (exchange && (info.storeKey !== key || !isRoamUuid(info.stream) || info.stream !== exchange.cut.streamId))
      throw new SyncFailure(1, "Move source stream changed");
    if (info.captureEnabled === false && storeScope(key) !== "worktree") {
      await remote(peer, "enable-capture", { storeKey: key }, undefined, remaining, move);
      info = await remote(peer, "inventory", { storeKey: key }, undefined, remaining, move); handshake(info, peer);
    }
    if (info.storeKey !== key || !isRoamUuid(info.stream)) throw new SyncFailure(1, "Peer store is quarantined or invalid");
    if (exchange && info.stream !== exchange.cut.streamId) throw new SyncFailure(1, "Move source stream changed");
    if (info.roamable === false && key.startsWith("worktree:") && Array.isArray(info.sessions) && info.sessions.every(id => typeof id === "string" && id.length > 0))
      throw new QuarantinedStore(info.sessions as string[]);
    if (info.roamable !== true) throw new SyncFailure(1, "Peer store is quarantined or invalid");
    if (holder) {
      if (info.stream !== holder.stream || info.ledgerProofV1 !== true || typeof info.sealedThrough !== "number" ||
          typeof info.through !== "number" || !Number.isSafeInteger(info.through) || info.through < info.sealedThrough)
        throw new SyncFailure(1, "Ledger proof capability or stream mismatch");
      const { db } = (stores as StoreAdapter).openStore(key);
      checkDelivery(db, { ...holder, through: info.sealedThrough });
      if (moveExchange) checkRecordedDelivery(db, holder);
    }
    let acceptRelayRefs = config.role === "hub" && !movePriority && info.relayRefsV1 === true;
    const memoryReplayAvailable = info.memoryReplayV1 === true;
    // Only replay rows consumed before this pull, not fresh rows from a pending export we resume.
    const memoryReplayBefore = config.role === "hub" && !movePriority && storeScope(key) !== "worktree" && memoryReplayAvailable
      ? stores.cursor(key, peer.machineId, info.stream) : undefined;
    const availableBulk = bulkBytes(info.bulkStoreV1);
    let offer = availableBulk;
    for (;;) {
      remaining?.();
      const cursor = stores.cursor(key, peer.machineId, info.stream);
      const pending = attempt(peer, "pull", key, cursor, exchange?.cut.through ?? (holder ? info.through as number : undefined),
        { ...(acceptRelayRefs && { relayRefs: "requested" }), ...(memoryReplayBefore !== undefined && { memoryReplayBefore }), ...(offer !== undefined && { bulkBytes: offer }) });
      if (!pending) break;
      if (pending.abandonBulk && !pending.exported) {
        await supersededPull(peer, pending, null, movePriority, remaining, move); offer = undefined; continue;
      }
      if (!pending.abandonBulk && lostBulkOffer(pending, availableBulk) && (cursor === pending.after || !pending.exported)) {
        abandonBulk(peer, "pull", pending); continue;
      }
      let value: JsonObject;
      try {
        value = pending.exported ?? await remote(peer, "export", { storeKey: key, after: pending.after,
          targetBytes: pending.targetBytes, batchId: pending.id, ...(pending.relayRefs && { relayRefsV1: true }),
          ...(pending.memoryReplayBefore !== undefined && { memoryReplayV1: pending.memoryReplayBefore }),
          ...(pending.bulkBytes !== undefined && { bulkStoreV1: pending.bulkBytes }) }, pending.id, remaining, move);
      } catch (error) {
        if (!(pending.memoryReplayBefore !== undefined && !memoryReplayAvailable && error instanceof SyncFailure && error.code !== 3)) throw error;
        abandonBulk(peer, "pull", pending); continue;
      }
      const header: unknown = value.header;
      assertBatchHeader(header);
      if (header.storeKey !== key || header.senderMachine !== peer.machineId || header.senderStream !== info.stream || header.after !== pending.after || header.batchId !== pending.id) throw new SyncFailure(1, "Conflicting export header");
      checkpoint(peer, "pull", pending, current => { current.exported ??= value; });
      const candidate = { header, file: "", sha256: object(value.artifact) ? value.artifact.sha256 as string : "", byteLength: object(value.artifact) ? value.artifact.byteLength as number : 0 };
      const currentReceipt = () => (stores as Partial<StoreAdapter>).receipt?.(key, candidate) ?? null;
      const committed = currentReceipt();
      if (committed && !receiptMatches({ ...committed }, header, candidate.sha256)) throw new SyncFailure(1, "Conflicting local receipt");
      if (!committed && (stores.cursor(key, peer.machineId, header.senderStream) !== pending.after || pending.abandonBulk ||
          journal.read(`accept-${pending.id}`).some(row => row.action === "done"))) {
        // A restored store may be older than the journal and the released export.
        await supersededPull(peer, pending, value, movePriority, remaining, move);
        if (pending.abandonBulk) offer = undefined;
        continue;
      }
      let bulk: BulkEncoding | undefined;
      if ("bulk" in value) {
        try { bulk = parseBulkEncoding(value.bulk, pending.bulkBytes ?? 0); }
        catch (error) {
          if (committed || pending.bulkBytes === undefined) throw error;
          abandonBulk(peer, "pull", pending); continue;
        }
      }
      if (pending.relayRefs === "missing-proof" && !committed) {
        acceptRelayRefs = false;
        await supersededPull(peer, pending, value, movePriority, remaining, move); continue;
      }
      if (header.count === 0) {
        if (value.artifact !== null || bulk) throw new SyncFailure(1, "Invalid empty export");
        releaseJournalArtifact(journal, pending.id); complete(peer, "pull", pending);
        if (exchange && stores.cursor(key, peer.machineId, info.stream) < exchange.cut.through)
          throw new SyncFailure(3, "Move source has not reached the saved cut");
        break;
      }
      let artifact: Awaited<ReturnType<typeof manifest>> | typeof candidate;
      try { artifact = committed ? candidate : await manifest(peer, value, pending, bulk, remaining, move); }
      catch (error) {
        if (!(error instanceof InvalidBulkPayload) && !(bulk && bulkRejected(error))) throw error;
        abandonBulk(peer, "pull", pending); continue;
      }
      const receiptId = `accept-${pending.id}`;
      const operation: Operation = { id: receiptId, machineId: config.machineId, expectedEpoch: null, kind: "sync-accept",
        args: { header: { ...header }, sha256: artifact.sha256, ...(bulk && { bulk: { ...bulk } }) } };
      const saved = journal.begin(operation);
      let receipt = committed;
      if (!receipt) {
        const exportManifest = artifact;
        if (!("chunks" in exportManifest)) throw new SyncFailure(1, "Export manifest is unavailable");
        let file = journal.read(receiptId).find(row => row.action === "staged")?.result.file;
        if (typeof file !== "string") {
          remaining?.();
          const limits = config.limits;
          const transfer = (budget: Limits) => pullArtifact(peer, exportManifest,
            { transport, journal, limits: budget, root: syncRoot(), operationId: `pull-${pending.id}`, movePriority, onProgress: exchange?.progress });
          const pulled = await timePhase("transport", () => movePriority ? retryMoveArtifact(transfer, limits, clock) : transfer(limits));
          if (bulk && pulled.reason === "Committed artifact is unavailable; reconcile its receipt" && !currentReceipt()) {
            abandonBulk(peer, "pull", pending); continue;
          }
          if (pulled.code !== 0 || !pulled.value) throw new SyncFailure(pulled.code || 3,
            transferFailure(pulled.reason, "Artifact pull is pending"), pulled.operationId);
          file = pulled.value.file;
          record(receiptId, "staged", { file });
        }
        remaining?.(); assertNotRevoked(peer);
        const beforeAccept = () => { requireRepoStart(peer, key, info); remaining?.(); assertNotRevoked(peer); exchange?.move?.beforeAccept?.(); };
        try {
          const incoming = { header, file, sha256: artifact.sha256, byteLength: artifact.byteLength, ...(bulk && { bulk }) };
          receipt = await timePhase("apply", () => stores.accept(key, incoming, beforeAccept, movePriority));
        }
        catch (error) {
          if (bulk && (error instanceof InvalidBulkPayload || error instanceof MissingStagedArtifactError)) {
            abandonBulk(peer, "pull", pending); continue;
          }
          if (error instanceof MissingRelayProofError && pending.relayRefs === "requested") {
            // Commit the cleanup decision before releasing the remote snapshot. Recovery must not pull it again.
            checkpoint(peer, "pull", pending, current => { current.relayRefs = "missing-proof"; });
            continue;
          }
          if (error instanceof CursorMismatchError && stores.cursor(key, peer.machineId, header.senderStream) !== pending.after && !currentReceipt()) {
            await supersededPull(peer, pending, value, movePriority, remaining, move); continue;
          }
          throw error;
        }
        if (!receiptMatches({ ...receipt }, header, artifact.sha256)) throw new SyncFailure(1, "Invalid committed local receipt");
      }
      if (saved.kind !== "done") record(receiptId, "done", { value: { ...receipt } });
      if (exchange && stores.cursor(key, peer.machineId, info.stream) < header.through)
        throw new SyncFailure(3, "Move receiver cursor read-back is below the receipt");
      exchange?.progress();
      const timing = activeTiming.getStore();
      if (timing) timing.pulledChanges += header.count;
      results.push(outcome(0, "pulled", receiptId, receipt));
      // A receipt on this hub is the authorization to release the peer's export.
      await releaseExport(peer, pending, artifact.sha256, remaining, move);
      releaseJournalArtifact(journal, pending.id);
      complete(peer, "pull", pending, bulk ? undefined : receipt);
      // A regular result means the snapshot fit below the bulk cutoff. Avoid
      // measuring the remaining tail again on each adaptive batch in this round.
      if (!bulk && pending.bulkBytes !== undefined) offer = undefined;
    }
    if (exchange && stores.cursor(key, peer.machineId, info.stream) < exchange.cut.through)
      throw new SyncFailure(3, "Move receiver cursor read-back is below the cut");
  }
  async function push(peer: Peer, key: StoreKey, results: Outcome<ApplyReceipt>[],
    observe: (key: StoreKey, stream: string, through: number) => void, moveExchange?: MoveExchange, holder?: Pin) {
    const movePriority = moveExchange !== undefined;
    const exchange = moveExchange?.kind === "cut" ? moveExchange : undefined;
    const remaining = exchange?.remaining;
    const move = exchange?.move && { ...exchange.move.fence, storeKey: key };
    remaining?.();
    // The retained prefix may be historical. Discover the stream without exporting it.
    const { stream, through } = stores.head(key);
    const prefix = holder || needsRepoStart(key) ? sealedThrough((stores as StoreAdapter).openStore(key).db) : 0;
    if (exchange && stream !== exchange.cut.streamId)
      throw new SyncFailure(1, "Move source stream changed");
    let checkBulk = true;
    for (;;) {
      remaining?.();
      const { lastSeq: cursor, bulkBytes: offer, memoryReplay, repoMemoryStartV1 } = await remoteCursor(peer, key, stream, remaining, move);
      checkPrefixReady(cursor, prefix);
      observe(key, stream, cursor);
      const filterIdentity = config.role === "hub" ? sessionFilterIdentity(globalDb, peer.machineId, key, stream) : undefined;
      const pending = attempt(peer, "push", key, cursor, holder ? through : exchange?.cut.through,
        { ...(checkBulk && offer !== undefined && { bulkBytes: offer }), ...(filterIdentity && { filterIdentity }) });
      if (!pending) break;
      if (pending.filterIdentity !== filterIdentity) {
        if (pending.filterIdentity && !filterIdentity) throw new SyncFailure(1, "Joined store admission was lost");
        discardPending(peer, pending, movePriority); complete(peer, "push", pending); continue;
      }
      if (pending.abandonBulk) {
        discardPending(peer, pending, movePriority); complete(peer, "push", pending);
        checkBulk = false;
        continue;
      }
      if (cursor === pending.after && lostBulkOffer(pending, offer)) {
        abandonBulk(peer, "push", pending); continue;
      }
      const sessions = config.role === "hub" ? admittedSessions(globalDb, peer.machineId, key, stream) : null;
      const batch = pending.batch ?? await (sessions !== null
        ? stores.export(key, pending.after, pending.targetBytes, pending.id, pending.bulkBytes, sessions)
        : pending.bulkBytes === undefined ? stores.export(key, pending.after, pending.targetBytes, pending.id)
        : stores.export(key, pending.after, pending.targetBytes, pending.id, pending.bulkBytes));
      if (!batch.bulk && pending.bulkBytes !== undefined) checkBulk = false;
      requireRepoStart(peer, key, { repoMemoryStartV1 });
      if (batch.header.senderMachine !== config.machineId || batch.header.storeKey !== key || batch.header.senderStream !== (pending.batch?.header.senderStream ?? stream) ||
          exchange && (batch.header.senderStream !== stream || batch.header.after !== pending.after || batch.header.batchId !== pending.id)) throw new SyncFailure(1, "Local store identity does not match");
      const chosen = checkpoint(peer, "push", pending, current => current.batch ??= batch);
      if (chosen.file !== batch.file) { discard(batch.file); continue; }
      let prior = journal.read(`import-${pending.id}`).find(row => row.action === "done")?.result.value;
      if (cursor !== pending.after && !(object(prior) && receiptMatches(prior, batch.header, batch.sha256))) {
        const committed = await remote(peer, "receipt", { storeKey: key, sourceMachine: config.machineId, batchId: pending.id }, undefined, remaining, move);
        if (committed.pending === true) {
          discardPending(peer, { ...pending, batch }, movePriority); complete(peer, "push", pending); continue;
        }
        if (!receiptMatches(committed, batch.header, batch.sha256)) throw new SyncFailure(1, "Conflicting peer apply receipt");
        if (batch.bulk) {
          // A downgraded peer can provide the receipt even when it cannot replay bulk.
          prior = committed;
          const timing = activeTiming.getStore();
          if (timing) timing.pushedChanges += batch.header.count;
          results.push(outcome(0, "pushed", `import-${pending.id}`, committed as unknown as ApplyReceipt));
        }
      }
      if (batch.header.count === 0) {
        discard(batch.file); complete(peer, "push", pending);
        if (exchange && cursor < exchange.cut.through) throw new SyncFailure(3, "Move source has not reached the saved cut");
        break;
      }
      if (object(prior) && receiptMatches(prior, batch.header, batch.sha256)) {
        notePairCursor(globalDb, peer.machineId, key, stream, batch.header.through);
        if (exchange && cursor < batch.header.through) throw new SyncFailure(3, "Move receiver cursor read-back is below the receipt");
        removeOutgoing(syncRoot(), pending.id, config, () => true);
        releaseJournalArtifact(journal, pending.id);
        discard(batch.file);
        complete(peer, "push", pending, batch.bulk ? undefined : prior as unknown as ApplyReceipt);
        continue;
      }
      // Leave the cursor and snapshot intact; omitting the alias would leave a sequence gap.
      if (config.role === "hub" && batch.memoryReplay && !memoryReplay)
        throw new SyncFailure(1, `Update ${peer.alias} to receive memory repairs`);
      const root = syncRoot(), kind = storeArtifactKind(batch.bulk);
      let staged: ArtifactManifest | null = null;
      if (batch.bulk && existsSync(`${root}/outgoing/quota.db`)) {
        const outgoing = openOutgoingStaging(root, config.limits, false);
        try { staged = outgoing.inspect(pending.id).current; } finally { outgoing.close(); }
      }
      let manifest: ArtifactManifest;
      try { manifest = staged ?? await stageArtifact(batch.file, kind, config.limits, { root, artifactId: pending.id }); }
      catch (error) {
        if (!batch.bulk || (error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
        abandonBulk(peer, "push", pending); continue;
      }
      if (manifest.kind !== kind || manifest.sha256 !== batch.sha256 || manifest.byteLength !== batch.byteLength)
        throw new SyncFailure(1, "Local export changed during staging");
      remaining?.();
      const limits = config.limits;
      const wire = move ? { ...transport, exec: (peer: Peer, argv: readonly string[], options: import("./contracts").CallOptions) =>
        transport.exec(peer, argv, { ...options, move }) } : transport;
      const transfer = (budget: Limits) => transferArtifact(peer, manifest,
        { transport: wire, journal, limits: budget, root, operationId: `send-${pending.id}`, movePriority, onProgress: exchange?.progress });
      const sent = await timePhase("transport", () => movePriority ? retryMoveArtifact(transfer, limits, clock) : transfer(limits));
      if (sent.code !== 0) throw new SyncFailure(sent.code,
        transferFailure(sent.reason, "Artifact push is pending"), sent.operationId);
      let value: JsonObject;
      try {
        value = await remote(peer, "import", { storeKey: key, sourceMachine: config.machineId, transferId: `send-${pending.id}`,
          artifactId: manifest.id, sha256: manifest.sha256, header: { ...batch.header },
          ...(batch.bulk && { bulk: { ...batch.bulk } }) }, `import-${pending.id}`, remaining, move);
      } catch (error) {
        if (!batch.bulk || !bulkRejected(error)) throw error;
        abandonBulk(peer, "push", pending); continue;
      }
      if (!receiptMatches(value, batch.header, manifest.sha256)) throw new SyncFailure(1, "Invalid peer apply receipt");
      const receipt = value as unknown as ApplyReceipt;
      notePairCursor(globalDb, peer.machineId, key, stream, batch.header.through);
      if (exchange && (await remoteCursor(peer, key, stream, remaining, move)).lastSeq < batch.header.through)
        throw new SyncFailure(3, "Move receiver cursor read-back is below the receipt");
      exchange?.progress();
      const timing = activeTiming.getStore();
      if (timing) {
        timing.pushedChanges += batch.header.count;
        if (typeof receipt.applyMs === "number" && receipt.applyMs >= 0 && timing.remoteApplyMs + receipt.applyMs <= Number.MAX_SAFE_INTEGER)
          timing.remoteApplyMs += receipt.applyMs;
      }
      results.push(outcome(0, "pushed", `import-${pending.id}`, receipt));
      removeOutgoing(syncRoot(), manifest.id, config, () => journal.read(`import-${pending.id}`).some(row => row.action === "done" && object(row.result.value) && receiptMatches(row.result.value, batch.header, manifest.sha256)));
      releaseJournalArtifact(journal, manifest.id);
      discard(batch.file); complete(peer, "push", pending, batch.bulk ? undefined : receipt);
    }
    if (exchange && (await remoteCursor(peer, key, stream, remaining, move)).lastSeq < exchange.cut.through)
      throw new SyncFailure(3, "Move receiver cursor read-back is below the cut");
  }
  function assignHomes() {
    const states = config.peers.map(peer => ({ machineId: peer.machineId, state: loadPeerState(globalDb, peer.machineId, config.limits.targetBatchBytes) }));
    const gathered = config.peers.every(admitted) && states.every(({ state }) => state.pulled || state.readablePulled);
    const unavailable = [...localUngathered.map(store => ({ machineId: config.machineId, store })),
      ...states.flatMap(({ machineId, state }) => (state.ungathered ?? []).map(store => ({ machineId, store })))];
    const unknown = new Set(states.flatMap(({ state }) => Object.values(state.unknownSessions ?? {}).flat()));
    const adapter = stores as Partial<StoreAdapter>;
    if (!adapter.origins) return;
    for (const [id, origins] of adapter.origins()) {
      let withheld: FirstHomeWithheld | null = null;
      if (origins.size > 1) markInitialConflict(globalDb, id, config.hubMachineId);
      else if (gathered && origins.size === 1 && !unknown.has(id)) {
        const missing = unavailable.find(({ store }) => {
          if (store.scope !== "worktree" && store.scope !== "replica") return false;
          if (store.key === null) return true;
          const row = globalDb.prepare("SELECT stores_json FROM roam_locations WHERE session_id=?").get(id) as { stores_json: string } | undefined;
          return !row || (JSON.parse(row.stores_json) as string[]).includes(store.key);
        });
        if (!missing) assignInitialHomeIfAbsent(globalDb, id, [...origins][0], config.hubMachineId);
        else try {
          if (!globalDb.prepare("SELECT 1 FROM session_homes WHERE session_id=?").get(id))
            withheld = parseFirstHomeWithheld({ machineId: missing.machineId, storeKind: missing.store.scope });
        } catch { /* The diagnostic must not change synchronization. */ }
      }
      try { globalDb.raw.transaction(() => writeLocal(globalDb, "first-home-withheld", id, withheld ?? undefined)).immediate(); }
      catch { /* Diagnostic storage must not change home assignment. */ }
    }
  }
  async function mirrorHomes(peer: Peer): Promise<void> {
    if (!ports.mirrors) return;
    for (const home of ports.mirrors.homes(peer.machineId)) {
      assertNotRevoked(peer);
      const current = () => globalDb.prepare("SELECT 1 FROM session_homes WHERE session_id=? AND machine_id=? AND epoch=? AND move_id IS ?").get(home.sessionId, peer.machineId, home.epoch, home.moveId);
      if (home.machineId !== peer.machineId || !Number.isSafeInteger(home.epoch) || home.epoch < 1 || !current()) throw new SyncFailure(1, "mirror-home-changed");
      const source = await ports.mirrors.source(home, peer);
      assertNotRevoked(peer);
      if (!current()) throw new SyncFailure(1, "mirror-home-changed");
      if (source.transfer?.reason === "mirror-source-rewritten") throw new SyncFailure(1, "mirror-source-rewritten:full-copy");
      const key = createHash("sha256").update(JSON.stringify([home.sessionId, home.epoch, peer.machineId])).digest("hex");
      let id = readLocal<string>(globalDb, "sync-mirror", key);
      if (id !== undefined && !isRoamUuid(id)) throw new SyncFailure(3, "mirror-journal-invalid");
      if (!id) { id = randomUUID(); writeLocal(globalDb, "sync-mirror", key, id); }
      const begin = () => journal.begin({ id: id!, machineId: peer.machineId, kind: "sync-mirror", expectedEpoch: home.epoch, args: { sessionId: home.sessionId } });
      if (begin().kind === "done") { id = randomUUID(); writeLocal(globalDb, "sync-mirror", key, id); begin(); }
      await appendMirror({ sessionId: home.sessionId, epoch: home.epoch, source, root: ports.mirrors.root, operationId: id, limits: config.limits }, journal);
      record(id, "done", {});
      writeLocal(globalDb, "sync-mirror", key, undefined);
    }
  }
  type PlannedPeer = {
    results: Outcome<ApplyReceipt>[];
    gathered: Set<StoreKey>;
    cursors: Map<StoreKey, { stream: string; through: number }>;
    globalPushed: boolean;
  };
  type PlannedRound = {
    peers: Map<string, PlannedPeer>;
    failures: Outcome<ApplyReceipt>[];
    peerStoreFailures: Set<Outcome<ApplyReceipt>>;
  };
  function needsJoinedGlobal(round: PeerRound): boolean {
    const { required, cursor } = round;
    return round.changedStream || !!required && (!cursor || cursor.stream !== required.stream || cursor.through < required.through);
  }
  async function flushJoinedGlobal(peer: Peer, round: PeerRound, results: Outcome<ApplyReceipt>[],
    observe: (key: StoreKey, stream: string, through: number) => void): Promise<void> {
    while (!round.globalFailed && needsJoinedGlobal(round)) {
      try {
        if (round.changedStream || round.required?.stream !== stores.head("global").stream)
          throw new SyncFailure(1, globalChanged);
        if (!round.globalPushed) {
          if (results.some(result => result.code !== 0)) { round.globalFailed = true; break; }
          throw new SyncFailure(1, globalIncomplete);
        }
        const target = round.required!, before = round.cursor?.stream === target.stream ? round.cursor.through : 0;
        await push(peer, "global", results, observe, undefined, round.holder);
        if (!round.cursor || round.cursor.stream !== target.stream ||
            round.cursor.through < target.through && round.cursor.through <= before)
          throw new SyncFailure(3, "Peer global cursor did not reach the required head");
      } catch (error) { round.globalFailed = true; throw new AttributedFailure(error, "push", "global"); }
    }
  }
  async function peerSync(peer: Peer, inventories: Promise<Map<string, JsonObject | Error>>, round: PeerRound, timings: SyncTimings, plan?: Plan, planned?: PlannedPeer): Promise<Outcome<ApplyReceipt>[]> {
    if (ports.revocationDb) {
      const reply = syncHandshake(ports.revocationDb, peer.machineId);
      if (reply.kind === "retire-only") {
        round.globalFailed = true;
        try { await ports.retireOnly?.(peer, reply); } catch { /* No sync authority is granted while retirement is pending. */ }
        return [outcome(1, reply.reason, peer.machineId)];
      }
    }
    const results: Outcome<ApplyReceipt>[] = [];
    const observedAt = clock.now(), cursors: Array<{ storeKey: StoreKey; stream: string; through: number }> = [];
    let connected: boolean | null = null, completed = false;
    const failedPairs = new Map<Outcome<ApplyReceipt>, StoreKey>();
    const plannedKey = (key: StoreKey) => !plan || isPlanned(plan, peer.machineId, key);
    const observe = (storeKey: StoreKey, stream: string, through: number) => {
      if (storeKey === "global") round.cursor = { storeKey, stream, through };
      const index = cursors.findIndex(row => row.storeKey === storeKey && row.stream === stream);
      if (index >= 0) cursors[index] = { storeKey, stream, through }; else cursors.push({ storeKey, stream, through });
    };
    try {
      if (planned) { results.push(...planned.results); round.globalPushed = planned.globalPushed; }
      const inventory = await inventories;
      const discovery = inventory.get(peer.machineId)!;
      if (discovery instanceof Error) throw discovery;
      handshake(discovery, peer); connected = true;
      if (!Array.isArray(discovery.stores)) throw new SyncFailure(1, "Invalid peer store list");
      const keys = [...new Set(discovery.stores.map(key => { storeScope(key); return key as StoreKey; }))].filter(plannedKey).sort();
      if (!keys.includes("global")) throw new SyncFailure(1, "Peer global store is missing");
      const remoteUngathered = parseUngathered(discovery.ungathered);
      const ungathered = remoteUngathered.filter(store => !store.key || plannedKey(store.key));
      // Retain failed peers' cached evidence for home safety, but do not use it to block this round's transfers.
      const currentPeers = config.peers.filter(other => {
        const peerInventory = inventory.get(other.machineId);
        return peerInventory !== undefined && !(peerInventory instanceof Error);
      });
      const unavailable = [...localUngathered, ...currentPeers.flatMap(other => loadPeerState(globalDb, other.machineId, config.limits.targetBatchBytes).ungathered ?? [])];
      const blocked = (key: StoreKey) => unavailable.some(store => store.key === key);
      let globalReady = false, pulled = true;
      const gathered: Record<string, boolean> = {}, unknown = new Map<StoreKey, string[] | null>();
      for (const store of ungathered) {
        if (store.key) gathered[store.key] = false;
        timings.skip(peer.machineId, store.key, "unreadable", store.scope);
      }
      for (const key of keys) {
        if (blocked(key)) { gathered[key] = false; timings.skip(peer.machineId, key, "unreadable"); continue; }
        if (key !== "global" && !globalReady) { pulled = false; continue; }
        try {
          if (planned) {
            if (!planned.gathered.has(key)) { gathered[key] = false; pulled = false; continue; }
          } else await pull(peer, key, results);
          gathered[key] = true; unknown.set(key, null);
          if (key === "global") globalReady = true;
        } catch (error) {
          if (error instanceof QuarantinedStore) { gathered[key] = true; unknown.set(key, error.sessions); }
          else pulled = false;
          results.push(failure(error, peer.machineId, "pull", key));
        }
      }
      const inventoryUnchanged = updatePeerState(peer, state => {
        if (JSON.stringify(state.ungathered ?? []) !== JSON.stringify(ungathered)) return false;
        state.gathered = gathered;
        state.readablePulled = keys.every(key => blocked(key) || gathered[key] === true);
        state.pulled = ungathered.length === 0 && keys.every(key => gathered[key] === true);
        const sessions = state.unknownSessions ??= {};
        for (const [key, ids] of unknown) {
          if (ids === null) delete sessions[key]; else sessions[key] = ids;
        }
        return true;
      });
      // Upgraded stores require the fenced first-home path even after a successful round.
      if (!planned && ports.assignLegacyFirstHomes !== false) assignHomes();
      for (const key of keys) {
        if (!globalReady) break;
        if (blocked(key)) continue;
        if (planned) {
          const cursor = planned.cursors.get(key);
          if (cursor) observe(key, cursor.stream, cursor.through);
          continue;
        }
        try {
          await push(peer, key, results, observe);
          if (key === "global") round.globalPushed = true;
        } catch (error) {
          results.push(failure(error, peer.machineId, "push", key));
          if (key === "global") { round.globalFailed = true; break; }
        }
      }
      await mirrorHomes(peer);
      await flushJoinedGlobal(peer, round, results, observe);
      if (plan && globalReady && object(discovery.linked)) {
        const pending = loadPeerState(globalDb, peer.machineId, config.limits.targetBatchBytes).pending;
        for (const { key, streamId } of listStoreLinks(globalDb)) {
          if (plannedKey(key) || !Object.hasOwn(discovery.linked, key) || !isJoinedPair(globalDb, peer.machineId, key, streamId)) continue;
          let phase: SyncPhase = "pull";
          try {
            assertNotRevoked(peer);
            const problem = [...localUngathered, ...remoteUngathered].find(store => store.key === key);
            if (problem) throw new SyncFailure(1, `store-${problem.code}`);
            if (key.startsWith("repo:")) {
              requireRepoStart(peer, key, discovery);
              const db = (stores as StoreAdapter).openStore(key).db, cut = sealedThrough(db);
              if (cut > 0) enqueueRepoMemoryStart(db, config.hubMachineId, key, streamId, cut);
            }
            const remoteHead = discovery.linked[key], local = stores.head(key);
            // Honor pending cleanup even when both streams have reached their heads.
            if (Array.isArray(remoteHead) && isRoamUuid(remoteHead[0]) && remoteHead[1] === stores.cursor(key, peer.machineId, remoteHead[0]) &&
                remoteHead[2] === local.stream && remoteHead[3] === local.through && !pending[`pull:${key}`] && !pending[`push:${key}`]) {
              observe(key, local.stream, local.through);
              continue;
            }
            await pull(peer, key, results);
            phase = "push";
            if (!readStoreLink(globalDb, key)) continue;
            const beforePush = results.length;
            await push(peer, key, results, observe);
            // A box records imports in its stream. Consume those relay positions now.
            if (results.length !== beforePush) { phase = "pull"; await pull(peer, key, results); }
          } catch (error) {
            const result = failure(error, peer.machineId, phase, key);
            results.push(result); failedPairs.set(result, key);
          }
        }
      }
      completed = pulled && globalReady && inventoryUnchanged && ungathered.length === 0 && !keys.some(blocked) && results.every(result => result.code === 0);
    } catch (error) { results.push(failure(error, peer.machineId)); }
    const uncertain = results.some(result => result.code === 3);
    const outage = results.some(isSyncConnectivityFailure);
    updatePeerState(peer, state => {
      if (outage) state.failures++;
      else if (connected === true) state.failures = 0;
      const previousSync = state.observation?.lastSyncAt;
      round.previousSync = previousSync;
      state.observation = { machineId: peer.machineId, observedAt,
        connected: results.some(result => result.code === 3 && isSyncConnectivityFailure(result)) ? null : connected,
        lastSyncAt: completed ? clock.now() : Number.isSafeInteger(previousSync) && previousSync! >= 0 ? previousSync! : null,
        cursors: uncertain ? [] : cursors, failure: results.find(result => result.code === 1 && isPeerFailureReason(result.reason))?.reason ?? null };
    });
    for (const [result, key] of failedPairs) result.reason = `${result.reason} (${syncStoreLabel(key)}) on ${peer.machineId}`;
    return results;
  }
  function schedule(peer: Peer, ms: number) {
    if (!admitted(peer)) return;
    timers.get(peer.machineId)?.();
    timers.set(peer.machineId, clock.later(ms, () => {
      timers.delete(peer.machineId);
      if (!running || !config.enabled) return;
      const current = dispatchPeers(config).find(candidate => candidate.machineId === peer.machineId);
      if (current) void run(current).then(() => { if (running) queueFeed(current); }).catch(() => {});
    }));
  }
  function queueHubCycle(): void {
    if (!config.enabled || config.role !== "hub") return;
    const epoch = hubEpoch;
    for (const slot of ["onHubCycle", "onHubPull"] as const) {
      const work = ports[slot];
      if (!work || hubWork.has(slot)) continue;
      hubWork.set(slot, Promise.resolve().then(() => work(() => running && epoch === hubEpoch))
        .catch(() => { /* Hub background work is not store sync. */ })
        .finally(() => { hubWork.delete(slot); }));
    }
  }
  function scheduleHubCycle(ms: number): void {
    if (!(ports.onHubCycle || ports.onHubPull) || cancelHubCycle) return;
    cancelHubCycle = clock.later(ms, () => {
      cancelHubCycle = undefined;
      if (!running || !config.enabled) return;
      queueHubCycle();
      scheduleHubCycle(config.syncMs);
    });
  }
  function queueFeed(peer: Peer): void {
    const background = ports.onBackgroundFeed, id = peer.machineId;
    if (!admitted(peer) || !background || feedWork.has(id)) return;
    feedTimers.get(id)?.(); feedTimers.delete(id);
    // Keep feed I/O out of the peer queue and the store-sync slots used by moves.
    const job = queueSync(globalDb, async () => {
      if (loadPeerState(globalDb, id, config.limits.targetBatchBytes).failures > 0) return false;
      return admitted(peer) && background(peer);
    }, { background: feedSlots })
      .then(more => {
        if (more && running && config.enabled && dispatchPeers(config).some(row => row.machineId === id)) {
          feedTimers.set(id, clock.later(1_000, () => { feedTimers.delete(id); if (running) queueFeed(peer); }));
        }
      }).catch(() => { /* A feed failure is not a store sync failure. */ })
      .finally(() => { feedWork.delete(id); });
    feedWork.set(id, job);
  }
  // All peers in one inventory round share a store barrier. A replica cannot race
  // the source pull, and a single-peer sync cannot release from cached observations.
  async function syncPlanned(plan: Plan, round: Map<string, JsonObject | Error>, timings: SyncTimings): Promise<PlannedRound> {
    const results = new Map<string, PlannedPeer>();
    const failures: Outcome<ApplyReceipt>[] = [];
    const peerStoreFailures = new Set<Outcome<ApplyReceipt>>();
    const ready = new Set<string>();
    function peerFor(holder: Pin): Peer {
      const peer = dispatchPeers(config).find(p => p.machineId === holder.machine), inventory = round.get(holder.machine);
      if (!peer || !admitted(peer) || !inventory || inventory instanceof Error || !Array.isArray(inventory.stores) ||
          !inventory.stores.includes(holder.key) || parseUngathered(inventory.ungathered).some(s => s.key === holder.key) ||
          localUngathered.some(s => s.key === holder.key) || holder.key !== "global" && !ready.has(holder.machine))
        throw new SyncFailure(1, holderUnavailable);
      requireRepoStart(peer, holder.key, inventory);
      return peer;
    }
    async function transfer(holder: Pin, direction: "pull" | "push", pushed?: Set<Pin>) {
      let peer: Peer;
      try { peer = peerFor(holder); } catch (error) { throw new AttributedFailure(error, direction, holder.key); }
      const state = results.get(holder.machine)!;
      return queuePeer(timings.peer(peer.machineId), async () => {
        peer = peerFor(holder);
        const key = holder.key;
        if (direction === "pull") {
          await pull(peer, key, state.results, undefined, holder);
          state.gathered.add(key);
        } else {
          const before = state.results.length;
          await push(peer, key, state.results, (k, stream, through) => state.cursors.set(k, { stream, through }), undefined, holder);
          if (pushed && state.results.slice(before).some(result => result.reason === "pushed")) pushed.add(holder);
          if (key === "global") state.globalPushed = true;
        }
      }, holder.machine).catch(error => { throw new AttributedFailure(error, direction, holder.key); });
    }
    const globals = plan.holders.filter(p => p.key === "global" && p.machine !== plan.hub);
    for (const holder of globals) results.set(holder.machine, { results: [], gathered: new Set(), cursors: new Map(), globalPushed: false });
    for (const direction of ["pull", "push"] as const) {
      const holders = globals.filter(holder => direction === "pull" || ready.has(holder.machine));
      const settled = await Promise.allSettled(holders.map(holder => transfer(holder, direction)));
      settled.forEach((result, i) => {
        const holder = holders[i];
        if (result.status === "fulfilled") ready.add(holder.machine);
        else { ready.delete(holder.machine); results.get(holder.machine)!.results.push(failure(result.reason, holder.machine)); }
      });
    }
    const keys = [...new Set(plan.holders.map(p => p.key))];
    async function proveKey(key: StoreKey): Promise<void> {
      const holders = plan.holders.filter(p => p.key === key && p.machine !== plan.hub);
      // Global transfers already ran in pull-all, push-all order above.
      if (key === "global" && holders.some(p => !ready.has(p.machine))) return;
      // A sole native hub has no roaming cut to acknowledge.
      if (key === "global" && !holders.length && readUpgrade(globalDb).kind === "native" &&
          isDeepStrictEqual(upgradePlan(globalDb), plan)) return;
      for (const holder of holders) peerFor(holder);
      const pushed = new Set<Pin>();
      await proveStore({ globalDb, open: k => (stores as StoreAdapter).openStore(k).db,
        async transfer(holder, direction) {
          if (key !== "global") return transfer(holder, direction, pushed);
          const state = results.get(holder.machine);
          if (!state?.gathered.has(key) || !state.globalPushed) throw new SyncFailure(1, holderUnavailable);
        },
        exchange(step) {
          const send = () => exchangeSeed(peerFor(step.receiver), key, step);
          return queuePeer(timings.peer(step.receiver.machine), send, step.receiver.machine);
        } }, plan, key);
      for (const holder of pushed) {
        try { await transfer(holder, "pull"); }
        catch (error) { results.get(holder.machine)!.results.push(failure(error, holder.machine)); }
      }
    }
    const settled = new Map<StoreKey, PromiseSettledResult<void>>();
    if (keys.includes("global")) settled.set("global", (await Promise.allSettled([proveKey("global")]))[0]);
    const others = keys.filter(key => key !== "global");
    const completed = await Promise.allSettled(others.map(proveKey));
    others.forEach((key, i) => settled.set(key, completed[i]));
    for (const key of keys) {
      const result = settled.get(key)!;
      if (result.status === "fulfilled") continue;
      const error = result.reason;
      if (key === "global" && error instanceof GlobalProofFailures) {
        for (const [machine, cause] of error.failures)
          results.get(machine)!.results.push(failure(cause, machine, "gather", key));
        continue;
      }
      for (const holder of plan.holders.filter(p => p.key === key && p.machine !== plan.hub)) {
        const peer = results.get(holder.machine);
        if (peer) {
          const failureResult = failure(error, holder.machine, "gather", key);
          peer.results.push(failureResult); peerStoreFailures.add(failureResult);
        }
      }
      const failureResult = failure(error, "", "gather", key);
      failures.push({ ...failureResult, reason: `${failureResult.reason} (${syncStoreLabel(key)})` });
    }
    return { peers: results, failures, peerStoreFailures };
  }
  let plannedRound: Promise<PlannedRound> | undefined;
  let inventoryRound: Promise<Map<string, JsonObject | Error>> | undefined;
  let localUngathered: UngatheredStore[] = [];
  function gatherInventories(plan?: Plan): Promise<Map<string, JsonObject | Error>> {
    if (inventoryRound) return inventoryRound;
    try { globalDb.raw.transaction(() => {
      for (const entry of localEntries(globalDb, "first-home-withheld")) writeLocal(globalDb, "first-home-withheld", entry.key, undefined);
    }).immediate(); } catch { /* Missing diagnostic cleanup never blocks synchronization. */ }
    localUngathered = [];
    listStoreKeys(globalDb, { onUngathered: store => localUngathered.push(store) });
    const links = plan ? listStoreLinks(globalDb) : [];
    const timings = roundTiming = new SyncTimings();
    const round = Promise.all(dispatchPeers(config).filter(admitted).map(peer => queuePeer(timings.peer(peer.machineId), async () => {
      if (ports.revocationDb && syncHandshake(ports.revocationDb, peer.machineId).kind === "retire-only") return [peer.machineId, new Error("peer-revoked")] as const;
      try {
        const candidates = Object.fromEntries(links.filter(link => !isPlanned(plan!, peer.machineId, link.key) && isJoinedPair(globalDb, peer.machineId, link.key, link.streamId)).map(link => [link.key, link.streamId]));
        const discovery = await remote(peer, "stores", Object.keys(candidates).length ? { links: candidates } : {}); handshake(discovery, peer);
        const ungathered = parseUngathered(discovery.ungathered).filter(store => !plan || !store.key || isPlanned(plan, peer.machineId, store.key));
        updatePeerState(peer, state => { state.ungathered = ungathered; state.pulled = false; state.readablePulled = false; });
        return [peer.machineId, discovery] as const;
      } catch (error) {
        updatePeerState(peer, state => { state.pulled = false; state.readablePulled = false; });
        return [peer.machineId, error instanceof Error ? error : new Error("Peer inventory refused")] as const;
      }
    }))).then(rows => new Map<string, JsonObject | Error>(rows));
    inventoryRound = round;
    return round;
  }
  function run(peer: Peer): Promise<readonly Outcome<ApplyReceipt>[]> {
    if (!admitted(peer)) return Promise.resolve([outcome(1, peerNotAdmitted, peer.machineId)]);
    const existing = inFlight.get(peer.machineId);
    if (existing) {
      const round = peerRounds.get(peer.machineId)!, head = stores.head("global");
      if (round.required && round.required.stream !== head.stream) round.changedStream = true;
      else if (!round.required || head.through > round.required.through) round.required = head;
      return existing;
    }
    let moreBulk = false;
    // Capture synchronous discovery and shared-round rejections before notifying
    // the peer observer, including when periodic work has no manual caller.
    let work: Promise<Outcome<ApplyReceipt>[]>;
    let round: PeerRound = { changedStream: false, globalPushed: false, globalFailed: false };
    let timing: PeerSyncTiming | undefined;
    try {
      const plan = upgradePlan(globalDb);
      const inventories = gatherInventories(plan);
      const timings = roundTiming!;
      timing = timings.peer(peer.machineId);
      // A shared planned exchange can have pushed this peer before its own run starts.
      round = { required: plan ? stores.head("global") : undefined,
        changedStream: false, globalPushed: false, globalFailed: false,
        holder: plan?.holders.find(holder => holder.machine === peer.machineId && holder.key === "global") };
      const ready = plan ? (plannedRound ??= inventories.then(inventory => syncPlanned(plan, inventory, timings))) : inventories.then(() => undefined);
      work = ready.then(planned => queuePeer(timing!, async () => {
        if (!admitted(peer) || planned && !planned.peers.has(peer.machineId)) {
          round.globalFailed = true;
          return [outcome(1, peerNotAdmitted, peer.machineId)];
        }
        return peerSync(peer, inventories, round, timings, plan, planned?.peers.get(peer.machineId));
      }, peer.machineId));
    } catch (error) { work = Promise.reject(error); }
    work = work.catch(error => { round.globalFailed = true; return [failure(error, peer.machineId)]; });
    let task: Promise<readonly Outcome<ApplyReceipt>[]>;
    const finish = () => {
      if (inFlight.get(peer.machineId) !== task) return;
      inFlight.delete(peer.machineId);
      peerRounds.delete(peer.machineId);
      if (timing) timing.end = Math.max(timing.end, Date.now());
      if (!inFlight.size) { inventoryRound = undefined; plannedRound = undefined; roundTiming = undefined; }
      const refresh = requested.delete(peer.machineId);
      if (running && config.enabled && dispatchPeers(config).some(candidate => candidate.machineId === peer.machineId)) {
        const state = loadPeerState(globalDb, peer.machineId, config.limits.targetBatchBytes);
        schedule(peer, refresh || moreBulk ? 0 : state.failures ? [30_000, 60_000, 120_000][Math.min(2, state.failures - 1)] : config.syncMs);
      }
    };
    const bulkPending = (result: Outcome<ApplyReceipt>) => result.code === 3 &&
      (result.reason === BULK_SLICE_PENDING || result.reason.startsWith(`${BULK_SLICE_PENDING} (`));
    task = work.then(async results => {
      moreBulk = results.some(bulkPending);
      await ports.onPeerSync?.(peer, results);
      // Joins can also arrive while the observation callback is running.
      while (!round.globalFailed && needsJoinedGlobal(round)) {
        await queuePeer(timing!, async () => {
          let errorResult: Outcome<ApplyReceipt> | undefined;
          try {
            await flushJoinedGlobal(peer, round, results, (storeKey, stream, through) => {
              if (storeKey === "global") round.cursor = { storeKey, stream, through };
            });
          } catch (error) { errorResult = failure(error, peer.machineId); results.push(errorResult); }
          updatePeerState(peer, state => {
            if (!state.observation) return;
            const observation = state.observation;
            if (errorResult) {
              if (isSyncConnectivityFailure(errorResult)) {
                state.failures++;
                if (errorResult.code === 3) observation.connected = null;
              }
              observation.lastSyncAt = Number.isSafeInteger(round.previousSync) && round.previousSync! >= 0 ? round.previousSync! : null;
              if (errorResult.code === 1 && isPeerFailureReason(errorResult.reason)) observation.failure = errorResult.reason;
              if (errorResult.code === 3) { observation.cursors = []; return; }
            }
            if (round.cursor) observation.cursors = [...observation.cursors.filter(row => row.storeKey !== "global"), round.cursor];
          });
        }, peer.machineId);
      }
      moreBulk = results.some(bulkPending);
      // Close synchronously with the last watermark check, before another caller can join.
      finish();
      return results;
    }).finally(finish);
    peerRounds.set(peer.machineId, round);
    inFlight.set(peer.machineId, task); return task;
  }
  const exchangeSeed: ExchangeSeed = async (peer, key, step) => {
    const enrolled = { ...peer };
    if (step.receiver.machine !== peer.machineId ||
        step.sender.machine !== config.machineId) throw new SyncFailure(1, "Invalid ledger proof peer");
    checkStep(step, key, step.operation, config.limits.replyBytes);
    const check = () => {
      checkProofPeer(enrolled);
      assertDispatch(config, enrolled);
      return checkHub(globalDb, (stores as StoreAdapter).openStore(key).db, step);
    };
    check();
    const info = await remote(enrolled, "inventory", { storeKey: key });
    handshake(info, enrolled);
    if (info.ledgerProofV1 !== true || info.storeKey !== key || info.stream !== step.receiver.stream)
      throw new SyncFailure(1, "Ledger proof capability or stream mismatch");
    check();
    const args = { storeKey: key, step } as unknown as JsonObject;
    const bytes = proofFrameBytes({ id: step.operation, machineId: enrolled.machineId, expectedEpoch: null, kind: "ledger-proof", args });
    if (typeof info.ledgerProofBytes !== "number" || !Number.isSafeInteger(info.ledgerProofBytes) ||
        bytes > Math.min(config.limits.replyBytes, info.ledgerProofBytes)) throw new SyncFailure(1, "Ledger proof exceeds negotiated size");
    const value = await remote(enrolled, "ledger-proof", args, step.operation);
    return checkReply(step, value, check());
  };
  const service: SyncAdapter = {
    exchangeSeed,
    start() {
      if (!config.enabled || config.role !== "hub") return;
      running = true;
      scheduleHubCycle(0);
      const peers = dispatchPeers(config), roster = new Set(peers.map(peer => peer.machineId));
      for (const [machineId, cancel] of timers) if (!roster.has(machineId)) { cancel(); timers.delete(machineId); }
      for (const peer of peers) if (!timers.has(peer.machineId) && !inFlight.has(peer.machineId)) schedule(peer, 0);
    },
    requestPeerSync(machineId) {
      if (!running || !config.enabled) return;
      const peer = dispatchPeers(config).find(candidate => candidate.machineId === machineId);
      if (!peer) return;
      if (inFlight.has(machineId)) requested.add(machineId);
      else schedule(peer, 0);
    },
    stop() {
      running = false;
      hubEpoch++;
      for (const queue of [timers, feedTimers]) { for (const cancel of queue.values()) cancel(); queue.clear(); }
      cancelHubCycle?.(); cancelHubCycle = undefined;
      requested.clear();
    },
    async drain() {
      while (inFlight.size || scopedInFlight.size || feedWork.size || hubWork.size)
        await Promise.allSettled([...inFlight.values(), ...scopedInFlight, ...feedWork.values(), ...hubWork.values()]);
    },
    async syncBackground(machine, reportTiming) {
      queueHubCycle();
      const results = await syncOutcomes(() => service.sync(machine, reportTiming));
      if (config.enabled && config.role === "hub") for (const peer of dispatchPeers(config)) {
        if (machine === undefined || machine === peer.machineId) queueFeed(peer);
      }
      return results;
    },
    async sync(machine, reportTiming) {
      if (!config.enabled || config.role !== "hub") return [outcome(1, "Hub synchronization is disabled", "")];
      let peers: readonly Peer[], plan: Plan | undefined;
      if (machine) peers = dispatchPeers(config).filter(peer => peer.machineId === machine);
      else {
        try {
          plan = upgradePlan(globalDb);
          peers = plan ? dispatchPeers(config).filter(peer => isPlanned(plan!, peer.machineId, "global")) : dispatchPeers(config);
        } catch { return [outcome(1, ledgerAdmissionUnavailable, "")]; }
      }
      if (machine && peers.length !== 1) return [outcome(2, "Machine is not enrolled", "")];
      const runs = Promise.all(peers.map(run));
      if (plan && !plannedRound) {
        const inventories = gatherInventories(plan), timings = roundTiming!;
        plannedRound = inventories.then(inventory => syncPlanned(plan!, inventory, timings));
      }
      const round = plan && plannedRound;
      const timings = roundTiming;
      try {
        if (!round) return (await runs).flat();
        const [results, planned] = await Promise.all([runs, trackScopedSync(round)]);
        // A full sync replaces holder copies with one store-level outcome.
        return [...results.flat().filter(result => !planned.peerStoreFailures.has(result)), ...planned.failures];
      } finally {
        if (round && !inFlight.size && plannedRound === round) { inventoryRound = undefined; plannedRound = undefined; roundTiming = undefined; }
        if (reportTiming) reportTiming(timings?.snapshot() ?? { peers: [], omitted: 0 });
      }
    },
    async syncGlobal(peer) {
      if (!config.enabled || config.role !== "hub" || !dispatchPeers(config).some(row => row.machineId === peer.machineId))
        throw new SyncFailure(1, "Global publication requires an enabled hub and enrolled peer");
      await trackScopedSync(queueSync(globalDb, async () => {
        const results: Outcome<ApplyReceipt>[] = [];
        const publication = { kind: "global" } as const;
        const holder = upgradePlan(globalDb)?.holders.find(row => row.machine === peer.machineId && row.key === "global");
        await pull(peer, "global", results, publication, holder);
        await push(peer, "global", results, () => {}, publication);
      }, { machineId: peer.machineId }));
    },
    async prepareJoinedSession(peer, key, stream) {
      if (!config.enabled || config.role !== "hub" || storeScope(key) === "global" || !isRoamUuid(stream))
        throw new SyncFailure(1, "Joined store admission is unavailable");
      const enrolled = dispatchPeers(config).find(candidate => candidate.machineId === peer.machineId);
      if (!enrolled || !isDeepStrictEqual(enrolled, peer)) throw new SyncFailure(1, "Machine is not enrolled");
      return trackScopedSync(queueSync(globalDb, async () => {
        assertNotRevoked(enrolled);
        if (!isJoinedPair(globalDb, enrolled.machineId, key, stream)) throw new SyncFailure(1, "Joined store is unavailable");
        const pending = convertLegacyPair(globalDb, enrolled.machineId, key, stream);
        if (pending) discardPending(enrolled, pending, true);
      }, { machineId: enrolled.machineId }));
    },
    async syncMoveCuts(peer, direction, cuts, move) {
      if (!config.enabled || config.role !== "hub") throw new SyncFailure(1, "Hub synchronization is disabled");
      const enrolled = dispatchPeers(config).find(candidate => candidate.machineId === peer.machineId);
      if (!enrolled) throw new SyncFailure(2, "Machine is not enrolled");
      if (direction !== "pull" && direction !== "push" || !Array.isArray(cuts)) throw new SyncFailure(2, "Invalid move cuts");
      if (!cuts.length) throw new SyncFailure(3, "Move store cuts are not ready");
      const sender = direction === "pull" ? enrolled.machineId : config.machineId;
      const keys = new Set<StoreKey>();
      const saved = cuts.map(cut => {
        if (!cut || storeScope(cut.key) === "global" || keys.has(cut.key) || cut.sender !== sender || !isRoamUuid(cut.streamId) ||
            !Number.isSafeInteger(cut.through) || cut.through < 0) throw new SyncFailure(2, "Invalid move cut");
        keys.add(cut.key);
        return { key: cut.key, sender: cut.sender, streamId: cut.streamId, through: cut.through };
      });
      if (!Number.isSafeInteger(config.limits.transferMs) || config.limits.transferMs <= 0) throw new SyncFailure(2, "Invalid move transfer budget");
      let deadline = performance.now() + config.limits.transferMs;
      const remaining = () => {
        const ms = Math.ceil(deadline - performance.now());
        if (!Number.isSafeInteger(ms) || ms <= 0) throw new SyncFailure(3, "Move transfer deadline expired");
        return ms;
      };
      const progress = () => { remaining(); deadline = performance.now() + config.limits.transferMs; };
      const task = queueSync(globalDb, async () => {
        remaining(); assertNotRevoked(enrolled);
        const results: Outcome<ApplyReceipt>[] = [];
        for (const cut of saved) {
          const exchange = { kind: "cut", cut, remaining, progress, move } as const;
          if (direction === "pull") await pull(enrolled, cut.key, results, exchange,
            upgradePlan(globalDb)?.holders.find(row => row.machine === enrolled.machineId && row.key === cut.key));
          else await push(enrolled, cut.key, results, () => {}, exchange);
        }
        for (const cut of saved) {
          remaining();
          const cursor = direction === "pull" ? stores.cursor(cut.key, cut.sender, cut.streamId)
            : (await remoteCursor(enrolled, cut.key, cut.streamId, remaining, move && { ...move.fence, storeKey: cut.key })).lastSeq;
          if (cursor < cut.through) throw new SyncFailure(3, "Move receiver cursor read-back is below the cut");
        }
        remaining();
        return saved;
      }, { machineId: enrolled.machineId });
      const tracked = trackScopedSync(task);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const expired = new Promise<never>((_resolve, reject) => {
        const check = () => {
          try { timer = setTimeout(check, Math.min(remaining(), 2_147_483_647)); }
          catch (error) { reject(error); }
        };
        check();
      });
      try { return await Promise.race([tracked, expired]); } finally { clearTimeout(timer); }
    },
    async barriers(machine, required) {
      const peer = dispatchPeers(config).find(peer => peer.machineId === machine); if (!peer || !config.enabled || config.role !== "hub") return false;
      try {
        assertNotRevoked(peer);
        const satisfied = async () => {
          const watermarks = await barrierWatermarks(stores, config, required); if (!watermarks) return false;
          for (const barrier of watermarks) if ((await remoteCursor(peer, barrier.storeKey, barrier.stream)).lastSeq < barrier.through) return false;
          return true;
        };
        try { if (await satisfied()) return true; } catch { /* Retry through synchronization. */ }
        await service.sync(machine);
        return await satisfied();
      } catch { return false; }
    },
  };
  return service;
}
