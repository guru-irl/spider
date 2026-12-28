import { afterEach, expect, it } from "vitest";
import { openDashboardReader } from "../dashboard-reader.js";
import { terminalBinding } from "../terminal-binding.js";
import { OVERVIEW_V4_ROUTES } from "../query-overview-v4.js";
import { CALIBRATION_V4_ROUTES } from "../query-calibration.js";
import type { CalibrationData, OverviewDataV4 } from "../dashboard-v4-contract.js";
import { createDashboardFixture, dashboardBatch, dashboardCall, DASHBOARD_DAY as D, DASHBOARD_MONTH as M } from "./fixtures/dashboard-ledger.js";
import { correctionCases, seedCorrectionCase } from "./fixtures/single-account-cases.js";

const closers: (() => void)[] = [];
afterEach(() => { for (const close of closers.splice(0).reverse()) close(); });

it.each(correctionCases)("keeps main's correction for $name", scenario => {
  const f = createDashboardFixture(false); closers.push(f.close);
  seedCorrectionCase(f, scenario);
  const reader = openDashboardReader(f.file, { instanceId: "fixture", serverBuild: "fixture", now: () => scenario.now,
    calibrationMode: () => "auto" })!;
  closers.push(() => reader.close());
  const overview = (account?: string) => reader.snapshot(ctx => OVERVIEW_V4_ROUTES[0]!.handle(ctx, new URLSearchParams("range=30d")) as OverviewDataV4, account);
  const account = reader.snapshot(ctx => ctx.accountOptions!()[0]!.id);
  expect.soft(overview().total.credits).toBe(scenario.thirty);
  expect(overview(account).total.credits).toBe(scenario.thirty);
});

it.each(["auto", "off"] as const)("shows the sole account the same counter evidence as All with correction %s", mode => {
  const f = createDashboardFixture(false); closers.push(f.close);
  const scenario = correctionCases[0]!; seedCorrectionCase(f, scenario);
  const reader = openDashboardReader(f.file, { instanceId: "fixture", serverBuild: "fixture", now: () => scenario.now,
    calibrationMode: () => mode })!;
  closers.push(() => reader.close());
  const calibration = (account?: string) => reader.snapshot(ctx => CALIBRATION_V4_ROUTES.find(r => r.path === "/api/calibration")!
    .handle(ctx, new URLSearchParams()) as CalibrationData, account);
  const account = reader.snapshot(ctx => ctx.accountOptions!()[0]!.id);
  const all = calibration();
  expect(all.correction.coveredHours).toBeGreaterThan(0);
  expect(all.correction.factor === null).toBe(mode === "off");
  expect(all.intervals.some(row => row.ratio !== null)).toBe(true);
  const same = () => {
    const selected = calibration(account);
    expect(selected.intervals).toEqual(all.intervals);
    expect(selected.correction).toEqual(all.correction);
    expect(selected.gaps.daysWithoutCounter).toEqual(all.gaps.daysWithoutCounter);
  };
  same();
  // An unassigned call still used the only account, so the ratio must not grow.
  f.db.exec("DELETE FROM account_assignments WHERE occurrence=(SELECT occurrence FROM call_occurrences WHERE call_id='two')");
  same();
  f.ledger.insertCounter({ ts: scenario.now, creditsUsed: 2, accountLogin: "synthetic-b", resetDate: "2026-11-01", raw: {} });
  expect(calibration(account).intervals).toEqual([]);
});

it("stops correcting either account when a second login appears", () => {
  const f = createDashboardFixture(false); closers.push(f.close);
  const scenario = correctionCases[0]!; seedCorrectionCase(f, scenario);
  f.db.exec("UPDATE calls SET actor='aux',aux_purpose='ledger-report' WHERE id IN ('one','two')");
  const reader = openDashboardReader(f.file, { instanceId: "fixture", serverBuild: "fixture", now: () => scenario.now,
    calibrationMode: () => "auto" })!;
  closers.push(() => reader.close());
  const overview = (account?: string) => reader.snapshot(ctx => OVERVIEW_V4_ROUTES[0]!.handle(ctx, new URLSearchParams("range=30d")) as OverviewDataV4, account);
  const first = reader.snapshot(ctx => ctx.accountOptions!()[0]!.id);
  expect(overview().total.credits).toBe(600);
  expect(overview(first).total.credits).toBe(600);
  f.ledger.insertCounter({ ts: scenario.now, creditsUsed: 2, accountLogin: "synthetic-b", resetDate: "2026-11-01", raw: {} });
  f.db.exec("UPDATE account_assignments SET account='synthetic-b' WHERE occurrence=(SELECT occurrence FROM call_occurrences WHERE call_id='two')");
  const second = reader.snapshot(ctx => ctx.accountBalanceOptions!().find(row => row.label === "synthetic-b")!.id);
  expect(overview().total.credits).toBe(1200);
  expect(overview(first).total.credits).toBe(900);
  expect(overview(second).total.credits).toBe(300);
  expect(overview().background?.find(row => row.purpose === "status")?.value).toMatchObject({ calls: 2, credits: 600 });
  expect(overview(first).background?.find(row => row.purpose === "status")?.value).toMatchObject({ calls: 1, credits: 300 });
  expect(overview(second).background?.find(row => row.purpose === "status")?.value).toMatchObject({ calls: 1, credits: 300 });
  f.db.exec("DELETE FROM account_assignments WHERE occurrence=(SELECT occurrence FROM call_occurrences WHERE call_id='two')");
  expect(overview(second).background).toBeUndefined();
  expect(overview().background?.find(row => row.purpose === "status")?.value.calls).toBe(2);
});

