// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { mkdtempSync } from 'node:fs';
import fs from 'node:fs/promises';
import { rm, stat } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createPaneInventoryCache, createPaneServiceInventory } from '../panes/inventory.js';
import type { MachineChoice, PaneAgentRow, PaneInventoryPage } from '../panes/types.js';
import { privateDirectory } from '../sessions/registry.js';
const machine: MachineChoice = { key: 'box-1.invalid', alias: 'box-1.invalid', label: 'box-1.invalid', coreId: 'core-1' as never, machineId: null, state: 'connected' };
const row: PaneAgentRow = { sessionId: 'session-1' as never, generation: null, name: 'Builder', owner: null, target: null, status: 'working', updatedAt: 17, machineKey: machine.key, unavailableReason: 'not-in-hc', children: [], consoles: [] };
const page: PaneInventoryPage = { version: 1, rows: [row], next: null, complete: true };
const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
function root() { const path = mkdtempSync(join(tmpdir(), 'pane-service-inventory-')); roots.push(path); return path; }
test('service inventory survives restart and marks a disconnected machine unreachable without a read', async () => {
  const path = await root(), readPage = vi.fn(async () => page), signal = new AbortController().signal;
  const read = createPaneServiceInventory({ root: path, readPage, clock: () => 100 });
  expect(await read(machine, signal)).toMatchObject({ complete: true, stale: false, rows: [{ machineKey: machine.key, status: 'working' }] });
  expect((await stat(join(path, 'remote-agents.json'))).mode & 0o777).toBe(0o600);
  const restarted = createPaneServiceInventory({ root: path, readPage, clock: () => 200 });
  expect(await restarted({ ...machine, state: 'disconnected' }, signal)).toMatchObject({ complete: false, stale: true, rows: [{ sessionId: 'session-1', status: 'unreachable', machineKey: machine.key }] });
  expect(readPage).toHaveBeenCalledTimes(1);
  expect(await restarted({ ...machine, coreId: 'replacement-core' as never, state: 'disconnected' }, signal)).toMatchObject({ complete: false, stale: true, rows: [] });
});
test('rechecking an existing private directory does not attempt another mkdir', async ({ onTestFinished }) => {
  const path = await root();
  const mkdir = vi.spyOn(fs, 'mkdir'); syncBuiltinESMExports();
  onTestFinished(() => { mkdir.mockRestore(); syncBuiltinESMExports(); });
  await privateDirectory(path);
  expect(mkdir.mock.calls.some(([name]) => name === path)).toBe(false);
});
test('an unchanged complete inventory refreshes its live time without replacing the private fallback', async () => {
  const path = await root(), file = join(path, 'remote-agents.json'), signal = new AbortController().signal;
  let now = 100, current = page;
  const read = createPaneServiceInventory({ root: path, clock: () => now, readPage: async () => current });
  await read(machine, signal);
  const first = await stat(file);
  now = 200;
  expect(await read(machine, signal)).toMatchObject({ complete: true, updatedAt: 200 });
  expect((await stat(file)).ino).toBe(first.ino);

  now = 300; current = { ...page, rows: [{ ...row, name: 'Renamed' }] };
  await read(machine, signal);
  const restarted = createPaneServiceInventory({ root: path, clock: () => 400, readPage: async () => { throw new Error('disconnected'); } });
  expect(await restarted({ ...machine, state: 'disconnected' }, signal)).toMatchObject({ complete: false, updatedAt: 300, rows: [{ name: 'Renamed', status: 'unreachable' }] });
});
test.each(['cache', 'service inventory'] as const)('%s rechecks an unsafe cache after monotonic time despite a backward wall-clock step', async kind => {
  const path = await root(), file = join(path, 'remote-agents.json');
  await fs.mkdir(file);
  vi.useFakeTimers(); vi.setSystemTime(10_000);
  onTestFinished(() => { vi.useRealTimers(); });
  const cache = createPaneInventoryCache(path);
  const inventory = createPaneServiceInventory({ root: path, clock: Date.now, readPage: async () => page });
  const read = kind === 'cache' ? async () => (await cache.readCache(machine.key)) === null
    : async () => (await inventory({ ...machine, state: 'disconnected' }, new AbortController().signal)).rows.length === 0;
  await expect(read()).rejects.toMatchObject({ code: 'unsafe-pane-cache' });
  await rm(file, { recursive: true });
  vi.setSystemTime(1000);
  await vi.advanceTimersByTimeAsync(4999);
  await expect(read()).rejects.toMatchObject({ code: 'unsafe-pane-cache' });
  await vi.advanceTimersByTimeAsync(1);
  await expect(read()).resolves.toBe(true);
});
test('an unsafe fallback path is rechecked on the next sweep, not on every request', async ({ onTestFinished }) => {
  const path = await root();
  // A directory in place of the cache file is unsafe on every supported OS.
  const file = join(path, 'remote-agents.json');
  await fs.mkdir(file);
  const lstat = vi.spyOn(fs, 'lstat'); syncBuiltinESMExports();
  onTestFinished(() => { lstat.mockRestore(); syncBuiltinESMExports(); });
  let now = 100;
  const cache = createPaneInventoryCache(path, () => now);
  await expect(cache.readCache(machine.key)).rejects.toMatchObject({ code: 'unsafe-pane-cache' });
  await expect(cache.retainSources(new Set(), () => false)).rejects.toMatchObject({ code: 'unsafe-pane-cache' });
  expect(lstat.mock.calls.filter(([name]) => name === path)).toHaveLength(1);
  expect(lstat.mock.calls.filter(([name]) => name === file)).toHaveLength(1);

  await rm(file, { recursive: true });
  now += 5000;
  expect(await cache.readCache(machine.key)).toBeNull();
});
test('service inventory walks 257 projected rows and forwards the selected cancellation signal', async () => {
  const path = await root(), signal = new AbortController().signal;
  const readPage = vi.fn(async (_machine: MachineChoice, selected: AbortSignal, cursor?: string | null): Promise<PaneInventoryPage> => {
    expect(selected).toBe(signal);
    return { ...page, rows: cursor === null ? Array.from({ length: 256 }, (_, i) => ({ ...row, sessionId: `session-${i}` as never })) : [{ ...row, sessionId: 'session-256' as never }], next: cursor === null ? 'next-page' : null };
  });
  const read = createPaneServiceInventory({ root: path, readPage, clock: () => 100 });
  const result = await read(machine, signal);
  expect(result.complete).toBe(true); expect(result.rows).toHaveLength(257);
  const restarted = createPaneServiceInventory({ root: path, readPage, clock: () => 200 });
  const stale = await restarted({ ...machine, state: 'disconnected' }, signal);
  expect(stale.rows).toHaveLength(257); expect(stale.rows.every(row => row.status === 'unreachable')).toBe(true);
  expect(readPage).toHaveBeenCalledTimes(2);
});
test('service inventory never caches a page projected from another machine', async () => {
  const read = createPaneServiceInventory({ root: await root(), readPage: async () => ({ ...page, rows: [{ ...row, machineKey: 'box-2.invalid' }] }), clock: () => 100 });
  expect(await read(machine, new AbortController().signal)).toMatchObject({ complete: false, stale: true, rows: [] });
});
