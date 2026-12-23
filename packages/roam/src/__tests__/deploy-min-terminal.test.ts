import { expect, it, onTestFinished, vi } from 'vitest';
import { createServer, type Server } from 'node:net';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { IntercomClient } from '@spider/intercom/broker/client';
import * as hc from '@spider/herdr/client/hc';
import * as handoff from '@spider/herdr/jobs/handoff';
import { createProcessPresence, type PresenceRecord } from '@spider/herdr/sessions/presence';
import * as local from '../relocate/local';
import { agents, type Agent } from '../deploy-min-agents';
import { replayTerminal, terminalKeep } from '../deploy-min-terminal';

const pid = 987651, stalePid = 987652, secondPid = 987653;

async function fixture(options: { changedProcess?: boolean; changedSession?: boolean; coreId?: string; second?: boolean; child?: boolean } = {}) {
  const base = join(process.cwd(), '.spider/scratch');
  mkdirSync(base, { recursive: true });
  const root = mkdtempSync(join(base, 'terminal-'));
  const socket = join(root, 's'), requests: any[] = [];
  let server: Server | undefined;
  const stopped = new Set<number>();
  onTestFinished(async () => {
    vi.restoreAllMocks();
    if (server) await new Promise<void>((resolve, reject) => server!.close(error => error ? reject(error) : resolve()));
    rmSync(root, { recursive: true, force: true });
  });
  server = createServer(connection => {
    let buffer = '';
    connection.on('data', chunk => {
      buffer += chunk.toString();
      while (buffer.includes('\n')) {
        const at = buffer.indexOf('\n'), request = JSON.parse(buffer.slice(0, at));
        buffer = buffer.slice(at + 1);
        requests.push(request);
        const result = request.method === 'hello'
          ? { generation: 1, core: { id: options.coreId ?? 'core-a' }, methods: ['terminal.keep', 'terminal.run'], framed: false }
          : request.method === 'terminal.run' ? { address: 't2' } : { ok: true };
        connection.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }) + '\n');
      }
    });
  });
  await new Promise<void>((resolve, reject) => { server!.once('error', reject); server!.listen(socket, resolve); });
  const file = join(root, 'session.jsonl');
  writeFileSync(file, JSON.stringify({ type: 'session', id: options.changedSession ? 'replacement' : 'saved', cwd: '/work', version: 3 }) + '\n');
  const presence = createProcessPresence(join(root, 'herdr'));
  await presence.record({ sessionId: 'saved' as PresenceRecord['sessionId'], sessionFile: file, pid, startIdentity: 'birth',
    kind: 'top-level', sessionName: null, hcAddress: 't1' as PresenceRecord['hcAddress'] });
  await presence.record({ sessionId: 'stale' as PresenceRecord['sessionId'], sessionFile: file, pid: stalePid, startIdentity: 'old',
    kind: 'top-level', sessionName: null, hcAddress: 't3' as PresenceRecord['hcAddress'] });
  if (options.second || options.child) {
    const other = join(root, 'second.jsonl');
    writeFileSync(other, JSON.stringify({ type: 'session', id: 'second', cwd: '/work', version: 3 }) + '\n');
    await presence.record({ sessionId: 'second' as PresenceRecord['sessionId'], sessionFile: other, pid: secondPid,
      startIdentity: 'birth', kind: options.child ? 'child' : 'top-level', sessionName: null, hcAddress: 't2' as PresenceRecord['hcAddress'] });
  }
  const identity = vi.spyOn(handoff, 'processStartIdentity').mockImplementation(value =>
    (value === pid || (options.second || options.child) && value === secondPid) && !stopped.has(value) ? 'birth' : null);
  const probe = vi.spyOn(local, 'probeLocalProcess').mockResolvedValue({ kind: 'live', pi: true, startIdentity: options.changedProcess ? 'replacement' : 'birth' });
  vi.spyOn(hc, 'observeCoreIdentity').mockResolvedValue({ coreId: 'core-a', socket, sessionNamespace: 'fixture' } as Awaited<ReturnType<typeof hc.observeCoreIdentity>>);
  const terminal = vi.spyOn(hc, 'getTerminalRecord').mockImplementation(async (_binary, _env, _core, address) => ({
    pid: address === 't2' ? secondPid : pid, state: 'live', keep: true,
    argv: ['pi', '--model', 'test-model', '--session', '/old/session', '--verbose'], cwd: '/work',
    labels: { 'herdr.tab': 'tab-a' }, restart_env: { FOO: 'bar' } }));
  vi.spyOn(IntercomClient.prototype, 'connect').mockResolvedValue();
  vi.spyOn(IntercomClient.prototype, 'disconnect').mockResolvedValue();
  vi.spyOn(IntercomClient.prototype, 'listSessions').mockResolvedValue([
    { id: 'saved', pid, cwd: '/work', model: 'test', startedAt: 1, lastActivity: 1 },
  ]);
  const kill = vi.spyOn(process, 'kill').mockImplementation((target, signal) => {
    if ((target !== pid && (!(options.second || options.child) || target !== secondPid)) || signal !== 'SIGTERM') throw Error('Unexpected signal');
    stopped.add(target);
    return true;
  });
  return { root, socket, file, requests, kill, identity, terminal, probe, stopped,
    stop: () => agents(root, root, 'fixture', '', 'fixture').stop() };
}

