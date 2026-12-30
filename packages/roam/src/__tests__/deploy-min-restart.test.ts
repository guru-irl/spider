import { expect, it, onTestFinished, vi } from 'vitest';
vi.mock('../relocate/local-process', async original => ({
  ...await original<typeof import('../relocate/local-process')>(), localPiInventory: vi.fn().mockResolvedValue([]),
}));
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import childProcess from 'node:child_process';
import nodeFs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { performance } from 'node:perf_hooks';
import timers from 'node:timers/promises';
import { IntercomClient } from '@spider/intercom/broker/client';
import * as hc from '@spider/herdr/client/hc';
import * as handoff from '@spider/herdr/jobs/handoff';
import * as local from '../relocate/local';
import * as terminal from '../deploy-min-terminal';
import { localShellInspection } from '../relocate/restored-shell';
import { claimIdLock } from '@spider/herdr/sessions/id-lock';
import * as idLock from '@spider/herdr/sessions/id-lock';
import { createProcessPresence, type PresenceRecord } from '@spider/herdr/sessions/presence';
import { createTerminalRegistry } from '@spider/herdr/sessions/registry';
import { CommittedRestartError, deployFleet, type Step } from '../deploy-min';
import { committedSiteFailures } from '../deploy-min-owner';
import { agents, captureRegistrations, classifyRestartHome, closeCapturedShell, createRestartIntercomCheck, findRunningTerminal, inspectRestartOwner, prepareRestartItems, restoreRestartMetadata, restartSaved, waitForService, type RestartPorts, type RestartItem } from '../deploy-min-agents';
import { createReplica } from '../../../db-core/src/__tests__/roam-v14-replica';
import { BOX, HUB } from '../../../db-core/src/__tests__/fixtures/upgrade-plan';
import { supervisorOwnsHome } from '../relocate/supervisor';
import type { RelocateHome } from '../relocate/types';

it('restarts without replaying an unreadable stop warning list', async () => {
  const root = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, 'bad-stop-warning-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'stop-warnings.json'), '[');
  await expect(agents(root, root, 'fixture.invalid', '', 'fixture.invalid').restart(false)).resolves.toBeUndefined();
  expect(JSON.parse(readFileSync(join(root, 'restart-warnings.json'), 'utf8'))).toEqual([]);
});

it('writes a restart failure report when the exited-agent list is incomplete', async () => {
  const root = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, 'exited-agents-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'exited-agents.json'), '[');
  await expect(agents(root, root, 'fixture', '', 'fixture').restart(false)).rejects.toThrow();
  expect(JSON.parse(readFileSync(join(root, 'restart-failures.json'), 'utf8'))).toMatchObject([
    { session: 'site', reason: expect.any(String) },
  ]);
});

it('assigns only a locally running home to the supervisor', () => {
  const local = { sessionId: 's', machineId: 'box', epoch: 1, moveId: null,
    updatedAt: 1, state: 'running', destination: null } as RelocateHome;
  expect(supervisorOwnsHome(local, 'box')).toBe(true);
  expect(supervisorOwnsHome({ ...local, state: 'stopped' } as RelocateHome, 'box')).toBe(false);
  expect(supervisorOwnsHome({ ...local, machineId: 'elsewhere' } as RelocateHome, 'box')).toBe(false);
  expect(supervisorOwnsHome(null, 'box')).toBe(false);
});

it('reads supervisor ownership from the local home catalog', () => {
  const { db, root } = createReplica('global', BOX);
  db.prepare("INSERT INTO session_homes(session_id,machine_id,epoch,updated_at,state) VALUES (?, ?, 1, 1, 'running')").run('local', BOX);
  db.prepare("INSERT INTO session_homes(session_id,machine_id,epoch,updated_at,state) VALUES (?, ?, 1, 1, 'running')").run('away', HUB);
  db.close();
  expect(classifyRestartHome(join(root, 'store.db'), 'local', BOX)).toBe('supervisor');
  expect(classifyRestartHome(join(root, 'store.db'), 'native', BOX)).toBe('deploy');
  expect(classifyRestartHome(join(root, 'store.db'), 'away', BOX)).toBe('other-home');
});

const item = (session: string, launcher: RestartItem['launcher']): RestartItem => ({
  session, launcher, agent: { address: 'old', file: `/sessions/${session}`, registeredBefore: true, record: {
    argv: ['pi', '--session', `/sessions/${session}`], cwd: '/work', keep: true, labels: {}, restart_env: {},
  } },
});

function restartFixture() {
  let time = 0;
  const launches: string[] = [], restored: string[] = [], messages: string[] = [];
  const ports: RestartPorts = {
    async observe() { return { kind: 'free' }; },
    async replay(row) { launches.push(row.session); return `new-${launches.length}`; },
    async terminal() { return { state: 'live' }; },
    async restore(row) { restored.push(row.session); },
    async registered() { return true; },
    async locked() { return true; },
    async servicesActive() { return true; },
    now: () => time, async pause(ms) { time += ms; }, log: message => messages.push(message),
  };
  return { ports, launches, restored, messages };
}

it.each(['idle', 'login-prefix', 'plain-bash', 'closed', 'child', 'late-exec', 'pid', 'foreground', 'no-foreground', 'argv', 'script', 'birth', 'lost-replacement', 'kill-error', 'failed', 'already-running'] as const)(
  'cleans up a captured shell only after a confirmed replay (%s)', async scenario => {
    const row = item('saved', 'deploy');
    const shell = { pid: 70, birth: 'shell-birth', program: scenario === 'plain-bash' ? 'bash' : 'zsh', coreId: 'core' };
    const closes = ['idle', 'login-prefix', 'plain-bash'].includes(scenario);
    Object.assign(row.agent, { shell });
    const { ports, launches, messages } = restartFixture();
    const killed: string[] = [], events: string[] = [];
    let checked = false;
    ports.observe = async () => scenario === 'already-running' || launches.length
      ? { kind: 'live', pid: 71, birth: 'new', address: 'new-1' } : { kind: 'free' };
    ports.terminal = async () => scenario === 'failed' ? { state: 'finished' } : { state: 'live', pid: 71 };
    Object.assign(ports, { cleanup: async () => {
      events.push('cleanup');
      await closeCapturedShell(row.agent, {
        coreId: 'core',
        async record() { return { address: 'old', state: scenario === 'closed' ? 'finished' : 'live',
          pid: scenario === 'pid' ? 72 : 70, argv: scenario === 'argv' || scenario === 'late-exec' && checked ? ['vim'] : scenario === 'script' ? ['/bin/zsh', 'job.sh'] : scenario === 'login-prefix' ? ['-zsh'] : scenario === 'plain-bash' ? ['/bin/bash'] : ['/bin/zsh', '-l'],
          ...(scenario === 'no-foreground' ? {} : { foreground: { pid: scenario === 'foreground' ? 73 : 70 } }) }; },
        birth: () => scenario === 'birth' ? 'other' : 'shell-birth',
        async children() { checked = true; return scenario === 'child'; },
        async confirmed() { return scenario !== 'lost-replacement'; },
        async kill(address: string) { if (scenario === 'kill-error') throw Error('fixture failure'); killed.push(address); },
      });
    } });
    const failures = await restartSaved([row], ports);
    expect(killed).toEqual(closes ? ['core/old'] : []);
    if (scenario === 'failed') expect(failures).toMatchObject([{ session: 'saved' }]);
    else expect(failures).toEqual([]);
    if (scenario === 'failed' || scenario === 'already-running') {
      expect(events).toEqual([]);
      if (scenario === 'already-running') expect(messages.join(' ')).toMatch(/shell.*left open/i);
    } else {
      expect(events).toEqual(['cleanup']);
      expect(ports.now()).toBeGreaterThanOrEqual(35_000);
      if (closes || scenario === 'closed') expect(messages.join(' ')).not.toMatch(/left open/i);
      else expect(messages.join(' ')).toMatch(/shell.*left open/i);
    }
  });

it.each([true, false])('cleans up a supervisor shell only when the old Pi was signalled (signalled=%s)', async signalled => {
  const row = item('saved', 'supervisor');
  Object.assign(row.agent, { shell: { pid: 70, birth: 'shell-birth', program: 'zsh', coreId: 'core' } });
  const { ports, messages } = restartFixture(), cleaned: string[] = [];
  ports.observe = async () => ({ kind: 'live', pid: 71, birth: 'new', address: 'new' });
  Object.assign(ports, { cleanup: async () => { cleaned.push(row.session); } });
  const result = await restartSaved([row], ports, { signalled: signalled ? [{ session: 'saved', pid: 72, birth: 'old' }] : [] });
  expect(result).toEqual([]);
  expect(cleaned).toEqual(signalled ? ['saved'] : []);
  if (!signalled) expect(messages.join(' ')).toMatch(/shell.*left open/i);
});

it('allows a full startup window after a slow old Pi exits', async () => {
  const row = item('saved', 'deploy');
  row.agent.registeredBefore = false;
  let now = 0, launchedAt = -1;
  const ports: RestartPorts = {
    async observe() {
      if (now < 58_500) return { kind: 'live', pid: 1, birth: 'old', address: 'old' };
      if (launchedAt < 0 || now < launchedAt + 3000) return { kind: 'free' };
      return { kind: 'live', pid: 2, birth: 'new', address: 'new' };
    },
    async replay() { launchedAt = now; return 'new'; },
    async terminal() { return { state: 'live', pid: 2 }; },
    async restore() {}, async registered() { return true; }, async locked() { return true; },
    async servicesActive() { return true; }, now: () => now, async pause(ms) { now += ms; }, log() {},
  };
  expect(await restartSaved([row], ports, { signalled: [{ session: 'saved', pid: 1, birth: 'old' }] })).toEqual([]);
  expect(launchedAt).toBeGreaterThanOrEqual(58_500);
});

it('splits the real saved roster so only the native session is replayed', async () => {
  const { db, root } = createReplica('global', BOX);
  db.prepare("INSERT INTO session_homes(session_id,machine_id,epoch,updated_at,state) VALUES (?, ?, 1, 1, 'running')").run('roaming', BOX);
  db.close();
  const rows = ['roaming', 'native'].map(session => {
    const row = item(session, 'deploy').agent;
    row.file = join(root, `${session}.jsonl`);
    writeFileSync(row.file, JSON.stringify({ type: 'session', id: session, cwd: '/work', version: 3 }) + '\n');
    return row;
  });
  const prepared = await prepareRestartItems(rows, { database: join(root, 'store.db'), machine: BOX, managed: true, timerReady: false });
  expect(prepared.failures).toEqual([]);
  const { ports, launches, restored } = restartFixture();
  ports.observe = async row => row.session === 'roaming' || launches.includes(row.session)
    ? { kind: 'live', pid: 44, birth: 'start', address: row.session === 'roaming' ? 'supervisor' : 'new-1' } : { kind: 'free' };
  expect(await restartSaved(prepared.items, ports)).toEqual([]);
  expect(launches).toEqual(['native']);
  expect(restored).toEqual(['roaming']);
});

it('does not replay a saved home that moved away before a trial restart', async () => {
  const { db, root } = createReplica('global', BOX);
  db.prepare("INSERT INTO session_homes(session_id,machine_id,epoch,updated_at,state) VALUES (?, ?, 1, 1, 'running')").run('away', HUB);
  db.close();
  renameSync(join(root, 'store.db'), join(root, 'spider.db'));
  const saved = { ...item('away', 'deploy').agent, session: 'away' };
  saved.file = join(root, 'away.jsonl');
  writeFileSync(saved.file, JSON.stringify({ type: 'session', id: 'away', cwd: '/work', version: 3 }) + '\n');
  writeFileSync(join(root, 'agents.json'), JSON.stringify([saved]));
  const spawn = vi.spyOn(childProcess, 'spawn').mockImplementation(() => { throw Error('Unexpected terminal command'); });
  onTestFinished(() => { spawn.mockRestore(); syncBuiltinESMExports(); vi.unstubAllEnvs(); });
  syncBuiltinESMExports();
  vi.stubEnv('HC_SESSION', 'fixture');
  vi.stubEnv('HC_SOCKET', join(root, 'absent.sock'));
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });
  let box: ReturnType<typeof agents>;
  try { box = agents(root, root, 'box-a', '', BOX); }
  finally { Object.defineProperty(process, 'platform', platform); }
  await expect(box.restart(false)).rejects.toThrow('away: The saved home is not running on this machine');
  expect(spawn).not.toHaveBeenCalled();
});

