import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { openDb, type Db } from "@spider/db-core";
import { expect, it, onTestFinished } from "vitest";
import { migrateUsageLedger, USAGE_MIGRATIONS } from "../migrate.js";
import { openDashboardReader } from "../dashboard-reader.js";
import { sourcesFor } from "../account-scope.js";
import { DASHBOARD_ROUTES } from "../api-routes.js";
import type { OverviewDataV4, SessionData } from "../dashboard-v4-contract.js";
import { maintainUsageExport } from "../usage-export-writer.js";
import { readUsagePage } from "../usage-export.js";
import { applyUsagePage, failUsageRequest, prepareUsageRequest, type UsagePeer } from "../usage-import.js";
import { maintainUsageProjection, usageProjectionState } from "../usage-projection.js";

const start = Date.UTC(2026, 6, 10);
function fixture() {
  const dir = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, "projection-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "usage.db");
  let db = openDb(file);
  onTestFinished(() => db.close());
  for (const m of USAGE_MIGRATIONS.filter(m => m.version <= 9)) { db.exec(m.sql); m.apply?.(db.raw); }
  db.pragma("user_version = 9");
  db.exec(`INSERT OR REPLACE INTO ledger_metadata VALUES ('backfill-state','complete')`);
  const peer = db.prepare("SELECT 'remote' AS peer,collector AS source,generation FROM usage_source").get() as UsagePeer;
  return { db, file, peer, project: () => migrateUsageLedger(db),
    reopen() { db.close(); return db = openDb(file); } };
}
function call(db: Db, id: string, run: string | null, input: number, mode: "report" | "copy" | "native" = "native") {
  db.prepare(`INSERT INTO calls(id,entry_id,source_file,source_generation,ts,actor,source_kind,aggregate,run_id,
    copied,response_id,input,output,cache_read,cache_write,price_status,unpriced_reason,counted,fingerprint,
    session_id,raw_provider,provider,model,project,pi_cost)
    VALUES (@id,@id,@id,0,@ts,@actor,@kind,@report,@run,@copy,@response,@input,0,0,0,'unpriced','unknown-model',1,@id,
    'session','github-copilot','github-copilot','gpt-5-mini','private',5)`).run({ id, input, run, ts: start + 5000,
    actor: run ? 'subagent' : 'parent', kind: mode === 'report' ? 'report' : 'transcript', report: Number(mode === 'report'),
    copy: Number(mode === 'copy'), response: mode === 'copy' ? 'moved' : id });
}
function publish(db: Db) {
  expect(maintainUsageExport(db, 100, () => true, { at: start, complete: true })).toBe(true);
}
function pull(hub: Db, remote: ReturnType<typeof fixture>, mode: string) {
  publish(remote.db);
  const request = prepareUsageRequest(hub, remote.peer);
  expect(request.request.mode).toBe(mode);
  const page = readUsagePage(remote.db, request.request, 1048576);
  expect(page).toMatchObject({ ok: true, complete: true });
  expect(applyUsagePage(hub, request, page, () => true, start)).toBe('applied');
}
const inputs = (db: Db) => db.prepare('SELECT input FROM usage_projected_calls ORDER BY input').pluck().all();
function drain(db: Db, peers: UsagePeer[], before?: number[]) {
  for (let i = 0; i < 200; i++) {
    if (maintainUsageProjection(db, peers, 2)) return;
    if (before) expect(inputs(db)).toEqual(before);
  }
  throw new Error('Projection did not converge');
}

