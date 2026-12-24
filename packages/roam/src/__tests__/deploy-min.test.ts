import { randomUUID } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { openDb, openDbReadOnly, WORKTREE_SCHEMA } from '@spider/db-core';
import { upgradeDiagnostic } from '@spider/db-core/roam/upgrade-diagnostic';
import { nativeInput, BOX, HUB, WORK_KEY } from '../../../db-core/src/__tests__/fixtures/upgrade-plan';
import { backupStores, collectStores, convertStores, copy, restoreStores, retiredCopy } from '../deploy-min-data';
import { createReplica } from '../../../db-core/src/__tests__/roam-v14-replica';
import { verifyDelivery } from '../deploy-min-facts';
import { cleanTrial, decode, earlierStepRunning, encode, runDeploySite, switchPackage, waitDetached, type Site } from '../deploy-min-site';
import { matchesSavedInodeAtSamePath } from '@spider/db-core/roam/store-links';
import { drainChildren, restartSaved } from '../deploy-min-agents';
import * as agentSteps from '../deploy-min-agents';
import { afterAll, beforeAll, expect, it, onTestFinished, vi } from 'vitest';
import * as service from '../relocate/service';

let gitCeiling: string | undefined;
beforeAll(() => {
  gitCeiling = process.env.GIT_CEILING_DIRECTORIES;
  process.env.GIT_CEILING_DIRECTORIES = process.env.SPIDER_GLOBAL_ROOT!;
});
afterAll(() => {
  if (gitCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
  else process.env.GIT_CEILING_DIRECTORIES = gitCeiling;
});
import { deployFleet, once, retryUnavailable, type Step } from '../deploy-min';
import { retryBoxStep } from '../deploy-min-owner';
import { HerdrError } from '@spider/herdr/client/parse';

function fleet(trial: boolean, fail?: Step) {
  const sites = Array.from({ length: 8 }, (_, i) => ({ i, live: 14, copy: 0, release: 14, running: true, restores: 0 }));
  const starts: number[] = [];
  let failed = false;
  const run = deployFleet(sites, trial, async (site, step) => {
    switch (step) {
      case 'stop': site.running = false; break;
      case 'backup':
        expect(sites.every(s => !s.running)).toBe(true);
        site.copy = site.live; break;
      case 'install': site.release = 15; break;
      case 'convert':
        expect(sites.every(s => s.copy !== 0)).toBe(true);
        if (trial) site.copy = 15; else site.live = 15;
        break;
      case 'restore': site.live = site.copy; site.restores++; break;
      case 'revert': site.release = 14; break;
      case 'restart': site.running = true; starts.push(site.i); break;
      case 'controller': starts.push(-1); break;
    }
    if (step === fail && site.i === 3 && !failed) { failed = true; throw new Error('site failed'); }
  });
  return { sites, starts, run };
}

it.each([true, false])('migrates eight sites and starts the controller last (trial=%s)', async trial => {
  const { sites, starts, run } = fleet(trial);
  await run;
  for (const site of sites) expect(site).toMatchObject({ live: trial ? 14 : 15, copy: trial ? 15 : 14,
    release: trial ? 14 : 15, running: true, restores: 0 });
  expect(starts).toEqual([0, 1, 2, 3, 4, 5, 6, 7, -1]);
});

it.each(['install', 'convert'] as const)('restores all sites after a partial %s', async step => {
  const { sites, run, starts } = fleet(false, step);
  await expect(run).rejects.toThrow('site failed');
  for (const site of sites) expect(site).toMatchObject({ live: 14, release: 14, running: true, restores: Number(step !== 'install') });
  expect(starts.at(-1)).toBe(-1);
});

it.each(['local', 'remote', 'detached remote'] as const)('restarts an already-stopped site after a %s stop refusal and names the site and agent', async transport => {
  const sites = [
    { alias: 'site-1', agents: new Set(['first-agent', 'first-controller']) },
    { alias: 'site-2', agents: new Set(['second-agent']) },
  ];
  let firstStopped!: () => void;
  const stopped = new Promise<void>(resolve => { firstStopped = resolve; });
  const events: string[] = [];
  const run = deployFleet(sites, false, async (site, step) => {
    events.push(`${site.alias}:${step}`);
    if (step === 'stop' && site.alias === 'site-1') { site.agents.clear(); firstStopped(); }
    if (step === 'stop' && site.alias === 'site-2') {
      await stopped;
      events.push('site-2:refused');
      if (transport === 'local') throw Error('Cannot verify Pi second-agent (PID 42)');
      const stderr = transport === 'detached remote'
        ? 'Error: Step failed: Error: Cannot verify Pi second-agent (PID 42)\n    at stop (fixture)'
        : 'Error: Cannot verify Pi second-agent (PID 42)\n    at stop (fixture)';
      throw Object.assign(Error('CLI exited with 1'), { code: 'cli-exit', details: { stderr } });
    }
    if (site.alias === 'site-1' && step === 'restart') site.agents.add('first-agent');
    if (site.alias === 'site-1' && step === 'controller') site.agents.add('first-controller');
  }, site => site.alias);
  await expect(run).rejects.toThrow(/site-2.*second-agent/);
  expect([...sites[0].agents].sort()).toEqual(['first-agent', 'first-controller']);
  expect([...sites[1].agents]).toEqual(['second-agent']);
  expect(events).toContain('site-1:restart');
  expect(events.indexOf('site-2:refused')).toBeLessThan(events.indexOf('site-1:restart'));
  expect(events).toContain('site-1:controller');
  expect(events).not.toContain('site-1:backup');
  expect(events).not.toContain('site-2:backup');
});

it('never rolls back a live run after a restart failure or repeats a restart', async () => {
  const { sites, run, starts } = fleet(false, 'restart');
  await expect(run).rejects.toThrow('site failed');
  for (const site of sites) expect(site).toMatchObject({ live: 15, release: 15, running: true, restores: 0 });
  expect(starts).toEqual([0, 1, 2, 3, 4, 5, 6, 7, -1]);
});

it('keeps recovering other sites when one recovery step fails', async () => {
  const starts: number[] = [];
  const sites = Array.from({ length: 8 }, (_, i) => i);
  const run = deployFleet(sites, true, async (site, step) => {
    if (step === 'convert' && site === 2) throw new Error('site failed');
    if (step === 'revert' && site === 5) throw new Error('revert failed');
    if (step === 'restart') starts.push(site);
    if (step === 'controller') starts.push(-1);
  });
  await expect(run).rejects.toThrow('revert failed');
  // A site whose revert failed stays stopped rather than starting mismatched.
  expect(starts).toEqual([0, 1, 2, 3, 4, 6, 7, -1]);
});

it('stops box supervisors before Pis and keeps the hub up through sync', async () => {
  const order: string[] = [];
  await deployFleet([0, 1, 2], true, async (site, step) => { order.push(`${site}:${step}`); });
  expect(order.indexOf('1:quiet')).toBeLessThan(order.indexOf('0:stop'));
  expect(order.indexOf('0:quiet')).toBeGreaterThan(order.indexOf('0:sync'));
});

it('reverts the trial before starting the hub, box services, and saved sessions', async () => {
  const order: string[] = [];
  const restartSteps: Step[] = ['revert', 'services', 'restart', 'controller', 'cleanup'];
  await deployFleet([0, 1, 2], true, async (site, step, committed) => {
    expect(committed).toBe(false);
    if (!restartSteps.includes(step)) return;
    order.push(`${site}:${step}`);
    if (step === 'revert' || step === 'services') {
      await Promise.resolve();
      order.push(`${site}:${step}:done`);
    }
  });
  expect(order).toEqual([
    '0:revert', '1:revert', '2:revert', '0:revert:done', '1:revert:done', '2:revert:done',
    '0:services', '0:services:done', '1:services', '2:services', '1:services:done', '2:services:done',
    '0:restart', '1:restart', '2:restart', '0:controller', '0:cleanup', '1:cleanup', '2:cleanup',
  ]);
});

it('reports the skipped controller when the trial hub service fails', async () => {
  const events: string[] = [];
  const run = deployFleet(['hub', 'box'], true, async (site, step) => {
    events.push(`${site}:${step}`);
    if (site === 'hub' && step === 'services') throw Error('hub service failed');
  });
  await expect(run).rejects.toThrow(/controller:.*(?:not restarted|skipped)/i);
  expect(events).not.toContain('hub:controller');
  expect(events).toContain('box:restart');
});

it.each([true, false])('restarts the controller last and reports an unverified site restart (trial=%s)', async trial => {
  const events: string[] = [];
  const timeout = Object.assign(Error('remote restart timed out'), { code: 'cli-timeout' });
  const run = deployFleet(['hub', 'box', 'other'], trial, async (site, step) => {
    if (step === 'restart' && site === 'box') {
      events.push('box:timeout');
      if (trial) throw timeout;
      throw Object.assign(new AggregateError([timeout]), { code: 'cli-timeout' });
    }
    if (step === 'restart') await Promise.resolve();
    if (step === 'restart' || step === 'controller') events.push(`${site}:${step}`);
  });
  await expect(run).rejects.toThrow('remote restart timed out');
  expect(events).toEqual(['box:timeout', 'hub:restart', 'other:restart', 'hub:controller']);
});

it('reports cleanup failures from every site', async () => {
  const run = deployFleet(['hub', 'box'], true, async (site, step) => {
    if (step === 'cleanup') throw Error(`${site} cleanup failed`);
  });
  await expect(run).rejects.toThrow(/hub cleanup failed.*box cleanup failed/);
});

it.each([
  // A quiet first round may have started before the agents wrote their last rows.
  ['quiet', [0, 0], 2],
  ['quiet then changed', [0, 1, 0], 3],
  ['changed then quiet', [1, 0], 2],
  ['three changing rounds', [1, 1, 1], 3],
] as const)('ends deploy sync after a %s round', async (_label, changes, expected) => {
  const receipt = { code: 0 as const, reason: 'pushed', operationId: 'batch', home: null, epoch: null, repairCommand: null,
    value: { batchId: 'batch', stream: HUB, through: 1, sha256: 'a'.repeat(64), applyMs: null } };
  let calls = 0;
  const request = vi.spyOn(service, 'requestV0Services').mockReturnValue({ sync: async () => ({ code: 0, reason: 'Synchronization complete',
    operationId: '', home: null, epoch: null, repairCommand: null, value: { outcomes: changes[calls++] ? [receipt] : [] } }) } as unknown as ReturnType<typeof service.requestV0Services>);
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  onTestFinished(() => { request.mockRestore(); log.mockRestore(); });
  const dir = process.env.SPIDER_GLOBAL_ROOT!;
  const site: Site = { root: dir, dir, machine: 'fixture.invalid', alias: 'hub', agentDir: dir, pkg: dir, trial: true, controller: '', run: 'fixture' };
  await runDeploySite(site, 'sync');
  expect(calls).toBe(expected);
});

it('ends after a second quiet round even when optional peer timing is truncated', async () => {
  let calls = 0;
  const request = vi.spyOn(service, 'requestV0Services').mockReturnValue({ sync: async () => {
    calls++;
    return { code: 0, reason: 'Synchronization complete', operationId: '', home: null, epoch: null, repairCommand: null,
      value: { outcomes: [] }, timing: { peers: [], omitted: 1 } };
  } } as unknown as ReturnType<typeof service.requestV0Services>);
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  onTestFinished(() => { request.mockRestore(); log.mockRestore(); });
  const dir = process.env.SPIDER_GLOBAL_ROOT!;
  const site: Site = { root: dir, dir, machine: 'fixture.invalid', alias: 'hub', agentDir: dir, pkg: dir, trial: true, controller: '', run: 'fixture' };
  await runDeploySite(site, 'sync');
  expect(calls).toBe(2);
});

it('logs skipped stores per peer without failing deploy or leaking paths', async () => {
  const skipped = [{ machineId: BOX, stores: [
    { key: 'worktree:repo:checkout', reason: 'unreadable' },
    ...Array.from({ length: 22 }, (_, i) => ({ key: `repo:fixture-${i}`, reason: 'not-in-plan' })),
  ] }];
  const request = vi.spyOn(service, 'requestV0Services').mockReturnValue({ sync: async () => ({ code: 0, reason: 'Synchronization complete',
    operationId: '', home: null, epoch: null, repairCommand: null, value: { outcomes: [] }, timing: { peers: [], omitted: 0, skipped } })
  } as unknown as ReturnType<typeof service.requestV0Services>);
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  onTestFinished(() => { request.mockRestore(); log.mockRestore(); });
  const dir = process.env.SPIDER_GLOBAL_ROOT!;
  const site: Site = { root: dir, dir, machine: 'fixture.invalid', alias: 'hub', agentDir: dir, pkg: dir, trial: true, controller: '', run: 'fixture' };
  await runDeploySite(site, 'sync');
  const lines = log.mock.calls.map(args => args.join(' ')).filter(line => line.includes('skipped='));
  expect(lines).toHaveLength(2);
  expect(lines[0]).toContain(`peer=${BOX}`);
  expect(lines[0]).toContain('worktree:repo:checkout (unreadable)');
  expect(lines[0]).toContain('repo:fixture-18 (not-in-plan)');
  expect(lines[0]).not.toContain('repo:fixture-19');
});

// Rounds are quiet, changed, down (code 3), gone (box unreachable, code 1), mixed, failed or a lost hub request.
type SyncRound = 'quiet' | 'changed' | 'down' | 'gone' | 'mixed' | 'holder' | 'held-back' | 'failed' | 'exited' | 'unexplained' | 'lost';
function syncRounds(rounds: readonly SyncRound[], roundMs = 0) {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const base = { operationId: '', home: null, epoch: null, repairCommand: null };
  const row = (code: 0 | 1 | 3, reason: string) => ({ ...base, code, reason, operationId: 'batch', value: null });
  const pending = row(3, 'Peer operation is pending reconciliation'), refused = row(1, 'Peer store is quarantined');
  const outcomes = { quiet: [], changed: [row(0, 'pushed')], down: [pending], mixed: [pending, row(1, 'Peer command failed (unavailable) (global)')],
    gone: [row(1, 'Peer command failed (unavailable)'), row(1, 'Peer command failed (unreachable) (global)')], failed: [refused, row(1, 'Peer command failed (unavailable)')],
    holder: [row(1, 'Ledger holder unavailable'), row(1, 'Peer command failed (unavailable)'), row(1, 'Ledger holder unavailable (repo:fixture)'),
      row(1, 'Global synchronization did not complete')],
    'held-back': [row(1, 'Ledger holder unavailable (repo:fixture)')],
    exited: [row(1, 'Peer command failed (exit 1)')], unexplained: [] };
  const seen = { calls: 0, reverted: false };
  const request = vi.spyOn(service, 'requestV0Services').mockReturnValue({ sync: async () => {
    const round = rounds[seen.calls++];
    if (roundMs) await new Promise(done => setTimeout(done, roundMs));
    if (round === 'lost') throw Error('socket closed');
    const rows = outcomes[round], code = rows.some(item => item.code === 3) ? 3 : rows.some(item => item.code === 1) || round === 'unexplained' ? 1 : 0;
    return { ...base, code, reason: code ? 'Synchronization needs attention' : 'Synchronization complete', value: { outcomes: rows } };
  } } as unknown as ReturnType<typeof service.requestV0Services>);
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  onTestFinished(() => { vi.useRealTimers(); request.mockRestore(); log.mockRestore(); });
  const dir = process.env.SPIDER_GLOBAL_ROOT!;
  const site: Site = { root: dir, dir, machine: 'fixture.invalid', alias: 'hub', agentDir: dir, pkg: dir, trial: true, controller: '', run: 'fixture' };
  const done = deployFleet([site], false, async (site, step) => {
    if (step === 'sync') await runDeploySite(site, step);
    if (step === 'revert') seen.reverted = true;
  }).then(() => undefined, (error: Error) => error.message);
  return { seen, done, output: () => log.mock.calls.map(args => args.join(' ')).join('\n') };
}

it.each([
  // The round after a dropped link began after the agents stopped, so a quiet one is proof.
  ['a dropped link', ['down', 'quiet'], 2, undefined],
  ['an unreachable box', ['gone', 'quiet'], 2, undefined],
  ['a dropped link with other boxes unreachable', ['mixed', 'quiet'], 2, undefined],
  ['stores held back by a dropped link', ['quiet', 'down', 'holder', 'quiet'], 4, undefined],
  ['a dropped link before changes', ['down', 'changed', 'quiet'], 3, undefined],
  ['dropped links after changes', ['changed', 'down', 'gone', 'quiet'], 4, undefined],
  ['a link that stays down', ['gone', ...Array<SyncRound>(20).fill('down')], 21, 'Synchronization needs attention'],
  ['too many drops between changes', ['down', 'changed', ...Array<SyncRound>(20).fill('down')], 22, 'Synchronization needs attention'],
  ['a held-back store without a dropped link', ['held-back', 'quiet'], 1, 'Synchronization needs attention'],
  ['a real failure beside an unreachable box', ['failed'], 1, 'Synchronization needs attention'],
  ['a real failure after a dropped link', ['down', 'failed'], 2, 'Synchronization needs attention'],
  ['a failed command on a box', ['exited'], 1, 'Synchronization needs attention'],
  ['a failure without details', ['unexplained'], 1, 'Synchronization needs attention'],
  ['a lost hub request', ['lost'], 1, 'The roaming hub is unavailable'],
] as const)('handles %s during deploy sync', async (_label, rounds, expected, message) => {
  const { seen, done } = syncRounds(rounds);
  await vi.advanceTimersByTimeAsync(30 * 60_000);
  expect(await done).toBe(message);
  expect(seen.calls).toBe(expected);
  expect(seen.reverted).toBe(message !== undefined);
});

it('waits half a minute before it retries a dropped link and names the cause', async () => {
  const { seen, done, output } = syncRounds(['mixed', 'quiet']);
  await vi.advanceTimersByTimeAsync(29_900);
  expect(seen.calls).toBe(1);
  await vi.advanceTimersByTimeAsync(200);
  expect(await done).toBeUndefined();
  expect(seen.calls).toBe(2);
  expect(output()).toContain('Peer command failed (unavailable) (batch)');
});

it('keeps retrying a dropped link when every round is slow', async () => {
  const { seen, done } = syncRounds(['changed', 'changed', 'down', 'gone', 'down', 'quiet'], 9 * 60_000);
  await vi.advanceTimersByTimeAsync(120 * 60_000);
  expect(await done).toBeUndefined();
  expect(seen.calls).toBe(6);
});

it('logs safe sync operation details without exposing untrusted fields', async () => {
  const row = { code: 1 as const, reason: 'agent-operation-failed', operationId: 'op-a', operationKind: 'stores',
    causeCode: 'ENOENT', home: null, epoch: null, repairCommand: null, value: null };
  const outcome = { code: 1 as const, reason: 'Synchronization needs attention', operationId: '', home: null,
    epoch: null, repairCommand: null, value: { outcomes: [row, { ...row, operationId: 'op-b', operationKind: 'private-secret', causeCode: 'private-secret' },
      { ...row, operationId: 'op-c', reason: 'Peer command failed (spawn_failed)' }] } };
  const request = vi.spyOn(service, 'requestV0Services').mockReturnValue({ sync: async () => outcome } as unknown as ReturnType<typeof service.requestV0Services>);
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  onTestFinished(() => { request.mockRestore(); log.mockRestore(); });
  const dir = process.env.SPIDER_GLOBAL_ROOT!;
  const site: Site = { root: dir, dir, machine: 'fixture.invalid', alias: 'hub', agentDir: dir, pkg: dir, trial: true, controller: '', run: 'fixture' };
  await expect(runDeploySite(site, 'sync')).rejects.toThrow('Synchronization needs attention');
  const output = log.mock.calls.map(args => args.join(' ')).join('\n');
  expect(output).toContain('stores: agent-operation-failed [ENOENT] (op-a)');
  expect(output).toContain('stores: Peer command failed (spawn_failed) [ENOENT] (op-c)');
  expect(output).not.toContain('private-secret');
});

it.each([true, false])('warns only in trials that the installed supervisor is not serialized (trial=%s)', async trial => {
  const dir = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, 'supervisor-warning-'));
  const site: Site = { root: dir, dir, machine: 'fixture.invalid', alias: 'box', agentDir: dir, pkg: dir, trial, controller: '', run: 'fixture' };
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const spawn = vi.spyOn(childProcess, 'spawnSync').mockReturnValue({ status: 0, stdout: '', stderr: '' } as ReturnType<typeof childProcess.spawnSync>);
  syncBuiltinESMExports();
  onTestFinished(() => { Object.defineProperty(process, 'platform', platform); spawn.mockRestore(); syncBuiltinESMExports(); rmSync(dir, { recursive: true, force: true }); });
  Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });
  await runDeploySite(site, 'restart');
  const warnings = JSON.parse(readFileSync(join(dir, 'restart-warnings.json'), 'utf8')) as string[];
  expect(warnings.filter(warning => warning === 'supervisor from installed release; launches not serialized')).toHaveLength(trial ? 1 : 0);
});

