import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDeferredDashboardFit as createDashboardFit, type DashboardFitInput } from "./account-fit.js";
import { DASHBOARD_ROUTES } from "./api-routes.js";
import { OVERVIEW_V4_ROUTES } from "./query-overview-v4.js";
import { splitCharges } from "./query-redesign-shared.js";
import type { OverviewDataV4 } from "./dashboard-v4-contract.js";
import { databaseRows } from "./account-fit-db.js";
import { maintainUsageExport } from "./usage-export-writer.js";
import { readUsagePage } from "./usage-export.js";
import { applyUsagePage, prepareUsageRequest, type UsagePeer } from "./usage-import.js";
import { maintainUsageProjection, usageProjectionState } from "./usage-projection.js";
import { priceCall } from "./price.js";
import { CounterPoller } from "./counter.js";
import { createLiveEntryRecorder } from "./account-evidence.js";
import { reconcileHistory } from "./account-history.js";
import type { ChargeKey, DashboardSources } from "./account-scope.js";
import type { DashboardQueryContext, DashboardReader, Period } from "./dashboard-contract.js";
import { openDashboardReader } from "./dashboard-reader.js";
import { createDashboardFixture, dashboardBatch, dashboardCall, DASHBOARD_DAY as day } from "./__tests__/fixtures/dashboard-ledger.js";

vi.mock("./credential.js", () => ({ readCopilotOAuthToken: () => "fixture" }));

const start = Date.UTC(2026, 9, 3), end = start + day, ts = start + day / 2;
const reset = "2026-11-01", next = Date.parse(reset) + day;
const full = (_key: ChargeKey, period: Period) => [period];
let f: ReturnType<typeof createDashboardFixture>, reader: DashboardReader, now: number;
let a: ChargeKey, b: ChargeKey, later: ChargeKey;
function reconcile(limit = 100) {
  const collector = f.db.prepare("SELECT collector FROM usage_source").pluck().get() as string;
  reconcileHistory(f.db, collector, limit);
}
function seed(id: string, login: string, at: number, sequence: number, delta: number, resetDate = reset) {
  const time = at + day / 2;
  f.ledger.apply(dashboardBatch([dashboardCall(id, { ts: time, requestStartedAt: time - 5, assistantEntry: true,
    provider: "github-copilot", responseId: id })]));
  f.db.prepare("UPDATE calls SET aic=500 WHERE id=?").run(id);
  f.db.prepare("UPDATE call_occurrences SET uncertainty_ms=1 WHERE call_id=?").run(id);
  f.db.prepare(`INSERT INTO live_witnesses SELECT entry_key,at+5,collector||':'||generation||':fixture',at+5
    FROM call_occurrences CROSS JOIN usage_source WHERE call_id=?`).run(id);
  for (const i of [0, 1]) {
    const sample = at + i * day, used = 100 + delta * i;
    f.db.prepare(`INSERT INTO poll_attempts(attempt_id,source_sequence,state,started_at,finished_at,sampled_at,interval_ms,
      uncertainty_ms,login,credits_used,reset_date,clock_epoch,start_mono,finish_mono)
      SELECT ?,?,'ok',?,?,?,?,0,?,?,?,collector||':'||generation||':fixture',?,? FROM usage_source`)
      .run(id + i, sequence + i, sample, sample, sample, day, login, used, resetDate, sample, sample);
    f.db.prepare("INSERT INTO counter_snapshots VALUES(?,?,?,NULL,NULL,?,'{}')").run(sample, login, used, resetDate);
  }
}
beforeEach(() => {
  f = createDashboardFixture(false);
  now = end;
  seed("first", "seat-a", start, 1, 600);
  seed("other", "seat-b", start + 2 * day, 3, 400);
  seed("new", "seat-a", next, 5, 300, "2026-12-01");
  reconcile();
  reader = openDashboardReader(f.file, { instanceId: "fixture", serverBuild: "fixture", now: () => now, calibrationMode: () => "auto" })!;
  const keys = reader.snapshot(ctx => ctx.sources!.chargeKeys(["first", "other", "new"]));
  a = keys.get("first")!; b = keys.get("other")!; later = keys.get("new")!;
  expect(a?.resetKey).toBe(reset);
  expect(b.accountId).not.toBe(a.accountId);
  expect(later.accountId).toBe(a.accountId);
});
afterEach(() => { vi.useRealTimers(); reader?.close(); f?.close(); });

