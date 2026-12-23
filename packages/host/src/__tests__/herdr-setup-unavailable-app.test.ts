// SPDX-License-Identifier: MIT
import { afterEach, expect, test, vi } from 'vitest';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setupHerdr } from '../../../herdr/src/setup/installer.js';
import { readJournal } from '../../../herdr/src/setup/backup.js';
import { cleanup } from './herdr-setup-fixture.js';
import { focusedSetupFixture } from './herdr-setup-focused-fixture.js';
import { fastRelease } from './herdr-setup-cross-machine-fixture.js';

vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, execFileSync: (...args: Parameters<typeof actual.execFileSync>) => args[0] === 'ps' && args[1]?.[0] === '-U' ? '' : actual.execFileSync(...args) };
});
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); vi.restoreAllMocks(); });

test.each(['missing binary', 'unrecognized version'] as const)('setup refuses %s before installing', async reason => {
  const f = await focusedSetupFixture(), binary = f.request.config.app.binary;
  const settings = join(f.h.directories.app, 'settings.json'), keys = join(f.h.directories.app, 'keys.json');
  const before = await Promise.all([readFile(settings), readFile(keys)]);
  if (reason === 'missing binary') await rm(binary);
  else await writeFile(binary, (await readFile(binary, 'utf8')).replace('herdr-app 0.1.21', 'unknown'));
  await expect(setupHerdr(f.request, f.parts)).rejects.toMatchObject({ code: 'upstream-version-unavailable' });
  expect(await Promise.all([readFile(settings), readFile(keys)])).toEqual(before);
  expect((await readJournal(f.request.journalRoot)).entries).toEqual([]);
  await expect(readFile(join(f.h.directories.app, 'mods/spider-agents/main.js'))).rejects.toMatchObject({ code: 'ENOENT' });
}, 60_000);

test.each(['after preflight', 'after staging'] as const)('setup refuses a lost app version %s before installing', async when => {
  const f = await fastRelease('0.1.21'), binary = f.request.config.app.binary;
  const settings = join(f.h.directories.app, 'settings.json'), keys = join(f.h.directories.app, 'keys.json');
  const before = await Promise.all([readFile(settings), readFile(keys)]);
  const loseVersion = async () => await writeFile(binary, (await readFile(binary, 'utf8')).replace('herdr-app 0.1.21', 'unknown'));
  if (when === 'after preflight') {
    const preflight = f.parts.preflight;
    f.parts.preflight = async request => { const result = await preflight(request); await loseVersion(); return result; };
  } else {
    const stage = f.parts.stageLook;
    f.parts.stageLook = async (...args) => { const result = await stage(...args); await loseVersion(); return result; };
  }
  await expect(setupHerdr(f.request, f.parts)).rejects.toMatchObject({ code: 'upstream-version-unavailable' });
  expect(await Promise.all([readFile(settings), readFile(keys)])).toEqual(before);
  expect((await readJournal(f.request.journalRoot)).entries).toEqual([]);
  await expect(readFile(join(f.h.directories.app, 'mods/spider-agents/main.js'))).rejects.toMatchObject({ code: 'ENOENT' });
}, 60_000);