it.each(['quiet', 'stop', 'backup', 'install', 'collect', 'convert', 'repos', 'restore', 'revert', 'services', 'restart'] as const)('runs a box %s in a detached unit that a retry can reattach to', async step => {
  const dir = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, 'restart-detached-'));
  const site: Site = { root: dir, dir, machine: 'fixture.invalid', alias: 'box', agentDir: dir, pkg: dir, trial: true, controller: '', run: 'fixture' };
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const spawn = vi.spyOn(childProcess, 'spawnSync').mockImplementation((command) => {
    if (command === 'systemd-run') writeFileSync(join(dir, 'step-restart-test.done'), '');
    return { status: 0, stdout: '', stderr: '' } as ReturnType<typeof childProcess.spawnSync>;
  });
  syncBuiltinESMExports();
  onTestFinished(() => { Object.defineProperty(process, 'platform', platform); spawn.mockRestore(); syncBuiltinESMExports(); vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); });
  vi.stubEnv('HC_SESSION', 'fixture-core');
  vi.stubEnv('HC_SOCKET', join(dir, 'core.sock'));
  vi.stubEnv('PI_INTERCOM_SCOPE_ID', 'fixture-scope');
  Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });
  await runDeploySite(site, step, 'restart-test');
  await runDeploySite(site, step, 'restart-test');
  const launches = spawn.mock.calls.filter(([command]) => command === 'systemd-run');
  expect(launches).toHaveLength(1);
  expect(launches[0][1]).toEqual(expect.arrayContaining(['HC_SESSION=fixture-core', `HC_SOCKET=${join(dir, 'core.sock')}`, 'PI_INTERCOM_SCOPE_ID=fixture-scope']));
});

