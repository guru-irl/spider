// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { afterEach, expect, test, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:net';
import { join } from 'node:path';
import { paths } from '@spider/db-core';
import { HerdrError } from '../../../herdr/src/client/parse.js';
import { inspectPaneInstallation, inspectPaneServiceBuild } from '../herdr/pane-doctor.js';
import { createProductionHerdrCliPorts } from '../herdr/ports.js';
import type { SetupRequest } from '../../../herdr/src/setup/installer.js';
test.each([
  ['pane-installation-missing', 'rerun spider herdr setup on box.invalid'],
  ['pane-endpoint-build-mismatch', 'rerun spider herdr setup on box.invalid'],
  ['pane-installation-unsafe', 'redeploy spider on box.invalid'],
  ['pane-endpoint-protocol-mismatch', 'redeploy spider on box.invalid'],
])('doctor reports %s with safe repair guidance', async (code, repair) => {
  const probe = vi.fn(async () => { throw new HerdrError(code, 'private-source-cwd/private-session-file'); });
  const report = await inspectPaneInstallation('box.invalid', probe);
  expect(report.failures).toEqual([{ item: 'pane-installation', code, message: 'Pane endpoint on box.invalid is unavailable or incompatible.', repair }]);
  expect(probe).toHaveBeenCalledTimes(1); expect(JSON.stringify(report)).not.toContain('private-source');
});
test('an unavailable diagnostic probe does not pretend compatibility or expose source details', async () => {
  const report = await inspectPaneInstallation('box.invalid', async () => { throw new Error('private-source-cwd'); });
  expect(report.failures).toEqual([]); expect(report.warnings?.[0].code).toBe('pane-endpoint-inspection-unavailable'); expect(JSON.stringify(report)).not.toContain('private-source');
});

const roots: string[] = [];
const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))));
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});
async function buildFixture(build: unknown | 'no-socket') {
  const base = join(paths.scratch('worktree', process.cwd()), 'bd');
  await mkdir(base, { recursive: true });
  const root = await mkdtemp(join(base, 'd-')); roots.push(root);
  const serviceRoot = join(root, 'herdr', 'panes');
  await mkdir(serviceRoot, { recursive: true, mode: 0o700 });
  const packageRoot = join(root, 'pkg');
  await mkdir(join(packageRoot, 'dist', 'herdr'), { recursive: true });
  await writeFile(join(packageRoot, 'dist', 'herdr', 'cli.mjs'), 'installed build');
  const digest = createHash('sha256').update('installed build').digest('hex');
  let connections = 0;
  if (build !== 'no-socket') {
    const server = createServer(socket => {
      connections++;
      socket.once('data', () => socket.end(JSON.stringify({ version: 1, kind: 'outcome', outcome: { status: 'pending', reason: 'operation-unknown', presentation: null }, ...(build === undefined ? {} : { serviceBuild: build === 'matching' ? { entrySha256: digest, startedAt: '2026-01-01T00:00:00.000Z', pid: 123 } : build }) }) + '\n'));
    });
    servers.push(server);
    await new Promise<void>((resolve, reject) => server.once('error', reject).listen(join(serviceRoot, 'service.sock'), resolve));
  }
  return { root: serviceRoot, globalRoot: root, packageRoot, connections: () => connections };
}
test('matching running service build is silent', async () => {
  const f = await buildFixture('matching');
  expect(await inspectPaneServiceBuild(f.root, f.packageRoot)).toEqual({ failures: [] });
});
test('different running service build warns with a safe graceful restart', async () => {
  const f = await buildFixture({ entrySha256: 'a'.repeat(64), startedAt: '2026-01-01T00:00:00.000Z', pid: 123 });
  const report = await inspectPaneServiceBuild(f.root, f.packageRoot);
  expect(report.failures).toEqual([]);
  expect(report.warnings).toHaveLength(1);
  expect(report.warnings?.[0]).toMatchObject({ code: 'pane-service-build-stale', repair: expect.stringMatching(/exactly one process.*entire command.*lsof.*only that PID.*SIGTERM/i) });
  expect(report.warnings?.[0].repair).toMatch(/kill -TERM/);
});
test('old service without build identity warns', async () => {
  const f = await buildFixture(undefined);
  const report = await inspectPaneServiceBuild(f.root, f.packageRoot);
  expect(report.failures).toEqual([]);
  expect(report.warnings?.[0]).toMatchObject({ code: 'pane-service-build-unknown', message: expect.stringMatching(/predates.*build check/i) });
});
test('no service socket is silent', async () => {
  const f = await buildFixture('no-socket');
  expect(await inspectPaneServiceBuild(f.root, f.packageRoot)).toEqual({ failures: [] });
});
test('malformed build identity is treated as missing', async () => {
  const f = await buildFixture({ entrySha256: 42, startedAt: null, pid: 'x' });
  const report = await inspectPaneServiceBuild(f.root, f.packageRoot);
  expect(report.failures).toEqual([]);
  expect(report.warnings?.[0].code).toBe('pane-service-build-unknown');
});