it('checks every replay even while the next saved session starts', async () => {
  const { ports, launches } = restartFixture();
  let entered!: () => void, release!: () => void;
  const checking = new Promise<void>(resolve => { entered = resolve; });
  const ready = new Promise<void>(resolve => { release = resolve; });
  ports.observe = async row => launches.includes(row.session)
    ? { kind: 'live', pid: row.session === 'first' ? 1 : 2, birth: 'start', address: row.session === 'first' ? 'new-1' : 'new-2' }
    : { kind: 'free' };
  ports.registered = async row => {
    if (row.session === 'first') { entered(); await ready; }
    return true;
  };
  let finished = false;
  const result = restartSaved([item('first', 'deploy'), item('second', 'deploy')], ports).then(value => { finished = true; return value; });
  try { await checking; expect(launches).toEqual(['first', 'second']); expect(finished).toBe(false); }
  finally { release(); }
  expect(await result).toEqual([]);
  expect(launches).toEqual(['first', 'second']);
});

it('waits for supervisor-owned sessions before replaying a native session', async () => {
  const { ports, launches } = restartFixture();
  let entered!: () => void, release!: () => void;
  const checking = new Promise<void>(resolve => { entered = resolve; });
  const ready = new Promise<void>(resolve => { release = resolve; });
  ports.observe = async row => row.launcher === 'supervisor' || launches.includes(row.session)
    ? { kind: 'live', pid: row.launcher === 'supervisor' ? 1 : 2, birth: 'start', address: row.launcher === 'supervisor' ? 'owned' : 'new-1' }
    : { kind: 'free' };
  ports.registered = async row => {
    if (row.session === 'home') { entered(); await ready; }
    return true;
  };
  const result = restartSaved([item('native', 'deploy'), item('home', 'supervisor')], ports);
  try { await checking; expect(launches).toEqual([]); }
  finally { release(); await result; }
  expect(launches).toEqual(['native']);
});

it('does not treat a live presence without an ID lock as settled', async () => {
  const { ports, launches } = restartFixture(), checks: number[] = [];
  ports.observe = async row => launches.includes(row.session)
    ? { kind: 'live', pid: 1, birth: 'start', address: 'new-1' } : { kind: 'free' };
  ports.locked = async () => ports.now() >= 20_000;
  ports.registered = async () => { checks.push(ports.now()); return true; };
  expect(await restartSaved([item('first', 'deploy')], ports)).toEqual([]);
  expect(checks[0]).toBeGreaterThanOrEqual(20_000);
  expect(ports.now()).toBeGreaterThanOrEqual(55_000);
});

it('rechecks the ID lock if the broker answer arrives after the lock changes', async () => {
  const { ports, launches } = restartFixture();
  let firstQuery = true, lockPresent = true;
  ports.observe = async row => launches.includes(row.session)
    ? { kind: 'live', pid: 1, birth: 'start', address: 'new-1' } : { kind: 'free' };
  ports.locked = async () => lockPresent || ports.now() >= 10_000;
  ports.registered = async () => {
    if (firstQuery) { firstQuery = false; lockPresent = false; }
    return true;
  };
  expect(await restartSaved([item('first', 'deploy')], ports)).toEqual([]);
  expect(ports.now()).toBeGreaterThanOrEqual(45_000);
});

it('reports a live Pi that never acquires the session ID lock', async () => {
  const { ports } = restartFixture();
  ports.observe = async () => ({ kind: 'live', pid: 1, birth: 'start', address: 'owner' });
  ports.locked = async () => false;
  expect(await restartSaved([item('no-lock', 'supervisor')], ports)).toEqual([
    { session: 'no-lock', reason: 'Pi did not acquire its session ID lock' },
  ]);
});

it('checks a refused launch retried while another session is settling', async () => {
  const { ports, launches } = restartFixture();
  let secondStarted = 0;
  ports.observe = async row => row.session === 'second' && launches.includes('second') || row.session === 'first' && launches.filter(s => s === 'first').length > 1
    ? { kind: 'live', pid: row.session === 'second' ? 2 : 3, birth: 'start', address: row.session === 'second' ? 'new-2' : 'new-3' }
    : { kind: 'free' };
  ports.terminal = async address => address === 'new-1' && launches.includes('second')
    ? { state: 'finished', text: 'Cannot verify a local running home' } : { state: 'live' };
  ports.registered = async row => row.session !== 'second' || ports.now() >= secondStarted + 10_000;
  const replay = ports.replay;
  ports.replay = async row => {
    if (row.session === 'second') secondStarted = ports.now();
    return replay(row);
  };
  expect(await restartSaved([item('first', 'deploy'), item('second', 'deploy')], ports)).toEqual([]);
  expect(launches).toEqual(['first', 'second', 'first']);
});

it('lets another site restart while the first site is settling', async () => {
  const a = restartFixture(), b = restartFixture(), events: string[] = [];
  let entered!: () => void, release!: () => void, otherLaunched!: () => void;
  const checking = new Promise<void>(resolve => { entered = resolve; });
  const ready = new Promise<void>(resolve => { release = resolve; });
  const otherDone = new Promise<void>(resolve => { otherLaunched = resolve; });
  for (const fixture of [a, b]) {
    fixture.ports.observe = async row => fixture.launches.includes(row.session)
      ? { kind: 'live', pid: 1, birth: 'start', address: 'new-1' } : { kind: 'free' };
  }
  a.ports.registered = async () => { entered(); await ready; return true; };
  const replay = b.ports.replay;
  b.ports.replay = async row => { const address = await replay(row); otherLaunched(); return address; };
  const run = deployFleet(['a', 'b'], true, async (site, step) => {
    events.push(`${site}:${step}`);
    if (step === 'restart') {
      const fixture = site === 'a' ? a : b;
      expect(await restartSaved([item(site, 'deploy')], fixture.ports)).toEqual([]);
    }
  });
  try {
    await Promise.all([checking, otherDone]);
    expect(b.launches).toEqual(['b']);
    expect(events).not.toContain('a:controller');
  } finally { release(); await run; }
  expect(events).toContain('a:controller');
});

it('starts another replay while a missing first session is checked', async () => {
  const { ports, launches } = restartFixture(), times: number[] = [];
  ports.observe = async row => row.session === 'second' && launches.includes('second')
    ? { kind: 'live', pid: 2, birth: 'start', address: 'new-2' } : { kind: 'free' };
  const replay = ports.replay;
  ports.replay = async row => { times.push(ports.now()); return replay(row); };
  const failures = await restartSaved([item('first', 'deploy'), item('second', 'deploy')], ports);
  expect(launches).toEqual(['first', 'second']);
  expect(times[1] - times[0]).toBeLessThan(45_000);
  expect(failures).toMatchObject([{ session: 'first', reason: 'Pi did not resume its saved session' }]);
});

it('waits for the supervisor-owned home instead of replaying it', async () => {
  const { ports, launches, restored } = restartFixture();
  let observations = 0;
  ports.observe = async () => ++observations < 3 ? { kind: 'free' } : { kind: 'live', pid: 42, birth: 'start', address: 'new' };
  expect(await restartSaved([item('roaming', 'supervisor')], ports)).toEqual([]);
  expect(launches).toEqual([]);
  expect(restored).toEqual(['roaming']);
});

it.each(['deploy', 'supervisor'] as const)('reports a live %s restart with no local intercom registration', async launcher => {
  const root = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, 'restart-presence-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const saved = item('saved-session', launcher);
  saved.agent.file = join(root, 'session.jsonl');
  writeFileSync(saved.agent.file, '');
  const presence = createProcessPresence(root);
  const publishPresence = () => presence.record({ sessionId: saved.session as PresenceRecord['sessionId'],
    sessionFile: saved.agent.file, pid: 44, startIdentity: 'start', kind: 'top-level', sessionName: null,
    hcAddress: 'new-1' as PresenceRecord['hcAddress'] });
  if (launcher === 'supervisor') await publishPresence();
  const { ports, launches, restored } = restartFixture();
  const replay = ports.replay;
  ports.replay = async row => { const terminal = await replay(row); await publishPresence(); return terminal; };
  ports.observe = () => inspectRestartOwner(root, saved.session, saved.agent.file,
    async () => ({ kind: 'live', pi: true, startIdentity: 'start' }), 'fixture-boot');
  const unregistered = { ...ports, async registered() { return false; } };
  await expect(deployFleet(['site-a'], false, async (site, step) => {
    if (step !== 'restart') return;
    const failures = await restartSaved([saved], unregistered);
    if (failures.length) throw new AggregateError(committedSiteFailures(site, step, Error('restart failed'), failures));
  })).rejects.toThrow(/restart incomplete for site-a.*saved-session.*local intercom broker/i);
  expect(launches).toEqual(launcher === 'deploy' ? ['saved-session'] : []);
  expect(restored).toEqual(launcher === 'supervisor' ? ['saved-session'] : []);
  expect(ports.now()).toBeGreaterThanOrEqual(50_000);
});

it('accepts a broker registration that arrives in the stability window', async () => {
  const { ports } = restartFixture();
  ports.observe = async () => ({ kind: 'live', pid: 42, birth: 'start', address: 'new' });
  ports.registered = async () => ports.now() >= 34_000;
  expect(await restartSaved([item('saved-session', 'supervisor')], ports)).toEqual([]);
});

it('does not extend the registration window while waiting for terminal metadata', async () => {
  const { ports, restored } = restartFixture();
  ports.observe = async () => ({ kind: 'live', pid: 42, birth: 'start', address: 'new' });
  ports.registered = async () => ports.now() > 50_000;
  const restore = ports.restore;
  ports.restore = async (row, owner) => {
    if (ports.now() < 52_000) throw Object.assign(Error('no verified terminal yet'), { code: 'terminal-pending' });
    await restore(row, owner);
  };
  expect(await restartSaved([item('saved-session', 'supervisor')], ports)).toMatchObject([
    { session: 'saved-session', reason: 'Pi did not register with the local intercom broker' },
  ]);
  expect(restored).toEqual(['saved-session']);
});