function recoverySite(detached = true) {
  const dir = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, 'rollback-wait-'));
  const site: Site = { root: dir, dir, machine: 'fixture.invalid', alias: 'box', agentDir: dir, pkg: dir, trial: true, controller: '', run: 'fixture' };
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { ...platform, value: detached ? 'linux' : 'darwin' });
  vi.stubEnv('SPIDER_DEPLOY_DETACHED', detached ? '1' : undefined);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  writeFileSync(join(dir, 'step-stop.pid'), String(process.pid));
  onTestFinished(() => {
    vi.useRealTimers(); vi.unstubAllEnvs(); vi.restoreAllMocks();
    Object.defineProperty(process, 'platform', platform);
    rmSync(dir, { recursive: true, force: true });
  });
  return { site, dir, finishStop: () => writeFileSync(join(dir, 'step-stop.done'), '') };
}

it.each(['restore', 'revert', 'services', 'restart'] as const)('waits for the earlier detached step before %s', async step => {
  const { site, dir, finishStop } = recoverySite();
  const noop = async () => {};
  const work = vi.fn(noop);
  vi.spyOn(agentSteps, 'agents').mockReturnValue({ stop: noop, quiet: noop, services: work, restart: work });
  writeFileSync(join(dir, 'stores.json'), '[]');
  const next = runDeploySite(site, step, 'next').catch(error => error);
  await vi.advanceTimersByTimeAsync(999);
  expect(work).not.toHaveBeenCalled();
  expect(existsSync(join(dir, 'step-next.done'))).toBe(false);
  finishStop();
  await vi.advanceTimersByTimeAsync(1);
  expect(await next).toBeUndefined();
  expect(existsSync(join(dir, 'step-next.done'))).toBe(true);
});