// DashboardReader sanitizes thrown errors. Re-throw test assertions outside its boundary.
function inspect(check: (ctx: DashboardQueryContext, all: DashboardSources) => void, account?: string) {
  const failure = reader.snapshot(all => reader.snapshot(ctx => {
    try { check(ctx, all.sources!); } catch (error) { return error; }
  }, account));
  if (failure) throw failure;
}
function input(all: DashboardSources, projected = false): DashboardFitInput {
  return { all, projected, complete: full };
}
function current(projected = false) {
  return reader.snapshot(all => reader.snapshot(ctx => createDashboardFit(ctx, input(all.sources!, projected))
    .calibration.current("auto").factor, a.accountId));
}

it("fits a scoped whole day, and corrects only the exact selected charge", () => {
  inspect((ctx, all) => {
    const fit = createDashboardFit(ctx, input(all));
    expect(fit.calibration.current("auto").factor).toBe(1.2);
    expect(fit.intervals({ start, end })).toMatchObject([{ start, end, inferred: 500, direct: 0, difference: 100 }]);
    expect(fit.intervals({ start: start + 1, end })).toEqual([]);
    expect(fit.chargeFactor(a, "first", ts, 500, end)).toBe(1.2);
    expect(fit.chargeFactor(a, "hidden", ts, 500, end)).toBeNull();
    expect(fit.chargeFactor(a, "first", ts + 1, 500, end)).toBeNull();
    expect(fit.chargeFactor(a, "first", ts, 499, end)).toBeNull();
    expect(fit.chargeFactor(b, "first", ts, 500, end)).toBeNull();
    expect(createDashboardFit({ ...ctx, calibrationMode: "off" }, input(all)).chargeFactor(a, "first", ts, 500, end)).toBeNull();
  }, a.accountId);
});

it("keeps a charge key and clock bound when the supporting polls are not adjacent", () => {
  f.db.exec("UPDATE poll_attempts SET source_sequence=source_sequence+10 WHERE attempt_id<>'first0'");
  f.db.exec("UPDATE poll_attempts SET source_sequence=source_sequence-9 WHERE attempt_id<>'first0'");
  f.db.prepare(`INSERT INTO poll_attempts(attempt_id,source_sequence,state,started_at,finished_at,sampled_at,interval_ms,
    uncertainty_ms,login,credits_used,reset_date,clock_epoch,start_mono,finish_mono)
    SELECT 'middle',2,state,?,?,?,interval_ms,uncertainty_ms,login,400,reset_date,clock_epoch,?,?
    FROM poll_attempts WHERE attempt_id='first0'`).run(ts, ts, ts, ts, ts);
  f.db.prepare("INSERT INTO counter_snapshots VALUES(?,?,400,NULL,NULL,?,'{}')").run(ts, "seat-a", reset);
  reconcile();
  inspect((ctx, all) => {
    expect(all.chargeKeys(["first"]).get("first")).toEqual(a);
    const charge = [...databaseRows(ctx, input(all))({ start, end }).calls].find(c => c.id === "first");
    expect(charge).toMatchObject({ kind: "inferred", key: { account: a.accountId, resetEnd: Date.parse(reset) } });
    expect(charge?.uncertaintyMs).not.toBeNull();
  });
});

