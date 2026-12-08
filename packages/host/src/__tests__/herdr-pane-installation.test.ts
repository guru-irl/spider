// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import { chmod, cp, lstat, mkdir, readdir, readFile, link, readlink, rename, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { expect, test, vi } from 'vitest';
import * as installation from '../herdr/pane-installation.js';
import { PANE_PACKAGE_FILES } from '../../../herdr/src/panes/package-layout.js';
import { PANE_ENDPOINT_BOOTSTRAP, stagePaneEndpointInstallation, recordPaneInstallation, probeLocalPaneEndpoint } from '../herdr/pane-installation.js';
import { fixtureRoot, syntheticRelease } from './herdr-pane-installation-fixture.js';
import { createProductionPaneEndpointPorts } from '../herdr/bin/pane-endpoint.js';
import { handleRemotePaneRequest } from '../herdr/pane-endpoint.js';
import { inspectPaneInstallation } from '../herdr/pane-doctor.js';
import { PANE_PACKAGE_INSTALLER, type PanePackageReceipt } from '../herdr/pane-package-installer.js';
import { readPanePackage, type PanePackage } from '../herdr/pane-package.js';
import { createRemotePaneInventoryReader } from '../../../herdr/src/panes/inventory.js';
vi.mock('node:fs/promises', async (importOriginal: <T>() => Promise<T>) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, rename: vi.fn(actual.rename) };
});
const endpointFile = (digest: string) => `endpoints/pane-endpoint-${digest}.mjs`;
const newStagedPath = (f: { root: string; digest: string }) => join(f.root, 'herdr', endpointFile(f.digest));
const legacyStagedPath = (f: { packageRoot: string; digest: string }) => join(f.packageRoot, 'dist/herdr', `pane-endpoint-${f.digest}.mjs`);
async function fixture(protocol = 1, reportedDigest?: string, options: {
  source?: (root: string) => string;
  files?: boolean;
  fresh?: boolean;
} = {}) {
  const root = fixtureRoot();
  const packageRoot = join(root, 'package'), registry = join(root, 'herdr/installation.json'), marker = join(root, 'effects');
  await mkdir(join(root, 'herdr/endpoints'), { recursive: true, mode: 0o700 }); await mkdir(join(packageRoot, 'dist/herdr'), { recursive: true, mode: 0o700 });
  const bytes = Buffer.from(`import{appendFileSync}from'node:fs';export const createProductionPaneEndpointPorts=()=>({protocol:${protocol},buildDigest:DIGEST});export const runPaneEndpointCli=async(args,create)=>{const p=await create(),r=JSON.parse(args[1]);if(r.op==='handshake')return JSON.stringify({version:1,op:'handshake',protocol:p.protocol,buildDigest:p.buildDigest});appendFileSync(${JSON.stringify(marker)},'effect');return JSON.stringify({version:1,op:'renew-viewers',renewed:[]})};`);
  // Digest is supplied to the production factory, not embedded in its own bytes.
  const code = options.source?.(root) ?? bytes.toString().replace('()=>({protocol:', '(digest)=>({protocol:').replace('buildDigest:DIGEST', reportedDigest ? `buildDigest:${JSON.stringify(reportedDigest)}` : 'buildDigest:digest');
  if (options.files) for (const path of PANE_PACKAGE_FILES) {
    if (path !== 'dist/herdr/pane-endpoint.mjs') await writeFile(join(packageRoot, path), path === 'package.json' ? '{}' : `// ${path}\n`, { mode: 0o600 });
  }
  await writeFile(join(packageRoot, 'dist/herdr/pane-endpoint.mjs'), code, { mode: 0o600 });
  const digest = createHash('sha256').update(code).digest('hex');
  await chmod(join(root, 'herdr'), 0o700);
  if (!options.fresh) {
    await writeFile(newStagedPath({ root, digest }), code, { mode: 0o600 });
    await writeFile(registry, JSON.stringify({ version: 1, packageRoot, endpoint: { file: endpointFile(digest), digest, protocol: 1 } }), { mode: 0o600 });
  }
  const run = (wanted = digest, expectedProtocol = 1) => spawnSync(process.execPath, ['-e', PANE_ENDPOINT_BOOTSTRAP, wanted, String(expectedProtocol), JSON.stringify({ version: 1, op: 'renew-viewers', leases: [] })], { env: { ...process.env, SPIDER_GLOBAL_ROOT: root }, encoding: 'utf8', timeout: 5000 });
  return { root, packageRoot, registry, marker, digest, run };
}
test('setup publishes a private immutable endpoint outside the build tree', async () => {
  const f = await fixture(), staged = newStagedPath(f);
  await rm(join(f.root, 'herdr/endpoints'), { recursive: true });
  expect(await stagePaneEndpointInstallation(f.root, f.packageRoot)).toContain(staged);
  const before = await stat(staged);
  expect(before.mode & 0o777).toBe(0o600);
  expect((await stat(join(f.root, 'herdr/endpoints'))).mode & 0o777).toBe(0o700);
  expect(await stagePaneEndpointInstallation(f.root, f.packageRoot)).toEqual([]);
  expect((await stat(staged)).ino).toBe(before.ino);
  expect(await readdir(join(f.root, 'herdr/endpoints'))).toEqual([`pane-endpoint-${f.digest}.mjs`]);
});

test('setup and the installed endpoint accept an existing mode 0755 Herdr state directory', async () => {
  const f = await fixture(), directory = join(f.root, 'herdr'), staged = newStagedPath(f);
  await chmod(directory, 0o755);
  await rm(staged);
  expect(await stagePaneEndpointInstallation(f.root, f.packageRoot)).toContain(staged);
  await expect(probeLocalPaneEndpoint(f.root, f.packageRoot)).resolves.toBeUndefined();
  const reply = f.run();
  expect(reply.status, reply.stderr).toBe(0);
  expect(await readFile(f.marker, 'utf8')).toBe('effect');
  expect((await stat(directory)).mode & 0o777).toBe(0o755);
});

test.each(['directory', 'file'] as const)('a loosened endpoint store %s is refused without request effects', async target => {
  const f = await fixture(), path = target === 'directory' ? join(f.root, 'herdr/endpoints') : newStagedPath(f);
  await chmod(path, target === 'directory' ? 0o755 : 0o644);
  await expect(stagePaneEndpointInstallation(f.root, f.packageRoot)).rejects.toMatchObject({ code: 'pane-installation-unsafe' });
  await expect(probeLocalPaneEndpoint(f.root, f.packageRoot)).rejects.toMatchObject({ code: 'pane-installation-unsafe' });
  const reply = f.run();
  expect(reply.status).toBe(1);
  expect(JSON.parse(reply.stderr)).toMatchObject({ code: 'pane-installation-unsafe' });
  await expect(stat(f.marker)).rejects.toMatchObject({ code: 'ENOENT' });
});

test('a rebuild that empties dist leaves the staged endpoint and local doctor available', async () => {
  const f = await fixture();
  await stagePaneEndpointInstallation(f.root, f.packageRoot);
  const dist = join(f.packageRoot, 'dist');
  await rm(dist, { recursive: true }); await mkdir(dist);
  const before = await readFile(f.registry);
  await expect(inspectPaneInstallation('local', () => probeLocalPaneEndpoint(f.root, f.packageRoot))).resolves.toEqual({ failures: [] });
  const result = f.run();
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout).op).toBe('renew-viewers');
  expect(await readFile(f.registry)).toEqual(before);
  expect(await readdir(dist)).toEqual([]);
});

