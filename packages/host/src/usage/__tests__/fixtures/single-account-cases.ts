import { dashboardBatch, dashboardCall, DASHBOARD_DAY as D, DASHBOARD_MONTH as M, type DashboardFixture } from "./dashboard-ledger.js";

type Reading = readonly [number, number, string | undefined, string | undefined];
type CorrectionCase = { name: string; readings: readonly Reading[]; now: number; thirty: number; month: number };
const login = "synthetic-a", current = "2026-11-01", previous = "2026-10-01";
const base: Reading[] = [[M + D, 1000, login, current], [M + 2 * D, 1150, login, current], [M + 3 * D, 1300, login, current]];
const prior: Reading[] = [[M - 12 * D, 500, login, previous], [M - 11 * D, 650, login, previous], [M - 10 * D, 800, login, previous]];
const older: Reading[] = [[M - 40 * D, 100, login, "2026-09-01"], [M - 39 * D, 250, login, "2026-09-01"], [M - 38 * D, 400, login, "2026-09-01"]];
const now = M + 3 * D + 1000, stale = now + 3 * 60 * 60 * 1000;

// Expected totals were measured independently on main with the same readings and calls.
export const correctionCases: readonly CorrectionCase[] = [
  { name: "fresh, one period", readings: base, now, thirty: 600, month: 300 },
  { name: "fresh, two periods", readings: [...prior, ...base], now, thirty: 900, month: 600 },
  { name: "fresh, three periods", readings: [...older, ...prior, ...base], now, thirty: 900, month: 600 },
  { name: "three hours stale, one period", readings: base, now: stale, thirty: 600, month: 300 },
  { name: "three hours stale, two periods", readings: [...prior, ...base], now: stale, thirty: 900, month: 600 },
  { name: "newest reading without login", readings: [...prior, ...base, [M + 3 * D + 500, 1301, undefined, current]], now, thirty: 900, month: 600 },
  { name: "earlier reading without login or reset", readings: [...prior, base[0]!, [M + 1.5 * D, 1070, undefined, undefined], base[1]!, base[2]!], now, thirty: 900, month: 600 },
  { name: "old reset three minutes after rollover", readings: [...prior, [M + 3 * 60_000, 5000, login, previous], ...base], now, thirty: 900, month: 600 },
];

export function seedCorrectionCase(f: DashboardFixture, scenario: CorrectionCase): void {
  f.db.exec("DELETE FROM calls; DELETE FROM counter_snapshots; DELETE FROM account_assignments; DELETE FROM history_dirty");
  const call = (id: string, ts: number) => dashboardCall(id, { ts, price: {
    status: "priced", aic: 300, components: { input: 300, cacheRead: 0, cacheWrite: 0, output: 0 },
    rateVersion: "synthetic", tier: "base", confidence: "estimated",
  } });
  f.ledger.apply(dashboardBatch([call("older", M - 39.5 * D), call("prior-one", M - 11.5 * D),
    call("prior-two", M - 10.5 * D), call("one", M + D + 1), call("two", M + 2 * D + 1)]));
  for (const [ts, creditsUsed, accountLogin, resetDate] of scenario.readings) {
    f.ledger.insertCounter({ ts, creditsUsed, accountLogin, resetDate, raw: {} });
  }
  f.db.exec(`DELETE FROM history_dirty;
    INSERT INTO account_assignments(occurrence,at,revision,kind,account,left_id,right_id)
    SELECT occurrence,at,1,'inferred','synthetic-a','left','right' FROM call_occurrences`);
}
