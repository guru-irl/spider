// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { invokeExecResult } from '../client/bytes.js';
import { invokeCli } from '../client/cli-transport.js';
import { createHcEventStream } from '../client/events.js';
import { createPaneProxyTty } from '../panes/proxy.js';
import { runFeedReaderCli } from '../feed/reader.js';
import { runRemoteRuntime, sha256 } from '../remote/runtime.js';
import { runForeground } from '../../../roam/src/intercom-local-ops.js';
import { directSpawner } from '../../../subagents/src/spawn-direct.js';
import { PolyglotExecutor } from '../../../context/src/executor.js';

vi.mock('node:child_process', async original => {
  const actual = await original<typeof import('node:child_process')>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});
vi.mock('../client/liveness.js', async original => {
  const actual = await original<typeof import('../client/liveness.js')>();
  return { ...actual, requireCoreAvailable: async () => {} };
});

afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); vi.mocked(spawn).mockReset(); });

function failedChild(missing: 'all' | 'stdin' | 'stdout' | 'stderr') {
  const stream = (name: 'stdin' | 'stdout' | 'stderr') => missing === 'all' || missing === name ? undefined : new PassThrough();
  const child = Object.assign(new EventEmitter(), {
    pid: undefined, stdin: stream('stdin'), stdout: stream('stdout'), stderr: stream('stderr'), stdio: undefined, kill: () => false,
  });
  // Avoid crashing the test runner when testing the original missing listener.
  child.on('error', () => {});
  vi.mocked(spawn).mockReturnValueOnce(child as unknown as ReturnType<typeof spawn>);
  return child;
}

const missingPipes = ['all', 'stdin', 'stdout', 'stderr'] as const;

test.each(missingPipes)('exec result reports a start failure with missing %s pipes', async missing => {
  vi.useFakeTimers();
  const child = failedChild(missing);
  const result = invokeExecResult('fixture', [], {}, { timeoutMs: 2000, maxStdout: 1024, stdin: Buffer.from('request') }).catch(error => error);
  child.emit('error', Object.assign(new Error('no descriptors'), { code: 'EMFILE' }));
  child.emit('close', null, null);
  expect(await result).toEqual({ exit: null, signal: null, stdout: Buffer.alloc(0), hcError: 'spawn-error' });
});

test.each(missingPipes)('CLI reports a start failure with missing %s pipes', async missing => {
  vi.useFakeTimers();
  const child = failedChild(missing);
  const result = invokeCli('fixture', [], {}, 1024, Buffer.from('request'), { onStdinHandoff() {} }).catch(error => error);
  child.emit('error', Object.assign(new Error('no descriptors'), { code: 'EMFILE' }));
  child.emit('close', null, null);
  expect(await result).toMatchObject({ code: 'spawn-error' });
});

test('foreground command preserves the spawn error without pipes', async () => {
  vi.useFakeTimers();
  const child = failedChild('all');
  const result = runForeground(['fixture'], { timeoutMs: 2000, maxBytes: 1024 }).catch(error => error);
  child.emit('error', Object.assign(new Error('no descriptors'), { code: 'EMFILE' }));
  child.emit('close', null, null);
  expect(await result).toMatchObject({ code: 'EMFILE' });
});

test('an RPC child without pipes reports that launch failed', async () => {
  const child = failedChild('all');
  const handle = directSpawner({ argv: ['fixture'], cwd: process.cwd(), env: {}, sessionFile: 'unused', childMode: 'rpc', prompt: 'task' });
  child.emit('error', Object.assign(new Error('no descriptors'), { code: 'EMFILE' }));
  child.emit('close', null, null);
  expect(await handle.wait()).toEqual({ exitCode: 1, result: 'Child launch failed: no descriptors' });
});

test('a TTY helper without pipes reports its failure without an unhandled error', () => {
  const child = failedChild('all');
  child.removeAllListeners('error');
  expect(() => createPaneProxyTty()).toThrowError(expect.objectContaining({ code: 'tty-unavailable' }));
  expect(() => child.emit('error', Object.assign(new Error('no descriptors'), { code: 'EMFILE' }))).not.toThrow();
});