test('one setup migrates the old dist-relative registry even if the staged copy was lost', async () => {
  const f = await fixture();
  const legacy = { version: 1, packageRoot: f.packageRoot, endpoint: { file: `pane-endpoint-${f.digest}.mjs`, digest: f.digest, protocol: 1 } };
  await writeFile(f.registry, JSON.stringify(legacy));
  await rm(newStagedPath(f));
  await writeFile(legacyStagedPath(f), await readFile(join(f.packageRoot, 'dist/herdr/pane-endpoint.mjs')), { mode: 0o600 });
  const before = f.run();
  expect(before.status).toBe(1);
  expect(JSON.parse(before.stderr)).toMatchObject({ code: 'pane-endpoint-build-mismatch', message: expect.stringMatching(/rerun .*setup/i) });
  await rm(legacyStagedPath(f));
  await stagePaneEndpointInstallation(f.root, f.packageRoot);
  expect(JSON.parse(await readFile(f.registry, 'utf8'))).toEqual({ ...legacy, endpoint: { ...legacy.endpoint, file: endpointFile(f.digest) } });
  expect(await readFile(newStagedPath(f))).toEqual(await readFile(join(f.packageRoot, 'dist/herdr/pane-endpoint.mjs')));
  await expect(stat(legacyStagedPath(f))).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(probeLocalPaneEndpoint(f.root, f.packageRoot)).resolves.toBeUndefined();
});

test.each(['missing', 'changed'] as const)('bootstrap tells the user to rerun setup for a %s staged file and never imports a fallback', async failure => {
  const f = await fixture(), source = join(f.packageRoot, 'dist/herdr/pane-endpoint.mjs');
  const markOnImport = `import{writeFileSync as mark}from'node:fs';mark(${JSON.stringify(f.marker)},'imported');\n`;
  const original = markOnImport + await readFile(source, 'utf8');
  const digest = createHash('sha256').update(original).digest('hex');
  // Both dist copies have matching bytes and would run an observable import effect.
  await writeFile(source, original);
  await writeFile(legacyStagedPath({ ...f, digest }), original, { mode: 0o600 });
  await writeFile(f.registry, JSON.stringify({ version: 1, packageRoot: f.packageRoot, endpoint: { file: endpointFile(digest), digest, protocol: 1 } }));
  const staged = newStagedPath({ ...f, digest });
  if (failure === 'changed') await writeFile(staged, original + '\n// changed', { mode: 0o600 });
  const result = f.run(digest);
  expect(result.status).toBe(1);
  expect(JSON.parse(result.stderr)).toMatchObject({ code: failure === 'missing' ? 'pane-installation-missing' : 'pane-endpoint-build-mismatch', message: expect.stringMatching(/rerun .*setup/i) });
  expect(result.stdout).toBe('');
  await expect(stat(f.marker)).rejects.toMatchObject({ code: 'ENOENT' });
  if (failure === 'missing') await expect(stat(staged)).rejects.toMatchObject({ code: 'ENOENT' });
});

test('setup prunes only after admission and retains the current and previous digests on rerun', async () => {
  const f = await fixture(), directory = join(f.root, 'herdr/endpoints'), source = join(f.packageRoot, 'dist/herdr/pane-endpoint.mjs');
  const original = await readFile(source, 'utf8');
  const publish = async (label: string) => {
    const bytes = original + `\n// ${label}`;
    await writeFile(source, bytes);
    await stagePaneEndpointInstallation(f.root, f.packageRoot);
    return `pane-endpoint-${createHash('sha256').update(bytes).digest('hex')}.mjs`;
  };
  const first = await publish('first');
  const second = await publish('second');
  const before = await readFile(f.registry);
  // Failed admission must not retire the previous file or change the registry.
  await writeFile(source, original.replace('protocol:1', 'protocol:2'));
  await expect(stagePaneEndpointInstallation(f.root, f.packageRoot)).rejects.toMatchObject({ code: 'pane-endpoint-protocol-mismatch' });
  expect(await readFile(f.registry)).toEqual(before);
  expect(await readdir(directory)).toEqual(expect.arrayContaining([first, second]));
  const third = await publish('third');
  expect((await readdir(directory)).sort()).toEqual([second, third].sort());
  await expect(stagePaneEndpointInstallation(f.root, f.packageRoot)).resolves.toEqual([]);
  expect((await readdir(directory)).sort()).toEqual([second, third].sort());
});

test('installed endpoint checks digest and protocol before source action', async () => {
  const f = await fixture(); const reply = f.run(); expect(reply.status).toBe(0); expect(JSON.parse(reply.stdout).op).toBe('renew-viewers'); expect(await readFile(f.marker, 'utf8')).toBe('effect');
});
test.each(['missing-registry', 'missing-root', 'missing-endpoint', 'unsafe-registry', 'unsafe-root', 'digest', 'protocol'])('installed endpoint %s refuses without effects', async failure => {
  const f = await fixture(failure === 'protocol' ? 2 : 1);
  if (failure === 'missing-registry') await rm(f.registry);
  if (failure === 'missing-root') await rm(f.packageRoot, { recursive: true });
  if (failure === 'missing-endpoint') await rm(newStagedPath(f));
  if (failure === 'unsafe-registry') await chmod(f.registry, 0o644);
  if (failure === 'unsafe-root') {
    // The system root exists but is not owned by the interactive user.
    if (process.getuid?.() === 0) { await chmod(f.packageRoot, 0o777); } else await writeFile(f.registry, JSON.stringify({ version: 1, packageRoot: '/' }));
  }
  const reply = f.run(failure === 'digest' ? 'f'.repeat(64) : f.digest);
  expect(reply.status).toBe(1); expect(reply.stderr).toMatch(/pane-(installation-(missing|unsafe)|endpoint-(build|protocol)-mismatch)/);
  await expect(readFile(f.marker)).rejects.toMatchObject({ code: 'ENOENT' });
});

test('explicit local setup stages from its owned installation and records a verified private digest', async () => {
  const f = await fixture(), staged = newStagedPath(f);
  await rm(staged); await writeFile(f.registry, JSON.stringify({ version: 1, packageRoot: f.packageRoot }), { mode: 0o600 });
  const writes = await stagePaneEndpointInstallation(f.root, f.packageRoot);
  expect(writes).toContain(staged); expect(await readFile(staged)).toEqual(await readFile(join(f.packageRoot, 'dist/herdr/pane-endpoint.mjs')));
  const registry = JSON.parse(await readFile(f.registry, 'utf8')); expect(registry.endpoint).toEqual({ file: endpointFile(f.digest), digest: f.digest, protocol: 1 });
  await expect((await import('node:fs/promises')).stat(f.registry).then(s => s.mode & 0o777)).resolves.toBe(0o600);
  expect(await stagePaneEndpointInstallation(f.root, f.packageRoot)).toEqual([]);
  expect(await readFile(f.marker).catch(() => null)).toBeNull();
});

