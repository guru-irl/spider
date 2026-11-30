import type { SharedChildEntry } from "./child-registry";

/** A completion is claimed before invoking its sink, including when that sink throws. */
export function deliverCompletion(entry: SharedChildEntry): void {
  if (entry.claimed || !entry.sink || entry.state !== "attached" || !entry.exit) return;
  entry.claimed = true;
  const sink = entry.sink;
  const exit = entry.exit;
  try {
    const out = sink(entry, exit);
    if (out && typeof (out as Promise<unknown>).catch === "function") (out as Promise<unknown>).catch(() => {});
  } catch { /* a sink failure must not break the observer */ }
}

// Shared by discovery, route cleanup, and session-move blockers. All use `r` for the run row.
export const PENDING_COMPLETION = `NOT EXISTS (
  SELECT 1 FROM run_events delivered WHERE delivered.run_id=r.id AND delivered.type='completion_delivered'
)`;
