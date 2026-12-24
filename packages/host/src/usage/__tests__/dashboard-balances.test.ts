import { afterEach, expect, it } from "vitest";
import { openDashboardReader } from "../dashboard-reader.js";
import { OVERVIEW_V4_ROUTES } from "../query-overview-v4.js";
import type { OverviewDataV4 } from "../dashboard-v4-contract.js";
import { createDashboardFixture, dashboardBatch, dashboardCall, DASHBOARD_DAY as D, DASHBOARD_MONTH as M } from "./fixtures/dashboard-ledger.js";

const closers: (() => void)[] = [];
afterEach(() => { for (const close of closers.splice(0).reverse()) close(); });

type Balances = { rows: { label: string; used: number | null; allowance: number | null; readAt: number | null; availability: string }[];
  total: number | null; complete: boolean; asOf: number | null };

it("lists each current-period balance and marks a partial sum incomplete", () => {
  const f = createDashboardFixture(false); closers.push(f.close);
  const now = M + 15 * D, old = M + 4 * D, recent = now - 60_000;
  f.ledger.insertCounter({ ts: old - D, accountLogin: "synthetic-a", creditsUsed: 100, entitlement: 1000, resetDate: "2026-11-01", raw: {} });
  f.ledger.insertCounter({ ts: old, accountLogin: "synthetic-a", creditsUsed: 125, entitlement: 1000, resetDate: "2026-11-01", raw: {} });
  f.ledger.insertCounter({ ts: recent, accountLogin: "synthetic-b", creditsUsed: 210, entitlement: 2000, resetDate: "2026-11-01", raw: {} });
  const reader = openDashboardReader(f.file, { instanceId: "fixture", serverBuild: "fixture", now: () => now,
    calibrationMode: () => "auto", accountPolicy: () => ({ agents: [], aliases: new Map() }) })!;
  closers.push(() => reader.close());
  const overview = () => reader.snapshot(ctx => OVERVIEW_V4_ROUTES[0]!.handle(ctx, new URLSearchParams()) as OverviewDataV4 & { balances: Balances });
  let balances = overview().balances;
  expect(balances).toBeDefined();
  expect(balances.rows).toHaveLength(2);
  expect(balances.rows).toEqual(expect.arrayContaining([
    { label: "synthetic-a", used: 125, allowance: 1000, readAt: old, availability: "stale" },
    { label: "synthetic-b", used: 210, allowance: 2000, readAt: recent, availability: "available" },
  ]));
  expect(balances).toMatchObject({ total: 335, complete: true, asOf: old });
  f.ledger.insertCounter({ ts: M - D, accountLogin: "synthetic-c", creditsUsed: 999, entitlement: 5000, resetDate: "2026-10-01", raw: {} });
  balances = overview().balances;
  expect(balances.rows).toContainEqual({ label: "synthetic-c", used: null, allowance: null, readAt: null, availability: "unavailable" });
  expect(balances).toMatchObject({ total: 335, complete: false, asOf: old });
  const account = reader.snapshot(ctx => ctx.accountBalanceOptions!().find(option => option.label === "synthetic-a")!.id);
  const selected = reader.snapshot(ctx => OVERVIEW_V4_ROUTES[0]!.handle(ctx, new URLSearchParams()) as OverviewDataV4, account);
  expect(selected.balances).toBeUndefined();
  expect(selected.pace.counterRead).toEqual({ at: old, old: true });
});

it("uses pi's combined estimate when an older account has no reading this month", () => {
  const f = createDashboardFixture(false); closers.push(f.close);
  const now = M + 3 * D;
  f.ledger.apply(dashboardBatch([dashboardCall("one", { ts: M + D, price: {
    status: "priced", aic: 12, components: { input: 12, output: 0, cacheRead: 0, cacheWrite: 0 },
    rateVersion: "synthetic", tier: "base", confidence: "estimated",
  } })]));
  f.ledger.insertCounter({ ts: M - D, accountLogin: "synthetic-a", creditsUsed: 20, resetDate: "2026-10-01", raw: {} });
  f.ledger.insertCounter({ ts: now - 60_000, accountLogin: "synthetic-b", creditsUsed: 40, resetDate: "2026-11-01", raw: {} });
  const reader = openDashboardReader(f.file, { instanceId: "fixture", serverBuild: "fixture", now: () => now, calibrationMode: () => "off" })!;
  closers.push(() => reader.close());
  const data = reader.snapshot(ctx => OVERVIEW_V4_ROUTES[0]!.handle(ctx, new URLSearchParams()) as OverviewDataV4);
  expect(data.balances).toMatchObject({ total: 40, complete: false });
  expect(data.pace).toMatchObject({ used: 12, usedSource: "pi", counterAvailable: false });
});

