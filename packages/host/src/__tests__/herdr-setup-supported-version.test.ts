// SPDX-License-Identifier: MIT
import { afterEach, expect, test, vi } from 'vitest';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setupHerdr } from '../../../herdr/src/setup/installer.js';
import { readJournal } from '../../../herdr/src/setup/backup.js';
import { cleanup } from './herdr-setup-fixture.js';
import { focusedSetupFixture } from './herdr-setup-focused-fixture.js';

vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, execFileSync: (...args: Parameters<typeof actual.execFileSync>) => args[0] === 'ps' && args[1]?.[0] === '-U' ? '' : actual.execFileSync(...args) };
});
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); vi.restoreAllMocks(); });

test.each(['0.1.12', '0.1.13', '0.1.16', '0.1.18', '0.1.99'])('refuses app %s without writing', async version => {
  const f = await focusedSetupFixture(), binary = f.request.config.app.binary;
  const settings = join(f.h.directories.app, 'settings.json'), keys = join(f.h.directories.app, 'keys.json');
  const before = await Promise.all([readFile(settings), readFile(keys)]);
  await writeFile(binary, (await readFile(binary, 'utf8')).replace('herdr-app 0.1.21', `herdr-app ${version}`));
  await expect(setupHerdr(f.request, f.parts)).rejects.toMatchObject({
    code: 'upstream-version-mismatch', message: expect.stringContaining(`Found Herdr app ${version}; setup requires 0.1.21`),
  });
  expect(await Promise.all([readFile(settings), readFile(keys)])).toEqual(before);
  expect((await readJournal(f.request.journalRoot)).entries).toEqual([]);
  await expect(readFile(join(f.h.directories.app, 'mods/spider-agents/main.js'))).rejects.toMatchObject({ code: 'ENOENT' });
}, 60000);
