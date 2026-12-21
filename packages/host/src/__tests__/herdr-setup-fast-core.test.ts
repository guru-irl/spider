// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { expect, test, vi } from 'vitest';
import { join } from 'node:path';
import { createServer, type Socket } from 'node:net';
import { readFile } from 'node:fs/promises';
import { createHerdrHarness } from '../../../herdr/src/__tests__/testutil.js';
import * as transport from '../../../herdr/src/client/cli-transport.js';
import type { MachineName, TerminalAddress } from '../../../herdr/src/contracts.js';
import { installFastCoreTransport } from './herdr-setup-fast-core.js';
import { writeRecordedHc } from './herdr-recorded-hc.testutil.js';

vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, execFileSync: (...args: Parameters<typeof actual.execFileSync>) => args[0] === 'ps' && args[1]?.[0] === '-U' ? '' : actual.execFileSync(...args) };
});

test('the fast core transport matches the CLI for replies, remote files and errors', async () => {
  const h = await createHerdrHarness('fake');
  let restore = () => {};
  try {
    await h.start();
    const machine = 'remote.invalid' as MachineName, path = join(h.directories.remote, 'transport-test');
    await h.hc.fileWrite(machine, path, Buffer.from('remote bytes\n'));
    const missing = () => h.hc.get('t-missing' as TerminalAddress).then(() => null, error => ({ code: error.code, message: error.message }));
    const limited = () => transport.invokeCli(h.hcBinary, ['machine', 'ls', '--json'], h.localEnv, 16).then(() => null, error => ({ code: error.code, message: error.message }));
    const expected = { identity: await h.hc.identity(), machines: await h.hc.machines(), bytes: await h.hc.fileRead(machine, path), error: await missing(), limit: await limited() };
    expect(expected.machines).toEqual([expect.objectContaining({ name: 'remote.invalid' })]);
    expect(expected.bytes).toEqual(Buffer.from('remote bytes\n'));
    expect(expected.error).toMatchObject({ code: 'not_found' });
    expect(expected.limit).toMatchObject({ code: 'reply-too-large' });
    const before = (await h.calls()).length;
    restore = installFastCoreTransport(h);
    expect(await h.hc.identity()).toEqual(expected.identity);
    expect(await h.hc.machines()).toEqual(expected.machines);
    expect(await h.hc.fileRead(machine, path)).toEqual(expected.bytes);
    expect(await missing()).toEqual(expected.error);
    expect(await limited()).toEqual(expected.limit);
    await h.hc.fileWrite(machine, path, Buffer.from('new remote bytes\n'));
    expect(await h.hc.fileRead(machine, path)).toEqual(Buffer.from('new remote bytes\n'));
    const observed: number[] = [];
    await transport.invokeCli(h.hcBinary, ['machine', 'ls', '--json'], h.localEnv, undefined, undefined,
      { processObserver: { started: pid => observed.push(pid), exited: pid => observed.push(pid) } });
    expect(observed).toHaveLength(2);
    expect(observed[0]).toBe(observed[1]);
    expect(observed[0]).not.toBe(process.pid);
    const calls = (await h.calls()).slice(before);
    expect(calls.some(call => 'pid' in call && call.pid === process.pid && call.argv[0] === 'machine')).toBe(true);
    expect(calls.some(call => 'pid' in call && call.pid === observed[0] && call.argv[0] === 'machine')).toBe(true);
  } finally {
    try { restore(); } finally { await h.close(); }
  }
  expect(await h.remainingOwnedResources()).toEqual([]);
});

