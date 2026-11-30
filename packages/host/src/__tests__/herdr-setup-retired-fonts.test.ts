// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { afterEach, expect, test, vi } from 'vitest';
import { chmod, mkdir, readFile, readdir, rmdir, writeFile } from 'node:fs/promises';
import { readCheckpoint } from '../../../herdr/src/setup/checkpoint.js';
import { join } from 'node:path';
import { setupHerdr, undoHerdrUpgrade, rollbackHerdr } from '../../../herdr/src/setup/installer.js';
import { digest, readJournal, saveJournal } from '../../../herdr/src/setup/backup.js';
import { fontFixture } from '../../../herdr/src/__tests__/font-fixture.js';
import { cleanup, type SetupFixture } from './herdr-setup-fixture.js';
import { focusedSetupFixture } from './herdr-setup-focused-fixture.js';

vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, rmdir: vi.fn(actual.rmdir) };
});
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

test('full rollback keeps unchanged retired fonts absent and setup succeeds again', async () => {
  const f = await focusedSetupFixture(); await setupHerdr(f.request, f.parts); await installOldFonts(f);
  await setupHerdr(f.request, f.parts); await rollbackHerdr(f.request, f.parts);
  for (const name of names) expect(await absent(pathFor(f, name)), name).toBe(true);
  await expect(setupHerdr(f.request, f.parts)).resolves.toBeDefined();
});

test('retry after unlink permission failure retires fonts and full rollback keeps them absent', async () => {
  const f = await focusedSetupFixture(); await setupHerdr(f.request, f.parts); await installOldFonts(f);
  const directory = join(f.h.directories.app, 'fonts');
  await chmod(directory, 0o500);
  try { await expect(setupHerdr(f.request, f.parts)).rejects.toThrow(/EACCES/); }
  finally { await chmod(directory, 0o700); }
  const journal = await readJournal(f.request.journalRoot);
  expect(journal.verified).toBe(false);
  for (const name of names) expect(journal.entries.find(entry => entry.path === pathFor(f, name))?.after).toBeNull();
  await setupHerdr(f.request, f.parts);
  for (const name of names) expect(await absent(pathFor(f, name)), name).toBe(true);
  await rollbackHerdr(f.request, f.parts);
  for (const name of names) expect(await absent(pathFor(f, name)), name).toBe(true);
});

test('retirement starts a separate upgrade sequence and undo keeps the first setup', async () => {
  const f = await focusedSetupFixture(); await setupHerdr(f.request, f.parts);
  const settings = join(f.request.config.agentDirectory, 'settings.json');
  const first = await readFile(settings); await installOldFonts(f);
  await setupHerdr(f.request, f.parts);
  expect((await readCheckpoint(f.request.journalRoot))?.runs).toHaveLength(1);
  await undoHerdrUpgrade(f.request, f.parts);
  expect(await readFile(settings)).toEqual(first);
  expect((await readJournal(f.request.journalRoot)).verified).toBe(true);
  for (const name of names) expect(await absent(pathFor(f, name)), name).toBe(false);
});

test('retry removes an empty fonts directory left by an interrupted retirement', async () => {
  const f = await focusedSetupFixture(); await setupHerdr(f.request, f.parts); await installOldFonts(f);
  const directory = join(f.h.directories.app, 'fonts');
  const real = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  vi.mocked(rmdir).mockImplementation(async (path, options) => {
    if (path === directory) throw Object.assign(new Error('interrupted directory removal'), { code: 'EACCES' });
    return real.rmdir(path, options);
  });
  await expect(setupHerdr(f.request, f.parts)).rejects.toThrow('interrupted directory removal');
  expect(await readdir(directory)).toEqual([]);
  vi.mocked(rmdir).mockImplementation(real.rmdir);
  await setupHerdr(f.request, f.parts);
  await expect(readdir(directory)).rejects.toMatchObject({ code: 'ENOENT' });
});

test('dry run lists refusal for an edited retired font', async () => {
  const f = await focusedSetupFixture(); await setupHerdr(f.request, f.parts); await installOldFonts(f);
  const path = pathFor(f, names[0]!); await writeFile(path, 'user edited');
  const result = await setupHerdr({ ...f.request, dryRun: true }, f.parts);
  expect(result.plan?.files).toContainEqual({ path, action: 'remove', refusal: expect.objectContaining({ code: 'managed-artifact-changed' }) });
  expect(await readFile(path, 'utf8')).toBe('user edited');
});

test('setup skips an unowned same-named font with one warning', async () => {
  const f = await focusedSetupFixture(); await setupHerdr(f.request, f.parts);
  const directory = join(f.h.directories.app, 'fonts'); await mkdir(directory, { recursive: true });
  const other = join(directory, 'personal.ttf'), path = pathFor(f, names[0]!);
  await writeFile(other, 'personal'); await writeFile(path, 'unowned');
  const warnings: string[] = []; f.parts.warn = message => warnings.push(message);
  await setupHerdr(f.request, f.parts);
  expect(await readFile(path, 'utf8')).toBe('unowned');
  expect(await readFile(other, 'utf8')).toBe('personal');
  expect(warnings).toHaveLength(1); expect(warnings[0]).toContain(path);
});

test('a file recreated after retirement is kept even with replacement, with one warning', async () => {
  const f = await focusedSetupFixture(); await setupHerdr(f.request, f.parts); await installOldFonts(f);
  await setupHerdr(f.request, f.parts);
  const directory = join(f.h.directories.app, 'fonts'), path = pathFor(f, names[0]!);
  await mkdir(directory, { recursive: true }); await writeFile(path, 'new personal font');
  const warnings: string[] = []; f.parts.warn = message => warnings.push(message);
  await setupHerdr({ ...f.request, replaceChanged: true }, f.parts);
  expect(await readFile(path, 'utf8')).toBe('new personal font');
  expect(warnings).toHaveLength(1); expect(warnings[0]).toContain(path);
});