it("keeps local background purpose private across a published peer projection", () => {
  const hub = fixture(), remote = fixture(), peers = [remote.peer];
  hub.project();
  call(hub.db, "local-status", null, 2);
  hub.db.exec("UPDATE calls SET actor='aux',aux_purpose='ledger-report' WHERE id='local-status'");
  call(remote.db, "remote-status", null, 3);
  call(remote.db, "remote-warmer", null, 5);
  remote.db.exec("UPDATE calls SET actor='aux',aux_purpose='private-purpose-sentinel' WHERE id='remote-status'; UPDATE calls SET actor='warmer' WHERE id='remote-warmer'");
  publish(hub.db); publish(remote.db);
  const request = prepareUsageRequest(hub.db, remote.peer), page = readUsagePage(remote.db, request.request, 1048576);
  expect(JSON.stringify(page)).not.toContain("private-purpose-sentinel");
  expect(applyUsagePage(hub.db, request, page, () => true, start)).toBe("applied");
  drain(hub.db, peers);
  const reader = openDashboardReader(hub.file, { instanceId: "fixture", serverBuild: "fixture", now: () => start + 11000,
    accountPolicy: () => ({ agents: peers, aliases: new Map() }), calibrationMode: () => "off" })!;
  onTestFinished(() => reader.close());
  const data = reader.snapshot(ctx => DASHBOARD_ROUTES.find(route => route.path === "/api/overview")!.handle(ctx, new URLSearchParams()) as OverviewDataV4);
  expect(data.background).toBeDefined();
  expect(data.background!.find(row => row.purpose === "status")!.value).toMatchObject({ calls: 1, tokens: { input: 2 } });
  expect(data.background!.find(row => row.purpose === "other")!.value).toMatchObject({ calls: 1, tokens: { input: 3 } });
  expect(data.background!.find(row => row.purpose === "warming")!.value).toMatchObject({ calls: 1, tokens: { input: 5 } });
  expect(JSON.stringify(data)).not.toContain("private-purpose-sentinel");
});

it('falls back to local usage with an explicit incomplete status when a cross-source graph is too large', () => {
  const hub = fixture(), remote = fixture();
  let db = hub.db, peers = [remote.peer];
  hub.project(); call(db, 'local', null, 2); publish(db);
  call(remote.db, 'remote', null, 5); pull(db, remote, 'snapshot'); drain(db, peers);
  const reader = openDashboardReader(hub.file, { instanceId: 'limit', serverBuild: 'fixture', now: () => start,
    accountPolicy: () => ({ agents: peers, aliases: new Map() }), calibrationMode: () => 'auto' })!;
  onTestFinished(() => reader.close());
  const view = () => reader.snapshot(ctx => {
    const sql = sourcesFor(ctx).countedUsageSql('1', 'c.input,c.run_id,c.is_report,c.source_file');
    return { inputs: ctx.db.prepare(`SELECT input FROM (${sql}) ORDER BY input`).pluck().all(), stale: ctx.status().ingest.stale };
  });
  expect(view().inputs).toEqual([2, 5]);
  const local = hub.peer.source, foreign = remote.peer.source;
  db.exec(`WITH RECURSIVE n(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM n WHERE i<32999)
    INSERT INTO usage_projection_edge(node,alias) SELECT CASE WHEN i%2=0 THEN '${local}' ELSE '${foreign}' END
      || ':call:' || printf('%064d',i), '@oversized' FROM n;
    INSERT INTO usage_projection_dirty SELECT node FROM usage_projection_edge WHERE alias='@oversized' LIMIT 1;
    UPDATE usage_projection_state SET target=published WHERE id=1;`);
  expect(maintainUsageProjection(db, peers, 512)).toBe(true);
  db = hub.reopen();
  expect(usageProjectionState(db, peers, start)).toMatchObject({ ready: false, complete: false, failure: 'selection-limit' });
  expect(view()).toEqual({ inputs: [2], stale: true });
  expect(maintainUsageProjection(db, peers, 512)).toBe(true);
  peers = [{ peer: 'absent', source: 'f'.repeat(32), generation: 'e'.repeat(32) }];
  drain(db, peers);
  expect(usageProjectionState(db, peers, start)).toMatchObject({ ready: true, complete: false, failure: null });
  expect(view().inputs).toEqual([2]);
});