it('bounds recovery at fifteen minutes and continues recovery on the other sites', async () => {
  const { site, dir } = recoverySite();
  const attempts: string[] = [];
  const pending = deployFleet(['hub', 'stuck', 'healthy'], false, async (alias, step) => {
    attempts.push(`${alias}:${step}`);
    if (alias !== 'stuck') return;
    if (step === 'stop') throw Error('Stop call expired');
    if (step === 'revert') await runDeploySite(site, step, 'next');
  }).catch(error => error);
  await vi.advanceTimersByTimeAsync(15 * 60_000 - 1);
  expect(attempts).toContain('healthy:revert');
  expect(existsSync(join(dir, 'step-next.done'))).toBe(false);
  expect(existsSync(join(dir, 'step-next.failed'))).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(await pending).toMatchObject({ message: expect.stringMatching(/earlier step.*still running.*15 minutes.*revert/i) });
  expect(attempts).toContain('healthy:restart');
  expect(attempts).not.toContain('stuck:restart');
});

it.each(['dead', 'done', 'failed', 'Mac'] as const)('reverts without waiting when the earlier step is %s', async state => {
  const { site, dir } = recoverySite(state !== 'Mac');
  if (state === 'dead') {
    const kill = process.kill;
    vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (pid === process.pid && signal === 0) throw Object.assign(Error('No such process'), { code: 'ESRCH' });
      return kill(pid, signal);
    });
  } else if (state !== 'Mac') writeFileSync(join(dir, `step-stop.${state}`), '');
  let done = false;
  const next = runDeploySite(site, 'revert', 'next').then(() => { done = true; });
  await vi.advanceTimersByTimeAsync(0);
  expect(done).toBe(true);
  await next;
});

it('cleanup still refuses immediately while an earlier step is alive', async () => {
  const { site } = recoverySite(false);
  await expect(runDeploySite(site, 'cleanup', 'next')).rejects.toThrow('An earlier step is still running; not cleaning up');
});

it('replays the agent after stop finishes instead of reporting it already running', async () => {
  const { site, finishStop } = recoverySite();
  let stopping = true, replayed = false, clock = 0;
  const output: string[] = [];
  const noop = async () => {};
  vi.spyOn(agentSteps, 'agents').mockReturnValue({ stop: noop, quiet: noop, services: noop, async restart() {
    const failures = await restartSaved([{ session: 'saved', launcher: 'deploy', agent: { address: 'old', file: '/fixture/saved',
      record: { argv: ['pi'], cwd: '/fixture', keep: true, labels: {}, restart_env: {} } } }], {
      async observe() {
        if (stopping) return { kind: 'live', pid: 1, birth: 'old', address: 'old' };
        return replayed ? { kind: 'live', pid: 2, birth: 'new', address: 'new' } : { kind: 'free' };
      },
      async replay() { replayed = true; return 'new'; },
      async terminal() { return { state: 'live', pid: 2 }; },
      restore: noop, async registered() { return true; }, async locked() { return true; }, async servicesActive() { return true; },
      now: () => clock, async pause(ms) { clock += ms; }, log: message => output.push(message),
    });
    expect(failures).toEqual([]);
  } });
  setTimeout(() => { stopping = false; finishStop(); }, 1000);
  const next = runDeploySite(site, 'restart', 'next').catch(error => error);
  await vi.advanceTimersByTimeAsync(1000);
  expect(await next).toBeUndefined();
  expect(output.join('\n')).not.toContain('already running; not replayed');
  expect(replayed).toBe(true);
});

it('retries a dropped tunnel but not a failed command', async () => {
  let calls = 0;
  const flaky = async () => { if (++calls < 3) throw Object.assign(Error('drop'), { code: 'unavailable' }); return 'ok'; };
  await expect(retryUnavailable(flaky, 12, async () => {})).resolves.toBe('ok');
  expect(calls).toBe(3);
  calls = 0;
  const broken = async () => { calls++; throw Object.assign(Error('exit 1'), { code: 'cli-exit' }); };
  await expect(retryUnavailable(broken, 12, async () => {})).rejects.toThrow('exit 1');
  expect(calls).toBe(1);
});

it('runs a retried step once, waits for a live attempt and fails after a dead one', async () => {
  const files = new Map<string, string>();
  let runs = 0, earlierAlive = true, waits = 0;
  const io = { exists: (p: string) => files.has(p), read: (p: string) => files.get(p)!, write: (p: string, t: string) => { files.set(p, t); },
    claim: (p: string, t: string) => files.has(p) ? false : (files.set(p, t), true),
    alive: () => earlierAlive, pause: async () => { if (++waits === 3) { files.set('done', ''); earlierAlive = false; } }, pid: 2 };
  files.set('busy', '1');
  await once('done', 'busy', async () => { runs++; }, io);
  expect([runs, waits]).toEqual([0, 3]);
  files.clear();
  await once('done', 'busy', async () => { runs++; }, io);
  await once('done', 'busy', async () => { runs++; }, io);
  expect(runs).toBe(1);
  files.clear();
  files.set('busy', '1');
  await expect(once('done', 'busy', async () => { runs++; }, io)).rejects.toThrow('stopped before finishing');
  expect(runs).toBe(1);
});