it("counts normalized login spellings once, then disables correction for an active peer", () => {
  const f = createDashboardFixture(false); closers.push(f.close);
  const scenario = correctionCases[0]!; seedCorrectionCase(f, scenario);
  const reader = openDashboardReader(f.file, { instanceId: "fixture", serverBuild: "fixture", now: () => scenario.now,
    calibrationMode: () => "auto" })!;
  closers.push(() => reader.close());
  const overview = (account?: string) => reader.snapshot(ctx => OVERVIEW_V4_ROUTES[0]!.handle(ctx, new URLSearchParams("range=30d")) as OverviewDataV4, account);
  const account = reader.snapshot(ctx => ctx.accountOptions!()[0]!.id);
  // Keep the fit anchors intact while adding an equivalent historical login.
  f.ledger.insertCounter({ ts: M - 5 * D, creditsUsed: 20, accountLogin: "  SYNTHETIC-A  ", resetDate: "2026-10-01", raw: {} });
  expect(overview().total.credits).toBe(600);
  expect(overview(account).total.credits).toBe(600);
  f.db.exec(`INSERT INTO usage_import_peer(peer,source,generation,enrollment,request_id,request,stage,active,through,highest,last_success)
    VALUES ('peer.invalid','foreign','first','enrolled','request','{}','next','image',1,1,1)`);
  expect(overview().total.credits).toBe(1200);
  expect(overview(account).total.credits).toBe(1200);
});

it("keeps the previous budget, warning and correction for a single local login with policy", () => {
  const f = createDashboardFixture(false); closers.push(f.close);
  let now = M + 3 * D + 1000;
  const call = (id: string, ts: number) => dashboardCall(id, { ts, price: {
    status: "priced", aic: 300, components: { input: 300, cacheRead: 0, cacheWrite: 0, output: 0 },
    rateVersion: "synthetic", tier: "base", confidence: "estimated",
  } });
  f.ledger.apply(dashboardBatch([call("one", M + D + 1), call("two", M + 2 * D + 1)]));
  f.ledger.insertCounter({ ts: M - 5 * D, creditsUsed: 20, accountLogin: "synthetic-a", resetDate: "2026-10-01", raw: {} });
  for (const [ts, creditsUsed] of [[M + D, 1000], [M + 2 * D, 1150], [M + 3 * D, 1300]]) {
    f.ledger.insertCounter({ ts: ts!, creditsUsed: creditsUsed!, accountLogin: "synthetic-a", resetDate: "2026-11-01", raw: {} });
  }
  const reader = openDashboardReader(f.file, { instanceId: "fixture", serverBuild: "fixture", now: () => now,
    calibrationMode: () => "auto", monthlyBudget: () => 1200, accountPolicy: () => ({ agents: [], aliases: new Map() }) })!;
  closers.push(() => reader.close());
  const overview = () => reader.snapshot(ctx => OVERVIEW_V4_ROUTES[0]!.handle(ctx, new URLSearchParams("range=month")) as OverviewDataV4);
  const correction = () => reader.snapshot(ctx => CALIBRATION_V4_ROUTES.find(r => r.path === "/api/calibration")!.handle(ctx, new URLSearchParams()) as CalibrationData);
  expect(overview()).toMatchObject({ total: { credits: 300 }, pace: { used: 1300, budget: 1200, overBudget: true, rateSource: "counter" } });
  expect(correction().correction.factor).toBe(0.5);
  const option = reader.snapshot(ctx => ctx.accountOptions!()[0]!);
  expect(option.local).toBe(true);
  const account = option.id;
  const selected = reader.snapshot(ctx => OVERVIEW_V4_ROUTES[0]!.handle(ctx, new URLSearchParams("range=month")) as OverviewDataV4, account);
  expect(selected.total.calls).toBe(0);
  f.db.exec(`DELETE FROM history_dirty;
    INSERT INTO account_assignments(occurrence,at,revision,kind,account,left_id,right_id)
    SELECT occurrence,at,1,'inferred','synthetic-a','left','right' FROM call_occurrences`);
  expect(reader.snapshot(ctx => OVERVIEW_V4_ROUTES[0]!.handle(ctx, new URLSearchParams("range=month")) as OverviewDataV4, account).total.credits).toBe(300);
  expect(selected.pace).toMatchObject({ used: 1300, rateSource: "counter", ratePerDay: 150 });
  expect(selected.pace.projected).not.toBeNull();
  expect(selected.showUnknownAccountHint).toBe(true);
  expect(overview().showUnknownAccountHint).toBeFalsy();
  f.ledger.insertCounter({ ts: now, creditsUsed: 2, accountLogin: "synthetic-b", resetDate: "2026-11-01", raw: {} });
  expect(overview()).toMatchObject({ total: { credits: 600 }, pace: { budget: null } });
  expect(correction().correction.factor).toBeNull();
  const switched = reader.snapshot(ctx => ({ options: ctx.accountOptions!(), names: ctx.accountBalanceOptions!() }));
  const b = switched.names.find(row => row.label === "synthetic-b")!.id;
  expect(switched.options.find(row => row.id === account)!.local).toBeUndefined();
  expect(switched.options.find(row => row.id === b)!.local).toBe(true);
  now += 3 * 60 * 60 * 1000;
  expect(reader.snapshot(ctx => ctx.accountOptions!().some(row => row.local))).toBe(false);
});

