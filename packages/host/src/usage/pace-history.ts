import { openDbReadOnly, type Db } from "@spider/db-core";
import { sourcesFor, type DashboardSources } from "./account-scope.js";
import type { DashboardQueryContext, Period } from "./dashboard-contract.js";
import type { AccountBalances, Pace } from "./dashboard-v4-contract.js";
import { counterSnapshotIsFresh } from "./counter-freshness.js";
import { seriesKey, seriesPeriod } from "./account-intervals.js";
import { billingPeriod } from "./billing-pace.js";
import { DAY_MS } from "./dashboard-selection.js";
import { COUNTER_COLUMNS, counterSnapshot, latestValidCounter, type StoredCounter } from "./latest-valid-counter.js";
import { assertUsageSchemaVersion } from "./migrate.js";
import type { CounterSnapshot } from "./ledger.js";

/** Read the same bounded counter history as the usage dashboard, without creating a ledger. */
export function readPaceHistory(file: string, now: number): readonly CounterSnapshot[] {
  const db = openDbReadOnly(file, { busyTimeoutMs: 250 });
  if (!db) return [];
  try {
    assertUsageSchemaVersion(db);
    if (db.pragma("user_version") === 0) return [];
    return readPaceHistoryFromDb(db, now);
  } finally { db.close(); }
}

function latestScoped(db: Db, now: number, sources: DashboardSources): CounterSnapshot | undefined {
  const row = db.prepare(`SELECT ${COUNTER_COLUMNS} FROM ${sources.counters}
    WHERE ts>=0 AND ts<=? AND ts=CAST(ts AS INTEGER)
      AND credits_used BETWEEN 0 AND 1.7976931348623157e308
      AND (entitlement IS NULL OR entitlement BETWEEN 0 AND 1.7976931348623157e308)
      AND (remaining IS NULL OR remaining BETWEEN 0 AND 1.7976931348623157e308)
    ORDER BY ts DESC,rowid DESC LIMIT 1`).get(now) as StoredCounter | undefined;
  return row ? counterSnapshot(row) : undefined;
}
function latest(db: Db, now: number, sources?: DashboardSources): CounterSnapshot | undefined {
  if (!sources) return latestValidCounter(db, now);
  const row = sources.scope.kind === "all" && !sources.projected ? latestValidCounter(db, now) : latestScoped(db, now, sources);
  if (!row || sources.multipleAccounts) return;
  const period = billingPeriod(now, row);
  if (row.ts < period.start) return;
  if (!row.accountLogin?.trim()) return row;
  if (row.resetDate?.slice(0, 10) !== new Date(period.end).toISOString().slice(0, 10)) return;
  if (sources.counterKey(row.accountLogin, row.resetDate ?? null)) return row;
}
export function latestPaceCounter(ctx: DashboardQueryContext, now: number): CounterSnapshot | undefined {
  const sources = sourcesFor(ctx);
  return latest(ctx.db, now, ctx.sources ? sources : undefined);
}
/** Same history in an existing read transaction; no endpoint bodies leave the worker. */
export function readPaceHistoryFromDb(db: Db, now: number, sources?: DashboardSources): readonly CounterSnapshot[] {
  const anchor = latest(db, now, sources), period = billingPeriod(now, anchor);
  if (sources && !anchor) return [];
  // Anonymous readings do not establish that consecutive polls share a payer.
  if (sources && anchor && !anchor.accountLogin?.trim()) return [anchor];
  if (sources?.projected) return anchor ? [anchor] : [];
  const start = sources ? period.start : Math.max(0, period.start - 7 * DAY_MS);
  const relation = sources?.counters ?? "counter_snapshots INDEXED BY counter_snapshots_ts";
  const rows = db.prepare(`SELECT rowid AS sequence,${COUNTER_COLUMNS} FROM ${relation}
    WHERE ts>=? AND ts<=? ORDER BY ts,rowid`).all(start, now) as (StoredCounter & { sequence: number })[];
  if (!sources) return [...(anchor && anchor.ts < start ? [anchor] : []), ...rows.map(counterSnapshot)];
  // Filtering another login out of the middle must not join the two sides of a switch.
  const first = rows.findLastIndex((row, i) => i > 0 && row.sequence !== rows[i - 1]!.sequence + 1);
  return rows.slice(Math.max(0, first)).map(row => {
    const snapshot = counterSnapshot(row);
    if (snapshot.resetDate?.slice(0, 10) !== anchor?.resetDate?.slice(0, 10)) snapshot.entitlement = undefined;
    return snapshot;
  });
}