test('production doctor includes the running service warning', async () => {
  const f = await buildFixture({ entrySha256: 'a'.repeat(64), startedAt: '2026-01-01T00:00:00.000Z', pid: 123 });
  const request = { config: { globalRoot: f.globalRoot, core: { binary: 'unused' } } } as unknown as SetupRequest;
  const ports = createProductionHerdrCliPorts(f.packageRoot, {});
  try {
    const result = await (await ports.doctorParts(request)).inspect('pane-helper', request);
    expect(result.failures).toEqual([]);
    expect(result.warnings).toContainEqual(expect.objectContaining({ code: 'pane-service-build-stale' }));
  } finally { await ports.dispose(); }
});

test('an absent service keeps the existing helper warning without adding a build warning', async () => {
  const f = await buildFixture('no-socket');
  const request = { config: { globalRoot: f.globalRoot, core: { binary: 'unused' } } } as unknown as SetupRequest;
  const ports = createProductionHerdrCliPorts(f.packageRoot, {});
  try {
    const result = await (await ports.doctorParts(request)).inspect('pane-helper', request);
    expect(result.failures).toEqual([]);
    expect(result.warnings).toEqual([{ item: 'pane-helper', code: 'pane-helper-missing', message: 'Presentation helper has not been started.', repair: 'Open the machine picker to request a presentation explicitly.' }]);
  } finally { await ports.dispose(); }
});

test('an absent service does not hide unsafe presentation cache permissions', async () => {
  const f = await buildFixture('no-socket');
  await chmod(f.root, 0o755);
  const request = { config: { globalRoot: f.globalRoot, core: { binary: 'unused' } } } as unknown as SetupRequest;
  const ports = createProductionHerdrCliPorts(f.packageRoot, {});
  try {
    const result = await (await ports.doctorParts(request)).inspect('pane-helper', request);
    expect(result.failures).toContainEqual(expect.objectContaining({ code: 'pane-cache-unsafe' }));
  } finally { await ports.dispose(); }
});

test('an unsafe presentation directory gets no build probe connection', async () => {
  const f = await buildFixture({ entrySha256: 'a'.repeat(64), startedAt: '2026-01-01T00:00:00.000Z', pid: 123 });
  await chmod(f.root, 0o755);
  const request = { config: { globalRoot: f.globalRoot, core: { binary: 'unused' } } } as unknown as SetupRequest;
  const ports = createProductionHerdrCliPorts(f.packageRoot, {});
  try {
    const result = await (await ports.doctorParts(request)).inspect('pane-helper', request);
    expect(result.failures).toContainEqual(expect.objectContaining({ code: 'pane-cache-unsafe' }));
    expect(result.warnings ?? []).not.toContainEqual(expect.objectContaining({ code: expect.stringMatching(/^pane-service-build-/) }));
    expect(f.connections()).toBe(0);
  } finally { await ports.dispose(); }
});
