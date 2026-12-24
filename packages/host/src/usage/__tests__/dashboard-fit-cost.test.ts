import { afterEach, expect, it } from "vitest";
import { openDashboardReader } from "../dashboard-reader.js";
import { OVERVIEW_V4_ROUTES } from "../query-overview-v4.js";
import type { OverviewDataV4 } from "../dashboard-v4-contract.js";
import { captureQueries } from "./fixtures/dashboard-plan.js";
import { createDashboardFixture, dashboardBatch, dashboardCall, DASHBOARD_DAY as D, DASHBOARD_MONTH as M } from "./fixtures/dashboard-ledger.js";

const closers: (() => void)[] = [];
afterEach(() => { for (const close of closers.splice(0).reverse()) close(); });

it("uses counter readings without a per-call fit for all, unknown, and empty payers", () => {
  const f = createDashboardFixture(false); closers.push(f.close);
  f.ledger.apply(dashboardBatch([
    dashboardCall("priced", { ts: M + D, sessionId: "human" }),
    dashboardCall("unpriced", { ts: M + 2 * D, sessionId: "human", price: { status: "unpriced", reason: "unknown-model" } }),
  ]));
  for (const [ts, accountLogin, creditsUsed] of [
    [M + D / 2, "synthetic-a", 10], [M + 2.5 * D, "synthetic-a", 30], [M + 2.75 * D, "synthetic-b", 7],
  ] as const) f.ledger.insertCounter({ ts, accountLogin, creditsUsed, resetDate: "2026-11-01", raw: {} });
  const reader = openDashboardReader(f.file, { instanceId: "fit-cost", serverBuild: "fixture", now: () => M + 3 * D,
    calibrationMode: () => "auto", accountAliases: new Map([["synthetic-a", "A"], ["synthetic-b", "B"]]) })!;
  closers.push(() => reader.close());
  const accounts = reader.snapshot(ctx => ctx.accountOptions!());
  const id = (label: string) => accounts.find(row => row.label === label)!.id;
  const overview = OVERVIEW_V4_ROUTES.find(route => route.path === "/api/overview")!;
  const read = (account?: string) => reader.snapshot(ctx => captureQueries({ ...ctx }, () => overview.handle(ctx, new URLSearchParams("range=month")) as OverviewDataV4), account);
  const [all, unknown, a, b] = [undefined, "unknown", id("A"), id("B")].map(read);
  expect(all!.value.total).toMatchObject({ calls: 2, credits: 1, unpricedCalls: 1 });
  expect(unknown!.value.total.calls).toBe(all!.value.total.calls);
  expect(unknown!.value.total.unpricedCalls).toBe(all!.value.total.unpricedCalls);
  expect(unknown!.value.total.tokens).toEqual(all!.value.total.tokens);
  expect(Math.abs(unknown!.value.total.credits! - all!.value.total.credits!)).toBeLessThanOrEqual(0.000001);
  expect(a!.value.total.calls).toBe(0);
  expect(b!.value.total.calls).toBe(0);
  for (const result of [all!, unknown!, a!, b!]) {
    expect(result.queries.filter(q => q.sql.includes("LEFT JOIN call_occurrences") && q.sql.includes("possible_undercount"))).toHaveLength(0);
    expect(result.queries.filter(q => /GROUP BY[\s\S]*c\.id/.test(q.sql))).toHaveLength(0);
  }
  expect(a!.value.pace).toMatchObject({ rateSource: "counter", ratePerDay: 10 });
});
