// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { afterEach, expect, test, vi } from 'vitest';
import { mkdir, readFile, writeFile, readdir, chmod, stat, unlink } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { setupHerdr } from '../../../herdr/src/setup/installer.js';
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

test.each(['layout-theme', 'keys', 'patch-version'] as const)('production doctor checks %s content even if its journal hash matches', async item => {
  const f = await focusedSetupFixture(); await setupHerdr(f.request, f.parts);
  const path = item === 'layout-theme' ? join(f.h.directories.app, 'layouts/Spider.json') : item === 'keys' ? join(f.h.directories.app, 'keys.json') : join(f.h.directories.app, 'mods/spider-agents/mod.json');
  const json = JSON.parse(await readFile(path, 'utf8'));
  if (item === 'layout-theme') json.theme = 'wrong';
  if (item === 'keys') json.terminal['cmd-shift-o'] = 'wrong';
  if (item === 'patch-version') json.clonedFrom.version = '0.0.0';
  await writeFile(path, JSON.stringify(json)); await claimCurrentHash(f, path);
  expect((await (await f.ports.doctorParts(f.request)).inspect(item, f.request)).failures.length).toBeGreaterThan(0);
});

test('setup applies and updates registrations, and doctor warns about unapplied, removed, invalid, and skipped entries', async () => {
  const f = await focusedSetupFixture();
  const register = async (mod: string, fields: Record<string, unknown> = {}) => {
    const directory = join(f.h.directories.app, 'mods', mod);
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, 'panel.svg'), '<svg/>');
    await writeFile(join(directory, 'spider-rail.json'), JSON.stringify({ version: 1, name: 'Notes', icon: 'panel.svg', ...fields }));
  };
  const inspect = async () => (await f.ports.doctorParts(f.request)).inspect('layout-theme', f.request);
  const layoutPath = join(f.h.directories.app, 'layouts/Spider.json');
  const layoutText = () => readFile(layoutPath, 'utf8');
  const warning = (code: string, message: RegExp) => expect.objectContaining({ code, message: expect.stringMatching(message), repair: expect.stringContaining('/herdr-setup') });
  await register('old-panel', { order: 0 });
  await register('notes-panel', { order: 1, props: { section: 'home' } });
  await register('broken-panel', { version: 2 });
  await register('spider-rail');
  await setupHerdr(f.request, f.parts);
  const initial = await layoutText();
  expect(initial).toContain('"id": "ext-old-panel"');
  expect(initial).toContain('"id": "ext-notes-panel"');
  expect(initial).not.toContain('"id": "ext-spider-rail"');
  expect(initial).not.toContain('"id": "ext-broken-panel"');
  await setupHerdr(f.request, f.parts);
  expect(await layoutText()).toBe(initial);

  await unlink(join(f.h.directories.app, 'mods/old-panel/spider-rail.json'));
  await register('notes-panel', { order: 1, name: 'Work notes', props: { section: 'work' } });
  for (const [i, mod] of ['reading-panel', 'tasks-panel', 'calendar-panel', 'overflow-panel'].entries()) await register(mod, { order: 2 + i });
  const before = await inspect();
  expect(before.failures).toEqual([]);
  expect(before.warnings).toEqual(expect.arrayContaining([
    warning('rail-registration-invalid', /broken-panel.*version/),
    warning('rail-registration-invalid', /spider-rail.*setup installs/),
    warning('rail-entry-skipped', /overflow-panel.*4/),
    warning('rail-layout-drift', /reading-panel.*missing/),
    warning('rail-layout-drift', /notes-panel.*differs/),
    warning('rail-layout-drift', /ext-old-panel.*no valid registration/),
  ]));
  const rerun = await setupHerdr(f.request, f.parts);
  expect(rerun.doctor.warnings).toEqual(expect.arrayContaining([warning('rail-entry-skipped', /overflow-panel.*4/)]));
  const updated = await layoutText();
  expect(updated).not.toContain('ext-old-panel');
  expect(updated).not.toContain('ext-overflow-panel');
  expect(updated).toContain('"name": "Work notes"');
  expect(updated).toContain('"section": "work"');
  expect((await inspect()).warnings?.filter(issue => issue.code === 'rail-layout-drift')).toEqual([]);
});

test('production doctor accepts folded sidebar blocks', async () => {
  const f = await focusedSetupFixture();
  await writeFile(join(f.h.directories.app, 'layouts/main.json'), await readFile(resolve('packages/herdr/src/__tests__/fixtures/herdr-0.1.12/layouts/main.json')));
  await setupHerdr(f.request, f.parts);
  const path = join(f.h.directories.app, 'layouts/Spider.json');
  const layout = JSON.parse(await readFile(path, 'utf8'));
  const found: string[] = [];
  const visit = (node: any) => {
    if (['brand', 'agents', 'sidebar-footer'].includes(node.id)) { node.hidden = true; found.push(node.id); }
    for (const child of node.children ?? []) visit(child);
  };
  visit(layout);
  expect(found.sort()).toEqual(['agents', 'brand', 'sidebar-footer']);
  await writeFile(path, JSON.stringify(layout));
  expect((await (await f.ports.doctorParts(f.request)).inspect('layout-theme', f.request)).failures).toEqual([]);
});
