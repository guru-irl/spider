import { openDbReadOnly, type Db } from "@spider/db-core";
import { sourcesFor, type DashboardSources } from "./account-scope.js";
import type { DashboardQueryContext, Period } from "./dashboard-contract.js";
import type { Pace } from "./dashboard-v4-contract.js";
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
