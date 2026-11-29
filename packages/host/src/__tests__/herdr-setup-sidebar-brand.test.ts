// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { digest } from '../../../herdr/src/setup/backup.js';
import { rollbackHerdr, setupHerdr } from '../../../herdr/src/setup/installer.js';
import { fastRelease } from './herdr-setup-cross-machine-fixture.js';
import { cleanup } from './herdr-setup-fixture.js';

vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, execFileSync: (...args: Parameters<typeof actual.execFileSync>) => args[0] === 'ps' && args[1]?.[0] === '-U' ? '' : actual.execFileSync(...args) };
});
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); vi.restoreAllMocks(); });

const art = ['spider-mark.svg', 'spider-mark-light.svg', 'spider-wordmark.svg'];
const chrome = (app: string) => join(app, 'mods/spider-chrome');

test('setup stages the path-only brand SVGs and records their hashes in the chrome manifest', async () => {
  const f = await fastRelease('0.1.18');
  const directory = chrome(f.h.directories.app);
  const result = await setupHerdr(f.request, f.parts);
  const manifest = JSON.parse(await readFile(join(directory, 'mod.json'), 'utf8'));
  for (const name of art) {
    const path = join(directory, name);
    expect(result.writes).toContain(path);
    const bytes = await readFile(path);
    expect(bytes).toEqual(await readFile(join(f.root, 'packages/herdr/assets/look/brand', name)));
    const tags = Array.from(bytes.toString('utf8').matchAll(/<([a-z][\w:-]*)\b/gi), match => match[1]);
    expect(new Set(tags)).toEqual(new Set(['svg', 'path']));
    expect(manifest.patchState.files[name]).toBe(digest(bytes));
  }
  expect(result.doctor.failures).toEqual([]);
});

test('undo restores the stock layout and leaves its Herdr brand untouched', async () => {
  const f = await fastRelease('0.1.18');
  const home = f.h.directories.app;
  const stock = join(home, 'mods/workspace-chrome/main.js');
  const original = await readFile(stock);
  await setupHerdr(f.request, f.parts);
  expect(JSON.parse(await readFile(join(home, 'shared.json'), 'utf8')).layout).toBe('Spider');
  expect(await readFile(join(chrome(home), 'main.js'), 'utf8')).toContain('mods/spider-chrome/spider-wordmark.svg');
  const rail = join(home, 'mods/spider-spaces/main.js');
  expect(await readFile(rail, 'utf8')).not.toContain('frame/welcome/herdr.png');
  expect(await readFile(rail, 'utf8')).not.toContain('mods/spider-chrome/spider-mark');
  await rollbackHerdr(f.request, f.parts);
  expect(JSON.parse(await readFile(join(home, 'shared.json'), 'utf8')).layout).toBe('main');
  expect(await readFile(stock)).toEqual(original);
  expect(original.toString()).toContain('child("Herdr")');
  await expect(readFile(rail)).rejects.toMatchObject({ code: 'ENOENT' });
  for (const name of ['main.js', ...art]) await expect(readFile(join(chrome(home), name))).rejects.toMatchObject({ code: 'ENOENT' });
});

test('reapplying setup leaves the installed brand files and journal unchanged', async () => {
  const f = await fastRelease('0.1.18');
  const home = f.h.directories.app;
  const result = await setupHerdr(f.request, f.parts);
  const paths = ['main.js', 'mod.json', ...art].map(name => join(chrome(home), name));
  expect(result.writes).toEqual(expect.arrayContaining(paths));
  paths.push(join(f.request.journalRoot, 'journal.json'));
  const installed = await Promise.all(paths.map(path => readFile(path)));
  expect((await setupHerdr(f.request, f.parts)).writes).toEqual([]);
  expect(await Promise.all(paths.map(path => readFile(path)))).toEqual(installed);
});
