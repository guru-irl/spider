import { afterEach, expect, it } from "vitest";
import type { ChargeKey } from "../account-scope.js";
import type { AccountInterval } from "../account-series.js";
import type { DashboardQueryContext, DashboardReader, Period } from "../dashboard-contract.js";
import type { CalibrationData, OverviewDataV4, SessionData, SessionsData } from "../dashboard-v4-contract.js";
import { CALIBRATION_V4_ROUTES } from "../query-calibration.js";
import { openDashboardReader } from "../dashboard-reader.js";
import { OVERVIEW_V4_ROUTES, queryOverviewV4, querySessions } from "../query-overview-v4.js";
import { withChargeFactor } from "./fixtures/query-correction.js";
import { querySession, sessionRoute } from "../query-session.js";
import { readCorrectedComponents, readCorrectedTotal, sumValues } from "../query-redesign-shared.js";
import { customRange } from "./fixtures/redesign-range.js";
import { createDashboardFixture, dashboardBatch, dashboardCall, DASHBOARD_MONTH as M, DASHBOARD_DAY as D } from "./fixtures/dashboard-ledger.js";
const closers: (() => void)[] = [];
afterEach(() => { for (const close of closers.splice(0).reverse()) close(); });
it.each(["off", "auto"] as const)("Overview, Sessions and lifetime slices reconcile overlapping synthetic owners (%s)", mode => {
  const f = createDashboardFixture(false); closers.push(f.close);
  f.ledger.apply(dashboardBatch([
    dashboardCall("a-old", { ts: M - D, sessionId: "human-a" }),
    dashboardCall("a-now", { ts: M + D, sessionId: "human-a" }),
    dashboardCall("b-now", { ts: M + D, sessionId: "human-b" }),
    dashboardCall("worker", { ts: M + 3 * D, sessionId: "child", actor: "subagent", runId: "worker" }),
    dashboardCall("a-later", { ts: M + 5 * D, sessionId: "human-a" }),
  ], { sessions: ["human-a", "human-b", "child"].map(id => ({ id, ownerSessionId: id === "child" ? "human-a" : null, name: id, nameSource: "name", project: "Synthetic", nameOrder: 1, firstActivity: null, lastActivity: null })),
    runs: [{ id: "worker", dbPath: "synthetic/runs.db", project: null, repo: null, sessionId: "human-a", parentRunId: null, agent: null, role: "worker", name: "Worker", model: null, thinking: null, phase: null, startedAt: M + 3 * D, endedAt: M + 3 * D + 1, status: "done" }] }));
  f.ledger.insertCounter({ ts: M, creditsUsed: 0, accountLogin: "synthetic", resetDate: "2026-11-01", raw: {} });
  f.ledger.insertCounter({ ts: M + 2 * D, creditsUsed: 1, accountLogin: "synthetic", resetDate: "2026-11-01", raw: {} });
  const reader = openDashboardReader(f.file, { instanceId: "parity", serverBuild: "fixture", now: () => M + 7 * D, calibrationMode: () => mode })!; closers.push(() => reader.close());
  reader.snapshot(ctx => {
    const range = customRange(M, M + 7 * D), all = queryOverviewV4(ctx, range);
    const selected = queryOverviewV4(ctx, { ...range, buckets: [M + D, M + 3 * D] });
    expect(all.total.calls).toBe(4); expect(selected.selectedTotal.calls).toBe(3);
    const sessions = querySessions(ctx, { ...selected.range, sort: "credits", offset: 0, limit: 200 });
    expect(sessions.rows).toEqual(selected.sessions.rows);
    const values = sessions.rows.map(row => row.value);
    expect(selected.selectedTotal).toEqual(sumValues(values));
    expect(selected.flow.total).toEqual(selected.selectedTotal);
    expect(sumValues(selected.models.map(row => row.value))).toEqual(selected.selectedTotal);
    for (const row of sessions.rows) expect(sumValues(row.roles.map(role => role.value))).toEqual(row.value);
    const lifetime = querySession(ctx, "human-a", "UTC", { from: M-D, to: M+7*D });
    expect(lifetime.total.calls).toBe(4); expect(lifetime.span?.start).toBe(M - D);
    expect(lifetime.flow.total).toEqual(lifetime.total);
    expect(sumValues(lifetime.models.map(row => row.value))).toEqual(lifetime.total);
    expect(lifetime.runs[0]!.value.calls).toBe(1);
    expect(querySessions(ctx, { ...range, sort: "credits", offset: 0, limit: 200 }).rows.find(row => row.id === "human-a")!.value.calls).toBe(3);
    expect(selected.total).toEqual(all.total); expect(selected.pace).toEqual(all.pace);
  });
});

