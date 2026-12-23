import { afterEach, expect, it } from "vitest";
import { createDashboardFixture, dashboardBatch, dashboardCall, DASHBOARD_DAY as D, DASHBOARD_MONTH as M } from "./fixtures/dashboard-ledger.js";
import { captureQueries } from "./fixtures/dashboard-plan.js";
import { openDashboardReader } from "../dashboard-reader.js";
import { queryOverviewV4 } from "../query-overview-v4.js";

const closers: (() => void)[] = [];
afterEach(() => { for (const close of closers.splice(0).reverse()) close(); });

it("indexes selected native transcript ownership without fetching call records", () => {
  const f = createDashboardFixture(false); closers.push(f.close);
  f.ledger.apply(dashboardBatch([
    dashboardCall("parent", { ts: M + D, sessionId: "human" }),
    dashboardCall("child", { ts: M + D, sessionId: "human", runId: "worker", actor: "subagent" }),
  ]));
  const query = `SELECT DISTINCT c.session_id,c.run_id,c.actor FROM calls c
    WHERE c.session_id=? AND c.copied=0 AND c.source_kind='transcript' AND c.selection_shadowed=0`;
  const rows = f.db.prepare(query).all("human");
  expect(rows).toHaveLength(2);
  const columns = f.db.prepare("PRAGMA index_info(calls_owner_read)").all() as { name: string }[];
  expect(columns.map(row => row.name)).toEqual(["session_id", "run_id", "actor"]);
  const plan = f.db.prepare(`EXPLAIN QUERY PLAN ${query}`).all("human") as { detail: string }[];
  expect(plan.some(row => row.detail.includes("INDEX calls_owner_read"))).toBe(true);
  const table = f.db.prepare("SELECT rootpage FROM sqlite_master WHERE name='calls'").get() as { rootpage: number };
  const ops = f.db.prepare(`EXPLAIN ${query}`).all("human") as { opcode: string; p1: number; p2: number }[];
  const cursor = ops.find(op => op.opcode === "OpenRead" && op.p2 === table.rootpage)?.p1;
  expect(cursor).toBeDefined();
  expect(ops.filter(op => op.opcode === "Column" && op.p1 === cursor)).toEqual([]);
});

it("uses the ownership index for both dashboard identity queries", () => {
  const f = createDashboardFixture(false); closers.push(f.close);
  f.ledger.apply(dashboardBatch([
    dashboardCall("parent", { ts: M + D, sessionId: "human" }),
    dashboardCall("child", { ts: M + D, sessionId: "human", runId: "worker", actor: "subagent" }),
  ]));
  const reader = openDashboardReader(f.file, { instanceId: "owner", serverBuild: "fixture", now: () => M + 3 * D, calibrationMode: () => "off" })!;
  closers.push(() => reader.close());
  const result = reader.snapshot(ctx => {
    const { value, queries } = captureQueries({ ...ctx }, () => queryOverviewV4(ctx, {
      range: "custom", from: M, to: M + 3 * D, tz: "UTC", unit: "credits", buckets: [],
    }));
    const ownership = queries.filter(q => q.sql.includes("json_each(?)") && q.sql.includes("source_kind='transcript'") && q.sql.includes("calls c"));
    const index = ctx.db.prepare("SELECT rootpage FROM sqlite_master WHERE name='calls_owner_read'").get() as { rootpage: number };
    const plans = ownership.map(q => {
      const details = ctx.db.prepare(`EXPLAIN QUERY PLAN ${q.sql}`).all(...q.args) as { detail: string }[];
      const ops = ctx.db.prepare(`EXPLAIN ${q.sql}`).all(...q.args) as { opcode: string; p1: number; p2: number; p3: number }[];
      const cursors = ops.filter(op => op.opcode === "OpenRead" && op.p2 === index.rootpage).map(op => op.p1);
      const tables = ops.filter(op => op.opcode === "DeferredSeek" && cursors.includes(op.p1)).map(op => op.p3);
      return { details, cursors, tableReads: ops.filter(op => op.opcode === "Column" && tables.includes(op.p1)) };
    });
    return { value, plans };
  });
  expect(result.value.total.calls).toBe(2);
  expect(result.value.sessions.rows.map(row => row.value.calls)).toEqual([2]);
  expect(result.plans).toHaveLength(2);
  for (const plan of result.plans) {
    expect(plan.details.some(row => row.detail.includes("INDEX calls_owner_read"))).toBe(true);
    expect(plan.cursors.length).toBeGreaterThan(0);
    expect(plan.tableReads).toEqual([]);
  }
});
