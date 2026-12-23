import type { Observation } from "./account-history.js";
import type { Period } from "./dashboard-contract.js";
import type { CounterInterval } from "./dashboard-v4-contract.js";
import { DAY_MS, safeTimestamp } from "./dashboard-selection.js";

export type SeriesKey = Readonly<{ account: string; resetEnd: number }>;
export type AccountPoll = Readonly<Observation & {
  credits: number | null; entitlement?: number | null; remaining?: number | null;
}>;
/** The counted selection, not raw occurrences. Missing candidates means any payer. */
export type CountedCall = Readonly<{
  at: number; uncertaintyMs: number | null; overlap: boolean; aic: number | null;
} & ({ kind: "direct" | "inferred"; key: SeriesKey }
  | { kind: "unknown"; key: null; candidates?: readonly string[] })>;
export type SeriesEvidence = {
  readonly polls: readonly AccountPoll[];
  readonly calls: Iterable<CountedCall>;
  /** Intersection of coverage across all required sources, never a union of peer reports. */
  readonly complete: readonly Period[];
};
type Reason = "coverage" | "clock" | "overlap" | "unknown" | "unpriced";
export type AccountInterval = Readonly<CounterInterval & {
  direct: number; inferred: number; unpricedCalls: number;
  difference: number | null; coveredHours: number; withheld: Reason | null;
}>;
const normalized = (login: string | null) => login?.trim().toLowerCase();
const amount = (value: number | null): value is number => value !== null && Number.isFinite(value) && value >= 0;
const duration = (value: number | null): value is number => value !== null && safeTimestamp(value);

/** As for billing pace, the next reset is a calendar date at midnight UTC. */
export function seriesKey(login: string | null, reset: string | null): SeriesKey | null {
  const account = normalized(login);
  if (!account || account === "[redacted]" || !reset || !/^\d{4}-\d{2}-\d{2}(?:T.*)?$/.test(reset)) return null;
  const date = reset.slice(0, 10), resetEnd = Date.parse(`${date}T00:00:00Z`);
  return safeTimestamp(resetEnd) && new Date(resetEnd).toISOString().slice(0, 10) === date ? { account, resetEnd } : null;
}
export function seriesPeriod({ account, resetEnd }: SeriesKey): Period | null {
  if (!safeTimestamp(resetEnd) || resetEnd % DAY_MS || !account || account !== normalized(account) || account === "[redacted]") return null;
  const date = new Date(resetEnd), year = date.getUTCFullYear(), month = date.getUTCMonth();
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const start = Date.UTC(year, month - 1, Math.min(date.getUTCDate(), last));
  return safeTimestamp(start) ? { start, end: resetEnd } : null;
}

type Point = Pick<AccountPoll, "remaining" | "entitlement"> & {
  at: number; credits: number | null; uncertainty: number; cadence: number; until: number;
};
function points(polls: readonly AccountPoll[], key: SeriesKey, period: Period): Point[] {
  const sources = new Map<string, AccountPoll[]>();
  for (const poll of polls) {
    if (safeTimestamp(poll.at) && (poll.at < period.start || poll.at >= period.end)) continue;
    const rows = sources.get(poll.source) ?? [];
    rows.push(poll);
    sources.set(poll.source, rows);
  }
  const merged = new Map<number, Point>(), gaps = new Map<number, number>();
  for (const rows of sources.values()) {
    // Keep intervening failures and switches on a contributing source, but
    // never let a different account's independent stream break this series.
    if (!rows.some(p => normalized(p.login) === key.account && p.resetEnd === key.resetEnd)) continue;
    if (rows.some(p => !safeTimestamp(p.at))) return [];
    rows.sort((a, b) => a.at - b.at);
    let previous: AccountPoll | undefined;
    for (const p of rows) {
      const prior = merged.get(p.at), uncertainty = p.uncertaintyMs, cadence = p.intervalMs;
      // A peer cannot repair an unobserved switch or a missing sequence
      // number. Fence the whole gap, including intervening peer samples.
      const gap = previous && (!duration(previous.sequence) || p.sequence !== previous.sequence + 1
        || previous.id === p.id || previous.at >= p.at || previous.intervalMs !== cadence
        || !duration(previous.uncertaintyMs) || !duration(uncertainty) || !duration(cadence)
        || p.at + uncertainty - (previous.at - previous.uncertaintyMs) > 2 * cadence);
      if (previous && gap) gaps.set(previous.at, Math.max(p.at, gaps.get(previous.at) ?? 0));
      const valid = !gap && p.source.trim() && p.state === "ok" && normalized(p.login) === key.account && p.resetEnd === key.resetEnd
        && duration(p.sequence) && duration(uncertainty) && duration(cadence) && cadence > 0
        && p.at - uncertainty >= period.start && p.at + uncertainty < period.end
        && amount(p.credits) && (p.remaining == null || amount(p.remaining)) && (p.entitlement == null || amount(p.entitlement))
        && (!prior || prior.credits === p.credits)
        && (prior?.remaining == null || p.remaining == null || prior.remaining === p.remaining)
        && (prior?.entitlement == null || p.entitlement == null || prior.entitlement === p.entitlement);
      const radius = Math.max(prior?.uncertainty ?? 0, uncertainty ?? 0);
      const interval = Math.min(prior?.cadence ?? Infinity, cadence ?? 0);
      merged.set(p.at, { at: p.at, credits: valid ? p.credits : null, uncertainty: radius, cadence: interval,
        remaining: prior?.remaining ?? p.remaining, entitlement: prior?.entitlement ?? p.entitlement,
        until: Math.min(period.end - 1, p.at + Math.max(0, Math.min(7 * DAY_MS, 2 * interval) - radius)) });
      previous = p;
    }
  }
  const ordered = [...merged.values()].sort((a, b) => a.at - b.at);
  let blocked = -1, highwater = 0, latest = -1, seen = false;
  for (const point of ordered) {
    // A regressing or ambiguously ordered point cannot serve as a new
    // baseline. Otherwise a recovery could charge the same increase twice.
    if (blocked >= point.at || point.at - point.uncertainty <= latest ||
      (!seen && point.credits === 0 && point.at > period.start + DAY_MS) ||
      (point.credits !== null && point.credits < highwater)) {
      point.credits = null;
    }
    latest = Math.max(latest, point.at + point.uncertainty);
    if (point.credits !== null) { highwater = point.credits; seen = true; }
    const through = gaps.get(point.at);
    if (through !== undefined) {
      blocked = Math.max(blocked, through);
      point.until = point.at;
    }
  }
  return ordered;
}

