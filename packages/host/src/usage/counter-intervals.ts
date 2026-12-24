import type { DashboardQueryContext, Period } from "./dashboard-contract.js";
import type { CounterInterval } from "./dashboard-v4-contract.js";
import { DAY_MS, invalidQuery, safeTimestamp } from "./dashboard-selection.js";
import { sourcesFor } from "./account-scope.js";
import { acceptCounterEdges, COUNTER_PERIOD_CONTEXT_MS } from "./counter-sequence.js";

type Anchor = { id: number; ts: number; credits: number; account: string | null; reset: string | null; entitlement: number | null; remaining: number | null };
const validSql = (alias: string) => `${alias}.ts BETWEEN 0 AND 8640000000000000 AND ${alias}.ts=CAST(${alias}.ts AS INTEGER)
  AND ${alias}.credits_used BETWEEN 0 AND 1.7976931348623157e308
  AND (${alias}.entitlement IS NULL OR ${alias}.entitlement BETWEEN 0 AND 1.7976931348623157e308)
  AND (${alias}.remaining IS NULL OR ${alias}.remaining BETWEEN 0 AND 1.7976931348623157e308)`;

/** Whole observed spans only. Never interpolate or split a billing delta at a
 * midnight, reset or period boundary. Pair acceptance follows the engine,
 * including invalid-only gaps and highest-valid duplicate precedence. */
export function readCounterIntervals(ctx: DashboardQueryContext, period: Period): readonly CounterInterval[] {
  if (!safeTimestamp(period.start) || !safeTimestamp(period.end) || period.end < period.start || period.end - period.start > 366 * DAY_MS) invalidQuery();
  const end = Math.min(period.end, ctx.now());
  let sources = sourcesFor(ctx);
  if (end <= period.start || sources.scope.kind === "unknown") return [];
  // The sole local account's readings cover every local call, assigned or not.
  if (ctx.legacyTerminal && sources.scope.kind === "account") {
    const { sources: _sources, scope: _scope, ...local } = ctx;
    sources = sourcesFor(local);
  }
  if (ctx.accountIntervals) {
    // Whitelist public fields; evidence and signed differences stay internal.
    return ctx.accountIntervals({ start: period.start, end }).map(({ start, end, counterDelta, publishedEstimate, ratio }) =>
      ({ start, end, counterDelta, publishedEstimate, ratio })).reverse();
  }
  // Peer rowids do not define a chronology. Only the merged provider can pair them.
  if (sources.projected || (ctx.sources && sources.multipleAccounts)) return [];
  const counters = (alias: string) => sources.scope.kind === "all" ? `counter_snapshots ${alias} INDEXED BY counter_snapshots_ts` : `${sources.counters} ${alias}`;
  const anchors = ctx.db.prepare(`SELECT s.rowid AS id,s.ts,s.credits_used AS credits,s.account_login AS account,
      s.reset_date AS reset,s.entitlement,s.remaining
    FROM ${counters("s")} WHERE s.ts>=? AND s.ts<=?
      AND s.rowid=(SELECT d.rowid FROM ${counters("d")} WHERE d.ts=s.ts
        ORDER BY CASE WHEN ${validSql("d")} THEN 1 ELSE 0 END DESC,d.rowid DESC LIMIT 1)
    ORDER BY s.ts,s.rowid`).all(Math.max(0, period.start - COUNTER_PERIOD_CONTEXT_MS), end) as Anchor[];
  // Include the longest possible monthly period before clipping to the requested range.
  const edges = acceptCounterEdges(anchors.map(row => ({ ts: row.ts, creditsUsed: row.credits, accountLogin: row.account ?? undefined,
    resetDate: row.reset ?? undefined, entitlement: row.entitlement ?? undefined, remaining: row.remaining ?? undefined, raw: {} })));
  const intervals: CounterInterval[] = [];
  for (let i = 1; i < anchors.length; i++) {
    const a = anchors[i - 1]!, b = anchors[i]!;
    if (!edges[i] || a.ts < period.start || b.id <= a.id ||
        (sources.scope.kind === "account" && b.id !== a.id + 1)) continue;
    intervals.push({ start: a.ts, end: b.ts, counterDelta: b.credits - a.credits, publishedEstimate: null, ratio: null });
  }
  // Bound both the JSON input and SQL aggregate output, not one query per pair.
  for (let i = 0; i < intervals.length; i += 200) {
    const spans = intervals.slice(i, i + 200).map((row, key) => [key, row.start, row.end]);
    const rows = ctx.db.prepare(`WITH interval_calls AS MATERIALIZED (
      SELECT json_extract(span.value,'$[0]') AS pair,r.rowid AS callId FROM json_each(?) span
      CROSS JOIN calls r INDEXED BY calls_period_read
      WHERE r.ts>=json_extract(span.value,'$[1]') AND r.ts<json_extract(span.value,'$[2]')),
      counted AS MATERIALIZED (${sources.countedUsageSql("c.rowid IN (SELECT callId FROM interval_calls)",
        "c.rowid AS callId,c.aic,c.price_status,c.run_id,c.is_report,c.source_file")})
      SELECT i.pair,COUNT(*) AS calls,SUM(c.aic) AS publishedEstimate FROM interval_calls i JOIN counted c USING(callId) GROUP BY i.pair`)
      .all(JSON.stringify(spans)) as { pair: number; calls: number; publishedEstimate: number | null }[];
    const measures = new Map(rows.map(row => [row.pair, row]));
    spans.forEach((_, key) => {
      const interval = intervals[i + key]!, measure = measures.get(key);
      // A scoped read cannot infer complete coverage from an empty local selection.
      interval.publishedEstimate = measure ? measure.publishedEstimate : ctx.sources ? null : 0;
      const ratio = interval.publishedEstimate !== null && interval.publishedEstimate > 0 ? interval.counterDelta / interval.publishedEstimate : null;
      interval.ratio = ratio !== null && Number.isFinite(ratio) ? ratio : null;
    });
  }
  return intervals.reverse();
}