test('setup quarantines a corrupted staged file and publishes a private verified replacement', async () => {
  const f = await fixture(), staged = newStagedPath(f), directory = join(f.root, 'herdr/endpoints');
  await writeFile(staged, 'corrupted endpoint');
  expect(await stagePaneEndpointInstallation(f.root, f.packageRoot)).toContain(staged);
  expect(await readFile(staged)).toEqual(await readFile(join(f.packageRoot, 'dist/herdr/pane-endpoint.mjs')));
  const quarantined = (await readdir(directory)).filter(name => name !== `pane-endpoint-${f.digest}.mjs`);
  expect(quarantined).toHaveLength(1);
  expect(await readFile(join(directory, quarantined[0]), 'utf8')).toBe('corrupted endpoint');
  expect((await stat(join(directory, quarantined[0]))).mode & 0o777).toBe(0o600);
  expect((await stat(staged)).mode & 0o777).toBe(0o600);
  expect((await stat(directory)).mode & 0o777).toBe(0o700);
  await expect(probeLocalPaneEndpoint(f.root, f.packageRoot)).resolves.toBeUndefined();
  await expect(stagePaneEndpointInstallation(f.root, f.packageRoot)).resolves.toEqual([]);
});

test('setup resumes if publication fails after quarantine', async () => {
  const f = await fixture(), staged = newStagedPath(f), actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  await writeFile(staged, 'corrupted endpoint');
  vi.mocked(fs.rename).mockImplementation(async (from: Parameters<typeof fs.rename>[0], to: Parameters<typeof fs.rename>[1]) => {
    if (to === staged) throw Object.assign(new Error('publication failed'), { code: 'EIO' });
    return actual.rename(from, to);
  });
  try { await expect(stagePaneEndpointInstallation(f.root, f.packageRoot)).rejects.toThrow('publication failed'); }
  finally { vi.mocked(fs.rename).mockImplementation(actual.rename); }
  await expect(readFile(staged)).rejects.toMatchObject({ code: 'ENOENT' });
  const quarantine = (await readdir(join(f.root, 'herdr/endpoints'))).find(name => name.includes('.quarantine-'));
  expect(quarantine).toBeDefined();
  expect(await readFile(join(f.root, 'herdr/endpoints', quarantine!), 'utf8')).toBe('corrupted endpoint');
  expect(await stagePaneEndpointInstallation(f.root, f.packageRoot)).toContain(staged);
  await expect(probeLocalPaneEndpoint(f.root, f.packageRoot)).resolves.toBeUndefined();
});

test('doctor names the corrupted file when setup cannot quarantine it', async () => {
  const f = await fixture(), staged = newStagedPath(f), actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  await writeFile(staged, 'corrupted endpoint');
  vi.mocked(fs.rename).mockImplementation(async (from: Parameters<typeof fs.rename>[0], to: Parameters<typeof fs.rename>[1]) => {
    if (from === staged) throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
    return actual.rename(from, to);
  });
  try {
    await expect(stagePaneEndpointInstallation(f.root, f.packageRoot)).rejects.toMatchObject({ code: 'pane-endpoint-build-mismatch', message: expect.stringContaining(staged) });
    const report = await inspectPaneInstallation('local', () => probeLocalPaneEndpoint(f.root, f.packageRoot));
    expect(report.failures).toHaveLength(1);
    expect(report.failures[0].repair).toContain(staged);
    expect(report.failures[0].repair).toMatch(/remove/i);
    expect(await readFile(staged, 'utf8')).toBe('corrupted endpoint');
  } finally { vi.mocked(fs.rename).mockImplementation(actual.rename); }
});

test('doctor names a corrupted new-build file even when the registered endpoint is older', async () => {
  const f = await fixture(), source = join(f.packageRoot, 'dist/herdr/pane-endpoint.mjs');
  const newer = (await readFile(source, 'utf8')) + '\n// newer build';
  await writeFile(source, newer);
  const digest = createHash('sha256').update(newer).digest('hex'), staged = newStagedPath({ ...f, digest });
  await writeFile(staged, 'corrupted new endpoint', { mode: 0o600 });
  const report = await inspectPaneInstallation('local', () => probeLocalPaneEndpoint(f.root, f.packageRoot));
  expect(report.failures).toHaveLength(1);
  expect(report.failures[0].repair).toContain(staged);
  expect(report.failures[0].repair).toMatch(/remove/i);
});

test('doctor names a corrupted build file before the first endpoint is registered', async () => {
  const f = await fixture(), staged = newStagedPath(f);
  await writeFile(f.registry, JSON.stringify({ version: 1, packageRoot: f.packageRoot }));
  await writeFile(staged, 'corrupted endpoint');
  const report = await inspectPaneInstallation('local', () => probeLocalPaneEndpoint(f.root, f.packageRoot));
  expect(report.failures).toHaveLength(1);
  expect(report.failures[0].repair).toContain(staged);
  expect(report.failures[0].repair).toMatch(/remove/i);
});

test('endpoint planning lists publication paths without writing and recognizes an unchanged installation', async () => {
  const f = await fixture(), staged = newStagedPath(f);
  await rm(staged); await writeFile(f.registry, JSON.stringify({ version: 1, packageRoot: f.packageRoot }), { mode: 0o600 });
  const before = await readFile(f.registry), info = await stat(f.registry);
  const plan = await installation.planPaneEndpointInstallation?.(f.root, f.packageRoot);
  const source = await readFile(join(f.packageRoot, 'dist/herdr/pane-endpoint.mjs'));
  const registry = Buffer.from(JSON.stringify({ version: 1, packageRoot: f.packageRoot, endpoint: { file: endpointFile(f.digest), digest: f.digest, protocol: 1 } }));
  expect(plan).toEqual({ paths: [staged, f.registry], changed: true, files: [
    { path: staged, bytes: source, expected: null, mode: 0o600 },
    { path: f.registry, bytes: registry, expected: createHash('sha256').update(before).digest('hex'), mode: 0o600 },
  ] });
  expect(await readFile(f.registry)).toEqual(before);
  expect((await stat(f.registry)).ino).toBe(info.ino);
  await expect(readFile(staged)).rejects.toMatchObject({ code: 'ENOENT' });
  await stagePaneEndpointInstallation(f.root, f.packageRoot);
  expect(await installation.planPaneEndpointInstallation(f.root, f.packageRoot)).toEqual({ paths: [staged, f.registry], changed: false, files: [
    { path: staged, bytes: source, expected: f.digest, mode: 0o600 },
    { path: f.registry, bytes: registry, expected: createHash('sha256').update(registry).digest('hex'), mode: 0o600 },
  ] });
});

test('doctor warns when the staged endpoint predates the installed build', async () => {
  const f = await fixture(), source = join(f.packageRoot, 'dist/herdr/pane-endpoint.mjs');
  const before = await readFile(f.registry);
  expect(await inspectPaneInstallation('local', () => probeLocalPaneEndpoint(f.root, f.packageRoot))).toEqual({ failures: [] });
  await writeFile(source, (await readFile(source, 'utf8')) + '\n// newer build');
  const report = await inspectPaneInstallation('local', () => probeLocalPaneEndpoint(f.root, f.packageRoot));
  expect(report.failures).toEqual([]);
  expect(report.warnings).toEqual([{ item: 'pane-installation', code: 'pane-endpoint-stale', message: expect.stringMatching(/pane endpoint.*differs from the installed build/i), repair: expect.stringMatching(/rerun.*setup/i) }]);
  expect(await readFile(f.registry)).toEqual(before);
  expect(await readFile(f.marker).catch(() => null)).toBeNull();
});

