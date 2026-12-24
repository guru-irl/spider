// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { testTmpDir } from '@spider/intercom/test-support';
import { createArgvClient } from '../client/argv-client.js';
import { invokeBytes } from '../client/bytes.js';
import * as argvClient from '../client/argv-client.js';
import * as coreClient from '../client/hc.js';
import * as liveness from '../client/liveness.js';
import { createTransport } from '../../../roam/src/transport.js';
import { retryBoxStep } from '../../../roam/src/deploy-min-owner.js';
import { waitDetached } from '../../../roam/src/deploy-min-site.js';

vi.mock('node:child_process', async original => {
  const actual = await original<typeof import('node:child_process')>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});
afterEach(() => { vi.restoreAllMocks(); vi.mocked(spawn).mockReset(); });

function client(binary = 'fixture-hc') {
  vi.spyOn(liveness, 'requireCoreAvailable').mockResolvedValue();
  return createArgvClient({ binary, env: { HC_SOCKET: resolve(testTmpDir(), `handoff-${randomUUID()}.sock`), HC_SESSION: 'handoff-test' } });
}

function replyFromHc(reply: (argv: readonly string[], stdout: PassThrough, stderr: PassThrough) => Promise<number>) {
  vi.mocked(spawn).mockImplementation(((_binary: string, argv: string[]) => {
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), pid: undefined });
    queueMicrotask(() => {
      void reply(argv, child.stdout, child.stderr).then(code => child.emit('close', code, null), error => {
        child.stderr.write(String(error));
        child.emit('close', 1, null);
      });
    });
    return child;
  }) as unknown as typeof spawn);
}

it('reattaches to the same detached step after the hc exec limit expires', async () => {
  const files = new Map<string, string>();
  let calls = 0, launches = 0;
  replyFromHc(async (argv, stdout, stderr) => {
    const token = argv.at(-1);
    const paths = { done: `${token}.done`, busy: `${token}.pid`, failed: `${token}.failed` };
    const timedOut = Error('fixture waiter timed out');
    calls++;
    try {
      await waitDetached(paths, () => { launches++; files.set(paths.busy, '42'); }, {
        exists: path => files.has(path), read: path => files.get(path)!, alive: () => true,
        now: () => 0, pause: async () => {
          if (calls === 1) throw timedOut;
          files.set(paths.done, '');
        },
      });
    } catch (error) {
      if (error !== timedOut) throw error;
      stderr.write('[hc] timed out after 1059 ms: ended\n');
      return 124;
    }
    stdout.write('ok');
    return 0;
  });
  const argv = ['fixture-step', 'same-token'];
  const hc = client();
  await expect(retryBoxStep(() => hc.exec('box.invalid', argv, { timeoutMs: 2000, maxBytes: 16 }), async () => {}))
    .resolves.toEqual(Buffer.from('ok'));
  expect([calls, launches]).toEqual([2, 1]);
});

it('surfaces cli-timeout when both calls reach the hc exec limit', async () => {
  replyFromHc(async (_argv, _stdout, stderr) => { stderr.write('[hc] timed out after 1059 ms: ended'); return 124; });
  const hc = client();
  await expect(retryBoxStep(() => hc.exec('box.invalid', ['fixture-step'], { timeoutMs: 2000, maxBytes: 16 }), async () => {}))
    .rejects.toMatchObject({ code: 'cli-timeout' });
  expect(spawn).toHaveBeenCalledTimes(2);
});

it.each([[124, 'program failed'], [1, '[hc] timed out after 1059 ms: ended'],
  [124, 'program: [hc] timed out after 1059 ms: ended']] as const)('does not retry exit %s with stderr %s', async (code, text) => {
  replyFromHc(async (_argv, _stdout, stderr) => { stderr.write(text); return code; });
  const hc = client();
  await expect(retryBoxStep(() => hc.exec('box.invalid', ['fixture-step'], { timeoutMs: 2000, maxBytes: 16 }), async () => {}))
    .rejects.toMatchObject({ code: 'cli-exit', details: { exitCode: code } });
  expect(spawn).toHaveBeenCalledOnce();
});

it('does not report handoff when spawn fails after input preparation', async () => {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), pid: undefined,
    kill: vi.fn(() => { queueMicrotask(() => child.emit('close', null, null)); return true; }),
  });
  onTestFinished(() => { child.stdin.destroy(); child.emit('close', null, null); });
  let started!: () => void;
  const spawning = new Promise<void>(resolveStarted => { started = resolveStarted; });
  vi.mocked(spawn).mockImplementationOnce((() => { started(); return child; }) as unknown as typeof spawn);
  const events: string[] = [];
  const pending = client().exec('box.invalid', ['/fixture/node'], {
    timeoutMs: 5000, maxBytes: 16,
    stdinForTimeout: () => { events.push('prepared'); return Buffer.from('request'); },
    onStdinHandoff: () => { events.push('handoff'); },
  }).catch(error => error);
  await spawning;
  expect(events).toEqual(['prepared']);
  child.emit('error', Object.assign(new Error('spawn failed'), { code: 'ENOENT' }));
  expect(await pending).toMatchObject({ code: 'missing-hc' });
  expect(events).toEqual(['prepared']);
}, 10_000);

