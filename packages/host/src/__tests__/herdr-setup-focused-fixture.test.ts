import { afterEach, expect, test, vi } from 'vitest';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { cleanup } from './herdr-setup-fixture.js';
import { focusedSetupFixture } from './herdr-setup-focused-fixture.js';

vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, execFileSync: (...args: Parameters<typeof actual.execFileSync>) => args[0] === 'ps' && args[1]?.[0] === '-U' ? '' : actual.execFileSync(...args) };
});
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); vi.restoreAllMocks(); });

test('focused fixtures isolate a small, consistent set of real space icons', async () => {
  const source = resolve('packages/herdr/assets/space-icons');
  const before = await readFile(join(source, 'catalog.js'));
  const f = await focusedSetupFixture({ startCores: false, localOnly: true });
  const assets = join(f.root, 'packages/herdr/assets'), icons = join(assets, 'space-icons');
  expect((await readdir(join(icons, 'icons'))).sort()).toEqual(['rocket.svg', 'search.svg', 'terminal.svg']);
  // These fixture modules are generated at runtime under a unique test root.
  const catalog = await import(/* @vite-ignore */ pathToFileURL(join(icons, 'catalog.js')).href);
  const look = await import(/* @vite-ignore */ pathToFileURL(join(assets, 'shared/look.js')).href);
  expect([...catalog.SPACE_ICON_IDS].sort()).toEqual(['rocket', 'search', 'terminal']);
  expect([...look.SPACE_ICON_IDS].sort()).toEqual(['rocket', 'search', 'terminal']);
  for (const name of ['rocket', 'search', 'terminal']) {
    expect(await readFile(join(icons, 'icons', `${name}.svg`))).toEqual(await readFile(join(source, 'icons', `${name}.svg`)));
  }
  await writeFile(join(icons, 'icons/rocket.svg'), 'edited fixture');
  expect(await readFile(join(source, 'icons/rocket.svg'))).not.toEqual(Buffer.from('edited fixture'));
  expect(await readFile(join(source, 'catalog.js'))).toEqual(before);
});