test('local installation probe handshakes without source effects or registry writes', async () => {
  const f = await fixture(), before = await readFile(f.registry);
  await probeLocalPaneEndpoint(f.root, f.packageRoot);
  expect(await readFile(f.registry)).toEqual(before); expect(await readFile(f.marker).catch(() => null)).toBeNull();
});

test('a removed local package is an installation failure rather than an unknown probe', async () => {
  const f = await fixture(); await rm(f.packageRoot, { recursive: true });
  await expect(probeLocalPaneEndpoint(f.root, f.packageRoot)).rejects.toMatchObject({ code: 'pane-installation-missing' });
});

test('concurrent explicit setup and activation preserve the verified endpoint registration', async () => {
  const f = await fixture(), staged = newStagedPath(f); await rm(staged);
  await writeFile(f.registry, JSON.stringify({ version: 1, packageRoot: f.packageRoot }), { mode: 0o600 });
  await Promise.all([stagePaneEndpointInstallation(f.root, f.packageRoot), stagePaneEndpointInstallation(f.root, f.packageRoot), ...Array.from({ length: 4 }, () => recordPaneInstallation(f.root, f.packageRoot))]);
  expect(JSON.parse(await readFile(f.registry, 'utf8')).endpoint.digest).toBe(f.digest); expect(await stagePaneEndpointInstallation(f.root, f.packageRoot)).toEqual([]);
});
test('explicit setup refuses an unsafe registry before copying an endpoint', async () => {
  const f = await fixture(), staged = newStagedPath(f); await rm(staged); await chmod(f.registry, 0o644);
  await expect(stagePaneEndpointInstallation(f.root, f.packageRoot)).rejects.toMatchObject({ code: 'pane-installation-unsafe' });
  await expect(readFile(staged)).rejects.toMatchObject({ code: 'ENOENT' });
});

test('explicit setup names an unsafe private registry directory without following it', async () => {
  const f = await fixture(), { rename, symlink } = await import('node:fs/promises'), root = join(f.root, 'herdr'), moved = join(f.root, 'retained-herdr');
  const staged = newStagedPath(f); await rm(staged); await rename(root, moved); await symlink(moved, root);
  await expect(stagePaneEndpointInstallation(f.root, f.packageRoot)).rejects.toMatchObject({ code: 'pane-installation-unsafe' });
  await expect(readFile(staged)).rejects.toMatchObject({ code: 'ENOENT' });
});

test('setup moves the release root without rewriting a managed admission', async () => {
  const previous = await fixture(), current = await fixture();
  const endpoint = { package: `packages/${'a'.repeat(64)}`, file: endpointPath, digest: current.digest, protocol: 1, extra: 'retained' };
  const prior = { package: `packages/${'b'.repeat(64)}`, file: endpointPath, digest: previous.digest, protocol: 1 };
  const entry = { version: 1, packageRoot: previous.packageRoot, endpoint, previousEndpoint: prior, previousDigest: 'c'.repeat(64), extra: 'retained' };
  await writeFile(previous.registry, JSON.stringify(entry));
  await stagePaneEndpointInstallation(previous.root, current.packageRoot);
  expect(JSON.parse(await readFile(previous.registry, 'utf8'))).toEqual({ ...entry, packageRoot: current.packageRoot });
});

test('setup replaces an earlier package root and digest with the current installation', async () => {
  const previous = await fixture(), current = await fixture();
  const entry = join(current.packageRoot, 'dist/herdr/pane-endpoint.mjs');
  await writeFile(entry, (await readFile(entry, 'utf8')) + '\n// current package\n');
  const digest = createHash('sha256').update(await readFile(entry)).digest('hex');
  await stagePaneEndpointInstallation(previous.root, current.packageRoot);
  expect(JSON.parse(await readFile(previous.registry, 'utf8'))).toEqual({ version: 1, packageRoot: current.packageRoot, endpoint: { file: endpointFile(digest), digest, protocol: 1 }, previousDigest: previous.digest });
  await probeLocalPaneEndpoint(previous.root, current.packageRoot);
  await expect(probeLocalPaneEndpoint(previous.root, previous.packageRoot)).rejects.toMatchObject({ code: 'pane-endpoint-build-mismatch' });
});
test('a rejected replacement endpoint preserves the previous admitted installation', async () => {
  const previous = await fixture(), rejected = await fixture(2), before = await readFile(previous.registry);
  await expect(stagePaneEndpointInstallation(previous.root, rejected.packageRoot)).rejects.toMatchObject({ code: 'pane-endpoint-protocol-mismatch' });
  expect(await readFile(previous.registry)).toEqual(before);
  await probeLocalPaneEndpoint(previous.root, previous.packageRoot);
});
test('activation can report an unsafe package without throwing or changing admission', async () => {
  const f = await fixture(), before = await readFile(f.registry), failures: unknown[] = [];
  await chmod(f.packageRoot, 0o775);
  await recordPaneInstallation(f.root, f.packageRoot, error => { failures.push(error); });
  expect(failures).toHaveLength(1);
  expect(await readFile(f.registry)).toEqual(before);
  expect(f.run().status).toBe(1);
});
test('doctor gives an executable permission repair for a umask 002 deployment', async () => {
  const f = await fixture(), deployed = join(f.root, "deployed package's files");
  expect(spawnSync(process.execPath, ['-e', 'process.umask(0o002);require("node:fs").mkdirSync(process.argv[1])', deployed]).status).toBe(0);
  expect((await stat(deployed)).mode & 0o777).toBe(0o775);
  await cp(join(f.packageRoot, 'dist'), join(deployed, 'dist'), { recursive: true });
  await chmod(join(deployed, 'dist'), 0o775); await chmod(join(deployed, 'dist/herdr'), 0o775);
  const probe = () => probeLocalPaneEndpoint(f.root, deployed);
  const report = await inspectPaneInstallation('local', probe);
  expect(report.failures[0]?.code).toBe('pane-installation-unsafe');
  expect(report.failures[0]?.repair).toContain('chmod go-w ');
  expect(report.failures[0]?.repair).toContain('dist/herdr');
  const repaired = spawnSync('/bin/sh', ['-c', report.failures[0]!.repair], { encoding: 'utf8' });
  expect(repaired.status, repaired.stderr).toBe(0);
  await stagePaneEndpointInstallation(f.root, deployed);
  expect(await inspectPaneInstallation('local', probe)).toEqual({ failures: [] });
});

test('the inventory reader checks installation before importing endpoint code', async () => {
  const f = await fixture(), endpoint = join(f.packageRoot, 'dist/herdr/pane-endpoint.mjs');
  await writeFile(endpoint, `import{writeFileSync as mark}from'node:fs';mark(${JSON.stringify(f.marker)},'imported');\n` + await readFile(endpoint, 'utf8'));
  await rm(f.registry);
  const machine = { key: 'box-1.invalid', alias: 'box-1.invalid', label: 'box-1.invalid', coreId: 'core-1' as never, machineId: null, state: 'connected' as const };
  const ports = { buildDigest: f.digest, resolveMachine: async () => ({ on: 'box-1.invalid', coreId: machine.coreId, nodePath: process.execPath, endpointPath: endpoint }), exec: async (_on: string, argv: readonly string[]) => {
    const result = spawnSync(argv[0], argv.slice(1), { env: { ...process.env, SPIDER_GLOBAL_ROOT: f.root }, encoding: 'buffer', timeout: 5000 });
    if (result.status !== 0) throw new Error('admission refused');
    return result.stdout;
  } };
  await expect(createRemotePaneInventoryReader(ports)(machine, null)).rejects.toThrow();
  await expect(readFile(f.marker)).rejects.toMatchObject({ code: 'ENOENT' });
});

