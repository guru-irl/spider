import { expect, it, onTestFinished, vi } from 'vitest';
vi.mock('../relocate/local-process', async original => ({
  ...await original<typeof import('../relocate/local-process')>(), localPiInventory: vi.fn().mockResolvedValue([]),
}));
import { spawnSync } from 'node:child_process';
import { createServer, type Server } from 'node:net';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import timers from 'node:timers/promises';
import { syncBuiltinESMExports } from 'node:module';
import { IntercomClient } from '@spider/intercom/broker/client';
import * as hc from '@spider/herdr/client/hc';
import * as handoff from '@spider/herdr/jobs/handoff';
import { createProcessPresence, type PresenceRecord } from '@spider/herdr/sessions/presence';
import { createTerminalRegistry } from '@spider/herdr/sessions/registry';
import * as local from '../relocate/local';
import { agents, restartSaved, type Agent, type RestartPorts } from '../deploy-min-agents';
import { replayTerminal, terminalKeep } from '../deploy-min-terminal';

const pid = 987651, stalePid = 987652, secondPid = 987653, thirdPid = 987654;

async function fixture(options: { notPi?: boolean; changedSession?: boolean; coreId?: string; second?: boolean; third?: boolean; child?: boolean; sameSession?: boolean; shell?: boolean; extensionArguments?: string[] } = {}) {
  const base = join(process.cwd(), '.spider/scratch');
  mkdirSync(base, { recursive: true });
  const root = mkdtempSync(join(base, 'terminal-'));
  const socket = join(root, 's'), requests: any[] = [];
  let server: Server | undefined;
  const stopped = new Set<number>();
  onTestFinished(async () => {
    vi.restoreAllMocks();
    syncBuiltinESMExports();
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
    kind: 'top-level', sessionName: null, hcAddress: 't1' as PresenceRecord['hcAddress'], extensionArguments: options.extensionArguments });
  await presence.record({ sessionId: 'stale' as PresenceRecord['sessionId'], sessionFile: file, pid: stalePid, startIdentity: 'old',
    kind: 'top-level', sessionName: null, hcAddress: 't3' as PresenceRecord['hcAddress'] });
  if (options.second || options.child) {
    const other = options.sameSession ? file : join(root, 'second.jsonl');
    if (!options.sameSession) writeFileSync(other, JSON.stringify({ type: 'session', id: 'second', cwd: '/work', version: 3 }) + '\n');
    await presence.record({ sessionId: (options.sameSession ? 'saved' : 'second') as PresenceRecord['sessionId'], sessionFile: other, pid: secondPid,
      startIdentity: 'birth', kind: options.child ? 'child' : 'top-level', sessionName: null, hcAddress: 't2' as PresenceRecord['hcAddress'] });
  }
  if (options.third) {
    const other = join(root, 'third.jsonl');
    writeFileSync(other, JSON.stringify({ type: 'session', id: 'third', cwd: '/work', version: 3 }) + '\n');
    await presence.record({ sessionId: 'third' as PresenceRecord['sessionId'], sessionFile: other, pid: thirdPid,
      startIdentity: 'birth', kind: 'top-level', sessionName: null, hcAddress: 't4' as PresenceRecord['hcAddress'] });
  }
  const identity = vi.spyOn(handoff, 'processStartIdentity').mockImplementation(value =>
    (value === pid || (options.second || options.child) && value === secondPid || options.third && value === thirdPid) && !stopped.has(value) ? 'birth' : null);
  const probe = vi.spyOn(local, 'probeLocalProcess').mockResolvedValue({ kind: 'live', pi: !options.notPi, startIdentity: 'birth' });
  vi.spyOn(hc, 'observeCoreIdentity').mockResolvedValue({ coreId: 'core-a', socket, sessionNamespace: 'fixture' } as Awaited<ReturnType<typeof hc.observeCoreIdentity>>);
  const terminal = vi.spyOn(hc, 'getTerminalRecord').mockImplementation(async (_binary, _env, _core, address) => ({
    pid: address === 't2' ? secondPid : address === 't4' ? thirdPid : options.shell ? 987650 : pid, state: 'live', keep: true,
    argv: options.shell ? ['/bin/sh', '-l'] : ['pi', '--model', 'test-model', '--session', '/old/session', '--verbose'], cwd: '/work',
    labels: { 'herdr.tab': 'tab-a' }, restart_env: { FOO: 'bar' } }));
  vi.spyOn(IntercomClient.prototype, 'connect').mockResolvedValue();
  vi.spyOn(IntercomClient.prototype, 'disconnect').mockResolvedValue();
  vi.spyOn(IntercomClient.prototype, 'listSessions').mockResolvedValue([
    { id: 'saved', pid, cwd: '/work', model: 'test', startedAt: 1, lastActivity: 1 },
  ]);
  const kill = vi.spyOn(process, 'kill').mockImplementation((target, signal) => {
    if ((target !== pid && (!(options.second || options.child) || target !== secondPid) && (!options.third || target !== thirdPid)) || signal !== 'SIGTERM') throw Error('Unexpected signal');
    stopped.add(target);
    return true;
  });
  return { root, socket, file, requests, kill, identity, terminal, probe, stopped,
    stop: () => agents(root, root, 'fixture.invalid', '', 'fixture.invalid').stop(),
    restart: () => agents(root, root, 'fixture', '', 'fixture').restart(false) };
}

