import { afterEach, expect, it } from "vitest";
import { openDashboardReader } from "../dashboard-reader.js";
import { OVERVIEW_V4_ROUTES } from "../query-overview-v4.js";
import type { OverviewDataV4 } from "../dashboard-v4-contract.js";
import { callPassQueries, captureQueries } from "./fixtures/dashboard-plan.js";
import { createDashboardFixture, dashboardBatch, dashboardCall, DASHBOARD_DAY as D, DASHBOARD_MONTH as M } from "./fixtures/dashboard-ledger.js";

const closers: (() => void)[] = [];
afterEach(() => { for (const close of closers.splice(0).reverse()) close(); });

it("does not scan calls for an empty payer and leaves legacy calls unattributed", () => {
  const f = createDashboardFixture(false); closers.push(f.close);
  f.ledger.apply(dashboardBatch([
    dashboardCall("priced", { ts: M + D, sessionId: "human" }),
    dashboardCall("unknown-price", { ts: M + 2 * D, sessionId: "human", price: { status: "unpriced", reason: "unknown-model" } }),
  ]));
  f.ledger.insertCounter({ ts: M + D, creditsUsed: 4, accountLogin: "synthetic-a", resetDate: "2026-11-01", raw: {} });
  f.ledger.insertCounter({ ts: M + 2 * D, creditsUsed: 8, accountLogin: "synthetic-b", resetDate: "2026-11-01", raw: {} });
  const reader = openDashboardReader(f.file, { instanceId: "empty", serverBuild: "fixture", now: () => M + 3 * D, calibrationMode: () => "auto",
    accountAliases: new Map([["synthetic-a", "A"], ["synthetic-b", "B"]]) })!;
  closers.push(() => reader.close());
  const accounts = reader.snapshot(ctx => ctx.accountOptions!());
  expect(accounts).toHaveLength(2);
  const overview = OVERVIEW_V4_ROUTES.find(route => route.path === "/api/overview")!;
  const read = (account?: string) => reader.snapshot(ctx => {
    const measured = captureQueries({ ...ctx }, () => overview.handle(ctx, new URLSearchParams("range=month")) as OverviewDataV4);
    return { data: measured.value, passes: callPassQueries(ctx.db, measured.queries), queries: measured.queries };
  }, account);
  const all = read(), unknown = read("unknown"), first = read(accounts[0]!.id), second = read(accounts[1]!.id);
  expect(all.data.total).toMatchObject({ calls: 2, credits: 1, unpricedCalls: 1 });
  expect(unknown.data.total).toEqual(all.data.total);
  for (const payer of [first, second]) {
    expect(payer.data.total).toMatchObject({ calls: 0, credits: null, unpricedCalls: 0 });
    expect(payer.passes).toHaveLength(0);
  }
  expect(all.queries.filter(q => q.sql.includes("lStart") && q.sql.includes("possible_undercount"))).toHaveLength(0);
  f.db.exec(`DELETE FROM history_dirty;
    INSERT INTO account_assignments(occurrence,at,revision,kind,account)
    SELECT occurrence,at,1,'inferred','synthetic-a' FROM call_occurrences WHERE call_id='priced'`);
  const a = accounts.find(row => row.label === "A")!.id;
  const b = accounts.find(row => row.label === "B")!.id;
  const plan = f.db.prepare(`EXPLAIN QUERY PLAN SELECT 1 FROM account_assignments seed
    CROSS JOIN account_history h ON h.occurrence=seed.occurrence
    WHERE seed.kind='inferred' AND seed.account=? LIMIT 1`).all("synthetic-b") as { detail: string }[];
  expect(plan[0]!.detail).toContain("history_assigned_account");
  expect(read(a).data.total).toMatchObject({ calls: 1, credits: 1, unpricedCalls: 0 });
  const stillEmpty = read(b);
  expect(stillEmpty.data.total).toMatchObject({ calls: 0, credits: null, unpricedCalls: 0 });
  expect(stillEmpty.passes).toHaveLength(0);
  expect(read("unknown").data.total).toMatchObject({ calls: 1, credits: null, unpricedCalls: 1 });
});