it('contains an oversized graph built from real shared pages', () => {
  const hub = fixture(), remote = fixture(), db = hub.db, peers = [remote.peer];
  hub.project(); call(db, 'local', null, 2);
  db.exec("UPDATE calls SET response_id='shared'"); publish(db);
  remote.db.exec(`WITH RECURSIVE n(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM n WHERE i<4699)
    INSERT INTO calls(id,entry_id,source_file,source_generation,ts,actor,source_kind,aggregate,run_id,parent_run_id,
      copied,response_id,input,output,cache_read,cache_write,price_status,unpriced_reason,counted,fingerprint,
      session_id,raw_provider,provider,model,execution_machine,managed_entry_key)
    SELECT printf('call-%d',i),printf('entry-%d',i),'transcript',0,${start}+i,'subagent','transcript',0,
      printf('run-%d',i),printf('parent-%d',i),0,'shared',1,0,0,0,'unpriced','unknown-model',1,
      printf('fingerprint-%d',i),'session','github-copilot','github-copilot','gpt-5-mini',
      'fixture-machine',printf('managed-%d',i) FROM n`);
  let done = false;
  for (let i = 0; i < 100 && !done; i++) done = maintainUsageExport(remote.db, 512, () => true, { at: start, complete: true });
  expect(done).toBe(true);
  let complete = false;
  for (let i = 0; i < 20 && !complete; i++) {
    const request = prepareUsageRequest(db, remote.peer);
    const page = readUsagePage(remote.db, request.request, 1048576);
    if (!page.ok) throw new Error('Expected a synthetic page');
    expect(applyUsagePage(db, request, page, () => true, start)).toBe('applied');
    complete = page.complete;
  }
  expect(complete).toBe(true);
  let failed = false;
  for (let i = 0; i < 100 && !failed; i++) {
    maintainUsageProjection(db, peers, 512);
    failed = usageProjectionState(db, peers, start).failure === 'selection-limit';
  }
  expect(failed).toBe(true);
  expect(usageProjectionState(db, peers, start)).toMatchObject({ ready: false, complete: false });
  expect(maintainUsageProjection(db, peers, 512)).toBe(true);
  expect(db.prepare('SELECT input FROM calls').pluck().all()).toEqual([2]);
});

it('publishes 6,000 calls across independent subagent runs and retains healthy peer coverage', () => {
  const hub = fixture(), remote = fixture(), db = hub.db, peers = [remote.peer];
  hub.project();
  db.exec(`WITH RECURSIVE n(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM n WHERE i<5999)
    INSERT INTO calls(id,entry_id,source_file,source_generation,ts,actor,source_kind,aggregate,run_id,
      copied,response_id,input,output,cache_read,cache_write,price_status,unpriced_reason,counted,fingerprint,
      session_id,raw_provider,provider,model,execution_machine,managed_entry_key)
    SELECT printf('call-%d',i),printf('entry-%d',i),'one-transcript',0,${start}+i,
      'subagent','transcript',0,printf('run-%d',i/150),0,printf('response-%d',i),1,0,0,0,'unpriced',
      'unknown-model',1,printf('fingerprint-%d',i),'session','github-copilot','github-copilot','gpt-5-mini',
      'fixture-machine',printf('managed-%d',i) FROM n`);
  let exported = false;
  for (let i = 0; i < 100 && !exported; i++) exported = maintainUsageExport(db, 512, () => true, { at: start, complete: true });
  expect(exported).toBe(true);
  call(remote.db, 'healthy', null, 5); pull(db, remote, 'snapshot');
  let done = false;
  for (let i = 0; i < 100 && !done; i++) done = maintainUsageProjection(db, peers, 512);
  expect(done).toBe(true);
  expect(db.prepare('SELECT count(*) AS calls,sum(input) AS input FROM usage_projected_calls').get()).toEqual({ calls: 6001, input: 6005 });
  expect(usageProjectionState(db, peers, start)).toMatchObject({ ready: true, complete: true });
});

