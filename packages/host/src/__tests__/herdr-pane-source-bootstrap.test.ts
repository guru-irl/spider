// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { expect, onTestFinished, test } from 'vitest';
import { PANE_ENDPOINT_BOOTSTRAP } from '../herdr/pane-installation.js';
import { createPaneReleaseFixture } from '../../../herdr/src/__tests__/fixtures/pane-release-layout.js';

const legacy = readFileSync(new URL('./fixtures/pane-bootstrap-legacy.cjs.txt', import.meta.url), 'utf8');
const key = 'a'.repeat(64);
const source = String.raw`import {appendFileSync} from 'node:fs';
appendFileSync(process.env.SENTINEL, 'import\n');
export function createProductionPaneEndpointPorts(digest, env, root, unused, deps) {
  appendFileSync(process.env.SENTINEL, JSON.stringify([root, deps])+'\n');
  return {protocol:1, buildDigest:digest};
}
export async function runPaneEndpointCli(argv) { return argv[1]; }
`;
const digest = createHash('sha256').update(source).digest('hex');
const ref = () => ({ package: `packages/${key}`, file: 'dist/herdr/pane-endpoint.mjs', digest, protocol: 1 });

function fixture() {
  const base = resolve('.spider/scratch');
  mkdirSync(base, { recursive: true });
  const root = mkdtempSync(join(base, 'pane-bootstrap-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const herdr = join(root, 'herdr'), store = join(herdr, 'packages'), pkg = join(store, key);
  const roam = join(root, 'roam'), sentinel = join(root, 'sentinel');
  mkdirSync(join(pkg, 'dist/herdr'), { recursive: true, mode: 0o700 });
  mkdirSync(roam, { mode: 0o700 });
  mkdirSync(join(herdr, 'endpoints'), { mode: 0o700 });
  for (const [file, contents] of [['package.json', '{}'], ['dist/herdr/pane-endpoint.mjs', source],
    ['dist/herdr/viewer.mjs', 'viewer'], ['dist/herdr/viewer-pi.mjs', 'pi'],
    ['dist/herdr/remote-runtime.mjs', 'runtime'], ['.complete.json', '{}']] as const) {
    writeFileSync(join(pkg, file), contents, { mode: 0o600 });
  }
  // A fallback to legacy would execute the same import sentinel.
  writeFileSync(join(herdr, 'endpoints', `pane-endpoint-${digest}.mjs`), source, { mode: 0o600 });
  const registry = join(herdr, 'installation.json');
  const entry: { version: number; packageRoot: string; endpoint: unknown; previousEndpoint?: unknown } = { version: 1, packageRoot: roam, endpoint: ref() };
  const save = () => writeFileSync(registry, JSON.stringify(entry), { mode: 0o600 });
  save();
  const run = (program: string = PANE_ENDPOINT_BOOTSTRAP, wanted: string = digest) => spawnSync(process.execPath,
    ['-e', program, wanted, '1', JSON.stringify({ version: 1, op: 'handshake', protocol: 1, buildDigest: wanted })],
    { env: { ...process.env, SPIDER_GLOBAL_ROOT: root, SENTINEL: sentinel }, encoding: 'utf8', timeout: 5000 });
  return { root, herdr, store, pkg, roam, sentinel, entry, save, run };
}

test('finds the named package and passes the roam root separately', () => {
  const f = fixture();
  const result = f.run();
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({ op: 'handshake', buildDigest: digest });
  const lines = readFileSync(f.sentinel, 'utf8').trim().split('\n');
  expect(lines[0]).toBe('import');
  expect(JSON.parse(lines[1])).toEqual([f.pkg, { roamPackageRoot: f.roam }]);
});

test('an endpoint changed during import fails the second pin check', () => {
  const f = fixture();
  const tamper = source + `\nimport {writeFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
writeFileSync(fileURLToPath(import.meta.url), 'changed');
`;
  const pin = createHash('sha256').update(tamper).digest('hex');
  writeFileSync(join(f.pkg, 'dist/herdr/pane-endpoint.mjs'), tamper);
  f.entry.endpoint = { ...ref(), digest: pin }; f.save();
  const result = f.run(PANE_ENDPOINT_BOOTSTRAP, pin);
  expect(result.status).toBe(1);
  expect(JSON.parse(result.stderr).code).toBe('pane-endpoint-build-mismatch');
  expect(readFileSync(f.sentinel, 'utf8')).toBe('import\n');
});

test('old bootstrap refuses managed admission even at the same digest', () => {
  const f = fixture(), result = f.run(legacy);
  expect(result.status).toBe(1);
  expect(JSON.parse(result.stderr).code).toBe('pane-endpoint-build-mismatch');
  expect(() => readFileSync(f.sentinel)).toThrow();
});

test.each(['hoisted', 'nested'] as const)('release fixture resolves its native and Pi packages: %s', async (layout: 'hoisted' | 'nested') => {
  const f = fixture();
  const pending = createPaneReleaseFixture(f.root, { layout, label: 'b'.repeat(64) });
  await expect(pending).resolves.toMatchObject({ packageRoot: layout === 'hoisted'
    ? join(f.root, 'spider-releases', 'b'.repeat(64), 'node_modules/@guru-irl/spider')
    : join(f.root, 'spider-releases', 'b'.repeat(64), 'package') });
  const release = await pending;
  const req = createRequire(join(release.packageRoot, 'package.json'));
  const Database = req('better-sqlite3') as new (path: string) => { loadExtension(path: string): void; close(): void };
  const vec = req('sqlite-vec') as { getLoadablePath(): string };
  const extension = vec.getLoadablePath();
  expect(extension.startsWith(release.nativeModules + '/')).toBe(true);
  const db = new Database(':memory:');
  db.loadExtension(extension); db.close();
  expect(readFileSync(release.smokeLog, 'utf8')).toBe('open\nload\nclose\n');
  expect(req('@earendil-works/pi-coding-agent')).toBe('release-peer');
  expect(release.releasePeerPiRoot).toBe(join(release.nativeModules, '@earendil-works/pi-coding-agent'));
  if (layout === 'hoisted') {
    expect(release.globalPiRoot).toBe(join(f.root, 'lib/node_modules/@earendil-works/pi-coding-agent'));
    const globalReq = createRequire(join(release.globalPiRoot!, 'package.json'));
    expect(globalReq(release.globalPiRoot!)).toBe('global-pi');
    expect(globalReq('@earendil-works/pi-tui')).toBe('global-tui');
    expect(globalReq('typebox')).toBe('global-typebox');
  } else expect(release.globalPiRoot).toBeNull();
});

const cases = ['store', 'key', 'dist', 'marker', 'endpoint', 'companion', 'missing marker', 'bad mode', 'special directory mode', 'wrong SHA', 'hardlinked endpoint', 'traversal', 'malformed previous', 'null previous', 'null endpoint', 'legacy with previous', 'null package'] as const;
test.each(cases)('managed link or invalid member never imports: %s', (kind: typeof cases[number]) => {
  const f = fixture();
  const paths: Record<string, string> = { store: f.store, key: f.pkg, dist: join(f.pkg, 'dist'),
    marker: join(f.pkg, '.complete.json'), endpoint: join(f.pkg, 'dist/herdr/pane-endpoint.mjs'), companion: join(f.pkg, 'dist/herdr/viewer.mjs') };
  if (kind in paths) {
    const path = paths[kind], moved = join(f.root, 'moved');
    renameSync(path, moved); symlinkSync(moved, path);
  } else if (kind === 'missing marker') unlinkSync(join(f.pkg, '.complete.json'));
  else if (kind === 'bad mode') chmodSync(join(f.pkg, 'dist/herdr/viewer.mjs'), 0o644);
  else if (kind === 'special directory mode') chmodSync(join(f.pkg, 'dist'), 0o1700);
  else if (kind === 'wrong SHA') writeFileSync(join(f.pkg, 'dist/herdr/pane-endpoint.mjs'), 'changed');
  else if (kind === 'hardlinked endpoint') linkSync(join(f.pkg, 'dist/herdr/pane-endpoint.mjs'), join(f.root, 'hardlink'));
  else if (kind === 'traversal') { f.entry.endpoint = { ...ref(), package: `packages/../${key}` }; f.save(); }
  else if (kind === 'malformed previous') { f.entry.previousEndpoint = { ...ref(), package: 'packages/../bad' }; f.save(); }
  else if (kind === 'null previous') { f.entry.previousEndpoint = null; f.save(); }
  else if (kind === 'null endpoint') { f.entry.endpoint = null; f.save(); }
  else if (kind === 'legacy with previous') { f.entry.endpoint = { file: `endpoints/pane-endpoint-${digest}.mjs`, digest, protocol: 1 }; f.entry.previousEndpoint = ref(); f.save(); }
  else { f.entry.endpoint = { ...ref(), package: null }; f.save(); }
  const result = f.run();
  expect(result.status, result.stderr).toBe(1);
  expect(JSON.parse(result.stderr).code).toBe(kind === 'wrong SHA' ? 'pane-endpoint-build-mismatch' : 'pane-installation-unsafe');
  expect(() => readFileSync(f.sentinel)).toThrow();
});
