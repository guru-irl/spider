import { afterEach, expect, test, vi } from 'vitest';
import { mkdir, readFile, writeFile, readdir } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { setupHerdr } from '../../../herdr/src/setup/installer.js';
import { runHerdrCli } from '../../../herdr/src/setup/cli.js';
import { readJournal, digest } from '../../../herdr/src/setup/backup.js';
import { fontFixture } from '../../../herdr/src/__tests__/font-fixture.js';
import { RUNTIME_LOCATION_CHECK } from '../../../herdr/src/remote/runtime-location.js';
import { cleanup } from './herdr-setup-fixture.js';
import { focusedSetupFixture } from './herdr-setup-focused-fixture.js';
import { editUnrelated } from './herdr-setup-production-helpers.js';

vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, execFileSync: (...args: Parameters<typeof actual.execFileSync>) => args[0] === 'ps' && args[1]?.[0] === '-U' ? '' : actual.execFileSync(...args) };
});
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); vi.restoreAllMocks(); });
const offlineFixture = () => focusedSetupFixture({ startCores: false, localOnly: true });
const fullFixture = (requireAppBackup = false) => focusedSetupFixture({ coreTransport: 'process' }, requireAppBackup);

test('production CLI plan lists assets with only a read-only runtime location probe', async () => {
  const f = await fullFixture(), output: string[] = [], errors: string[] = [];
  const processes = join(f.h.directories.global, 'herdr/processes'); await mkdir(processes, { recursive: true });
  const selected = join(f.h.root, 'selected.jsonl'); await writeFile(selected, JSON.stringify({ type: 'session', id: 'selected', cwd: f.h.root }) + '\n');
  const config = JSON.parse(await readFile(f.request.configPath, 'utf8')); config.spaces = [{ name: 'Example', sessions: [{ file: selected }] }]; await writeFile(f.request.configPath, JSON.stringify(config));
  await writeFile(join(processes, 'stale.json'), JSON.stringify({ version: 1, pid: 999999, startIdentity: 'missing', sessionId: 'stale', sessionFile: selected, sessionName: null, kind: 'top-level', mode: 'tui', extensionArguments: [], hcAddress: null }), { mode: 0o600 });
  const fingerprint = async () => {
    const rows: string[] = [];
    const visit = async (directory: string): Promise<void> => { rows.push(directory + '/'); for (const entry of await readdir(directory, { withFileTypes: true })) { const path = join(directory, entry.name); if (entry.isDirectory()) await visit(path); else if (entry.isFile()) rows.push(`${path} ${digest(await readFile(path))}`); } };
    for (const directory of [f.h.directories.app, f.h.directories.agent, f.h.directories.global]) await visit(directory);
    return rows.sort();
  };
  const before = await fingerprint(), calls = await f.h.calls();
  expect(await runHerdrCli(['setup', '--dry-run', '--config', f.request.configPath], { ...f.ports, stdout: text => output.push(text), stderr: text => errors.push(text) })).toBe(0);
  expect(errors).toEqual([]);
  expect(output.join('')).toContain(`write ${join(f.h.directories.app, 'mods/spider-panel/main.js')}`);
  expect(output.join('')).toContain('Plan only');
  expect(output.join('')).not.toContain('skip runtime');
  expect(await fingerprint()).toEqual(before);
  const planCalls = (await f.h.calls()).slice(calls.length).map(call => call.argv);
  const launches = planCalls.filter(argv => argv[0] === 'run');
  expect(launches).toHaveLength(1);
  const script = launches[0].indexOf('-e');
  expect(script).toBeGreaterThan(0);
  expect(launches[0][script + 1]).toBe(RUNTIME_LOCATION_CHECK);
  expect(launches[0][script + 4]).toBe('dry');
  expect(planCalls.every(argv => ['machine', 'server', 'events', 'run', 'read', 'get', 'rm'].includes(argv[0]))).toBe(true);
});

test('production installs each theme where its consumer reads it', async () => {
  const f = await offlineFixture();
  const files = await f.parts.installFiles(f.request, f.context);
  expect(files.find(file => file.path === join(f.h.directories.agent, 'themes/dracula-plus-glass.json'))?.bytes).toEqual(await readFile(join(f.root, 'packages/herdr/assets/themes/dracula-plus-glass.json')));
  expect(files.find(file => file.path === join(f.h.directories.app, 'themes/spider-glass.json'))?.bytes).toEqual(await readFile(join(f.root, 'packages/herdr/assets/themes/spider-glass.json')));
  expect(files.some(file => file.path === join(f.h.directories.agent, 'themes/spider-glass.json'))).toBe(false);
  expect(files.some(file => file.path === join(f.h.directories.app, 'themes/dracula-plus-glass.json'))).toBe(false);
});

test('production installs italic identities and sharp chrome in owned clones', async () => {
  const f = await focusedSetupFixture();
  const mods = join(f.h.directories.app, 'mods');
  const originalSearch = await readFile(join(mods, 'workspace-chrome/search.svg'));
  await setupHerdr(f.request, f.parts);
  expect(await readFile(join(mods, 'workspace-chrome/search.svg'))).toEqual(originalSearch);
  expect(await readFile(join(mods, 'spider-chrome/search.svg'))).toEqual(await readFile(join(f.root, 'packages/herdr/assets/sharp/search.svg')));
  for (const name of ['agents', 'spaces', 'pane', 'tabs']) {
    const directory = join(mods, `spider-${name}`), main = await readFile(join(directory, 'main.js'));
    const manifest = JSON.parse(await readFile(join(directory, 'mod.json'), 'utf8'));
    expect(main.toString()).toContain('import { italicName } from "./shared/italic.js"');
    expect(await readFile(join(directory, 'shared/italic.js'))).toEqual(await readFile(join(f.root, 'packages/herdr/assets/shared/italic.js')));
    expect(manifest.patchState.files['main.js']).toBe(digest(main));
  }
  for (const name of ['panel', 'picker']) expect(await readFile(join(mods, `spider-${name}/shared/italic.js`))).toEqual(await readFile(join(f.root, 'packages/herdr/assets/shared/italic.js')));
});