it('recovers covered detail across sources and publishes one cut after restart', () => {
  const hub = fixture(), remote = fixture(), peers = [remote.peer];
  let db = hub.db;
  call(db, 'report', 'r', 10, 'report'); call(db, 'child', 'child', 20); call(db, 'copy', null, 30, 'copy');
  db.exec(`INSERT INTO coverage_edges VALUES ('r','child','transcript');
    INSERT INTO sessions(id,owner_session_id,name,name_source,name_order) VALUES ('session','owner','private','name',0);
    INSERT INTO runs_meta(id,db_path,session_id,name,ended_at) VALUES ('child','private','session','private',${start + 6000});`);
  publish(db); hub.project();
  call(remote.db, 'native', 'r', 40); call(remote.db, 'moved', null, 30);
  pull(db, remote, 'snapshot'); drain(db, peers);
  expect(inputs(db)).toEqual([20, 30, 40]);
  expect(db.prepare(`SELECT c.project,c.pi_cost,s.name,r.name AS run FROM usage_projected_calls c
    JOIN usage_projected_sessions s ON c.session_id=s.id JOIN usage_projected_runs_meta r ON r.id=c.run_id
    WHERE s.owner_session_id IS NOT NULL AND c.input=20`).get()).toEqual({ project: 'private', pi_cost: 5, name: 'private', run: 'private' });
  expect(db.prepare('SELECT aic FROM usage_projected_calls WHERE input=40').pluck().get()).toBeCloseTo(0.001, 8);
  expect(db.prepare(`SELECT local_id FROM usage_projected_links WHERE local_id IS NOT NULL ORDER BY 1`).pluck().all()).toEqual(['child','copy']);
  expect(db.prepare('SELECT count(*) FROM usage_export_queue').pluck().get()).toBe(0);
  const prior = usageProjectionState(db, peers, start);
  expect(prior).toMatchObject({ ready: true, complete: true, pending: false });
  remote.db.exec('DELETE FROM calls'); pull(db, remote, 'delta');
  expect(usageProjectionState(db, peers, start)).toMatchObject({ ready: true, pending: true, complete: false });
  expect(maintainUsageProjection(db, peers, 1)).toBe(false);
  db = hub.reopen();
  let checks = 0;
  expect(maintainUsageProjection(db, peers, 100, () => ++checks === 1)).toBe(false);
  expect(inputs(db)).toEqual([20, 30, 40]);
  drain(db, peers, [20, 30, 40]);
  expect(inputs(db)).toEqual([10, 30]);
  expect(db.prepare('SELECT count(*) FROM usage_projected_coverage').pluck().get()).toBe(1);
  expect(usageProjectionState(db, peers, start).revision).not.toBe(prior.revision);
  db.exec("UPDATE coverage_edges SET evidence='unknown'"); publish(db); drain(db, peers);
  expect(db.prepare("SELECT input FROM usage_projected_calls WHERE possible_overlap=1 ORDER BY input").pluck().all()).toEqual([10, 20]);
  db.exec('DELETE FROM coverage_edges'); publish(db); drain(db, peers);
  expect(inputs(db)).toEqual([10, 20, 30]);
  expect(usageProjectionState(db, [], start).ready).toBe(false);
  expect(maintainUsageProjection(db, [], 1)).toBe(true);
});

function observed(remote: ReturnType<typeof fixture>, id: string, input: number, account: string) {
  call(remote.db, id, null, input);
  const epoch = `${remote.peer.source}:${remote.peer.generation}:clock`;
  remote.db.exec(`INSERT INTO live_witnesses VALUES ('entry',${start+5100},'${epoch}',5100);
    INSERT INTO call_occurrences(occurrence,call_id,source_generation,at,request_started_at,proof,copied,aggregate,entry_key,payload_hash,retained)
    VALUES ('turn','${id}',0,${start+5000},${start+4900},'unknown',0,0,'entry','payload',1)`);
  for (const [n, t] of [[1,0],[2,10000]] as const) {
    remote.db.exec(`INSERT INTO counter_snapshots VALUES (${start+t+5},'${account}',${n},100,${100-n},'2026-08-01','{}');
      INSERT INTO poll_attempts(attempt_id,source_sequence,state,clock_epoch,start_mono,finish_mono,started_at,finished_at,
        interval_ms,sampled_at,login,credits_used,entitlement,remaining,reset_date)
      VALUES ('poll${n}',${n},'ok','${epoch}',${t},${t+10},${start+t},${start+t+10},6000,${start+t+5},'${account}',${n},100,${100-n},'2026-08-01')`);
  }
}

