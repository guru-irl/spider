// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { afterEach, expect, test, vi } from 'vitest';
import { mkdir, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { setupHerdr, rollbackHerdr } from '../../../herdr/src/setup/installer.js';
import { readJournal } from '../../../herdr/src/setup/backup.js';
import { cleanup } from './herdr-setup-fixture.js';
import { releaseFixture } from './herdr-setup-release-fixture.js';
import { useStaticSetupApp } from './herdr-setup-focused-fixture.js';

const interruption = vi.hoisted(() => ({ target: '', journal: '', physical: '', enabled: false, fired: false }));
vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, mkdir: async (...args: Parameters<typeof actual.mkdir>) => {
    const result = await actual.mkdir(...args);
    const journal = interruption.enabled ? JSON.parse(await actual.readFile(interruption.journal, 'utf8').catch(() => '{}')) : {};
    const stage = journal.modStages?.find((stage: { destination: string; path: string }) => stage.destination === interruption.target && stage.path === args[0]);
    if (interruption.enabled && stage) {
      interruption.physical = String(args[0]);
      interruption.enabled = false; interruption.fired = true;
      throw new Error('interrupted after directory creation');
    }
    return result;
  } };
});
vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, execFileSync: (...args: Parameters<typeof actual.execFileSync>) => args[0] === 'ps' && args[1]?.[0] === '-U' ? '' : actual.execFileSync(...args) };
});
afterEach(async () => { interruption.enabled = false; for (const close of cleanup.splice(0).reverse()) await close(); vi.restoreAllMocks(); });

test('setup recovers a private staging directory without exposing an empty mod', async () => {
  const f = await useStaticSetupApp(await releaseFixture('0.1.13', { coreTransport: 'socket' }), '0.1.13');
  const directory = join(f.h.directories.app, 'mods/spider-new-menu');
  interruption.journal = join(f.request.journalRoot, 'journal.json');
  interruption.target = directory; interruption.fired = false; interruption.enabled = true;
  await expect(setupHerdr(f.request, f.parts)).rejects.toThrow('interrupted after directory creation');
  expect(interruption.fired).toBe(true);
  await expect(stat(directory)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await readdir(interruption.physical)).toEqual([]);
  const before = await stat(interruption.physical), journal = await readJournal(f.request.journalRoot);
  expect(journal.entries.length).toBeGreaterThan(0);
  expect(journal.modDirectories?.some(entry => entry.path === directory) ?? false).toBe(false);
  await setupHerdr(f.request, f.parts);
  expect((await stat(directory)).ino).toBe(before.ino);
  const doctor = await f.ports.doctorParts(f.request);
  for (const item of ['mods', 'clones'] as const) {
    const result = await doctor.inspect(item, f.request);
    expect(result.failures).toEqual([]);
    expect((result.warnings ?? []).every(warning => warning.code === 'inspection-unavailable' && warning.message.includes('source content matches; mod loading is not verified'))).toBe(true);
  }
  await rollbackHerdr(f.request, f.parts);
  await expect(stat(directory)).rejects.toMatchObject({ code: 'ENOENT' });
  expect((await readdir(f.h.directories.app)).filter(name => name.startsWith('.spider-mod-'))).toEqual([]);
});


test('setup reuses an unrecorded empty mod directory left by an older interrupted install', async () => {
  const f = await useStaticSetupApp(await releaseFixture('0.1.13', { coreTransport: 'socket' }), '0.1.13');
  const directory = join(f.h.directories.app, 'mods/spider-new-menu');
  await mkdir(directory, { recursive: true });
  const before = await stat(directory);
  expect(await readdir(directory)).toEqual([]);
  expect((await readJournal(f.request.journalRoot)).modDirectories?.some(entry => entry.path === directory) ?? false).toBe(false);
  await setupHerdr(f.request, f.parts);
  expect((await stat(directory)).ino).toBe(before.ino);
  const doctor = await f.ports.doctorParts(f.request);
  expect((await doctor.inspect('clones', f.request)).failures).toEqual([]);
  await rollbackHerdr(f.request, f.parts);
  expect((await stat(directory)).ino).toBe(before.ino);
  expect(await readdir(directory)).toEqual([]);
  expect((await readdir(join(f.request.journalRoot, 'backups'))).filter(name => name.startsWith('checkpoint-'))).toEqual([]);
});