it("corrects each account and reset independently without a combined or unattributed fit", () => {
  now = next + day;
  inspect((ctx, all) => {
    const fit = createDashboardFit(ctx, input(all));
    expect(fit.calibration.current("auto").factor).toBeNull();
    expect(fit.chargeFactor(a, "first", ts, 500, end)).toBe(1.2);
    expect(fit.chargeFactor(b, "other", ts + 2 * day, 500, end + 2 * day)).toBe(0.8);
    expect(fit.chargeFactor(later, "new", next + day / 2, 500, now)).toBe(0.6);
    expect(fit.chargeFactor(a, "first", ts, 500, now)).toBeNull();
    expect(fit.intervals({ start, end })).toEqual([]);
  });
  inspect((ctx, all) => {
    const service = createDashboardFit(ctx, input(all)).calibration;
    expect(service.atMany([end, end + 2 * day, now], "auto").map(r => r.factor)).toEqual([1.2, null, 0.6]);
    expect(service.windows({ start, end: now }, "auto").at(-1)?.calibration.factor).toBe(0.6);
    expect(service.history({ start, end: end + 1 }, { limit: 3 }, "auto").rows.at(-1)?.calibration.factor).toBe(1.2);
  }, a.accountId);
  inspect((ctx, all) => {
    const fit = createDashboardFit(ctx, input(all));
    expect(fit.chargeFactor(a, "first", ts, 500, end)).toBeNull();
    expect(fit.intervals({ start, end })).toEqual([]);
  }, "unknown");
});

it("recomputes after a price or earlier reading changes in place, without crossing a reset", () => {
  expect(current()).toBe(1.2);
  f.db.prepare("UPDATE calls SET aic=499 WHERE id='first'").run();
  expect(current()).toBeNull();
  f.db.prepare("UPDATE calls SET aic=600 WHERE id='first'").run();
  expect(current()).toBe(1);
  f.db.prepare("UPDATE counter_snapshots SET credits_used=220 WHERE ts=?").run(start);
  f.db.prepare("UPDATE poll_attempts SET credits_used=220 WHERE attempt_id='first0'").run();
  expect(current()).toBeNull();
  reconcile();
  expect(current()).toBe(0.8);
  now = next + day;
  expect(current()).toBe(0.6);
});

it("withholds stale, incomplete, externally contaminated and unobserved evidence", () => {
  inspect((ctx, all) => {
    for (const complete of [() => [], () => [{ start: start + 1, end }]]) {
      const fit = createDashboardFit(ctx, { ...input(all), complete });
      expect(fit.chargeFactor(a, "first", ts, 500, end)).toBeNull();
      expect(fit.intervals({ start, end })[0]?.withheld).toBe("coverage");
    }
    expect(createDashboardFit(ctx).calibration.current("auto").factor).toBeNull();
    const contaminated = createDashboardFit(ctx, { ...input(all), external: () => [{ start: ts, end: ts + 1 }] });
    expect(contaminated.chargeFactor(a, "first", ts, 500, end)).toBeNull();
  }, a.accountId);
  now = end + 4 * day;
  expect(current()).toBeNull();
  now = end;
  f.db.prepare("UPDATE poll_attempts SET uncertainty_ms=NULL WHERE attempt_id='first1'").run();
  reconcile();
  expect(current()).toBeNull();
});

it("keeps unresolved canonical charges and intervening attempts visible to a payer's fit", () => {
  expect(current()).toBe(1.2);
  f.ledger.apply(dashboardBatch([dashboardCall("duplicate", { provider: "github-copilot", copied: true, ts, responseId: "first" })]));
  reconcile();
  expect(current()).toBe(1.2);
  f.ledger.apply(dashboardBatch([dashboardCall("unresolved", { provider: "github-copilot", copied: true, ts: ts + 1 })]));
  reconcile();
  expect(current()).toBeNull();
  f.db.exec("DELETE FROM calls WHERE id='unresolved'");
  f.db.prepare(`INSERT INTO poll_attempts(attempt_id,source_sequence,state,started_at) VALUES('pending',7,'pending',?)`).run(ts);
  expect(current()).toBeNull();
});

