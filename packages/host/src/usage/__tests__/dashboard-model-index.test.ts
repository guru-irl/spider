import { afterEach, expect, it } from "vitest";
import { openDashboardReader } from "../dashboard-reader.js";
import { modelStyles } from "../query-redesign-shared.js";
import { captureQueries } from "./fixtures/dashboard-plan.js";
import { createDashboardFixture, dashboardBatch, dashboardCall, DASHBOARD_DAY as D, DASHBOARD_MONTH as M } from "./fixtures/dashboard-ledger.js";

const closers: (() => void)[] = [];
afterEach(() => { for (const close of closers.splice(0).reverse()) close(); });

it("ranks models from the covering index without reading call records", () => {
  const f = createDashboardFixture(false); closers.push(f.close);
  f.ledger.apply(dashboardBatch([
    dashboardCall("a", { ts: M + D, model: "model-a" }),
    dashboardCall("b", { ts: M + 2 * D, model: "model-b" }),
  ]));
  const reader = openDashboardReader(f.file, { instanceId: "model", serverBuild: "fixture", now: () => M + 3 * D, calibrationMode: () => "off" })!;
  closers.push(() => reader.close());
  const result = reader.snapshot(ctx => {
    const { value, queries } = captureQueries({ ...ctx }, () => modelStyles(ctx));
    const ranking = queries.filter(q => q.sql.includes("calls_provider_model_ts"));
    const index = ctx.db.prepare("SELECT rootpage FROM sqlite_master WHERE name='calls_provider_model_ts'").get() as { rootpage: number };
    const plans = ranking.map(q => {
      const details = ctx.db.prepare(`EXPLAIN QUERY PLAN ${q.sql}`).all(...q.args) as { detail: string }[];
      const ops = ctx.db.prepare(`EXPLAIN ${q.sql}`).all(...q.args) as { opcode: string; p1: number; p2: number; p3: number }[];
      const cursors = ops.filter(op => op.opcode === "OpenRead" && op.p2 === index.rootpage).map(op => op.p1);
      const tables = ops.filter(op => op.opcode === "DeferredSeek" && cursors.includes(op.p1)).map(op => op.p3);
      return { details, cursors, tableReads: ops.filter(op => op.opcode === "Column" && tables.includes(op.p1)) };
    });
    return { value, plans };
  });
  expect(result.value.size).toBe(2);
  expect(result.plans).toHaveLength(1);
  expect(result.plans[0]!.details.some(row => row.detail.includes("INDEX calls_provider_model_ts"))).toBe(true);
  expect(result.plans[0]!.cursors.length).toBeGreaterThan(0);
  expect(result.plans[0]!.tableReads).toEqual([]);
});