it.each([undefined, "", "   "])("keeps the budget after an earlier anonymous reading (%s)", login => {
  const f = createDashboardFixture(false); closers.push(f.close);
  const now = M + 3 * D + 1000;
  f.ledger.insertCounter({ ts: M + D, creditsUsed: 10, accountLogin: "synthetic-a", resetDate: "2026-11-01", raw: {} });
  f.ledger.insertCounter({ ts: M + 2 * D, creditsUsed: 20, accountLogin: login, resetDate: "2026-11-01", raw: {} });
  f.ledger.insertCounter({ ts: M + 3 * D, creditsUsed: 30, accountLogin: "synthetic-a", resetDate: "2026-11-01", raw: {} });
  const reader = openDashboardReader(f.file, { instanceId: "fixture", serverBuild: "fixture", now: () => now,
    calibrationMode: () => "off", monthlyBudget: () => 25 })!;
  closers.push(() => reader.close());
  const overview = (account?: string) => reader.snapshot(ctx => OVERVIEW_V4_ROUTES[0]!.handle(ctx, new URLSearchParams()) as OverviewDataV4, account);
  const account = reader.snapshot(ctx => ctx.accountOptions!()[0]!.id);
  expect(terminalBinding(f.db, now).budgetBound).toBe(true);
  expect(overview().pace).toMatchObject({ budget: 25, overBudget: true });
  expect(overview(account).pace).toMatchObject({ budget: 25, overBudget: true });
});

it("signals the budget hint for zero or one login, not a mixed All view", () => {
  const f = createDashboardFixture(false); closers.push(f.close);
  const reader = openDashboardReader(f.file, { instanceId: "fixture", serverBuild: "fixture", now: () => M + 2 * D,
    calibrationMode: () => "off", accountPolicy: () => ({ agents: [], aliases: new Map([["synthetic-a", "First"], ["synthetic-b", "Second"]]) }) })!;
  closers.push(() => reader.close());
  const overview = () => reader.snapshot(ctx => OVERVIEW_V4_ROUTES[0]!.handle(ctx, new URLSearchParams()) as OverviewDataV4 & { showBudgetHint?: boolean });
  expect(overview().showBudgetHint).toBe(true);
  f.ledger.insertCounter({ ts: M + D, creditsUsed: 3, accountLogin: "synthetic-a", resetDate: "2026-11-01", raw: {} });
  expect(overview().showBudgetHint).toBe(true);
  f.ledger.insertCounter({ ts: M + 2 * D, creditsUsed: 4, accountLogin: "synthetic-b", resetDate: "2026-11-01", raw: {} });
  expect(overview().showBudgetHint).toBe(false);
});
