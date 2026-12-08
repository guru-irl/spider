// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, realpathSync } from 'node:fs';
import { cp, readFile, mkdir, writeFile, chmod, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { mergeKeys, readJournal, validateFiles, prepareBackups, applyFiles, rollbackFiles, digest } from '../setup/backup.js';
import { checkManagedKeyBindings } from '../setup/doctor.js';
import { createClientFixture } from './testutil.js';
import type { KeySections } from '../setup/backup.js';
import type { InstallFile } from '../setup/installer.js';
import { createPaneReleaseFixture } from './fixtures/pane-release-layout.js';
import { PANE_ENDPOINT_BOOTSTRAP } from '../panes/bootstrap.js';
import { PANE_PACKAGE_FILES } from '../panes/package-layout.js';
import { planPaneEndpointInstallation, probeLocalPaneEndpoint, stagePaneEndpointInstallation } from '../../../host/src/herdr/pane-installation.js';
import { inspectPaneInstallation } from '../../../host/src/herdr/pane-doctor.js';
import { readPanePackage } from '../../../host/src/herdr/pane-package.js';
vi.mock('node:child_process', async (original: <T>() => Promise<T>) => { const actual = await original<typeof import('node:child_process')>(); return { ...actual, execFileSync: (...args: Parameters<typeof actual.execFileSync>) => args[0] === 'ps' && args[1]?.[0] === '-U' ? '' : actual.execFileSync(...args) }; });
const b = {
  global: { 'cmd-p': 'mod.open:spider-picker', 'cmd-n': { command: 'space.new', args: { machine: '' } } },
  'layout:Spider': { 'cmd-shift-e': 'spider-pane.park', 'cmd-shift-w': 'spider-pane.close' },
} as const satisfies KeySections;
const stock = () => ({ global: { 'cmd-p': 'mod.open:picker', 'cmd-n': 'space.new', 'cmd-t': 'tab.new', 'cmd-d': 'pane.split:right', 'cmd-shift-d': 'pane.split:down', 'cmd-shift-w': 'pane.close', 'cmd-f': 'terminal.search' }, terminal: { 'ctrl-v': 'terminal.paste_image' } });
test('cross-machine bindings preserve native creation and close outside Spider', async () => {
  const shipped = JSON.parse(await readFile(new URL('../../assets/keys.json', import.meta.url), 'utf8'));
  expect(shipped.global).toEqual(b.global); expect(shipped['layout:Spider']).toEqual(b['layout:Spider']);
  const keys = JSON.parse(mergeKeys(Buffer.from(JSON.stringify(stock())), shipped, {}, false).toString());
  for (const layout of ['main', 'terminals', 'win98']) expect(keys[`layout:${layout}`]?.['cmd-shift-w'] ?? keys.global['cmd-shift-w']).toBe('pane.close');
  expect(keys['layout:Spider']['cmd-shift-w']).toBe('spider-pane.close');
  expect(keys.global).toEqual({ ...stock().global, ...b.global });
  expect(keys.terminal['ctrl-v']).toBe('terminal.paste_image');
  expect(checkManagedKeyBindings(Buffer.from(JSON.stringify(keys)), shipped).failures).toEqual([]);
});
test('stock layout close migrates but custom layout close refuses even with overwrite', () => {
  const installed = mergeKeys(Buffer.from(JSON.stringify({ ...stock(), 'layout:Spider': { 'cmd-shift-w': 'pane.close' } })), b, {}, false);
  expect(mergeKeys(installed, b, b, false)).toEqual(installed);
  for (const overwrite of [false, true]) {
    const keys = { ...stock(), 'layout:Spider': { 'cmd-shift-w': 'foreign.action' } };
    const original = Buffer.from(JSON.stringify(keys));
    expect(() => mergeKeys(original, b, {}, overwrite)).toThrowError(expect.objectContaining({ code: 'key-binding-conflict' }));
    expect(JSON.parse(original.toString())).toEqual(keys);
  }
});
test.each([
  ['mod.open:spider-machine-picker', true, true],
  [undefined, true, true],
  ['tab.new', true, false],
  ['my.tab', true, false],
  ['mod.open:spider-machine-picker', false, false],
  [undefined, false, false],
] as const)('doctor checks retired shortcuts without failing (current=%s, owned=%s)', (current, recorded, warns) => {
  const ownedKeys: KeySections = recorded ? { global: { 'cmd-t': 'mod.open:spider-machine-picker' } } : {};
  const keys = { ...b, global: { ...stock().global, ...b.global, 'cmd-t': current } };
  const result = checkManagedKeyBindings(Buffer.from(JSON.stringify(keys)), b, { ownedKeys });
  expect(result.failures).toEqual([]);
  expect(result.warnings).toEqual(warns ? [{
    item: 'keys', code: 'retired-picker-binding', message: expect.stringContaining('global.cmd-t'),
    repair: "Rerun setup to restore Herdr's stock shortcut.",
  }] : []);
});
test('B key ownership rolls back only unchanged fields', async () => {
  const f = await createClientFixture();
  try {
    const root = join(f.root, 'setup'), path = join(f.root, 'keys.json'), original = Buffer.from(JSON.stringify(stock())); await writeFile(path, original);
    const journal = await readJournal(root), file: InstallFile = { path, expected: digest(original), bytes: mergeKeys(original, b, {}, false), keys: b, managed: { kind: 'keys', sections: Object.fromEntries(Object.entries(b).map(([section, keys]) => [section, Object.keys(keys)])) } };
    await validateFiles([file], journal); await prepareBackups(root, [file], journal); await applyFiles(root, [file], journal);
    const edited = JSON.parse(await readFile(path, 'utf8')); edited.global['cmd-p'] = 'my.picker'; await writeFile(path, JSON.stringify(edited));
    await rollbackFiles(root, await readJournal(root), { warn: () => {} }); const result = JSON.parse(await readFile(path, 'utf8'));
    expect(result.global).toEqual({ ...stock().global, 'cmd-p': 'my.picker' }); expect(result['layout:Spider']).toBeUndefined(); expect(result.terminal).toEqual(stock().terminal);
  } finally { await f.close(); }
});
afterEach(() => vi.restoreAllMocks());

test('generated picker mods have isolated private configuration and entry points', async () => {
  const f = await createClientFixture();
  try {
    const { planPaneModFiles } = await import('../setup/pane-assets.js');
    const files = await planPaneModFiles({ assetsRoot: new URL('../../assets/', import.meta.url).pathname, appHome: f.root, nodePath: process.execPath, cliPath: join(f.root, 'cli.mjs'), fonts: {}, modIds: ['spider-machine-picker', 'spider-machine-picker-right', 'spider-machine-picker-down'] });
    for (const [suffix, place] of [['', 'tab'], ['-right', 'right'], ['-down', 'down']]) {
      const directory = join(f.root, 'mods', 'spider-machine-picker' + suffix);
      expect(files.find(file => file.path === join(directory, 'main.js'))!.bytes.toString()).toContain(`machinePickerView(${JSON.stringify(place)})`);
      const config = files.find(file => file.path === join(directory, 'config.json'))!; expect(config.mode).toBe(0o600); expect(JSON.parse(config.bytes.toString())).toMatchObject({ version: 1, checkMode: false, nodePath: process.execPath });
      expect(files.some(file => file.path === join(directory, 'picker.js'))).toBe(true); expect(files.some(file => file.path === join(directory, 'actions.js'))).toBe(true);
    }
    expect(files.some(file => file.path.endsWith('spider-pane-waiting/main.js'))).toBe(true);
  } finally { await f.close(); }
});

test('menu action files are staged only for admitted menu mods', async () => {
  const f = await createClientFixture();
  try {
    const { planPaneModFiles } = await import('../setup/pane-assets.js');
    for (const names of [[], ['spider-menu'], ['spider-new-menu'], ['spider-menu', 'spider-new-menu']]) {
      const files = await planPaneModFiles({ assetsRoot: new URL('../../assets/', import.meta.url).pathname, appHome: f.root, nodePath: process.execPath, cliPath: join(f.root, 'cli.mjs'), fonts: {}, modIds: names });
      for (const name of ['spider-menu', 'spider-new-menu']) {
        expect(files.some(file => file.path === join(f.root, 'mods', name, 'machines/actions.js')), name).toBe(names.includes(name));
      }
    }
  } finally { await f.close(); }
});

test('doctor missing helper starts nothing', async () => {
  const f = await createClientFixture();
  try {
    const { inspectPaneServiceState } = await import('../setup/doctor.js'), probe = vi.fn(async () => { throw new Error('Must not contact a missing helper'); });
    const root = join(f.root, 'absent-panes'), report = await inspectPaneServiceState(root, probe);
    expect(report.warnings?.[0].code).toBe('pane-helper-missing'); expect(probe).not.toHaveBeenCalled();
    await expect((await import('node:fs/promises')).stat(root)).rejects.toMatchObject({ code: 'ENOENT' });
  } finally { await f.close(); }
});
test('doctor checks the proved core floor and treats unknown capabilities as unsupported', async () => {
  const { paneCoreVersionSupported, inspectPaneCommands } = await import('../setup/doctor.js');
  expect(paneCoreVersionSupported('0.1.15')).toBe(false); expect(paneCoreVersionSupported('0.1.16')).toBe(true); expect(paneCoreVersionSupported('unknown')).toBe(false);
  expect(inspectPaneCommands({ commands: 'unknown' }).warnings?.[0].code).toBe('pane-capabilities-unknown');
  expect(inspectPaneCommands({ commands: [{ name: 'pane.swap', args: [] }] }).warnings?.[0].code).toBe('pane-command-unavailable');
});
test('doctor private-cache failures do not print source owner paths', async () => {
  const f = await createClientFixture();
  try {
    const { inspectPaneServiceState } = await import('../setup/doctor.js'), root = join(f.root, 'panes'); await mkdir(root, { mode: 0o700 });
    await writeFile(join(root, 'service.json'), JSON.stringify({ owner: { cwd: 'private-source-cwd', sessionFile: 'private-session-file' } }), { mode: 0o644 });
    const probe = vi.fn(async () => true), report = await inspectPaneServiceState(root, probe);
    expect(report.failures[0].code).toBe('pane-cache-unsafe'); expect(JSON.stringify(report)).not.toContain('private-source-cwd'); expect(JSON.stringify(report)).not.toContain('private-session-file'); expect(probe).not.toHaveBeenCalled();
  } finally { await f.close(); }
});

test('production doctor missing helper does not start a helper, target or view', async () => {
  const { fixture, cleanup } = await import('../../../host/src/__tests__/herdr-setup-fixture.js'); const f = await fixture();
  try {
    const before = (await f.h.calls()).filter(call => call.argv[0] === 'run');
    const report = await (await f.ports.doctorParts(f.request)).inspect('pane-helper', f.request);
    expect(report.warnings?.[0].code).toBe('pane-helper-missing'); expect((await f.h.calls()).filter(call => call.argv[0] === 'run')).toEqual(before);
  } finally { for (const close of cleanup.splice(0).reverse()) await close(); }
});
test('production setup endpoint staging is local and idempotent', async () => {
  const { fixture, cleanup } = await import('../../../host/src/__tests__/herdr-setup-fixture.js'); const f = await fixture();
  try {
    const before = await f.h.calls(), remoteBefore = await f.h.calls('remote');
    const writes = await f.parts.stagePaneEndpoint!(f.request);
    expect(writes.some(path => path.startsWith(join(f.request.config.globalRoot, 'herdr/endpoints/pane-endpoint-')))).toBe(true);
    expect(await f.parts.stagePaneEndpoint!(f.request)).toEqual([]);
    expect(await f.h.calls()).toEqual(before); expect(await f.h.calls('remote')).toEqual(remoteBefore);
    expect((await (await f.ports.doctorParts(f.request)).inspect('pane-installation', f.request)).failures).toEqual([]);
    await rm(join(f.root, 'dist'), { recursive: true });
    await mkdir(join(f.root, 'dist'));
    expect(await (await f.ports.doctorParts(f.request)).inspect('pane-installation', f.request)).toEqual({
      failures: [], warnings: [],
      information: [{ code: 'not-pane-source', item: 'pane-installation', message: 'remote.invalid: not a pane source' }],
    });
  } finally { for (const close of cleanup.splice(0).reverse()) await close(); }
});

test('release staging keeps the admitted package usable through setup and doctor', async () => {
  const scratch = join(process.cwd(), '.spider/scratch');
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(realpathSync(scratch), 'release-stage-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const old = await createPaneReleaseFixture(root, { layout: 'nested', label: 'a'.repeat(64) });
  const next = await createPaneReleaseFixture(root, { layout: 'nested', label: 'b'.repeat(64) });
  const seed = join(root, 'seed'), herdr = join(root, 'herdr'), registry = join(herdr, 'installation.json');
  const sentinel = join(root, 'endpoint-started');
  await mkdir(join(seed, 'dist/herdr'), { recursive: true, mode: 0o700 });
  const source = String.raw`import { appendFileSync } from 'node:fs';
/** @param {string} digest @param {NodeJS.ProcessEnv} env @param {string} root @param {unknown} unused @param {{roamPackageRoot:string}} deps */
export function createProductionPaneEndpointPorts(digest, env, root, unused, deps) {
  appendFileSync(${JSON.stringify(sentinel)}, JSON.stringify([root, deps.roamPackageRoot])+'\n');
  return {protocol:1, buildDigest:digest};
}
/** @param {string[]} argv */
export async function runPaneEndpointCli(argv) { return argv[1]; }
`;
  for (const file of PANE_PACKAGE_FILES) await writeFile(join(seed, file), file === 'dist/herdr/pane-endpoint.mjs' ? source : file === 'package.json' ? '{}' : '// fixture\n', { mode: 0o600 });
  const packed = await readPanePackage(seed), packageRoot = join(herdr, 'packages', packed.header.packageKey);
  await mkdir(join(herdr, 'packages'), { recursive: true, mode: 0o700 });
  await cp(seed, packageRoot, { recursive: true });
  await writeFile(join(packageRoot, '.complete.json'), JSON.stringify(packed.header), { mode: 0o600 });
  await mkdir(join(next.packageRoot, 'dist/herdr'), { recursive: true, mode: 0o700 });
  const newSource = source + '\n// new release\n';
  await writeFile(join(next.packageRoot, 'dist/herdr/pane-endpoint.mjs'), newSource, { mode: 0o600 });
  const endpoint = { package: `packages/${packed.header.packageKey}`, file: 'dist/herdr/pane-endpoint.mjs', digest: packed.endpointDigest, protocol: 1 };
  const previousEndpoint = { ...endpoint, package: `packages/${'c'.repeat(64)}` };
  const entry = { version: 1, packageRoot: old.packageRoot, endpoint, previousEndpoint };
  const run = () => spawnSync(process.execPath, ['-e', PANE_ENDPOINT_BOOTSTRAP, endpoint.digest, '1', JSON.stringify({ version: 1, op: 'handshake', protocol: 1, buildDigest: endpoint.digest })],
    { env: { SPIDER_GLOBAL_ROOT: root }, encoding: 'utf8', timeout: 5000 });
  // Pin release N's nextInstallation: it rewrites a managed ref as legacy.
  const digest = createHash('sha256').update(newSource).digest('hex');
  const admitted = entry.endpoint.file === `endpoints/pane-endpoint-${entry.endpoint.digest}.mjs` ? entry.endpoint.digest : undefined;
  const prior = admitted === digest ? undefined : admitted;
  const legacy = { version: 1, packageRoot: next.packageRoot, endpoint: { file: `endpoints/pane-endpoint-${digest}.mjs`, digest, protocol: 1 }, previousDigest: prior };
  await writeFile(registry, JSON.stringify(legacy), { mode: 0o600 });
  const oldResult = run();
  expect(oldResult.status).toBe(1);
  expect(JSON.parse(oldResult.stderr).code).toBe('pane-endpoint-build-mismatch');
  expect(JSON.parse(await readFile(registry, 'utf8')).endpoint).not.toHaveProperty('package');

  await writeFile(registry, JSON.stringify({ ...entry, packageRoot: next.packageRoot }));
  await planPaneEndpointInstallation(root, next.packageRoot);
  await stagePaneEndpointInstallation(root, next.packageRoot);
  expect(await inspectPaneInstallation('local.invalid', () => probeLocalPaneEndpoint(root, next.packageRoot))).toEqual({ failures: [], information: [{ item: 'pane-installation', code: 'pane-installation-managed', message: 'Managed by a Mac pane package.' }] });
  const result = run();
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({ op: 'handshake', buildDigest: endpoint.digest });
  expect((await readFile(sentinel, 'utf8')).trim().split('\n').map((line: string) => JSON.parse(line))).toEqual([[packageRoot, next.packageRoot]]);
  expect(JSON.parse(await readFile(registry, 'utf8'))).toEqual({ ...entry, packageRoot: next.packageRoot });
});

test('setup refuses an existing nonprivate picker config without rewriting it', async () => {
  const f = await createClientFixture();
  try {
    const { planPaneModFiles } = await import('../setup/pane-assets.js'), directory = join(f.root, 'mods/spider-machine-picker'), config = join(directory, 'config.json');
    await mkdir(directory, { recursive: true }); await writeFile(config, '{"private":"unchanged"}', { mode: 0o600 }); await chmod(config, 0o644);
    await expect(planPaneModFiles({ assetsRoot: new URL('../../assets/', import.meta.url).pathname, appHome: f.root, nodePath: process.execPath, cliPath: join(f.root, 'cli.mjs'), fonts: {}, modIds: ['spider-machine-picker'] })).rejects.toMatchObject({ code: 'picker-config-insecure', message: expect.stringContaining(`chmod 600 '${config}'`) });
    expect(await readFile(config, 'utf8')).toBe('{"private":"unchanged"}');
  } finally { await f.close(); }
});