it('captures each saved session registration before stopping and uses it on restart', async () => {
  const entries = ['registered', 'unregistered', 'unknown'].map((session, index) => ({
    agent: item(session, 'deploy').agent, pid: index + 10, birth: 'old', session,
  }));
  let time = 0;
  const captured = await captureRegistrations(entries, async (row, owner) => {
    expect(owner.pid).toBe(entries.find(entry => entry.session === row.session)!.pid);
    return row.session === 'registered' ? true : row.session === 'unregistered' ? false : undefined;
  }, { now: () => time, async pause(ms) { time += ms; } });
  expect(captured.map(row => row.registeredBefore)).toEqual([true, false, null]);
  const { ports, messages } = restartFixture(), checked: string[] = [];
  ports.observe = async () => ({ kind: 'live', pid: 42, birth: 'new', address: 'owner' });
  ports.registered = async row => { checked.push(row.session); return false; };
  const results = [];
  for (const [index, agent] of captured.entries()) {
    results.push(...await restartSaved([{ agent, session: entries[index].session, launcher: 'supervisor' }], ports));
  }
  expect(results.map(row => row.session)).toEqual(['registered']);
  expect([...new Set(checked)]).toEqual(['registered']);
  expect(messages.join(' ')).toContain('unknown');
});

it('retries an unavailable pre-stop roster before classifying a saved session', async () => {
  const entry = { agent: item('saved', 'deploy').agent, session: 'saved', pid: 42, birth: 'old' };
  let time = 0, calls = 0;
  const captured = await captureRegistrations([entry], async () => ++calls === 1 ? undefined : true,
    { now: () => time, async pause(ms) { time += ms; } });
  expect(captured[0].registeredBefore).toBe(true);
  expect(time).toBeGreaterThanOrEqual(1000);
});

it('stops agents even when the router idle probe reports busy', async () => {
  const base = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, 'busy-router-'));
  const root = join(base, 'root'), dir = join(base, 'run'), probe = join(base, 'deploy-probes/steamer-idle.py');
  mkdirSync(root); mkdirSync(dir); mkdirSync(join(base, 'deploy-probes')); writeFileSync(probe, 'fixture');
  onTestFinished(() => { vi.restoreAllMocks(); syncBuiltinESMExports(); rmSync(base, { recursive: true, force: true }); });
  vi.spyOn(hc, 'observeCoreIdentity').mockResolvedValue({ coreId: 'fixture', socket: 'fixture', sessionNamespace: 'fixture' } as Awaited<ReturnType<typeof hc.observeCoreIdentity>>);
  const spawn = childProcess.spawnSync;
  vi.spyOn(childProcess, 'spawnSync').mockImplementation(((command, args, options) => command === probe
    ? { status: 1, stdout: '', stderr: '', pid: 0, output: [], signal: null }
    : Reflect.apply(spawn, childProcess, [command, args, options])) as typeof spawn);
  let now = 0;
  vi.spyOn(Date, 'now').mockImplementation(() => now += 301_000);
  vi.spyOn(timers, 'setTimeout').mockImplementation(async () => undefined);
  syncBuiltinESMExports();
  await expect(agents(root, dir, 'fixture.invalid', '', 'fixture.invalid').stop()).resolves.toBeUndefined();
});

it.each(['address', 'record', 'unavailable', 'file', 'changed'] as const)('handles a missing %s while stopping a session', async missing => {
  const root = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, 'missing-pane-'));
  onTestFinished(() => { vi.restoreAllMocks(); rmSync(root, { recursive: true, force: true }); });
  const file = join(root, 'session with spaces.jsonl'), pid = 987651;
  writeFileSync(file, JSON.stringify({ type: 'session', id: 'saved', cwd: '/work', version: 3 }) + '\n');
  await createProcessPresence(join(root, 'herdr')).record({ sessionId: 'saved' as PresenceRecord['sessionId'],
    sessionFile: missing === 'file' ? null : file, pid, startIdentity: 'birth', kind: 'top-level', sessionName: 'named session',
    hcAddress: missing === 'address' || missing === 'unavailable' || missing === 'changed' ? null : 'old' as PresenceRecord['hcAddress'] });
  let stopped = false;
  vi.spyOn(handoff, 'processStartIdentity').mockImplementation(() => stopped ? null : 'birth');
  vi.spyOn(local, 'probeLocalProcess').mockResolvedValue({ kind: 'live', pi: true, startIdentity: 'birth' });
  vi.spyOn(hc, 'observeCoreIdentity').mockResolvedValue({ coreId: 'fixture', socket: 'fixture', sessionNamespace: 'fixture' } as Awaited<ReturnType<typeof hc.observeCoreIdentity>>);
  vi.spyOn(hc, 'invokeCli').mockResolvedValue({ terminals: missing === 'unavailable' ? [] : [{ address: 'found' }] } as never);
  let terminalReads = 0;
  vi.spyOn(hc, 'getTerminalRecord').mockImplementation(async (_binary, _env, _core, address) => {
    if (missing === 'record' && address === 'old') throw Error('missing');
    const terminalPid = missing === 'changed' && ++terminalReads > 1 ? pid + 1 : pid;
    return { pid: terminalPid, state: 'live', keep: false, argv: ['pi'], cwd: '/work', labels: {}, restart_env: {} };
  });
  vi.spyOn(IntercomClient.prototype, 'connect').mockResolvedValue();
  vi.spyOn(IntercomClient.prototype, 'disconnect').mockResolvedValue();
  vi.spyOn(IntercomClient.prototype, 'listSessions').mockResolvedValue([]);
  vi.spyOn(process, 'kill').mockImplementation(() => { stopped = true; return true; });
  await expect(agents(root, root, 'fixture.invalid', '', 'fixture.invalid').stop()).resolves.toBeUndefined();
  expect(stopped).toBe(true);
  const saved = JSON.parse(readFileSync(join(root, 'agents.json'), 'utf8'));
  if (missing === 'address' || missing === 'record') expect(saved).toMatchObject([{ session: 'saved', address: 'found' }]);
  else {
    expect(saved).toEqual([]);
    const warnings = readFileSync(join(root, 'stop-warnings.json'), 'utf8');
    expect(warnings).toContain('named session');
    expect(warnings).toContain(missing === 'file' ? '--resume' : `--session '${file}'`);
    expect(warnings).toMatch(/already running/i);
  }
});

it('continues stopping when the advisory warning file cannot be written', async () => {
  const root = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, 'warning-file-'));
  onTestFinished(() => { vi.restoreAllMocks(); syncBuiltinESMExports(); rmSync(root, { recursive: true, force: true }); });
  vi.spyOn(hc, 'observeCoreIdentity').mockResolvedValue({ coreId: 'fixture', socket: 'fixture', sessionNamespace: 'fixture' } as Awaited<ReturnType<typeof hc.observeCoreIdentity>>);
  const write = nodeFs.writeFileSync;
  vi.spyOn(nodeFs, 'writeFileSync').mockImplementation(((file, data, options) => {
    if (String(file) === join(root, 'stop-warnings.json')) throw Object.assign(Error('disk error'), { code: 'EIO' });
    return write(file, data, options);
  }) as typeof write);
  syncBuiltinESMExports();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  await expect(agents(root, root, 'fixture.invalid', '', 'fixture.invalid').stop()).resolves.toBeUndefined();
  expect(warn.mock.calls.flat().join(' ')).toContain('warning');
});

it('does not need a signal journal when there are no agents to signal', async () => {
  const root = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, 'no-signal-journal-'));
  onTestFinished(() => { vi.restoreAllMocks(); syncBuiltinESMExports(); rmSync(root, { recursive: true, force: true }); });
  vi.spyOn(hc, 'observeCoreIdentity').mockResolvedValue({ coreId: 'fixture', socket: 'fixture', sessionNamespace: 'fixture' } as Awaited<ReturnType<typeof hc.observeCoreIdentity>>);
  const write = nodeFs.writeFileSync;
  vi.spyOn(nodeFs, 'writeFileSync').mockImplementation(((file, data, options) => {
    if (String(file) === join(root, 'signalled-agents.json')) throw Object.assign(Error('disk error'), { code: 'EIO' });
    return write(file, data, options);
  }) as typeof write);
  syncBuiltinESMExports();
  await expect(agents(root, root, 'fixture.invalid', '', 'fixture.invalid').stop()).resolves.toBeUndefined();
});

it('does not need a signal journal when a saved agent has already exited', async () => {
  const root = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, 'already-exited-'));
  onTestFinished(() => { vi.restoreAllMocks(); syncBuiltinESMExports(); rmSync(root, { recursive: true, force: true }); });
  const file = join(root, 'session.jsonl'), pid = 987651;
  writeFileSync(file, JSON.stringify({ type: 'session', id: 'saved', cwd: '/work', version: 3 }) + '\n');
  await createProcessPresence(join(root, 'herdr')).record({ sessionId: 'saved' as PresenceRecord['sessionId'], sessionFile: file,
    pid, startIdentity: 'birth', kind: 'top-level', sessionName: null, hcAddress: 'saved' as PresenceRecord['hcAddress'] });
  let probes = 0;
  vi.spyOn(handoff, 'processStartIdentity').mockImplementation(() => ++probes === 1 ? 'birth' : null);
  vi.spyOn(local, 'probeLocalProcess').mockResolvedValue({ kind: 'live', pi: true, startIdentity: 'birth' });
  vi.spyOn(hc, 'observeCoreIdentity').mockResolvedValue({ coreId: 'fixture', socket: 'fixture', sessionNamespace: 'fixture' } as Awaited<ReturnType<typeof hc.observeCoreIdentity>>);
  vi.spyOn(hc, 'getTerminalRecord').mockResolvedValue({ pid, state: 'live', keep: false, argv: ['pi'], cwd: '/work', labels: {}, restart_env: {} });
  vi.spyOn(IntercomClient.prototype, 'connect').mockResolvedValue();
  vi.spyOn(IntercomClient.prototype, 'disconnect').mockResolvedValue();
  vi.spyOn(IntercomClient.prototype, 'listSessions').mockResolvedValue([]);
  const write = nodeFs.writeFileSync;
  vi.spyOn(nodeFs, 'writeFileSync').mockImplementation(((path, data, options) => {
    if (String(path) === join(root, 'signalled-agents.json')) throw Object.assign(Error('disk error'), { code: 'EIO' });
    return write(path, data, options);
  }) as typeof write);
  syncBuiltinESMExports();
  const kill = vi.spyOn(process, 'kill');
  await expect(agents(root, root, 'fixture.invalid', '', 'fixture.invalid').stop()).resolves.toBeUndefined();
  expect(kill).not.toHaveBeenCalled();
});

async function recordPlainLaunch(root: string, file: string, pid: number, birth: string) {
  await createTerminalRegistry(join(root, 'herdr')).record({
    owner: { sessionId: 'saved', generation: 'generation', sessionFile: file, cwd: '/work', name: null,
      terminal: { coreId: 'fixture', terminalId: 'old', address: 'old', socket: 'fixture', sessionNamespace: 'fixture' } } as any,
    recordedAt: 10, coreStartedAt: 1, activityId: '0123456789abcdef0123456789abcdef',
    environment: { agentDirectory: join(root, 'agent'), extensionArguments: [] },
    launch: { program: '/fixture/pi', cwd: '/work', variables: {}, argv: [] },
  }, { pid, startIdentity: birth });
}