test('the fast core transport matches lifecycle replies and hinted errors', async () => {
  const h = await createHerdrHarness('fake');
  const processInvoke = transport.invokeCli;
  let restore = () => {};
  try {
    await h.start();
    const processCall = (argv: string[]) => processInvoke(h.hcBinary, argv, h.localEnv);
    restore = installFastCoreTransport(h);
    const fastCall = (argv: string[]) => transport.invokeCli(h.hcBinary, argv, h.localEnv);
    const run = ['run', '--json', '--no-parent', '--', process.execPath, '-e', 'setInterval(() => {}, 1000)'];
    const processRun = await processCall(run) as Record<string, unknown>;
    const fastRun = await fastCall(run) as Record<string, unknown>;
    const withoutGeneratedFields = ({ address: _address, pid: _pid, created_ms: _created, ...rest }: Record<string, unknown>) => rest;
    expect(withoutGeneratedFields(fastRun)).toEqual(withoutGeneratedFields(processRun));
    expect(processRun.address).toMatch(/^t\d+$/);
    expect(fastRun.address).toMatch(/^t\d+$/);
    expect(fastRun.address).not.toBe(processRun.address);
    const a = processRun.address as string, b = fastRun.address as string;
    for (const [command, options] of [
      ['label', ['fixture=value', '--json']],
      ['keep', ['--json']],
      ['get', ['--json']],
    ] as const) {
      const processReply = await processCall([command, a, ...options]) as Record<string, unknown>;
      const fastReply = await fastCall([command, b, ...options]) as Record<string, unknown>;
      expect(withoutGeneratedFields(fastReply), command).toEqual(withoutGeneratedFields(processReply));
      expect(fastReply.labels).toMatchObject({ fixture: 'value' });
    }
    for (const command of ['kill', 'rm']) {
      expect(await fastCall([command, b, '--json']), command).toEqual(await processCall([command, a, '--json']));
    }
    await h.scenario({ steps: [{ argvPrefix: ['get', 't-hinted'], stderr: { error: { kind: 'blocked', message: 'Needs approval', hint: 'Review it' } }, exitCode: 7 }] });
    const mapped = (call: (argv: string[]) => Promise<unknown>) => call(['get', 't-hinted', '--json']).then(
      () => null, error => ({ code: error.code, message: error.message, details: error.details }),
    );
    const processError = await mapped(processCall);
    expect(processError).toMatchObject({ code: 'blocked', message: 'Needs approval', details: { exitCode: 7, signal: null, hint: 'Review it', command: 'get', address: 't-hinted' } });
    expect(await mapped(fastCall)).toEqual(processError);
    const calls = await h.calls();
    for (const command of ['run', 'label', 'keep', 'get', 'kill', 'rm']) {
      expect(calls.some(call => call.argv[0] === command && 'pid' in call && call.pid === process.pid), command).toBe(true);
      expect(calls.some(call => call.argv[0] === command && 'pid' in call && call.pid !== process.pid), command).toBe(true);
    }
  } finally {
    try { restore(); } finally { await h.close(); }
  }
  expect(await h.remainingOwnedResources()).toEqual([]);
});

