// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, onTestFinished, test, vi } from 'vitest';
import { withPaneSourceRegistry, parseManagedPaneEndpoint, planPaneEndpointInstallation, probeLocalPaneEndpoint, stagePaneEndpointInstallation, type ManagedPaneEndpoint, type PaneSourceRegistryTxn } from '../herdr/pane-installation.js';
import { inspectPaneInstallation } from '../herdr/pane-doctor.js';

const endpoint = (key: string, digest = 'd'.repeat(64)): ManagedPaneEndpoint => ({ package: `packages/${key.repeat(64)}`, file: 'dist/herdr/pane-endpoint.mjs', digest, protocol: 1 });
function barrier() {
  let release!: () => void;
  const promise = new Promise<void>((resolve: () => void) => { release = resolve; });
  return { promise, release };
}
async function fixture(entry?: Record<string, unknown>) {
  const scratch = join(process.cwd(), '.spider/scratch');
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(realpathSync(scratch), 'registry-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const herdr = join(root, 'herdr'), registry = join(herdr, 'installation.json'), packageRoot = join(root, 'roam-é');
  await mkdir(herdr, { mode: 0o700 });
  await mkdir(join(packageRoot, 'dist/herdr'), { recursive: true, mode: 0o700 });
  await writeFile(join(packageRoot, 'dist/herdr/pane-endpoint.mjs'), 'export const marker = 1;', { mode: 0o600 });
  if (entry !== undefined) await writeFile(registry, JSON.stringify({ version: 1, packageRoot, ...entry }), { mode: 0o600 });
  return { root, registry, packageRoot };
}

test('first managed commit preserves the roam root', async () => {
  const f = await fixture({ extra: { kept: true }, previousDigest: 'c'.repeat(64) });
  const originalRoot = f.packageRoot + '/../not-normalized//é';
  await writeFile(f.registry, JSON.stringify({ version: 1, packageRoot: originalRoot, endpoint: { file: `endpoints/pane-endpoint-${'f'.repeat(64)}.mjs`, digest: 'f'.repeat(64), protocol: 1 }, extra: { kept: true }, previousDigest: 'c'.repeat(64) }));
  await withPaneSourceRegistry(f.root, async (tx: PaneSourceRegistryTxn) => {
    expect(tx.current).toBeNull(); expect(tx.previous).toBeNull();
    expect(Buffer.from(tx.packageRoot)).toEqual(Buffer.from(originalRoot));
    await tx.setEndpoint(endpoint('a'));
  });
  const result = JSON.parse(await readFile(f.registry, 'utf8'));
  expect(Buffer.from(result.packageRoot)).toEqual(Buffer.from(originalRoot));
  expect(result.endpoint).toEqual(endpoint('a')); expect(result.extra).toEqual({ kept: true });
  expect(result).not.toHaveProperty('previousDigest');
});

test('same pin with new companions retains one previous package', async () => {
  const f = await fixture({ endpoint: endpoint('a') });
  await withPaneSourceRegistry(f.root, async (tx: PaneSourceRegistryTxn) => { await tx.setEndpoint(endpoint('b')); });
  await withPaneSourceRegistry(f.root, async (tx: PaneSourceRegistryTxn) => {
    expect(tx.current).toEqual(endpoint('b')); expect(tx.previous).toEqual(endpoint('a'));
    await tx.setEndpoint(endpoint('b'));
  });
  expect(JSON.parse(await readFile(f.registry, 'utf8')).previousEndpoint).toEqual(endpoint('a'));
});

test('invalid managed refs never rewrite the registry', async () => {
  const invalid: unknown[] = [null, { ...endpoint('a'), package: '/packages/' + 'a'.repeat(64) },
    { ...endpoint('a'), package: 'packages/' + 'A'.repeat(64) }, { ...endpoint('a'), package: 'packages/../' + 'a'.repeat(64) },
    { ...endpoint('a'), package: endpoint('a').package + '\n' }, { ...endpoint('a'), package: endpoint('a').package + '/x' },
    { ...endpoint('a'), protocol: 2 }, { ...endpoint('a'), file: 'pane-endpoint.mjs' }];
  for (const bad of invalid) {
    const f = await fixture({ endpoint: bad }); const before = await readFile(f.registry);
    await expect(withPaneSourceRegistry(f.root, async (tx: PaneSourceRegistryTxn) => { await tx.setEndpoint(endpoint('b')); })).rejects.toMatchObject({ code: 'pane-installation-unsafe' });
    expect(await readFile(f.registry)).toEqual(before);
  }
  const missingPrevious = await fixture({ endpoint: endpoint('a'), previousEndpoint: null });
  const missingBefore = await readFile(missingPrevious.registry);
  await expect(withPaneSourceRegistry(missingPrevious.root, async (tx: PaneSourceRegistryTxn) => { await tx.setEndpoint(endpoint('b')); })).rejects.toMatchObject({ code: 'pane-installation-unsafe' });
  expect(await readFile(missingPrevious.registry)).toEqual(missingBefore);
  const same = await fixture({ endpoint: endpoint('a'), previousEndpoint: endpoint('a') });
  const before = await readFile(same.registry);
  await expect(withPaneSourceRegistry(same.root, async (tx: PaneSourceRegistryTxn) => { await tx.setEndpoint(endpoint('b')); })).rejects.toMatchObject({ code: 'pane-installation-unsafe' });
  expect(await readFile(same.registry)).toEqual(before);
});

test('same key digest drift and a second commit are refused', async () => {
  const f = await fixture({ endpoint: endpoint('a') });
  const before = await readFile(f.registry);
  await expect(withPaneSourceRegistry(f.root, async (tx: PaneSourceRegistryTxn) => { await tx.setEndpoint(endpoint('a', 'e'.repeat(64))); })).rejects.toMatchObject({ code: 'pane-installation-unsafe' });
  expect(await readFile(f.registry)).toEqual(before);
  await withPaneSourceRegistry(f.root, async (tx: PaneSourceRegistryTxn) => {
    await tx.setEndpoint(endpoint('b'));
    await expect(tx.setEndpoint(endpoint('c'))).rejects.toMatchObject({ code: 'pane-installation-unsafe' });
  });
  expect(JSON.parse(await readFile(f.registry, 'utf8')).endpoint).toEqual(endpoint('b'));
});

test('a transaction finishes its unawaited commit before returning', async () => {
  const f = await fixture({});
  let pending: Promise<void> = Promise.resolve();
  try {
    await withPaneSourceRegistry(f.root, async (tx: PaneSourceRegistryTxn) => { pending = tx.setEndpoint(endpoint('a')); void pending.catch(() => {}); });
    expect(JSON.parse(await readFile(f.registry, 'utf8')).endpoint).toEqual(endpoint('a'));
  } finally { await pending; }
});

test('invalid next ref and an escaped transaction cannot write', async () => {
  const f = await fixture({ endpoint: endpoint('a') }), before = await readFile(f.registry);
  let saved: PaneSourceRegistryTxn | undefined;
  await expect(withPaneSourceRegistry(f.root, async (tx: PaneSourceRegistryTxn) => {
    await tx.setEndpoint({ ...endpoint('b'), file: 'wrong' } as unknown as ManagedPaneEndpoint);
  })).rejects.toMatchObject({ code: 'pane-installation-unsafe' });
  expect(await readFile(f.registry)).toEqual(before);
  await withPaneSourceRegistry(f.root, async (tx: PaneSourceRegistryTxn) => { saved = tx; });
  await expect(saved!.setEndpoint(endpoint('b'))).rejects.toMatchObject({ code: 'pane-installation-unsafe' });
  expect(await readFile(f.registry)).toEqual(before);
});

test('managed parser refuses inherited fields at the API boundary', () => {
  const inherited: unknown = Object.create(endpoint('a'));
  expect(() => parseManagedPaneEndpoint(inherited)).toThrow(expect.objectContaining({ code: 'pane-installation-unsafe' }));
});

test('missing registry never invents a roam root', async () => {
  const f = await fixture();
  await expect(withPaneSourceRegistry(f.root, async (tx: PaneSourceRegistryTxn) => { await tx.setEndpoint(endpoint('a')); })).rejects.toMatchObject({ code: 'pane-installation-missing' });
  await expect(readFile(f.registry)).rejects.toMatchObject({ code: 'ENOENT' });
});

test('managed setup is a no-op and doctor identifies admission without setup advice', async () => {
  const f = await fixture({ endpoint: endpoint('a') }), before = await readFile(f.registry);
  const expected = { code: 'pane-installation-managed', message: 'Managed by a Mac pane package.' };
  await expect(probeLocalPaneEndpoint(f.root, f.packageRoot)).rejects.toMatchObject(expected);
  await expect(planPaneEndpointInstallation(f.root, f.packageRoot)).resolves.toMatchObject({ changed: false });
  await expect(stagePaneEndpointInstallation(f.root, f.packageRoot)).resolves.toEqual([]);
  expect(await inspectPaneInstallation('local.invalid', () => probeLocalPaneEndpoint(f.root, f.packageRoot))).toEqual({ failures: [], information: [{ item: 'pane-installation', ...expected }] });
  expect(await readFile(f.registry)).toEqual(before);
  await expect(readFile(join(f.root, 'herdr/endpoints', 'marker'))).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(readFile(join(f.root, 'herdr/endpoints'))).rejects.toMatchObject({ code: 'ENOENT' });
});

test('real registry lock refuses a busy writer', async () => {
  const f = await fixture({}), entered = barrier(), release = barrier(), timed = barrier(), secondEntered = barrier();
  const first = withPaneSourceRegistry(f.root, async (_tx: PaneSourceRegistryTxn) => { entered.release(); await release.promise; });
  await entered.promise;
  vi.useFakeTimers();
  const original = globalThis.setTimeout;
  const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation((...args: Parameters<typeof setTimeout>) => { timed.release(); return original(...args); });
  onTestFinished(() => { release.release(); spy.mockRestore(); vi.useRealTimers(); });
  const second = withPaneSourceRegistry(f.root, async (_tx: PaneSourceRegistryTxn) => { secondEntered.release(); });
  const outcome = second.then(() => null, (error: unknown) => error);
  try {
    expect(await Promise.race([timed.promise.then(() => 'timer'), secondEntered.promise.then(() => 'entered')])).toBe('timer');
    await vi.advanceTimersByTimeAsync(5000);
    expect(await outcome).toMatchObject({ code: 'lock-occupied' });
  } finally { release.release(); await Promise.allSettled([first, outcome]); spy.mockRestore(); vi.useRealTimers(); }
});

test('concurrent writers read the last committed ref', async () => {
  const f = await fixture({}), entered = barrier(), release = barrier(), timed = barrier(), secondEntered = barrier();
  const first = withPaneSourceRegistry(f.root, async (tx: PaneSourceRegistryTxn) => { entered.release(); await release.promise; await tx.setEndpoint(endpoint('a')); });
  await entered.promise;
  vi.useFakeTimers();
  const original = globalThis.setTimeout;
  const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation((...args: Parameters<typeof setTimeout>) => { timed.release(); return original(...args); });
  onTestFinished(() => { release.release(); spy.mockRestore(); vi.useRealTimers(); });
  let observed: ManagedPaneEndpoint | null = null;
  const second = withPaneSourceRegistry(f.root, async (tx: PaneSourceRegistryTxn) => { secondEntered.release(); observed = tx.current; await tx.setEndpoint(endpoint('b')); });
  const outcome = second.then(() => null, (error: unknown) => error);
  try {
    expect(await Promise.race([timed.promise.then(() => 'timer'), secondEntered.promise.then(() => 'entered')])).toBe('timer');
    release.release(); await first; expect(await outcome).toBeNull();
    expect(observed).toEqual(endpoint('a'));
    expect(JSON.parse(await readFile(f.registry, 'utf8'))).toMatchObject({ endpoint: endpoint('b'), previousEndpoint: endpoint('a') });
  } finally { release.release(); await Promise.allSettled([first, outcome]); spy.mockRestore(); vi.useRealTimers(); }
});