it.each(['custom', 'defaults', 'captured', 'unset', 'agent-only', 'root-only', 'unrelated'] as const)('captures the %s install for a shell-hosted Pi without copying other environment', async install => {
  const base = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, 'shell-config-'));
  onTestFinished(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); rmSync(base, { recursive: true, force: true }); });
  vi.stubEnv('HOME', base);
  const root = install === 'custom' || install === 'unrelated' ? join(base, 'roam', 'global') : join(base, '.pi', 'agent', 'spider');
  const agentDir = install === 'custom' || install === 'unrelated' ? join(base, 'roam', 'agent settings') : join(base, '.pi', 'agent');
  const dir = join(base, 'run'), file = join(base, 'conversation with spaces.jsonl'), pid = 987651;
  mkdirSync(dir, { recursive: true });
  vi.stubEnv('PI_CODING_AGENT_DIR', install === 'unset' || install === 'root-only' ? undefined : agentDir);
  vi.stubEnv('SPIDER_GLOBAL_ROOT', install === 'unset' || install === 'agent-only' ? undefined : root);
  vi.stubEnv('SPIDER_ROAM_PI', '/fixture/bin/pi');
  vi.stubEnv('SECRET_FOR_TEST', 'must-not-copy');
  // Settings Herdr saved for this terminal win over those of the deploy.
  const restart_env: Record<string, string> = install === 'captured' ? { PI_CODING_AGENT_DIR: '/own/agent', SPIDER_GLOBAL_ROOT: '/own/spider' } : {};
  writeFileSync(file, JSON.stringify({ type: 'session', id: 'saved', cwd: '/work', version: 3 }) + '\n');
  await createProcessPresence(join(root, 'herdr')).record({ sessionId: 'saved' as PresenceRecord['sessionId'],
    sessionFile: file, pid, startIdentity: 'birth', kind: 'top-level', sessionName: null,
    extensionArguments: ['-e', '/fixture/extension.ts'], hcAddress: 'old' as PresenceRecord['hcAddress'] });
  await recordPlainLaunch(root, file, pid, 'birth');
  let stopped = false;
  vi.spyOn(handoff, 'processStartIdentity').mockImplementation(() => stopped ? null : 'birth');
  vi.spyOn(local, 'probeLocalProcess').mockResolvedValue({ kind: 'live', pi: true, startIdentity: 'birth' });
  vi.spyOn(hc, 'observeCoreIdentity').mockResolvedValue({ coreId: 'fixture', socket: 'fixture', sessionNamespace: 'fixture' } as Awaited<ReturnType<typeof hc.observeCoreIdentity>>);
  vi.spyOn(hc, 'getTerminalRecord').mockResolvedValue({ pid: pid + 1, state: 'live', keep: false,
    argv: ['/bin/zsh', '-l'], cwd: '/work', labels: { 'herdr.space': 'space-a', 'herdr.tab': 'tab-a' }, restart_env });
  vi.spyOn(localShellInspection, 'shell').mockResolvedValue('shell-birth');
  vi.spyOn(localShellInspection, 'tree').mockResolvedValue({ descendants: [{ pid: install === 'unrelated' ? pid + 2 : pid, startIdentity: 'birth', command: 'pi' }], groups: [] });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(IntercomClient.prototype, 'connect').mockResolvedValue();
  vi.spyOn(IntercomClient.prototype, 'disconnect').mockResolvedValue();
  vi.spyOn(IntercomClient.prototype, 'listSessions').mockResolvedValue([]);
  vi.spyOn(process, 'kill').mockImplementation(() => { stopped = true; return true; });
  await agents(root, dir, 'fixture', '', 'fixture').stop();
  const saved = JSON.parse(readFileSync(join(dir, 'agents.json'), 'utf8'));
  expect(saved).toHaveLength(1);
  expect(saved[0].record.argv).toEqual(['/usr/bin/env', expect.stringMatching(/^PATH=/),
    ...(install === 'captured' ? [] : [`PI_CODING_AGENT_DIR=${agentDir}`, `SPIDER_GLOBAL_ROOT=${root}`]),
    '/fixture/bin/pi', '-e', '/fixture/extension.ts', '--session', file]);
  expect(saved[0].record.cwd).toBe('/work');
  expect(saved[0].record.labels).toEqual({ 'herdr.space': 'space-a', 'herdr.tab': 'tab-a' });
  if (install === 'unrelated') {
    expect(saved[0].shell).toBeUndefined();
    expect(readFileSync(join(dir, 'stop-warnings.json'), 'utf8')).toContain('left open');
  } else expect(saved[0].shell).toEqual({ pid: pid + 1, birth: 'shell-birth', program: 'zsh', coreId: 'fixture' });
  expect(saved[0].record.restart_env).toEqual(restart_env);
  expect(JSON.stringify(saved[0].record)).not.toContain('must-not-copy');
});

it.each(['darwin', 'linux'])('closes the captured idle shell through Herdr after the replacement is confirmed on %s', async os => {
  const root = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, 'shell-restart-'));
  // A box reads its home catalog; a session that never moved has no row there.
  const homes = createReplica('global', BOX);
  homes.db.close(); renameSync(join(homes.root, 'store.db'), join(root, 'spider.db'));
  onTestFinished(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); syncBuiltinESMExports(); rmSync(root, { recursive: true, force: true }); });
  const file = join(root, 'session.jsonl'), oldPid = 987651, shellPid = 987652, newPid = 987653;
  writeFileSync(file, JSON.stringify({ type: 'session', id: 'saved', cwd: '/work', version: 3 }) + '\n');
  const presence = createProcessPresence(join(root, 'herdr'));
  await presence.record({ sessionId: 'saved' as PresenceRecord['sessionId'], sessionFile: file, pid: oldPid,
    startIdentity: 'old-birth', kind: 'top-level', sessionName: null, hcAddress: 'old' as PresenceRecord['hcAddress'] });
  await recordPlainLaunch(root, file, oldPid, 'old-birth');
  let stopped = false, started = false, time = 0;
  vi.stubEnv('HC_SESSION', 'fixture'); vi.stubEnv('HC_SOCKET', join(root, 'fixture.sock'));
  vi.spyOn(handoff, 'processStartIdentity').mockImplementation(pid => pid === oldPid ? stopped ? null : 'old-birth' : pid === newPid && started ? 'new-birth' : null);
  vi.spyOn(local, 'probeLocalProcess').mockImplementation(async pid => pid === oldPid && !stopped
    ? { kind: 'live', pi: true, startIdentity: 'old-birth' } : pid === newPid && started
      ? { kind: 'live', pi: true, startIdentity: 'new-birth' } : { kind: 'absent' });
  vi.spyOn(localShellInspection, 'shell').mockResolvedValue('shell-birth');
  vi.spyOn(localShellInspection, 'tree').mockImplementation(async () => ({ descendants: stopped ? [] : [{ pid: oldPid, startIdentity: 'old-birth', command: 'pi' }], groups: [] }));
  vi.spyOn(hc, 'observeCoreIdentity').mockResolvedValue({ coreId: 'fixture', socket: 'fixture', sessionNamespace: 'fixture' } as Awaited<ReturnType<typeof hc.observeCoreIdentity>>);
  const old = { address: 'old', pid: shellPid, state: 'live', keep: false,
    argv: os === 'linux' ? ['/bin/bash'] : ['/bin/zsh', '-l'], cwd: '/work', labels: { 'herdr.space': 'space-a', 'herdr.tab': 'tab-a' }, restart_env: {}, foreground: { pid: shellPid } };
  vi.spyOn(hc, 'getTerminalRecord').mockImplementation(async (_binary, _env, _core, address) => address === 'old' ? old
    : { address: 'new', pid: newPid, state: 'live', argv: ['pi'], labels: old.labels });
  const kill = vi.fn(async (_address: string) => {});
  vi.spyOn(hc, 'createHcClient').mockReturnValue({ kill, dispose: async () => {} } as never);
  vi.spyOn(IntercomClient.prototype, 'connect').mockResolvedValue();
  vi.spyOn(IntercomClient.prototype, 'disconnect').mockResolvedValue();
  vi.spyOn(IntercomClient.prototype, 'listSessions').mockResolvedValue([]);
  vi.spyOn(idLock, 'localBootId').mockResolvedValue('fixture-boot');
  vi.spyOn(idLock, 'inspectIdLock').mockImplementation(async () => started ? {
    bootId: 'fixture-boot', pendingOperationId: null, identity: { pid: newPid, startIdentity: 'new-birth' },
  } as never : null);
  vi.spyOn(terminal, 'replayTerminal').mockImplementation(async (_socket, _core, record) => {
    expect(record.labels).toEqual(old.labels);
    started = true;
    await presence.record({ sessionId: 'saved' as PresenceRecord['sessionId'], sessionFile: file, pid: newPid,
      startIdentity: 'new-birth', kind: 'top-level', sessionName: null, hcAddress: 'new' as PresenceRecord['hcAddress'] });
    return { address: 'new' };
  });
  vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
    expect(pid).toBe(oldPid); expect(signal).toBe('SIGTERM'); stopped = true; return true;
  });
  vi.spyOn(performance, 'now').mockImplementation(() => time);
  vi.spyOn(timers, 'setTimeout').mockImplementation(async ms => { time += Number(ms); });
  syncBuiltinESMExports();
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { ...platform, value: os });
  let site: ReturnType<typeof agents>;
  try { site = agents(root, root, 'fixture', '', BOX); }
  finally { Object.defineProperty(process, 'platform', platform); }
  await site.stop();
  await site.restart(false);
  expect(kill).toHaveBeenCalledOnce();
  expect(kill).toHaveBeenCalledWith('fixture/old');
  expect(time).toBeGreaterThanOrEqual(35_000);
  expect(JSON.parse(readFileSync(join(root, 'restart-failures.json'), 'utf8'))).toEqual([]);
});

it('writes the pre-stop broker registration before signalling a saved session', async () => {
  const root = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, 'capture-'));
  onTestFinished(() => { vi.restoreAllMocks(); rmSync(root, { recursive: true, force: true }); });
  const file = join(root, 'session.jsonl');
  writeFileSync(file, JSON.stringify({ type: 'session', id: 'saved', cwd: '/work', version: 3 }) + '\n');
  await createProcessPresence(join(root, 'herdr')).record({ sessionId: 'saved' as PresenceRecord['sessionId'],
    sessionFile: file, pid: 987651, startIdentity: 'birth', kind: 'top-level', sessionName: null,
    hcAddress: 'saved-terminal' as PresenceRecord['hcAddress'] });
  let stopped = false;
  vi.spyOn(handoff, 'processStartIdentity').mockImplementation(() => stopped ? null : 'birth');
  vi.spyOn(local, 'probeLocalProcess').mockResolvedValue({ kind: 'live', pi: true, startIdentity: 'birth' });
  vi.spyOn(hc, 'observeCoreIdentity').mockResolvedValue({ coreId: 'fixture', socket: 'fixture', sessionNamespace: 'fixture' } as Awaited<ReturnType<typeof hc.observeCoreIdentity>>);
  vi.spyOn(hc, 'getTerminalRecord').mockResolvedValue({ pid: 987651, state: 'live', keep: false,
    argv: ['pi'], cwd: '/work', labels: {}, restart_env: {} });
  vi.spyOn(IntercomClient.prototype, 'connect').mockResolvedValue();
  vi.spyOn(IntercomClient.prototype, 'disconnect').mockResolvedValue();
  vi.spyOn(IntercomClient.prototype, 'listSessions').mockResolvedValue([
    { id: 'saved', pid: 987651, cwd: '/work', model: 'test', startedAt: 1, lastActivity: 1 },
  ]);
  vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
    expect(pid).toBe(987651); expect(signal).toBe('SIGTERM');
    expect(JSON.parse(readFileSync(join(root, 'agents.json'), 'utf8'))).toMatchObject([
      { session: 'saved', registeredBefore: true },
    ]);
    stopped = true;
    return true;
  });
  await agents(root, root, 'fixture', '', 'fixture').stop();
  expect(stopped).toBe(true);
  expect(JSON.parse(readFileSync(join(root, 'signalled-agents.json'), 'utf8'))).toEqual([
    { session: 'saved', pid: 987651, birth: 'birth' },
  ]);
});