it('does not report handoff for a real missing executable', async () => {
  vi.mocked(spawn).mockReset(); // The mock's default is the real spawn implementation.
  const controller = new AbortController();
  onTestFinished(() => { controller.abort(); });
  const events: string[] = [];
  const binary = resolve(testTmpDir(), `missing-hc-${randomUUID()}`);
  const result = await client(binary).exec('box.invalid', ['/fixture/node'], {
    timeoutMs: 5000, maxBytes: 16, signal: controller.signal,
    stdinForTimeout: () => { events.push('prepared'); return Buffer.from('request'); },
    onStdinHandoff: () => { events.push('handoff'); },
  }).catch(error => error);
  expect(result).toMatchObject({ code: 'missing-hc' });
  expect(events).toEqual(['prepared']);
}, 10_000);

it('reports handoff after both spawn and complete stdin, before a later failure', async () => {
  let writeDone!: () => void;
  const stdin = new Writable({ write(_bytes, _encoding, done) { writeDone = () => done(); } });
  const child = Object.assign(new EventEmitter(), {
    stdin, stdout: new PassThrough(), stderr: new PassThrough(), pid: 12345,
    kill: vi.fn(() => { queueMicrotask(() => child.emit('close', null, null)); return true; }),
  });
  onTestFinished(() => { child.stdin.destroy(); child.emit('close', null, null); });
  let started!: () => void;
  const spawning = new Promise<void>(resolveStarted => { started = resolveStarted; });
  vi.mocked(spawn).mockImplementationOnce((() => { started(); return child; }) as unknown as typeof spawn);
  const events: string[] = [];
  const pending = client().exec('box.invalid', ['/fixture/node'], {
    timeoutMs: 5000, maxBytes: 16,
    stdinForTimeout: () => { events.push('prepared'); return Buffer.from('request'); },
    onStdinHandoff: () => { events.push('handoff'); },
  }).catch(error => error);
  await spawning;
  expect(events).toEqual(['prepared']);
  child.emit('spawn');
  expect(events).toEqual(['prepared']);
  const finished = once(stdin, 'finish');
  writeDone();
  await finished;
  expect(events).toEqual(['prepared', 'handoff']);
  child.emit('close', 1, null);
  expect(await pending).toMatchObject({ code: 'cli-exit' });
  expect(events).toEqual(['prepared', 'handoff']);
}, 10_000);

it('reports completed stdin before a real child exits unsuccessfully', async () => {
  vi.mocked(spawn).mockReset();
  const controller = new AbortController();
  onTestFinished(() => { controller.abort(); });
  const handoff = vi.fn();
  const program = "process.stdin.resume(); process.stdin.on('end', () => { process.exitCode = 1; });";
  const result = await invokeBytes(process.execPath, ['-e', program], process.env, {
    timeoutMs: 5000, maxBytes: 16, stdin: Buffer.from('request'), signal: controller.signal, onStdinHandoff: handoff,
  }).catch(error => error);
  expect(result).toMatchObject({ code: 'cli-exit' });
  expect(handoff).toHaveBeenCalledOnce();
}, 10_000);

it('preserves the handoff callback through the roaming transport', async () => {
  const peer = { machineId: '00000000-0000-4000-8000-000000000001', alias: 'box.invalid', node: '/fixture/node',
    pi: '/fixture/pi', cli: '/fixture/cli', core: '/fixture/hc', globalRoot: '/fixture/global' };
  vi.spyOn(coreClient, 'invokeCli').mockImplementation(async (_binary, argv) => argv[0] === 'server'
    ? { core: { id: 'local-core' }, version: '0.1.16' }
    : { machines: [{ name: peer.alias, id: 'remote-core', state: 'connected' }] });
  const exec: import('../contracts.js').HcArgvClient['exec'] = async (_on, argv, options) => {
    if (argv[0] === 'cat') return Buffer.from(JSON.stringify({ machineId: peer.machineId }));
    expect(options.stdinForTimeout?.(1000).toString()).toBe('request');
    options.onStdinHandoff?.();
    return Buffer.from('ok');
  };
  vi.spyOn(argvClient, 'createArgvClient').mockReturnValue({ exec, run: vi.fn() });
  const transport = createTransport({ binary: 'fixture-hc', env: { HC_SOCKET: resolve(testTmpDir(), `handoff-${randomUUID()}.sock`), HC_SESSION: 'handoff-test' }, enrolled: [peer] });
  const handle = await transport.resolve(peer);
  const handoff = vi.fn();
  expect(await transport.exec(handle, ['roam', 'intercom', 'exchange'], {
    timeoutMs: 5000, maxBytes: 16, stdinForTimeout: () => Buffer.from('request'), onStdinHandoff: handoff,
  })).toEqual(Buffer.from('ok'));
  expect(handoff).toHaveBeenCalledOnce();
}, 10_000);
