// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';

const helper = resolve('packages/herdr/src/look/sharp-icons.ts');
it('stages sharp icons without changing the built-in chrome', async () => {
  expect(existsSync(helper)).toBe(true);
  if (!existsSync(helper)) return;
  const { stageSharpIcons } = await import('../look/sharp-icons.js');
  const root = '/fixture/mods';
  const file = (path: string, value: string) => ({ path: join(root, path), bytes: Buffer.from(value) });
  const files = [
    file('workspace-chrome/search.svg', 'original'),
    file('spider-chrome/search.svg', 'cloned original'),
    file('spider-chrome/mod.json', JSON.stringify({ patchState: { version: 1, files: { 'search.svg': 'old', 'main.js': 'old' } } })),
    file('spider-chrome/main.js', 'svg("mods/workspace-chrome/search.svg")'),
    file('spider-agents/main.js', 'svg(`mods/workspace-chrome/${kind}.svg`)'),
    file('spider-pane/main.js', 'svg("mods/workspace-chrome/terminal.svg"); svg("mods/workspace-chrome/close.svg")'),
    file('spider-picker/main.js', 'svg("mods/workspace-chrome/search.svg")'),
    file('spider-agents/mod.json', JSON.stringify({ patchState: { version: 1, files: { 'main.js': 'old' } } })),
  ];
  stageSharpIcons(files, root, [{ name: 'search.svg', bytes: Buffer.from('sharp') }]);
  const get = (path: string) => files.find(entry => entry.path === join(root, path))!.bytes.toString();
  const hash = (value: string) => createHash('sha256').update(value).digest('hex');
  expect.soft(get('workspace-chrome/search.svg')).toBe('original');
  expect.soft(get('spider-chrome/search.svg')).toBe('sharp');
  expect.soft(get('spider-chrome/main.js')).toBe('svg("mods/spider-chrome/search.svg")');
  expect.soft(get('spider-agents/main.js')).toBe('svg(`mods/spider-chrome/${kind}.svg`)');
  expect.soft(get('spider-pane/main.js')).toBe('svg("mods/workspace-chrome/terminal.svg"); svg("mods/spider-chrome/close.svg")');
  expect.soft(get('spider-picker/main.js')).toBe('svg("mods/workspace-chrome/search.svg")');
  expect.soft(JSON.parse(get('spider-chrome/mod.json')).patchState.files).toEqual({ 'search.svg': hash('sharp'), 'main.js': hash(get('spider-chrome/main.js')) });
  expect.soft(JSON.parse(get('spider-agents/mod.json')).patchState.files['main.js']).toBe(hash(get('spider-agents/main.js')));
});
