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

const pid = 987651, stalePid = 987652;

async function fixture(options: { changedProcess?: boolean; changedSession?: boolean; coreId?: string } = {}) {
  const base = join(process.cwd(), '.spider/scratch');
  mkdirSync(base, { recursive: true });
  const root = mkdtempSync(join(base, 'terminal-'));
  const socket = join(root, 's'), requests: any[] = [];
  let server: Server | undefined, stopped = false;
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
  vi.spyOn(handoff, 'processStartIdentity').mockImplementation(value => value === pid && !stopped ? 'birth' : null);
  vi.spyOn(local, 'probeLocalProcess').mockResolvedValue({ kind: 'live', pi: true, startIdentity: options.changedProcess ? 'replacement' : 'birth' });
  vi.spyOn(hc, 'observeCoreIdentity').mockResolvedValue({ coreId: 'core-a', socket, sessionNamespace: 'fixture' } as Awaited<ReturnType<typeof hc.observeCoreIdentity>>);
  vi.spyOn(hc, 'getTerminalRecord').mockResolvedValue({ pid, state: 'live', keep: true,
    argv: ['pi', '--model', 'test-model', '--session', '/old/session', '--verbose'], cwd: '/work',
    labels: { 'herdr.tab': 'tab-a' }, restart_env: { FOO: 'bar' } });
  vi.spyOn(IntercomClient.prototype, 'connect').mockResolvedValue();
  vi.spyOn(IntercomClient.prototype, 'disconnect').mockResolvedValue();
  vi.spyOn(IntercomClient.prototype, 'listSessions').mockResolvedValue([
    { id: 'saved', pid, cwd: '/work', model: 'test', startedAt: 1, lastActivity: 1 },
  ]);
  const kill = vi.spyOn(process, 'kill').mockImplementation((target, signal) => {
    if (target !== pid || signal !== 'SIGTERM') throw Error('Unexpected signal');
    stopped = true;
    return true;
  });
  return { root, socket, file, requests, kill, stop: () => agents(root, root, 'fixture', '', 'fixture').stop() };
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