it("combines matching whole spans once and keeps projected charges tied to their original IDs", () => {
  inspect(ctx => {
    const keys = [a, b];
    const fit = createDashboardFit(ctx, { complete: full, read: () => ({
      polls: keys.flatMap(({ accountId }, index) => [start, end].map((at, i) => ({ source: accountId,
        login: accountId, resetEnd: Date.parse(reset), id: String(i), at, sequence: i, state: "ok" as const,
        intervalMs: day, uncertaintyMs: 0, credits: i * (index ? 400 : 600) }))),
      calls: keys.map(({ accountId }, index) => ({ key: { account: accountId, resetEnd: Date.parse(reset) },
        id: `projected-${index}`, at: ts, aic: 500, kind: "direct" as const, uncertaintyMs: 0, overlap: false })),
    }) });
    expect(fit.intervals({ start, end })).toMatchObject([{ start, end, counterDelta: 1000, coveredHours: 24, ratio: null }]);
    expect(fit.chargeFactor(a, "projected-0", ts, 500, end)).toBe(1.2);
    expect(fit.chargeFactor(b, "projected-1", ts, 500, end)).toBe(0.8);
    expect(fit.chargeFactor(a, "first", ts, 500, end)).toBeNull();
  });
});

it("leaves account corrections disabled even with complete local evidence", () => {
  f.db.prepare("INSERT OR REPLACE INTO ledger_metadata VALUES('worker-snapshot',?)")
    .run(JSON.stringify({ health: { lastIngestAt: end }, backfill: "complete" }));
  f.db.exec("INSERT OR REPLACE INTO ledger_metadata VALUES('backfill-state','complete')");
  expect(reader.snapshot(ctx => ctx.calibration.current("auto").factor, a.accountId)).toBeNull();
  expect(reader.snapshot(ctx => splitCharges(ctx), a.accountId)).toBe(false);
});

it("keeps dashboard correction off even with complete local collection", () => {
  const local = () => reader.snapshot(ctx => ctx.calibration.current("auto").factor, a.accountId);
  expect(local()).toBeNull();
  f.db.prepare("INSERT OR REPLACE INTO ledger_metadata VALUES('worker-snapshot',?)")
    .run(JSON.stringify({ health: { lastIngestAt: end }, backfill: "complete" }));
  f.db.exec("INSERT OR REPLACE INTO ledger_metadata VALUES('backfill-state','complete')");
  expect(current()).toBe(1.2);
  expect(local()).toBeNull();
  expect(reader.snapshot(ctx => ctx.calibration.current("auto").factor)).toBeNull();
  expect(reader.snapshot(ctx => createDashboardFit(ctx).chargeFactor(a, "first", ts, 500, end))).toBe(1.2);
  expect(reader.snapshot(ctx => ctx.accountIntervals?.({ start, end }), a.accountId)).toEqual([]);
  f.db.prepare("INSERT INTO import_state(path,last_ingest_at,parse_errors) VALUES('fixture',?,1)").run(end);
  expect(local()).toBeNull();
});

it("keeps the counter pace for an account with attributed calls", () => {
  f.db.prepare("INSERT INTO counter_snapshots(rowid,ts,account_login,credits_used,reset_date,raw) VALUES(0,?,'seat-a',0,?,'{}')").run(start - day, reset);
  reconcile();
  const overview = reader.snapshot(ctx => OVERVIEW_V4_ROUTES[0]!.handle(ctx, new URLSearchParams("range=month")) as OverviewDataV4, a.accountId);
  expect(overview.total.calls).toBe(1);
  expect(overview.pace).toMatchObject({ rateSource: "counter", ratePerDay: 350 });
});

it("does not turn a conflicting occurrence into a correction", () => {
  expect(current()).toBe(1.2);
  f.db.exec("INSERT INTO call_conflicts VALUES('competing','first',0)");
  reconcile();
  expect(current()).toBeNull();
});

function boundedPolls() {
  now = end + 5000;
  f.db.exec(`UPDATE call_occurrences SET uncertainty_ms=NULL;
    UPDATE poll_attempts SET started_at=sampled_at-10,start_mono=sampled_at-10,
      uncertainty_ms=CASE WHEN attempt_id='first1' THEN 1501 ELSE 1251 END;
    UPDATE live_witnesses SET observed_mono=observed_at-20,clock_epoch=clock_epoch||'-follower'`);
  reconcile();
}

