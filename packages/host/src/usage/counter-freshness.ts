import type { CounterSnapshot } from "./ledger.js";

// The ledger uses this rule without loading the provider or its process hooks.
export const POLL_MS = 600000;
// Honor shared cadence with grace, but never let failed saves extend freshness forever.
const STALE_MS = 2 * POLL_MS + 120000;
const HARD_STALE_MS = 3 * POLL_MS + 120000;

export function counterSnapshotIsFresh(snapshot: CounterSnapshot | null | undefined, at: number, nextDueAt: number | null): boolean {
  return !!snapshot && at >= snapshot.ts && at - snapshot.ts <= HARD_STALE_MS
    && at <= Math.max(snapshot.ts + STALE_MS, (nextDueAt ?? 0) + 120000);
}
