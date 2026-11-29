// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { afterEach, expect, test, vi } from 'vitest';
import { chmod, cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { parseHerdrConfig } from '../../../herdr/src/config.js';
import { doctorHerdr, type DoctorFailure, type DoctorItem, type DoctorParts } from '../../../herdr/src/setup/doctor.js';
import type { SetupRequest } from '../../../herdr/src/setup/installer.js';
import { HerdrLabelContract } from '../../../herdr/src/contracts.js';
import { applyModPatches } from '../../../herdr/src/look/patches.js';
import { createProductionHerdrCliPorts, rewriteImportPrefix } from '../herdr/ports.js';
import { PANE_ENTRY_MODS } from '../../../herdr/src/setup/pane-assets.js';
import * as children from '../../../herdr/assets/agents/children.js';
import { FEED_DISCONNECT_MS } from '../../../herdr/assets/shared/feed.js';
import { projectPanePresentations } from '../../../herdr/assets/shared/presentations.js';
import { cleanup } from './herdr-setup-fixture.js';
import { feedChecks, feedItems } from './herdr-setup-doctor-feed-fixture.js';

const probe = vi.hoisted(() => ({ fail: false, version: '0.1.16' }));
vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, execFileSync: (...args: Parameters<typeof actual.execFileSync>) => {
    if (args[0] === '/fixture/version') {
      if (probe.fail) throw new Error('version probe failed');
      return `herdr-app ${probe.version}\n`;
    }
    return actual.execFileSync(...args);
  } };
});
const roots: string[] = [];
const disposals: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  probe.fail = false; probe.version = '0.1.16';
  for (const dispose of disposals.splice(0)) await dispose();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'doctor-independent-')); roots.push(root);
  const appHome = join(root, 'app'), agentDirectory = join(root, 'agent'), globalRoot = join(root, 'global');
  for (const directory of [appHome, agentDirectory, globalRoot]) await mkdir(directory, { mode: 0o700 });
  const packageRoot = resolve('.');
  await writeFile(join(root, 'core.toml'), 'notes = false\n');
  const config = parseHerdrConfig({ app: { binary: '/fixture/version', home: appHome }, core: { binary: process.execPath, config: join(root, 'core.toml') }, agentDirectory, globalRoot, shellRc: join(root, 'shellrc'), spaces: [], machines: [] });
  const request: SetupRequest = { config, packageRoot, configPath: join(root, 'config.json'), journalRoot: join(root, 'journal') };
  const ports = createProductionHerdrCliPorts(packageRoot, { ...process.env, SPIDER_GLOBAL_ROOT: globalRoot });
  disposals.push(() => ports.dispose());
  const parts = await ports.doctorParts(request);
  const report = async (items: DoctorItem[]) => {
    const doctor: DoctorParts = { ...parts, inspect: (...args) => items.includes(args[0]) ? parts.inspect(...args) : Promise.resolve({ failures: [] }), targets: async () => [], launchHistory: async () => [], probeRuntimeRoot: undefined };
    return doctorHerdr(request, doctor);
  };
  return { root, appHome, globalRoot, packageRoot, request, ports, parts, report };
}

