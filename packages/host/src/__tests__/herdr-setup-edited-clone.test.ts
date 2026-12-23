// SPDX-License-Identifier: MIT
import { afterEach, expect, test, vi } from 'vitest';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setupHerdr } from '../../../herdr/src/setup/installer.js';
import { cleanup } from './herdr-setup-fixture.js';
import { fastRelease } from './herdr-setup-cross-machine-fixture.js';

vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, execFileSync: (...args: Parameters<typeof actual.execFileSync>) => args[0] === 'ps' && args[1]?.[0] === '-U' ? '' : actual.execFileSync(...args) };
});
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); vi.restoreAllMocks(); });

test('setup refuses to overwrite a previously owned mod edited by its user', async () => {
  const f = await fastRelease('0.1.21');
  await setupHerdr(f.request, f.parts);
  const path = join(f.h.directories.app, 'mods/spider-agents/main.js');
  const original = await readFile(path);
  const edited = Buffer.concat([original, Buffer.from('\n// local edit\n')]);
  await writeFile(path, edited);
  await expect(setupHerdr(f.request, await f.ports.setupParts(f.request))).rejects.toMatchObject({ code: 'unowned-clone-collision' });
  expect(await readFile(path)).toEqual(edited);
}, 120_000);