test('bounded recorded requests preserve remote writes, failures and cancellation', async ({ onTestFinished }) => {
  const h = await createHerdrHarness('fake');
  const signal = new AbortController();
  const state: { connection?: Socket; gate?: ReturnType<typeof createServer> } = {};
  let restore = () => {}, closed = false;
  onTestFinished(async () => {
    if (closed) return;
    signal.abort(); state.connection?.end();
    if (state.gate?.listening) await new Promise<void>((resolve, reject) => state.gate!.close(error => error ? reject(error) : resolve()));
    await h.scenario({}); restore(); await h.close();
  });
  try {
    await h.start();
    const recorded = await writeRecordedHc(h, 'recorded-hc');
    const output = join(h.directories.remote, 'bounded-write');
    const argv = ['file', 'write', '--json', '--on', 'remote.invalid', output];
    const original = transport.invokeCli;
    await original(recorded.binary, argv, h.localEnv, undefined, Buffer.from('original'), { timeoutMs: 15000 });
    expect(await readFile(output, 'utf8')).toBe('original');
    restore = installFastCoreTransport(h, { boundedBinary: recorded.binary });
    await transport.invokeCli(recorded.binary, argv, h.localEnv, undefined, Buffer.from('bounded'), { timeoutMs: 1000, signal: signal.signal });
    expect(await readFile(output, 'utf8')).toBe('bounded');
    const calls = await h.calls();
    expect(calls.some(call => call.argv[0] === 'file' && call.argv.at(-1) === output && 'pid' in call && call.pid === process.pid)).toBe(true);
    expect((await recorded.calls()).filter(call => call.argv.at(-1) === output)).toHaveLength(2);
    await expect(transport.invokeCli(recorded.binary, ['get', 't-missing', '--json'], h.localEnv, undefined, undefined, { timeoutMs: 1000, signal: signal.signal })).rejects.toMatchObject({ code: 'not_found' });

    let entered!: () => void;
    const connected = new Promise<void>(resolve => { entered = resolve; });
    const gate = state.gate = createServer(socket => { state.connection = socket; entered(); });
    const gatePath = join(h.directories.local, 'gate.sock');
    await new Promise<void>((resolve, reject) => { gate.once('error', reject); gate.listen(gatePath, resolve); });
    try {
      await h.scenario({ steps: [{ argvPrefix: ['machine', 'ls'], waitSocket: gatePath }] });
      const waiting = transport.invokeCli(recorded.binary, ['machine', 'ls', '--json'], h.localEnv, undefined, undefined, { timeoutMs: 1000, signal: signal.signal });
      void waiting.catch(() => {});
      await Promise.race([connected, waiting.then(() => { throw new Error('Request returned before reaching the gate'); })]);
      signal.abort();
      await expect(waiting).rejects.toMatchObject({ code: 'cli-aborted' });
    } finally {
      state.connection?.end();
      await new Promise<void>((resolve, reject) => gate.close(error => error ? reject(error) : resolve()));
      await h.scenario({});
    }
  } finally {
    try { restore(); } finally { await h.close(); closed = true; }
  }
  expect(await h.remainingOwnedResources()).toEqual([]);
}, 30000);

test('a bounded recorded request times out when the fake core stalls', async ({ onTestFinished }) => {
  const h = await createHerdrHarness('fake');
  let restore = () => {};
  const state: { connection?: Socket } = {};
  let entered!: () => void;
  const connected = new Promise<void>(resolve => { entered = resolve; });
  const gate = createServer(socket => { state.connection = socket; entered(); });
  const abort = new AbortController();
  onTestFinished(async () => {
    vi.useRealTimers(); abort.abort(); state.connection?.end();
    if (gate.listening) await new Promise<void>((resolve, reject) => gate.close(error => error ? reject(error) : resolve()));
    await h.scenario({}); restore(); await h.close();
  });
  await h.start();
  const recorded = await writeRecordedHc(h, 'recorded-hc');
  restore = installFastCoreTransport(h, { boundedBinary: recorded.binary });
  const gatePath = join(h.directories.local, 'gate.sock');
  await new Promise<void>((resolve, reject) => { gate.once('error', reject); gate.listen(gatePath, resolve); });
  await h.scenario({ steps: [{ argvPrefix: ['machine', 'ls'], waitSocket: gatePath }] });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const waiting = transport.invokeCli(recorded.binary, ['machine', 'ls', '--json'], h.localEnv, undefined, undefined, { timeoutMs: 1000, signal: abort.signal });
  void waiting.catch(() => {});
  await Promise.race([connected, waiting.then(() => { throw new Error('Request returned before reaching the gate'); })]);
  await vi.advanceTimersByTimeAsync(1000);
  await expect(waiting).rejects.toMatchObject({ code: 'cli-timeout' });
}, 30000);

test('the fast core transport can be installed before the isolated cores start', async () => {
  const h = await createHerdrHarness('fake');
  let restore = () => {};
  try {
    restore = installFastCoreTransport(h);
    await h.start();
    expect((await h.hc.machines()).map(machine => machine.name)).toContain('remote.invalid');
  } finally {
    try { await h.close(); } finally { restore(); }
  }
  expect(await h.remainingOwnedResources()).toEqual([]);
});