it.each(['core/one+two=', 'x'.repeat(4096)])('uses a transport-valid core ID for terminal requests', async coreId => {
  const f = await fixture({ coreId });
  await expect(terminalKeep(f.socket, coreId, 't1', false)).resolves.toEqual({ ok: true });
});

it.each(['', 'x'.repeat(4097), 'core\nother'])('rejects an invalid core ID before a terminal request', async coreId => {
  const f = await fixture();
  await expect(terminalKeep(f.socket, coreId, 't1', false)).rejects.toThrow('core-unverified');
  expect(f.requests).toEqual([]);
});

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

async function recordLaunch(f: Awaited<ReturnType<typeof fixture>>, argv: string[], birth = 'birth') {
  await createTerminalRegistry(join(f.root, 'herdr')).record({
    owner: { sessionId: 'saved', generation: 'generation', sessionFile: f.file, cwd: '/work', name: null,
      terminal: { coreId: 'core-a', terminalId: 't1', address: 't1', socket: f.socket, sessionNamespace: 'fixture' } } as any,
    recordedAt: 10, coreStartedAt: 1, activityId: '0123456789abcdef0123456789abcdef',
    environment: { agentDirectory: join(f.root, 'agent'), extensionArguments: [] },
    launch: { program: '/fixture/pi', cwd: '/work', variables: {}, argv },
  }, { pid, startIdentity: birth });
}

it('restarts a Pi typed in a shell without relying on the core PATH', async () => {
  const extensions = ['--extension', '/fixture/extension with spaces.ts', '-e', '/fixture/second.ts'];
  const f = await fixture({ shell: true, extensionArguments: extensions });
  await recordLaunch(f, ['--tools', 'read']);
  const pi = join(f.root, 'pi');
  writeFileSync(pi, '#!/usr/bin/env node\nprocess.stdout.write(JSON.stringify(process.argv.slice(2)))\n', { mode: 0o700 });
  vi.stubEnv('SPIDER_ROAM_PI', pi);
  onTestFinished(() => { vi.unstubAllEnvs(); });
  await f.stop();
  const [saved] = JSON.parse(readFileSync(join(f.root, 'agents.json'), 'utf8')) as Agent[];
  const argv = saved.record.argv;
  const launched = spawnSync(argv[0], argv.slice(1), { env: { PATH: '/nonexistent' }, encoding: 'utf8' });
  expect({ status: launched.status, stderr: launched.stderr }).toEqual({ status: 0, stderr: '' });
  expect(JSON.parse(launched.stdout)).toEqual([...extensions, '--tools', 'read', '--session', f.file]);
  expect(saved.record.cwd).toBe('/work');

  // On the next deploy the env wrapper has exec'd Pi in the terminal PID.
  unlinkSync(join(f.root, 'agents.json'));
  f.stopped.delete(pid);
  f.terminal.mockResolvedValue({ pid, state: 'live', keep: true, argv, cwd: '/work', labels: {}, restart_env: {} });
  await f.stop();
  const [again] = JSON.parse(readFileSync(join(f.root, 'agents.json'), 'utf8')) as Agent[];
  expect(again.record.argv).toEqual(argv);
  await replayTerminal(f.socket, 'core-a', again.record);
  expect(f.requests.filter(row => row.method === 'terminal.run')[0].params.argv).toEqual(argv);
});