/** Last sample at or before the requested instant. */
export function anchor(rows: readonly { at: number }[], at: number): number {
  let lo = 0, hi = rows.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (rows[mid]!.at <= at) lo = mid + 1; else hi = mid;
  }
  return lo - 1;
}

type Measure = { direct: number; inferred: number; unpricedCalls: number; withheld: Reason | null };
function measure(rows: Point[], calls: Iterable<CountedCall>, key: SeriesKey): Measure[] {
  const sums: Measure[] = rows.map(() => ({ direct: 0, inferred: 0, unpricedCalls: 0, withheld: null }));
  // Range marks keep one uncertain charge crossing many polls linear in
  // the number of polls, even when many such charges overlap.
  const ambiguous = new Int32Array(rows.length + 1);
  for (const call of calls) {
    if (call.kind !== "unknown" ? call.key.account !== key.account || call.key.resetEnd !== key.resetEnd
      : call.candidates && !call.candidates.includes(key.account)) continue;
    if (!safeTimestamp(call.at) || !duration(call.uncertaintyMs)) { ambiguous[0]++; continue; }
    const low = call.at - call.uncertaintyMs, high = call.at + call.uncertaintyMs;
    let first = anchor(rows, low), last = anchor(rows, high);
    if (first >= 0 && rows[first]!.at + rows[first]!.uncertainty > low) first--;
    const next = rows[last + 1];
    if (next && next.at - next.uncertainty <= high) last++;
    if (first !== last) {
      ambiguous[Math.max(0, first)]++; ambiguous[last + 1]--;
      continue;
    }
    const sum = sums[first];
    if (!sum) continue;
    if (call.kind === "unknown") sum.withheld = "unknown";
    else if (call.overlap) sum.withheld = "overlap";
    else if (!amount(call.aic)) { sum.withheld = "unpriced"; sum.unpricedCalls++; }
    else { sum[call.kind] += call.aic; continue; }
    rows[first]!.until = Math.min(rows[first]!.until, low);
  }
  let count = 0;
  sums.forEach((sum, i) => {
    count += ambiguous[i]!;
    if (count) { sum.withheld = "clock"; rows[i]!.until = rows[i]!.at; }
  });
  return sums;
}

export type SeriesPoint = { at: number; until: number; span: AccountInterval | null };
/** Barriers remain in the timeline even when there is no reportable delta. */
export function timeline(input: SeriesEvidence, key: SeriesKey, period: Period): SeriesPoint[] {
  const rows = points(input.polls, key, period);
  if (rows.length < 2) return [];
  const sums = measure(rows, input.calls, key);
  const ranges: Period[] = [];
  for (const range of [...input.complete].sort((a, b) => a.start - b.start)) {
    if (!safeTimestamp(range.start) || !safeTimestamp(range.end) || range.start >= range.end) continue;
    const last = ranges.at(-1);
    if (last && range.start <= last.end) last.end = Math.max(last.end, range.end);
    else ranges.push({ ...range });
  }
  let index = 0;
  return rows.map((b, i) => {
    const a = rows[i - 1];
    while (ranges[index] && ranges[index]!.end < b.at) index++;
    const coverage = ranges[index];
    const until = coverage && coverage.start <= b.at ? Math.min(b.until, coverage.end) : b.at;
    const point: SeriesPoint = { at: b.at, until, span: null };
    if (!a || a.credits === null || b.credits === null
      || b.at + b.uncertainty - (a.at - a.uncertainty) > Math.min(7 * DAY_MS, 2 * a.cadence)) return point;
    const sum = sums[i - 1]!, counterDelta = b.credits - a.credits, cost = sum.direct + sum.inferred;
    const covered = coverage && coverage.start <= a.at - a.uncertainty && coverage.end >= b.at + b.uncertainty;
    const withheld = !covered ? "coverage" : !amount(cost) ? "unpriced" : sum.withheld;
    point.span = Object.freeze({ start: a.at, end: b.at, ...sum, withheld, counterDelta,
      publishedEstimate: withheld ? null : cost, coveredHours: withheld ? 0 : (b.at - a.at) / 3600000,
      difference: withheld ? null : counterDelta - cost,
      ratio: !withheld && cost > 0 && Number.isFinite(counterDelta / cost) ? counterDelta / cost : null });
    return point;
  });
}
