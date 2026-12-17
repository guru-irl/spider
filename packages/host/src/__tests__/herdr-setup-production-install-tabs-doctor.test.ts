// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { afterEach, expect, test, vi } from 'vitest';
import { mkdir, readFile, writeFile, readdir, chmod, stat } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { setupHerdr, rollbackHerdr } from '../../../herdr/src/setup/installer.js';
import { readJournal } from '../../../herdr/src/setup/backup.js';
import { doctorHerdr } from '../../../herdr/src/setup/doctor.js';
import { createJobStore } from '../../../herdr/src/jobs/store.js';
import { monitorFixture, on, program } from '../../../herdr/src/__tests__/herdr-monitor-fixture.js';
import { cleanup, type SetupFixture } from './herdr-setup-fixture.js';
import { focusedSetupFixture } from './herdr-setup-focused-fixture.js';
import { editUnrelated, claimCurrentHash } from './herdr-setup-production-helpers.js';

vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, execFileSync: (...args: Parameters<typeof actual.execFileSync>) => args[0] === 'ps' && args[1]?.[0] === '-U' ? '' : actual.execFileSync(...args) };
});
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); vi.restoreAllMocks(); });
const offlineFixture = () => focusedSetupFixture({ startCores: false, localOnly: true });
const processFixture = () => focusedSetupFixture({ coreTransport: 'process', localOnly: true });

test('setup stages the tab strip and doctor accepts its resting size', async () => {
  const f = await focusedSetupFixture();
  await writeFile(join(f.h.directories.app, 'layouts/main.json'), await readFile(resolve('packages/herdr/src/__tests__/fixtures/herdr-0.1.12/layouts/main.json')));
  await setupHerdr(f.request, f.parts);
  const path = join(f.h.directories.app, 'layouts/Spider.json');
  const layout = JSON.parse(await readFile(path, 'utf8'));
  const nodes = (node: any): any[] => [node, ...(node.children ?? []).flatMap(nodes)];
  expect(nodes(layout).find(node => node.id === 'tabs')).toMatchObject({ size: { px: 6 }, window_drag: true, content: { props: { autoHideTabs: true } } });
  expect((await (await f.ports.doctorParts(f.request)).inspect('layout-theme', f.request)).failures).toEqual([]);
});

test('setup forwards the tab opt-out and doctor rejects the opposite setting', async () => {
  const f = await focusedSetupFixture();
  f.request.config.look = { autoHideTabs: false };
  await writeFile(join(f.h.directories.app, 'layouts/main.json'), await readFile(resolve('packages/herdr/src/__tests__/fixtures/herdr-0.1.12/layouts/main.json')));
  await setupHerdr(f.request, f.parts);
  const path = join(f.h.directories.app, 'layouts/Spider.json');
  const layout = JSON.parse(await readFile(path, 'utf8'));
  const nodes = (node: any): any[] => [node, ...(node.children ?? []).flatMap(nodes)];
  expect(nodes(layout).find(node => node.id === 'tabs')).toMatchObject({ size: { px: 26 }, content: { props: { autoHideTabs: false } } });
  expect((await (await f.ports.doctorParts(f.request)).inspect('layout-theme', f.request)).failures).toEqual([]);
  nodes(layout).find(node => node.id === 'tabs').content.props.autoHideTabs = true;
  await writeFile(path, JSON.stringify(layout));
  expect((await (await f.ports.doctorParts(f.request)).inspect('layout-theme', f.request)).failures).toContainEqual(expect.objectContaining({ code: 'layout-props-mismatch' }));
});

test('setup owns the rail and its private imports, and rollback removes them without changing stock', async () => {
  const f = await focusedSetupFixture();
  const app = f.h.directories.app, stock = join(app, 'layouts/main.json');
  const main = await readFile(resolve('packages/herdr/src/__tests__/fixtures/herdr-0.1.12/layouts/main.json'));
  await writeFile(stock, main);
  await setupHerdr(f.request, f.parts);
  const layoutPath = join(app, 'layouts/Spider.json'), layout = JSON.parse(await readFile(layoutPath, 'utf8'));
  expect(layout.children.at(-1)).toMatchObject({ id: 'notification-rail', size: { px: 44 }, radius: 0,
    content: { mod: 'spider-rail', props: { modId: 'spider-rail', feedRoot: join(f.request.config.globalRoot, 'herdr') } } });
  const nodes = (node: any): any[] => [node, ...(node.children ?? []).flatMap(nodes)];
  const body = nodes(layout).find(node => node.id === 'panel-body');
  expect(body.active).toBe('reports');
  expect(body.children).toEqual([
    expect.objectContaining({ id: 'reports', content: { mod: 'spider-reports', props: expect.objectContaining({
      modId: 'spider-reports', nodePath: process.execPath, cliPath: expect.stringMatching(/herdr\/cli\.mjs$/),
    }) } }),
    expect.objectContaining({ id: 'spider' }),
  ]);
  const mod = join(app, 'mods');
  const files = [
    ...['main.js', 'mod.json', 'data.js', 'shared/feed.js', 'icons/notifications.svg'].map(name => `spider-rail/${name}`),
    ...['main.js', 'mod.json', 'backend.js', 'data.js', 'shared/look.js', 'shared/italic.js'].map(name => `spider-reports/${name}`),
  ];
  const journal = await readJournal(f.request.journalRoot);
  for (const file of files) {
    const path = join(mod, file);
    expect((await readFile(path)).length).toBeGreaterThan(0);
    expect(journal.entries.find(entry => entry.path === path)).toMatchObject({ before: null, after: expect.any(String) });
  }
  await setupHerdr(f.request, f.parts);
  expect(JSON.parse(await readFile(layoutPath, 'utf8'))).toEqual(layout);
  const inspect = (await f.ports.doctorParts(f.request)).inspect;
  expect((await inspect('mods', f.request)).failures).toEqual([]);
  expect((await inspect('layout-theme', f.request)).failures).toEqual([]);
  await rollbackHerdr(f.request, f.parts);
  expect(await readFile(stock)).toEqual(main);
  await expect(readFile(layoutPath)).rejects.toMatchObject({ code: 'ENOENT' });
  for (const file of files) await expect(readFile(join(mod, file))).rejects.toMatchObject({ code: 'ENOENT' });
});

test('production doctor rejects a missing sidebar agent block', async () => {
  const f = await focusedSetupFixture();
  await writeFile(join(f.h.directories.app, 'layouts/main.json'), await readFile(resolve('packages/herdr/src/__tests__/fixtures/herdr-0.1.12/layouts/main.json')));
  await setupHerdr(f.request, f.parts);
  const path = join(f.h.directories.app, 'layouts/Spider.json');
  const layout = JSON.parse(await readFile(path, 'utf8'));
  const visit = (node: any) => {
    if (!node.children) return;
    node.children = node.children.filter((child: any) => child.id !== 'agents');
    for (const child of node.children) visit(child);
  };
  visit(layout); await writeFile(path, JSON.stringify(layout));
  expect((await (await f.ports.doctorParts(f.request)).inspect('layout-theme', f.request)).failures)
    .toContainEqual(expect.objectContaining({ code: 'layout-mod-mismatch' }));
});
