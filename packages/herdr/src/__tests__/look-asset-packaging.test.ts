// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

it.each([
  { file: 'spider-mark.svg', ink: '#303438', tile: '#f4f1e9' },
  { file: 'spider-mark-light.svg', ink: '#f4f1e9', tile: '#303438' },
])('ships the exact README web geometry in $file', ({ file, ink, tile }) => {
  const mark = readFileSync(new URL(`../../assets/look/brand/${file}`, import.meta.url), 'utf8');
  const dark = readFileSync(new URL('../../../../docs/assets/spider-mark-dark.svg', import.meta.url), 'utf8');
  const light = readFileSync(new URL('../../../../docs/assets/spider-mark-light.svg', import.meta.url), 'utf8');
  const web = mark.match(/<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"[^>]+viewBox="0 0 56 56"[^>]*><path d="[^"]+"\/><\/svg>/)?.[0];
  expect(web).toContain(`stroke="${ink}"`);
  const geometry = (svg: string) => svg.trim().replace(/\s(?:x|y|width|height)="[^"]*"/g, '').replace(/stroke="#[a-f0-9]+"/, 'stroke="ink"');
  expect(geometry(web!)).toBe(geometry(dark));
  expect(geometry(web!)).toBe(geometry(light));
  expect(mark).toContain(`fill="${tile}"`);
});

it('packs the native, pane-enabled, and 0.1.18/0.1.21 look assets and the space icons', () => {
  const [pack] = JSON.parse(execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { encoding: 'utf8' }));
  const files: string[] = pack.files.map((file: { path: string }) => file.path);
  const spaceIcons = 'packages/herdr/assets/space-icons/';
  const required = [
    'packages/herdr/assets/sharp/search.svg',
    'packages/herdr/assets/sharp/sidebar.svg',
    'packages/herdr/assets/sharp/plus.svg',
    'packages/herdr/assets/sharp/layers.svg',
    'packages/herdr/assets/sharp/settings.svg',
    'packages/herdr/assets/shared/italic.js',
    ...['main.js', 'model.js', 'catalog.js', 'mod.json', 'LICENSE-LUCIDE.txt', 'icons/rocket.svg']
      .map(file => spaceIcons + file),
    'packages/herdr/assets/look/spaces-a-sidebar/agents-0.1.18.json',
    'packages/herdr/assets/look/spaces-a-sidebar/agents-0.1.21.json',
    'packages/herdr/assets/look/spaces-a-sidebar/spaces-0.1.18.json',
    'packages/herdr/assets/look/spaces-a-sidebar/spaces-0.1.21.json',
    'packages/herdr/assets/look/spaces-a-goto/menu-0.1.18.json',
    'packages/herdr/assets/look/spaces-a-goto/menu-0.1.21.json',
    'packages/herdr/assets/toast/main-0.1.18.js',
    'packages/herdr/assets/toast/main-0.1.21.js',
    'packages/herdr/assets/look/native-navigation-0.1.16.json',
    'packages/herdr/assets/look/native-panel-0.1.16.json',
    'packages/herdr/assets/look/native-picker-0.1.16.json',
    'packages/herdr/assets/look/brand/spider-mark.svg',
    'packages/herdr/assets/look/brand/spider-mark-light.svg',
    'packages/herdr/assets/look/brand/spider-wordmark.svg',
    'packages/herdr/assets/look/pane-navigation-b.json',
    'packages/herdr/assets/look/pane-panel-b.json',
    'packages/herdr/assets/look/pane-picker-b.json',
    'packages/herdr/assets/shared/pane-service-state.js',
    'packages/herdr/assets/agents/quick-exit.js',
    'packages/herdr/assets/sharp/file-text.svg',
    ...['main.js', 'mod.json', 'backend.js'].map(file => `packages/herdr/assets/mods/spider-reports/${file}`),
    'packages/herdr/assets/mods/spider-rail/main.js',
    'packages/herdr/assets/mods/spider-rail/mod.json',
    'packages/herdr/assets/mods/spider-rail/LICENSE-APACHE-2.0.txt',
    ...['folder_open', 'compare_arrows', 'terminal', 'dns', 'notifications', 'balance', 'route']
      .map(icon => `packages/herdr/assets/mods/spider-rail/icons/${icon}.svg`),
  ];
  expect(required.filter(path => !files.includes(path))).toEqual([]);
  expect(files.filter(path => path.startsWith(`${spaceIcons}icons/`) && path.endsWith('.svg'))).toHaveLength(200);
  expect(files.filter(path => path.startsWith(spaceIcons) && path.endsWith('.d.ts'))).toEqual([]);
});