it("bounds an unstamped local turn from both polls and its follower witness", () => {
  boundedPolls();
  inspect((ctx, all) => {
    const rows = databaseRows(ctx, input(all))({ start, end: now });
    expect([...rows.polls].sort((x, y) => x.at - y.at).map(p => p.uncertaintyMs)).toEqual([1261, 1511]);
    expect([...rows.calls]).toMatchObject([{ id: "first", kind: "inferred", uncertaintyMs: 1538 }]);
  }, a.accountId);
  expect(current()).toBe(1.2);
  f.db.exec("UPDATE live_witnesses SET observed_mono=observed_at-1001");
  reconcile();
  expect(current()).toBeNull();
});

it("rejects drift across the pair even when each poll agrees with the witness separately", () => {
  boundedPolls();
  f.db.exec(`UPDATE poll_attempts SET start_mono=start_mono+600,finish_mono=finish_mono+600 WHERE attempt_id='first0';
    UPDATE poll_attempts SET start_mono=start_mono-600,finish_mono=finish_mono-600 WHERE attempt_id='first1'`);
  reconcile();
  expect(f.db.prepare("SELECT kind FROM account_history WHERE call_id='first'").pluck().get()).toBe("inferred");
  expect(current()).toBeNull();
});

it.each(["uncertainty_ms=NULL", "clock_epoch=clock_epoch||'-restart'", "finish_mono=start_mono-1",
  "start_mono=start_mono-1500", "uncertainty_ms=43200000"])("withholds an inconsistent supporting clock: %s", change => {
  boundedPolls();
  expect(current()).toBe(1.2);
  f.db.exec(`UPDATE poll_attempts SET ${change} WHERE attempt_id='first1'`);
  reconcile();
  expect(current()).toBeNull();
});

// Publish the real normalized journal with a complete, empty second collector.
function projection() {
  const empty = createDashboardFixture(false);
  const peer = empty.db.prepare("SELECT 'peer' AS peer,collector AS source,generation FROM usage_source").get() as UsagePeer;
  function publish(db: typeof f.db) {
    db.exec("INSERT OR REPLACE INTO ledger_metadata VALUES('backfill-state','complete')");
    expect(maintainUsageExport(db, 1000, () => true, { at: now, complete: true })).toBe(true);
  }
  try {
    publish(empty.db);
    const request = prepareUsageRequest(f.db, peer);
    const page = readUsagePage(empty.db, request.request, 1048576);
    expect(applyUsagePage(f.db, request, page, () => true, now)).toBe("applied");
  } finally { empty.close(); }
  return () => {
    publish(f.db);
    for (let n = 0; n < 30; n++) if (maintainUsageProjection(f.db, [peer], 100)) break;
    expect(usageProjectionState(f.db, [peer], now)).toMatchObject({ ready: true, complete: true });
    return peer;
  };
}

