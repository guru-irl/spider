// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { dirname, join } from 'node:path';
import { expect, onTestFinished, test, vi } from 'vitest';
import { createPaneRegistryPort as port } from '../herdr/bin/pane-endpoint-main.js';
import type { PaneRegistrySnapshot } from '../herdr/pane-installation.js';
import { readPanePackage } from '../herdr/pane-package.js';
import { withProcessLock } from '../../../herdr/src/sessions/registry.js';

const sha = (bytes: Buffer | string): string => createHash('sha256').update(bytes).digest('hex');
const code = (suffix: string) => ({ code: `pane-registry-${suffix}`, message: `pane-registry-${suffix}` });
function barrier() {
  let release!: () => void;
  const promise = new Promise<void>((resolve: () => void) => { release = resolve; });
  return { promise, release };
}
function privateFile(path: string, bytes: string | Buffer): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const pending = `${path}.fixture`;
  writeFileSync(pending, bytes, { mode: 0o600, flag: 'wx' });
  renameSync(pending, path);
}
function fixture(withHerdr = true) {
  const scratch = join(process.cwd(), '.spider/scratch');
  mkdirSync(scratch, { recursive: true });
  const globalRoot = mkdtempSync(join(realpathSync(scratch), 'rp9-'));
  onTestFinished(() => rmSync(globalRoot, { recursive: true, force: true }));
  const herdr = join(globalRoot, 'herdr'), registry = join(herdr, 'installation.json');
  const root = join(globalRoot, 'old.invalid'), nextRoot = join(globalRoot, 'new.invalid');
  for (const path of [root, nextRoot]) mkdirSync(path, { mode: 0o700 });
  if (withHerdr) mkdirSync(herdr, { mode: 0o700 });
  const write = (text: string | Buffer) => privateFile(registry, text);
  return { globalRoot, herdr, registry, root, nextRoot, write };
}
function staged(herdr: string, text: string) {
  const digest = sha(text);
  const file = `endpoints/pane-endpoint-${digest}.mjs`;
  privateFile(join(herdr, file), text);
  return { file, digest, protocol: 1 };
}
async function pushed(herdr: string, label: string) {
  const source = join(herdr, '..', label);
  const files = {
    'package.json': '{"type":"module"}',
    'dist/herdr/pane-endpoint.mjs': `throw new Error(${JSON.stringify(label)})`,
    'dist/herdr/remote-runtime.mjs': 'remote runtime',
    'dist/herdr/viewer-pi.mjs': 'viewer pi',
    'dist/herdr/viewer.mjs': 'viewer',
  };
  for (const [path, bytes] of Object.entries(files)) privateFile(join(source, path), bytes);
  const { header, endpointDigest } = await readPanePackage(source);
  const packagePath = `packages/${header.packageKey}`;
  const root = join(herdr, packagePath);
  mkdirSync(dirname(root), { recursive: true, mode: 0o700 });
  renameSync(source, root);
  const marker = JSON.stringify(header);
  privateFile(join(root, '.complete.json'), marker);
  // The receipt includes the admission manifest and all five admitted files.
  const tuples = Object.entries({ ...files, '.complete.json': marker }).map(([path, bytes]): [string, string, number] => [`${packagePath}/${path}`, sha(bytes), 384]);
  return { root, tuples, ref: { package: packagePath, file: 'dist/herdr/pane-endpoint.mjs', digest: endpointDigest, protocol: 1 } };
}

// Catch reserialization, accidental edits to another matching key, UTF-8 offset bugs,
// and changes to either the legacy current or retained artifact evidence.
test('moves a legacy release root without changing any bytes outside its value token', async () => {
  const f = fixture();
  const prior = staged(f.herdr, 'previous');
  const current = staged(f.herdr, 'current');
  const left = '{\r\n "note": {"packageRoot":"☃\\\""}, "pack\\u0061geRoot" : \t';
  const right = `,\r\n "endpoint" : ${JSON.stringify(current, null, 2)}, "version":1, "previousDigest":"${prior.digest}"\r\n}\n`;
  const original = left + JSON.stringify(f.root).replace('old', '\\u006fld') + right;
  const switched = left + JSON.stringify(f.nextRoot) + right;
  f.write(original);
  const p = await port(f.globalRoot);
  const before = await p.readTopLevelRoot();
  const pathOrder = [prior, current].sort((a, b) => a.file < b.file ? -1 : 1);
  const tuples = pathOrder.map(({ file, digest }) => [file, digest, 384]);
  expect(before).toEqual({ root: f.root, registrySha256: sha(original), endpointEntriesSha256: sha(left + 'null' + right), artifactsSha256: sha(JSON.stringify(tuples)), verifiedPushedRoot: false });
  expect(await p.switchTopLevelRoot({ expected: before, nextRoot: f.nextRoot })).toEqual({
    before, after: { ...before, root: f.nextRoot, registrySha256: sha(switched) },
  });
  expect(readFileSync(f.registry)).toEqual(Buffer.from(switched));
});