test('production layout passes selected font families and retention to the consuming mods', async () => {
  const f = await focusedSetupFixture();
  const fonts = join(f.h.root, 'custom-fonts');
  await mkdir(fonts);
  await writeFile(join(fonts, 'label.ttf'), fontFixture('Example Label'));
  await writeFile(join(fonts, 'paths.ttf'), fontFixture('Example Paths'));
  await writeFile(join(fonts, 'LICENSE.txt'), 'Example licence');
  const config = JSON.parse(await readFile(f.request.configPath, 'utf8'));
  config.fonts = {
    label: { path: join(fonts, 'label.ttf'), license: join(fonts, 'LICENSE.txt') },
    paths: { path: join(fonts, 'paths.ttf'), license: join(fonts, 'LICENSE.txt') },
  };
  config.limits = { completedRows: 7, completedHours: 3 };
  await writeFile(f.request.configPath, JSON.stringify(config));
  const request = await f.ports.request(f.request.configPath);
  await setupHerdr(request, f.parts);
  const layout = JSON.parse(await readFile(join(f.h.directories.app, 'layouts/Spider.json'), 'utf8'));
  const contents: any[] = [];
  const visit = (node: any) => { if (node?.content?.mod) contents.push(node.content); if (node?.content?.pane?.header) visit(node.content.pane.header); for (const child of node?.children ?? []) visit(child); };
  visit(layout);
  expect(contents.find(c => c.mod === 'spider-agents')?.props).toMatchObject({ labelFont: 'Example Label', retention: { completedRows: 7, completedHours: 3 }, notifications: { sound: true } });
  expect(contents.find(c => c.mod === 'spider-panel')?.props).toMatchObject({ retention: { completedRows: 7, completedHours: 3 } });
  expect(contents.find(c => c.mod === 'spider-spaces')?.props).toMatchObject({ labelFont: 'Example Label' });
  expect(contents.find(c => c.mod === 'spider-pane')?.props).toMatchObject({ pathFont: 'Example Paths' });
});

test('production refuses an unowned same-named mod before any backup', async () => {
  const f = await fullFixture();
  const path = join(f.h.directories.app, 'mods/spider-panel/main.js'); await mkdir(dirname(path), { recursive: true }); await writeFile(path, 'user owned');
  await expect(setupHerdr(f.request, f.parts)).rejects.toMatchObject({ code: 'unowned-clone-collision' });
  expect(await readFile(path, 'utf8')).toBe('user owned');
  expect((await readJournal(f.request.journalRoot)).entries).toEqual([]);
});

test('production upgrades changed mods themes and runtime without changing other finished mods', async () => {
  const f = await fullFixture(); await setupHerdr(f.request, f.parts);
  const tabs = join(f.root, 'packages/herdr/assets/mods/spider-tabs/main.js');
  const tabBytes = await readFile(tabs);
  const source = join(f.root, 'packages/herdr/assets/mods/spider-panel/main.js'); await writeFile(source, (await readFile(source, 'utf8')) + '\n// upgraded\n');
  const theme = join(f.root, 'packages/herdr/assets/themes/spider-glass.json'); const data = JSON.parse(await readFile(theme, 'utf8')); data.background = '#121214'; await writeFile(theme, JSON.stringify(data));
  await writeFile(join(f.root, 'dist/herdr/remote-runtime.mjs'), (await readFile(join(f.root, 'dist/herdr/remote-runtime.mjs'), 'utf8')) + '\n// runtime update\n');
  const result = await setupHerdr(f.request, f.parts);
  expect(result.writes).toContain(join(f.h.directories.app, 'mods/spider-panel/main.js'));
  expect(result.writes).toContain(join(f.h.directories.app, 'themes/spider-glass.json'));
  expect(await readFile(join(f.h.directories.app, 'mods/spider-panel/main.js'))).toEqual(await readFile(source));
  expect(await readFile(join(f.h.directories.app, 'themes/spider-glass.json'))).toEqual(await readFile(theme));
  expect(result.probes).toHaveLength(1);
  expect(new Set(f.bootstraps).size).toBe(2);
  expect(await readFile(tabs)).toEqual(tabBytes);
}, 120_000); // Two complete setups stage the full finished asset set.


test('production template planning skips malformed global role values like the normal parser', async () => {
  const f = await offlineFixture();
  await writeFile(join(f.h.directories.global, 'config.json'), JSON.stringify({ 'models.defaults': { worker: 42 } }));
  const files = await f.parts.generateTemplates(f.request, f.context);
  expect(files).toHaveLength(6);
  for (const file of files) expect(file.bytes.length).toBeGreaterThan(0);
});

if (process.env.SPIDER_HERDR_E2E !== '1') console.info('SKIP production setup with real isolated cores: require SPIDER_HERDR_E2E=1; no app window is used');