it.each([true, false])('converts an open v14 todo on the selected database (trial=%s)', trial => {
  const { sources: [source], control, workFiles: [live] } = nativeInput(true);
  chmodSync(join(source.globalRoot, 'roam'), 0o700);
  const global = openDb(join(source.globalRoot, 'spider.db'));
  global.exec('UPDATE roam_meta SET capture_enabled=1');
  global.close();
  const stores = backupStores(source.globalRoot, control, trial);
  const part = collectStores(source.globalRoot, control, HUB, stores, trial);
  const homes = convertStores([part], HUB, 'fixture', null);
  convertStores([part], HUB, 'fixture', homes);
  const target = stores.find(store => store.path === live)!;
  const db = openDbReadOnly(target.target)!;
  try {
    expect(db.pragma('user_version')).toBe(15);
    expect(db.prepare('SELECT goal FROM ledger_work').all()).toEqual([{ goal: 'local work' }]);
  } finally { db.close(); }
  if (!trial) restoreStores(stores);
  const old = openDbReadOnly(live)!;
  try {
    expect(old.pragma('user_version')).toBe(14);
    expect(old.prepare('SELECT text FROM todos').all()).toEqual([{ text: 'local work' }]);
  } finally { old.close(); }
});

it('moves eight v14 catalogs through the same serialized home and repo passes', () => {
  const parts = Array.from({ length: 8 }, (_, i) => {
    const machine = `${i + 1}`.repeat(8) + '-1111-4111-8111-111111111111';
    const { db, root } = createReplica('global', machine);
    db.exec('UPDATE roam_meta SET capture_enabled=1');
    db.close();
    renameSync(join(root, 'store.db'), join(root, 'spider.db'));
    const dir = join(root, 'job');
    mkdirSync(dir);
    return collectStores(root, dir, machine, backupStores(root, dir, true), true);
  });
  const inputs = decode<typeof parts>(encode(parts));
  const homes = parts.flatMap(part => convertStores(inputs, part.machine, 'fixture', null));
  for (const part of parts) {
    convertStores(inputs, part.machine, 'fixture', homes);
    const copy = openDbReadOnly(part.files[0].file.path)!;
    try { expect(copy.pragma('user_version')).toBe(15); } finally { copy.close(); }
  }
});

it('accepts delivery when histories match and the site read the whole hub stream', () => {
  const stream = (machine: string, id: string, through: number, writers: string, cursors: [string, string, number][]) =>
    ({ cut: { machine, stream: id, key: 'global', through }, writers: [['m', 's', writers]], cursors, spans: [] });
  const hub = stream('hub.invalid', 'h1', 505, 'same', [['box.invalid', 'b1', 504]]);
  const parts = (box: ReturnType<typeof stream>) => [
    { machine: 'hub.invalid', files: [{ stream: hub }] }, { machine: 'box.invalid', files: [{ stream: box }] }] as never;
  const box = stream('box.invalid', 'b1', 505, 'same', [['hub.invalid', 'h1', 505]]);
  expect(verifyDelivery(parts(box), { stream: box } as never)).toBe(hub.cut);
  const behind = stream('box.invalid', 'b1', 505, 'same', [['hub.invalid', 'h1', 504]]);
  expect(() => verifyDelivery(parts(behind), { stream: behind } as never)).toThrow('Incomplete delivery');
  const different = stream('box.invalid', 'b1', 505, 'other', [['hub.invalid', 'h1', 505]]);
  expect(() => verifyDelivery(parts(different), { stream: different } as never)).toThrow('Incomplete delivery');
});

it('ignores device numbers only for files a macOS machine owns, whichever machine checks', () => {
  const saved = { dev: '1', ino: '2' }, moved = { dev: '9', ino: '2' };
  expect(matchesSavedInodeAtSamePath(saved, moved, 'darwin')).toBe(true);
  expect(matchesSavedInodeAtSamePath(saved, moved, 'linux')).toBe(false);
  expect(matchesSavedInodeAtSamePath(saved, { dev: '1', ino: '3' }, 'darwin')).toBe(false);
});

it('finds an earlier step still running so restore never writes under it', () => {
  const { control: dir } = nativeInput(false);
  writeFileSync(join(dir, 'step-a.pid'), '11'); writeFileSync(join(dir, 'step-a.done'), '');
  writeFileSync(join(dir, 'step-b.pid'), '12');
  writeFileSync(join(dir, 'step-own.pid'), '13');
  expect(earlierStepRunning(dir, 'own', pid => pid !== 12)).toBe(false);
  expect(earlierStepRunning(dir, 'own', () => true)).toBe(true);
  expect(earlierStepRunning(dir, 'b', pid => pid === 12)).toBe(false);
});

it('reattaches after a Node warning precedes the hc timeout', async () => {
  let calls = 0;
  const result = await retryBoxStep(async () => {
    if (++calls === 1) throw new HerdrError('cli-exit', 'failed', {
      exitCode: 124, stderr: '(node:123) ExperimentalWarning: fixture\n[hc] timed out after 600000 ms: ended\n',
    });
    return Buffer.from('finished');
  }, async () => {});
  expect(result.toString()).toBe('finished');
  expect(calls).toBe(2);
});

it('reattaches once after a timed-out call, then stops on a stuck machine', async () => {
  let calls = 0;
  const timeout = () => Object.assign(new Error('deadline'), { code: 'cli-timeout' });
  const once = async () => { if (calls++ < 1) throw timeout(); return 'ok'; };
  await expect(retryUnavailable(once, 12, async () => {})).resolves.toBe('ok');
  calls = 0;
  const stuck = async () => { calls++; throw timeout(); };
  await expect(retryUnavailable(stuck, 72, async () => {})).rejects.toThrow('deadline');
  expect(calls).toBe(2);
});

it('treats an in-tree copy of a privately linked store on the same stream as retired', () => {
  const link = { store_key: 'worktree:demo:v0-1', file: '/g/roam/stores/abc.db', storage: 'private', stream_id: 's1' };
  const meta = { storeKey: 'worktree:demo:v0-1', stream: 's1' }, listed = new Set([link.file, '/w/.spider/project.db']);
  expect(retiredCopy([link], '/w/.spider/project.db', meta, listed)).toBe(true);
  // The private copy itself, a different stream, an unlisted link or a native link are not retired.
  expect(retiredCopy([link], link.file, meta, listed)).toBe(false);
  expect(retiredCopy([link], '/w/.spider/project.db', { ...meta, stream: 's2' }, listed)).toBe(false);
  expect(retiredCopy([link], '/w/.spider/project.db', meta, new Set(['/w/.spider/project.db']))).toBe(false);
  expect(retiredCopy([{ ...link, storage: 'native' }], '/w/.spider/project.db', meta, listed)).toBe(false);
});

it('recopies a store that changed while it was copied', () => {
  const { control: dir } = nativeInput(false);
  const from = join(dir, 'live.db'), to = join(dir, 'copy.db');
  writeFileSync(from, 'first');
  let writes = 0;
  copy(from, to, false, () => { if (writes++ === 0) writeFileSync(from, 'second, written during the copy'); });
  expect(readFileSync(to, 'utf8')).toBe('second, written during the copy');
  expect(writes).toBe(2);
});