it("fits a day of real lease writes and a live entry without seeding any clock bounds", async () => {
  const first = Date.UTC(2026, 11, 3), turn = first + 300000;
  vi.useFakeTimers({ now: first, toFake: ["Date", "hrtime", "setTimeout", "clearTimeout"] });
  const poller = new CounterPoller({ ledger: f.ledger, authPath: "unused.invalid", isChild: false, enabled: true,
    now: Date.now, fetch: async url => {
      const body = { login: "seat-a", quota_reset_date: "2027-01-01",
        quota_snapshots: { premium_interactions: { credits_used: Date.now() > turn ? 600 : 0 } } };
      const response = new Response(JSON.stringify(body), { headers: { Date: new Date().toUTCString() } });
      Object.defineProperty(response, "url", { value: url });
      return response;
    } });
  try {
    poller.start();
    await vi.advanceTimersByTimeAsync(turn - first + 5);
    createLiveEntryRecorder(f.file).record("parent-session", "live", Date.now());
    const usage = { input: 20000000, output: 0, cacheRead: 0, cacheWrite: 0 };
    const provider = "github-copilot", model = "gpt-5-mini";
    f.ledger.apply(dashboardBatch([dashboardCall("live", { ts: turn, requestStartedAt: turn - 5, assistantEntry: true,
      provider, model, usage, price: priceCall({ provider, id: model }, usage, turn) })], { at: Date.now() }));
    await vi.advanceTimersByTimeAsync(first + day + 5000 - Date.now());
    now = Date.now();
  } finally { await poller.stop(); vi.useRealTimers(); }
  reconcile(1000);
  expect(current()).toBe(1.2);
  const publish = projection();
  const peer = publish();
  expect(current(true)).toBe(1.2);
  reader.close();
  let mode: "auto" | "off" = "auto";
  reader = openDashboardReader(f.file, { instanceId: "hub", serverBuild: "fixture", now: () => now, calibrationMode: () => mode,
    accountPolicy: () => ({ agents: [peer], aliases: new Map() }) })!;
  const route = (path: string, account?: string, id?: string) => reader.snapshot(ctx =>
    DASHBOARD_ROUTES.find(r => r.path === path)!.handle(ctx, new URLSearchParams(), id), account);
  const overview = (account?: string) => route("/api/overview", account) as OverviewDataV4;
  const payer = overview(a.accountId);
  expect(payer.total).toMatchObject({ calls: 1, credits: 500 });
  expect(overview().total).toEqual(payer.total);
  expect(route("/api/session/<id>", a.accountId, payer.sessions.rows[0]!.id!)).toMatchObject({ total: payer.total });
  expect(route("/api/calibration", a.accountId)).toMatchObject({ correction: { factor: null, status: "published-only" } });
  expect(overview("unknown").total.calls).toBe(0);
  mode = "off";
  expect(overview(a.accountId).total.credits).toBe(500);
  mode = "auto";
  now += 180000;
  expect(overview(a.accountId).total.credits).toBe(500);
  expect(reader.snapshot(ctx => ctx.calibration.current("auto").factor, a.accountId)).toBeNull();
  now -= 180000;
  // The last poll supports elapsed coverage, not the turn's attribution.
  f.db.prepare("UPDATE poll_attempts SET finish_mono=start_mono-1 WHERE sampled_at=?").run(first + day);
  reconcile();
  expect(current()).toBeNull();
  publish();
  expect(current(true)).toBeNull();
  expect(overview(a.accountId).total.credits).toBe(500);
});

it("excludes proven other providers but not uncertain Copilot usage from both fit readers", () => {
  boundedPolls();
  f.db.exec(`UPDATE calls SET model='gpt-5-mini',input=20000000,output=0,cache_read=0,cache_write=0,
    cache_write_1h=NULL,reasoning=NULL WHERE id='first'`);
  reconcile();
  const publish = projection();
  publish();
  expect([current(), current(true)]).toEqual([1.2, 1.2]);
  f.ledger.apply(dashboardBatch([dashboardCall("elsewhere", { provider: "openai", ts: ts + 1 })]));
  reconcile(); publish();
  expect([current(), current(true)]).toEqual([1.2, 1.2]);
  expect(f.db.prepare("SELECT COUNT(*) FROM usage_projected_calls WHERE raw_provider='openai'").pluck().get()).toBe(1);
  // With no independent clock bound, even an apparently earlier Copilot
  // call may overlap. Never give such history a zero uncertainty radius.
  f.ledger.apply(dashboardBatch([dashboardCall("undated", { provider: "github-copilot", ts: start - day })]));
  reconcile(); publish();
  expect([current(), current(true)]).toEqual([null, null]);
  f.db.exec("UPDATE calls SET raw_provider=NULL,provider=NULL WHERE id='undated'");
  reconcile(); publish();
  expect([current(), current(true)]).toEqual([null, null]);
});

it("does not lose a whole page over two witnesses for one charge in an earlier period", () => {
  f.ledger.apply(dashboardBatch([dashboardCall("prior", { provider: "github-copilot", ts: start - 4 * day })]));
  reconcile();
  expect(current()).toBe(1.2);
  f.db.exec(`INSERT INTO call_occurrences(occurrence,call_id,source_generation,at,proof,copied,aggregate,payload_hash,retained)
    SELECT 'another',call_id,source_generation,at,proof,copied,aggregate,payload_hash,retained
      FROM call_occurrences WHERE call_id='prior'`);
  reconcile();
  expect(current()).toBe(1.2);
});