it("drifting daily fits give the same calls identical credits on both pages and range ends", () => {
 const f=createDashboardFixture(false);closers.push(f.close);
 const priced=(id:string,ts:number,aic:number,actor:"parent"|"compaction"="parent")=>dashboardCall(id,{ts,sessionId:"human",actor,
  price:{status:"priced",aic,components:{input:0,cacheRead:0,cacheWrite:aic,output:0},rateVersion:"synthetic",tier:"base",confidence:"estimated"}});
 f.ledger.apply(dashboardBatch([priced("first",M+D+3600000,10),priced("last",M+D+7200000,20),priced("compact",M+D+7200001,30)]));
 const reader=openDashboardReader(f.file,{instanceId:"drift",serverBuild:"fixture",now:()=>M+D+12*3600000,calibrationMode:()=>"auto"})!;closers.push(()=>reader.close());
 reader.snapshot(base => {
  // Intra-day counter drift makes an endpoint at the last call visibly different.
  const ctx = withChargeFactor(base, point => (point-M-D)/D);
  const preset=queryOverviewV4(ctx,{range:"24h",from:0,to:0,tz:"UTC",unit:"credits",buckets:[]});
  const custom=queryOverviewV4(ctx,customRange(M+D,M+D+3*3600000));
  const session=querySession(ctx,"human","UTC");
  expect(preset.sessions.rows[0].value.credits).toBeCloseTo(30,5);
  expect(session.total.credits).toBe(preset.sessions.rows[0].value.credits);
  expect(custom.sessions.rows[0].value.credits).toBe(preset.sessions.rows[0].value.credits);
  expect(readCorrectedTotal(ctx,{start:M+D,end:M+D+3*3600000})).toBe(preset.sessions.rows[0].value.credits);
  expect(sumValues([...session.ownCallBins.map(b=>b.value),...session.compaction.map(e=>e.value)]).credits).toBe(session.total.credits);
  expect(session.idleGaps[0].cacheWriteCredits).toBeCloseTo(10,5);
 });
});
it("stored owner-null child stays off both human pages and retains unattributed credits", () => {
 const f=createDashboardFixture(false);closers.push(f.close);
 f.ledger.apply(dashboardBatch([dashboardCall("orphan",{ts:M+D,sessionId:"child",actor:"subagent",runId:"missing-run"})],{
  sessions:[{id:"child",ownerSessionId:null,name:"Child",nameSource:"id",nameOrder:0,project:null,firstActivity:null,lastActivity:null}]}));
 const reader=openDashboardReader(f.file,{instanceId:"owner",serverBuild:"fixture",now:()=>M+7*D,calibrationMode:()=>"off"})!;closers.push(()=>reader.close());
 reader.snapshot(ctx => {
  const overview=queryOverviewV4(ctx,customRange(M,M+7*D));
  expect(overview.sessions.rows.map(r=>r.id)).toEqual(["unattributed-runs"]);
  expect(()=>querySession(ctx,"child","UTC")).toThrowError(expect.objectContaining({code:"not-found"}));
  const unattributed=querySession(ctx,"unattributed-runs","UTC");
  expect(unattributed.total).toEqual(overview.sessions.rows[0].value);
  expect(unattributed.total).toMatchObject({calls:1,credits:1});
 });
});
it("metadata-free sessions use the same seven-character fallback on both pages", () => {
 const f=createDashboardFixture(false);closers.push(f.close);const id="1234567890-abcdef";
 f.ledger.apply(dashboardBatch([dashboardCall("fallback",{ts:M+D,sessionId:id})]));
 const reader=openDashboardReader(f.file,{instanceId:"fallback",serverBuild:"fixture",now:()=>M+7*D,calibrationMode:()=>"off"})!;closers.push(()=>reader.close());
 reader.snapshot(ctx => {expect(queryOverviewV4(ctx,customRange(M,M+7*D)).sessions.rows[0].name).toBe("1234567");expect(querySession(ctx,id,"UTC").name).toBe("1234567");});
});

