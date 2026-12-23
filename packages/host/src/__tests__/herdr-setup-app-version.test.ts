// SPDX-License-Identifier: MIT
import { afterEach, expect, test, vi } from 'vitest';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setupHerdr } from '../../../herdr/src/setup/installer.js';
import { readJournal } from '../../../herdr/src/setup/backup.js';
import { cleanup } from './herdr-setup-fixture.js';
import { fastRelease } from './herdr-setup-cross-machine-fixture.js';

vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, execFileSync: (...args: Parameters<typeof actual.execFileSync>) => args[0] === 'ps' && args[1]?.[0] === '-U' ? '' : actual.execFileSync(...args) };
});
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); vi.restoreAllMocks(); });

for (const when of ['before preflight', 'after preflight', 'after staging'] as const) {
  test(`refuses an unsupported or changed app version ${when} before writing`, async () => {
    const f = await fastRelease('0.1.21'), binary = f.request.config.app.binary;
    const settings = join(f.h.directories.app, 'settings.json'), before = await readFile(settings);
    const changeVersion = async () => {
      const wrapper = await readFile(binary, 'utf8');
      await writeFile(binary, wrapper.replace('herdr-app 0.1.21', when === 'before preflight' ? 'herdr-app 0.1.99' : 'herdr-app 0.1.18'));
    };
    if (when === 'before preflight') await changeVersion();
    if (when === 'after preflight') {
      const preflight = f.parts.preflight;
      f.parts.preflight = async request => { const result = await preflight(request); await changeVersion(); return result; };
    }
    if (when === 'after staging') {
      const stage = f.parts.stageLook;
      f.parts.stageLook = async (...args) => { const result = await stage(...args); await changeVersion(); return result; };
    }
    await expect(setupHerdr(f.request, f.parts)).rejects.toMatchObject({ code: 'upstream-version-mismatch' });
    expect(await readFile(settings)).toEqual(before);
    expect((await readJournal(f.request.journalRoot)).entries).toEqual([]);
    await expect(readFile(join(f.h.directories.app, 'mods/spider-agents/main.js'))).rejects.toMatchObject({ code: 'ENOENT' });
  }, 60000);
}
