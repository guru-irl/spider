import { EventEmitter } from 'node:events';
import type { MessagePort } from 'node:worker_threads';
import { join } from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { openDb } from '@spider/db-core';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { DashboardReader } from '../dashboard-contract.js';
import { bootUsageWorker, type UsageWorkerDependencies } from '../worker-entry.js';
import { UsageRuntime, type UsageWorker } from '../runtime.js';
import { createPanelUsageReader } from '../panel-usage.js';
import { openUsageLedger, type UsageLedger } from '../ledger.js';
import { USAGE_MIGRATIONS, upgradeUsage } from '../migrate.js';
import { USAGE_LEASE_SCHEMA, USAGE_SCHEMA_VERSION } from '../schema.js';
import { acquireUsageLease, type Lease } from '../lease.js';
import type { UsageWorkerCommand, UsageWorkerEvent } from '../protocol.js';
import { createDashboardFixture, dashboardBatch, dashboardCall, DASHBOARD_DAY as DAY, DASHBOARD_MONTH as START, type DashboardFixture } from './fixtures/dashboard-ledger.js';
import { assertCallPlans, callPassQueries, captureQueries, explainQueries } from './fixtures/dashboard-plan.js';
import { correctionCases, seedCorrectionCase } from './fixtures/single-account-cases.js';

// The message handler is exercised inline; only its thread-identity guard is replaced.
vi.mock('node:worker_threads', async original => ({ ...await original<typeof import('node:worker_threads')>(), isMainThread: false }));
const work = vi.hoisted(() => ({ totals: 0, fits: 0, opened: 0, closed: 0, panelOpened: 0, ownership: 0, inspections: 0, historyPasses: 0, failRead: false, failClose: false, tinyTempCache: false, deltaPlans: [] as string[],
  writable: undefined as UsageLedger | undefined, readers: [] as DashboardReader[] }));