it('keeps a flag-shaped tool value and the session through consecutive deploys', async () => {
  const f = await fixture({ shell: true });
  await recordLaunch(f, ['--name', '--', '--tools', '--agent-dir']);
  await f.stop();
  const [first] = JSON.parse(readFileSync(join(f.root, 'agents.json'), 'utf8')) as Agent[];
  expect(first.record.argv.slice(-4)).toEqual(['--tools', ' --agent-dir', '--session', f.file]);
  unlinkSync(join(f.root, 'agents.json'));
  f.stopped.delete(pid);
  f.terminal.mockResolvedValue({ pid, state: 'live', keep: true, argv: first.record.argv, cwd: '/work', labels: {}, restart_env: {} });
  await f.stop();
  const [second] = JSON.parse(readFileSync(join(f.root, 'agents.json'), 'utf8')) as Agent[];
  expect(second.record.argv).toEqual(first.record.argv);
});

it('continues a shell deploy without a launch record or a tool-limit warning', async () => {
  const f = await fixture({ shell: true });
  await f.stop();
  expect(f.kill.mock.calls).toEqual([[pid, 'SIGTERM']]);
  expect(JSON.parse(readFileSync(join(f.root, 'agents.json'), 'utf8'))).toHaveLength(1);
  expect(readFileSync(join(f.root, 'stop-warnings.json'), 'utf8')).not.toMatch(/tool limits/);
});

it('continues a shell deploy with a broken launch record and one tool-limit warning', async () => {
  const f = await fixture({ shell: true });
  await recordLaunch(f, ['--tools', 'read']);
  const directory = join(f.root, 'agent', 'spider', 'herdr', 'launch-environments');
  writeFileSync(join(directory, readdirSync(directory)[0]), '{broken', { mode: 0o600 });
  await f.stop();
  expect(f.kill.mock.calls).toEqual([[pid, 'SIGTERM']]);
  const [saved] = JSON.parse(readFileSync(join(f.root, 'agents.json'), 'utf8')) as Agent[];
  expect(saved.record.argv).not.toContain('--tools');
  expect(JSON.parse(readFileSync(join(f.root, 'stop-warnings.json'), 'utf8')).filter((s: string) => /tool limits/.test(s))).toHaveLength(1);
});

it('keeps shell limits despite an unrelated damaged mapping', async () => {
  const f = await fixture({ shell: true });
  await recordLaunch(f, ['--no-tools']);
  writeFileSync(join(f.root, 'herdr', 'terminals', 'damaged.json'), '{broken', { mode: 0o600 });
  await f.stop();
  const [saved] = JSON.parse(readFileSync(join(f.root, 'agents.json'), 'utf8')) as Agent[];
  expect(saved.record.argv).toContain('--no-tools');
  expect(JSON.parse(readFileSync(join(f.root, 'stop-warnings.json'), 'utf8')).filter((s: string) => /tool limits/.test(s))).toHaveLength(0);
  expect(f.kill.mock.calls).toEqual([[pid, 'SIGTERM']]);
});

it('does not replay a launch record belonging to a different process birth', async () => {
  const f = await fixture({ shell: true });
  await recordLaunch(f, ['--no-tools'], 'old-birth');
  await f.stop();
  const [saved] = JSON.parse(readFileSync(join(f.root, 'agents.json'), 'utf8')) as Agent[];
  expect(saved.record.argv).not.toContain('--no-tools');
  expect(JSON.parse(readFileSync(join(f.root, 'stop-warnings.json'), 'utf8')).filter((s: string) => /tool limits/.test(s))).toHaveLength(1);
  expect(f.kill.mock.calls).toEqual([[pid, 'SIGTERM']]);
});

it('retains the shell Pi tool limits without copying its API key into deploy data', async () => {
  const f = await fixture({ shell: true });
  const secret = 'fixture-secret-value';
  await recordLaunch(f, ['--api-key', secret, '-t', 'read,spider', '-xt', 'write', '-nbt']);
  await f.stop();
  const savedText = readFileSync(join(f.root, 'agents.json'), 'utf8');
  const [saved] = JSON.parse(savedText) as Agent[];
  expect(saved.record.argv.slice(-7)).toEqual(['-t', 'read,spider', '-xt', 'write', '-nbt', '--session', f.file]);
  expect(savedText.includes(secret)).toBe(false);
});