test('source refuses a factory build mismatch before any request effect', async () => {
  const f = await fixture(1, 'd'.repeat(64)), result = f.run();
  expect(result.status).toBe(1); expect(result.stderr).toContain('pane-endpoint-build-mismatch'); expect(await readFile(f.marker).catch(() => null)).toBeNull();
});


const endpointPath = 'dist/herdr/pane-endpoint.mjs';
const viewerPath = 'dist/herdr/viewer.mjs';
const releaseKey = (label: string) => label.repeat(64);
const installerEndpoint = (root: string) => `
import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
appendFileSync(${JSON.stringify(join(root, 'imports'))}, readFileSync(new URL('./viewer.mjs', import.meta.url), 'utf8'));
export async function withPanePackageLock(root, kind, work) {
  const registry = join(root, 'herdr/installation.json');
  return work(kind === 'registry' && existsSync(registry) ? JSON.parse(readFileSync(registry)).packageRoot : null);
}
export async function stagePaneEndpointInstallation(root, packageRoot) {
  const failure = join(root, 'fail-stage');
  if (existsSync(failure)) {
    if (readFileSync(failure, 'utf8') === 'lock-occupied') throw { code: 'lock-occupied' };
    throw Error('stage failed');
  }
  const registry = join(root, 'herdr/installation.json');
  writeFileSync(registry + '.next', JSON.stringify({ version: 1, packageRoot }), { mode: 0o600 });
  renameSync(registry + '.next', registry);
}`;

async function installerFixture(fresh = false) {
  const f = await fixture(1, undefined, { source: installerEndpoint, files: true, fresh });
  const { modules, smoke } = await syntheticRelease(f.root, 'a');
  const packages = join(f.root, 'herdr/packages'), imports = join(f.root, 'imports');
  const pkg = await readPanePackage(f.packageRoot);
  const run = (input: Buffer = pkg.stdin, key = pkg.header.packageKey, target = modules, preload?: string) =>
    spawnSync(process.execPath, [...(preload ? ['--require', preload] : []), '-e', PANE_PACKAGE_INSTALLER, f.root, key], {
      env: { PATH: dirname(process.execPath), SPIDER_GLOBAL_ROOT: f.root, SPIDER_PANE_MODULES: target },
      input, encoding: 'utf8',
    });
  return { ...f, modules, smoke, packages, imports, pkg, run, dir: join(packages, pkg.header.packageKey) };
}

type InstallerResult = ReturnType<Awaited<ReturnType<typeof installerFixture>>['run']>;
function receipt(result: InstallerResult): PanePackageReceipt {
  expect(result.status, result.stderr).toBe(0);
  return JSON.parse(result.stdout);
}
function refused(result: InstallerResult, kind: string) {
  expect(result.status, result.stderr).toBe(1);
  expect(result.stdout).toBe('');
  expect(JSON.parse(result.stderr)).toEqual({ error: { kind } });
}
async function replaceBytes(path: string, bytes: string | Buffer) {
  const pending = path + '.next';
  await writeFile(pending, bytes, { mode: 0o600 });
  await rename(pending, path);
}
function replaceHeader(pkg: PanePackage, edit: (header: PanePackage['header']) => void) {
  const header = structuredClone(pkg.header);
  edit(header);
  const bytes = Buffer.from(JSON.stringify(header)), prefix = Buffer.alloc(4);
  prefix.writeUInt32BE(bytes.length);
  return Buffer.concat([prefix, bytes, pkg.stdin.subarray(4 + pkg.stdin.readUInt32BE(0))]);
}

test('publishes private files, reuses their inodes and quarantines invalid packages', async () => {
  const f = await installerFixture(true);
  const expected = { ok: true, packageKey: f.pkg.header.packageKey, endpointDigest: f.digest, reused: false, pruned: 0 };
  expect(receipt(f.run())).toEqual(expected);
  expect(JSON.parse(await readFile(f.registry, 'utf8')).packageRoot).toBe(f.dir);
  expect(await readFile(f.smoke, 'utf8')).toBe('open\nload\nclose\n');
  expect(await readFile(join(f.dir, '.complete.json'))).toEqual(f.pkg.stdin.subarray(4, 4 + f.pkg.stdin.readUInt32BE(0)));
  for (const dir of [f.packages, f.dir, join(f.dir, 'dist'), join(f.dir, 'dist/herdr')]) expect((await stat(dir)).mode & 0o777).toBe(0o700);
  for (const file of [...PANE_PACKAGE_FILES, '.complete.json']) expect((await stat(join(f.dir, file))).mode & 0o777).toBe(0o600);
  const endpoint = join(f.dir, endpointPath), inode = (await stat(endpoint)).ino;
  expect(receipt(f.run())).toEqual({ ...expected, reused: true });
  expect((await stat(endpoint)).ino).toBe(inode);

  await replaceBytes(join(f.dir, viewerPath), 'corrupt companion\n');
  await rm(f.imports);
  expect(receipt(f.run())).toEqual(expected);
  expect((await stat(endpoint)).ino).not.toBe(inode);
  const quarantine = (await readdir(f.packages)).filter(name => name.startsWith('.quarantine-'));
  expect(quarantine).toHaveLength(1);
  expect(await readFile(join(f.packages, quarantine[0], viewerPath), 'utf8')).toBe('corrupt companion\n');
  const imports = await readFile(f.imports, 'utf8'), verified = `// ${viewerPath}\n`;
  expect(imports).not.toContain('corrupt companion');
  expect(imports).toContain(verified);
  expect(imports.replaceAll(verified, '')).toBe('');
});

test('quarantines a final-key symlink without changing its package target', async () => {
  const f = await installerFixture(true);
  receipt(f.run());
  const sentinel = join(f.root, 'sentinel-package');
  await rename(f.dir, sentinel);
  await symlink(sentinel, f.dir);
  const before = await readPanePackage(sentinel);
  const marker = await readFile(join(sentinel, '.complete.json'));

  expect(receipt(f.run())).toMatchObject({ reused: false });
  const quarantines = (await readdir(f.packages)).filter(name => name.startsWith('.quarantine-'));
  expect(quarantines).toHaveLength(1);
  const quarantined = join(f.packages, quarantines[0]);
  expect((await lstat(quarantined)).isSymbolicLink()).toBe(true);
  expect(await readlink(quarantined)).toBe(sentinel);
  expect((await readPanePackage(sentinel)).stdin).toEqual(before.stdin);
  expect(await readFile(join(sentinel, '.complete.json'))).toEqual(marker);
  expect(await readlink(join(sentinel, 'node_modules'))).toBe(f.modules);
  expect((await lstat(f.dir)).isDirectory()).toBe(true);
});