it('links the inferred payer to source-specific attempts and invalidates a late reading', () => {
  const hub = fixture(), remote = fixture(), db = hub.db, peers = [remote.peer];
  hub.project(); publish(db); observed(remote, 'moved', 25, 'sample');
  pull(db, remote, 'snapshot'); drain(db, peers);
  expect(db.prepare(`SELECT h.kind,h.reset_date,a.id,l.sampled_at,r.source FROM usage_projected_account_history h
    JOIN usage_projected_accounts a USING(account) JOIN usage_projected_poll_attempts l ON h.left_id=l.attempt_id
    JOIN usage_projected_poll_attempts r ON h.right_id=r.attempt_id`).get()).toEqual({ kind: 'inferred', reset_date: '2026-08-01',
    id: expect.stringMatching(/^[a-f0-9]{64}$/), sampled_at: start+5, source: remote.peer.source });
  expect(db.prepare('SELECT ts FROM usage_projected_counter_snapshots ORDER BY ts').pluck().all()).toEqual([start+5,start+10005]);
  expect(db.prepare('SELECT * FROM counter_snapshots').all()).toEqual([]);
  // A missing witness cannot prove origin, but a contrary machine is still
  // a conflict. The collector can correct that fact without editing a call.
  call(db, "moved", null, 25);
  db.exec(`UPDATE usage_source SET machine='local';
    INSERT INTO call_occurrences(occurrence,call_id,source_generation,at,machine,proof,copied,aggregate,payload_hash,retained)
    VALUES ('other','moved',0,${start+5000},'different','segment',0,0,'payload',1)`);
  publish(db); drain(db, peers);
  expect(db.prepare("SELECT account,reason FROM usage_projected_account_history").get()).toEqual({ account: null, reason: "conflict" });
  db.exec("UPDATE usage_source SET machine='different'"); publish(db); drain(db, peers);
  expect(db.prepare("SELECT account FROM usage_projected_account_history").pluck().get()).toBe("sample");
  db.exec("DELETE FROM calls; DELETE FROM call_occurrences"); publish(db); drain(db, peers);
  remote.db.exec(`INSERT INTO counter_snapshots VALUES (${start+1000},'other',1,100,99,'2026-08-01','{}')`);
  pull(db, remote, 'delta'); drain(db, peers);
  expect(db.prepare('SELECT account,reason FROM usage_projected_account_history').get()).toEqual({ account: null, reason: 'barrier' });
  remote.db.exec("DELETE FROM counter_snapshots WHERE account_login='other'");
  pull(db, remote, 'delta'); drain(db, peers);
  expect(db.prepare("SELECT account FROM usage_projected_accounts").pluck().all()).toEqual(["sample"]);
  expect(db.prepare("SELECT account FROM usage_projected_account_history").pluck().get()).toBe("sample");
  remote.db.exec("UPDATE poll_attempts SET login='other' WHERE source_sequence=2");
  pull(db, remote, 'delta'); drain(db, peers);
  expect(db.prepare("SELECT account,reason FROM usage_projected_account_history").get()).toEqual({ account: null, reason: "login" });
  failUsageRequest(db, prepareUsageRequest(db, remote.peer), 'offline');
  expect(usageProjectionState(db, peers, start)).toMatchObject({ ready: true, complete: false });
  const missing = [{ ...remote.peer, peer: 'missing', source: 'f'.repeat(32) }];
  expect(usageProjectionState(db, missing, start).ready).toBe(false);
  drain(db, missing);
  expect(inputs(db)).toEqual([]);
  expect(usageProjectionState(db, missing, start)).toMatchObject({ ready: true, complete: false });
});