const now = M + 15.5 * D, at = M + 15 * D, hour = D / 24;
function accountFixture<T>(run: (fixture: { a: string; b: string; reader: DashboardReader; contexts: DashboardQueryContext[]; empty: DashboardQueryContext }) => T,
  sameGroup = false, childSession = "child"): T {
  const f = createDashboardFixture(false); closers.push(f.close);
  const priced = (id: string, ts: number, aic: number, extra: Parameters<typeof dashboardCall>[1] = {}) =>
    dashboardCall(id, { ts, sessionId: "human", price: { status: "priced", aic,
      components: { input: 0, cacheRead: 0, cacheWrite: aic, output: 0 }, tier: "base", rateVersion: "fixture", confidence: "estimated" }, ...extra });
  f.ledger.apply(dashboardBatch([
    priced("first", at + hour, 7), priced("second", at + 3 * hour, 3),
    priced("moved", at + 2 * hour, 4, { sessionId: "child", runId: "worker", actor: "subagent" }),
    priced("other", at + 2 * hour, 5, sameGroup ? { responseId: "same" } : { sessionId: childSession, runId: "reviewer", actor: "subagent", model: "other-model", responseId: "same" }),
    priced("copy", at + 2 * hour, 5, { sessionId: "child", copied: true, responseId: "same" }),
    priced("uncertain", at + 4 * hour, 2, { sessionId: "unresolved" }),
    dashboardCall("unsupported", { ts: at + 5 * hour, sessionId: "other-only", model: "other-model",
      price: { status: "unpriced", reason: "unsupported-provider" } }),
  ]));
  f.db.exec(`INSERT INTO sessions(id,owner_session_id,name,name_source,name_order) VALUES
    ('human',NULL,'Human','name',1),('child','human','Moved','name',1),('other-only',NULL,'Private','name',1);
    INSERT INTO runs_meta(id,db_path,session_id,role,status,name) VALUES
    ('worker','fixture',NULL,'worker','done','Worker'),('reviewer','fixture','human','reviewer','done','Private agent'),
    ('metadata','fixture','human','scout','running','Private metadata');
    UPDATE runs_meta SET parent_run_id='metadata' WHERE id='worker';
    INSERT INTO counter_snapshots VALUES
    (${at},'seat-a',100,400,300,'2026-11-14','{}'),(${at + 6 * hour},'seat-a',114,400,286,'2026-11-14','{}'),
    (${at + 7 * hour},'seat-b',9,900,891,'2026-11-01','{}');
    INSERT INTO poll_attempts(attempt_id,state,source_sequence,finished_at,sampled_at,login,reset_date) VALUES
    ('left','ok',1,${at},${at},'seat-a','2026-11-14'),('right','ok',2,${at + 6 * hour},${at + 6 * hour},'seat-a','2026-11-14'),
    ('other','ok',3,${at + 7 * hour},${at + 7 * hour},'seat-b','2026-11-01');
    DELETE FROM history_dirty;
    INSERT INTO account_assignments(occurrence,at,revision,kind,account,left_id,right_id)
      SELECT occurrence,at,1,'inferred',CASE WHEN call_id IN ('other','unsupported') THEN 'seat-b' ELSE 'seat-a' END,
        CASE WHEN call_id IN ('other','unsupported') THEN 'other' ELSE 'left' END,
        CASE WHEN call_id IN ('other','unsupported') THEN 'other' ELSE 'right' END
      FROM call_occurrences WHERE call_id!='uncertain'`);
  const aliases = new Map([["seat-a", "Primary"], ["seat-b", "Secondary"], ["seat-c", "Empty"]]);
  const reader = openDashboardReader(f.file, { instanceId: "fixture", serverBuild: "fixture", now: () => now,
    calibrationMode: () => "off", accountAliases: aliases })!;
  closers.push(() => reader.close());
  const options = reader.snapshot(ctx => ctx.accountOptions!());
  const id = (label: string) => options.find(row => row.label === label)!.id;
  const a = id("Primary"), b = id("Secondary"), scopes = [a, b, "unknown", undefined, id("Empty")];
  function collect(index: number, contexts: DashboardQueryContext[]): { value: T } | { error: unknown } {
    if (index === scopes.length) {
      // These query tests intentionally supply the global fitter without reader policy flags.
      // Keep that fixture while obtaining each source from its live snapshot.
      const calibration = contexts[3]!.calibration;
      const query = contexts.map(({ db, instanceId, now, rates, calibrationMode, revision, scope, sources,
        accountOptions, accountBalanceOptions, accountBalancesComplete, status }) => ({ db, instanceId, now, rates,
        calibration, calibrationMode, revision, scope, sources, accountOptions, accountBalanceOptions, accountBalancesComplete, status }));
      try { return { value: run({ a, b, reader, contexts: query.slice(0, 4), empty: query[4]! }) }; }
      catch (error) { return { error }; }
    }
    return reader.snapshot(ctx => collect(index + 1, [...contexts, ctx]), scopes[index]);
  }
  const result = collect(0, []);
  if ("error" in result) throw result.error;
  return result.value;
}
const route = (path: string) => [...OVERVIEW_V4_ROUTES, ...CALIBRATION_V4_ROUTES].find(r => r.path === path)!;
const overview = (ctx: DashboardQueryContext) => route("/api/overview").handle(ctx, new URLSearchParams("range=month")) as OverviewDataV4;
const detail = (ctx: DashboardQueryContext, id = "human") => sessionRoute(id).handle(ctx, new URLSearchParams()) as SessionData;