test('sweeps old quarantines without following links and keeps the new one', async () => {
  const f = await installerFixture(true);
  receipt(f.run());
  await replaceBytes(join(f.dir, viewerPath), 'corrupt companion\n');
  const quarantine = (tag: number) => join(f.packages, `.quarantine-${f.pkg.header.packageKey}-00000000-0000-0000-0000-00000000000${tag}`);
  const old = quarantine(1), oldLink = quarantine(2), unsafe = quarantine(3);
  await mkdir(old, { mode: 0o700 });
  await writeFile(join(old, 'corrupt'), 'old bytes');
  const sentinel = join(f.root, 'quarantine-target');
  await mkdir(sentinel);
  await writeFile(join(sentinel, 'sentinel'), 'retained');
  await symlink(sentinel, oldLink);
  await mkdir(unsafe, { mode: 0o700 });
  const writable = join(unsafe, 'writable');
  await mkdir(writable);
  await chmod(writable, 0o770);
  await writeFile(join(writable, 'sentinel'), 'unsafe entry retained');

  expect(receipt(f.run())).toMatchObject({ reused: false, pruned: 2 });
  for (const removed of [old, oldLink]) await expect(lstat(removed)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await readdir(sentinel)).toEqual(['sentinel']);
  expect(await readFile(join(sentinel, 'sentinel'), 'utf8')).toBe('retained');
  const newest = (await readdir(f.packages)).filter(name => name.startsWith('.quarantine-') && join(f.packages, name) !== unsafe);
  expect(newest).toHaveLength(1);
  expect(await readFile(join(f.packages, newest[0], viewerPath), 'utf8')).toBe('corrupt companion\n');
  expect(receipt(f.run())).toMatchObject({ reused: true, pruned: 1 });
  await expect(lstat(join(f.packages, newest[0]))).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await readFile(join(writable, 'sentinel'), 'utf8')).toBe('unsafe entry retained');
});

test.each([
  ['bad path', 'pane-package-invalid'], ['duplicate path', 'pane-package-invalid'],
  ['out of order', 'pane-package-invalid'], ['truncated frame', 'pane-package-invalid'],
  ['zero header length', 'pane-package-invalid'], ['4097-byte header', 'pane-package-invalid'],
  ['header past the end of the frame', 'pane-package-invalid'],
  ['trailing frame', 'pane-package-invalid'], ['bad body hash', 'pane-package-hash-mismatch'],
  ['wrong argv key', 'pane-package-key-mismatch'], ['wrong recomputed key', 'pane-package-key-mismatch'],
  ['large frame', 'pane-package-too-large'], ['linked herdr', 'pane-package-unsafe'],
  ['linked packages', 'pane-package-unsafe'], ['writable packages', 'pane-package-unsafe'],
  ['missing modules', 'pane-package-modules-invalid'], ['wrong layout', 'pane-package-modules-invalid'],
  ['failed native load', 'pane-package-modules-invalid'], ['temp collision', 'pane-package-unsafe'],
])('installer refuses %s before import or admission', async (failure, kind) => {
  const f = await installerFixture(), before = await readFile(f.registry);
  const sentinel = join(f.root, 'link-target');
  await mkdir(sentinel);
  await writeFile(join(sentinel, 'sentinel'), 'retained');
  let input = f.pkg.stdin, key = f.pkg.header.packageKey, modules = f.modules, preload: string | undefined;
  if (failure === 'bad path') input = replaceHeader(f.pkg, h => { h.files[0].path = '../sentinel'; });
  if (failure === 'duplicate path') input = replaceHeader(f.pkg, h => { h.files[1].path = h.files[0].path; });
  if (failure === 'out of order') input = replaceHeader(f.pkg, h => { h.files.reverse(); });
  if (failure === 'truncated frame') input = input.subarray(0, -1);
  if (failure === 'zero header length' || failure === 'header past the end of the frame') {
    input = Buffer.from(input);
    input.writeUInt32BE(failure === 'zero header length' ? 0 : input.length - 4 + 1);
  }
  if (failure === '4097-byte header') {
    const end = 4 + input.readUInt32BE(0);
    input = Buffer.concat([input.subarray(0, end), Buffer.alloc(4097 - (end - 4), ' '), input.subarray(end)]);
    input.writeUInt32BE(4097);
  }
  if (failure === 'trailing frame') input = Buffer.concat([input, Buffer.from('!')]);
  if (failure === 'bad body hash') { input = Buffer.from(input); input[input.length - 1] ^= 1; }
  if (failure === 'wrong argv key') key = releaseKey('f');
  if (failure === 'wrong recomputed key') {
    key = releaseKey('f');
    input = replaceHeader(f.pkg, h => { h.packageKey = key; });
  }
  if (failure === 'large frame') {
    input = Buffer.alloc(6 * 1024 * 1024 + 1);
    f.pkg.stdin.copy(input);
  }
  if (failure === 'linked herdr') {
    await rename(join(f.root, 'herdr'), join(f.root, 'moved-herdr'));
    await symlink(join(f.root, 'moved-herdr'), join(f.root, 'herdr'));
  }
  if (failure === 'linked packages') await symlink(sentinel, f.packages);
  if (failure === 'writable packages') { await mkdir(f.packages); await chmod(f.packages, 0o770); }
  if (failure === 'missing modules') modules = join(f.root, 'spider-releases', releaseKey('b'), 'node_modules');
  if (failure === 'wrong layout') modules = sentinel;
  if (failure === 'failed native load') modules = (await syntheticRelease(f.root, 'b', true)).modules;
  if (failure === 'temp collision') {
    preload = join(f.root, 'collision.cjs');
    await writeFile(preload, `require('node:crypto').randomUUID = () => {
      const nonce = '00000000-0000-0000-0000-000000000001';
      require('node:fs').symlinkSync(${JSON.stringify(sentinel)}, ${JSON.stringify(join(f.packages, '.tmp-' + key + '-'))} + process.pid + '-' + nonce);
      return nonce;
    };`);
  }
  refused(f.run(input, key, modules, preload), kind);
  expect(await readFile(f.registry)).toEqual(before);
  await expect(lstat(f.imports)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await readdir(sentinel)).toEqual(['sentinel']);
  expect(await readFile(join(sentinel, 'sentinel'), 'utf8')).toBe('retained');
  if (failure === 'linked herdr') expect(await readlink(join(f.root, 'herdr'))).toBe(join(f.root, 'moved-herdr'));
  if (failure === 'linked packages') expect(await readlink(f.packages)).toBe(sentinel);
  if (failure === 'temp collision') {
    const names = await readdir(f.packages);
    expect(names).toHaveLength(1);
    expect(names[0]).toMatch(/^\.tmp-/);
    expect(await readlink(join(f.packages, names[0]))).toBe(sentinel);
  }
  if (failure === 'failed native load') expect(await readFile(f.smoke, 'utf8')).toBe('open\nload\nclose\n');
});

async function companionBuild(f: Awaited<ReturnType<typeof installerFixture>>, label: string) {
  await replaceBytes(join(f.packageRoot, viewerPath), `// ${label}\n`);
  return readPanePackage(f.packageRoot);
}

