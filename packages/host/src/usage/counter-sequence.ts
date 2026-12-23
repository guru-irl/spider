import type { CounterSnapshot } from "./ledger.js";
import { DAY_MS, safeTimestamp } from "./dashboard-selection.js";
import { seriesKey, seriesPeriod } from "./account-intervals.js";

type CounterPoint = Pick<CounterSnapshot, "ts" | "creditsUsed" | "accountLogin" | "resetDate" | "entitlement" | "remaining">;
export const COUNTER_PERIOD_CONTEXT_MS: number = 32 * DAY_MS;
const nonnegative = (value: number) => Number.isFinite(value) && value >= 0;

/** Feed canonical readings in time order. Rejected points remain barriers. */
export function createCounterEdgeAcceptor(): (row: CounterPoint, valid?: boolean) => boolean {
  const highs = new Map<string, { credits: number; ts: number }>();
  let previous: { key: string; ts: number; accepted: boolean } | undefined;
  return (row, valid = true) => {
    const reset = row.resetDate && /^\d{4}-\d{2}-\d{2}(?:T|$)/.test(row.resetDate) ? row.resetDate.slice(0, 10) : row.resetDate ?? null;
    const key = JSON.stringify([row.accountLogin?.trim().toLowerCase() || null, reset]);
    const high = highs.get(key);
    const series = seriesKey(row.accountLogin?.trim() || "unknown", row.resetDate ?? null);
    const date = new Date(row.ts);
    const start = series ? seriesPeriod(series)?.start : row.resetDate ? undefined : Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1);
    const firstZero = (!high || row.ts - high.ts > COUNTER_PERIOD_CONTEXT_MS) && row.creditsUsed === 0;
    const accepted = valid && safeTimestamp(row.ts) && nonnegative(row.creditsUsed) &&
      (!firstZero || start !== undefined && row.ts >= start && row.ts <= start + DAY_MS) &&
      (row.entitlement === undefined || nonnegative(row.entitlement)) && (row.remaining === undefined || nonnegative(row.remaining)) &&
      (high === undefined || row.ts - high.ts > COUNTER_PERIOD_CONTEXT_MS || row.creditsUsed >= high.credits);
    const edge = !!previous && previous.accepted && accepted && previous.key === key &&
      row.ts > previous.ts && row.ts - previous.ts <= 7 * DAY_MS;
    if (accepted) highs.set(key, { credits: row.creditsUsed, ts: row.ts });
    previous = { key, ts: row.ts, accepted };
    return edge;
  };
}

/** Element i accepts the edge ending at reading i, never the first reading. */
export function acceptCounterEdges(rows: readonly CounterSnapshot[]): readonly boolean[] {
  const accept = createCounterEdgeAcceptor();
  return rows.map(row => accept(row));
}
