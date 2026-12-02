// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { readRailEntries } from '../look/rail-entries.js';

function appHome() {
  // Vitest creates and cleans up this isolated root for the test file.
  const root = process.env.SPIDER_GLOBAL_ROOT;
  if (!root) throw new Error('Missing Vitest fixture root');
  return mkdtemp(join(root, 'rail-entries-'));
}
const valid = { version: 1, name: 'Notes', icon: 'icons/notes.svg' };
async function register(home: string, mod: string, text: string) {
  const directory = join(home, 'mods', mod);
  await mkdir(join(directory, 'icons'), { recursive: true });
  await writeFile(join(directory, 'icons/notes.svg'), '<svg/>');
  await writeFile(join(directory, 'spider-rail.json'), text);
  return directory;
}

it('sorts by order then mod name, defaults order to 100 and reports skipped entries', async () => {
  const home = await appHome();
  await mkdir(join(home, 'mods/no-registration'), { recursive: true });
  for (const [mod, order] of [['z-panel', 10], ['a-panel', 10], ['notes-panel', -1], ['d-panel', undefined], ['e-panel', 101], ['f-panel', 200]] as const) {
    await register(home, mod, JSON.stringify({ ...valid, order, props: { section: 'work' }, badge: mod === 'notes-panel' ? '~/notes.json' : '/fixture/notes.json' }));
  }
  const result = await readRailEntries(home, []);
  expect(result.entries.map(entry => entry.mod)).toEqual(['notes-panel', 'a-panel', 'z-panel', 'd-panel']);
  expect(result.entries[0]).toMatchObject({ name: 'Notes', icon: 'icons/notes.svg', props: { section: 'work' }, badge: '~/notes.json' });
  expect(result.entries[1]?.badge).toBe('/fixture/notes.json');
  expect(result.issues).toEqual([
    expect.objectContaining({ mod: 'e-panel', reason: expect.stringMatching(/limit.*4/i) }),
    expect.objectContaining({ mod: 'f-panel', reason: expect.stringMatching(/limit.*4/i) }),
  ]);
});

it.each([
  ['malformed JSON', '{', /JSON/],
  ['non-object', '[]', /object/],
  ['missing version', JSON.stringify({ ...valid, version: undefined }), /version/],
  ['wrong version', JSON.stringify({ ...valid, version: 2 }), /version/],
  ['missing name', JSON.stringify({ ...valid, name: undefined }), /name/],
  ['empty name', JSON.stringify({ ...valid, name: ' ' }), /name/],
  ['long name', JSON.stringify({ ...valid, name: 'a'.repeat(33) }), /32/],
  ['control character', JSON.stringify({ ...valid, name: 'Notes\u0085' }), /control/],
  ['missing icon', JSON.stringify({ ...valid, icon: undefined }), /icon/],
  ['non-SVG icon', JSON.stringify({ ...valid, icon: 'icon.png' }), /\.svg/],
  ['absolute icon', JSON.stringify({ ...valid, icon: '/icons/notes.svg' }), /relative/],
  ['backslash', JSON.stringify({ ...valid, icon: 'icons\\notes.svg' }), /relative/],
  ['path traversal', JSON.stringify({ ...valid, icon: '../notes.svg' }), /relative/],
  ['unknown icon', JSON.stringify({ ...valid, icon: 'missing.svg' }), /icon.*file/],
  ['non-finite order', JSON.stringify(valid).replace(/}$/, ',"order":1e999}'), /order/],
  ['non-number order', JSON.stringify({ ...valid, order: '1' }), /order/],
  ['array props', JSON.stringify({ ...valid, props: [] }), /props/],
  ['null props', JSON.stringify({ ...valid, props: null }), /props/],
  ['relative badge', JSON.stringify({ ...valid, badge: 'badge.json' }), /badge/],
  ['non-string badge', JSON.stringify({ ...valid, badge: 3 }), /badge/],
  ['over 16 KiB in UTF-8 bytes', JSON.stringify({ ...valid, props: { padding: 'é'.repeat(8192) } }), /16 KiB/],
])('reports a registration with %s and keeps other registrations', async (_label, text, reason) => {
  const home = await appHome();
  await register(home, 'notes-panel', text);
  await register(home, 'reading-panel', JSON.stringify(valid));
  const result = await readRailEntries(home, []);
  expect(result.entries.map(entry => entry.mod)).toEqual(['reading-panel']);
  expect(result.issues).toEqual([{ mod: 'notes-panel', reason: expect.stringMatching(reason), kind: 'invalid' }]);
});

it('rejects invalid mod names, managed mods and icons that point outside their mod', async () => {
  const home = await appHome();
  for (const mod of ['Invalid-Panel', 'spider-rail', 'notes-panel']) await register(home, mod, JSON.stringify(valid));
  await writeFile(join(home, 'outside.svg'), '<svg/>');
  const icon = join(home, 'mods/notes-panel/icons/notes.svg');
  await rm(icon);
  await symlink(join(home, 'outside.svg'), icon);
  const result = await readRailEntries(home, ['spider-rail']);
  expect(result.entries).toEqual([]);
  expect(result.issues).toEqual(expect.arrayContaining([
    expect.objectContaining({ mod: 'Invalid-Panel', reason: expect.stringMatching(/mod name/) }),
    expect.objectContaining({ mod: 'spider-rail', reason: expect.stringMatching(/setup installs/) }),
    expect.objectContaining({ mod: 'notes-panel', reason: expect.stringMatching(/outside/) }),
  ]));
});

it('accepts a registration at the byte limit with a 32-character name', async () => {
  const home = await appHome();
  const text = JSON.stringify({ ...valid, name: '🗒'.repeat(32) });
  await register(home, 'notes-panel', text + ' '.repeat(16 * 1024 - Buffer.byteLength(text)));
  const result = await readRailEntries(home, []);
  expect(result.entries.map(entry => entry.name)).toEqual(['🗒'.repeat(32)]);
  expect(result.issues).toEqual([]);
});