it('stops only the recorded process and replays its saved session and arguments', async () => {
  const f = await fixture();
  await f.stop();
  expect(f.kill.mock.calls).toEqual([[pid, 'SIGTERM']]);
  const [saved] = JSON.parse(readFileSync(join(f.root, 'agents.json'), 'utf8')) as Agent[];
  expect(saved).toMatchObject({ address: 't1', session: 'saved', file: f.file });
  expect(f.requests.filter(row => row.method === 'terminal.keep')).toMatchObject([
    { params: { terminal: 't1', keep: false } },
  ]);
  expect(await replayTerminal(f.socket, 'core-a', saved.record)).toEqual({ address: 't2' });
  expect(f.requests.filter(row => row.method === 'terminal.run')).toMatchObject([{ params: {
    argv: ['pi', '--model', 'test-model', '--verbose', '--session', f.file], cwd: '/work',
    labels: { 'herdr.tab': 'tab-a' }, keep: true, env: { FOO: 'bar' },
    no_parent: true, no_notify: true, outlive_parent: true,
  } }]);
});

it('keeps waiting after a slow identity read and confirms the agent exited', async () => {
  const f = await fixture();
  let afterSignal = 0;
  f.identity.mockImplementation(value => {
    if (value !== pid) return null;
    if (!f.stopped.has(pid)) return 'birth';
    if (++afterSignal === 1) throw Error('ps timed out');
    return afterSignal === 2 ? 'birth' : null;
  });
  await expect(f.stop()).resolves.toBeUndefined();
  expect(afterSignal).toBeGreaterThanOrEqual(3);
  expect(f.kill.mock.calls).toEqual([[pid, 'SIGTERM']]);
});

it('does not report an exit when every identity read after the signal fails', async () => {
  const f = await fixture();
  let afterSignal = 0, clock = Date.now();
  const started = clock;
  f.kill.mockImplementation((target, signal) => {
    if (target !== pid || signal !== 'SIGTERM') throw Error('Unexpected signal');
    f.stopped.add(target);
    vi.spyOn(Date, 'now').mockImplementation(() => clock += 30_001);
    return true;
  });
  f.identity.mockImplementation(value => {
    if (value !== pid) return null;
    if (!f.stopped.has(pid)) return 'birth';
    afterSignal++;
    throw Error('ps timed out');
  });
  await expect(f.stop()).rejects.toThrow('Pi did not exit');
  expect(clock - started).toBeGreaterThanOrEqual(60_000);
  expect(afterSignal).toBeGreaterThanOrEqual(2);
});

