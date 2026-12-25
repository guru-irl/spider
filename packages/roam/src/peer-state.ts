import type { Db } from "@spider/db-core";
import { readLocal, writeLocal } from "@spider/db-core/roam/local-state";
import type { BatchHeader, JsonObject, StoreKey } from "@spider/db-core/roam/types";
import type { StoreBatchArtifact } from "./bulk-format";
import type { PeerObservation } from "./diagnostics";
export interface PendingBatch {
  id: string; key: StoreKey; after: number; targetBytes: number;
  batch: StoreBatchArtifact | null; exported: JsonObject | null;
  relayRefs?: "requested" | "missing-proof";
  bulkBytes?: number;
  memoryReplayBefore?: number;
  filterIdentity?: string;
  abandonBulk?: true;
}
export interface PeerState {
  ungathered?: import("./store-inventory").UngatheredStore[]; readablePulled?: boolean;
  failures: number; pulled: boolean; targetBytes: number; pending: Record<string, PendingBatch>; observation?: PeerObservation;
  gathered?: Record<string, boolean>; unknownSessions?: Record<string, string[]>;
}
function clampTargetBytes(bytes: number, ceiling: number): number {
  return Math.max(Math.min(64 * 1024, ceiling), Math.min(ceiling, bytes));
}
export function loadPeerState(db: Db, machine: string, initialBytes: number): PeerState {
  const state = readLocal<PeerState>(db, "sync-peer", machine) ?? { failures: 0, pulled: false, targetBytes: initialBytes, pending: {} };
  const targetBytes = Number.isSafeInteger(state.targetBytes) && state.targetBytes > 0 ? state.targetBytes : initialBytes;
  return { ...state, targetBytes: clampTargetBytes(targetBytes, initialBytes) };
}
export function savePeerState(db: Db, machine: string, state: PeerState): void {
  db.raw.transaction(() => writeLocal(db, "sync-peer", machine, state)).immediate();
}
export function sizedBytes(previous: number, applyMs: number | null, targetMs: number, ceiling: number): number {
  if (applyMs === null) return clampTargetBytes(previous, ceiling);
  if (!Number.isFinite(applyMs) || applyMs < 0) throw new Error("Invalid committed apply duration");
  const ratio = applyMs === 0 ? 2 : Math.max(0.5, Math.min(2, targetMs / applyMs));
  return clampTargetBytes(Math.floor(previous * ratio), ceiling);
}
export function receiptMatches(value: JsonObject, header: BatchHeader, sha256: string): boolean {
  return value.batchId === header.batchId && value.stream === header.senderStream && value.through === header.through && value.sha256 === sha256 &&
    (value.applyMs === null || typeof value.applyMs === "number" && Number.isFinite(value.applyMs) && value.applyMs >= 0);
}