it('waits for a detached step across a dropped connection without starting it twice', async () => {
  const files = new Map<string, string>(), running = new Set<number>();
  let launches = 0, clock = 0;
  const paths = { done: 'done', busy: 'pid', failed: 'failed' };
  const launch = () => { launches++; files.set('pid', '42'); running.add(42); };
  const io = (onPause: () => void) => ({ exists: (p: string) => files.has(p), read: (p: string) => files.get(p)!,
    alive: (pid: number) => running.has(pid), now: () => clock, pause: async () => { clock += 1000; onPause(); } });
  // The first waiter loses its connection while the step runs.
  let pauses = 0;
  await expect(waitDetached(paths, launch, io(() => { if (++pauses === 3) throw Error('connection dropped'); })))
    .rejects.toThrow('connection dropped');
  // The retry finds it running, does not launch again, and returns once it is done.
  pauses = 0;
  await waitDetached(paths, launch, io(() => { if (++pauses === 5) { files.set('done', ''); running.delete(42); } }));
  expect(launches).toBe(1);
  // A later retry returns at once.
  await waitDetached(paths, launch, io(() => { throw Error('should not wait'); }));
  expect(launches).toBe(1);
});

it('reports a detached step that failed or died', async () => {
  const paths = { done: 'done', busy: 'pid', failed: 'failed' };
  const failed = new Map([['pid', '7'], ['failed', 'SqliteError: boom']]);
  const io = (files: Map<string, string>) => ({ exists: (p: string) => files.has(p), read: (p: string) => files.get(p)!,
    alive: () => false, now: () => 0, pause: async () => {} });
  await expect(waitDetached(paths, () => {}, io(failed))).rejects.toThrow('Step failed: SqliteError: boom');
  await expect(waitDetached(paths, () => {}, io(new Map([['pid', '7']])))).rejects.toThrow('stopped before finishing');
  let clock = 0;
  let abandoned = 0;
  await expect(waitDetached(paths, () => {}, { ...io(new Map()), now: () => (clock += 30_000) }, () => { abandoned++; }))
    .rejects.toThrow('did not start');
  expect(abandoned).toBe(1);
});

it('keeps hub sync off while a site is left stopped', async () => {
  const starts: string[] = [];
  const run = deployFleet([0, 1, 2], false, async (site, step) => {
    if (step === 'convert' && site === 2) throw new Error('site failed');
    if (step === 'restore' && site === 2) throw new Error('restore failed');
    if (step === 'services' || step === 'restart' || step === 'controller') starts.push(`${site}:${step}`);
  });
  await expect(run).rejects.toThrow('restore failed');
  expect(starts).toEqual(['1:services', '0:restart', '1:restart', '0:controller']);
});

it('switches the package and restores the original extension and CLI path', async () => {
  const { control: dir } = nativeInput(false);
  const site: Site = { root: dir, dir, agentDir: dir, pkg: join(dir, 'active'), machine: HUB,
    controller: '', run: 'fixture', alias: 'hub', trial: true };
  mkdirSync(site.pkg);
  mkdirSync(join(dir, 'extensions'));
  mkdirSync(join(dir, 'package'));
  const shim = join(dir, 'extensions/spider.ts'), cli = join(site.pkg, 'cli');
  writeFileSync(shim, 'before');
  writeFileSync(cli, 'old');
  writeFileSync(join(dir, 'package/cli'), 'new');
  mkdirSync(join(site.pkg, '.spider'));
  const store = join(site.pkg, '.spider/project.db');
  writeFileSync(store, 'live data');
  await switchPackage(site, false);
  expect(readFileSync(cli, 'utf8')).toBe('new');
  expect(readFileSync(store, 'utf8')).toBe('live data');
  expect(readFileSync(shim, 'utf8')).toContain(join(site.pkg, 'dist/extension.js'));
  await switchPackage(site, true);
  expect(readFileSync(cli, 'utf8')).toBe('old');
  expect(readFileSync(store, 'utf8')).toBe('live data');
  expect(readFileSync(shim, 'utf8')).toBe('before');
  expect(existsSync(`${site.pkg}.next-${site.run}`)).toBe(false);
});

it('keeps the enrolled home as the single owner of an open todo', () => {
  const { sources: [source], control, workFiles: [live] } = nativeInput(false);
  const global = openDb(join(source.globalRoot, 'spider.db'));
  global.exec(`UPDATE roam_meta SET capture_enabled=1;
    INSERT INTO session_homes(session_id,machine_id,epoch,updated_at,state) VALUES ('parent','${HUB}',1,1,'running')`);
  global.close();
  const work = openDb(live);
  work.exec(`UPDATE roam_meta SET store_key='${WORK_KEY}',capture_enabled=1;
    INSERT INTO roam_sessions(session_id,epoch,state) VALUES ('parent',1,'active');
    INSERT INTO todos(uuid,session_id,seq,text,created_at) VALUES ('${'b'.repeat(32)}','parent',1,'home todo',2)`);
  work.close();
  const stores = backupStores(source.globalRoot, control, true);
  const part = collectStores(source.globalRoot, control, HUB, stores, true);
  const homes = convertStores([part], HUB, 'fixture', null);
  expect(homes).toMatchObject([{ kind: 'roaming', root: { value: { root: 'parent', count: 1 } } }]);
  const db = openDbReadOnly(stores.find(s => s.path === live)!.target)!;
  try { expect(db.prepare('SELECT goal FROM ledger_work').all()).toEqual([{ goal: 'home todo' }]); }
  finally { db.close(); }
});

it('stops only the children left after the two-minute grace period', async () => {
  let now = 0;
  const remaining = await drainChildren(async () => now ? [42] : [42, 43], () => now, async ms => { now += ms; });
  expect(remaining).toEqual([42]);
  expect(now).toBe(120_000);
  expect(await drainChildren(async () => [], () => now, async () => { throw Error('unexpected wait'); })).toEqual([]);
});

it('routes a child transcript todo to its parent when the session has no SQL parent', () => {
  const { sources: [source], control, workFiles: [live] } = nativeInput(false);
  const global = openDb(join(source.globalRoot, 'spider.db'));
  global.exec('UPDATE roam_meta SET capture_enabled=1');
  global.close();
  const run = '22222222-1111-4111-8111-111111111111';
  const directory = join(control, 'subagent-sessions', run);
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, run + '.jsonl'), JSON.stringify({ type: 'session', version: 3, id: 'child',
    cwd: source.projects[0].project, timestamp: '2026-01-01T00:00:00Z' }) + '\n');
  const db = openDb(live);
  db.exec(`INSERT INTO sessions(id,started_at,origin_machine) VALUES ('child',1,'${HUB}');
    INSERT INTO runs(id,session_id,agent,status,origin_machine) VALUES ('${run}','parent','worker','done','${HUB}');
    INSERT INTO todos(uuid,session_id,seq,text,created_at) VALUES ('${'b'.repeat(32)}','child',1,'child todo',2)`);
  db.prepare(`INSERT INTO run_events(uuid,run_id,session_id,ts,type,payload)
    VALUES (?,?, 'parent',1,'child_transcript',?)`).run('d'.repeat(32), run, JSON.stringify({ version: 1, directory }));
  db.close();
  const stores = backupStores(source.globalRoot, control, true);
  const part = collectStores(source.globalRoot, control, HUB, stores, true);
  convertStores([part], HUB, 'fixture', null);
  const copy = openDbReadOnly(stores.find(s => s.path === live)!.target)!;
  try { expect(copy.prepare('SELECT session_id FROM ledger_work').all()).toEqual([{ session_id: 'parent' }]); }
  finally { copy.close(); }
});