/** The All view sums the latest in-period reading per account, not per machine. */
export function readAccountBalances(ctx: DashboardQueryContext, now: number): AccountBalances | undefined {
  const sources = sourcesFor(ctx);
  if (sources.scope.kind !== "all" || ctx.singleLocal) return;
  const options = ctx.accountBalanceOptions?.() ?? ctx.accountOptions?.() ?? [];
  if (options.length < 2) return;
  const rows: AccountBalances["rows"][number][] = options.map(option => ({ label: option.label, used: null,
    allowance: null, readAt: null, availability: "unavailable" }));
  const indexes = new Map(options.map((option, i) => [option.id, i]));
  const seen = new Set<string>();
  const readings = ctx.db.prepare(`SELECT ${COUNTER_COLUMNS} FROM ${sources.counters}
    WHERE ts>=? AND ts<=? ORDER BY ts DESC,rowid DESC`).iterate(Math.max(0, now - 32 * DAY_MS), now) as Iterable<StoredCounter>;
  for (const reading of readings) {
    const id = sources.accountKey(reading.accountLogin);
    if (!id || seen.has(id)) continue;
    const index = indexes.get(id);
    if (index === undefined) continue;
    seen.add(id);
    const key = seriesKey(reading.accountLogin, reading.resetDate), period = key && seriesPeriod(key);
    if (!period || now < period.start || now >= period.end || reading.ts < period.start ||
      !Number.isSafeInteger(reading.ts) || !Number.isFinite(reading.creditsUsed) || reading.creditsUsed < 0) continue;
    const allowance = reading.entitlement !== null && Number.isFinite(reading.entitlement) && reading.entitlement >= 0 ? reading.entitlement : null;
    rows[index] = { label: rows[index]!.label, used: reading.creditsUsed, allowance, readAt: reading.ts,
      availability: counterSnapshotIsFresh(counterSnapshot(reading), now, null) ? "available" : "stale" };
    if (seen.size === options.length) break;
  }
  const present = rows.filter(row => row.used !== null);
  const sum = present.reduce((total, row) => total + row.used!, 0);
  return { rows, total: present.length && Number.isFinite(sum) ? sum : null,
    complete: present.length === rows.length && Number.isFinite(sum) && (ctx.accountBalancesComplete?.() ?? true),
    asOf: present.length ? Math.min(...present.map(row => row.readAt!)) : null };
}

/** An account service owns the chronology, including gaps between polls.
 * A missing or broken series leaves the published window rate in place. */
export function projectAccountPace(ctx: DashboardQueryContext, pace: Pace, window: Period): Pace {
  if (!ctx.accountIntervals || sourcesFor(ctx).scope.kind === "unknown") return pace;
  const spans = ctx.accountIntervals(window), first = spans[0];
  if (!first || first.start < window.start || first.start > window.start + DAY_MS) return pace;
  let end = first.start, total = 0;
  for (const span of spans) {
    if (span.withheld !== null || span.start !== end || span.end <= end || span.end > window.end) return pace;
    total += span.counterDelta;
    end = span.end;
  }
  if (end - first.start < DAY_MS || !Number.isFinite(total)) return pace;
  const ratePerDay = total / ((end - first.start) / DAY_MS);
  const estimate = pace.used === null ? null : pace.used + ratePerDay * pace.daysLeft;
  const projected = Number.isFinite(estimate) ? estimate : null;
  return { ...pace, ratePerDay, rateSource: "counter", projected,
    overAtPace: projected !== null && pace.scale !== null && projected > pace.scale ? projected - pace.scale : null };
}