it("filters a published three-collector cut by charge and drops a disabled peer immediately", () => {
  const hub = fixture(), east = fixture(), west = fixture();
  west.peer.peer = "west";
  let agents = [east.peer, west.peer];
  hub.project();
  expect(hub.db.prepare("SELECT name FROM sqlite_master WHERE name='usage_projected_calls'").pluck().get()).toBe("usage_projected_calls");
  observed(hub, "local", 14, "seat-a");
  call(hub.db, "copy", null, 5, "copy");
  call(hub.db, "unproven", null, 2);
  observed(east, "moved", 5, "seat-b");
  observed(west, "separate", 7, "seat-b");
  publish(hub.db); pull(hub.db, east, "snapshot"); pull(hub.db, west, "snapshot");
  drain(hub.db, agents);
  const reader = openDashboardReader(hub.file, { instanceId: "combined", serverBuild: "test", now: () => start + 11000,
    calibrationMode: () => "auto", accountPolicy: () => ({ agents, aliases: new Map([["seat-a", "One"], ["seat-b", "Two"]]) }),
    ingestStatus: () => ({ role: "owner", lastIngestAt: start + 10000, backfill: "complete", errorCode: null }) })!;
  onTestFinished(() => reader.close());
  const options = reader.snapshot(ctx => ctx.accountOptions!());
  const a = options.find(o => o.label === "One")!.id, b = options.find(o => o.label === "Two")!.id;
  const read = (account?: string) => reader.snapshot(ctx => {
    const src = sourcesFor(ctx);
    const sql = src.countedUsageSql("c.ts>=?", "c.id,c.input,c.run_id,c.is_report,c.source_file", "calls_period_read");
    const rows = ctx.db.prepare(`SELECT id,input FROM (${sql}) ORDER BY input`).all(start) as {id:string;input:number}[];
    return { inputs: rows.map(x => x.input), keys: [...src.chargeKeys(rows.map(x => x.id)).values()].map(k => k.accountId).sort(),
      readings: ctx.db.prepare(`SELECT count(*) FROM ${src.counters}`).pluck().get(), revision: ctx.revision };
  }, account);
  expect(read(a)).toMatchObject({ inputs: [14], keys: [a], readings: 2 });
  const shared = read(b);
  expect(shared).toMatchObject({ inputs: [5, 7], keys: [b, b], readings: 4 });
  expect(read("unknown")).toMatchObject({ inputs: [2], keys: [], readings: 0 });
  expect(read().inputs).toEqual([2, 5, 7, 14]);
  for (const account of [a, "unknown"]) {
    const plan = reader.snapshot(ctx => {
      const predicate = sourcesFor(ctx).callPredicate("c");
      return ctx.db.prepare(`EXPLAIN QUERY PLAN SELECT c.id FROM usage_projected_calls c WHERE ${predicate}`).all() as { detail: string }[];
    }, account);
    expect(plan.map(row => row.detail).join(" ")).toContain("CORRELATED SCALAR SUBQUERY");
  }
  function route(path: string, account?: string, id?: string) {
    return reader.snapshot(ctx => DASHBOARD_ROUTES.find(r => r.path === path)!.handle(ctx, new URLSearchParams(), id), account);
  }
  for (const [id, calls, input] of [[a, 1, 14], [b, 2, 12], ["unknown", 1, 2], [undefined, 4, 28]] as const) {
    const page = route("/api/overview", id) as OverviewDataV4;
    expect(page.total).toMatchObject({ calls, tokens: { input } });
    if (id === b) expect(page.pace.counterRead).toEqual({ at: start + 10005, old: false });
    if (id === undefined) {
      expect(page.balances).toMatchObject({ total: 4, complete: true, asOf: start + 10005 });
      expect(page.balances!.rows).toEqual(expect.arrayContaining([
        expect.objectContaining({ label: "One", used: 2, allowance: 100 }),
        expect.objectContaining({ label: "Two", used: 2, allowance: 100 }),
      ]));
    }
    expect(route("/api/sessions", id)).toEqual(page.sessions);
    const details = page.sessions.rows.map(row => route("/api/session/<id>", id, row.id!) as SessionData);
    expect(details.reduce((n, row) => n + row.total.tokens.input, 0)).toBe(input);
    const calibration = route("/api/calibration", id);
    expect(calibration).toMatchObject({ ingestion: { callsToday: calls } });
    expect(JSON.stringify([page, details, calibration])).not.toMatch(/seat-a|seat-b/);
    expect(route("/api/status", id)).toMatchObject({ lastIngestAt: start });
  }
  failUsageRequest(hub.db, prepareUsageRequest(hub.db, west.peer), "offline");
  expect(route("/api/status", b)).toMatchObject({ lastIngestAt: null });
  expect(route("/api/calibration", b)).toMatchObject({ ingestion: { lastIngestAt: null } });
  expect(route("/api/overview", b)).toMatchObject({ total: { tokens: { input: 12 } } });
  agents = [east.peer];
  expect(read(b).inputs).not.toContain(7);
  expect(read(b).revision).not.toBe(shared.revision);
  expect(route("/api/status", b)).toMatchObject({ lastIngestAt: null });
  drain(hub.db, agents);
  expect(read(b)).toMatchObject({ inputs: [5], readings: 2 });
  expect(route("/api/overview", b)).toMatchObject({ total: { calls: 1, tokens: { input: 5 } } });
  expect(route("/api/status", b)).toMatchObject({ lastIngestAt: start });
});