vi.mock('../ledger.js', async original => {
  const actual = await original<typeof import('../ledger.js')>();
  return { ...actual, openUsageLedger: (...args: Parameters<typeof actual.openUsageLedger>) => {
    const ledger = actual.openUsageLedger(...args); work.writable = ledger; return ledger;
  }, openUsageLedgerReadOnly: (...args: Parameters<typeof actual.openUsageLedgerReadOnly>) => {
    const ledger = actual.openUsageLedgerReadOnly(...args);
    if (ledger) {
      const inspect = ledger.leases.inspect.bind(ledger.leases);
      ledger.leases.inspect = (...args) => { work.inspections++; return inspect(...args); };
    }
    return ledger;
  } };
});
vi.mock('../dashboard-reader.js', async original => {
  const actual = await original<typeof import('../dashboard-reader.js')>();
  return { ...actual, openDashboardReader: (...args: Parameters<typeof actual.openDashboardReader>) => {
    const reader = actual.openDashboardReader(...args);
    if (!reader) return reader;
    work.opened++; if (args[1].instanceId === 'herdr-panel') work.panelOpened++; work.readers.push(reader);
    return { ...reader, snapshot<T>(read: Parameters<DashboardReader['snapshot']>[0]): T {
      if (work.failRead) throw new Error('injected read failure');
      return reader.snapshot(ctx => {
        if (work.tinyTempCache) { ctx.db.pragma('temp_store=FILE'); ctx.db.pragma('temp.cache_size=5'); }
        const measured = { ...ctx };
        const captured = captureQueries(measured, () => read(measured));
        // MAX(rowid) seeks the last row without walking the ledger.
        const plans = explainQueries(ctx.db, captured.queries.filter(query => query.sql !== 'SELECT COALESCE(MAX(rowid),0) AS id FROM calls'));
        assertCallPlans(plans);
        work.deltaPlans.push(...explainQueries(ctx.db, captured.queries.filter(query => query.sql.includes("c.rowid>@cursor"))).map(plan => plan.detail));
        work.fits += callPassQueries(ctx.db, captured.queries.filter(query => query.calibration !== undefined)).length;
        work.ownership += callPassQueries(ctx.db, captured.queries.filter(query => query.sql.includes('AS own FROM json_each'))).length;
        work.historyPasses += callPassQueries(ctx.db, captured.queries.filter(query => /\b(SUM|COUNT)\(/i.test(query.sql))).length;
        work.totals += captured.queries.filter(query => query.sql.includes('COUNT(aic)') && !query.sql.includes('@sessions')).length;
        return captured.value as T;
      });
    }, close() { work.closed++; reader.close(); if (work.failClose) { work.failClose = false; throw new Error('injected close failure'); } } };
  } };
});
class Port extends EventEmitter {
  events: UsageWorkerEvent[] = [];
  closed = false;
  postMessage(event: UsageWorkerEvent) { this.events.push(event); }
  close() { this.closed = true; }
}
let f: DashboardFixture, p: Port, lease: Lease, clock: number;
const runtimes: UsageRuntime[] = [];
// Keep the single-login fixture inside the local counter freshness window.
const now = START + 3 * DAY + 360_000;
beforeEach(() => {
  vi.useFakeTimers();
  Object.assign(work, { totals: 0, fits: 0, opened: 0, closed: 0, panelOpened: 0, ownership: 0, inspections: 0, historyPasses: 0, failRead: false, failClose: false, tinyTempCache: false, deltaPlans: [], writable: undefined, readers: [] });
  clock = now;
  f = createDashboardFixture(false); p = new Port();
  const price = (aic: number) => ({ status: 'priced' as const, aic,
    components: { input: aic, cacheRead: 0, cacheWrite: 0, output: 0 }, rateVersion: 'fixture', tier: 'fixture', confidence: 'estimated' as const });
  f.ledger.apply(dashboardBatch([
    dashboardCall('other-first', { ts: START + DAY + 1, sessionId: 'other', price: price(300) }),
    dashboardCall('other-second', { ts: START + 2 * DAY + 1, sessionId: 'other', price: price(300) }),
    dashboardCall('own', { ts: START + 3 * DAY + 1, sessionId: 'human', price: price(10) }),
  ]));
  for (let day = 1; day <= 3; day++) f.ledger.insertCounter({ ts: START + day * DAY,
    creditsUsed: 1000 + (day - 1) * 150, accountLogin: 'fixture-account', resetDate: '2026-11-01', raw: {} });
  lease = acquireUsageLease(f.ledger, 'ingest', 'stalled-owner', () => now, 600000)!;
});
afterEach(async () => {
  const stops = runtimes.splice(0).map(runtime => runtime.stop());
  await vi.advanceTimersByTimeAsync(0); await Promise.all(stops);
  p.emit('message', { type: 'stop' }); await vi.advanceTimersByTimeAsync(0);
  lease.release(); f.close(); vi.useRealTimers(); vi.restoreAllMocks();
});
async function boot(discover: NonNullable<UsageWorkerDependencies['discover']> = async () => { throw new Error('follower must not discover'); }) {
  await bootUsageWorker(p as unknown as MessagePort, { type: 'start', owner: 'follower', child: false, poll: false, roots: {
    ledgerFile: f.file, registryDb: join(f.root, 'absent.db'), sessionsDir: join(f.root, 'sessions'), authPath: join(f.root, 'auth.json'), leaseDir: join(f.root, 'leases'),
  } }, { now: () => clock, discover });
  await vi.advanceTimersByTimeAsync(0);
}
function panel(at = now, sessionId = 'human', budget = 5000) {
  const requestId = p.events.length;
  p.emit('message', { type: 'panel-usage', requestId, now: at, sessionId, budget });
  const response = p.events.at(-1);
  if (response?.type !== 'panel-usage' || response.requestId !== requestId) throw new Error('missing panel response');
  return response.data;
}
it.each(correctionCases)('keeps main\'s panel correction for $name', scenario => {
  seedCorrectionCase(f, scenario);
  const reader = createPanelUsageReader(f.file);
  try { expect(reader.read(scenario.now, 'parent-session', 5000, 'auto')?.monthCost.credits).toBe(scenario.month); }
  finally { reader.close(); }
});

it('drops a cached panel correction when a second login appears', () => {
  const scenario = correctionCases[0]!; seedCorrectionCase(f, scenario);
  const reader = createPanelUsageReader(f.file);
  try {
    expect(reader.read(scenario.now, 'parent-session', 5000, 'auto')?.monthCost.credits).toBe(300);
    f.ledger.insertCounter({ ts: scenario.now, creditsUsed: 2, accountLogin: 'synthetic-b', resetDate: '2026-11-01', raw: {} });
    expect(reader.read(scenario.now, 'parent-session', 5000, 'auto')?.monthCost.credits).toBe(600);
  } finally { reader.close(); }
});

it('drops the prior fit, allowance and budget on equal-time login and reset changes', async () => {
  await boot();
  expect(panel()).toMatchObject({ monthCost: { credits: 5 }, pace: { budget: 5000, used: 1300 } });
  const reading = { ts: START + 3 * DAY, creditsUsed: 9, accountLogin: 'second.invalid', resetDate: '2026-11-01', raw: {} };
  f.ledger.insertCounter({ ...reading, entitlement: 90 });
  const switched = panel();
  expect(switched).toMatchObject({ monthCost: { credits: 10 }, pace: { used: 9, budget: null, scale: 90, ratePerDay: null } });
  expect(JSON.stringify(switched)).not.toContain('second.invalid');
  expect(p.events.filter(event => event.type === 'snapshot').at(-1)?.counter.latest?.creditsUsed).toBe(9);
  f.ledger.insertCounter({ ...reading, resetDate: '2026-10-28', creditsUsed: 2 });
  expect(panel()).toMatchObject({ monthCost: { credits: 10 }, pace: { used: 2, budget: null, scale: null,
    period: { end: Date.parse('2026-10-28') } } });
  f.ledger.insertCounter({ ...reading, accountLogin: 'fixture-account', creditsUsed: 1300 });
  expect(panel()).toMatchObject({ monthCost: { credits: 10 }, pace: { used: 1300, budget: null, scale: null } });
});

it('shows an anonymous reading without binding a budget, but rejects stale or out-of-order readings', async () => {
  await boot();
  expect(panel(now + 3600000)).toMatchObject({ monthCost: { credits: 5 }, pace: { used: null, budget: null }, updatedAt: null });
  f.ledger.insertCounter({ ts: now, creditsUsed: 12, entitlement: 99, resetDate: '2026-11-01', raw: {} });
  expect(panel()).toMatchObject({ pace: { used: 12, allowance: 99, budget: null, ratePerDay: null } });
  f.ledger.insertCounter({ ts: now - 1, creditsUsed: 1301, accountLogin: 'fixture-account', resetDate: '2026-11-01', raw: {} });
  expect(panel()).toMatchObject({ pace: { used: null, budget: null } });
});

it('keeps the last good balance while a poll is pending or failed', async () => {
  f.db.exec(`INSERT INTO poll_attempts(attempt_id,source_sequence,state,finished_at,sampled_at,login,credits_used,reset_date)
    SELECT 'success-'||rowid,rowid,'ok',ts,ts,account_login,credits_used,reset_date FROM counter_snapshots`);
  await boot();
  const expected = { pace: { used: 1300, budget: 5000, ratePerDay: 150 }, updatedAt: START + 3 * DAY };
  expect(panel()).toMatchObject(expected);
  f.db.prepare("INSERT INTO poll_attempts(attempt_id,source_sequence,state,started_at) VALUES('next',4,'pending',?)").run(now);
  expect(panel()).toMatchObject(expected);
  f.db.prepare("UPDATE poll_attempts SET state='failed',finished_at=?,failure_code='unavailable' WHERE attempt_id='next'").run(now);
  expect(panel()).toMatchObject(expected);
  expect(panel(now + 3600000)).toMatchObject({ pace: { used: null, budget: null }, updatedAt: null });
  f.db.prepare(`INSERT INTO poll_attempts(attempt_id,source_sequence,state,finished_at,sampled_at,login,credits_used,reset_date)
    VALUES('different',5,'ok',?,?,'other-synthetic',1,'2026-11-01')`).run(now, now);
  expect(panel()).toMatchObject({ pace: { used: null, budget: null }, updatedAt: null });
});

it('keeps the panel correction across billing periods and after a new poll', async () => {
  f.db.exec('DELETE FROM counter_snapshots');
  f.ledger.insertCounter({ ts: START - 5 * DAY, creditsUsed: 20, accountLogin: 'fixture-account', resetDate: '2026-10-01', raw: {} });
  for (let day = 1; day <= 3; day++) f.ledger.insertCounter({ ts: START + day * DAY,
    creditsUsed: 1000 + (day - 1) * 150, accountLogin: 'fixture-account', resetDate: '2026-11-01', raw: {} });
  await boot();
  expect(panel()).toMatchObject({ monthCost: { credits: 5 }, pace: { used: 1300, ratePerDay: 150, budget: 5000 } });
  f.db.exec(`INSERT INTO poll_attempts(attempt_id,source_sequence,state,finished_at,sampled_at,login,credits_used,reset_date)
    SELECT 'success-'||rowid,rowid,'ok',ts,ts,account_login,credits_used,reset_date FROM counter_snapshots`);
  expect(panel()).toMatchObject({ monthCost: { credits: 5 }, pace: { used: 1300, ratePerDay: 150, budget: 5000 } });
});

it('does not reuse a fit after an equal-time correction changes the login in place', async () => {
  await boot();
  expect(panel()?.monthCost.credits).toBe(5);
  f.db.exec(`UPDATE counter_snapshots SET account_login='replacement.invalid',
    credits_used=1000 + (credits_used-1000)*2`);
  expect(panel()).toMatchObject({ monthCost: { credits: 10 }, pace: { budget: null } });
});

it('ignores imported counters and withholds a global correction once a peer contributes', async () => {
  await boot();
  expect(panel()?.monthCost.credits).toBe(5);
  f.db.exec(`INSERT INTO usage_import_peer(peer,source,generation,enrollment,request_id,request,stage,active,through,highest,last_success)
      VALUES ('peer.invalid','foreign','first','enrolled','request','{}','next','image',1,1,1);
    INSERT INTO usage_import_head(image,kind,key,latest) VALUES ('image','reading','remote',1)`);
  f.db.prepare(`INSERT INTO usage_import_version(source,generation,revision,kind,key,fact)
    VALUES ('foreign','first',1,'reading','remote',?)`).run(JSON.stringify({ login: 'foreign.invalid', sampledAt: now, creditsUsed: 99, entitlement: 900, remaining: 801, resetDate: '2026-11-01' }));
  expect(panel()).toMatchObject({ monthCost: { credits: 10 }, pace: { used: 1300, budget: 5000 }, updatedAt: START + 3 * DAY });
  f.db.exec('DELETE FROM counter_snapshots');
  expect(panel()).toMatchObject({ monthCost: { credits: 10 }, pace: { used: null, budget: null }, updatedAt: null });
});

it('does not inherit a previous reset allowance at the same timestamp', async () => {
  await boot();
  const reading = { ts: START + 3 * DAY, creditsUsed: 1300, accountLogin: 'fixture-account', raw: {} };
  f.ledger.insertCounter({ ...reading, entitlement: 4000, resetDate: '2026-11-01' });
  expect(panel()?.pace.allowance).toBe(4000);
  f.ledger.insertCounter({ ...reading, creditsUsed: 8, resetDate: '2026-10-28' });
  expect(panel()).toMatchObject({ monthCost: { credits: 10 }, pace: { used: 8, allowance: null, ratePerDay: null } });
});

it('does not aggregate whole-account fallback totals when counter history supplies cost and rate', async () => {
  // Reintroducing unconditional month/window projections reads unrelated calls twice per request.
  await boot();
  const value = panel();
  expect(value?.monthCost).toEqual({ credits: 5, label: '5' });
  expect(value?.pace).toMatchObject({ used: 1300, ratePerDay: 150, usedSource: 'counter', rateSource: 'counter' });
  expect(work.totals).toBe(0);
});
it('reuses calibrated evidence across unchanged panel messages and lease heartbeat writes', async () => {
  // Reopening the dashboard reader drops its calibration cache and repeats historical call passes.
  await boot();
  expect(panel()?.monthCost.credits).toBe(5);
  expect(work.fits).toBeGreaterThan(0);
  const fits = work.fits;
  for (let second = 1; second <= 10; second++) {
    f.db.exec("UPDATE leases SET expires_at=expires_at+1 WHERE name='ingest'");
    await vi.advanceTimersByTimeAsync(1000);
    expect(panel(now + second * 1000)?.monthCost.credits).toBe(5);
  }
  expect(work.fits - fits).toBe(0);
  p.emit('message', { type: 'stop' }); await vi.advanceTimersByTimeAsync(0);
  expect(p.closed).toBe(true);
  expect(work.closed).toBe(work.opened);
});
it.each([['human', 5], ['new-session', 0]] as const)('does not re-probe unrelated identities for an unchanged %s panel', async (sessionId, credits) => {
  // Rebuilding scopeFor on each message repeats identity reads for every historical session.
  await boot();
  expect(panel(now, sessionId)?.monthCost.credits).toBe(credits);
  expect(work.ownership).toBeGreaterThan(0);
  const probes = work.ownership;
  for (let second = 1; second <= 10; second++) {
    await vi.advanceTimersByTimeAsync(1000);
    expect(panel(now + second * 1000, sessionId)?.monthCost.credits).toBe(credits);
  }
  expect(work.ownership - probes).toBe(0);
});
it('keeps ownership of distinct call pairs when a later time range becomes visible', async () => {
  const session = (id: string) => ({ id, ownerSessionId: null, name: id, nameSource: 'name' as const,
    project: null, firstActivity: START, lastActivity: now, nameOrder: 1 });
  const run = (id: string, sessionId: string, dbPath: string) => ({ id, dbPath, project: null, repo: null, sessionId,
    parentRunId: null, agent: null, role: 'worker', name: id, model: null, thinking: null, phase: null, startedAt: null, endedAt: null });
  f.ledger.apply(dashboardBatch([
    dashboardCall('unknown-run', { sessionId: 'human', runId: 'missing-run', actor: 'subagent', ts: now + 1000 }),
    dashboardCall('other-run', { sessionId: 'human', runId: 'other-run', actor: 'subagent', ts: now + 1001 }),
    dashboardCall('ambiguous-run', { sessionId: 'human', runId: 'ambiguous-run', actor: 'subagent', ts: now + 1002 }),
  ], { sessions: [session('human'), session('other')], runs: [run('other-run', 'other', 'synthetic/a.db'),
    run('ambiguous-run', 'human', 'synthetic/a.db'), run('ambiguous-run', 'other', 'synthetic/b.db')] }));
  await boot();
  p.emit('message', { type: 'configure', poll: false, calibration: 'off' });
  expect(panel()?.monthCost.credits).toBe(10);
  const probes = work.ownership;
  expect(panel(now + 2000)?.monthCost.credits).toBe(11);
  expect(work.ownership).toBe(probes);
});
// macOS ru_oublock (process.resourceUsage().fsWrite) stays zero for SQLite
// pwrite calls. Read the OS byte counter for this process instead.
function processWriteBytes(): number {
  if (process.platform === 'darwin') {
    const code = `import ctypes, sys
class Usage(ctypes.Structure):
    _fields_ = [('uuid', ctypes.c_uint8 * 16)] + [(n, ctypes.c_uint64) for n in 'user system idle interrupt pageins wired resident footprint start exit child_user child_system child_idle child_interrupt child_pageins child_elapsed read written'.split()]
u=Usage()
lib=ctypes.CDLL('/usr/lib/libproc.dylib', use_errno=True)
if lib.proc_pid_rusage(int(sys.argv[1]), 2, ctypes.byref(u)): raise OSError(ctypes.get_errno())
print(u.written)`;
    return Number(execFileSync('/usr/bin/python3', ['-c', code, String(process.pid)], { encoding: 'utf8' }).trim());
  }
  if (process.platform === 'linux') return Number(/^write_bytes:\s*(\d+)/m.exec(readFileSync('/proc/self/io', 'utf8'))![1]);
  return process.resourceUsage().fsWrite;
}
it('does not rescan an oversized session or the account on a warm refresh', async () => {
  const suffix = 'x'.repeat(128);
  f.db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<4000)
    INSERT INTO runs_meta(id,db_path,session_id,role,started_at,ended_at,status)
    SELECT 'run-'||i||'${suffix}','synthetic/runs.db','human','worker',0,${now},'done' FROM n`);
  // A historical candidate materialization of these wide rows spills to disk.
  const columns = (f.db.prepare('PRAGMA table_xinfo(calls)').all() as { name: string; hidden: number }[])
    .filter(column => column.hidden === 0).map(column => column.name);
  const values = columns.map(column => ({ id: "'old-'||n", entry_id: "'old-'||n", fingerprint: "'old-'||n",
    agent: `'${'x'.repeat(65536)}'`, ts: String(START - DAY) } as Record<string, string>)[column] ?? `template.${column}`);
  f.db.exec(`WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<500)
    INSERT INTO calls(${columns.join(',')}) SELECT ${values.join(',')} FROM seq CROSS JOIN calls template WHERE template.id='own'`);
  f.db.exec('DELETE FROM counter_snapshots');
  work.tinyTempCache = true;
  await boot();
  expect(panel()).toMatchObject({ monthCost: { credits: 10 }, pace: { used: 610, rateSource: 'pi' } });
  const { ownership, historyPasses } = work;
  expect(ownership).toBeGreaterThan(0);
  expect(historyPasses).toBeGreaterThan(0);
  // Positive control: prove this observer sees SQLite's unlinked temp files.
  f.db.exec('PRAGMA temp_store=FILE; PRAGMA temp.cache_size=5');
  const control = processWriteBytes();
  f.db.exec(`CREATE TEMP TABLE spill_probe(x BLOB); WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<2048)
    INSERT INTO spill_probe SELECT randomblob(4096) FROM n`);
  expect(processWriteBytes()).toBeGreaterThan(control);
  f.db.exec('DROP TABLE spill_probe');
  const writes = processWriteBytes();
  for (let i = 1; i <= 10; i++) {
    expect(panel(now + i * 30_000)).toMatchObject({ monthCost: { credits: 10 }, pace: { used: 610, rateSource: 'pi' } });
  }
  expect(processWriteBytes() - writes).toBe(0);
  expect(work.ownership).toBe(ownership);
  expect(work.historyPasses).toBe(historyPasses);
});
it('adds new calls without a month rebuild while checkpoints and corrections advance the revision', async () => {
  await boot();
  p.emit('message', { type: 'configure', poll: false, calibration: 'off' });
  expect(panel()?.monthCost.credits).toBe(10);
  const { historyPasses, ownership } = work;
  f.db.prepare('INSERT INTO import_state(path,generation,offset,size,last_ingest_at) VALUES (?,0,1,2,?)').run('unrelated.jsonl', now);
  f.db.exec("UPDATE calls SET aic=25 WHERE id='own'");
  f.ledger.apply(dashboardBatch([dashboardCall('late-new-call', { sessionId: 'human', ts: now - 1 })]));
  for (let i = 1; i < 10; i++) {
    f.db.exec("UPDATE import_state SET offset=offset+1,size=size+1 WHERE path='unrelated.jsonl'");
    expect(panel(now + i * 30_000)?.monthCost.credits).toBe(11);
  }
  expect(work.historyPasses).toBe(historyPasses);
  expect(work.ownership).toBe(ownership);
  expect(panel(now + 300_000)?.monthCost.credits).toBe(26);
  expect(work.historyPasses).toBeGreaterThan(historyPasses);
});
it.each([-1, 1])('includes every call across a page boundary at offset %i', async offset => {
  await boot();
  p.emit('message', { type: 'configure', poll: false, calibration: 'off' });
  expect(panel()?.monthCost.credits).toBe(10);
  f.ledger.apply(dashboardBatch(Array.from({ length: 513 }, (_, i) =>
    dashboardCall(`appended-page-${i}`, { sessionId: 'human', ts: now + offset }))));
  expect(panel(now + 30_000)?.monthCost.credits).toBe(523);
  expect(panel(now + 60_000)?.monthCost.credits).toBe(523);
});
it('seeks appended calls by rowid', async () => {
  await boot();
  p.emit('message', { type: 'configure', poll: false, calibration: 'off' });
  expect(panel()?.monthCost.credits).toBe(10);
  f.ledger.apply(dashboardBatch([dashboardCall('late-plan', { sessionId: 'human', ts: now - 1 })]));
  expect(panel(now + 30_000)?.monthCost.credits).toBe(11);
  expect(work.deltaPlans.some(detail => /SEARCH c USING INTEGER PRIMARY KEY \(rowid>\?\)/.test(detail))).toBe(true);
});
it.each([0, 1])('does not double a source re-imported after generation %i', async generation => {
  f.db.exec('DELETE FROM counter_snapshots');
  if (generation) {
    f.db.prepare('INSERT INTO import_state(path,generation,offset,size,last_ingest_at) VALUES (?,1,1,1,?)').run('synthetic/parent.jsonl', now);
    f.db.prepare('UPDATE calls SET source_generation=1 WHERE source_file=?').run('synthetic/parent.jsonl');
  }
  f.ledger.apply(dashboardBatch([dashboardCall('unrelated-tail', { ts: START + 3 * DAY + 5, sessionId: 'elsewhere', sourceFile: 'synthetic/elsewhere.jsonl' })]));
  await boot();
  p.emit('message', { type: 'configure', poll: false, calibration: 'off' });
  expect(panel()).toMatchObject({ monthCost: { credits: 10 }, pace: { used: 611 } });
  const price = (aic: number) => ({ status: 'priced' as const, aic,
    components: { input: aic, cacheRead: 0, cacheWrite: 0, output: 0 }, rateVersion: 'fixture', tier: 'fixture', confidence: 'estimated' as const });
  const state = { path: 'synthetic/parent.jsonl', inode: 'i', size: 10, offset: 10, mtimeMs: now, parseErrors: 0, generation: generation + 1, prefixHash: 'h2' };
  f.ledger.apply(dashboardBatch([
    dashboardCall('other-first', { ts: START + DAY + 1, sessionId: 'other', price: price(300), sourceGeneration: generation + 1 }),
    dashboardCall('other-second', { ts: START + 2 * DAY + 1, sessionId: 'other', price: price(300), sourceGeneration: generation + 1 }),
    dashboardCall('own', { ts: START + 3 * DAY + 1, sessionId: 'human', price: price(10), sourceGeneration: generation + 1 }),
  ], { states: [state], resetSources: [{ path: state.path, generation: generation + 1 }] }));
  expect(panel(now + 30_000)).toMatchObject({ monthCost: { credits: 10 }, pace: { used: 611 } });
  f.ledger.apply(dashboardBatch([dashboardCall('new-unrelated-source', { sessionId: 'human', ts: now - 1, sourceFile: 'synthetic/new.jsonl' })]));
  expect(panel(now + 60_000)?.monthCost.credits).toBe(11);
  expect(panel(now + 300_000)?.monthCost.credits).toBe(11);
});
it('reconciles an unrelated call with a reused rowid at the scheduled rebuild', async () => {
  await boot();
  p.emit('message', { type: 'configure', poll: false, calibration: 'off' });
  expect(panel()?.monthCost.credits).toBe(10);
  const watermark = (f.db.prepare('SELECT MAX(rowid) AS id FROM calls').get() as { id: number }).id;
  const price = { status: 'priced' as const, aic: 10, components: { input: 10, cacheRead: 0, cacheWrite: 0, output: 0 },
    rateVersion: 'fixture', tier: 'fixture', confidence: 'estimated' as const };
  const state = { path: 'synthetic/parent.jsonl', inode: 'i', size: 10, offset: 10, mtimeMs: now, parseErrors: 0, generation: 1, prefixHash: 'h2' };
  f.ledger.apply(dashboardBatch([
    dashboardCall('own', { ts: START + 3 * DAY + 1, sessionId: 'human', price, sourceGeneration: 1 }),
    dashboardCall('unrelated-reused', { ts: now - 1, sessionId: 'human', sourceFile: 'synthetic/new.jsonl' }),
  ], { states: [state], resetSources: [{ path: state.path, generation: 1 }] }));
  expect((f.db.prepare("SELECT rowid AS id FROM calls WHERE id='unrelated-reused'").get() as { id: number }).id).toBeLessThanOrEqual(watermark);
  expect(panel(now + 30_000)?.monthCost.credits).toBe(10);
  expect(panel(now + 300_000)?.monthCost.credits).toBe(11);
});
it('does not add a native call on top of the historical copy it replaces', async () => {
  const ts = now - 1;
  f.ledger.apply(dashboardBatch([dashboardCall('copied-call', { sessionId: 'human', ts, copied: true, responseId: 'same-response' })]));
  await boot();
  p.emit('message', { type: 'configure', poll: false, calibration: 'off' });
  expect(panel()?.monthCost.credits).toBe(11);
  f.ledger.apply(dashboardBatch([dashboardCall('canonical-call', { sessionId: 'human', ts, responseId: 'same-response' })]));
  expect(panel(now + 30_000)?.monthCost.credits).toBe(11);
  expect(panel(now + 300_000)?.monthCost.credits).toBe(11);
});
it('waits for the rebuild before replacing a cached report with native detail', async () => {
  f.ledger.apply(dashboardBatch([dashboardCall('cached-report', { sessionId: 'human', runId: 'reported-run',
    actor: 'subagent', ts: now - 2, sourceKind: 'report', aggregate: true })]));
  await boot();
  p.emit('message', { type: 'configure', poll: false, calibration: 'off' });
  expect(panel()?.monthCost.credits).toBe(11);
  f.ledger.apply(dashboardBatch([dashboardCall('native-detail', { sessionId: 'human', runId: 'reported-run',
    actor: 'subagent', ts: now - 1, price: { status: 'priced', aic: 3, components: { input: 3, cacheRead: 0, cacheWrite: 0, output: 0 }, rateVersion: 'fixture', tier: 'fixture', confidence: 'estimated' } })]));
  expect(panel(now + 30_000)?.monthCost.credits).toBe(11);
  expect(panel(now + 300_000)?.monthCost.credits).toBe(13);
});
it.each(['unchanged', 'dirty'] as const)('defers native detail after a report becomes visible on a %s ledger', async revision => {
  const price = (aic: number) => ({ status: 'priced' as const, aic,
    components: { input: aic, cacheRead: 0, cacheWrite: 0, output: 0 }, rateVersion: 'fixture', tier: 'fixture', confidence: 'estimated' as const });
  f.ledger.apply(dashboardBatch([dashboardCall('future-report', { sessionId: 'human', runId: 'future-run',
    actor: 'subagent', ts: now + 1, sourceKind: 'report', aggregate: true, price: price(1) })]));
  await boot();
  p.emit('message', { type: 'configure', poll: false, calibration: 'off' });
  expect(panel()?.monthCost.credits).toBe(10);
  if (revision === 'dirty') f.ledger.apply(dashboardBatch([dashboardCall('unrelated-revision', { sessionId: 'other', sourceFile: 'synthetic/other.jsonl', ts: now - 1 })]));
  expect(panel(now + 30000)?.monthCost.credits).toBe(11);
  f.ledger.apply(dashboardBatch([dashboardCall('future-native', { sessionId: 'human', runId: 'future-run',
    actor: 'subagent', ts: now + 2, price: price(3) })]));
  expect(panel(now + 60000)?.monthCost.credits).toBe(11);
  expect(panel(now + 300000)?.monthCost.credits).toBe(13);
});
it.each(['new', 'preexisting', 'edge removed'] as const)('defers %s child detail covered by a replaced parent report', async childKind => {
  const price = (aic: number) => ({ status: 'priced' as const, aic,
    components: { input: aic, cacheRead: 0, cacheWrite: 0, output: 0 }, rateVersion: 'fixture', tier: 'fixture', confidence: 'estimated' as const });
  f.ledger.apply(dashboardBatch([dashboardCall('parent-report', { sessionId: 'human', runId: 'parent-run',
    actor: 'subagent', ts: now - 2, sourceKind: 'report', aggregate: true, price: price(1) })],
    { coverageEdges: [{ reportRunId: 'parent-run', includedRunId: 'child-run', evidence: 'transcript' }] }));
  const child = dashboardCall('child-native', { sessionId: 'human', runId: 'child-run', actor: 'subagent', ts: now + 1, price: price(4) });
  if (childKind === 'preexisting') f.ledger.apply(dashboardBatch([child]));
  await boot();
  p.emit('message', { type: 'configure', poll: false, calibration: 'off' });
  expect(panel()?.monthCost.credits).toBe(11);
  if (childKind === 'edge removed') f.db.exec("DELETE FROM coverage_edges WHERE report_run_id='parent-run'");
  f.ledger.apply(dashboardBatch([
    dashboardCall('parent-native', { sessionId: 'human', runId: 'parent-run', actor: 'subagent', ts: now - 1, price: price(3) }),
    ...(childKind !== 'preexisting' ? [child] : []),
  ]));
  expect(panel(now + 30_000)?.monthCost.credits).toBe(11);
  expect(panel(now + 300_000)?.monthCost.credits).toBe(17);
});
it('adds newly visible calls and drops expired calls from the trailing fallback', async () => {
  const at = START + 9 * DAY;
  f.db.exec('DELETE FROM counter_snapshots');
  f.ledger.apply(dashboardBatch([
    dashboardCall('trailing-first', { ts: at - 7 * DAY, sessionId: 'human' }),
    dashboardCall('just-beyond', { ts: at, sessionId: 'human' }),
    dashboardCall('still-beyond', { ts: at + 1, sessionId: 'human' }),
  ]));
  await boot();
  p.emit('message', { type: 'configure', poll: false, calibration: 'off' });
  expect(panel(at)?.monthCost.credits).toBe(11);
  expect(panel(at)?.pace.ratePerDay).toBeCloseTo(311 / 7, 10);
  expect(panel(at + 1)?.monthCost.credits).toBe(12);
  expect(panel(at + 1)?.pace.ratePerDay).toBeCloseTo(311 / 7, 10);
  expect(panel(at + 2)?.monthCost.credits).toBe(13);
  expect(panel(at + 2)?.pace.ratePerDay).toBeCloseTo(12 / 7, 10);
});
it('keeps an out-of-period report authoritative over an in-period detail call', async () => {
  f.ledger.apply(dashboardBatch([
    dashboardCall('covered', { ts: START + 1, sessionId: 'human', runId: 'detail-run', actor: 'subagent' }),
    dashboardCall('covering', { ts: START - 1, sessionId: 'another', runId: 'report-run', actor: 'subagent',
      sourceKind: 'report', aggregate: true }),
  ], { coverageEdges: [{ reportRunId: 'report-run', includedRunId: 'detail-run', evidence: 'transcript' }] }));
  await boot();
  p.emit('message', { type: 'configure', poll: false, calibration: 'off' });
  expect(panel()?.monthCost.credits).toBe(10);
});
it('releases an idle panel identity and rebuilds it on the next panel read', async () => {
  // Idle workers release even the compact identity cache.
  await boot();
  expect(panel()?.monthCost.credits).toBe(5);
  const initial = work.ownership;
  expect(initial).toBeGreaterThan(0);
  await vi.advanceTimersByTimeAsync(59000);
  expect(panel()?.monthCost.credits).toBe(5);
  expect(work.ownership).toBe(initial);
  await vi.advanceTimersByTimeAsync(59000);
  expect(panel()?.monthCost.credits).toBe(5);
  expect(work.ownership).toBe(initial);
  await vi.advanceTimersByTimeAsync(60000);
  expect(panel()?.monthCost.credits).toBe(5);
  expect(work.ownership).toBeGreaterThan(initial);
});
it('bounds a live stalled owner follower to one inspection per tick and takes over only at expiry', async () => {
  let discoveries = 0;
  await boot(async () => { discoveries++; return { sources: [], runs: [], errors: [] }; });
  const revision = f.db.prepare("SELECT value FROM ledger_metadata WHERE key='call-selection-revision'").get();
  await vi.advanceTimersByTimeAsync(60000);
  expect(discoveries).toBe(0);
  expect(p.events.filter(event => event.type === 'snapshot')).toHaveLength(21);
  expect(work.inspections).toBe(22);
  expect(work.fits).toBe(0);
  expect(work.ownership).toBe(0);
  expect(f.db.prepare("SELECT value FROM ledger_metadata WHERE key='call-selection-revision'").get()).toEqual(revision);
  expect(lease.isCurrent(() => clock)).toBe(true);
  expect(panel()?.monthCost.credits).toBe(5);
  expect(work.panelOpened).toBe(1);
  clock += 600001;
  await vi.advanceTimersByTimeAsync(3000);
  expect(discoveries).toBe(1);
  expect(p.events.filter(event => event.type === 'snapshot').at(-1)?.ingestRole).toBe('owner');
  expect(lease.isCurrent(() => clock)).toBe(false);
  expect(panel()?.monthCost.credits).toBe(5);
  expect(work.panelOpened).toBe(2);
});
it('closes the month reader and ledger when the panel close throws', async () => {
  await boot(async () => ({ sources: [], runs: [], errors: [] }));
  expect(panel()?.monthCost.credits).toBe(5);
  clock += 600001;
  await vi.advanceTimersByTimeAsync(3000);
  expect(p.events.filter(event => event.type === 'snapshot').at(-1)?.ingestRole).toBe('owner');
  expect(panel()?.monthCost.credits).toBe(5);
  const ledger = work.writable!;
  expect(work.opened - work.closed).toBe(2);
  work.failClose = true;
  try {
    p.emit('message', { type: 'stop' }); await vi.advanceTimersByTimeAsync(0);
    expect(p.closed).toBe(true);
    expect.soft(work.closed).toBe(work.opened);
    expect.soft(() => ledger.dataVersion()).toThrow();
  } finally {
    work.failClose = false;
    for (const reader of work.readers) try { reader.close(); } catch { /* already closed */ }
    try { ledger.close(); } catch { /* already closed */ }
  }
});
it.each([12000, 31000])('keeps a slow worker read alive after the deadline (%i ms)', async finishAt => {
  vi.setSystemTime(now);
  const roots = { ledgerFile: f.file, registryDb: join(f.root, 'absent.db'), sessionsDir: join(f.root, 'sessions'),
    authPath: join(f.root, 'auth.json'), leaseDir: join(f.root, 'leases') };
  const events = new EventEmitter(), port = new Port(), commands: UsageWorkerCommand[] = [];
  let held: Extract<UsageWorkerCommand, { type: 'panel-usage' }> | undefined;
  port.postMessage = event => { events.emit('message', event); };
  const runtime = new UsageRuntime({ bundleUrl: 'file:///synthetic-worker.mjs', child: false, roots, supportsWorkers: () => true,
    workerFactory: (_url, options) => {
      void bootUsageWorker(port as unknown as MessagePort,
        (options.workerData as { command: Extract<UsageWorkerCommand, { type: 'start' }> }).command,
        { now: () => clock, discover: async () => { throw new Error('follower must not discover'); } });
      return Object.assign(events, {
        postMessage(command: UsageWorkerCommand) {
          if (command.type === 'panel-usage') {
            commands.push(command);
            if (!held) { held = command; return; }
          }
          port.emit('message', command);
        },
        terminate: async () => 0, unref() {},
      }) as unknown as UsageWorker;
    } });
  runtimes.push(runtime); runtime.start(false);
  await vi.advanceTimersByTimeAsync(0);
  const first = runtime.readPanel(now, 'human', 5000);
  await vi.advanceTimersByTimeAsync(10000);
  expect(await first).toBeNull();
  if (finishAt > 30000) {
    await vi.advanceTimersByTimeAsync(20000);
    const next = runtime.readPanel(now + 30000, 'human', 5000);
    expect(commands).toHaveLength(1);
    expect(await next).toBeNull();
  }
  await vi.advanceTimersByTimeAsync(finishAt - (finishAt > 30000 ? 30000 : 10000));
  expect(held).toBeDefined();
  port.emit('message', held!);
  expect(work.historyPasses).toBeGreaterThan(0);
  const { historyPasses, ownership } = work;
  const nextAt = finishAt > 30000 ? 60000 : 30000;
  await vi.advanceTimersByTimeAsync(nextAt - finishAt);
  const warm = await runtime.readPanel(now + nextAt, 'human', 5000);
  expect(warm?.monthCost.credits).toBe(5);
  expect(commands).toHaveLength(2);
  expect(work.historyPasses).toBe(historyPasses);
  expect(work.ownership).toBe(ownership);
});
it.each([{ cadence: 1000, kind: 'call' }, { cadence: 30000, kind: 'call' },
  { cadence: 1000, kind: 'checkpoint' }, { cadence: 30000, kind: 'checkpoint' }])('bounds $kind invalidation fan-out with three followers requesting every $cadence ms', async ({ cadence, kind }) => {
  vi.setSystemTime(now);
  let sent = 0;
  const roots = { ledgerFile: f.file, registryDb: join(f.root, 'absent.db'), sessionsDir: join(f.root, 'sessions'),
    authPath: join(f.root, 'auth.json'), leaseDir: join(f.root, 'leases') };
  for (let i = 0; i < 3; i++) {
    const runtime = new UsageRuntime({ bundleUrl: 'file:///synthetic-worker.mjs', child: false, roots, supportsWorkers: () => true,
      workerFactory: (_url, options) => {
        const events = new EventEmitter(), port = new Port();
        port.postMessage = event => { events.emit('message', event); };
        void bootUsageWorker(port as unknown as MessagePort,
          (options.workerData as { command: Extract<UsageWorkerCommand, { type: 'start' }> }).command,
          { now: () => clock, discover: async () => { throw new Error('follower must not discover'); } });
        return Object.assign(events, {
          postMessage(command: UsageWorkerCommand) { if (command.type === 'panel-usage') sent++; port.emit('message', command); },
          terminate: async () => 0, unref() {},
        }) as unknown as UsageWorker;
      } });
    runtimes.push(runtime); runtime.start(false);
  }
  await vi.advanceTimersByTimeAsync(0);
  const read = async () => {
    const values = await Promise.all(runtimes.map(runtime => runtime.readPanel(Date.now(), 'human', 5000)));
    expect(values.map(value => value?.monthCost.credits)).toEqual([5, 5, 5]);
  };
  if (kind === 'checkpoint') f.db.prepare('INSERT INTO import_state(path,generation,offset,size,last_ingest_at) VALUES (?,0,1,2,?)').run('unrelated-source.jsonl', now);
  await read();
  const fits = work.fits, ownership = work.ownership;
  const revision = () => f.db.prepare("SELECT value FROM ledger_metadata WHERE key='call-selection-revision'").get();
  const before = revision();
  for (let second = 1; second <= 60; second++) {
    // These calls are after the last counter anchor and belong to another known session.
    if (kind === 'call') f.ledger.apply(dashboardBatch([dashboardCall(`appended-${second}`, { sessionId: 'other', ts: now + second * 1000 })]));
    else f.db.exec("UPDATE import_state SET offset=offset+1,size=size+1 WHERE path='unrelated-source.jsonl'");
    clock += 1000; await vi.advanceTimersByTimeAsync(1000);
    if (second * 1000 % cadence === 0) await read();
  }
  expect(revision()).not.toEqual(before);
  expect(work.fits).toBe(fits);
  expect(work.ownership).toBe(ownership);
  expect(sent).toBe(9);
  expect(work.totals).toBe(0);
  const atRest = work.fits;
  for (let second = 1; second <= 30; second++) {
    clock += 1000; await vi.advanceTimersByTimeAsync(1000); await read();
  }
  expect(work.fits).toBe(atRest);
});
it('reads only a trailing fallback when the counter supplies usage but not a rate', async () => {
  f.db.exec(`DELETE FROM counter_snapshots WHERE ts<${START + 3 * DAY}`);
  await boot();
  const value = panel();
  expect(value?.monthCost.credits).toBe(10);
  expect(value?.pace).toMatchObject({ used: 1300, usedSource: 'counter', rateSource: 'pi' });
  expect(value?.pace.ratePerDay).toBeCloseTo(610 / (3 + 1 / 240));
  expect(work.totals).toBe(1);
});
it('keeps both corrected fallbacks when there is no counter history', async () => {
  f.db.exec('DELETE FROM counter_snapshots');
  await boot();
  const value = panel();
  expect(value?.monthCost.credits).toBe(10);
  expect(value?.pace).toMatchObject({ used: 610, usedSource: 'pi', rateSource: 'pi' });
  expect(value?.pace.ratePerDay).toBeCloseTo(610 / (3 + 1 / 240));
  expect(work.totals).toBe(2);
});
it('refreshes cached fits for counter-only appends without a call revision change', async () => {
  await boot();
  expect(panel()?.monthCost.credits).toBe(5);
  const fits = work.fits;
  const revision = () => f.db.prepare("SELECT value FROM ledger_metadata WHERE key='call-selection-revision'").get();
  const before = revision();
  f.ledger.insertCounter({ ts: now - 1, creditsUsed: 1450, accountLogin: 'fixture-account', resetDate: '2026-11-01', raw: {} });
  expect(revision()).toEqual(before);
  const value = panel();
  expect(value?.monthCost.credits).toBeCloseTo(7.377049180327869);
  expect(value?.pace.used).toBe(1450);
  expect(value?.pace.ratePerDay).toBeCloseTo(450 / (2 + 359_999 / DAY));
  expect(work.fits).toBeGreaterThan(fits);
});
it('adds a new call immediately and refreshes cached fits at the next rebuild', async () => {
  await boot();
  expect(panel()?.monthCost.credits).toBe(5);
  const fits = work.fits;
  f.ledger.apply(dashboardBatch([dashboardCall('additional', { ts: START + 3 * DAY + 2, sessionId: 'human',
    price: { status: 'priced', aic: 20, components: { input: 20, cacheRead: 0, cacheWrite: 0, output: 0 }, rateVersion: 'fixture', tier: 'fixture', confidence: 'estimated' } })]));
  expect(panel()?.monthCost.credits).toBe(15);
  expect(work.fits).toBe(fits);
  expect(panel(now + 300_000)?.monthCost.credits).toBe(15);
  expect(work.fits).toBeGreaterThan(fits);
});
it('does not cache panel values across owners, budgets, time ranges or calibration modes', async () => {
  await boot();
  expect(panel()?.monthCost.credits).toBe(5);
  // The earliest accepted factor is back-applied to both earlier days: 600 * 0.5.
  expect(panel(now, 'other')?.monthCost.credits).toBe(300);
  expect(panel(now, 'new-session')?.monthCost.credits).toBe(0);
  expect(panel(now, 'human', 2000)?.pace).toMatchObject({ budget: 2000, remaining: 700 });
  expect(panel(START + 3 * DAY)?.monthCost.credits).toBe(0);
  p.emit('message', { type: 'configure', poll: false, calibration: 'off' });
  expect(panel()?.monthCost.credits).toBe(10);
  p.emit('message', { type: 'configure', poll: false, calibration: 'auto' });
  expect(panel()?.monthCost.credits).toBe(5);
  expect(panel(START + 32 * DAY)?.monthCost.credits).toBe(0);
});
it('applies a session metadata reassignment at the next rebuild', async () => {
  const session = (id: string, ownerSessionId: string | null) => ({ id, ownerSessionId, name: id, nameSource: 'name' as const,
    project: null, firstActivity: START, lastActivity: now, nameOrder: 1 });
  f.ledger.apply(dashboardBatch([dashboardCall('child', { sessionId: 'child', ts: START + 3 * DAY + 2 })], {
    sessions: [session('human', null), session('other', null), session('child', 'human')],
  }));
  await boot();
  expect(panel()?.monthCost.credits).toBe(5.5);
  f.db.exec("UPDATE sessions SET owner_session_id='other' WHERE id='child'");
  expect(panel()?.monthCost.credits).toBe(5.5);
  expect(panel(now + 300_000)?.monthCost.credits).toBe(5);
  expect(panel(now + 300_000, 'other')?.monthCost.credits).toBe(300.5);
});
it('invalidates a missing identity when its first call is ingested', async () => {
  await boot();
  expect(panel(now, 'new-session')?.monthCost.credits).toBe(0);
  f.ledger.apply(dashboardBatch([dashboardCall('first', { sessionId: 'new-session', ts: START + 3 * DAY + 2 })]));
  expect(panel(now, 'new-session')?.monthCost.credits).toBe(0.5);
});
it('closes a failed connection and retries the next panel request', async () => {
  await boot();
  expect(panel()?.monthCost.credits).toBe(5);
  work.failRead = true;
  expect(panel()).toBeNull();
  expect(work.closed).toBe(1);
  work.failRead = false;
  expect(panel()?.monthCost.credits).toBe(5);
  expect(work.opened).toBe(2);
});
it('recovers its panel reading after an explicit schema upgrade', () => {
  const file = join(f.root, 'upgraded.db'), db = openDb(file);
  try {
    for (const migration of USAGE_MIGRATIONS.filter(migration => migration.version <= 6)) {
      db.exec(migration.sql); migration.apply?.(db.raw);
      db.pragma(`user_version=${migration.version}`);
    }
    db.exec(USAGE_LEASE_SCHEMA);
  } finally { db.close(); }
  const reader = createPanelUsageReader(file);
  try {
    expect(reader.read(now, 'new-session', undefined, 'off')).toBeNull();
    expect(upgradeUsage(file)).toMatchObject({ status: 'upgraded', from: 6, to: USAGE_SCHEMA_VERSION });
    const ledger = openUsageLedger(file);
    try { ledger.apply(dashboardBatch([dashboardCall('upgraded-first', { sessionId: 'new-session', ts: START + 3 * DAY + 2 })])); }
    finally { ledger.close(); }
    expect(reader.read(now, 'new-session', undefined, 'off')?.monthCost.credits).toBe(1);
  } finally { reader.close(); }
});
it('retries a missing ledger without creating it from a panel read', () => {
  const file = join(f.root, 'appears-later.db'), reader = createPanelUsageReader(file);
  try {
    expect(reader.read(now, 'human', undefined, 'off')).toBeNull();
    expect(existsSync(file)).toBe(false);
    const ledger = openUsageLedger(file); ledger.close();
    expect(reader.read(now, 'human', undefined, 'off')?.monthCost.credits).toBe(0);
  } finally { reader.close(); }
});
