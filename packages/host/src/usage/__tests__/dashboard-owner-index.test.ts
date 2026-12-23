import { afterEach, expect, it } from "vitest";
import { createDashboardFixture, dashboardBatch, dashboardCall, DASHBOARD_DAY as D, DASHBOARD_MONTH as M } from "./fixtures/dashboard-ledger.js";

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
