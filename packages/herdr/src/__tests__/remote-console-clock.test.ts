// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { performance } from 'node:perf_hooks';
import { encodeRuntimePublication, runRemoteConsole } from '../remote/runtime.js';
const roots: string[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
test.each([60000, -60000])('console stays alive across a %i ms source clock skew and ends without renewal', async skew => {
  const root = await mkdtemp(join(tmpdir(), 'console-clock-')); roots.push(root);
  const directory = join(root, '.consoles', 'store'); await mkdir(directory, { recursive: true });
  const lease = join(root, 'lease.json'), start = Date.now();
  await writeFile(lease, JSON.stringify({ version: 1, sessionId: 'session-1', generation: 'generation-1', consoleId: 'console-1', expiresAt: start + skew + 20000 }), { mode: 0o600 });
  await writeFile(join(directory, 'console.json'), encodeRuntimePublication({ version: 1, title: 'Retained output' }), { mode: 0o600 });
  await writeFile(join(directory, 'head.json'), encodeRuntimePublication({ version: 1, count: 0 }), { mode: 0o600 });
  let ticks = 0, monotonicTicks = 0;
  vi.spyOn(Date, 'now').mockImplementation(() => [start, start + 18000, start + 29000][Math.min(ticks++, 2)]);
  vi.spyOn(performance, 'now').mockImplementation(() => [0, 18000, 21000][Math.min(monotonicTicks++, 2)]);
  const output: string[] = [];
  await runRemoteConsole(directory, { displayLeaseFile: lease, sessionId: 'session-1', generation: 'generation-1', consoleId: 'console-1', pollMs: 1, write: text => output.push(text) });
  expect(output.join('')).toContain('Retained output');
  expect(JSON.parse(await readFile(join(directory, 'heartbeat.json'), 'utf8')).at).toBe(start + 18000);
  expect(ticks).toBe(3);
  expect(await readFile(join(directory, 'head.json'), 'utf8')).toContain('count');
});

test('a renewal keeps a skewed console alive beyond its original lease', async () => {
  const root = await mkdtemp(join(tmpdir(), 'console-renew-')); roots.push(root);
  const directory = join(root, '.consoles', 'store'); await mkdir(directory, { recursive: true });
  const lease = join(root, 'lease.json'), metadata = join(directory, 'console.json');
  const publish = async (file: string, value: string | Buffer) => {
    await writeFile(file + '.new', value, { mode: 0o600 });
    await rename(file + '.new', file);
  };
  const leaseValue = (expiresAt: number) => JSON.stringify({ version: 1, sessionId: 'session-1', generation: 'generation-1', consoleId: 'console-1', expiresAt });
  await publish(lease, leaseValue(Date.now() - 40000));
  await publish(metadata, encodeRuntimePublication({ version: 1, title: 'initial' }));
  await publish(join(directory, 'head.json'), encodeRuntimePublication({ version: 1, count: 0 }));
  let now = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  const abort = new AbortController();
  const signals = new Map<string, () => void>();
  const seen = (text: string) => new Promise<void>(resolve => { signals.set(text, resolve); });
  const initial = seen('initial'), renewed = seen('renewed'), later = seen('later');
  const running = runRemoteConsole(directory, { signal: abort.signal, displayLeaseFile: lease, sessionId: 'session-1', generation: 'generation-1', consoleId: 'console-1', pollMs: 1,
    write: text => { for (const [name, signal] of signals) if (text.includes(name)) { signals.delete(name); signal(); } } });
  onTestFinished(async () => { abort.abort(); await running; });
  await initial;
  now = 19000;
  await publish(lease, leaseValue(Date.now() - 35000));
  await publish(metadata, encodeRuntimePublication({ version: 1, title: 'renewed' }));
  await renewed;
  now = 30000;
  await publish(metadata, encodeRuntimePublication({ version: 1, title: 'later' }));
  await later;
  now = 51000;
  await running;
});