it.each([
  [['--tools', 'read'], ['--tools', 'read']],
  [['-t', 'read'], ['-t', 'read']],
  [['--exclude-tools', 'write'], ['--exclude-tools', 'write']],
  [['-xt', 'write'], ['-xt', 'write']],
  [['--no-tools'], ['--no-tools']],
  [['-nt'], ['-nt']],
  [['--no-builtin-tools'], ['--no-builtin-tools']],
  [['-nbt'], ['-nbt']],
  [['--no-mcp'], ['--no-mcp']],
  [['--no-extensions'], ['--no-extensions']],
  [['-ne'], ['-ne']],
  [['--no-approve'], ['--no-approve']],
  [['-na'], ['-na']],
  [['--approve'], ['--approve']],
  [['--no-approve', '--tools', 'read', '--approve'], ['--tools', 'read', '--approve']],
  [['-a', '--tools', 'read', '-na'], ['--tools', 'read', '-na']],
  [['--no-approve', '-na'], ['-na']],
  [['--no-context-files'], ['--no-context-files']],
  [['-nc'], ['-nc']],
  [['--no-skills', '--skill', '/fixture/skill'], []],
  [['-ns'], []],
  [['--no-prompt-templates', '--prompt-template', '/fixture/prompt'], []],
  [['-np'], []],
  [['--offline'], ['--offline']],
  [['--models', 'provider/allowed-*'], ['--models', 'provider/allowed-*']],
  [['--model=provider/example', '--tools=read'], []],
  [['--append-system-prompt', 'fixture-private-prompt', '--tools', 'read'], ['--tools', 'read']],
  [['--plan', '--tools', 'read'], ['--tools', 'read']],
  [['--tools', '-bash'], ['--tools', '-bash']],
  [['--tools', '+codemode'], ['--tools', '+codemode']],
  [['--tools', ''], ['--tools', '']],
  [['--exclude-tools', ''], ['--exclude-tools', '']],
  [['--exclude-tools', '-bash'], ['--exclude-tools', '-bash']],
  [['--agent-dir', '--tools', 'read'], []],
  [['--agent-dir', '/fixture/agent', '--tools', 'read'], ['--tools', 'read']],
  [['--tools', '--agent-dir', '/fixture/agent', 'read'], ['--tools', 'read']],
  [['--', '--tools', 'read'], []],
  [['--api-key', '--tools', '--name', '--no-tools', '--', '--tools', 'read'], []],
])('replays only restrictions from a shell launch', async (argv, expected) => {
  const f = await fixture({ shell: true });
  await recordLaunch(f, argv);
  await f.stop();
  const [saved] = JSON.parse(readFileSync(join(f.root, 'agents.json'), 'utf8')) as Agent[];
  const executable = process.env.SPIDER_ROAM_PI || join(dirname(process.execPath), 'pi');
  const at = saved.record.argv.indexOf(executable);
  expect(at).toBeGreaterThan(-1);
  expect(saved.record.argv.slice(at + 1)).toEqual([...expected, '--session', f.file]);
});

it.each([['--custom-policy=restricted'], ['--system-prompt', 'fixture-private-prompt']])('keeps shell limits despite an unreplayed option', async (...argv) => {
  const f = await fixture({ shell: true });
  await recordLaunch(f, ['--tools', 'read', ...argv]);
  await f.stop();
  const text = readFileSync(join(f.root, 'agents.json'), 'utf8');
  const [saved] = JSON.parse(text) as Agent[];
  expect(saved.record.argv.slice(-4)).toEqual(['--tools', 'read', '--session', f.file]);
  expect(text).not.toContain('fixture-private-prompt');
  expect(f.kill.mock.calls).toEqual([[pid, 'SIGTERM']]);
  expect(JSON.parse(readFileSync(join(f.root, 'stop-warnings.json'), 'utf8')).filter((s: string) => /tool limits/.test(s))).toHaveLength(0);
});

it('replays a direct Pi with its original prompt and credential arguments', async () => {
  const f = await fixture();
  const argv = ['pi', '--system-prompt', 'fixture-prompt', '--api-key', 'fixture-value'];
  f.terminal.mockResolvedValue({ pid, state: 'live', keep: true, argv, cwd: '/work', labels: {}, restart_env: { SERVICE_TOKEN: 'fixture-value' } });
  await f.stop();
  const [saved] = JSON.parse(readFileSync(join(f.root, 'agents.json'), 'utf8')) as Agent[];
  expect(saved.record.argv).toEqual([...argv, '--session', f.file]);
  expect(saved.record.restart_env).toEqual({ SERVICE_TOKEN: 'fixture-value' });
  expect(f.kill.mock.calls).toEqual([[pid, 'SIGTERM']]);
});

