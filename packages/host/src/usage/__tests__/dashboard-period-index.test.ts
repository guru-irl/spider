import { afterEach, expect, it } from "vitest";
import { openDashboardReader } from "../dashboard-reader.js";
import { readUsageCube } from "../query-redesign-shared.js";
import { captureQueries } from "./fixtures/dashboard-plan.js";
import { createDashboardFixture, dashboardBatch, dashboardCall, DASHBOARD_DAY as D, DASHBOARD_MONTH as M } from "./fixtures/dashboard-ledger.js";

const closers: (() => void)[] = [];
afterEach(() => { for (const close of closers.splice(0).reverse()) close(); });

it("reads the selected period cube without fetching individual call records", () => {
  const f = createDashboardFixture(false); closers.push(f.close);
  f.ledger.apply(dashboardBatch([
    dashboardCall("a", { ts: M + D, model: "model-a" }),
    dashboardCall("b", { ts: M + 2 * D, model: "model-b", price: { status: "unpriced", reason: "unknown-model" } }),
  ]));
  const reader = openDashboardReader(f.file, { instanceId: "period", serverBuild: "fixture", now: () => M + 3 * D, calibrationMode: () => "off" })!;
  closers.push(() => reader.close());
  const result = reader.snapshot(ctx => {
    const { value, queries } = captureQueries({ ...ctx }, () => readUsageCube(ctx, {
      range: "custom", from: M, to: M + 3 * D, tz: "UTC", unit: "credits", buckets: [],
    }));
    const cube = queries.filter(q => q.sql.includes("GROUP BY p.bucketKey"));
    const index = ctx.db.prepare("SELECT rootpage FROM sqlite_master WHERE name='calls_period_read'").get() as { rootpage: number };
    const plans = cube.map(q => {
      const details = ctx.db.prepare(`EXPLAIN QUERY PLAN ${q.sql}`).all(...q.args) as { detail: string }[];
      const ops = ctx.db.prepare(`EXPLAIN ${q.sql}`).all(...q.args) as { opcode: string; p1: number; p2: number; p3: number }[];
      const cursors = ops.filter(op => op.opcode === "OpenRead" && op.p2 === index.rootpage).map(op => op.p1);
      const tables = ops.filter(op => op.opcode === "DeferredSeek" && cursors.includes(op.p1)).map(op => op.p3);
      return { details, cursors, tableReads: ops.filter(op => op.opcode === "Column" && tables.includes(op.p1)) };
    });
    return { value, plans };
  });
  expect(result.value.total).toMatchObject({ calls: 2, credits: 1, unpricedCalls: 1 });
  expect(result.plans).toHaveLength(1);
  expect(result.plans[0]!.details.some(row => row.detail.includes("INDEX calls_period_read (ts>? AND ts<?)"))).toBe(true);
  expect(result.plans[0]!.cursors.length).toBeGreaterThan(0);
  expect(result.plans[0]!.tableReads).toEqual([]);
});