it("partitions canonical charges, agents, sessions and unsupported tokens across payer routes", () => accountFixture(({ a, b, contexts, empty }) => {
  const results = contexts.map(overview);
  expect(results.map(r => r.total.credits)).toEqual([14, 5, 2, 21]);
  expect(results.map(r => r.total.calls)).toEqual([3, 2, 1, 6]);
  expect(sumValues(results.slice(0, 3).map(r => r.total))).toEqual(results[3]!.total);
  expect(results.map(r => r.sessions.rows.map(s => s.id))).toEqual([
    ["human"], ["human", "other-only"], ["unresolved"], ["human", "unresolved", "other-only"],
  ]);
  expect(results[1]!.sessions.rows[1]!.value).toMatchObject({ credits: null, unpricedCalls: 1, tokens: { total: 70 } });
  expect(results.map(r => r.unpriced)).toEqual([[], [{ reason: "unsupported-provider", calls: 1 }], [], [{ reason: "unsupported-provider", calls: 1 }]]);
  expect(results[0]!.flow.edges.map(e => [e.role, e.value.credits])).toEqual([["own", 10], ["workers", 4]]);
  expect(results[1]!.flow.edges.find(e => e.role === "reviewers")?.value.credits).toBe(5);
  expect(overview(empty).total.calls).toBe(0);
  for (const [i, ctx] of contexts.entries()) {
    const sessions = route("/api/sessions").handle(ctx, new URLSearchParams("range=month")) as SessionsData;
    expect(sessions).toEqual(results[i]!.sessions);
    for (const row of sessions.rows) expect(detail(ctx, row.id!).total).toEqual(row.value);
    for (const privateValue of [a, b, "seat-", ...(i === 3 ? [] : ["Secondary"])]) expect(JSON.stringify(results[i])).not.toContain(privateValue);
    if (i === 3) expect(results[i]!.balances?.rows.map(row => row.label)).toContain("Secondary");
  }
  expect(route("/api/sessions").handle(contexts[0]!, new URLSearchParams("offset=1"))).toMatchObject({ total: 1, rows: [] });
}));