it('keeps direct Pi arguments while rewriting the session to the saved file', async () => {
  const f = await fixture();
  const argv = ['pi', '--model', 'test-model', '--session=/old/session', '--extension', '/fixture/space name.ts', '--verbose'];
  const expected = ['pi', '--model', 'test-model', '--extension', '/fixture/space name.ts', '--verbose', '--session', f.file];
  f.terminal.mockResolvedValue({ pid, state: 'live', keep: true, argv, cwd: '/work', labels: {}, restart_env: {} });
  await f.stop();
  const [saved] = JSON.parse(readFileSync(join(f.root, 'agents.json'), 'utf8')) as Agent[];
  expect(saved.record.argv).toEqual(expected);
  await replayTerminal(f.socket, 'core-a', saved.record);
  expect(f.requests.filter(row => row.method === 'terminal.run')[0].params.argv).toEqual(expected);
});

it('retries a brief terminal outage before signalling either agent', async () => {
  const f = await fixture({ second: true });
  let time = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => time);
  vi.spyOn(timers, 'setTimeout').mockImplementation(async ms => { time += Number(ms); });
  syncBuiltinESMExports();
  f.terminal.mockImplementationOnce(async () => { expect(f.kill).not.toHaveBeenCalled(); throw Error('temporary outage'); });
  vi.spyOn(hc, 'invokeCli').mockImplementationOnce(async () => { expect(f.kill).not.toHaveBeenCalled(); throw Error('temporary outage'); });
  await f.stop();
  expect(JSON.parse(readFileSync(join(f.root, 'agents.json'), 'utf8')).map((agent: Agent) => agent.session).sort()).toEqual(['saved', 'second']);
  expect(f.kill.mock.calls.map(call => call[0]).sort()).toEqual([pid, secondPid]);
});

it('continues after the lookup deadline even if Herdr never replies', async () => {
  const f = await fixture();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  onTestFinished(() => { vi.useRealTimers(); });
  let requested!: () => void;
  const started = new Promise<void>(resolve => { requested = resolve; });
  f.terminal.mockImplementationOnce(async () => { requested(); return new Promise(() => {}); });
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const stopped = f.stop();
  await started;
  expect(f.kill).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(10_000);
  await expect(stopped).resolves.toBeUndefined();
  expect(f.kill.mock.calls).toEqual([[pid, 'SIGTERM']]);
  expect(warning.mock.calls.flat().join(' ')).toMatch(/saved.*resume manually/);
});

it('does not continue scanning terminals after the lookup deadline', async () => {
  const f = await fixture();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  onTestFinished(() => { vi.useRealTimers(); });
  let requested!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { requested = resolve; });
  const blocked = new Promise<void>(resolve => { release = resolve; });
  f.terminal.mockImplementation(async (_binary, _env, _core, address) => {
    if (address === 't1') throw Error('unavailable');
    if (address === 't3') { requested(); await blocked; }
    return { pid: stalePid, state: 'live', keep: false, argv: ['pi'], cwd: '/work', labels: {}, restart_env: {} };
  });
  vi.spyOn(hc, 'invokeCli').mockResolvedValue({ terminals: [{ address: 't3' }, { address: 't4' }] });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const stopped = f.stop();
  await started;
  await vi.advanceTimersByTimeAsync(10_000);
  await stopped;
  release();
  await vi.advanceTimersByTimeAsync(0);
  expect(f.terminal.mock.calls.map(call => call[3])).not.toContain('t4');
});

it('warns and continues if a terminal remains unavailable', async () => {
  const f = await fixture({ second: true });
  let time = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => time);
  vi.spyOn(timers, 'setTimeout').mockImplementation(async ms => { time += Number(ms); });
  syncBuiltinESMExports();
  const original = f.terminal.getMockImplementation()!;
  f.terminal.mockImplementation(async (...args) => { if (args[3] === 't1') throw Error('unavailable'); return original(...args); });
  vi.spyOn(hc, 'invokeCli').mockResolvedValue({ terminals: [] });
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
  await f.stop();
  expect(time).toBeGreaterThanOrEqual(9000);
  expect(time).toBeLessThanOrEqual(11_000);
  expect(f.kill.mock.calls.map(call => call[0]).sort()).toEqual([pid, secondPid]);
  expect(JSON.parse(readFileSync(join(f.root, 'agents.json'), 'utf8')).map((agent: Agent) => agent.session)).toEqual(['second']);
  expect(warning.mock.calls.flat().join(' ')).toMatch(/saved.*resume manually.*--session/);
});