test('prunes old real package and temp directories without following links', async () => {
  const f = await installerFixture();
  const { modules: previousModules } = await syntheticRelease(f.root, 'c');
  expect(receipt(f.run(f.pkg.stdin, f.pkg.header.packageKey, previousModules))).toMatchObject({ pruned: 0 });
  const second = await companionBuild(f, 'second');
  expect(second.endpointDigest).toBe(f.pkg.endpointDigest);
  const obsolete = join(f.packages, releaseKey('e')), link = join(f.packages, releaseKey('f'));
  const deadPid = 2147483000, livePid = 2147483001;
  const temp = (pid: number, tag: string) => join(f.packages, `.tmp-${f.pkg.header.packageKey}-${pid}-00000000-0000-0000-0000-00000000000${tag}`);
  const dead = temp(deadPid, '1'), fresh = temp(deadPid, '2'), expiredLink = temp(deadPid, '3'), live = temp(livePid, '4');
  const expired = new Date('2000-01-01T00:00:00Z');
  for (const path of [obsolete, dead, fresh, live]) await mkdir(path, { mode: 0o700 });
  const sentinel = join(f.root, 'prune-target');
  await mkdir(sentinel);
  await writeFile(join(sentinel, 'sentinel'), 'retained');
  await symlink(sentinel, link);
  await symlink(sentinel, expiredLink);
  for (const path of [dead, live]) await utimes(path, expired, expired);
  await fs.lutimes(expiredLink, expired, expired);
  const preload = join(f.root, 'pid.cjs');
  await writeFile(preload, `const kill = process.kill;
    process.kill = (pid, signal) => {
      if (signal === 0 && pid === ${deadPid}) throw Object.assign(Error('no such process'), {code:'ESRCH'});
      if (signal === 0 && pid === ${livePid}) return true;
      return kill(pid, signal);
    };`);
  const run = (pkg: PanePackage) => f.run(pkg.stdin, pkg.header.packageKey, f.modules, preload);
  const keys = async () => (await readdir(f.packages)).filter(name => /^[a-f0-9]{64}$/.test(name)).sort();
  expect(receipt(run(second))).toMatchObject({ reused: false, pruned: 2 });
  expect(await keys()).toEqual([f.pkg.header.packageKey, second.header.packageKey, releaseKey('f')].sort());
  await expect(lstat(dead)).rejects.toMatchObject({ code: 'ENOENT' });
  for (const path of [fresh, live]) expect((await lstat(path)).isDirectory()).toBe(true);
  for (const path of [expiredLink, link]) expect(await readlink(path)).toBe(sentinel);
  expect(await readFile(join(f.packageRoot, 'package.json'), 'utf8')).toBe('{}');

  const anotherDead = temp(deadPid, '5');
  await mkdir(obsolete, { mode: 0o700 });
  await mkdir(anotherDead, { mode: 0o700 });
  await utimes(anotherDead, expired, expired);
  expect(receipt(run(second))).toMatchObject({ reused: true, pruned: 1 });
  expect(await keys()).toEqual([f.pkg.header.packageKey, second.header.packageKey, releaseKey('e'), releaseKey('f')].sort());
  await expect(lstat(anotherDead)).rejects.toMatchObject({ code: 'ENOENT' });

  const third = await companionBuild(f, 'third'), before = await readFile(f.registry);
  await mkdir(anotherDead, { mode: 0o700 });
  await utimes(anotherDead, expired, expired);
  await writeFile(join(f.root, 'fail-stage'), 'fail');
  refused(run(third), 'pane-package-stage-failed');
  expect(await readFile(f.registry)).toEqual(before);
  expect(await keys()).toContain(releaseKey('e'));
  expect((await lstat(anotherDead)).isDirectory()).toBe(true);
  await rm(join(f.root, 'fail-stage'));
  expect(receipt(run(third))).toMatchObject({ reused: true, pruned: 3 });
  expect(await keys()).toEqual([second.header.packageKey, third.header.packageKey, releaseKey('f')].sort());
  for (const name of ['better-sqlite3', 'sqlite-vec']) {
    expect((await stat(join(previousModules, name, 'index.js'))).isFile()).toBe(true);
  }
  expect(await readdir(sentinel)).toEqual(['sentinel']);
  expect(await readFile(join(sentinel, 'sentinel'), 'utf8')).toBe('retained');
});

test('repairs a vanished release without replacing valid package bytes', async () => {
  const f = await installerFixture();
  receipt(f.run());
  const current = await companionBuild(f, 'current');
  const dir = join(f.packages, current.header.packageKey), endpoint = join(dir, endpointPath);
  receipt(f.run(current.stdin, current.header.packageKey));
  const before = await stat(endpoint);
  await rename(dirname(f.modules), join(f.root, 'retired-release'));
  const { modules } = await syntheticRelease(f.root, 'b');
  expect(receipt(f.run(current.stdin, current.header.packageKey, modules))).toEqual({
    ok: true, packageKey: current.header.packageKey, endpointDigest: f.digest, reused: true, pruned: 0,
  });
  expect((await stat(endpoint)).ino).toBe(before.ino);
  expect(await readlink(join(dir, 'node_modules'))).toBe(modules);
  expect(JSON.parse(await readFile(f.registry, 'utf8')).packageRoot).toBe(dir);
  expect((await stat(f.dir)).isDirectory()).toBe(true);
});

test.each([
  ['lock-occupied', 'pane-package-busy'],
  ['fail', 'pane-package-stage-failed'],
])('reports a stage error (%s) as %s', async (failure, kind) => {
  const f = await installerFixture(), before = await readFile(f.registry);
  await writeFile(join(f.root, 'fail-stage'), failure);
  refused(f.run(), kind);
  expect(await readFile(f.registry)).toEqual(before);
});

test('keeps the original installer failure if temp cleanup fails', async () => {
  const f = await installerFixture();
  receipt(f.run());
  await writeFile(join(f.root, 'fail-stage'), 'fail');
  const preload = join(f.root, 'cleanup.cjs'), prefix = join(f.packages, `.tmp-${f.pkg.header.packageKey}-`);
  await writeFile(preload, `const fs = require('node:fs'), rmdir = fs.rmdirSync;
    fs.rmdirSync = path => {
      if (path === ${JSON.stringify(prefix)} + process.pid + '-00000000-0000-0000-0000-000000000001') throw Error('cleanup failed');
      return rmdir(path);
    };
    require('node:crypto').randomUUID = () => '00000000-0000-0000-0000-000000000001';`);
  refused(f.run(f.pkg.stdin, f.pkg.header.packageKey, f.modules, preload), 'pane-package-stage-failed');
  expect((await readdir(f.packages)).filter(name => name.startsWith('.tmp-'))).toHaveLength(1);
});


async function stagingFixture() {
  const f = await fixture(1, undefined, { files: true, source: root => `
    import { writeFileSync } from 'node:fs';
    writeFileSync(${JSON.stringify(join(root, 'effects'))}, 'imported');
    export const createProductionPaneEndpointPorts = digest => ({ protocol: 1, buildDigest: digest });
  ` });
  // Start with an ordinary installation and a distinct pushed endpoint to probe.
  const source = join(f.packageRoot, endpointPath);
  await replaceBytes(source, (await readFile(source, 'utf8')) + '\n// pushed\n');
  const pkg = await readPanePackage(f.packageRoot);
  const store = join(f.root, 'herdr/packages'), dir = join(store, pkg.header.packageKey);
  await mkdir(store, { mode: 0o700 });
  await cp(f.packageRoot, dir, { recursive: true });
  const completion = join(dir, '.complete.json');
  await writeFile(completion, JSON.stringify(pkg.header), { mode: 0o600 });
  return { ...f, pkg, store, dir, completion };
}