it("keeps a run under its human session when only its parent calls used another account", () => accountFixture(({ contexts }) => {
  const secondary = contexts[1]!;
  expect(overview(secondary).sessions.rows[0]).toMatchObject({ id: "human", value: { calls: 1, credits: 5 } });
  const session = detail(secondary);
  expect(session.total).toMatchObject({ credits: 5, calls: 1 });
  expect(session.runs.map(row => row.id)).toEqual(["reviewer"]);
  expect(session.stats.ownCalls).toBe(0);
  expect(session.span).toMatchObject({ first: at + 2 * hour, last: at + 2 * hour });
}, false, "human"));

it("uses only visible owner links, activity, run metadata and style ranks when switching accounts", () => accountFixture(({ a, reader, contexts }) => {
  const primary = contexts[0]!, secondary = contexts[1]!;
  overview(secondary);
  const first = overview(primary), session = detail(primary);
  expect(session.runs.map(run => [run.id, run.value.credits])).toEqual([["worker", 4]]);
  expect(session.span).toMatchObject({ first: at + hour, last: at + 3 * hour });
  expect(session.idleGaps.map(g => g.cacheWriteCredits)).toEqual([3]);
  expect(JSON.stringify(session)).not.toMatch(/Private|other-model|seat-/);
  expect(() => detail(primary, "other-only")).toThrow("not-found");
  expect(() => detail(contexts[2]!)).toThrow("not-found");
  expect(detail(secondary).runs.map(run => run.id)).toEqual(["reviewer"]);
  expect(first.models[0]!.style).toEqual(overview(secondary).models[0]!.style);
  expect(overview(primary)).toEqual(first);
  expect(reader.snapshot(ctx => detail(ctx).models[0]!.style, a)).toEqual(first.models[0]!.style);
  expect([...readCorrectedComponents(primary, ["first", "other", "copy", "uncertain"]).keys()]).toEqual(["first"]);
}));

it("isolates month defaults, balances, status, daily evidence and calls today", () => accountFixture(({ contexts }) => {
  const results = contexts.map(overview);
  expect(results.map(r => r.range.from)).toEqual([M + 13 * D, M, M, M]);
  expect(results.map(r => r.pace.allowance)).toEqual([400, 900, null, null]);
  expect(results.map(r => r.pace.used)).toEqual([114, 9, 2, 21]);
  expect(results.map(r => r.pace.budget)).toEqual([null, null, null, null]);
  expect(detail(contexts[0]!).billingMonth.from).toBe(M + 13 * D);
  const data = contexts.map(ctx => route("/api/calibration").handle(ctx, new URLSearchParams()) as CalibrationData);
  expect(data.map(row => row.ingestion.callsToday)).toEqual([3, 2, 1, 6]);
  expect(data.map(row => row.gaps.unpricedCalls)).toEqual([0, 1, 0, 1]);
  expect(data.map(row => row.daily.at(-1)?.publishedEstimate)).toEqual([14, 5, 2, 21]);
  expect(data.map(row => row.correction.accountCounter)).toEqual([14, null, null, null]);
  expect(data.map(row => row.correction.factor)).toEqual([null, null, null, null]);
  expect(contexts.map(ctx => route("/api/status").handle(ctx, new URLSearchParams()))).toMatchObject([
    { latestCounterAt: at + 6 * hour }, { latestCounterAt: at + 7 * hour }, { latestCounterAt: null }, { latestCounterAt: null },
  ]);
}));

