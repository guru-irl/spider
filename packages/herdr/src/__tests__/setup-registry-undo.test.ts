// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { chmod, mkdir, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, onTestFinished, test } from 'vitest';
import { planPaneEndpointInstallation, stagePaneEndpointInstallation, withPaneSourceRegistry, type ManagedPaneEndpoint, type PaneSourceRegistryTxn } from '../../../host/src/herdr/pane-installation.js';
import { setupHerdr, undoHerdrUpgrade, type SetupRequest } from '../setup/installer.js';
import { fixture, roots, values } from './setup-checkpoint-fixture.js';

const endpoint = (key: string): ManagedPaneEndpoint => ({ package: `packages/${key.repeat(64)}`, file: 'dist/herdr/pane-endpoint.mjs', digest: 'd'.repeat(64), protocol: 1 });

async function setupFixture() {
  onTestFinished(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
  const f = await fixture();
  await mkdir(join(f.request.packageRoot, 'dist/herdr'), { recursive: true, mode: 0o700 });
  await writeFile(join(f.request.packageRoot, 'dist/herdr/pane-endpoint.mjs'), '/** @param {string} digest */ export function createProductionPaneEndpointPorts(digest) { return { protocol: 1, buildDigest: digest }; }', { mode: 0o600 });
  f.parts.paneEndpointPlan = async (request: SetupRequest) => planPaneEndpointInstallation(request.config.globalRoot, request.packageRoot);
  f.parts.stagePaneEndpoint = async (request: SetupRequest) => stagePaneEndpointInstallation(request.config.globalRoot, request.packageRoot);
  return f;
}

test('setup refuses an unsafe registry before checkpointing it', async () => {
  const f = await setupFixture();
  await writeFile(f.paths.registry, JSON.stringify({ version: 1, packageRoot: '/home/fixture', endpoint: endpoint('a') }));
  await chmod(f.paths.registry, 0o644);
  f.parts.paneEndpointPlan = async (_request: SetupRequest) => ({ paths: [f.paths.registry], changed: true });
  f.parts.stagePaneEndpoint = async (_request: SetupRequest) => [];
  await expect(setupHerdr(f.request, f.parts)).rejects.toMatchObject({ code: 'pane-installation-unsafe' });
});

test('setup refuses a writable registry directory before checkpointing it', async () => {
  const f = await setupFixture();
  await writeFile(f.paths.registry, JSON.stringify({ version: 1, packageRoot: '/home/fixture', endpoint: endpoint('a') }));
  await chmod(join(f.request.config.globalRoot, 'herdr'), 0o777);
  f.parts.paneEndpointPlan = async (_request: SetupRequest) => ({ paths: [f.paths.registry], changed: true });
  f.parts.stagePaneEndpoint = async (_request: SetupRequest) => [];
  await expect(setupHerdr(f.request, f.parts)).rejects.toMatchObject({ code: 'pane-installation-unsafe' });
});

test('setup refuses a malformed legacy admission before checkpointing it', async () => {
  const f = await setupFixture();
  await writeFile(f.paths.registry, JSON.stringify({ version: 1, packageRoot: '/home/fixture', endpoint: { protocol: 1 } }));
  f.parts.paneEndpointPlan = async (_request: SetupRequest) => ({ paths: [f.paths.registry], changed: true });
  f.parts.stagePaneEndpoint = async (_request: SetupRequest) => [];
  await expect(setupHerdr(f.request, f.parts)).rejects.toMatchObject({ code: 'pane-installation-unsafe' });
});

test('setup undo preserves a newer managed admission while restoring the release root', async () => {
  const f = await setupFixture();
  await writeFile(f.paths.registry, JSON.stringify({ version: 1, packageRoot: '/home/fixture', endpoint: endpoint('a'), extra: 'keep' }));
  await setupHerdr(f.request, f.parts);
  await withPaneSourceRegistry(f.request.config.globalRoot, async (tx: PaneSourceRegistryTxn) => { await tx.setEndpoint(endpoint('b')); });
  const newer = JSON.parse(await readFile(f.paths.registry, 'utf8'));
  await undoHerdrUpgrade(f.request, f.parts);
  const result = JSON.parse(await readFile(f.paths.registry, 'utf8'));
  expect(result.packageRoot).toBe('/home/fixture');
  expect(JSON.stringify(result.endpoint)).toBe(JSON.stringify(newer.endpoint));
  expect(JSON.stringify(result.previousEndpoint)).toBe(JSON.stringify(newer.previousEndpoint));
  expect(result.extra).toBe('keep');
});

test('setup undo keeps the current managed endpoint bytes verbatim', async () => {
  const f = await setupFixture();
  await writeFile(f.paths.registry, JSON.stringify({ version: 1, packageRoot: '/home/fixture', endpoint: endpoint('a') }));
  await setupHerdr(f.request, f.parts);
  await withPaneSourceRegistry(f.request.config.globalRoot, async (tx: PaneSourceRegistryTxn) => { await tx.setEndpoint(endpoint('b')); });
  const current = await readFile(f.paths.registry, 'utf8');
  const formatted = JSON.stringify(endpoint('b'), null, 2);
  const changed = current.replace(JSON.stringify(endpoint('b')), formatted);
  expect(changed).not.toBe(current);
  const temporary = f.paths.registry + '.fixture';
  await writeFile(temporary, changed, { mode: 0o600 });
  await rename(temporary, f.paths.registry);
  await undoHerdrUpgrade(f.request, f.parts);
  expect(await readFile(f.paths.registry, 'utf8')).toContain(`"endpoint":${formatted}`);
});

test('setup undo preserves an admission refreshed between checkpoint and staging', async () => {
  const f = await setupFixture();
  await writeFile(f.paths.registry, JSON.stringify({ version: 1, packageRoot: '/home/fixture', endpoint: endpoint('a') }));
  f.parts.stagePaneEndpoint = async (request: SetupRequest) => {
    await withPaneSourceRegistry(request.config.globalRoot, async (tx: PaneSourceRegistryTxn) => { await tx.setEndpoint(endpoint('b')); });
    return stagePaneEndpointInstallation(request.config.globalRoot, request.packageRoot);
  };
  await setupHerdr(f.request, f.parts);
  const newer = JSON.parse(await readFile(f.paths.registry, 'utf8'));
  await undoHerdrUpgrade(f.request, f.parts);
  const result = JSON.parse(await readFile(f.paths.registry, 'utf8'));
  expect(result.packageRoot).toBe('/home/fixture');
  expect(JSON.stringify(result.endpoint)).toBe(JSON.stringify(newer.endpoint));
  expect(JSON.stringify(result.previousEndpoint)).toBe(JSON.stringify(newer.previousEndpoint));
});

test('setup undo restores the registry when the admission is unchanged', async () => {
  const f = await setupFixture();
  const initial = JSON.stringify({ version: 1, packageRoot: '/home/fixture', endpoint: endpoint('a'), extra: 'keep' });
  await writeFile(f.paths.registry, initial);
  await setupHerdr(f.request, f.parts);
  await undoHerdrUpgrade(f.request, f.parts);
  expect(await readFile(f.paths.registry, 'utf8')).toBe(initial);
});

test('setup undo restores a legacy admission still owned by setup', async () => {
  const f = await setupFixture();
  const digest = 'a'.repeat(64);
  const initial = JSON.stringify({ version: 1, packageRoot: '/home/fixture', endpoint: { file: `endpoints/pane-endpoint-${digest}.mjs`, digest, protocol: 1 } });
  await writeFile(f.paths.registry, initial);
  await setupHerdr(f.request, f.parts);
  await undoHerdrUpgrade(f.request, f.parts);
  expect(JSON.parse(await readFile(f.paths.registry, 'utf8'))).toEqual(JSON.parse(initial));
});

test('setup undo removes a registry still exactly as setup created it', async () => {
  const f = await setupFixture();
  await unlink(f.paths.registry);
  await setupHerdr(f.request, f.parts);
  await undoHerdrUpgrade(f.request, f.parts);
  await expect(readFile(f.paths.registry)).rejects.toMatchObject({ code: 'ENOENT' });
});

test('setup undo refuses removal of a created registry after managed admission', async () => {
  const f = await setupFixture();
  await unlink(f.paths.registry);
  await setupHerdr(f.request, f.parts);
  await withPaneSourceRegistry(f.request.config.globalRoot, async (tx: PaneSourceRegistryTxn) => { await tx.setEndpoint(endpoint('b')); });
  const before = await values(f.all);
  await expect(undoHerdrUpgrade({ ...f.request, replaceChanged: true }, f.parts)).rejects.toMatchObject({ code: 'upgrade-registry-endpoint-conflict' });
  expect(await values(f.all)).toEqual(before);
});

test('setup undo refuses a created registry replaced before write observation', async () => {
  const f = await setupFixture();
  await unlink(f.paths.registry);
  const other = join(f.request.packageRoot, 'other-release');
  await mkdir(join(other, 'dist/herdr'), { recursive: true, mode: 0o700 });
  await writeFile(join(other, 'dist/herdr/pane-endpoint.mjs'), '/** @param {string} digest */ export function createProductionPaneEndpointPorts(digest) { return { protocol: 1, buildDigest: digest, other: true }; }', { mode: 0o600 });
  f.parts.stagePaneEndpoint = async (request: SetupRequest) => {
    const written = await stagePaneEndpointInstallation(request.config.globalRoot, request.packageRoot);
    await stagePaneEndpointInstallation(request.config.globalRoot, other);
    return written;
  };
  await setupHerdr(f.request, f.parts);
  const before = await values(f.all);
  await expect(undoHerdrUpgrade({ ...f.request, replaceChanged: true }, f.parts)).rejects.toMatchObject({ code: 'upgrade-registry-endpoint-conflict' });
  expect(await values(f.all)).toEqual(before);
});

test('setup undo refuses a newer release root observed after staging', async () => {
  const f = await setupFixture();
  await writeFile(f.paths.registry, JSON.stringify({ version: 1, packageRoot: '/home/fixture', endpoint: endpoint('a') }));
  const other = join(f.request.packageRoot, 'other-release');
  await mkdir(join(other, 'dist/herdr'), { recursive: true, mode: 0o700 });
  await writeFile(join(other, 'dist/herdr/pane-endpoint.mjs'), 'export const endpoint = 1;', { mode: 0o600 });
  f.parts.stagePaneEndpoint = async (request: SetupRequest) => {
    const written = await stagePaneEndpointInstallation(request.config.globalRoot, request.packageRoot);
    await stagePaneEndpointInstallation(request.config.globalRoot, other);
    return written;
  };
  await setupHerdr(f.request, f.parts);
  const before = await values(f.all);
  await expect(undoHerdrUpgrade({ ...f.request, replaceChanged: true }, f.parts)).rejects.toMatchObject({ code: 'upgrade-checkpoint-changed' });
  expect(await values(f.all)).toEqual(before);
});

test('setup undo refuses an endpoint conflict without changing files', async () => {
  const f = await setupFixture();
  const digest = 'a'.repeat(64);
  await writeFile(f.paths.registry, JSON.stringify({ version: 1, packageRoot: '/home/fixture', endpoint: { file: `endpoints/pane-endpoint-${digest}.mjs`, digest, protocol: 1 } }));
  await setupHerdr(f.request, f.parts);
  await withPaneSourceRegistry(f.request.config.globalRoot, async (tx: PaneSourceRegistryTxn) => { await tx.setEndpoint(endpoint('b')); });
  const before = await values(f.all);
  await expect(undoHerdrUpgrade({ ...f.request, replaceChanged: true }, f.parts)).rejects.toMatchObject({ code: 'upgrade-registry-endpoint-conflict' });
  expect(await values(f.all)).toEqual(before);
});