it('ends an empty Pi with no saved conversation and warns by name', async () => {
  const f = await fixture({ second: true });
  unlinkSync(f.file);
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
  await expect(f.stop()).resolves.toBeUndefined();
  expect(f.kill.mock.calls.map(call => call[0]).sort()).toEqual([pid, secondPid]);
  expect(JSON.parse(readFileSync(join(f.root, 'agents.json'), 'utf8')).map((agent: Agent) => agent.session)).toEqual(['second']);
  expect(warning.mock.calls.flat().join(' ')).toMatch(/saved.*(?:no|not).*conversation/i);
  expect(readFileSync(join(f.root, 'stop-warnings.json'), 'utf8')).toMatch(/saved.*conversation/i);
});

it('names an unsaved conversation even if its terminal is unavailable', async () => {
  const f = await fixture();
  unlinkSync(f.file);
  let time = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => time);
  vi.spyOn(timers, 'setTimeout').mockImplementation(async ms => { time += Number(ms); });
  syncBuiltinESMExports();
  f.terminal.mockRejectedValue(Error('unavailable'));
  vi.spyOn(hc, 'invokeCli').mockResolvedValue({ terminals: [] });
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
  await f.stop();
  expect(f.kill.mock.calls).toEqual([[pid, 'SIGTERM']]);
  expect(warning.mock.calls.flat().join(' ')).toMatch(/saved.*no saved conversation/i);
});

it.each([true, false])('does not signal a Pi with a damaged saved conversation (terminal available=%s)', async available => {
  const f = await fixture();
  writeFileSync(f.file, 'not a session');
  if (!available) {
    let time = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => time);
    vi.spyOn(timers, 'setTimeout').mockImplementation(async ms => { time += Number(ms); });
    syncBuiltinESMExports();
    f.terminal.mockRejectedValue(Error('unavailable'));
    vi.spyOn(hc, 'invokeCli').mockResolvedValue({ terminals: [] });
  }
  await expect(f.stop()).rejects.toThrow('Session has no valid persistent header');
  expect(f.kill).not.toHaveBeenCalled();
});