test('hashes an empty artifact list for a root-only registry', async () => {
  const f = fixture();
  f.write(JSON.stringify({ version: 1, packageRoot: f.root }));
  const p = await port(f.globalRoot);
  const before = await p.readTopLevelRoot();
  expect(before).toMatchObject({ root: f.root, artifactsSha256: sha('[]'), verifiedPushedRoot: false });
  expect(await p.switchTopLevelRoot({ expected: before, nextRoot: f.nextRoot })).toMatchObject({ after: { root: f.nextRoot, artifactsSha256: sha('[]') } });
});

test('proves absence without creating the registry', async () => {
  const f = fixture(false);
  const p = await port(f.globalRoot);
  expect(await p.readTopLevelRoot()).toBeNull();
  expect(await p.switchTopLevelRoot({ expected: null, nextRoot: null })).toEqual({ before: null, after: null });
  await expect(p.switchTopLevelRoot({ expected: null, nextRoot: f.nextRoot })).rejects.toMatchObject(code('changed'));
  expect(existsSync(f.registry)).toBe(false);
});

test('the factory writes nothing even when Herdr state does not exist', async () => {
  const f = fixture(false);
  const contents = readdirSync(f.globalRoot);
  await port(f.globalRoot);
  expect(readdirSync(f.globalRoot)).toEqual(contents);
});

test('receipts a verified pushed root without loading it or rewriting the registry', async () => {
  const f = fixture();
  const current = await pushed(f.herdr, 'current.invalid');
  const previous = await pushed(f.herdr, 'previous.invalid');
  const original = JSON.stringify({ version: 1, packageRoot: current.root, endpoint: current.ref, previousEndpoint: previous.ref }, null, 2);
  f.write(original);
  const inode = lstatSync(f.registry).ino;
  const p = await port(f.globalRoot);
  const before = await p.readTopLevelRoot();
  // Current is both admitted and the top-level root: enumerate it only once.
  const tuples = [...current.tuples, ...previous.tuples].sort(([a], [b]) => a < b ? -1 : 1);
  expect(before).toEqual({
    root: current.root, registrySha256: sha(original), artifactsSha256: sha(JSON.stringify(tuples)), verifiedPushedRoot: true,
    endpointEntriesSha256: sha(original.replace(JSON.stringify(current.root), 'null')),
  });
  expect(await p.switchTopLevelRoot({ expected: before, nextRoot: current.root })).toEqual({ before, after: before });
  await expect(p.switchTopLevelRoot({ expected: before, nextRoot: f.nextRoot })).rejects.toMatchObject(code('unsafe'));
  expect(readFileSync(f.registry, 'utf8')).toBe(original);
  expect(lstatSync(f.registry).ino).toBe(inode);
});

const stale = [
  { root: '/stale.invalid' }, { registrySha256: '0'.repeat(64) }, { endpointEntriesSha256: '0'.repeat(64) },
  { artifactsSha256: '0'.repeat(64) }, { verifiedPushedRoot: true },
];
test.each(stale)('refuses a stale snapshot with %j without replacing the file', async (patch: Partial<PaneRegistrySnapshot>) => {
  const f = fixture();
  const original = JSON.stringify({ version: 1, packageRoot: f.root });
  f.write(original);
  const p = await port(f.globalRoot);
  const before = await p.readTopLevelRoot();
  if (!before) throw new Error('Expected a snapshot');
  await expect(p.switchTopLevelRoot({ expected: { ...before, ...patch }, nextRoot: f.nextRoot })).rejects.toMatchObject(code('changed'));
  expect(readFileSync(f.registry, 'utf8')).toBe(original);
});