it("applies each charge's own factor before grouping and keeps unresolved calls published", () => accountFixture(({ a, b, contexts }) => {
  const corrected = contexts.map(ctx => ({ ...ctx, calibrationMode: "auto" as const,
    chargeFactor(key: ChargeKey, id: string, ts: number, aic: number, endpoint: number) {
      expect(endpoint).toBe(now - 1);
      expect(ts).toBeGreaterThanOrEqual(at);
      expect(aic).toBeGreaterThan(0);
      expect(id).not.toBe("uncertain");
      return key.accountId === a && key.resetKey === "2026-11-14" ? 1.5 : key.accountId === b ? 0.5 : null;
    } }));
  expect(corrected.map(ctx => overview(ctx).total.credits)).toEqual([21, 2.5, 2, 25.5]);
  const all = corrected[3]!, session = detail(all);
  expect(session.total.credits).toBe(23.5);
  expect(session.ownCallBins.map(bin => bin.value.credits)).toEqual([10.5, 4.5]);
  expect(session.idleGaps[0]!.cacheWriteCredits).toBe(4.5);
  expect(readCorrectedTotal(all, { start: at, end: now })).toBe(25.5);
  expect(readCorrectedComponents(all, ["other"]).get("other")!.cacheWriteCredits).toBe(2.5);
  expect(overview({ ...all, calibrationMode: "off" }).total.credits).toBe(21);
}));

it("does not apply the first correction to other payers in the same model, session and UTC day", () => accountFixture(({ a, contexts }) => {
  const all = { ...contexts[3]!, calibrationMode: "auto" as const, chargeFactor: (key: ChargeKey) => key.accountId === a ? 1.5 : 0.5 };
  expect(overview(all).total.credits).toBe(25.5);
  const session = detail(all);
  expect(session.total.credits).toBe(23.5);
  expect(session.ownCallBins.map(row => row.value.credits)).toEqual([10.5, 2.5, 4.5]);
  expect(session.idleGaps.map(row => row.cacheWriteCredits)).toEqual([2.5, 4.5]);
}, true));

it("uses whole merged spans for pace and calibration without returning internal evidence or bridging a gap", () => accountFixture(({ contexts }) => {
  const start = M + 13 * D, end = at + 6 * hour;
  const span = (from: number, to: number, delta: number): AccountInterval => ({ start: from, end: to,
    counterDelta: delta, ratio: 0.5, publishedEstimate: delta * 2, direct: 0, inferred: delta * 2,
    unpricedCalls: 0, difference: -delta, coveredHours: (to - from) / hour, withheld: null });
  const spans = [span(start, start + D, 12), span(start + D, end, 15)];
  const ctx = { ...contexts[0]!, accountIntervals(period: Period) {
    expect(period).toEqual({ start, end: now });
    return spans;
  } };
  const data = route("/api/calibration").handle(ctx, new URLSearchParams()) as CalibrationData;
  expect(data.correction).toMatchObject({ coveredHours: 54, publishedEstimate: 54, accountCounter: 27 });
  expect(data.intervals.map(row => row.counterDelta)).toEqual([15, 12]);
  expect(JSON.stringify(data)).not.toMatch(/inferred|direct|difference|withheld|seat-/);
  expect(overview(ctx).pace).toMatchObject({ rateSource: "counter", ratePerDay: 12, used: 114 });
  spans[1] = span(start + D + 1, end, 15);
  expect(overview(ctx).pace.rateSource).toBe("pi");
  spans.length = 0;
  expect(route("/api/calibration").handle(ctx, new URLSearchParams())).toMatchObject({ intervals: [], correction: { accountCounter: null } });
}));