test.each(['missing', 'malformed', 'unreadable', 'expired', 'wrong-generation', 'wrong-terminal', 'insecure', 'unauthorized'] as const)('doctor reports a %s feed for a proven live owner', async kind => {
  const f = await feedChecks();
  const { feed, path } = await f.activate(f.owner('t1', `session-${kind}`));
  if (kind === 'missing' || kind === 'unreadable') await rm(path);
  if (kind === 'unreadable') await mkdir(path);
  if (kind === 'malformed') await writeFile(path, '{}');
  if (kind === 'expired') {
    await writeFile(path, JSON.stringify({ ...feed, updatedAt: 0 }));
    await rm(join(dirname(path), 'heartbeat.json'));
  }
  if (kind === 'wrong-generation') await writeFile(path, JSON.stringify({ ...feed, generation: 'previous', owner: { ...feed.owner, generation: 'previous' } }));
  if (kind === 'wrong-terminal') await writeFile(path, JSON.stringify({ ...feed, owner: { ...feed.owner, terminal: { ...feed.owner.terminal, socket: join(f.hc.root, 'foreign.sock') } } }));
  if (kind === 'insecure') await chmod(path, 0o644);
  if (kind === 'unauthorized') await writeFile(feed.ipc.capabilityFile, '0'.repeat(64));
  const parts = await f.ports.doctorParts(f.request);
  const selected: readonly DoctorItem[] = feedItems;
  let failures: DoctorFailure[];
  try {
    const report = await doctorHerdr(f.request, { ...parts, inspect: (...args) => selected.includes(args[0]) ? parts.inspect(...args) : Promise.resolve({ failures: [] }), targets: async () => [], launchHistory: async () => [] });
    failures = report.failures.filter(failure => selected.some(item => item === failure.item));
  } finally {
    // Endpoint disposal checks for a final closed publication using a private read.
    if (kind === 'unreadable') await rm(path, { recursive: true });
    if (kind === 'insecure') await chmod(path, 0o600);
  }
  const codes = feedItems.map(item => failures.filter(failure => failure.item === item).map(failure => failure.code));
  if (kind === 'insecure') expect(codes).toEqual([['feed-permissions'], [], []]);
  else if (kind === 'unauthorized') expect(codes).toEqual([[], [], ['unauthorized']]);
  else if (kind === 'unreadable') expect(codes).toEqual(Array.from({ length: 3 }, () => ['doctor-inspection-failed']));
  else expect(codes).toEqual(Array.from({ length: 3 }, () => ['feed-stale']));
  for (const failure of failures) expect(failure.message).toMatch(/\bt1\b/);
});

