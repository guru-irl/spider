import { isMachineId } from "./machine-id";
import { scrubSecrets } from "@spider/db-core";
import type { StoreKey } from "@spider/db-core/roam/types";
import { isSyncStoreLabel, syncStoreLabel } from "./sync-reason";

type Phase = { start: number; end: number; ms: number };
export type PeerSyncTiming = {
  machineId: string; start: number; end: number;
  queue: Phase | null; transport: Phase | null; apply: Phase | null;
  remoteApplyMs: number; pulledChanges: number; pushedChanges: number;
};
export type SkippedStore = { key: string; reason: "unreadable" | "not-in-plan" };
export type SyncTiming = { peers: readonly PeerSyncTiming[]; omitted: number;
  skipped?: readonly { machineId: string; stores: readonly SkippedStore[] }[] };
const MAX_PEERS = 16;

export class SyncTimings {
  private readonly peers = new Map<string, PeerSyncTiming>();
  private readonly skipped = new Map<string, SkippedStore[]>();
  skip(machineId: string, key: StoreKey | null, reason: SkippedStore["reason"], scope?: "repo" | "worktree" | "replica"): void {
    const stores = this.skipped.get(machineId) ?? [];
    if (stores.length >= 20) return;
    const label = key === null ? `unknown:${scope ?? "store"}` : scrubSecrets(syncStoreLabel(key)).text;
    if (!stores.some(store => store.key === label && store.reason === reason)) stores.push({ key: label, reason });
    this.skipped.set(machineId, stores);
  }
  peer(machineId: string): PeerSyncTiming {
    let timing = this.peers.get(machineId);
    if (!timing) {
      const start = Date.now();
      timing = { machineId, start, end: start, queue: null, transport: null, apply: null,
        remoteApplyMs: 0, pulledChanges: 0, pushedChanges: 0 };
      this.peers.set(machineId, timing);
    }
    return timing;
  }
  snapshot(): SyncTiming {
    return { peers: [...this.peers.values()].slice(0, MAX_PEERS).map(peer => ({ ...peer })), omitted: Math.max(0, this.peers.size - MAX_PEERS),
      ...(this.skipped.size ? { skipped: [...this.skipped].map(([machineId, stores]) => ({ machineId, stores: [...stores] })) } : {}) };
  }
}

// A phase can recur for many stores and batches. Keep its outer timestamps
// and summed active time, not one record per operation or per batch.
export function beginPhase(peer: PeerSyncTiming, phase: "queue" | "transport" | "apply"): () => void {
  const start = Date.now(), started = performance.now();
  return () => {
    const end = Math.max(start, Date.now()), ms = performance.now() - started;
    const previous = peer[phase];
    peer[phase] = previous ? { start: Math.min(start, previous.start), end: Math.max(end, previous.end), ms: previous.ms + ms }
      : { start, end, ms };
    peer.end = Math.max(peer.end, end);
  };
}

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const count = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const epoch = (value: unknown): value is number => count(value) && value <= 8.64e15;
const duration = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER;
function phase(value: unknown): Phase | null | undefined {
  if (value === null) return null;
  if (record(value) && epoch(value.start) && epoch(value.end) && value.end >= value.start && duration(value.ms))
    return { start: value.start, end: value.end, ms: value.ms };
}

/** An older hub has no timing field. Malformed diagnostics never fail sync. */
export function parseSyncTiming(value: unknown): SyncTiming | undefined {
  if (!record(value) || !Array.isArray(value.peers) || value.peers.length > MAX_PEERS || !count(value.omitted)) return;
  const peers: PeerSyncTiming[] = [];
  for (const row of value.peers) {
    if (!record(row)) return;
    const { machineId, start, end, remoteApplyMs, pulledChanges, pushedChanges } = row;
    const queue = phase(row.queue), transport = phase(row.transport), apply = phase(row.apply);
    if (!isMachineId(machineId) || !epoch(start) || !epoch(end) || end < start || !duration(remoteApplyMs) ||
        !count(pulledChanges) || !count(pushedChanges) || queue === undefined || transport === undefined || apply === undefined) return;
    peers.push({ machineId, start, end, queue, transport, apply, remoteApplyMs, pulledChanges, pushedChanges });
  }
  // Diagnostics are optional and cannot turn an otherwise valid sync into a failure.
  const byPeer = new Map<string, SkippedStore[]>();
  if (Array.isArray(value.skipped)) for (const row of value.skipped) {
    if (!record(row) || !isMachineId(row.machineId) || !Array.isArray(row.stores)) continue;
    const stores = byPeer.get(row.machineId) ?? [];
    for (const store of row.stores) {
      if (stores.length >= 20) break;
      if (!record(store) || typeof store.key !== "string" ||
          !(isSyncStoreLabel(store.key) || /^unknown:(?:repo|worktree|replica|store)$/.test(store.key)) ||
          store.reason !== "unreadable" && store.reason !== "not-in-plan") continue;
      const key = scrubSecrets(store.key).text;
      if (!stores.some(item => item.key === key && item.reason === store.reason)) stores.push({ key, reason: store.reason });
    }
    if (stores.length) byPeer.set(row.machineId, stores);
  }
  const skipped = [...byPeer].map(([machineId, stores]) => ({ machineId, stores }));
  return { peers, omitted: value.omitted, ...(skipped.length ? { skipped } : {}) };
}