it("keeps unrelated charges in place and replays a moving snapshot before publication", () => {
  const hub = fixture(), remote = fixture(), db = hub.db, peers = [remote.peer];
  hub.project(); publish(db);
  call(remote.db, "first", null, 1); call(remote.db, "second", null, 2);
  pull(db, remote, "snapshot");
  expect(maintainUsageProjection(db, peers, 1)).toBe(false);
  expect(inputs(db)).toEqual([]);
  remote.db.exec("UPDATE calls SET input=input+10"); pull(db, remote, "delta");
  drain(db, peers);
  expect(inputs(db)).toEqual([11, 12]);
  const stable = () => db.prepare("SELECT rowid,id FROM usage_projected_calls WHERE input=11").get();
  const original = stable();
  remote.db.exec("UPDATE calls SET input=20 WHERE input=12"); pull(db, remote, "delta"); drain(db, peers);
  expect(inputs(db)).toEqual([11, 20]);
  expect(stable()).toEqual(original);
  const plan = db.prepare("EXPLAIN QUERY PLAN SELECT id FROM usage_projected_calls WHERE ts BETWEEN ? AND ? ORDER BY ts,id")
    .all(start, start+10000) as { detail: string }[];
  expect(plan.map(p => p.detail).join(" ")).toMatch(/SEARCH .*period/);
  expect(usageProjectionState(db, peers, start + 1).complete).toBe(false);
  expect(maintainUsageProjection(db, peers, 1)).toBe(true);
});

it("keeps the common coverage time between scheduled pulls without claiming newer data", () => {
  const hub = fixture(), east = fixture(), west = fixture(); west.peer.peer = "west";
  const peers = [east.peer, west.peer];
  hub.project(); publish(hub.db);
  pull(hub.db, east, "snapshot"); pull(hub.db, west, "snapshot"); drain(hub.db, peers);
  const now = start + 180000;
  const reader = openDashboardReader(hub.file, { instanceId: "periodic", serverBuild: "fixture", now: () => now,
    accountPolicy: () => ({ agents: peers, aliases: new Map() }), calibrationMode: () => "auto" })!;
  onTestFinished(() => reader.close());
  const health = () => reader.snapshot(ctx => ctx.status().ingest);
  expect(health()).toMatchObject({ stale: true, lastIngestAt: start, ageMs: 180000 });
  expect(usageProjectionState(hub.db, peers, now - 120000)).toMatchObject({ complete: false, coveredUntil: start });
  failUsageRequest(hub.db, prepareUsageRequest(hub.db, east.peer), "offline");
  expect(health()).toMatchObject({ stale: true, lastIngestAt: null });
});

it("ignores an enrolled copy of the hub without hiding a healthy peer or claiming complete coverage", () => {
  const hub = fixture(), remote = fixture(), db = hub.db;
  const peers = [remote.peer, { ...hub.peer, peer: "copy" }];
  hub.project(); call(db, "local", null, 2); publish(db);
  call(remote.db, "remote", null, 5); pull(db, remote, "snapshot");
  drain(db, peers);
  expect(inputs(db)).toEqual([2, 5]);
  expect(usageProjectionState(db, peers, start)).toMatchObject({ ready: true, complete: false, coveredUntil: null });
  expect(usageProjectionState(db, [remote.peer], start)).toMatchObject({ ready: true, complete: true });
});

