// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { describe, expect, it, vi, onTestFinished } from 'vitest';
import { collectMachineStatus, type MachineStatusPorts } from '../machines/status.js';
import * as cli from '../setup/cli.js';
import { runHerdrCli } from '../setup/cli.js';
import { mkdtempSync, mkdirSync, writeFileSync, utimesSync, rmSync, chmodSync, truncateSync } from 'node:fs';
import { join } from 'node:path';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { syncBuiltinESMExports } from 'node:module';
import { createServer, type Socket } from 'node:net';
import { processStartTime } from '../../../subagents/src/process-identity.js';

describe('machines CLI', () => {
  it('kills a timed-out child before the CLI exits', async () => {
    const root = mkdtempSync(join(process.cwd(), '.spider/scratch/machine-status-'));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const executable = join(root, 'ssh'); writeFileSync(executable, 'fixture'); chmodSync(executable, 0o755);
    let started!: () => void;
    const childStarted = new Promise<void>(resolve => { started = resolve; });
    const fakeChild = () => Object.assign(new EventEmitter(), { kill: vi.fn(() => true), unref: () => {}, stdout: new PassThrough(), stderr: new PassThrough() });
    const child = Object.assign(fakeChild(), { pid: 123456789 });
    const kill = process.kill;
    const groupKill = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => pid === -child.pid ? true : kill(pid, signal));
    const exec = vi.spyOn(childProcess, 'spawn').mockImplementation(((file: string, args: string[]) => {
      if (file === executable) { started(); return child; }
      const output = file === 'hc' && args[0] === 'machine' ? JSON.stringify({ machines: [row('slow.invalid')] }) : '';
      const completed = fakeChild();
      Promise.resolve().then(() => { completed.stdout.write(output); completed.emit('close', 0, null); });
      return completed;
    }) as unknown as typeof childProcess.spawn);
    syncBuiltinESMExports();
    const argv = process.argv; process.argv = ['node', '/fixture/cli.mjs', 'machines', '--json'];
    let output = ''; const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const uptime = vi.spyOn(process, 'uptime').mockReturnValue(3.5);
    const machines = cli.createMachineStatusPorts(root, { env: { PATH: root }, coreAvailable: async () => true });
    vi.doMock('../../../host/src/herdr/ports.js', () => ({ createProductionHerdrCliPorts: () => ({ machines, stdout: (text: string) => { output += text; }, stderr: () => {}, dispose: async () => {} }) }));
    vi.useFakeTimers();
    onTestFinished(() => { vi.useRealTimers(); process.argv = argv; uptime.mockRestore(); exit.mockRestore(); groupKill.mockRestore(); exec.mockRestore(); syncBuiltinESMExports(); vi.doUnmock('../../../host/src/herdr/ports.js'); });
    // The entry module performs work at import time; importing it is the CLI exit path under test.
    const command = import('../bin/cli.js');
    await childStarted;
    await vi.advanceTimersByTimeAsync(500);
    await command;
    expect(JSON.parse(output).machines[1].tunnel).toBe('unknown');
    const signalCall = process.platform === 'win32' ? child.kill : groupKill;
    expect(signalCall).toHaveBeenCalledWith(...(process.platform === 'win32' ? ['SIGKILL'] : [-child.pid, 'SIGKILL']));
    expect(exit).toHaveBeenCalledWith(0);
    const signalIndex = process.platform === 'win32' ? 0 : groupKill.mock.calls.findIndex(([pid, signal]) => pid === -child.pid && signal === 'SIGKILL');
    expect(signalCall.mock.invocationCallOrder[signalIndex]!).toBeLessThan(exit.mock.invocationCallOrder[0]!);
  });

  it('lists machines in help', async () => { let output = ''; await runHerdrCli(['--help'], { stdout: (text: string) => { output += text; } } as never); expect(output).toContain('machines --json'); });
  it('prints a version 1 status reply', async () => {
    let output = '';
    const ports = {
      request: async () => { throw new Error('not used'); },
      setupParts: async () => { throw new Error('not used'); },
      doctorParts: async () => { throw new Error('not used'); },
      stdout: (text: string) => { output += text; }, stderr: (_text: string) => {},
      machines: {
        runHc: async () => JSON.stringify({ machines: [] }),
        sshConfig: async (_target: string) => '',
        listeners: async (_ms: number) => (_host: string, _port: number) => false,
        localHerdrVersion: async (_ms: number) => null,
        readRoamConfig: async () => null,
        readRecordedReleases: async () => null,
        macBuild: async () => null,
        localName: () => 'local.invalid',
        now: () => 10_000,
      },
    };
    expect(await runHerdrCli(['machines', '--json'], ports)).toBe(0);
    expect(JSON.parse(output)).toMatchObject({ version: 1, machines: [{ name: 'local.invalid', local: true }], errors: [] });
  });
});