it('captures only the matching local process from the right broker scope', async () => {
  const connect = vi.spyOn(IntercomClient.prototype, 'connect').mockResolvedValue();
  const disconnect = vi.spyOn(IntercomClient.prototype, 'disconnect').mockResolvedValue();
  const list = vi.spyOn(IntercomClient.prototype, 'listSessions').mockResolvedValue([
    { id: 'one', pid: 10, cwd: '/work', model: 'test', startedAt: 1, lastActivity: 1 },
    { id: 'two', pid: 99, cwd: '/work', model: 'test', startedAt: 1, lastActivity: 1 },
  ]);
  onTestFinished(() => { connect.mockRestore(); disconnect.mockRestore(); list.mockRestore(); });
  const entries = ['one', 'two'].map((session, index) => {
    const agent = item(session, 'deploy').agent;
    agent.record.restart_env.PI_INTERCOM_SCOPE_ID = 'fixture-scope';
    return { agent, session, pid: index + 10, birth: 'old' };
  });
  const captured = await captureRegistrations(entries);
  expect(captured.map(row => row.registeredBefore)).toEqual([true, false]);
  expect(connect.mock.calls[0][2]).toMatchObject({ scopeId: 'fixture-scope', timeoutMs: 3000 });
  expect(list.mock.calls[0][0]).toMatchObject({ timeoutMs: 3000 });
});

it('retries after a slow or unavailable broker and accepts a late registration', async () => {
  const { ports } = restartFixture();
  let queries = 0;
  ports.observe = async () => ({ kind: 'live', pid: 42, birth: 'start', address: 'new' });
  ports.registered = async () => { queries++; return queries === 1 ? undefined : ports.now() >= 45_000; };
  expect(await restartSaved([item('late', 'supervisor')], ports)).toEqual([]);
  expect(ports.now()).toBeGreaterThanOrEqual(45_000);
});

it('warns when a long metadata wait misses the final broker sample', async () => {
  const { ports, messages } = restartFixture();
  let time = 0, pending = true;
  ports.now = () => time; ports.pause = async ms => { time += ms; };
  ports.observe = async () => ({ kind: 'live', pid: 42, birth: 'start', address: 'new' });
  ports.registered = async () => time >= 50_000;
  ports.restore = async () => {
    if (pending) { pending = false; time = 52_000; throw Object.assign(Error('pending'), { code: 'terminal-pending' }); }
  };
  expect(await restartSaved([item('delayed', 'supervisor')], ports)).toEqual([]);
  expect(messages.join(' ')).toMatch(/delayed.*broker registration could not be verified/);
});

it('accepts a registration present at the end of the grace period', async () => {
  const { ports } = restartFixture();
  let time = 0;
  ports.now = () => time; ports.pause = async ms => { time += ms + (time >= 49_000 ? 100 : 0); };
  ports.observe = async () => ({ kind: 'live', pid: 42, birth: 'start', address: 'new' });
  ports.registered = async () => ports.now() >= 50_000;
  expect(await restartSaved([item('last-moment', 'supervisor')], ports)).toEqual([]);
});

it('reports only a session confirmed missing after a shared query fails', async () => {
  const { ports } = restartFixture();
  const queries = new Map<string, number>();
  ports.observe = async row => ({ kind: 'live', pid: row.session === 'healthy' ? 42 : 43, birth: 'start', address: 'new' });
  ports.registered = async row => {
    const count = (queries.get(row.session) ?? 0) + 1; queries.set(row.session, count);
    return count === 1 ? undefined : row.session === 'healthy';
  };
  const failures = await restartSaved([item('healthy', 'supervisor'), item('missing', 'supervisor')], ports);
  expect(failures).toEqual([{ session: 'missing', reason: 'Pi did not register with the local intercom broker' }]);
});

it('recovers per session after an actual roster request times out', async () => {
  const connect = vi.spyOn(IntercomClient.prototype, 'connect').mockResolvedValue();
  const disconnect = vi.spyOn(IntercomClient.prototype, 'disconnect').mockResolvedValue();
  const list = vi.spyOn(IntercomClient.prototype, 'listSessions')
    .mockRejectedValueOnce(Error('timeout'))
    .mockResolvedValue([{ id: 'healthy', pid: 42, cwd: '/work', model: 'test', startedAt: 1, lastActivity: 1 }]);
  onTestFinished(() => { connect.mockRestore(); disconnect.mockRestore(); list.mockRestore(); });
  const { ports } = restartFixture();
  ports.observe = async row => ({ kind: 'live', pid: row.session === 'healthy' ? 42 : 43, birth: 'start', address: 'new' });
  ports.registered = createRestartIntercomCheck();
  expect(await restartSaved([item('healthy', 'supervisor'), item('missing', 'supervisor')], ports))
    .toEqual([{ session: 'missing', reason: 'Pi did not register with the local intercom broker' }]);
});

it('does not use a stale missing result if later roster queries time out', async () => {
  const { ports, messages } = restartFixture();
  ports.observe = async () => ({ kind: 'live', pid: 42, birth: 'start', address: 'new' });
  ports.registered = async () => ports.now() < 45_000 ? false : undefined;
  expect(await restartSaved([item('unknown', 'supervisor')], ports)).toEqual([]);
  expect(ports.now()).toBeGreaterThanOrEqual(50_000);
  expect(messages.join(' ')).toMatch(/unknown.*broker registration could not be verified/);
});

it('restarts the broker grace period when the process owner changes', async () => {
  const { ports } = restartFixture();
  ports.observe = async () => ({ kind: 'live', pid: ports.now() < 43_000 ? 1 : 2,
    birth: ports.now() < 43_000 ? 'old' : 'new', address: 'new' });
  ports.registered = async () => ports.now() >= 88_000;
  expect(await restartSaved([item('restarted', 'supervisor')], ports)).toEqual([]);
  expect(ports.now()).toBeGreaterThanOrEqual(88_000);
});

it('warns instead of accusing sessions when every broker query times out', async () => {
  const { ports, messages } = restartFixture();
  ports.observe = async () => ({ kind: 'live', pid: 42, birth: 'start', address: 'new' });
  ports.registered = async () => undefined;
  expect(await restartSaved([item('unknown', 'supervisor')], ports)).toEqual([]);
  expect(messages.join(' ')).toMatch(/unknown.*(?:broker|registration)/i);
});

it('waits for the supervisor terminal after its owner lock appears', async () => {
  const { ports, launches } = restartFixture();
  let restores = 0;
  ports.observe = async () => ({ kind: 'live', pid: 7, birth: 'start', address: null });
  ports.restore = async () => { if (++restores === 1) throw Object.assign(Error('Cannot find the running Pi terminal to restore keep'), { code: 'terminal-pending' }); };
  expect(await restartSaved([item('roaming', 'supervisor')], ports)).toEqual([]);
  expect(restores).toBe(2);
  expect(launches).toEqual([]);
});

it('retries a transient refusal after the first owner exits during admission', async () => {
  const { ports, launches } = restartFixture();
  let time = 0;
  ports.now = () => time; ports.pause = async ms => { time += ms; };
  ports.observe = async () => {
    if (!launches.length || launches.length === 1 && time >= 1_000) return { kind: 'free' };
    return { kind: 'live', pid: launches.length, birth: `birth-${launches.length}`, address: `new-${launches.length}` };
  };
  ports.terminal = async address => address === 'new-1' && time >= 1_000
    ? { state: 'finished', text: 'Cannot verify a local running home' }
    : { state: 'live', pid: address === 'new-1' ? 1 : 2 };
  expect(await restartSaved([item('local', 'deploy')], ports, { requireServices: true })).toEqual([]);
  expect(launches).toEqual(['local', 'local']);
  expect(time).toBeGreaterThanOrEqual(36_000);
});

it('waits for the lock to clear when the launched terminal finishes first', async () => {
  const { ports, launches } = restartFixture();
  let time = 0;
  ports.now = () => time; ports.pause = async ms => { time += ms; };
  ports.observe = async () => !launches.length || launches.length === 1 && time >= 1_000
    ? { kind: 'free' } : { kind: 'live', pid: launches.length, birth: `start-${launches.length}`, address: `new-${launches.length}` };
  ports.terminal = async address => address === 'new-1' && time >= 250
    ? { state: 'finished', text: 'Cannot verify a local running home' } : { state: 'live', pid: address === 'new-1' ? 1 : 2 };
  expect(await restartSaved([item('local', 'deploy')], ports)).toEqual([]);
  expect(launches).toEqual(['local', 'local']);
});

it('waits for the supervisor to retry a transient refusal without replaying it', async () => {
  const { ports, launches, restored } = restartFixture();
  let time = 0;
  ports.now = () => time; ports.pause = async ms => { time += ms; };
  ports.observe = async () => time < 1_000 ? { kind: 'live', pid: 1, birth: 'old', address: 'old' }
    : time < 10_000 ? { kind: 'free' } : { kind: 'live', pid: 2, birth: 'new', address: 'new' };
  ports.terminal = async () => ({ state: 'finished', text: 'Cannot verify a local running home' });
  expect(await restartSaved([item('home', 'supervisor')], ports)).toEqual([]);
  expect(time).toBeGreaterThanOrEqual(45_000);
  expect(launches).toEqual([]);
  expect(restored).toEqual(['home']);
});

it('reports a supervisor owner that exits after taking its lock', async () => {
  const { ports, launches, restored } = restartFixture();
  let time = 0;
  ports.now = () => time; ports.pause = async ms => { time += ms; };
  ports.observe = async () => time < 1_000 ? { kind: 'live', pid: 9, birth: 'start', address: 'owned' } : { kind: 'free' };
  ports.terminal = async () => ({ state: 'finished', text: 'The installed context could not be verified' });
  expect(await restartSaved([item('home', 'supervisor')], ports))
    .toMatchObject([{ session: 'home', reason: expect.stringContaining('The installed context could not be verified') }]);
  expect(launches).toEqual([]);
  expect(restored).toEqual([]);
});

it('requires the same process identity throughout the stability window', async () => {
  const { ports } = restartFixture();
  let time = 0;
  ports.now = () => time; ports.pause = async ms => { time += ms; };
  ports.observe = async () => ({ kind: 'live', pid: 7, birth: time < 30_000 ? 'old' : 'new', address: 'owner' });
  expect(await restartSaved([item('home', 'supervisor')], ports)).toEqual([]);
  expect(time).toBeGreaterThanOrEqual(65_000);
});