test('0.1.16 generated navigation keeps native remote actions until a snapshot is available', async () => {
  const f = await fixture();
  const stock = join(f.packageRoot, 'packages/herdr/src/__tests__/fixtures/herdr-0.1.16');
  await cp(join(stock, 'mods'), join(f.appHome, 'mods'), { recursive: true });
  await mkdir(join(f.appHome, 'layouts')); await cp(join(stock, 'layouts/main.json'), join(f.appHome, 'layouts/main.json'));
  const names = ['agents', 'spaces', 'pane', 'tabs', 'panel', 'chrome', 'picker', ...PANE_ENTRY_MODS.map(name => name.slice('spider-'.length)), 'menu', 'new-menu', 'toast'];
  const modProps = [...new Set(names)].map(name => ({ directory: join(f.appHome, 'mods', `spider-${name}`), props: { modId: `spider-${name}`, feedRoot: join(f.globalRoot, 'herdr'), cliPath: join(f.root, 'cli'), nodePath: process.execPath, appBinary: '/fixture/version', configPath: f.request.configPath, labelContract: HerdrLabelContract } }));
  const setup = await f.ports.setupParts(f.request);
  const context = { labelContract: HerdrLabelContract, installed: {}, retiredTerminals: [], priorCutover: null, recordCutover: async () => {}, modProps };
  const files = await setup.stageLook(f.request, context, 'export');
  const installed = await setup.installFiles(f.request, context);
  const panelBytes = installed.find(file => file.path === join(f.appHome, 'mods/spider-panel/main.js'))!.bytes;
  const panelSource = await readFile(join(f.packageRoot, 'packages/herdr/assets/mods/spider/main.js'), 'utf8');
  const patchPath = join(f.packageRoot, 'packages/herdr/assets/look/native-panel-0.1.16.json');
  const panelPatches = await readFile(patchPath, 'utf8').then(JSON.parse).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return []; throw error; });
  // This checks staging wiring; both expected transforms use production patch machinery.
  const panelB = JSON.parse(await readFile(join(f.packageRoot, 'packages/herdr/assets/look/pane-panel-b.json'), 'utf8'));
  const nativePanel = applyModPatches({ 'main.js': panelSource }, panelPatches, 'panel')['main.js'];
  expect(panelBytes.toString('utf8')).toBe(applyModPatches({ 'main.js': nativePanel }, panelB, 'panel')['main.js']);
  const pickerPath = join(f.appHome, 'mods/spider-picker/main.js');
  const pickerSource = await readFile(join(f.packageRoot, 'packages/herdr/assets/picker/main.js'), 'utf8');
  const rewrittenPicker = rewriteImportPrefix(pickerSource, '../shared/', './shared/', pickerPath).source;
  const pickerPatchPath = join(f.packageRoot, 'packages/herdr/assets/look/native-picker-0.1.16.json');
  const pickerPatches = (await readFile(pickerPatchPath, 'utf8').then(JSON.parse).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return []; throw error; })).filter((patch: { id: string }) => patch.id !== 'picker-native-no-service');
  pickerPatches.push(...JSON.parse(await readFile(join(f.packageRoot, 'packages/herdr/assets/look/pane-picker-b.json'), 'utf8')));
  expect(files.find(file => file.path === pickerPath)!.bytes.toString('utf8')).toBe(applyModPatches({ 'main.js': rewrittenPicker }, pickerPatches, 'picker')['main.js']);
  const navigationBytes = files.find(file => file.path === join(f.appHome, 'mods/spider-agents/shared/navigation.js'))!.bytes;
  for (const name of ['panel', 'picker']) expect(files.find(file => file.path === join(f.appHome, `mods/spider-${name}/shared/navigation.js`))!.bytes).toEqual(navigationBytes);
  const source = navigationBytes.toString('utf8').replace(/^(?:\/\* spider-look:[a-z0-9-]+ \*\/)*import .*;\s*$/gm, '').replaceAll('export function ', 'function ');
  const project = new Function('filterTopLevelAgents', 'projectAgentChildren', 'FEED_DISCONNECT_MS', 'projectPanePresentations', `${source}; return projectNavigation;`)(children.filterTopLevelAgents, children.projectAgentChildren, FEED_DISCONNECT_MS, projectPanePresentations);
  const id = 'parked-one', generation = 'gen-one', address = 'box-1.invalid/owner';
  const owner = { sessionId: id, generation, name: 'Parked', cwd: '/home/fixture', terminal: { address, coreId: 'core-1', terminalId: 'owner' } };
  const feed = { sessionId: id, generation, owner, lifecycle: 'live', updatedAt: Date.now(), status: { effective: 'idle' }, runs: { rows: [], total: 0, truncated: false }, ipc: { address: 'endpoint', capabilityFile: 'cap' }, placement: null };
  const snapshot = { coreId: 'local-core', now: Date.now(), destination: { space: 's1', tab: 'tab' }, contract: HerdrLabelContract, agents: [], terminals: [{ address, state: 'live', status: 'idle', labels: { 'spider.session': id } }], panes: [], spaces: [], machines: [{ name: 'box-1.invalid', coreId: 'core-1', layout: 'ready' }], feeds: [feed], includeChildren: false };
  const native = project(snapshot).find((row: any) => row.sessionId === id);
  expect.soft(native.action).toMatchObject({ kind: 'ipc', descriptor: { sessionId: id, generation }, request: { op: 'openSession', generation, destination: { space: 's1', tab: 'tab' } } });
  const plainAddress = 'box-1.invalid/plain';
  const plain = project({ ...snapshot, feeds: [], agents: [{ address: plainAddress, pane: 'native-pane', space: 's1', tab: 'tab', title: 'Native', program: { name: 'pi' }, status: 'idle' }], terminals: [{ address: plainAddress, state: 'live', status: 'idle', labels: {} }] }).find((row: any) => row.terminal === plainAddress);
  expect.soft(plain.action).toEqual({ kind: 'focus', pane: 'native-pane' });
  const viewerAddress = 'box-1.invalid/viewer';
  const child = project({ ...snapshot, includeChildren: true, terminals: [...snapshot.terminals, { address: viewerAddress, parent: address, state: 'live', status: 'idle', labels: { 'spider.session': id, 'spider.kind': 'subagent-viewer', 'spider.run': 'run-one' } }], panes: [{ terminal: viewerAddress, pane: 'viewer-pane', tab: 'tab' }] }).find((row: any) => row.id === `run:${id}:run-one`);
  expect.soft(child.action).toEqual({ kind: 'focus', pane: 'viewer-pane' });
  const target = { coreId: 'core-1', terminalId: 'owner', address, createdMs: 42, identityLabels: {}, alias: 'box-1.invalid', machineId: 'machine-1', kind: 'session', sessionId: id, generation, homeEpoch: 1, runId: null, consoleId: null, name: 'Parked', cwd: '/home/fixture' };
  const service = { version: 1, kind: 'snapshot', complete: true, omittedRows: 0, rows: [{ sessionId: id, generation, owner: { terminal: { address } }, target, name: 'Parked', status: 'idle', machineKey: 'box-1.invalid', children: [], consoles: [], unavailableReason: null }], presentations: [] };
  const projected = project({ ...snapshot, paneSnapshot: service }).find((row: any) => row.sessionId === id);
  expect(projected.action).toMatchObject({ kind: 'pane', request: { op: 'open-existing', sessionId: id, generation } });
});