test.each(['missing', 'malformed', 'oversized', 'symlinked', 'hardlinked', 'public', 'wrong key', 'wrong path set',
  'altered manifest', 'altered endpoint', 'altered package metadata', 'lexical escape', 'unresolved descendant',
  'linked store', 'nested package', 'outside alias with invalid marker'])('direct staging needs a valid pushed completion marker: %s', async fault => {
  const f = await stagingFixture(), before = await readFile(f.registry);
  let requested = f.dir;
  if (fault === 'missing') await rm(f.completion);
  if (fault === 'malformed') await replaceBytes(f.completion, '{');
  if (fault === 'oversized') await replaceBytes(f.completion, ' '.repeat(4097));
  if (fault === 'symlinked' || fault === 'hardlinked') {
    const target = join(f.root, 'valid-marker');
    await rename(f.completion, target);
    await (fault === 'symlinked' ? symlink : link)(target, f.completion);
  }
  if (fault === 'public') await chmod(f.completion, 0o644);
  if (fault === 'wrong key') {
    requested = join(f.store, releaseKey('f'));
    await rename(f.dir, requested);
  }
  if (fault === 'wrong path set' || fault === 'altered manifest') {
    const header = structuredClone(f.pkg.header);
    if (fault === 'wrong path set') header.files[0].path = 'dist/herdr/extra.mjs';
    else header.files[0].sha256 = releaseKey('e');
    await replaceBytes(f.completion, JSON.stringify(header));
  }
  if (fault === 'altered endpoint') await replaceBytes(join(f.dir, endpointPath), (await readFile(join(f.dir, endpointPath), 'utf8')) + '\n// altered\n');
  if (fault === 'altered package metadata') await replaceBytes(join(f.dir, 'package.json'), '[]');
  if (fault === 'lexical escape') {
    requested = join(f.store, releaseKey('f'));
    await symlink(f.packageRoot, requested);
  }
  if (fault === 'unresolved descendant') await rm(f.store, { recursive: true });
  if (fault === 'linked store') {
    const moved = join(f.root, 'outside-store');
    await rename(f.store, moved);
    await symlink(moved, f.store);
  }
  if (fault === 'nested package') {
    const parent = join(f.store, 'nested');
    await mkdir(parent);
    requested = join(parent, f.pkg.header.packageKey);
    await rename(f.dir, requested);
  }
  if (fault === 'outside alias with invalid marker') {
    requested = join(f.root, 'alias');
    await symlink(f.dir, requested);
    await rm(f.completion);
  }
  await expect(stagePaneEndpointInstallation(f.root, requested)).rejects.toMatchObject({ code: 'pane-installation-unsafe' });
  expect(await readFile(f.registry)).toEqual(before);
  await expect(lstat(f.marker)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await readdir(join(f.root, 'herdr/endpoints'))).toEqual([`pane-endpoint-${f.digest}.mjs`]);
});

test('direct staging accepts ordinary packages and canonical pushed packages spelled through aliases', async () => {
  const ordinary = await fixture();
  await expect(stagePaneEndpointInstallation(ordinary.root, ordinary.packageRoot)).resolves.toEqual([]);
  const f = await stagingFixture(), aliases = fixtureRoot();
  const requested = join(aliases, 'package'), aliasedRoot = join(aliases, 'global');
  await symlink(f.dir, requested);
  await symlink(dirname(f.root), aliasedRoot);
  const expected = { version: 1, packageRoot: f.dir, endpoint: { protocol: 1, digest: f.pkg.endpointDigest, file: endpointFile(f.pkg.endpointDigest) } };
  await stagePaneEndpointInstallation(f.root, requested);
  expect(JSON.parse(await readFile(f.registry, 'utf8'))).toMatchObject(expected);
  await replaceBytes(f.registry, JSON.stringify({ version: 1, packageRoot: f.packageRoot }));
  const spelledRoot = join(aliasedRoot, f.root.slice(dirname(f.root).length + 1));
  await stagePaneEndpointInstallation(spelledRoot, f.dir);
  expect(JSON.parse(await readFile(f.registry, 'utf8'))).toMatchObject(expected);
});

test('reports a moved release as stale for viewer renewal but still handshakes', async () => {
  const root = fixtureRoot(), digest = releaseKey('d');
  const packageRoot = join(root, 'herdr/packages', releaseKey('a'));
  const { modules } = await syntheticRelease(root, 'a');
  await mkdir(packageRoot, { recursive: true });
  await symlink(modules, join(packageRoot, 'node_modules'));
  const readSourceConfig = vi.fn(async () => { throw new Error('config reader sentinel'); });
  const ports = createProductionPaneEndpointPorts(digest, { SPIDER_GLOBAL_ROOT: root }, packageRoot, readSourceConfig);
  await rename(dirname(modules), join(root, 'retired-release'));

  await expect(handleRemotePaneRequest({ version: 1, op: 'renew-viewers', leases: [] }, ports))
    .rejects.toMatchObject({ paneCode: 'pane-endpoint-stale' });
  const handshake = { version: 1, op: 'handshake', protocol: 1, buildDigest: digest } as const;
  await expect(handleRemotePaneRequest(handshake, ports)).resolves.toEqual(handshake);
  expect(readSourceConfig).not.toHaveBeenCalled();
});

test.each(['missing', 'dangling', 'not a link', 'wrong release layout', 'missing SQLite', 'valid', 'ordinary'])('lists a missing or dangling pushed dependency link as stale: %s', async kind => {
  const root = fixtureRoot(), digest = releaseKey('d');
  const packageRoot = kind === 'ordinary' ? join(root, 'ordinary') : join(root, 'herdr/packages', releaseKey('a'));
  await mkdir(packageRoot, { recursive: true });
  const dependency = join(packageRoot, 'node_modules');
  if (kind === 'dangling') await symlink(join(root, 'spider-releases', releaseKey('b'), 'node_modules'), dependency);
  if (kind === 'not a link') await mkdir(dependency);
  if (kind === 'wrong release layout') await symlink(root, dependency);
  if (kind === 'missing SQLite' || kind === 'valid') {
    const { modules } = await syntheticRelease(root, 'b');
    if (kind === 'missing SQLite') await rm(join(modules, 'better-sqlite3'), { recursive: true });
    await symlink(modules, dependency);
  }
  const sentinel = new Error('config reader sentinel'), readSourceConfig = vi.fn(async () => { throw sentinel; });
  const ports = createProductionPaneEndpointPorts(digest, { SPIDER_GLOBAL_ROOT: root }, packageRoot, readSourceConfig);
  const handshake = { version: 1, op: 'handshake', protocol: 1, buildDigest: digest } as const;
  await expect(handleRemotePaneRequest(handshake, ports)).resolves.toEqual(handshake);
  expect(readSourceConfig).not.toHaveBeenCalled();
  if (kind === 'ordinary' || kind === 'valid') {
    await expect(ports.listRows(null)).rejects.toBe(sentinel);
    expect(readSourceConfig).toHaveBeenCalledOnce();
  } else {
    await expect(ports.listRows(null)).rejects.toMatchObject({ paneCode: 'pane-endpoint-stale' });
    expect(readSourceConfig).not.toHaveBeenCalled();
  }
});