it('removes only the trial database copies after the controller restarts', async () => {
  const { control: dir } = nativeInput(false);
  for (const name of ['backup', 'roam/backups']) mkdirSync(join(dir, name), { recursive: true });
  const copies = ['backup/0.db', '0.db', '1.db-wal', '1.db-shm', 'catalog.db', 'journal.db', 'roam/backups/copy.db'];
  const retained = ['other.db', 'roam/other.db', 'stores.json', 'deploy.log', 'restart-failures.json'];
  for (const name of [...copies, ...retained]) writeFileSync(join(dir, name), 'fixture');
  const steps: string[] = [];
  await deployFleet([0, 1], true, async (i, step) => { steps.push(`${i}:${step}`); });
  expect(steps.slice(-3)).toEqual(['0:controller', '0:cleanup', '1:cleanup']);
  cleanTrial(dir);
  expect(copies.filter(name => existsSync(join(dir, name)))).toEqual([]);
  expect(retained.filter(name => !existsSync(join(dir, name)))).toEqual([]);
});

it('cleans failed trials on all sites after recovery and still reports the failure', async () => {
  const steps: string[] = [];
  const run = deployFleet([0, 1, 2], true, async (site, step) => {
    steps.push(`${site}:${step}`);
    if (site === 1 && step === 'services') throw Error('service failed');
    if (site === 2 && step === 'restart') throw Error('session failed');
    if (site === 0 && step === 'cleanup') throw Error('cleanup failed');
  });
  await expect(run).rejects.toThrow(/service failed.*session failed.*cleanup failed/);
  expect(steps).not.toContain('1:restart');
  expect(steps.filter(step => step.endsWith(':revert'))).toEqual(['0:revert', '1:revert', '2:revert']);
  expect(steps.slice(-4)).toEqual(['0:controller', '0:cleanup', '1:cleanup', '2:cleanup']);
});

it('retains a trial copy until the earlier step finishes', async () => {
  const { control: dir } = nativeInput(false);
  const site: Site = { root: dir, dir, agentDir: dir, pkg: join(dir, 'active'), machine: BOX,
    controller: '', run: 'fixture', alias: 'box', trial: true };
  const copy = join(dir, '0.db');
  writeFileSync(copy, 'trial copy');
  writeFileSync(join(dir, 'step-writer.pid'), String(process.pid));
  const umask = process.umask();
  onTestFinished(() => { process.umask(umask); });
  await expect(runDeploySite(site, 'cleanup', 'early')).rejects.toThrow('An earlier step is still running');
  expect(readFileSync(copy, 'utf8')).toBe('trial copy');
  writeFileSync(join(dir, 'step-writer.done'), '');
  await runDeploySite(site, 'cleanup', 'finished');
  expect(existsSync(copy)).toBe(false);
});

it('does not clean up live runs', async () => {
  const steps: Step[] = [];
  await deployFleet([0], false, async (_, step) => { steps.push(step); });
  expect(steps).not.toContain('cleanup');
});

it('takes a populated pre-roaming store through v14 before converting its todos', () => {
  const { sources: [source], control: dir, workFiles: [path] } = nativeInput(false);
  unlinkSync(path);
  const db = openDb(path);
  db.exec(WORKTREE_SCHEMA);
  db.exec(`PRAGMA user_version=13;
    INSERT INTO sessions(id,started_at) VALUES ('old',1);
    INSERT INTO todos(id,session_id,seq,text,created_at) VALUES (1,'old',1,'before roaming',1)`);
  db.close();
  const catalog = openDb(join(source.globalRoot, 'spider.db'));
  try { catalog.exec('UPDATE roam_meta SET capture_enabled=1'); } finally { catalog.close(); }
  const stores = backupStores(source.globalRoot, dir, true);
  const part = collectStores(source.globalRoot, dir, HUB, stores, true);
  convertStores([part], HUB, 'fixture', null);
  const copy = openDbReadOnly(stores.find(store => store.path === path)!.target)!;
  try {
    expect(copy.pragma('user_version')).toBe(15);
    expect(copy.prepare('SELECT session_id,goal FROM ledger_work').all()).toEqual([{ session_id: 'old', goal: 'before roaming' }]);
  } finally { copy.close(); }
});

function localTrial() {
  const { sources: [source], control, workFiles: [live] } = nativeInput(true);
  const global = openDb(join(source.globalRoot, 'spider.db'));
  global.exec('UPDATE roam_meta SET capture_enabled=1');
  global.close();
  const db = openDb(live);
  db.exec(`INSERT INTO runs(id,session_id,agent,status,origin_machine) VALUES ('run','parent','worker','done','${HUB}')`);
  return { db, control, collect() {
    db.close();
    const stores = backupStores(source.globalRoot, control, true);
    const part = collectStores(source.globalRoot, control, HUB, stores, true);
    return { part, path: stores.find(s => s.path === live)!.target };
  } };
}

it('keeps invalid UTF-8 event text byte-for-byte across conversion', () => {
  const { db, collect } = localTrial();
  db.exec(`INSERT INTO run_events(uuid,run_id,session_id,ts,type,payload)
    VALUES ('a','run','parent',1,'message',CAST(X'418042' AS TEXT))`);
  const { part, path } = collect();
  convertStores([part], HUB, 'fixture', null);
  const copy = openDbReadOnly(path)!;
  try {
    expect(copy.prepare('SELECT typeof(payload) AS storage,hex(payload) AS bytes FROM run_events').get())
      .toEqual({ storage: 'text', bytes: '418042' });
    expect(copy.pragma('user_version')).toBe(15);
  } finally { copy.close(); }
});

it('keeps application payloads and unrelated journal rows off the wire', () => {
  const { db, control, collect } = localTrial();
  const journal = openDb(join(control, 'journal.db'));
  const text = 'private original'.repeat(1024);
  journal.exec(`CREATE TABLE roam_operations(operation_id TEXT PRIMARY KEY,kind TEXT,result_json TEXT);
    CREATE TABLE roam_operation_actions(operation_id TEXT,action TEXT,result_json TEXT)`);
  journal.prepare("INSERT INTO roam_operations VALUES ('unrelated','export',?)").run(text);
  journal.close();
  db.prepare('UPDATE todos SET text=?').run(text);
  const { part } = collect();
  expect(Buffer.byteLength(JSON.stringify(part))).toBeLessThan(10_000);
  expect(JSON.stringify(part).includes(text)).toBe(false);
});

it('refuses to convert a changed target after exchanging pins', () => {
  const { collect } = localTrial();
  const { part, path } = collect();
  const db = openDb(path);
  db.exec("UPDATE todos SET text='different'");
  db.close();
  expect(() => convertStores([part], HUB, 'fixture', null)).toThrow(/changed/i);
});

it('keeps unattributable todos readable and reports a hold without blocking verified work', () => {
  const { db, collect } = localTrial();
  db.exec(`INSERT INTO todos(uuid,session_id,seq,text,created_at) VALUES ('${'c'.repeat(32)}','orphan',1,'keep me',2)`);
  const { part, path } = collect();
  convertStores([part], HUB, 'fixture', null);
  const copy = openDbReadOnly(path)!;
  try {
    expect(copy.prepare('SELECT goal FROM ledger_work').all()).toEqual([{ goal: 'local work' }]);
    expect(copy.prepare('SELECT text,session_id FROM ledger_held_todos').all()).toEqual([{ text: 'keep me', session_id: 'orphan' }]);
    expect(upgradeDiagnostic(copy, 'orphan')).toMatchObject([{ code: 'invalid-session', root: 'unknown' }]);
  } finally { copy.close(); }
});