const digest = 'a'.repeat(64);
const older = 'b'.repeat(64);
const commit = 'c'.repeat(40);
function fixture(rows: unknown[] = []): MachineStatusPorts {
  return {
    runHc: async () => JSON.stringify({ machines: rows }),
    sshConfig: async (_target: string) => 'hostname example.invalid\nport 2222\n',
    listeners: async (_ms: number) => (_host: string, _port: number) => false,
    localHerdrVersion: async (_ms: number) => null,
    readRoamConfig: async () => null,
    readRecordedReleases: async () => null,
    macBuild: async () => null,
    localName: () => 'local.invalid', now: () => 10_000,
  };
}
function row(name: string, extra: Record<string, unknown> = {}) {
  return { name, target: name, state: 'connected', version: '0.1.18', via: false, ...extra };
}

describe('machine status', () => {
  it('reports connection, reason, version and state age', async () => {
    const reply = await collectMachineStatus(fixture([
      row('one.invalid', { since_ms: 9000 }),
      row('two.invalid', { state: 'unreachable', why: 'connection refused', since_ms: 7000 }),
    ]));
    expect(reply.machines.slice(1)).toMatchObject([
      { name: 'one.invalid', state: 'connected', sinceMs: 1000, herdrVersion: '0.1.18' },
      { name: 'two.invalid', state: 'unreachable', reason: 'connection refused', sinceMs: 3000 },
    ]);
  });

  it('classifies loopback, direct, via and unresolved tunnels', async () => {
    const p = fixture(['up', 'down', 'direct', 'via', 'missing'].map(name => row(`${name}.invalid`, name === 'via' ? { via: true } : {})));
    p.sshConfig = async (target: string) => {
      if (target === 'missing.invalid') throw new Error('bad config');
      if (target === 'up.invalid') return 'hostname 127.0.0.1\nport 1234\n';
      if (target === 'down.invalid') return 'hostname ::1\nport 2345\n';
      return 'hostname example.invalid\nport 22\n';
    };
    const listeners = vi.fn(async (_ms: number) => (host: string, port: number) => host === '127.0.0.1' && port === 1234); p.listeners = listeners;
    expect((await collectMachineStatus(p)).machines.slice(1).map(m => m.tunnel)).toEqual(['up', 'down', 'direct', 'via', 'unknown']);
    expect(listeners).toHaveBeenCalledTimes(1);
  });

  it('uses a connected report when the listener snapshot is unavailable', async () => {
    const p = fixture([row('one.invalid')]);
    p.sshConfig = async () => 'hostname localhost\nport 2200\n';
    p.listeners = async () => null;
    expect((await collectMachineStatus(p)).machines[1]?.tunnel).toBe('up');
  });

  it('uses a matching refusal when the listener snapshot is unavailable', async () => {
    const p = fixture([row('one.invalid', { state: 'unreachable', why: ['ssh:', 'connect to host localhost port 2200: Connection refused'].join(' ') })]);
    p.sshConfig = async () => 'hostname localhost\nport 2200\n';
    p.listeners = async () => { throw new Error('unavailable'); };
    expect((await collectMachineStatus(p)).machines[1]?.tunnel).toBe('down');
  });

  it('does not infer a tunnel state from an unrelated failure', async () => {
    const p = fixture([
      row('port.invalid', { state: 'unreachable', why: ['ssh:', 'connect to host localhost port 2201: Connection refused'].join(' ') }),
      row('host.invalid', { state: 'unreachable', why: ['ssh:', 'connect to host 127.0.0.1 port 2200: Connection refused'].join(' ') }),
      row('reason.invalid', { state: 'unreachable', why: 'Permission denied' }),
    ]);
    p.sshConfig = async () => 'hostname localhost\nport 2200\n';
    p.listeners = async () => { throw new Error('unavailable'); };
    expect((await collectMachineStatus(p)).machines.slice(1).map(m => m.tunnel)).toEqual(['unknown', 'unknown', 'unknown']);
  });

  it('prefers a valid listener snapshot over the connection report', async () => {
    const p = fixture([
      row('connected.invalid'),
      row('refused.invalid', { state: 'unreachable', why: ['ssh:', 'connect to host localhost port 2200: Connection refused'].join(' ') }),
    ]);
    p.sshConfig = async () => 'hostname localhost\nport 2200\n';
    p.listeners = async () => (_host, _port, _family) => false;
    expect((await collectMachineStatus(p)).machines.slice(1).map(m => m.tunnel)).toEqual(['down', 'down']);
    p.listeners = async () => (_host, _port, _family) => true;
    expect((await collectMachineStatus(p)).machines.slice(1).map(m => m.tunnel)).toEqual(['up', 'up']);
  });

  it('spends only the budget left after startup', async () => {
    vi.useFakeTimers(); onTestFinished(() => { vi.useRealTimers(); });
    const p = fixture([row('slow.invalid')]) as MachineStatusPorts & { deadline: number };
    p.now = () => Date.now(); p.deadline = Date.now() + 500;
    const ssh = vi.fn((_target: string, _ms: number) => new Promise<string>(() => {})); p.sshConfig = ssh;
    const pending = collectMachineStatus(p);
    await vi.advanceTimersByTimeAsync(0);
    expect(ssh).toHaveBeenCalledWith('slow.invalid', 500);
    await vi.advanceTimersByTimeAsync(500);
    expect((await pending).machines[1]?.tunnel).toBe('unknown');
  });

  it('uses the remaining four second budget for a hanging ssh lookup', async () => {
    vi.useFakeTimers(); onTestFinished(() => { vi.useRealTimers(); });
    const p = fixture([row('slow.invalid')]); p.now = () => Date.now();
    p.runHc = async (ms: number) => { expect(ms).toBe(3000); await new Promise<void>((resolve: () => void) => setTimeout(resolve, 2900)); return JSON.stringify({ machines: [row('slow.invalid')] }); };
    const ssh = vi.fn((_target: string, _ms: number) => new Promise<string>(() => {})); p.sshConfig = ssh;
    const pending = collectMachineStatus(p);
    await vi.advanceTimersByTimeAsync(2900);
    expect(ssh).toHaveBeenCalledWith('slow.invalid', 1100);
    await vi.advanceTimersByTimeAsync(1100);
    expect((await pending).machines[1]?.tunnel).toBe('unknown');
  });

  it('skips temporary machines and gives non-connected states a reason', async () => {
    const p = fixture([row('tmp.invalid', { temporary: true }), row('login.invalid', { state: 'needs_login' }), row('update.invalid', { state: 'needs_update', why: 'upgrade' })]);
    expect((await collectMachineStatus(p)).machines.slice(1)).toMatchObject([
      { name: 'login.invalid', state: 'unreachable', reason: 'needs_login' },
      { name: 'update.invalid', state: 'unreachable', reason: 'upgrade' },
    ]);
  });

  it('drops leading-dash targets without invoking ssh', async () => {
    const p = fixture([row('bad.invalid', { target: '-oProxyCommand=x' })]);
    const ssh = vi.fn(async (_target: string, _ms: number) => ''); p.sshConfig = ssh;
    expect((await collectMachineStatus(p)).machines).toHaveLength(1);
    expect(ssh).not.toHaveBeenCalled();
  });

  it('leaves the local build neutral and groups peers when releases are unrecorded', async () => {
    const p = fixture([row('one.invalid'), row('two.invalid')]);
    p.macBuild = async () => ({ sha: commit });
    p.readRoamConfig = async () => ({ peers: [{ alias: 'one.invalid', cli: `/fixture/spider-releases/${digest}/cli` }, { alias: 'two.invalid', cli: `/fixture/spider-releases/${older}/cli` }] });
    const reply = await collectMachineStatus(p);
    expect(reply.machines[0]?.release).toEqual({ id: 'ccccccc', label: 'ccccccccc', newest: null });
    expect(reply.releases).toEqual([{ id: 'aaaaaaa', label: 'aaaaaaa', newest: null, count: 1 }, { id: 'bbbbbbb', label: 'bbbbbbb', newest: null, count: 1 }]);
  });

  it('adds a linked local-only release without changing peer counts', async () => {
    const p = fixture([row('one.invalid'), row('two.invalid')]);
    p.macBuild = async () => ({ sha: commit });
    p.readRecordedReleases = async () => ({ [digest]: { commit, builtAt: '2026-01-02T00:00:00Z' } });
    p.readRoamConfig = async () => ({ peers: [{ alias: 'one.invalid', cli: `/fixture/spider-releases/${older}/cli` }, { alias: 'two.invalid', cli: `/fixture/spider-releases/${older}/cli` }] });
    const reply = await collectMachineStatus(p);
    expect(reply.releases).toEqual([
      { id: 'bbbbbbb', label: 'bbbbbbb', newest: false, count: 2 },
      { id: 'aaaaaaa', label: 'ccccccccc', newest: true, count: 1 },
    ]);
  });

  it('links and labels a release recorded with a short build commit', async () => {
    const p = fixture([row('one.invalid')]);
    p.macBuild = async () => ({ sha: 'cccccccc' });
    p.readRecordedReleases = async () => ({ [digest]: { commit: 'ccccccccc', builtAt: '2026-01-02T00:00:00Z' } });
    p.readRoamConfig = async () => ({ peers: [{ alias: 'one.invalid', cli: `/fixture/spider-releases/${digest}/cli` }] });
    const reply = await collectMachineStatus(p);
    expect(reply.machines[0]?.release).toEqual({ id: 'aaaaaaa', label: 'ccccccccc', newest: true });
    expect(reply.releases).toEqual([{ id: 'aaaaaaa', label: 'ccccccccc', newest: true, count: 1 }]);
  });

  it('does not mark releases older without recorded build times', async () => {
    const p = fixture([row('one.invalid'), row('two.invalid')]);
    p.readRoamConfig = async () => ({ peers: [{ alias: 'one.invalid', cli: `/fixture/spider-releases/${digest}/cli` }, { alias: 'two.invalid', cli: `/fixture/spider-releases/${older}/cli` }] });
    expect((await collectMachineStatus(p)).releases.map(r => r.newest)).toEqual([null, null]);
  });

  it('selects the newest recorded build among releases machines run', async () => {
    const p = fixture([row('one.invalid'), row('two.invalid')]);
    p.readRoamConfig = async () => ({ peers: [{ alias: 'one.invalid', cli: `/fixture/spider-releases/${digest}/cli` }, { alias: 'two.invalid', cli: `/fixture/spider-releases/${older}/cli` }] });
    p.readRecordedReleases = async () => ({
      [digest]: { commit, builtAt: '2026-01-02T00:00:00Z' },
      [older]: { commit: 'd'.repeat(40), builtAt: '2026-01-01T00:00:00Z' },
      ['e'.repeat(64)]: { commit: 'f'.repeat(40), builtAt: '2026-01-03T00:00:00Z' },
    });
    expect((await collectMachineStatus(p)).releases.map(r => [r.label, r.newest])).toEqual([['ccccccccc', true], ['ddddddddd', false]]);
  });

  it('includes the local Herdr version if available', async () => {
    const p = fixture(); p.localHerdrVersion = async (_ms: number) => '1.2.3';
    expect((await collectMachineStatus(p)).machines[0]?.herdrVersion).toBe('1.2.3');
  });

  it('groups releases, marks the newest and uses recorded commit labels', async () => {
    const p = fixture([row('one.invalid'), row('two.invalid'), row('three.invalid')]);
    p.readRoamConfig = async () => ({ peers: [
      { alias: 'one.invalid', cli: `/fixture/spider-releases/${digest}/cli` },
      { alias: 'two.invalid', cli: `/fixture/spider-releases/${digest}/cli` },
      { alias: 'three.invalid', cli: `/fixture/spider-releases/${older}/cli` },
    ] });
    p.readRecordedReleases = async () => ({ [digest]: { commit, builtAt: '2026-01-02T00:00:00Z' } });
    p.macBuild = async () => ({ sha: commit });
    const reply = await collectMachineStatus(p);
    expect(reply.machines[0]).toMatchObject({ name: 'local.invalid', local: true, release: { label: 'ccccccccc' } });
    expect(reply.machines.slice(1).map(m => m.release)).toEqual([
      { id: 'aaaaaaa', label: 'ccccccccc', newest: true },
      { id: 'aaaaaaa', label: 'ccccccccc', newest: true },
      { id: 'bbbbbbb', label: 'bbbbbbb', newest: false },
    ]);
    expect(reply.machines[0]?.release).toEqual({ id: 'aaaaaaa', label: 'ccccccccc', newest: true });
    expect(reply.releases).toEqual([
      { id: 'aaaaaaa', label: 'ccccccccc', count: 2, newest: true },
      { id: 'bbbbbbb', label: 'bbbbbbb', count: 1, newest: false },
    ]);
  });

  it('includes peers missing from Herdr and tolerates missing roaming config', async () => {
    const p = fixture([row('one.invalid')]);
    expect((await collectMachineStatus(p)).machines[1]).toMatchObject({ name: 'one.invalid', release: null });
    p.readRoamConfig = async () => ({ peers: [{ alias: 'extra.invalid', cli: '/fixture/cli' }] });
    expect((await collectMachineStatus(p)).machines[2]).toMatchObject({ name: 'extra.invalid', state: 'unknown', reason: 'not added to Herdr' });
  });

  it('keeps command-based machines without interpreting their command as an ssh target', async () => {
    const p = fixture([row('via.invalid', { target: 'fixture command --flag', via: true })]);
    p.sshConfig = async (_target: string) => { throw new Error('must not resolve'); };
    expect((await collectMachineStatus(p)).machines[1]).toMatchObject({ name: 'via.invalid', tunnel: 'via' });
  });

  it('accepts abbreviated build SHAs', async () => {
    const p = fixture(); p.macBuild = async () => ({ sha: '123abcd' });
    expect((await collectMachineStatus(p)).machines[0]?.release).toMatchObject({ id: '123abcd', label: '123abcd' });
  });

  it('reports malformed peers independently when the list is not full', async () => {
    const p = fixture(); p.readRoamConfig = async () => ({ peers: [null, { alias: 5 }] });
    const reply = await collectMachineStatus(p);
    expect(reply.machines).toHaveLength(1);
    expect(reply.errors).toHaveLength(2);
  });

  it('returns one error and no rows when hc fails', async () => {
    const p = fixture(); p.runHc = async () => { throw new Error('hc unavailable'); };
    const reply = await collectMachineStatus(p);
    expect(reply.machines).toEqual([]);
    expect(reply.errors).toHaveLength(1);
  });

  it('drops malformed machine and config entries and bounds output', async () => {
    const p = fixture([row('ok.invalid', { why: 'x'.repeat(300) }), null, { name: 7 }, ...Array.from({ length: 70 }, (_: unknown, i: number) => row(`box${i}.invalid`))]);
    p.readRoamConfig = async () => ({ peers: [null, { alias: 2 }, { alias: 'extra.invalid', cli: '/fixture/cli' }] });
    const reply = await collectMachineStatus(p);
    expect(reply.machines.length).toBeLessThanOrEqual(64);
    expect(reply.machines[1]?.reason?.length).toBeLessThanOrEqual(200);
    expect(reply.errors.length).toBeGreaterThan(0);
    expect(reply.errors.every(error => error.length <= 200)).toBe(true);
    expect(reply.machines.some(m => m.name === 'undefined')).toBe(false);
  });
});