it.each([
  [false, true], [true, true], [false, false], [true, false],
] as const)('checks an unreadable live-owner lock when restarting (last=%s, recovers=%s)', async (last, recovers) => {
  const root = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, 'restart-lock-identity-'));
  let held: Awaited<ReturnType<typeof claimIdLock>> | undefined;
  onTestFinished(async () => { vi.restoreAllMocks(); syncBuiltinESMExports(); vi.unstubAllEnvs(); await held?.release(); rmSync(root, { recursive: true, force: true }); });
  const file = join(root, 'session.jsonl'), lockRoot = join(root, 'herdr'), pid = 987651;
  writeFileSync(file, JSON.stringify({ type: 'session', id: 'saved', cwd: '/work', version: 3 }) + '\n');
  const row = item('saved', 'deploy').agent;
  Object.assign(row, { file, address: 'old', session: 'saved', registeredBefore: false });
  row.record.keep = false;
  writeFileSync(join(root, 'agents.json'), JSON.stringify([row]));
  const homes = createReplica('global', BOX); homes.db.close();
  renameSync(join(homes.root, 'store.db'), join(root, 'spider.db'));
  held = await claimIdLock(lockRoot, 'saved', { pid, startIdentity: 'birth' },
    async () => ({ kind: 'absent' }), { bootId: async () => 'fixture-boot' });
  vi.stubEnv('HC_SESSION', 'fixture');
  vi.stubEnv('HC_SOCKET', join(root, 'core.sock'));
  await createProcessPresence(lockRoot).record({ sessionId: 'saved' as PresenceRecord['sessionId'], sessionFile: file,
    pid, startIdentity: 'birth', kind: 'top-level', sessionName: null, hcAddress: 'old' as PresenceRecord['hcAddress'] });
  vi.spyOn(idLock, 'localBootId').mockResolvedValue('fixture-boot');
  vi.spyOn(local, 'probeLocalProcess').mockResolvedValue({ kind: 'live', pi: true, startIdentity: 'birth' });
  vi.spyOn(hc, 'observeCoreIdentity').mockResolvedValue({ coreId: 'fixture', socket: 'fixture', sessionNamespace: 'fixture' } as Awaited<ReturnType<typeof hc.observeCoreIdentity>>);
  vi.spyOn(hc, 'getTerminalRecord').mockResolvedValue({ pid, state: 'live', argv: row.record.argv, labels: {} });
  let reads = 0, time = 0;
  vi.spyOn(handoff, 'processStartIdentity').mockImplementation(() => {
    if (++reads === 1 || !recovers) throw Error('ps timed out');
    return 'birth';
  });
  vi.spyOn(performance, 'now').mockImplementation(() => time += 4_000);
  vi.spyOn(timers, 'setTimeout').mockImplementation(async () => undefined);
  syncBuiltinESMExports();
  // The hub restarts its controller last; a box reads the home catalog first.
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { ...platform, value: last ? 'darwin' : 'linux' });
  let site: ReturnType<typeof agents>;
  try { site = agents(root, root, 'fixture', last ? 'old' : '', 'fixture'); }
  finally { Object.defineProperty(process, 'platform', platform); }
  const restart = site.restart(last);
  if (recovers) await expect(restart).resolves.toBeUndefined();
  else await expect(restart).rejects.toThrow('Pi did not acquire its session ID lock');
  expect(reads).toBeGreaterThan(1);
}, 15_000);

it('waits for the old signalled owner to exit before replaying it', async () => {
  const { ports, launches, messages } = restartFixture();
  ports.observe = async () => launches.length ? { kind: 'live', pid: 8, birth: 'new', address: 'new-1' }
    : ports.now() < 40_000 ? { kind: 'live', pid: 7, birth: 'old', address: 'old' } : { kind: 'free' };
  ports.terminal = async () => ({ state: 'live', pid: 8 });
  const result = await restartSaved([item('local', 'deploy')], ports, {
    signalled: [{ session: 'local', pid: 7, birth: 'old' }],
  });
  expect(result).toEqual([]);
  expect(launches).toEqual(['local']);
  expect(messages.join(' ')).not.toContain('already running; not replayed');
});

it('reports a signalled owner that remains alive without replaying it', async () => {
  const { ports, launches } = restartFixture();
  ports.observe = async () => ({ kind: 'live', pid: 7, birth: 'old', address: 'old' });
  expect(await restartSaved([item('local', 'deploy')], ports, {
    signalled: [{ session: 'local', pid: 7, birth: 'old' }],
  })).toMatchObject([{ session: 'local', reason: 'Pi is still stopping' }]);
  expect(launches).toEqual([]);
});

it('does not replay a live ID-lock owner when presence is missing', async () => {
  const { ports, launches, messages } = restartFixture();
  ports.observe = async () => ({ kind: 'live', pid: 42, birth: 'start', address: null });
  expect(await restartSaved([item('local', 'deploy')], ports)).toEqual([]);
  expect(launches).toEqual([]);
  expect(messages.join(' ')).toContain('local');
});

it('finds the owner terminal when another terminal disappears during the scan', async () => {
  const found = await findRunningTerminal(7, async () => ['stale', 'other', 'owner'], async address => {
    if (address === 'stale') throw Error('gone');
    return { state: 'live', pid: address === 'owner' ? 7 : 8 };
  });
  expect(found).toBe('owner');
});

it('restores a supervisor-owned terminal and warns when argv changed', async () => {
  const row = item('roaming', 'supervisor');
  row.agent.record.labels = { 'herdr.space': 'space-a', 'herdr.tab': 'tab-a', 'spider.pane-id': 'pane-a' };
  const writes: unknown[] = [], warnings: string[] = [];
  await restoreRestartMetadata(row, { kind: 'live', pid: 7, birth: 'start', address: 'new' }, {
    async find() { return 'new'; },
    async record() { return { pid: 7, state: 'live', argv: ['pi', '--session', '/other'], labels: {} }; },
    async keep(address, keep) { writes.push(['keep', address, keep]); },
    async labels(address, labels) { writes.push(['labels', address, labels]); },
    async current() { return true; }, log: message => warnings.push(message),
  });
  expect(writes).toEqual([
    ['keep', 'new', true],
    ['labels', 'new', { 'herdr.space': 'space-a', 'herdr.tab': 'tab-a', 'spider.pane-id': 'pane-a' }],
  ]);
  expect(warnings.join(' ')).toContain('argv');
});

it.each([1, 2])('retries an unknown owner on metadata identity check %s', async unknownAt => {
  const row = item('roaming', 'supervisor'), { ports } = restartFixture();
  row.agent.record.labels = { 'herdr.tab': 'tab-a' };
  const owner = { kind: 'live' as const, pid: 7, birth: 'start', address: 'new' };
  const labels: string[] = [];
  let checks = 0;
  ports.observe = async () => owner;
  ports.restore = async () => restoreRestartMetadata(row, owner, {
    async find() { return 'new'; },
    async record() { return { pid: 7, state: 'live', argv: row.agent.record.argv, labels: {} }; },
    async keep() {}, async labels(_address, values) { labels.push(values['herdr.tab']); },
    async current() { return checks++ === unknownAt - 1 ? undefined : true; }, log() {},
  });
  expect(await restartSaved([row], ports)).toEqual([]);
  expect(labels).toEqual(['tab-a']);
  expect(checks).toBeGreaterThan(unknownAt);
});

it('reports a pane-label write failure without losing the resumed session', async () => {
  const row = item('roaming', 'supervisor'), warnings: string[] = [];
  row.agent.record.labels = { 'herdr.tab': 'tab-a' };
  await expect(restoreRestartMetadata(row, { kind: 'live', pid: 7, birth: 'start', address: 'new' }, {
    async find() { return 'new'; },
    async record() { return { pid: 7, state: 'live', argv: row.agent.record.argv, labels: {} }; },
    async keep() {}, async labels() { throw Error('unsupported'); },
    async current() { return true; }, log: message => warnings.push(message),
  })).resolves.toBeUndefined();
  expect(warnings.join(' ')).toContain('pane labels could not be restored');
});

it('keeps the router timer as the sole launcher', async () => {
  const root = mkdtempSync(join(tmpdir(), 'deploy-router-')), row = item('router', 'deploy').agent;
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  row.file = join(root, 'router.jsonl'); row.name = 'steamer';
  writeFileSync(row.file, JSON.stringify({ type: 'session', id: 'router', cwd: '/work', version: 3 }) + '\n');
  const options = { database: '', machine: BOX, managed: false, timerReady: true };
  const prepared = await prepareRestartItems([row], options);
  expect(prepared.items).toEqual([]);
  expect(prepared.failures).toEqual([]);
  expect(prepared.warnings).toEqual(['router: Steamer autostart timer active; Steamer returns on its own. Return not verified.']);
  const { ports, launches, restored } = restartFixture();
  const observe = vi.fn(ports.observe), pause = vi.fn(ports.pause);
  ports.observe = observe; ports.pause = pause;
  expect(await restartSaved(prepared.items, ports)).toEqual([]);
  expect(launches).toEqual([]);
  expect(restored).toEqual([]);
  expect(observe).not.toHaveBeenCalled();
  expect(pause).not.toHaveBeenCalled();
  expect((await prepareRestartItems([row], { ...options, timerReady: false })).failures).toMatchObject([{ session: 'old' }]);
});

it('saves the unverified timer-owned return in restart warnings', async () => {
  const dir = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, 'router-warning-'));
  onTestFinished(() => { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); });
  const systemctl = join(dir, 'systemctl');
  writeFileSync(systemctl, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  vi.stubEnv('SPIDER_TEST_ROAM_SYSTEMCTL', systemctl);
  const row = item('router', 'deploy').agent;
  row.file = join(dir, 'router.jsonl'); row.session = 'router'; row.name = 'steamer';
  writeFileSync(row.file, JSON.stringify({ type: 'session', id: 'router', cwd: '/work', version: 3 }) + '\n');
  writeFileSync(join(dir, 'agents.json'), JSON.stringify([row]));
  writeFileSync(join(dir, 'timers.json'), JSON.stringify(['steamer-autostart.timer']));
  await expect(agents(dir, dir, 'box', '', 'box').restart(false)).resolves.toBeUndefined();
  expect(JSON.parse(readFileSync(join(dir, 'restart-warnings.json'), 'utf8'))).toEqual([
    'router: Steamer autostart timer active; Steamer returns on its own. Return not verified.',
  ]);
  expect(JSON.parse(readFileSync(join(dir, 'restart-failures.json'), 'utf8'))).toEqual([]);
});

it('checks a live ID lock even without a presence file', async () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'deploy-lock-')), file = join(root, 'session.jsonl');
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(file, 'fixture');
  const birth = 'fixture-start';
  const held = await claimIdLock(root, 'local', { pid: process.pid, startIdentity: birth },
    async () => ({ kind: 'absent' }), { bootId: async () => 'fixture-boot' });
  try {
    const probe = async () => ({ kind: 'live' as const, pi: true, startIdentity: birth });
    expect(await inspectRestartOwner(root, 'local', file, probe, 'fixture-boot')).toMatchObject({ kind: 'live', pid: process.pid, birth });
    const { ports, launches } = restartFixture();
    ports.observe = () => inspectRestartOwner(root, 'local', file, probe, 'fixture-boot');
    expect(await restartSaved([item('local', 'deploy')], ports)).toEqual([]);
    expect(launches).toEqual([]);
    const reused = async () => ({ kind: 'live' as const, pi: true, startIdentity: 'different-start' });
    expect(await inspectRestartOwner(root, 'local', file, reused, 'fixture-boot')).toEqual({ kind: 'free' });
  } finally { await held.release(); }
});

it('reports an unverifiable owner without replaying the session', async () => {
  const { ports, launches, messages } = restartFixture();
  ports.observe = async () => ({ kind: 'uncertain' });
  expect(await restartSaved([item('local', 'deploy')], ports)).toMatchObject([{ session: 'local', reason: 'Cannot verify the session owner' }]);
  expect(launches).toEqual([]);
  expect(messages.join(' ')).toContain('not replayed');
});