test('event stream reports a failed start without pipes', async () => {
  vi.useFakeTimers();
  const child = failedChild('all');
  const stream = createHcEventStream({ binary: 'fixture', env: { HC_SOCKET: '/fixture/socket' } });
  const ready = stream.ready.catch(error => error);
  await Promise.resolve();
  child.emit('error', Object.assign(new Error('no descriptors'), { code: 'EMFILE' }));
  child.emit('close', null, null);
  await Promise.resolve();
  const result = await Promise.race([ready, Promise.resolve('still waiting')]);
  await stream.dispose();
  expect(result).toMatchObject({ code: 'events-disconnected', message: 'no descriptors' });
});

test('feed reader reports the actual failed start without output pipes', async ({ onTestFinished }) => {
  const root = await mkdtemp(join(resolve('.spider/scratch'), 'no-pipes-reader-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const child = failedChild('all');
  vi.mocked(spawn).mockReset().mockImplementationOnce(() => {
    queueMicrotask(() => child.emit('error', Object.assign(new Error('no descriptors'), { code: 'EMFILE' })));
    return child as unknown as ReturnType<typeof spawn>;
  });
  let out = '', err = '';
  const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(chunk => { out += String(chunk); return true; });
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(chunk => { err += String(chunk); return true; });
  onTestFinished(() => { stdout.mockRestore(); stderr.mockRestore(); });
  expect(await runFeedReaderCli(['--root', root])).toBe(1);
  expect(JSON.parse(out)).toMatchObject({ error: 'reader-unavailable' });
  expect(err).toContain('no descriptors');
});

test('remote runtime records the actual failed start without output pipes', async ({ onTestFinished }) => {
  const root = await mkdtemp(join(resolve('.spider/scratch'), 'no-pipes-remote-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, 'job'); await mkdir(directory, { mode: 0o700 });
  const request = JSON.stringify({ version: 1, jobId: 'job', nonce: 'a'.repeat(16), programNonce: 'b'.repeat(32), argv: ['fixture'], cwd: null, env: {}, files: [], releaseWindowMs: 30000 });
  const requestFile = join(directory, 'request.json');
  await writeFile(requestFile, request);
  await writeFile(requestFile + '.sha256', sha256(request));
  await writeFile(join(directory, '.spider-program'), 'b'.repeat(32));
  await writeFile(join(directory, 'release.json'), JSON.stringify({ version: 1, jobId: 'job', nonce: 'a'.repeat(16), requestSha256: sha256(request) }));
  const child = failedChild('all');
  vi.mocked(spawn).mockReset().mockImplementationOnce(() => {
    queueMicrotask(() => { child.emit('error', Object.assign(new Error('no descriptors'), { code: 'EMFILE' })); child.emit('close', null, null); });
    return child as unknown as ReturnType<typeof spawn>;
  });
  const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  onTestFinished(() => stdout.mockRestore());
  expect(await runRemoteRuntime(requestFile)).toBe(127);
  expect(JSON.parse(await readFile(join(directory, 'receipt.json'), 'utf8'))).toMatchObject({ outcome: 'spawn-error', error: 'no descriptors' });
});

test('foreground executor reports a failed start without output pipes', async () => {
  const child = failedChild('all');
  let started!: () => void;
  const spawned = new Promise<void>(resolve => { started = resolve; });
  const fakeSpawn = (() => { started(); return child; }) as unknown as typeof spawn;
  const executor = new PolyglotExecutor({ projectRoot: process.cwd(), runtimes: { javascript: process.execPath } as never, spawn: fakeSpawn });
  const result = executor.execute({ language: 'javascript', code: 'process.exit(0)' }).catch(error => error);
  await spawned;
  child.emit('error', Object.assign(new Error('no descriptors'), { code: 'EMFILE' }));
  child.emit('close', null, null);
  expect(await result).toMatchObject({ outcome: 'spawn-error', exitCode: null });
});