it.each([true, false])('retries an unreadable identity before signalling any agent (recovers=%s)', async recovers => {
  const f = await fixture({ second: true });
  let failures = 0;
  f.identity.mockImplementation(value => {
    if (value === stalePid || f.stopped.has(value)) return null;
    if (value === secondPid && f.terminal.mock.calls.some(call => call[3] === 't2') && (!recovers || failures === 0)) {
      failures++;
      throw Error('ps timed out');
    }
    return 'birth';
  });
  if (recovers) {
    await expect(f.stop()).resolves.toBeUndefined();
    expect(f.kill.mock.calls.map(call => call[0])).toEqual([pid, secondPid]);
  } else {
    await expect(f.stop()).rejects.toThrow(/second|987653/);
    expect(f.kill).not.toHaveBeenCalled();
    expect(failures).toBeGreaterThan(1);
  }
});

it('does not publish a stopped-child report without a confirmed exit', async () => {
  const f = await fixture({ child: true });
  let clock = Date.now(), afterSignal = 0;
  vi.spyOn(Date, 'now').mockImplementation(() => clock += f.stopped.size ? 30_001 : 120_001);
  f.identity.mockImplementation(value => {
    if (value === stalePid) return null;
    if (value === secondPid && f.stopped.has(secondPid)) { afterSignal++; throw Error('ps timed out'); }
    return f.stopped.has(value) ? null : 'birth';
  });
  await expect(f.stop()).rejects.toThrow('Pi did not exit');
  expect(f.kill.mock.calls.map(call => call[0])).toEqual([secondPid, pid]);
  expect(afterSignal).toBeGreaterThan(1);
  expect(() => readFileSync(join(f.root, 'stopped-children.json'))).toThrow();
});

it('retries an unknown top-level process during discovery', async () => {
  const f = await fixture();
  let first = true;
  f.identity.mockImplementation(value => {
    if (value !== pid || f.stopped.has(pid)) return null;
    if (first) { first = false; throw Error('ps timed out'); }
    return 'birth';
  });
  f.probe.mockResolvedValueOnce({ kind: 'unknown' });
  await expect(f.stop()).resolves.toBeUndefined();
  expect(f.kill.mock.calls).toEqual([[pid, 'SIGTERM']]);
});

it.each([true, false])('keeps an unreadable child through grace and never signals an unknown child (recovers=%s)', async recovers => {
  const f = await fixture({ child: true });
  let clock = Date.now(), failures = 0;
  vi.spyOn(Date, 'now').mockImplementation(() => clock += 120_001);
  f.identity.mockImplementation(value => {
    if (value === stalePid || f.stopped.has(value)) return null;
    if (value === secondPid && (!recovers || failures === 0)) { failures++; throw Error('ps timed out'); }
    return 'birth';
  });
  if (recovers) {
    await expect(f.stop()).resolves.toBeUndefined();
    expect(f.kill.mock.calls.map(call => call[0])).toEqual([secondPid, pid]);
    expect(JSON.parse(readFileSync(join(f.root, 'stopped-children.json'), 'utf8'))).toMatchObject([{ pid: secondPid, session: 'second' }]);
  } else {
    await expect(f.stop()).rejects.toThrow(/second|987653/);
    expect(f.kill).not.toHaveBeenCalled();
    expect(failures).toBeGreaterThan(1);
  }
});

it.each([
  ['process', { changedProcess: true }, 'Cannot identify Pi'],
  ['session', { changedSession: true }, 'Session identity changed'],
] as const)('refuses to stop when the recorded %s changed', async (_label, options, message) => {
  const f = await fixture(options);
  await expect(f.stop()).rejects.toThrow(message);
  expect(f.kill).not.toHaveBeenCalled();
  expect(f.requests).toEqual([]);
});

it('refuses to change a terminal when the core identity changed', async () => {
  const f = await fixture({ coreId: 'other-core' });
  await expect(terminalKeep(f.socket, 'core-a', 't1', false)).rejects.toThrow('core-drift');
  expect(f.requests.map(row => row.method)).toEqual(['hello']);
});