it('does not treat a broken conversation link as an unsaved session', async () => {
  const f = await fixture();
  unlinkSync(f.file);
  symlinkSync(join(f.root, 'missing.jsonl'), f.file);
  await expect(f.stop()).rejects.toThrow('Session has no valid persistent header');
  expect(f.kill).not.toHaveBeenCalled();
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

it('waits for an agent that finishes one more turn after the signal', async () => {
  const f = await fixture();
  let clock = Date.now(), signalled = 0;
  f.kill.mockImplementation((target, signal) => {
    if (target !== pid || signal !== 'SIGTERM') throw Error('Unexpected signal');
    signalled = clock;
    return true;
  });
  vi.spyOn(Date, 'now').mockImplementation(() => clock += signalled ? 20_000 : 0);
  f.identity.mockImplementation(value => value === pid && (!signalled || clock - signalled < 5 * 60_000) ? 'birth' : null);
  await expect(f.stop()).resolves.toBeUndefined();
  expect(clock - signalled).toBeGreaterThanOrEqual(5 * 60_000);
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
  let failures = 0, time = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => time);
  vi.spyOn(timers, 'setTimeout').mockImplementation(async ms => { time += Number(ms); });
  syncBuiltinESMExports();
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
  expect(JSON.parse(readFileSync(join(f.root, 'signalled-children.json'), 'utf8'))).toMatchObject([{ pid: secondPid, session: 'second' }]);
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
  let clock = Date.now(), failures = 0, time = 0;
  vi.spyOn(Date, 'now').mockImplementation(() => clock += 120_001);
  vi.spyOn(performance, 'now').mockImplementation(() => time);
  vi.spyOn(timers, 'setTimeout').mockImplementation(async ms => { time += Number(ms); });
  syncBuiltinESMExports();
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
  ['process', { notPi: true }, 'Cannot identify Pi'],
  ['session', { changedSession: true }, 'Session identity changed'],
] as const)('refuses to stop when the recorded %s changed', async (_label, options, message) => {
  const f = await fixture(options);
  await expect(f.stop()).rejects.toThrow(message);
  expect(f.kill).not.toHaveBeenCalled();
  expect(f.requests).toEqual([]);
});

it.each(['absent', 'reused'] as const)('drops a %s PID but saves and restarts its new session owner once', async state => {
  const f = await fixture({ second: true, sameSession: true });
  let first = true, gone = false, time = 0;
  vi.spyOn(timers, 'setTimeout').mockImplementation(async ms => { time += Number(ms); });
  vi.spyOn(performance, 'now').mockImplementation(() => time);
  syncBuiltinESMExports();
  f.identity.mockImplementation(value => {
    if (value === stalePid || f.stopped.has(value)) return null;
    if (value === pid && first) { first = false; throw Error('ps timed out'); }
    if (value === pid && gone) throw Error('later ps timed out');
    return 'birth';
  });
  let probes = 0;
  f.probe.mockImplementation(async value => {
    if (value !== pid) return { kind: 'live', pi: true, startIdentity: 'birth' };
    if (++probes === 1) return { kind: 'unknown' };
    gone = true;
    return state === 'absent' ? { kind: 'absent' } : { kind: 'live', pi: false, startIdentity: 'replacement' };
  });
  await expect(f.stop()).resolves.toBeUndefined();
  expect(f.kill.mock.calls).toEqual([[secondPid, 'SIGTERM']]);
  const saved = JSON.parse(readFileSync(join(f.root, 'agents.json'), 'utf8')) as Agent[];
  expect(saved).toHaveLength(1);
  expect(saved[0]).toMatchObject({ address: 't2', session: 'saved', file: f.file });

  for (const alreadyRunning of [false, true]) {
    let launches = 0, clock = 0;
    const ports: RestartPorts = {
      async observe() { return alreadyRunning || launches ? { kind: 'live', pid: 7, birth: 'new', address: 'new' } : { kind: 'free' }; },
      async replay() { launches++; return 'new'; },
      async terminal() { return { state: 'live', pid: 7 }; },
      async restore() {}, async registered() { return true; }, async locked() { return true; },
      async servicesActive() { return true; }, now: () => clock, async pause(ms) { clock += ms; }, log() {},
    };
    expect(await restartSaved([{ session: 'saved', agent: saved[0], launcher: 'deploy' }], ports)).toEqual([]);
    expect(launches).toBe(alreadyRunning ? 0 : 1);
  }
});

it('does not invent a restart for an unverified stale record without a current owner', async () => {
  const f = await fixture();
  let first = true, gone = false;
  f.identity.mockImplementation(value => {
    if (value !== pid || gone) return null;
    if (first) { first = false; throw Error('ps timed out'); }
    return 'birth';
  });
  f.probe.mockImplementation(async () => { gone = true; return { kind: 'absent' }; });
  await expect(f.stop()).resolves.toBeUndefined();
  expect(f.kill).not.toHaveBeenCalled();
  expect(JSON.parse(readFileSync(join(f.root, 'agents.json'), 'utf8'))).toEqual([]);
  expect(JSON.parse(readFileSync(join(f.root, 'exited-agents.json'), 'utf8'))).toHaveLength(1);
  await f.restart();
  expect(JSON.parse(readFileSync(join(f.root, 'restart-warnings.json'), 'utf8'))).toEqual([expect.stringMatching(/exited before the deploy stopped it; not restarted/)]);
});

it('keeps an existing restart roster when an unverified process has gone away', async () => {
  const f = await fixture();
  const saved = [{ session: 'already-saved', address: 't5', file: f.file, record: {} }];
  writeFileSync(join(f.root, 'agents.json'), JSON.stringify(saved));
  let first = true, gone = false;
  f.identity.mockImplementation(value => {
    if (value !== pid || gone) return null;
    if (first) { first = false; throw Error('ps timed out'); }
    return 'birth';
  });
  f.probe.mockImplementation(async () => { gone = true; return { kind: 'absent' }; });
  await expect(f.stop()).resolves.toBeUndefined();
  expect(f.kill).not.toHaveBeenCalled();
  expect(JSON.parse(readFileSync(join(f.root, 'agents.json'), 'utf8'))).toEqual(saved);
});

it('allows three different slow identity reads without signalling before all are verified', async () => {
  const f = await fixture({ second: true, third: true });
  let time = 0;
  const failed = new Set<number>(), verified = new Set<number>();
  vi.spyOn(performance, 'now').mockImplementation(() => time);
  vi.spyOn(timers, 'setTimeout').mockImplementation(async ms => { time += Number(ms); });
  syncBuiltinESMExports();
  f.identity.mockImplementation(value => {
    if (value === stalePid || f.stopped.has(value)) return null;
    if (f.terminal.mock.calls.length >= 3 && !failed.has(value)) {
      failed.add(value); time += 2000; throw Error('ps timed out');
    }
    if (f.terminal.mock.calls.length >= 3) verified.add(value);
    return 'birth';
  });
  f.kill.mockImplementation((value, signal) => {
    expect([...verified].sort()).toEqual([pid, secondPid, thirdPid]);
    expect(signal).toBe('SIGTERM');
    f.stopped.add(value); return true;
  });
  await expect(f.stop()).resolves.toBeUndefined();
  expect(failed.size).toBe(3);
  expect(time).toBeGreaterThanOrEqual(6000);
  expect(f.kill.mock.calls.map(call => call[0]).sort()).toEqual([pid, secondPid, thirdPid]);
});

it('uses one bounded retry window even when different agents stay unreadable', async () => {
  const f = await fixture({ second: true, third: true });
  let time = 0, failures = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => time);
  vi.spyOn(timers, 'setTimeout').mockImplementation(async ms => { time += Number(ms); });
  syncBuiltinESMExports();
  f.identity.mockImplementation(value => {
    if (value === stalePid) return null;
    if (f.terminal.mock.calls.length >= 3 && value === [pid, secondPid, thirdPid][failures % 3]) {
      failures++; time += 2000; throw Error('ps timed out');
    }
    return 'birth';
  });
  await expect(f.stop()).rejects.toThrow(/Cannot verify Pi/);
  expect(f.kill).not.toHaveBeenCalled();
  // Nobody was stopped, so their panes stay kept.
  expect(f.requests.filter(row => row.method === 'terminal.keep')).toEqual([]);
  expect(failures).toBeGreaterThan(3);
  expect(time).toBeGreaterThanOrEqual(30_000);
  expect(time).toBeLessThanOrEqual(34_000);
});

