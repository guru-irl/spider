// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { afterEach, expect, test, vi } from 'vitest';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setupHerdr, undoHerdrUpgrade, rollbackHerdr } from '../../../herdr/src/setup/installer.js';
import { digest, readJournal, saveJournal } from '../../../herdr/src/setup/backup.js';
import { fontFixture } from '../../../herdr/src/__tests__/font-fixture.js';
import { cleanup, type SetupFixture } from './herdr-setup-fixture.js';
import { focusedSetupFixture } from './herdr-setup-focused-fixture.js';

vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, execFileSync: (...args: Parameters<typeof actual.execFileSync>) => args[0] === 'ps' && args[1]?.[0] === '-U' ? '' : actual.execFileSync(...args) };
});
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); vi.restoreAllMocks(); });

const names = ['GoogleSansFlex.ttf', 'GlassLabel-Bold.ttf', 'GoogleSansFlex-OFL.txt', 'GoogleSansFlex-TRADEMARKS.md'];
const pathFor = (f: SetupFixture, name: string) => join(f.h.directories.app, 'fonts', name);
const absent = async (path: string) => readFile(path).then(() => false, (error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return true; throw error; });

async function installOldFonts(f: SetupFixture) {
  const journal = await readJournal(f.request.journalRoot);
  await mkdir(join(f.h.directories.app, 'fonts'), { recursive: true });
  for (const name of names) {
    const path = pathFor(f, name), bytes = name.endsWith('.ttf') ? fontFixture(`Old ${name}`) : Buffer.from(`old setup asset ${name}`);
    await writeFile(path, bytes);
    journal.entries = journal.entries.filter(entry => entry.path !== path);
    journal.entries.push({ path, before: null, after: digest(bytes), backup: null, mode: 0o600 });
  }
  await saveJournal(f.request.journalRoot, journal);
}

test('fresh setup does not install retired fonts and doctor accepts their absence', async () => {
  const f = await focusedSetupFixture();
  const result = await setupHerdr(f.request, f.parts);
  for (const name of names) expect(await absent(pathFor(f, name)), name).toBe(true);
  expect(result.doctor.failures).toEqual([]);
  expect((await (await f.ports.doctorParts(f.request)).inspect('fonts', f.request)).failures).toEqual([]);
});

test('upgrade retires owned fonts and undo restores their exact bytes', async () => {
  const f = await focusedSetupFixture(); await setupHerdr(f.request, f.parts); await installOldFonts(f);
  const before = await Promise.all(names.map(name => readFile(pathFor(f, name))));
  const plan = await setupHerdr({ ...f.request, dryRun: true }, f.parts);
  for (const name of names) expect(plan.plan?.files).toContainEqual({ path: pathFor(f, name), action: 'remove' });
  const result = await setupHerdr(f.request, f.parts);
  for (const name of names) { expect(result.writes).toContain(pathFor(f, name)); expect(await absent(pathFor(f, name))).toBe(true); }
  await expect(readdir(join(f.h.directories.app, 'fonts'))).rejects.toMatchObject({ code: 'ENOENT' });
  expect(result.doctor.failures).toEqual([]);
  const repeat = await setupHerdr(f.request, f.parts);
  for (const name of names) expect(repeat.writes).not.toContain(pathFor(f, name));
  await undoHerdrUpgrade(f.request, f.parts);
  for (let i = 0; i < names.length; i++) expect(await readFile(pathFor(f, names[i]!))).toEqual(before[i]);
});

test('edited retired font is refused unless replacement is authorized, then full rollback restores it', async () => {
  const f = await focusedSetupFixture(); await setupHerdr(f.request, f.parts); await installOldFonts(f);
  const path = pathFor(f, names[0]!); await writeFile(path, 'user edited');
  await expect(setupHerdr(f.request, f.parts)).rejects.toThrow(/--replace-changed/);
  expect(await readFile(path, 'utf8')).toBe('user edited');
  for (const name of names.slice(1)) expect(await absent(pathFor(f, name))).toBe(false);
  await setupHerdr({ ...f.request, replaceChanged: true }, f.parts);
  expect(await absent(path)).toBe(true);
  await rollbackHerdr(f.request, f.parts);
  expect(await readFile(path, 'utf8')).toBe('user edited');
});

test('setup refuses to remove a retired file still used as a custom font', async () => {
  const f = await focusedSetupFixture(); await setupHerdr(f.request, f.parts); await installOldFonts(f);
  const path = pathFor(f, names[0]!), license = pathFor(f, names[2]!);
  const request = { ...f.request, config: { ...f.request.config, fonts: { body: { path, license } } } };
  await expect(setupHerdr(request, f.parts)).rejects.toMatchObject({ code: 'retired-font-in-use' });
  for (const name of names) expect(await absent(pathFor(f, name))).toBe(false);
});

test('upgrade leaves unrelated fonts in the directory', async () => {
  const f = await focusedSetupFixture(); await setupHerdr(f.request, f.parts); await installOldFonts(f);
  const personal = join(f.h.directories.app, 'fonts/personal.ttf'); await writeFile(personal, 'personal');
  await setupHerdr(f.request, f.parts);
  expect(await readFile(personal, 'utf8')).toBe('personal');
  for (const name of names) expect(await absent(pathFor(f, name))).toBe(true);
});

test('setup keeps unrelated fonts and refuses an unowned same-named font', async () => {
  const f = await focusedSetupFixture(); await setupHerdr(f.request, f.parts);
  const directory = join(f.h.directories.app, 'fonts'); await mkdir(directory, { recursive: true });
  const other = join(directory, 'personal.ttf'), path = pathFor(f, names[0]!);
  await writeFile(other, 'personal'); await writeFile(path, 'unowned');
  await expect(setupHerdr(f.request, f.parts)).rejects.toThrow(/--replace-changed|unowned/);
  expect(await readFile(path, 'utf8')).toBe('unowned');
  expect(await readFile(other, 'utf8')).toBe('personal');
});
