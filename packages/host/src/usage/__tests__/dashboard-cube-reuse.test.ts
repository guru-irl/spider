import { afterEach, expect, it } from "vitest";
import { openDashboardReader } from "../dashboard-reader.js";
import { OVERVIEW_V4_ROUTES } from "../query-overview-v4.js";
import { readUsageCube } from "../query-redesign-shared.js";
import type { OverviewDataV4 } from "../dashboard-v4-contract.js";
import { captureQueries } from "./fixtures/dashboard-plan.js";
import { createDashboardFixture, dashboardBatch, dashboardCall, DASHBOARD_DAY as D, DASHBOARD_MONTH as M } from "./fixtures/dashboard-ledger.js";

const closers: (() => void)[] = [];
afterEach(() => { for (const close of closers.splice(0).reverse()) close(); });

it.each(["7d", "month"])("reuses the selected %s period for published-price pace", range => {
  const f = createDashboardFixture(false); closers.push(f.close);
  const now = M + 15 * D + 13 * 3600000;
  const prices = [0.1, 0.2, 0.3, 0.07, 0.05, 0.02];
  f.ledger.apply(dashboardBatch(prices.map((aic, i) => dashboardCall(`call-${5 - i}`, {
    ts: now - 5 * D + i * 7 * 3600000, sessionId: `human-${i % 2}`,
    price: { status: "priced", aic, components: { input: aic, cacheRead: 0, cacheWrite: 0, output: 0 },
      rateVersion: "synthetic", tier: "base", confidence: "estimated" },
  }))));
  f.ledger.insertCounter({ ts: M + D, creditsUsed: 1, accountLogin: "synthetic-a", resetDate: "2026-11-01", raw: {} });
  f.ledger.insertCounter({ ts: M + 2 * D, creditsUsed: 2, accountLogin: "synthetic-b", resetDate: "2026-11-01", raw: {} });
  const reader = openDashboardReader(f.file, { instanceId: "reuse", serverBuild: "fixture", now: () => now, calibrationMode: () => "auto" })!;
  closers.push(() => reader.close());
  const result = reader.snapshot(ctx => {
    const from = range === "7d" ? now - 7 * D : M;
    const reference = readUsageCube(ctx, { range: "custom", from, to: now, tz: "UTC", unit: "credits", buckets: [] }).total;
    const { value, queries } = captureQueries({ ...ctx }, () => OVERVIEW_V4_ROUTES[0]!.handle(ctx,
      new URLSearchParams({ range, tz: "America/Los_Angeles" })) as OverviewDataV4);
    const cubes = queries.filter(q => q.sql.includes("GROUP BY p.bucketKey"));
    const plans = cubes.map(q => ctx.db.prepare(`EXPLAIN QUERY PLAN ${q.sql}`).all(...q.args) as { detail: string }[]);
    const overlapPasses = plans.flat().filter(row => row.detail.includes("MATERIALIZE overlap_runs")).length;
    return { reference, value, cubes: cubes.length, overlapPasses, plans,
      totals: queries.filter(q => q.sql.includes("GROUP BY endpoint")).length };
  });
  expect(result.cubes).toBe(1);
  expect(result.totals).toBe(1);
  expect(result.overlapPasses).toBe(0);
  for (const plan of result.plans) {
    expect(plan.some(row => row.detail === "MATERIALIZE counted")).toBe(false);
    expect(plan.some(row => /SEARCH c USING (?:COVERING )?INDEX calls_period_read \(ts>\? AND ts<\?\)/.test(row.detail))).toBe(true);
  }
  expect(result.value.total.calls).toBe(result.reference.calls);
  expect(result.value.total.unpricedCalls).toBe(result.reference.unpricedCalls);
  expect(result.value.total.tokens).toEqual(result.reference.tokens);
  expect(Math.abs(result.value.total.credits! - result.reference.credits!)).toBeLessThanOrEqual(0.000001);
  const actual = range === "7d" ? result.value.pace.ratePerDay! : result.value.pace.used!;
  const expected = range === "7d" ? result.reference.credits! / 7 : result.reference.credits!;
  expect(Math.abs(actual - expected)).toBeLessThanOrEqual(0.000001);
});