type Fixture = ReturnType<typeof fixture>;
const unsafe: [string, (f: Fixture) => void][] = [
  ['malformed JSON', (f: Fixture) => f.write('{"secret":')],
  ['duplicate root key using a JSON escape', (f: Fixture) => f.write(`{"version":1,"packageRoot":${JSON.stringify(f.root)},"package\\u0052oot":${JSON.stringify(f.root)}}`)],
  ['invalid UTF-8', (f: Fixture) => f.write(Buffer.concat([Buffer.from(`{"version":1,"packageRoot":${JSON.stringify(f.root)},"note":"`), Buffer.from([0xff]), Buffer.from('"}')]))],
  ['special mode bits', (f: Fixture) => chmodSync(f.registry, 0o4600)],
  ['hard link', (f: Fixture) => linkSync(f.registry, `${f.registry}.link`)],
  ['symlink', (f: Fixture) => { renameSync(f.registry, `${f.registry}.real`); symlinkSync(`${f.registry}.real`, f.registry); }],
  ['writable parent', (f: Fixture) => chmodSync(f.herdr, 0o777)],
  ['invalid legacy admission', (f: Fixture) => f.write(JSON.stringify({ version: 1, packageRoot: f.root, endpoint: { protocol: 2 } }))],
];
test.each(unsafe)('refuses an unsafe registry: %s', async (_name: string, change: (f: Fixture) => void) => {
  const f = fixture();
  f.write(JSON.stringify({ version: 1, packageRoot: f.root }));
  change(f);
  const original = readFileSync(f.registry);
  const p = await port(f.globalRoot);
  await expect(p.readTopLevelRoot()).rejects.toMatchObject(code('unsafe'));
  await expect(p.switchTopLevelRoot({ expected: null, nextRoot: null })).rejects.toMatchObject(code('unsafe'));
  expect(readFileSync(f.registry)).toEqual(original);
});

test('re-proves artifact bytes at CAS, including a retained legacy endpoint', async () => {
  const f = fixture();
  const current = staged(f.herdr, 'current');
  const prior = staged(f.herdr, 'previous');
  const original = JSON.stringify({ version: 1, packageRoot: f.root, endpoint: current, previousDigest: prior.digest });
  f.write(original);
  const p = await port(f.globalRoot);
  const before = await p.readTopLevelRoot();
  privateFile(join(f.herdr, prior.file), 'corrupt previous file');
  await expect(p.switchTopLevelRoot({ expected: before, nextRoot: f.nextRoot })).rejects.toMatchObject(code('unproved'));
  expect(readFileSync(f.registry, 'utf8')).toBe(original);
});

test('missing pushed companion bytes hold a release switch', async () => {
  const f = fixture();
  const current = await pushed(f.herdr, 'current.invalid');
  f.write(JSON.stringify({ version: 1, packageRoot: current.root }));
  const p = await port(f.globalRoot);
  expect(await p.readTopLevelRoot()).toMatchObject({ verifiedPushedRoot: true });
  rmSync(join(current.root, 'dist/herdr/viewer.mjs'));
  await expect(p.readTopLevelRoot()).rejects.toMatchObject(code('unproved'));
});

test('reports pending if an artifact can no longer be proved after publication', async () => {
  const f = fixture();
  const current = staged(f.herdr, 'current');
  const original = JSON.stringify({ version: 1, packageRoot: f.root, endpoint: current });
  f.write(original);
  const p = await port(f.globalRoot);
  const expected = await p.readTopLevelRoot();
  const rename = fs.rename;
  const spy = vi.spyOn(fs, 'rename').mockImplementation(async (...args: Parameters<typeof fs.rename>) => {
    await rename(...args);
    if (args[1] === f.registry) rmSync(join(f.herdr, current.file));
  });
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); });
  syncBuiltinESMExports();
  await expect(p.switchTopLevelRoot({ expected, nextRoot: f.nextRoot })).rejects.toMatchObject(code('pending'));
  expect(readFileSync(f.registry, 'utf8')).toBe(original.replace(JSON.stringify(f.root), JSON.stringify(f.nextRoot)));
});

test('both operations refuse a busy publisher lock without rewriting the registry', async () => {
  const f = fixture();
  const original = JSON.stringify({ version: 1, packageRoot: f.root });
  f.write(original);
  const p = await port(f.globalRoot);
  const expected = await p.readTopLevelRoot();
  const entered = barrier(), release = barrier();
  const holder = withProcessLock(f.herdr, 'pane-installation', async () => { entered.release(); await release.promise; });
  onTestFinished(async () => { release.release(); await holder; vi.useRealTimers(); });
  await Promise.race([entered.promise, holder]);
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  let timers = 0;
  const queued = barrier();
  const originalSetTimeout = globalThis.setTimeout;
  const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation((...args: Parameters<typeof setTimeout>) => {
    if (++timers === 2) queued.release();
    return originalSetTimeout(...args);
  });
  onTestFinished(() => { spy.mockRestore(); });
  const read = p.readTopLevelRoot().then(() => null, (error: unknown) => error);
  const write = p.switchTopLevelRoot({ expected, nextRoot: f.nextRoot }).then(() => null, (error: unknown) => error);
  try {
    expect(await Promise.race([queued.promise.then(() => 'both queued'), read, write])).toBe('both queued');
    await vi.advanceTimersByTimeAsync(5000);
    expect(await read).toMatchObject(code('busy'));
    expect(await write).toMatchObject(code('busy'));
    expect(readFileSync(f.registry, 'utf8')).toBe(original);
  } finally {
    release.release();
    await Promise.allSettled([holder, read, write]);
    spy.mockRestore();
    vi.useRealTimers();
  }
});