type RunFile = (file: string, args: readonly string[], timeout: number) => Promise<string>;
type Factory = (root: string, options: { runFile: RunFile; coreAvailable: () => Promise<boolean>; env?: NodeJS.ProcessEnv }) => MachineStatusPorts;
const factory = () => (cli as unknown as { createMachineStatusPorts: Factory }).createMachineStatusPorts;

describe('local machine status ports', () => {
  it.each(['timeout', 'dispose'])('kills a helper grandchild on %s', async mode => {
    const root = mkdtempSync(join(process.cwd(), '.spider/scratch/machine-status-'));
    const socketPath = join(root, 'ready.sock');
    const server = createServer();
    let socket: Socket | undefined, grandchild = 0;
    const p = cli.createMachineStatusPorts(root, { env: { PATH: root } });
    onTestFinished(async () => {
      p.dispose?.();
      if (grandchild) { try { process.kill(grandchild, 'SIGKILL'); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; } }
      socket?.destroy();
      await new Promise<void>(resolve => server.close(() => resolve()));
      vi.useRealTimers(); rmSync(root, { recursive: true, force: true });
    });
    await new Promise<void>(resolve => server.listen(socketPath, resolve));
    let closed!: Promise<void>;
    const ready = new Promise<number>(resolve => server.once('connection', connection => {
      socket = connection;
      closed = new Promise<void>(done => connection.once('close', done));
      let text = '';
      connection.on('data', data => { text += data.toString(); const end = text.indexOf('\n'); if (end !== -1) resolve(Number(text.slice(0, end))); });
    }));
    const script = join(root, 'helper.cjs');
    const grandchildScript = `const s = require('node:net').connect(${JSON.stringify(socketPath)}, () => s.write(String(process.pid) + '\\n'));`;
    writeFileSync(script, `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(grandchildScript)}], { stdio: 'ignore' }); setInterval(() => {}, 1000);`);
    const executable = join(root, 'ssh');
    writeFileSync(executable, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)}\n`); chmodSync(executable, 0o755);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const pending = p.sshConfig('fixture.invalid', 500);
    const rejected = expect(pending).rejects.toThrow();
    grandchild = await ready;
    if (mode === 'timeout') await vi.advanceTimersByTimeAsync(500); else p.dispose?.();
    await rejected;
    await closed;
    vi.useRealTimers();
    // Socket closure can precede PID reaping; wait for the OS state, not elapsed time.
    await vi.waitFor(() => expect(() => process.kill(grandchild, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' })), { interval: 25, timeout: 10000 });
    grandchild = 0;
  });

  it('skips the guarded ssh directories and reports a missing executable once', async () => {
    const root = mkdtempSync(join(process.cwd(), '.spider/scratch/machine-status-'));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const guard = join(root, 'herdr', 'ssh', 'bin', 'fixture');
    const external = join(root, 'bin'); mkdirSync(guard, { recursive: true }); mkdirSync(external);
    for (const dir of [guard, external]) { const file = join(dir, 'ssh'); writeFileSync(file, 'fixture'); chmodSync(file, 0o755); }
    const calls: string[] = [];
    const runFile: RunFile = async (file, args) => {
      calls.push(file);
      if (file === 'hc' && args[0] === 'machine') return JSON.stringify({ machines: [row('one.invalid'), row('two.invalid')] });
      if (file === join(external, 'ssh')) return 'hostname example.invalid\nport 22\n';
      return '';
    };
    const options = { coreAvailable: async () => true, runFile, env: { PATH: `${guard}:${external}` } };
    const result = await collectMachineStatus(factory()(root, options));
    expect(result.machines.slice(1).map(m => m.tunnel)).toEqual(['direct', 'direct']);
    expect(calls.filter(file => file === join(guard, 'ssh') || file === join(external, 'ssh'))).toEqual([join(external, 'ssh'), join(external, 'ssh')]);
    calls.length = 0;
    const missing = await collectMachineStatus(factory()(root, { ...options, env: { PATH: guard } }));
    expect(missing.machines.slice(1).map(m => m.tunnel)).toEqual(['unknown', 'unknown']);
    expect(missing.errors).toEqual(['SSH executable unavailable']);
    expect(calls.filter(file => file === join(guard, 'ssh') || file === join(external, 'ssh'))).toEqual([]);
  });

  it('does not invoke hc when the core is stopped', async () => {
    const calls: string[] = [];
    const p = factory()('/fixture', { coreAvailable: async () => false, runFile: async (file: string, _args: readonly string[], _timeout: number) => { calls.push(file); return ''; } });
    const reply = await collectMachineStatus(p);
    expect(calls).toEqual([]);
    expect(reply).toMatchObject({ machines: [], errors: ['Herdr core is not running'] });
  });

  it('invokes only the expected read commands when the core is running', async () => {
    vi.useFakeTimers(); onTestFinished(() => { vi.useRealTimers(); });
    const root = mkdtempSync(join(process.cwd(), '.spider/scratch/machine-status-'));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const executable = join(root, 'ssh'); writeFileSync(executable, 'fixture'); chmodSync(executable, 0o755);
    const calls: { file: string; args: readonly string[]; timeout: number }[] = [];
    const p = factory()(root, { env: { PATH: root }, coreAvailable: async () => true, runFile: async (file: string, args: readonly string[], timeout: number) => {
      calls.push({ file, args, timeout });
      return file === 'hc' ? '{"machines":[]}' : 'hostname example.invalid\n';
    } });
    await p.runHc(2500); await p.sshConfig('box.invalid', 1200);
    expect(calls).toEqual([
      { file: 'hc', args: ['machine', 'ls', '--json'], timeout: 2500 },
      { file: executable, args: ['-G', '--', 'box.invalid'], timeout: 1200 },
    ]);
  });

  it.each(['', '   \n', 'unexpected output\n'])('rejects unavailable netstat output %j', async output => {
    const p = factory()('/fixture', { coreAvailable: async () => true, runFile: async () => output });
    expect(await p.listeners(1000)).toBeNull();
  });

  it('uses the Herdr report when the real listener adapter receives empty output', async () => {
    const root = mkdtempSync(join(process.cwd(), '.spider/scratch/machine-status-'));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const ssh = join(root, 'ssh'); writeFileSync(ssh, 'fixture'); chmodSync(ssh, 0o755);
    const p = factory()(root, { env: { PATH: root }, coreAvailable: async () => true, runFile: async (file, args) => {
      if (file === 'hc' && args[0] === 'machine') return JSON.stringify({ machines: [row('one.invalid')] });
      if (file === ssh) return 'hostname localhost\nport 2200\n';
      return '';
    } });
    expect((await collectMachineStatus(p)).machines[1]?.tunnel).toBe('up');
  });

  it('accepts a netstat header without TCP rows as an empty snapshot', async () => {
    const p = factory()('/fixture', { coreAvailable: async () => true, runFile: async () => 'Active Internet connections\nProto Recv-Q Send-Q Local Address Foreign Address State\n' });
    const listening = await p.listeners(1000);
    expect(listening?.('localhost', 2200, 'any')).toBe(false);
  });

  it('reads one netstat snapshot and guards non-loopback hosts', async () => {
    const calls: { file: string; args: readonly string[]; timeout: number }[] = [];
    const p = factory()('/fixture', { coreAvailable: async () => true, runFile: async (file: string, args: readonly string[], timeout: number) => {
      calls.push({ file, args, timeout }); return 'tcp4 0 0 127.0.0.1.1234 *.* LISTEN\ntcp6 0 0 ::1.2345 *.* LISTEN\ntcp 0 0 0.0.0.0:3456 0.0.0.0:* LISTEN\ntcp 0 0 127.0.0.1:4567 0.0.0.0:* LISTEN\ntcp6 0 0 *.5678 *.* LISTEN\ntcp 0 0 127.0.0.1.6789 *.* ESTABLISHED\n';
    } });
    const listening = await p.listeners(1000);
    if (!listening) throw new Error('expected a listener snapshot');
    expect([listening('localhost', 1234, 'any'), listening('::1', 2345, 'any'), listening('127.0.0.1', 4567, 'any'), listening('::1', 5678, 'any'), listening('127.0.0.1', 6789, 'any'), listening('192.0.2.1', 1234, 'any')]).toEqual([true, true, true, true, false, false]);
    expect(calls).toEqual([{ file: 'netstat', args: ['-an', '-p', 'tcp'], timeout: 1000 }]);
  });

  it('respects ssh address families for localhost listeners', async () => {
    const root = mkdtempSync(join(process.cwd(), '.spider/scratch/machine-status-'));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const ssh = join(root, 'ssh'); writeFileSync(ssh, 'fixture'); chmodSync(ssh, 0o755);
    const configs: Record<string, string> = {
      'v6.invalid': 'hostname localhost\nport 1201\naddressfamily any\n',
      'v6only.invalid': 'hostname localhost\nport 1201\naddressfamily inet6\n',
      'v4only.invalid': 'hostname localhost\nport 1201\naddressfamily inet\n',
      'wild6.invalid': 'hostname localhost\nport 1202\naddressfamily inet6\n',
      'wild4.invalid': 'hostname localhost\nport 1202\naddressfamily inet\n',
      'wildany.invalid': 'hostname localhost\nport 1202\naddressfamily any\n',
      'v4.invalid': 'hostname localhost\nport 1203\naddressfamily inet\n',
      'v4no6.invalid': 'hostname localhost\nport 1203\naddressfamily inet6\n',
      'wildv4.invalid': 'hostname localhost\nport 1204\naddressfamily inet\n',
      'wildv4no6.invalid': 'hostname localhost\nport 1204\naddressfamily inet6\n',
      'default.invalid': 'hostname localhost\nport 1201\n',
      'explicit.invalid': 'hostname ::1\nport 1201\naddressfamily inet\n',
    };
    const p = factory()(root, { env: { PATH: root }, coreAvailable: async () => true, runFile: async (file, args) => {
      if (file === 'hc' && args[0] === 'machine') return JSON.stringify({ machines: Object.keys(configs).map(name => row(name)) });
      if (file === ssh) return configs[args[2]!]!;
      if (file === 'netstat') return 'tcp6 0 0 ::1.1201 *.* LISTEN\ntcp6 0 0 *.1202 *.* LISTEN\ntcp4 0 0 127.0.0.1.1203 *.* LISTEN\ntcp4 0 0 *.1204 *.* LISTEN\n';
      return '{}';
    } });
    expect((await collectMachineStatus(p)).machines.slice(1).map(m => m.tunnel)).toEqual(['up', 'up', 'down', 'up', 'down', 'up', 'up', 'down', 'up', 'down', 'up', 'down']);
  });

  it('treats an unrelated failure without a listener snapshot as unknown', async () => {
    const p = fixture([row('one.invalid', { state: 'unreachable', why: 'Permission denied' })]);
    p.sshConfig = async (_target: string, _ms: number) => 'hostname localhost\nport 1234\n';
    p.listeners = async (_ms: number) => { throw new Error('unavailable'); };
    expect((await collectMachineStatus(p)).machines[1]?.tunnel).toBe('unknown');
  });

  it('uses the same core preflight for the local version command', async () => {
    const calls: string[] = [];
    const p = factory()('/fixture', { coreAvailable: async () => true, runFile: async (file: string, args: readonly string[], _timeout: number) => { calls.push(`${file} ${args.join(' ')}`); return '{"version":"1.2.3"}'; } });
    expect(await p.localHerdrVersion(900)).toBe('1.2.3');
    expect(calls).toEqual(['hc server status --json']);
    const stopped = factory()('/fixture', { coreAvailable: async () => false, runFile: async (_file: string, _args: readonly string[], _timeout: number) => { throw new Error('must not run'); } });
    await expect(stopped.localHerdrVersion(900)).rejects.toThrow();
  });

  it('finds the newest valid build behind newer child and invalid records', async () => {
    const root = mkdtempSync(join(process.cwd(), '.spider/scratch/machine-status-'));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const directory = join(root, 'herdr', 'processes'); mkdirSync(directory, { recursive: true });
    for (const [name, value, time] of [
      ['old.json', { pid: process.pid, build: { sha: 'abcdef1' } }, 10],
      ['valid.json', { pid: process.pid, build: { sha: '123abcd' } }, 20],
      ['invalid.json', { build: { sha: 'not-hex' } }, 30],
      ['child.json', { kind: 'child' }, 40],
    ] as const) {
      const file = join(directory, name); writeFileSync(file, JSON.stringify(value)); utimesSync(file, time, time);
    }
    const oversized = join(directory, 'oversized.json'); writeFileSync(oversized, ''); truncateSync(oversized, 1024 * 1024 + 1); utimesSync(oversized, 50, 50);
    const p = factory()(root, { coreAvailable: async () => true, runFile: async () => '' });
    expect(await p.macBuild()).toEqual({ sha: '123abcd' });
  });

  it('ignores dead and reused process records and falls back to the newest live build', async () => {
    const root = mkdtempSync(join(process.cwd(), '.spider/scratch/machine-status-'));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const directory = join(root, 'herdr', 'processes'); mkdirSync(directory, { recursive: true });
    const identity = processStartTime(process.pid);
    expect(identity).toBeTruthy();
    const write = (name: string, value: unknown, time: number) => { const file = join(directory, name); writeFileSync(file, JSON.stringify(value)); utimesSync(file, time, time); };
    write('live.json', { pid: process.pid, startIdentity: identity, build: { sha: '123abcd' } }, 10);
    write('reused.json', { pid: process.pid, startIdentity: 'posix:wrong', build: { sha: 'abcdef1' } }, 20);
    write('dead.json', { pid: 2147483647, build: { sha: 'fedcba1' } }, 30);
    const p = factory()(root, { coreAvailable: async () => true, runFile: async () => '' });
    expect(await p.macBuild()).toEqual({ sha: '123abcd' });
    rmSync(join(directory, 'live.json'));
    expect(await p.macBuild()).toBeNull();
  });

  it('accepts a process when the liveness probe returns EPERM', async () => {
    const root = mkdtempSync(join(process.cwd(), '.spider/scratch/machine-status-'));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const directory = join(root, 'herdr', 'processes'); mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, 'live.json'), JSON.stringify({ pid: 2147483646, build: { sha: '123abcd' } }));
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => { throw Object.assign(new Error('permission denied'), { code: 'EPERM' }); });
    onTestFinished(() => kill.mockRestore());
    const p = factory()(root, { coreAvailable: async () => true, runFile: async () => '' });
    expect(await p.macBuild()).toEqual({ sha: '123abcd' });
  });

  it('reads recorded release commit and build time without changing them', async () => {
    const root = mkdtempSync(join(process.cwd(), '.spider/scratch/machine-status-'));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    mkdirSync(join(root, 'roam'), { recursive: true });
    writeFileSync(join(root, 'roam', 'releases.json'), JSON.stringify({ version: 1, releases: { [digest]: { commit, builtAt: '2026-01-01T00:00:00Z', recordedAt: '2026-01-01T00:00:00Z' } } }));
    const p = factory()(root, { coreAvailable: async () => true, runFile: async () => '' });
    expect(await p.readRecordedReleases()).toEqual({ [digest]: { commit, builtAt: '2026-01-01T00:00:00Z' } });
  });

  it('accepts a recorded short build commit and rejects one under seven characters', async () => {
    const root = mkdtempSync(join(process.cwd(), '.spider/scratch/machine-status-'));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    mkdirSync(join(root, 'roam'), { recursive: true });
    const other = 'b'.repeat(64), at = '2026-01-01T00:00:00Z';
    writeFileSync(join(root, 'roam', 'releases.json'), JSON.stringify({ version: 1, releases: { [digest]: { commit: '123abcdef', builtAt: at, recordedAt: at }, [other]: { commit: '123abc', builtAt: at, recordedAt: at } } }));
    const p = factory()(root, { coreAvailable: async () => true, runFile: async () => '' });
    expect(await p.readRecordedReleases()).toEqual({ [digest]: { commit: '123abcdef', builtAt: at } });
  });
});