it("restores a peer re-enabled during a partial retirement", () => {
  const hub = fixture(), remote = fixture(), db = hub.db, peers = [remote.peer];
  hub.project(); publish(db);
  call(remote.db, "first", null, 2); call(remote.db, "second", null, 3);
  pull(db, remote, "snapshot"); drain(db, peers);
  expect(inputs(db)).toEqual([2, 3]);
  const other = [{ peer: "other", source: "e".repeat(32), generation: "a".repeat(32) }];
  expect(maintainUsageProjection(db, other, 1)).toBe(false);
  expect(usageProjectionState(db, other, start).ready).toBe(false);
  drain(db, peers);
  expect(inputs(db)).toEqual([2, 3]);
});

it("tracks local private metadata edits without creating export facts or recharging a duplicate", () => {
  const hub = fixture(), remote = fixture(), db = hub.db, peers = [remote.peer];
  hub.project(); publish(db); call(remote.db, "moved", null, 1); pull(db, remote, "snapshot"); drain(db, peers);
  call(db, "copy", null, 1, "copy");
  db.exec(`INSERT INTO sessions(id,name,name_source,name_order) VALUES('session','before','name',0)`);
  publish(db); drain(db, peers);
  expect(inputs(db)).toEqual([1]);
  expect(db.prepare("SELECT pi_cost FROM usage_projected_calls").pluck().get()).toBe(5);
  db.exec("UPDATE sessions SET name='after'; UPDATE calls SET project='changed'");
  expect(db.prepare("SELECT * FROM usage_export_queue").all()).toEqual([]);
  drain(db, peers);
  expect(db.prepare("SELECT name FROM usage_projected_sessions").pluck().get()).toBe("after");
  expect(db.prepare("SELECT project FROM usage_projected_calls").pluck().get()).toBe("changed");
  db.exec("UPDATE calls SET input=3"); publish(db); drain(db, peers);
  expect(inputs(db)).toEqual([]);
  db.exec("DELETE FROM calls"); publish(db); drain(db, peers);
  expect(inputs(db)).toEqual([1]);
});

it("keeps a staged delta out of the cut and reports pending coverage", () => {
  const hub = fixture(), remote = fixture(), db = hub.db, peers = [remote.peer];
  hub.project(); publish(db);
  call(remote.db, "one", null, 1); call(remote.db, "two", null, 2);
  pull(db, remote, "snapshot"); drain(db, peers);
  remote.db.exec("UPDATE calls SET input=input+10"); publish(remote.db);
  const request = prepareUsageRequest(db, remote.peer);
  const page = readUsagePage(remote.db, request.request, 1048576);
  if (!page.ok || page.mode !== "delta" || page.changes.length < 2) throw new Error("Expected delta");
  const next = page.changes[0].revision;
  expect(applyUsagePage(db, request, { ...page, changes: page.changes.slice(0,1), complete: false, next }, () => true, start)).toBe("applied");
  drain(db, peers);
  expect(inputs(db)).toEqual([1, 2]);
  expect(usageProjectionState(db, peers, start)).toMatchObject({ ready: true, pending: true, complete: false });
  const rest = prepareUsageRequest(db, remote.peer);
  expect(applyUsagePage(db, rest, readUsagePage(remote.db, rest.request, 1048576), () => true, start)).toBe("applied");
  drain(db, peers);
  expect(inputs(db)).toEqual([11, 12]);
  expect(usageProjectionState(db, peers, start)).toMatchObject({ ready: true, pending: false, complete: true });
});

it("does not mix a newer local price or model into an older journal cut", () => {
  const hub = fixture(), db = hub.db, peers = [{ peer: "absent", source: "b".repeat(32), generation: "c".repeat(32) }];
  call(db, "local", null, 1); publish(db); hub.project();
  db.exec("UPDATE calls SET model='private-model',pi_cost=11,input=2");
  drain(db, peers);
  expect(usageProjectionState(db, peers, start)).toMatchObject({ ready: true, pending: true, complete: false });
  const price = () => db.prepare("SELECT input,model,pi_cost FROM usage_projected_calls").get();
  expect(price()).toEqual({ input: 1, model: "gpt-5-mini", pi_cost: null });
  publish(db); drain(db, peers);
  expect(price()).toEqual({ input: 2, model: "private-model", pi_cost: 11 });
});