it('keeps originals from a retired writer held, without demanding its participation', () => {
  const { control, workFiles: [live], sources: [source] } = nativeInput(false);
  const global = openDb(join(source.globalRoot, 'spider.db'));
  global.exec(`UPDATE roam_meta SET capture_enabled=1;
    INSERT INTO session_homes(session_id,machine_id,epoch,updated_at,state) VALUES ('parent','${BOX}',1,1,'running')`);
  global.close();
  const work = openDb(live);
  work.exec(`UPDATE roam_meta SET store_key='${WORK_KEY}',capture_enabled=1;
    INSERT INTO roam_sessions(session_id,epoch,state) VALUES ('parent',1,'active');
    INSERT INTO todos(uuid,session_id,seq,text,created_at) VALUES ('${'b'.repeat(32)}','parent',1,'retired',2);
    UPDATE roam_changes SET origin_machine='${BOX}',origin_stream='${randomUUID()}';
    UPDATE roam_versions SET origin_machine='${BOX}',origin_stream=(SELECT origin_stream FROM roam_changes LIMIT 1);
    UPDATE roam_sessions SET state='retired'`);
  work.close();
  const stores = backupStores(source.globalRoot, control, true);
  const part = collectStores(source.globalRoot, control, HUB, stores, true);
  convertStores([part], HUB, 'fixture', null);
  const copy = openDbReadOnly(stores.find(s => s.path === live)!.target)!;
  try {
    expect(copy.prepare('SELECT text FROM ledger_held_todos').all()).toEqual([{ text: 'retired' }]);
    expect(copy.prepare('SELECT goal FROM ledger_work').all()).toEqual([]);
  } finally { copy.close(); }
});

it('converts once on a verified remote home and not on the hub replica', () => {
  const global = createReplica('global', HUB), work = createReplica('worktree', BOX);
  global.db.exec(`UPDATE roam_meta SET capture_enabled=1;
    INSERT INTO session_homes(session_id,machine_id,epoch,updated_at,state) VALUES ('remote','${BOX}',1,1,'running');
    INSERT INTO global_memory(uuid,category,content,created_at) VALUES ('m1','insight','one',1)`);
  work.db.exec(`INSERT INTO sessions(id,started_at,origin_machine) VALUES ('remote',1,'${BOX}');
    UPDATE roam_meta SET capture_enabled=1;
    INSERT INTO roam_sessions(session_id,epoch,state) VALUES ('remote',1,'active');
    INSERT INTO todos(uuid,session_id,seq,text,created_at) VALUES ('${'b'.repeat(32)}','remote',1,'remote work',2)`);
  global.db.close(); work.db.close();
  const streams = { global: randomUUID(), worktree: randomUUID() };
  const sites = [HUB, BOX].map(machine => {
    const dir = join(machine === HUB ? global.root : work.root, 'trial');
    mkdirSync(dir);
    const stores = (['global','worktree'] as const).map(scope => {
      const path = join(dir, `${scope}.db`);
      const source = scope === 'global' ? global : work;
      copyFileSync(join(source.root, 'store.db'), path);
      const db = openDb(path);
      const mine = source.machineId === machine;
      const peerStream = mine ? streams[scope] : db.prepare('SELECT stream_id FROM roam_meta').pluck().get();
      if (!mine) {
        db.prepare('UPDATE roam_meta SET machine_id=?,stream_id=?').run(machine, streams[scope]);
        if (scope === 'worktree') db.exec("UPDATE roam_sessions SET state='retired'");
        else db.exec("UPDATE roam_changes SET change_id='memory-replay-v1:'||change_id WHERE entity='global_memory'");
      }
      db.prepare('INSERT INTO roam_cursors VALUES (?,?,(SELECT count(*) FROM roam_changes))').run(machine === HUB ? BOX : HUB, peerStream);
      db.close();
      return { path, target: path, backup: path, scope, project: dir };
    });
    return { stores, part: collectStores(dir,dir,machine,stores,true) };
  });
  const parts = decode<ReturnType<typeof collectStores>[]>(encode(sites.map(s => s.part)));
  const homes = parts.flatMap(p => convertStores(parts, p.machine, 'fixture', null));
  expect(homes).toMatchObject([{ kind: 'roaming', pin: { machine: BOX }, root: { value: { count: 1 } } }]);
  for (const { part, stores } of sites) {
    const db = openDbReadOnly(stores[1].path)!;
    try { expect(db.prepare('SELECT goal FROM ledger_work').all()).toEqual(part.machine === BOX ? [{ goal: 'remote work' }] : []); }
    finally { db.close(); }
  }
});

it('reads the home result before retiring a repository original', () => {
  const { control, workFiles: [live], sources: [source] } = nativeInput(false);
  const global = openDb(join(source.globalRoot, 'spider.db'));
  global.exec('UPDATE roam_meta SET capture_enabled=1'); global.close();
  const repo = openDb(source.repos[0].path);
  repo.exec(`CREATE TABLE todos(id INTEGER PRIMARY KEY,uuid TEXT,session_id TEXT,seq INTEGER,text TEXT,done INTEGER,created_at INTEGER,updated_at INTEGER);
    INSERT INTO todos VALUES (1,'${'b'.repeat(32)}','parent',1,'from repo',0,2,NULL)`);
  repo.close();
  const stores = backupStores(source.globalRoot, control, true);
  const part = collectStores(source.globalRoot, control, HUB, stores, true);
  const homes = convertStores([part], HUB, 'fixture', null);
  expect(homes).toHaveLength(1);
  convertStores([part], HUB, 'fixture', decode(encode(homes)));
  const db = openDbReadOnly(stores.find(s => s.path === live)!.target)!;
  try { expect(db.prepare('SELECT goal FROM ledger_work').all()).toEqual([{ goal: 'from repo' }]); }
  finally { db.close(); }
});

it('does not replace invalid todo text with a Unicode replacement character', () => {
  const { db, collect } = localTrial();
  db.exec("UPDATE todos SET text=CAST(X'618062' AS TEXT)");
  const { part, path } = collect();
  convertStores([part], HUB, 'fixture', null);
  const copy = openDbReadOnly(path)!;
  try {
    expect(copy.prepare('SELECT goal FROM ledger_work').all()).toEqual([]);
    expect(copy.prepare('SELECT hex(text) FROM ledger_held_todos').pluck().get()).toBe('618062');
  } finally { copy.close(); }
});

it('holds an invalid original identity instead of inventing one or blocking the store', () => {
  const { db, collect } = localTrial();
  db.exec("INSERT INTO todos(uuid,session_id,seq,text,created_at) VALUES ('old','parent',2,'no UUID',2)");
  const { part, path } = collect();
  convertStores([part], HUB, 'fixture', null);
  const copy = openDbReadOnly(path)!;
  try {
    expect(copy.prepare('SELECT goal FROM ledger_work').all()).toEqual([{ goal: 'local work' }]);
    expect(copy.prepare('SELECT text,uuid FROM ledger_held_todos').all()).toEqual([{ text: 'no UUID', uuid: 'old' }]);
  } finally { copy.close(); }
});