it("marks the total incomplete until every enrolled machine has delivered", () => {
  const f = createDashboardFixture(false); closers.push(f.close);
  const now = M + 3 * D;
  for (const [accountLogin, creditsUsed] of [["synthetic-a", 10], ["synthetic-b", 20]] as const)
    f.ledger.insertCounter({ ts: now - 1000, accountLogin, creditsUsed, resetDate: "2026-11-01", raw: {} });
  let sharing = false;
  const reader = openDashboardReader(f.file, { instanceId: "fixture", serverBuild: "fixture", now: () => now, calibrationMode: () => "off",
    accountPolicy: () => ({ agents: sharing ? [{ peer: "missing.invalid", source: "synthetic-source", generation: "synthetic-generation" }] : [], aliases: new Map() }) })!;
  closers.push(() => reader.close());
  const balances = () => reader.snapshot(ctx => (OVERVIEW_V4_ROUTES[0]!.handle(ctx, new URLSearchParams()) as OverviewDataV4).balances);
  expect(balances()).toMatchObject({ total: 30, complete: true });
  sharing = true;
  expect(balances()).toMatchObject({ total: 30, complete: false });
});

it("marks the total incomplete when the account directory reaches its display limit", () => {
  const f = createDashboardFixture(false); closers.push(f.close);
  const now = M + 15 * D;
  for (let i = 0; i < 65; i++) f.ledger.insertCounter({ ts: now - 1000, accountLogin: `synthetic-${String(i).padStart(3, "0")}`,
    creditsUsed: 1, resetDate: "2026-11-01", raw: {} });
  const reader = openDashboardReader(f.file, { instanceId: "fixture", serverBuild: "fixture", now: () => now, calibrationMode: () => "off" })!;
  closers.push(() => reader.close());
  const balances = () => reader.snapshot(ctx => (OVERVIEW_V4_ROUTES[0]!.handle(ctx, new URLSearchParams()) as OverviewDataV4).balances!);
  expect(reader.snapshot(ctx => ctx.accountOptions!())).toHaveLength(64);
  expect(balances()).toMatchObject({ total: 65, complete: true });
  for (let i = 65; i < 512; i++) f.ledger.insertCounter({ ts: now - 1000, accountLogin: `synthetic-${String(i).padStart(3, "0")}`,
    creditsUsed: 1, resetDate: "2026-11-01", raw: {} });
  expect(balances()).toMatchObject({ total: 512, complete: true });
  f.ledger.insertCounter({ ts: now - 1000, accountLogin: "synthetic-512", creditsUsed: 1, resetDate: "2026-11-01", raw: {} });
  expect(balances()).toMatchObject({ total: 512, complete: false });
});

it("does not borrow an earlier balance when the latest reset is invalid", () => {
  const f = createDashboardFixture(false); closers.push(f.close);
  const now = M + 15 * D;
  f.ledger.insertCounter({ ts: now - 120000, accountLogin: "synthetic-a", creditsUsed: 20, resetDate: "2026-11-01", raw: {} });
  f.ledger.insertCounter({ ts: now - 60000, accountLogin: "synthetic-a", creditsUsed: 30, resetDate: "invalid", raw: {} });
  f.ledger.insertCounter({ ts: now - 60000, accountLogin: "synthetic-b", creditsUsed: 0, resetDate: "2026-11-01", raw: {} });
  const reader = openDashboardReader(f.file, { instanceId: "fixture", serverBuild: "fixture", now: () => now, calibrationMode: () => "off" })!;
  closers.push(() => reader.close());
  const data = reader.snapshot(ctx => OVERVIEW_V4_ROUTES[0]!.handle(ctx, new URLSearchParams()) as OverviewDataV4);
  expect(data.balances).toMatchObject({ total: 0, complete: false });
  expect(data.balances!.rows).toContainEqual({ label: "synthetic-a", used: null, allowance: null, readAt: null, availability: "unavailable" });
  expect(data.balances!.rows).toContainEqual({ label: "synthetic-b", used: 0, allowance: null, readAt: now - 60000, availability: "available" });
});
