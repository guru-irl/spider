import { existsSync, lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { RoamConfig } from "./contracts";
import { isMachineId } from "./machine-id";
import { acquireSweepLease, conversationStagingRoot, defaultStagingRoot, openOutgoingStaging, openStaging, privateDirectory } from "./staging";
import { sweepBatchFiles, type StoreAdapter } from "./stores";
export interface SweepReferences {
  now: number; root?: string; referenced(value: string): boolean; active(value: string): boolean;
  onProblem?(entry: string, error: unknown): void;
}
/** Startup supplies a complete journal-reference check. An unavailable check fails closed. */
export function sweepStoreArtifacts(stores: StoreAdapter, config: RoamConfig, references: SweepReferences): void {
  const root = references.root ?? defaultStagingRoot(), feedRoot = conversationStagingRoot(root);
  let main: (() => void) | null = null, feed: (() => void) | null = null;
  try {
    main = acquireSweepLease(root, config.limits.peerConcurrency);
    if (!main) return;
    feed = acquireSweepLease(feedRoot, config.limits.peerConcurrency);
    if (!feed) return;
    sweepPool(root, config, references, main, stores);
    sweepPool(feedRoot, config, references, feed);
  } catch (error) {
    if (!references.onProblem) throw error;
    references.onProblem(root, error);
  } finally { try { feed?.(); } finally { main?.(); } }
}

function sweepPool(root: string, config: RoamConfig, references: SweepReferences, releaseSweep: () => void, stores?: StoreAdapter): void {
  const problem = (entry: string, error: unknown) => {
    if (!references.onProblem) throw error;
    references.onProblem(entry, error);
  };
  const held = (value: string): boolean => {
    const referenced = references.referenced(value), active = references.active(value);
    if (typeof referenced !== "boolean" || typeof active !== "boolean") throw new Error("Artifact references are unavailable");
    return referenced || active;
  };
  try {
    for (const directory of stores?.batchDirectories() ?? []) {
      try { sweepBatchFiles([directory], { now: references.now, maxAgeMs: config.limits.retentionMs,
        referenced: references.referenced, active: references.active }); }
      catch (error) { problem(directory, error); }
    }
    const outgoingRoot = join(root, "outgoing");
    try {
      if (existsSync(join(outgoingRoot, "quota.db"))) {
        const outgoing = openOutgoingStaging(root, config.limits, false);
        try { outgoing.sweep(references.now, held); } finally { outgoing.close(); }
      }
    } catch (error) { problem(outgoingRoot, error); }
    const incoming = join(root, "incoming");
    if (!existsSync(incoming)) return;
    let peers: string[];
    try { privateDirectory(incoming); peers = readdirSync(incoming); }
    catch (error) { problem(incoming, error); return; }
    for (const peer of peers) {
      if (!isMachineId(peer)) continue;
      const directory = join(incoming, peer);
      try {
        const stat = lstatSync(directory);
        if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Unsafe incoming peer directory");
        if (!existsSync(join(directory, "quota.db"))) continue;
        const staging = openStaging(root, peer, config.limits);
        try { staging.sweep(references.now, held, releaseSweep); } finally { staging.close(); }
      } catch (error) { problem(directory, error); }
    }
  } catch (error) { problem(root, error); }
}