it('does not claim a launched terminal resumed when a different PID holds the session', async () => {
  const { ports, launches } = restartFixture();
  ports.observe = async () => launches.length ? { kind: 'live', pid: 44, birth: 'other', address: 'other' } : { kind: 'free' };
  ports.terminal = async () => ({ state: 'live', pid: 45 });
  expect(await restartSaved([item('local', 'deploy')], ports))
    .toMatchObject([{ session: 'local', reason: 'A different process owns the session' }]);
  expect(launches).toEqual(['local']);
});

it('retries one known early refusal after confirming services', async () => {
  const { ports, launches } = restartFixture();
  ports.observe = async () => launches.length >= 2 ? { kind: 'live', pid: 44, birth: 'new', address: 'new-2' } : { kind: 'free' };
  ports.terminal = async address => address === 'new-1'
    ? { state: 'finished', text: 'Cannot verify a local running home' } : { state: 'live' };
  expect(await restartSaved([item('local', 'deploy')], ports)).toEqual([]);
  expect(launches).toEqual(['local', 'local']);
});

it('gives the retry its own readiness window after a late refusal', async () => {
  const { ports, launches } = restartFixture();
  let time = 0;
  ports.now = () => time; ports.pause = async ms => { time += ms; };
  ports.observe = async () => launches.length >= 2 && time >= 61_000
    ? { kind: 'live', pid: 44, birth: 'new', address: 'new-2' } : { kind: 'free' };
  ports.terminal = async address => address === 'new-1' && time >= 59_750
    ? { state: 'finished', text: 'Cannot verify a local running home' } : { state: 'live' };
  expect(await restartSaved([item('local', 'deploy')], ports)).toEqual([]);
  expect(launches).toEqual(['local', 'local']);
});

it('retries a transient refusal at most once', async () => {
  const { ports, launches } = restartFixture();
  ports.terminal = async () => ({ state: 'finished', text: 'Cannot verify a local running home' });
  expect(await restartSaved([item('local', 'deploy')], ports)).toMatchObject([{ session: 'local' }]);
  expect(launches).toEqual(['local', 'local']);
});

it('reports a supervisor timeout while completing other sessions', async () => {
  const { ports, launches } = restartFixture();
  ports.observe = async row => row.session === 'native' && launches.length
    ? { kind: 'live', pid: 7, birth: 'start', address: 'new-1' } : { kind: 'free' };
  expect(await restartSaved([item('roaming', 'supervisor'), item('native', 'deploy')], ports))
    .toMatchObject([{ session: 'roaming', reason: 'Pi did not resume its saved session' }]);
  expect(launches).toEqual(['native']);
});

it('does not replay after the local service becomes inactive', async () => {
  const { ports, launches } = restartFixture();
  ports.servicesActive = async () => false;
  expect(await restartSaved([item('local', 'deploy')], ports, { requireServices: true }))
    .toMatchObject([{ session: 'local', reason: 'Roaming service is not active' }]);
  expect(launches).toEqual([]);
});

it('does not retry an unrelated early exit or when services are inactive', async () => {
  for (const [text, active] of [['unexpected error', true], ['Cannot verify a local running home', false]] as const) {
    const { ports, launches } = restartFixture();
    ports.terminal = async () => ({ state: 'finished', text });
    ports.servicesActive = async () => active;
    const result = await restartSaved([item('local', 'deploy')], ports);
    expect(result).toHaveLength(1);
    expect(result[0].session).toBe('local');
    expect(launches).toEqual(['local']);
  }
});

it('waits on the recorded launch across restart passes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'deploy-journal-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const { ports, launches } = restartFixture();
  expect(await restartSaved([item('local', 'deploy')], ports, { runDirectory: dir })).toMatchObject([{ session: 'local' }]);
  const journal = join(dir, 'restart-launched'), records = readdirSync(journal);
  expect(records).toHaveLength(1);
  expect(JSON.parse(readFileSync(join(journal, records[0]), 'utf8'))).toMatchObject({ session: 'local', address: 'new-1' });
  ports.observe = async () => ({ kind: 'live', pid: 7, birth: 'start', address: 'new-1' });
  ports.terminal = async () => ({ state: 'live', pid: 7 });
  expect(await restartSaved([item('local', 'deploy')], ports, { runDirectory: dir })).toEqual([]);
  expect(launches).toEqual(['local']);
});

it('claims a launch only once when two restart passes overlap', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'deploy-journal-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const { ports, launches } = restartFixture();
  let observations = 0, open!: () => void;
  const bothObserved = new Promise<void>(resolve => { open = resolve; });
  ports.observe = async () => {
    if (++observations <= 2) { if (observations === 2) open(); await bothObserved; return { kind: 'free' }; }
    return { kind: 'live', pid: 7, birth: 'start', address: 'new-1' };
  };
  ports.terminal = async () => ({ state: 'live', pid: 7 });
  const results = await Promise.all([
    restartSaved([item('local', 'deploy')], ports, { runDirectory: dir }),
    restartSaved([item('local', 'deploy')], ports, { runDirectory: dir }),
  ]);
  expect(results).toEqual([[], []]);
  expect(launches).toEqual(['local']);
});

it('claims a transient retry only once across overlapping passes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'deploy-journal-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const { ports, launches } = restartFixture();
  let active = false, initial = 0, release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  ports.servicesActive = async () => active;
  ports.observe = async () => {
    if (!active) return { kind: 'free' };
    if (++initial <= 2) { if (initial === 2) release(); await gate; return { kind: 'free' }; }
    return launches.length < 2 ? { kind: 'free' } : { kind: 'live', pid: 7, birth: 'start', address: 'new-2' };
  };
  ports.terminal = async address => address === 'new-1'
    ? { state: 'finished', text: 'Cannot verify a local running home' } : { state: 'live', pid: 7 };
  expect(await restartSaved([item('local', 'deploy')], ports, { runDirectory: dir })).toHaveLength(1);
  active = true;
  const results = await Promise.all([
    restartSaved([item('local', 'deploy')], ports, { runDirectory: dir }),
    restartSaved([item('local', 'deploy')], ports, { runDirectory: dir }),
  ]);
  expect(results).toEqual([[], []]);
  expect(launches).toEqual(['local', 'local']);
});

it('follows another pass retrying after the owner recheck', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'deploy-journal-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const { ports, launches } = restartFixture();
  let active = false, observes = 0, releaseInitial!: () => void, releaseRetry!: () => void;
  const initialGate = new Promise<void>(resolve => { releaseInitial = resolve; });
  const retryGate = new Promise<void>(resolve => { releaseRetry = resolve; });
  ports.servicesActive = async () => active;
  ports.replay = async row => { launches.push(row.session); if (launches.length === 2) releaseRetry(); return `new-${launches.length}`; };
  ports.observe = async () => {
    if (!active) return { kind: 'free' };
    const n = ++observes;
    if (n <= 2) { if (n === 2) releaseInitial(); await initialGate; return { kind: 'free' }; }
    if (n === 3) return { kind: 'free' };
    if (n === 4) await retryGate;
    return { kind: 'live', pid: 7, birth: 'start', address: 'new-2' };
  };
  ports.terminal = async address => address === 'new-1'
    ? { state: 'finished', text: 'Cannot verify a local running home' } : { state: 'live', pid: 7 };
  expect(await restartSaved([item('local', 'deploy')], ports, { runDirectory: dir })).toHaveLength(1);
  active = true;
  const results = await Promise.all([
    restartSaved([item('local', 'deploy')], ports, { runDirectory: dir }),
    restartSaved([item('local', 'deploy')], ports, { runDirectory: dir }),
  ]);
  expect(results).toEqual([[], []]);
  expect(launches).toEqual(['local', 'local']);
});

it('never replays an unknown launch after a lost reply', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'deploy-journal-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const { ports, launches } = restartFixture();
  ports.replay = async row => {
    const journal = join(dir, 'restart-launched'), records = readdirSync(journal);
    expect(records).toHaveLength(1);
    expect(JSON.parse(readFileSync(join(journal, records[0]), 'utf8'))).toEqual({ session: 'local', address: null });
    launches.push(row.session); throw Error('reply lost');
  };
  expect(await restartSaved([item('local', 'deploy')], ports, { runDirectory: dir }))
    .toMatchObject([{ session: 'local', reason: 'reply lost' }]);
  expect(await restartSaved([item('local', 'deploy')], ports, { runDirectory: dir }))
    .toMatchObject([{ session: 'local' }]);
  expect(launches).toEqual(['local']);
});

it('records the retry limit across passes after a known transient refusal', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'deploy-journal-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const { ports, launches } = restartFixture();
  ports.terminal = async () => ({ state: 'finished', text: 'Cannot verify a local running home' });
  expect(await restartSaved([item('local', 'deploy')], ports, { runDirectory: dir })).toMatchObject([{ session: 'local' }]);
  expect(await restartSaved([item('local', 'deploy')], ports, { runDirectory: dir })).toMatchObject([{ session: 'local' }]);
  expect(launches).toEqual(['local', 'local']);
});

it.each(['admission-lock', 'admission-state', 'session-id-claim'])(
  'keeps the %s refusal code in the restart failure without retaining terminal text', async causeCode => {
    const { ports } = restartFixture();
    ports.servicesActive = async () => false;
    ports.terminal = async () => ({ state: 'finished', text: `private terminal text\nCannot lock this session on this machine. Close any other copy. [${causeCode}]` });
    expect(await restartSaved([item('local', 'deploy')], ports)).toEqual([
      { session: 'local', reason: 'Cannot lock this session on this machine', causeCode },
    ]);
  });

it('reports saved timers when the service is inactive at the restart gate', async () => {
  const dir = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, 'deploy-services-'));
  onTestFinished(() => { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); });
  const systemctl = join(dir, 'systemctl'), launchctl = join(dir, 'launchctl'), calls = join(dir, 'calls');
  writeFileSync(systemctl, `#!/bin/sh\necho "$*" >> '${calls}'\nexit 1\n`, { mode: 0o700 });
  writeFileSync(launchctl, "#!/bin/sh\nprintf 'state = stopped\\n'\n", { mode: 0o700 });
  vi.stubEnv('SPIDER_TEST_FIXTURE_CHECKOUT', process.cwd());
  vi.stubEnv('SPIDER_TEST_ROAM_SYSTEMCTL', systemctl); vi.stubEnv('SPIDER_TEST_ROAM_LAUNCHCTL', launchctl);
  writeFileSync(join(dir, 'timers.json'), JSON.stringify(['steamer-autostart.timer', 'steamer-watchdog.timer']));
  await expect(agents(dir, dir, 'box-a', '', 'box').restart(false, true)).rejects.toThrow();
  const failures = JSON.parse(readFileSync(join(dir, 'restart-failures.json'), 'utf8'));
  expect(failures).toEqual(expect.arrayContaining([expect.objectContaining({ session: 'router-timers', reason: expect.stringContaining('steamer-watchdog.timer') })]));
  const log = existsSync(calls) ? readFileSync(calls, 'utf8') : '';
  expect(log).not.toContain('start steamer-autostart.timer');
});

