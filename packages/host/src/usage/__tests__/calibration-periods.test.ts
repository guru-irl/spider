import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { openDashboardReader } from "../dashboard-reader.js";

import type { CalibrationService, DashboardReader, DashboardQueryContext } from "../dashboard-contract.js";
import { createDashboardFixture, dashboardBatch, dashboardCall, DASHBOARD_DAY as DAY, DASHBOARD_MONTH as START, type DashboardFixture } from "./fixtures/dashboard-ledger.js";

// Reviewer hand-calculated scenarios. Expected numbers are worked out by hand in the review file.
let f: DashboardFixture, reader: DashboardReader, service: CalibrationService, ctx: DashboardQueryContext;
const A = START + 10 * DAY;
const reopen = () => {
  reader?.close();
  reader = openDashboardReader(f.file, { instanceId: "rv", now: () => A + DAY, calibrationMode: () => "auto", serverBuild: "rv" })!;
  ctx = reader.snapshot(c => c); service = ctx.calibration;
};
beforeEach(() => { f = createDashboardFixture(false); reopen(); });
afterEach(() => { reader.close(); f.close(); });
const priced = (id: string, ts: number, aic: number) => dashboardCall(id, { ts, price: { status: "priced", aic, components: { input: aic, cacheRead: 0, cacheWrite: 0, output: 0 }, rateVersion: "rv", tier: "rv", confidence: "estimated" } });
const counter = (ts: number, creditsUsed: number, resetDate = "R1") => f.ledger.insertCounter({ ts, creditsUsed, accountLogin: "acct", resetDate, raw: {} });

// R4: M3 call range with sparse, gapped and non-contiguous anchors. Hand values in the review file.
it("R4 sparse/gapped snapshots: no dropped intervals, no double counting", () => {
  const B = A + 30 * DAY;
  f.ledger.apply(dashboardBatch([
    priced("pre-window", A - 6.5 * DAY, 7000), priced("p1", A - 5.5 * DAY, 100), priced("rejected", A - 3 * DAY, 300),
    priced("p3", A - 0.5 * DAY, 400), priced("at-A", A, 100),
    priced("b-out", B - 7.5 * DAY, 5000), priced("b-pre", B - 3 * DAY, 9000), priced("b1", B - DAY, 600),
  ]));
  counter(A - 10 * DAY, 0); counter(A - 6 * DAY, 100); counter(A - 5 * DAY, 200); counter(A - DAY, 150); counter(A, 450); counter(A + DAY, 500);
  counter(B - 8 * DAY, 1000); counter(B - 2 * DAY, 1100); counter(B, 1400);
  const exp = {
    a: { status: "uncalibrated", coveredHours: 24, counterDelta: 100, computedAic: 100, factor: null },
    ad: { status: "uncalibrated", coveredHours: 48, counterDelta: 150, computedAic: 200, factor: null },
    b: { status: "calibrated", coveredHours: 48, counterDelta: 300, computedAic: 600, factor: 0.5 },
  };
  const spy = vi.spyOn(ctx.db, "prepare");
  const many = service.atMany([A, A + DAY, B, A], "auto");
  const nonContig = spy.mock.calls.some(([sql]) => sql.includes("json_each(?) span"));
  spy.mockRestore();
  expect(nonContig).toBe(true);
  expect(many[0]).toMatchObject(exp.a); expect(many[1]).toMatchObject(exp.ad); expect(many[2]).toMatchObject(exp.b); expect(many[3]).toMatchObject(exp.a);
  reopen();
  expect(service.at(B, "auto")).toMatchObject(exp.b);
  reopen();
  expect(service.at(A + DAY, "auto")).toMatchObject(exp.ad);
  reopen();
  expect(service.atMany([B, A], "auto")).toMatchObject([exp.b, exp.a]);
});