it('checks other agents while one identity remains unreadable', async () => {
  const f = await fixture({ second: true, third: true });
  let time = 0;
  const checked = new Set<number>();
  vi.spyOn(performance, 'now').mockImplementation(() => time);
  vi.spyOn(timers, 'setTimeout').mockImplementation(async ms => { time += Number(ms); });
  syncBuiltinESMExports();
  f.identity.mockImplementation(value => {
    if (value === stalePid) return null;
    if (f.terminal.mock.calls.length >= 3) {
      if (value === pid) { time += 2000; throw Error('ps timed out'); }
      checked.add(value);
    }
    return 'birth';
  });
  await expect(f.stop()).rejects.toThrow(/Cannot verify Pi/);
  expect([...checked].sort()).toEqual([secondPid, thirdPid]);
  expect(f.kill).not.toHaveBeenCalled();
  expect(time).toBeGreaterThanOrEqual(30_000);
});

it('records only the agents that got the signal when a later signal fails', async () => {
  const f = await fixture({ second: true });
  f.kill.mockImplementation(value => {
    if (f.stopped.size) throw Object.assign(Error('signal failed'), { code: 'EPERM' });
    f.stopped.add(value); return true;
  });
  await expect(f.stop()).rejects.toThrow('signal failed');
  const reached = JSON.parse(readFileSync(join(f.root, 'signalled-agents.json'), 'utf8')) as { pid: number }[];
  expect(reached.map(agent => agent.pid)).toEqual([...f.stopped]);
});

it('records signals if a later signal fails', async () => {
  const f = await fixture({ child: true });
  let clock = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => clock += 120_001);
  f.kill.mockImplementation((value, signal) => {
    expect(signal).toBe('SIGTERM');
    if (value === pid) throw Error('signal failed');
    expect(value).toBe(secondPid);
    f.stopped.add(value); return true;
  });
  await expect(f.stop()).rejects.toThrow('signal failed');
  expect(JSON.parse(readFileSync(join(f.root, 'signalled-children.json'), 'utf8'))).toMatchObject([{ pid: secondPid, session: 'second' }]);
  expect(() => readFileSync(join(f.root, 'stopped-children.json'))).toThrow();
});

it('refuses rather than treating an unknown discovery identity as gone', async () => {
  const f = await fixture();
  let time = 0;
  vi.spyOn(timers, 'setTimeout').mockImplementation(async ms => { time += Number(ms); });
  syncBuiltinESMExports();
  f.identity.mockImplementation(value => { if (value === pid) throw Error('ps timed out'); return null; });
  f.probe.mockResolvedValue({ kind: 'unknown' });
  await expect(f.stop()).rejects.toThrow('Cannot identify Pi');
  expect(f.kill).not.toHaveBeenCalled();
  expect(time).toBe(500);
});

it('refuses to change a terminal when the core identity changed', async () => {
  const f = await fixture({ coreId: 'other-core' });
  await expect(terminalKeep(f.socket, 'core-a', 't1', false)).rejects.toThrow('core-drift');
  expect(f.requests.map(row => row.method)).toEqual(['hello']);
});