it.each([
  [true, ['steamer-autostart.timer', 'steamer-watchdog.timer']],
  [false, ['steamer-autostart.timer']],
] as const)('starts router timers only after the service is active (committed=%s)', async (committed, units) => {
  const dir = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, 'deploy-services-'));
  const starts: string[][] = [];
  let serviceActive = true;
  const spawn = vi.spyOn(childProcess, 'spawnSync').mockImplementation((command, args) => {
    if (basename(command) === 'launchctl') return { status: 0, stdout: serviceActive ? `state = running\npid = ${process.pid}\n` : 'state = stopped\n' } as ReturnType<typeof childProcess.spawnSync>;
    if (basename(command) === 'systemctl' && Array.isArray(args) && args[1] === 'is-active') {
      const active = args[3]?.endsWith('.timer') ? starts.some(started => started.includes(args[3])) : serviceActive;
      return { status: active ? 0 : 1 } as ReturnType<typeof childProcess.spawnSync>;
    }
    throw Error(`Unexpected subprocess: ${command}`);
  });
  const exec = vi.spyOn(childProcess, 'execFileSync').mockImplementation((command, args) => {
    if (command === '/bin/ps') return args?.includes('stat=') ? 'S' : 'fixture-start';
    if (basename(command) === 'systemctl' && Array.isArray(args) && args[1] === 'start') {
      if (!serviceActive) throw Error('Started timers before the service became active');
      starts.push(args.slice(2));
      return '';
    }
    throw Error(`Unexpected subprocess: ${command}`);
  });
  onTestFinished(() => {
    spawn.mockRestore(); exec.mockRestore(); syncBuiltinESMExports(); vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });
  syncBuiltinESMExports();
  const launchctl = join(dir, 'launchctl');
  writeFileSync(launchctl, 'fixture');
  vi.stubEnv('SPIDER_TEST_ROAM_LAUNCHCTL', launchctl);
  writeFileSync(join(dir, 'service'), 'saved-service');
  writeFileSync(join(dir, 'timers.json'), JSON.stringify(['steamer-autostart.timer']));
  const site = agents(dir, dir, 'box-a', '', 'box');
  await site.services(committed);
  expect(starts).toEqual([units]);
  serviceActive = false;
  await expect(site.restart(false, committed)).rejects.toThrow('router-timers: left stopped');
  expect(starts).toEqual([units]);
});

it('does not start router timers when the service fails to start', async () => {
  const dir = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, 'deploy-services-'));
  onTestFinished(() => { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); });
  const systemctl = join(dir, 'systemctl'), launchctl = join(dir, 'launchctl'), calls = join(dir, 'calls');
  writeFileSync(systemctl, `#!/bin/sh\necho "$*" >> '${calls}'\nexit 1\n`, { mode: 0o700 });
  writeFileSync(launchctl, "#!/bin/sh\nif [ \"$1\" = print ]; then printf 'state = stopped\\n'; exit 0; fi\nexit 1\n", { mode: 0o700 });
  vi.stubEnv('SPIDER_TEST_FIXTURE_CHECKOUT', process.cwd());
  vi.stubEnv('SPIDER_TEST_ROAM_SYSTEMCTL', systemctl); vi.stubEnv('SPIDER_TEST_ROAM_LAUNCHCTL', launchctl);
  writeFileSync(join(dir, 'timers.json'), JSON.stringify([]));
  await expect(agents(dir, dir, 'box-a', '', 'box').services(true)).rejects.toThrow();
  const log = existsSync(calls) ? readFileSync(calls, 'utf8') : '';
  expect(log).not.toContain('start steamer-autostart.timer');
});

it('reports a timer start failure without failing the service step', async () => {
  const dir = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, 'deploy-services-'));
  onTestFinished(() => { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); });
  const systemctl = join(dir, 'systemctl'), launchctl = join(dir, 'launchctl');
  writeFileSync(systemctl, "#!/bin/sh\ncase \"$*\" in *'start steamer-'*) exit 1;; esac\nexit 0\n", { mode: 0o700 });
  writeFileSync(launchctl, `#!/bin/sh\nprintf 'state = running\\npid = ${process.pid}\\n'\n`, { mode: 0o700 });
  vi.stubEnv('SPIDER_TEST_FIXTURE_CHECKOUT', process.cwd());
  vi.stubEnv('SPIDER_TEST_ROAM_SYSTEMCTL', systemctl); vi.stubEnv('SPIDER_TEST_ROAM_LAUNCHCTL', launchctl);
  writeFileSync(join(dir, 'timers.json'), JSON.stringify([]));
  const site = agents(dir, dir, 'box-a', '', 'box');
  await expect(site.services(true)).resolves.toBeUndefined();
  await expect(site.restart(false, true)).rejects.toThrow('router-timers');
  const failures = JSON.parse(readFileSync(join(dir, 'restart-failures.json'), 'utf8'));
  expect(failures).toEqual(expect.arrayContaining([expect.objectContaining({ session: 'router-timers', reason: expect.stringContaining('steamer-watchdog.timer') })]));
});

it('reports stopped timers on a committed service failure and omits the hub controller', async () => {
  const timers = ['steamer-autostart.timer', 'steamer-watchdog.timer'];
  const failures = committedSiteFailures('box-a', 'services', Error('down'), [{ address: 'p', session: 's', reason: 'down' }], { controller: '', timers });
  const message = new CommittedRestartError(failures).message;
  expect(message).toContain('box-a/s:');
  expect(message).toContain('box-a/router-timers:');
  for (const timer of timers) expect(message).toContain(timer);
  const hub = committedSiteFailures('hub', 'services', Error('down'), [{ address: 'controller', session: 'c', reason: 'down' }, { address: 'other', session: 's', reason: 'down' }], { controller: 'controller', timers: [] });
  expect(hub.map(error => error.message)).toEqual([expect.stringContaining('hub/s:')]);
});

it.each([
  ['services', true], ['restart', true], ['services', false], ['restart', false],
] as const)('does not treat an unreadable service as stopped during %s (recovers=%s)', async (step, recovers) => {
  const dir = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, 'deploy-service-identity-'));
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const starts: string[] = [];
  const spawn = vi.spyOn(childProcess, 'spawnSync').mockReturnValue({ status: 0, stdout: 'state = running\npid = 987651\n' } as ReturnType<typeof childProcess.spawnSync>);
  const exec = vi.spyOn(childProcess, 'execFileSync').mockImplementation((_command, args) => {
    starts.push(Array.isArray(args) ? args.join(' ') : ''); return '';
  });
  let reads = 0;
  vi.spyOn(handoff, 'processStartIdentity').mockImplementation(() => {
    if (++reads === 1 || !recovers) throw Error('ps timed out');
    return 'birth';
  });
  if (!recovers) {
    let clock = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => clock += 30_001);
  }
  onTestFinished(() => {
    Object.defineProperty(process, 'platform', platform); spawn.mockRestore(); exec.mockRestore();
    vi.restoreAllMocks(); vi.unstubAllEnvs(); syncBuiltinESMExports(); rmSync(dir, { recursive: true, force: true });
  });
  Object.defineProperty(process, 'platform', { ...platform, value: 'darwin' });
  syncBuiltinESMExports();
  const launchctl = join(dir, 'launchctl');
  writeFileSync(launchctl, 'fixture');
  vi.stubEnv('SPIDER_TEST_ROAM_LAUNCHCTL', launchctl);
  writeFileSync(join(dir, 'service'), 'fixture-service');
  const site = agents(dir, dir, 'fixture', '', 'fixture');
  const result = step === 'services' ? site.services(true) : site.restart(false, true);
  if (recovers) await expect(result).resolves.toBeUndefined();
  else await expect(result).rejects.toThrow('Cannot verify roaming service');
  expect(starts).toEqual([]);
  expect(reads).toBeGreaterThan(1);
});

it('waits for the service to become active and fails if it stays inactive', async () => {
  let time = 0, checks = 0;
  const clock = { now: () => time, pause: async (ms: number) => { time += ms; } };
  await waitForService(() => ++checks === 3, clock, 1_000);
  expect(checks).toBe(3);
  await expect(waitForService(() => false, clock, 1_000)).rejects.toThrow('service did not become active');
});

it('confirms the hub before starting box supervisors', async () => {
  const events: string[] = [];
  await deployFleet(['hub', 'box-a'], false, async (site, step) => {
    if (step !== 'services') return;
    if (site === 'hub') { events.push('hub-start'); await Promise.resolve(); events.push('hub-active'); }
    else events.push('box-start');
  });
  expect(events.indexOf('hub-active')).toBeLessThan(events.indexOf('box-start'));
});

it('starts every service before restarting any Pi after commit', async () => {
  const events: string[] = [];
  await deployFleet(['hub', 'box-a', 'box-b'], false, async (site, step) => {
    events.push(`${site}:${step}`);
  });
  const lastService = Math.max(...events.map((event, i) => event.endsWith(':services') ? i : -1));
  const firstRestart = events.findIndex(event => event.endsWith(':restart'));
  expect(lastService).toBeLessThan(firstRestart);
  expect(events.at(-1)).toBe('hub:controller');
});

it('reports a committed session failure and finishes other sites and the controller', async () => {
  const restarts: string[] = [];
  let controller = false;
  const run = deployFleet(['hub', 'box-a', 'box-b'], false, async (site, step: Step) => {
    if (step === 'restart') {
      restarts.push(site);
      if (site === 'box-a') throw new Error('box-a/session-1: refused');
    }
    if (step === 'controller') controller = true;
  });
  await expect(run).rejects.toThrow('committed; restart incomplete for box-a/session-1: refused');
  expect(restarts).toEqual(['hub', 'box-a', 'box-b']);
  expect(controller).toBe(true);
});

it('formats every saved session affected by a committed service failure', () => {
  const failures = committedSiteFailures('box-a', 'services', Error('service failed'), [
    { session: 'one', reason: 'service failed' }, { session: 'two', reason: 'service failed' },
  ]);
  expect(new CommittedRestartError(failures).message).toContain('committed; restart incomplete for box-a/one: service failed');
  expect(new CommittedRestartError(failures).message).toContain('committed; restart incomplete for box-a/two: service failed');
});

it('reports the stopped router timers and completes other sites after a service failure', async () => {
  const events: string[] = [], units = ['steamer-autostart.timer', 'steamer-watchdog.timer'];
  const run = deployFleet(['hub', 'router', 'box'], false, async (site, step) => {
    events.push(`${site}:${step}`);
    if (site === 'router' && step === 'services') throw new AggregateError(committedSiteFailures(site, step, Error('down'),
      [{ session: 'router-session', reason: 'down' }], { timers: units }));
  });
  await expect(run).rejects.toThrow(/router\/router-timers:.*steamer-autostart\.timer.*steamer-watchdog\.timer/);
  expect(events).not.toContain('router:restart');
  expect(events).toContain('box:restart');
  expect(events.at(-1)).toBe('hub:controller');
});

it('still reaches the controller recovery step after a committed hub service failure', async () => {
  const events: string[] = [];
  const run = deployFleet(['hub', 'box-a'], false, async (site, step) => {
    events.push(`${site}:${step}`);
    if (site === 'hub' && step === 'services') throw Error('hub/service: unavailable');
  });
  await expect(run).rejects.toThrow('committed; restart incomplete for hub/service: unavailable');
  expect(events).toContain('box-a:restart');
  expect(events.at(-1)).toBe('hub:controller');
});

it('does not restart Pis at a site whose committed service start failed', async () => {
  const events: string[] = [];
  const run = deployFleet(['hub', 'box-a', 'box-b'], false, async (site, step) => {
    events.push(`${site}:${step}`);
    if (site === 'box-a' && step === 'services') throw Error('box-a/service: unavailable');
  });
  await expect(run).rejects.toThrow('committed; restart incomplete for box-a/service: unavailable');
  expect(events).not.toContain('box-a:restart');
  expect(events).toContain('box-b:restart');
  expect(events).toContain('hub:controller');
});