test.each(['0.1.13', '0.1.16'])('%s B staging configures the pane service for all navigation views', async version => {
  probe.version = version;
  const f = await fixture();
  const stock = join(f.packageRoot, `packages/herdr/src/__tests__/fixtures/herdr-${version}`);
  await cp(join(stock, 'mods'), join(f.appHome, 'mods'), { recursive: true });
  await mkdir(join(f.appHome, 'layouts')); await cp(join(stock, 'layouts/main.json'), join(f.appHome, 'layouts/main.json'));
  const names = ['agents', 'spaces', 'pane', 'tabs', 'panel', 'chrome', 'picker', ...PANE_ENTRY_MODS.map(name => name.slice('spider-'.length)), 'menu', 'new-menu', 'toast'];
  const modProps = [...new Set(names)].map(name => ({ directory: join(f.appHome, 'mods', `spider-${name}`), props: { modId: `spider-${name}`, feedRoot: join(f.globalRoot, 'herdr'), cliPath: join(f.root, 'cli'), nodePath: process.execPath, appBinary: '/fixture/version', configPath: f.request.configPath, labelContract: HerdrLabelContract } }));
  const setup = await f.ports.setupParts(f.request);
  const context = { labelContract: HerdrLabelContract, installed: {}, retiredTerminals: [], priorCutover: null, recordCutover: async () => {}, modProps };
  const files = await setup.stageLook(f.request, context, 'export');
  const picker = JSON.parse(files.find(file => file.path === join(f.appHome, 'mods/spider-picker/config.json'))!.bytes.toString());
  expect.soft(picker.paneServiceConfigured).toBe(true);
  for (const name of ['agents', 'panel', 'picker']) {
    expect.soft(files.some(file => file.path === join(f.appHome, `mods/spider-${name}/shared/pane-service-state.js`))).toBe(true);
  }
  const layout = JSON.parse(files.find(file => file.path === join(f.appHome, 'layouts/Spider.json'))!.bytes.toString());
  const nodes: any[] = [];
  const visit = (value: any) => { if (!value || typeof value !== 'object') return; if (value.mod) nodes.push(value); for (const child of Object.values(value)) visit(child); };
  visit(layout);
  for (const name of ['agents', 'panel']) expect.soft(nodes.find(node => node.mod === `spider-${name}`)?.props?.paneServiceConfigured).toBe(true);
});