it("rejects a detached status scope and never consults global fits for resolved reads", () => accountFixture(({ contexts }) => {
  const primary = contexts[0]!;
  expect(() => route("/api/status").handle({ ...primary, sources: undefined }, new URLSearchParams())).toThrow("ledger-unavailable");
  const stale = { ...primary, status: contexts[3]!.status };
  expect(route("/api/status").handle(stale, new URLSearchParams())).toMatchObject({ latestCounterAt: at + 6 * hour });
  for (const ctx of contexts) {
    const fail = (): never => { throw new Error("global calibration"); };
    const isolated = { ...ctx, calibrationMode: "auto" as const, calibration: { ...ctx.calibration, at: fail, atMany: fail, earliest: fail } };
    expect(overview(isolated).total).toEqual(overview(ctx).total);
    expect(route("/api/calibration").handle(isolated, new URLSearchParams())).toMatchObject({ correction: { factor: null } });
  }
}));

it("does not borrow a newer reset when the other account was last sampled before its start", () => {
  const f = createDashboardFixture(false); closers.push(f.close);
  f.ledger.insertCounter({ ts: M + 12 * D, creditsUsed: 8, accountLogin: "seat-b", entitlement: 300, resetDate: "2026-11-01", raw: {} });
  f.ledger.insertCounter({ ts: at, creditsUsed: 9, accountLogin: "seat-a", entitlement: 100, resetDate: "2026-11-14", raw: {} });
  const reader = openDashboardReader(f.file, { instanceId: "fixture", serverBuild: "fixture", now: () => now, calibrationMode: () => "off" })!;
  closers.push(() => reader.close());
  const data = reader.snapshot(overview);
  expect(data.range.from).toBe(M);
  expect(data.pace).toMatchObject({ allowance: null, used: null, counterAvailable: false });
});

it("uses the projected selection for All without consulting the local call or owner indexes", () => accountFixture(({ contexts }) => {
  const all = contexts[3]!, sources = all.sources!;
  // Simulate a peer winner that is shadowed in the local graph and absent
  // from its dimension registry. The projected selection is already final.
  const calls = `(SELECT 'peer' AS session_id,'peer-call' AS id,c.ts,c.run_id,c.actor,c.aux_purpose,c.role,c.agent,c.run_name,c.thinking,
    'peer-model' AS model,c.aic,c.price_status,c.input,c.cache_read,c.cache_write,c.output,c.cache_write_1h,c.reasoning,
    c.is_report,1 AS selection_shadowed,c.fingerprint,0 AS copied,c.source_file,c.entry_id,c.source_kind,c.aic_cache_write,
    c.unpriced_reason FROM calls c WHERE c.id='copy')`;
  const projected = { ...sources, projected: true, calls,
    sessions: "(SELECT 'peer' AS id,NULL AS owner_session_id,'Peer' AS name,NULL AS project,NULL AS last_activity)",
    runs: "(SELECT * FROM runs_meta WHERE 0)", ownerRuns: "(SELECT * FROM runs_meta WHERE 0)",
    counters: "(SELECT rowid,* FROM counter_snapshots WHERE 0)",
    countedUsageSql: (predicate: string, columns: string) => `SELECT ${columns} FROM ${calls} c WHERE ${predicate}` };
  const ctx = { ...all, sources: projected };
  const data = overview(ctx);
  expect(data.sessions.rows.map(row => row.id)).toEqual(["peer"]);
  expect(data.models[0]!.style.color).toBe("#f8785c");
  expect(detail(ctx, "peer").total.credits).toBe(5);
  expect(() => detail(ctx, "human")).toThrow("not-found");
  expect(readCorrectedTotal(ctx, { start: at, end: now })).toBe(5);
  expect(route("/api/calibration").handle(ctx, new URLSearchParams())).toMatchObject({ ingestion: { callsToday: 1 }, intervals: [] });
  expect(route("/api/status").handle(ctx, new URLSearchParams())).toMatchObject({ latestCounterAt: null });
}));