it("uses only the published projection's own IDs, witness and bounded pair", () => {
  boundedPolls();
  f.db.exec(`UPDATE calls SET model='gpt-5-mini',input=20000000,output=0,cache_read=0,cache_write=0,
    cache_write_1h=NULL,reasoning=NULL WHERE id='first'`);
  const publish = projection();
  publish();
  const projected = f.db.prepare("SELECT id,aic FROM usage_projected_calls WHERE ts=?").get(ts) as { id: string; aic: number };
  expect(projected.id).not.toBe("first");
  expect(projected.aic).toBe(500);
  const factor = () => reader.snapshot(all => reader.snapshot(ctx => createDashboardFit(ctx, input(all.sources!, true))
    .chargeFactor(a, projected.id, ts, 500, now), a.accountId));
  expect(factor()).toBe(1.2);
  inspect((ctx, all) => {
    const options = input(all, true), fit = createDashboardFit(ctx, options);
    const rows = databaseRows(ctx, options)({ start, end: now });
    expect([...rows.calls]).toMatchObject([{ id: projected.id, kind: "inferred", uncertaintyMs: 1538 }]);
    expect(fit.chargeFactor(a, "first", ts, 500, now)).toBeNull();
    expect(JSON.stringify([fit, fit.intervals({ start, end }), fit.calibration.current("auto")])).not.toContain("seat-a");
    expect(createDashboardFit(ctx, { all: options.all, projected: true }).calibration.current("auto").factor).toBeNull();
  }, a.accountId);
  for (const value of ["null", "1", "0"]) {
    f.db.exec(`UPDATE usage_projection_output SET data=json_set(data,'$.possible_overlap',${value}) WHERE relation='calls'`);
    expect(factor()).toBe(value === "0" ? 1.2 : null);
  }
  f.db.exec("UPDATE poll_attempts SET uncertainty_ms=NULL WHERE attempt_id='first0'");
  publish();
  expect(factor()).toBeNull();
  f.db.exec("UPDATE poll_attempts SET uncertainty_ms=1251 WHERE attempt_id='first0'; UPDATE live_witnesses SET observed_mono=observed_at-1500");
  publish();
  expect(factor()).toBeNull();
});

it("rejects orphan readings, even when history still names two valid supporting polls", () => {
  expect(current()).toBe(1.2);
  f.db.prepare("INSERT INTO counter_snapshots VALUES(?,NULL,150,NULL,NULL,NULL,'{}')").run(ts);
  f.db.exec("DELETE FROM history_dirty");
  expect(current()).toBeNull();
});

it("withholds contradictory reset evidence from two collectors for the same payer", () => {
  inspect(ctx => {
    const fit = createDashboardFit(ctx, { complete: full, read: () => ({
      polls: [reset, "2026-11-02"].flatMap((date, index) => [start, end].map((at, i) => ({
        source: String(index), id: String(i), login: a.accountId, resetEnd: Date.parse(date), at, sequence: i,
        intervalMs: day, uncertaintyMs: 0, state: "ok" as const, credits: i * 600 }))),
      calls: [{ id: "first", kind: "inferred" as const, at: ts, uncertaintyMs: 0, aic: 500, overlap: false,
        key: { account: a.accountId, resetEnd: Date.parse(reset) } }],
    }) });
    expect(fit.calibration.current("auto").factor).toBeNull();
    expect(fit.chargeFactor(a, "first", ts, 500, end)).toBeNull();
    expect(fit.intervals({ start, end })).toEqual([]);
  }, a.accountId);
});

it("does not project a fit past the pinned snapshot horizon", () => {
  inspect((ctx, all) => {
    const service = createDashboardFit(ctx, input(all)).calibration;
    const windows = service.windows({ start: end, end: end + 100 }, "auto");
    expect(windows[0]?.calibration.factor).toBe(1.2);
    expect(windows.at(-1)?.calibration.factor).toBeNull();
  }, a.accountId);
});
