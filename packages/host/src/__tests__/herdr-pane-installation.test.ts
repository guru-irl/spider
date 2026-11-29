// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import { chmod, cp, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import * as installation from '../herdr/pane-installation.js';
import { PANE_ENDPOINT_BOOTSTRAP, stagePaneEndpointInstallation, recordPaneInstallation, probeLocalPaneEndpoint } from '../herdr/pane-installation.js';
import { inspectPaneInstallation } from '../herdr/pane-doctor.js';
import { createRemotePaneInventoryReader } from '../../../herdr/src/panes/inventory.js';
import { createPaneFolderRemoteRequest } from '../herdr/pane-folders.js';
vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, rename: vi.fn(actual.rename) };
});
const endpointFile = (digest: string) => `endpoints/pane-endpoint-${digest}.mjs`;
const newStagedPath = (f: { root: string; digest: string }) => join(f.root, 'herdr', endpointFile(f.digest));
const legacyStagedPath = (f: { packageRoot: string; digest: string }) => join(f.packageRoot, 'dist/herdr', `pane-endpoint-${f.digest}.mjs`);
const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(path => rm(path, { recursive: true, force: true }))); });
async function fixture(protocol = 1, reportedDigest?: string) {
  const base = resolve('.spider/scratch/pane-installation-tests'); await mkdir(base, { recursive: true });
  const root = await mkdtemp(join(base, 'source-')); roots.push(root);
  const packageRoot = join(root, 'package'), registry = join(root, 'herdr/installation.json'), marker = join(root, 'effects');
  await mkdir(join(root, 'herdr/endpoints'), { recursive: true, mode: 0o700 }); await mkdir(join(packageRoot, 'dist/herdr'), { recursive: true, mode: 0o700 });
  const bytes = Buffer.from(`import{appendFileSync}from'node:fs';export const createProductionPaneEndpointPorts=()=>({protocol:${protocol},buildDigest:DIGEST});export const runPaneEndpointCli=async(args,create)=>{const p=await create(),r=JSON.parse(args[1]);if(r.op==='handshake')return JSON.stringify({version:1,op:'handshake',protocol:p.protocol,buildDigest:p.buildDigest});appendFileSync(${JSON.stringify(marker)},'effect');return JSON.stringify({version:1,op:'renew-viewers',renewed:[]})};`);
  // Digest is supplied to the production factory, not embedded in its own bytes.
  const code = bytes.toString().replace('()=>({protocol:', '(digest)=>({protocol:').replace('buildDigest:DIGEST', reportedDigest ? `buildDigest:${JSON.stringify(reportedDigest)}` : 'buildDigest:digest');
  await writeFile(join(packageRoot, 'dist/herdr/pane-endpoint.mjs'), code, { mode: 0o600 });
  const digest = createHash('sha256').update(code).digest('hex');
  await chmod(join(root, 'herdr'), 0o700);
  await writeFile(newStagedPath({ root, digest }), code, { mode: 0o600 });
  await writeFile(registry, JSON.stringify({ version: 1, packageRoot, endpoint: { file: endpointFile(digest), digest, protocol: 1 } }), { mode: 0o600 });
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
  vi.mocked(fs.rename).mockImplementation(async (from, to) => {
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
  vi.mocked(fs.rename).mockImplementation(async (from, to) => {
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

test.each(['inventory', 'folder'] as const)('the %s reader checks installation before importing endpoint code', async reader => {
  const f = await fixture(), endpoint = join(f.packageRoot, 'dist/herdr/pane-endpoint.mjs');
  await writeFile(endpoint, `import{writeFileSync as mark}from'node:fs';mark(${JSON.stringify(f.marker)},'imported');\n` + await readFile(endpoint, 'utf8'));
  await rm(f.registry);
  const machine = { key: 'box-1.invalid', alias: 'box-1.invalid', label: 'box-1.invalid', coreId: 'core-1' as never, machineId: null, state: 'connected' as const };
  const ports = { buildDigest: f.digest, resolveMachine: async () => ({ on: 'box-1.invalid', coreId: machine.coreId, nodePath: process.execPath, endpointPath: endpoint }), exec: async (_on: string, argv: readonly string[]) => {
    const result = spawnSync(argv[0], argv.slice(1), { env: { ...process.env, SPIDER_GLOBAL_ROOT: f.root }, encoding: 'buffer', timeout: 5000 });
    if (result.status !== 0) throw new Error('admission refused');
    return result.stdout;
  } };
  if (reader === 'inventory') await expect(createRemotePaneInventoryReader(ports)(machine, null)).rejects.toThrow();
  else await expect(createPaneFolderRemoteRequest(ports)(machine, { version: 1, op: 'locate-folder', cwd: '/home/example' })).rejects.toThrow();
  await expect(readFile(f.marker)).rejects.toMatchObject({ code: 'ENOENT' });
});

test('source refuses a factory build mismatch before any request effect', async () => {
  const f = await fixture(1, 'd'.repeat(64)), result = f.run();
  expect(result.status).toBe(1); expect(result.stderr).toContain('pane-endpoint-build-mismatch'); expect(await readFile(f.marker).catch(() => null)).toBeNull();
});