test('a failed second version probe installs the staged panel expected by doctor', async () => {
  const f = await fixture();
  const stock = join(f.packageRoot, 'packages/herdr/src/__tests__/fixtures/herdr-0.1.16');
  await cp(join(stock, 'mods'), join(f.appHome, 'mods'), { recursive: true });
  await mkdir(join(f.appHome, 'layouts')); await cp(join(stock, 'layouts/main.json'), join(f.appHome, 'layouts/main.json'));
  const names = ['agents', 'spaces', 'pane', 'tabs', 'panel', 'chrome', 'picker', ...PANE_ENTRY_MODS.map(name => name.slice('spider-'.length)), 'menu', 'new-menu', 'toast'];
  const modProps = [...new Set(names)].map(name => ({ directory: join(f.appHome, 'mods', `spider-${name}`), props: { modId: `spider-${name}`, feedRoot: join(f.globalRoot, 'herdr'), cliPath: join(f.root, 'cli'), nodePath: process.execPath, appBinary: '/fixture/version', configPath: f.request.configPath, labelContract: HerdrLabelContract } }));
  const setup = await f.ports.setupParts(f.request);
  const context = { labelContract: HerdrLabelContract, installed: {}, retiredTerminals: [], priorCutover: null, recordCutover: async () => {}, modProps };
  await setup.stageLook(f.request, context, 'export');
  const normal = await setup.installFiles(f.request, context);
  probe.fail = true;
  const installed = await setup.installFiles(f.request, context);
  probe.fail = false;
  const path = join(f.appHome, 'mods/spider-panel/main.js');
  const panel = installed.find(file => file.path === path)!;
  const panelSource = await readFile(join(f.packageRoot, 'packages/herdr/assets/mods/spider/main.js'), 'utf8');
  const expected = panelSource.replace("import { projectNavigation } from './shared/navigation.js';", "/* spider-look:panel-snapshot-index-import */import { projectNavigation, indexPaneNavigation } from './shared/navigation.js';");
  expect(panel.bytes.toString('utf8')).toBe(expected);
  expect(panel.bytes.equals(normal.find(file => file.path === path)!.bytes)).toBe(false);
  await mkdir(join(f.appHome, 'mods/spider-panel'), { recursive: true });
  await writeFile(path, panel.bytes);
  const report = await f.report(['mods']);
  expect(report.failures.filter(failure => failure.item === 'mods' && failure.message.includes('spider-panel/main.js'))).toEqual([]);
});

test('insecure picker configuration does not hide clone or patch version failures', async () => {
  const f = await fixture();
  const stock = join(f.packageRoot, 'packages/herdr/src/__tests__/fixtures/herdr-0.1.16');
  await cp(join(stock, 'mods'), join(f.appHome, 'mods'), { recursive: true });
  await mkdir(join(f.appHome, 'layouts')); await cp(join(stock, 'layouts/main.json'), join(f.appHome, 'layouts/main.json'));
  const picker = join(f.appHome, 'mods/spider-picker'); await mkdir(picker); await writeFile(join(picker, 'config.json'), '{}'); await chmod(join(picker, 'config.json'), 0o644);
  const agents = join(f.appHome, 'mods/spider-agents'); await mkdir(agents);
  await writeFile(join(agents, 'mod.json'), JSON.stringify({ clonedFrom: { name: 'agents', version: '0.1.13' }, patchState: { version: 1 } }));
  const setup = await f.ports.setupParts(f.request);
  await expect(setup.stageLook(f.request, {
    labelContract: HerdrLabelContract, installed: {}, retiredTerminals: [], priorCutover: null, recordCutover: async () => {},
    modProps: [{ directory: picker, props: { modId: 'spider-picker', feedRoot: join(f.globalRoot, 'herdr'), cliPath: join(f.root, 'cli'), nodePath: process.execPath, appBinary: '/fixture/version', configPath: f.request.configPath, labelContract: HerdrLabelContract } }],
  }, 'export')).rejects.toMatchObject({ code: 'picker-config-insecure' });
  const report = await f.report(['mods', 'clones', 'patch-version']);
  expect(report.failures).toContainEqual(expect.objectContaining({ item: 'mods', code: 'picker-config-insecure' }));
  expect(report.failures).toContainEqual(expect.objectContaining({ item: 'clones', code: 'installed-artifact-changed' }));
  expect(report.failures).toContainEqual(expect.objectContaining({ item: 'patch-version', code: 'upstream-version-mismatch' }));
  expect(report.failures.filter(failure => ['mods', 'clones', 'patch-version'].includes(failure.item))).not.toContainEqual(expect.objectContaining({ code: 'doctor-inspection-failed' }));
});
