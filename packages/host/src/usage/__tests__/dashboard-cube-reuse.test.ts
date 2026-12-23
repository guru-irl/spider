import { afterEach, expect, it } from "vitest";
import { openDashboardReader } from "../dashboard-reader.js";
import { OVERVIEW_V4_ROUTES } from "../query-overview-v4.js";
import { readUsageCube } from "../query-redesign-shared.js";
import type { OverviewDataV4 } from "../dashboard-v4-contract.js";
import { captureQueries } from "./fixtures/dashboard-plan.js";
import { createDashboardFixture, dashboardBatch, dashboardCall, DASHBOARD_DAY as D, DASHBOARD_MONTH as M } from "./fixtures/dashboard-ledger.js";

const closers: (() => void)[] = [];
afterEach(() => { for (const close of closers.splice(0).reverse()) close(); });

it.each(["7d", "month"])("reuses the selected %s period for pace without changing its UTC total", range => {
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
    const reference = readUsageCube(ctx, { range: "custom", from, to: now, tz: "UTC", unit: "credits", buckets: [] }).total.credits;
    const { value, queries } = captureQueries({ ...ctx }, () => OVERVIEW_V4_ROUTES[0]!.handle(ctx,
      new URLSearchParams({ range, tz: "America/Los_Angeles" })) as OverviewDataV4);
    const cubes = queries.filter(q => q.sql.includes("GROUP BY p.bucketKey"));
    const overlapPasses = cubes.flatMap(q => ctx.db.prepare(`EXPLAIN QUERY PLAN ${q.sql}`).all(...q.args) as { detail: string }[])
      .filter(row => row.detail.includes("MATERIALIZE overlap_runs")).length;
    return { reference, value, cubes: cubes.length, overlapPasses };
  });
  expect(result.cubes).toBe(2);
  expect(result.overlapPasses).toBe(0);
  if (range === "7d") expect(result.value.pace.ratePerDay).toBe(result.reference! / 7);
  else expect(result.value.pace.used).toBe(result.reference);
});
