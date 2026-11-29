// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';

it('does not select retired font families in the look defaults', () => {
  const root = resolve('packages/herdr');
  const sources = [
    'assets/look/layout-edits.json', 'assets/machines/picker.js', 'assets/picker/main.js',
    'assets/mods/spider/main.js', 'assets/tabs/autohide.js', 'assets/toast/main.js',
    'assets/toast/main-0.1.18.js', 'src/config.ts', 'src/contracts.ts', 'src/look/layout.ts',
  ].map(path => [path, readFileSync(resolve(root, path), 'utf8')] as const);
  const fonts = readFileSync(resolve(root, 'src/look/fonts.ts'), 'utf8');
  sources.push(['src/look/fonts.ts defaults', fonts.match(/const families = [^;]+;/)?.[0] ?? '']);
  const replacements: string[] = [];
  function collect(value: unknown): void {
    if (!value || typeof value !== 'object') return;
    for (const [key, child] of Object.entries(value)) {
      if (key === 'replacement' && typeof child === 'string') replacements.push(child);
      else collect(child);
    }
  }
  for (const name of ['patches.json', 'cross-machine-patches.json']) collect(JSON.parse(readFileSync(resolve(root, 'assets/look', name), 'utf8')));
  sources.push(['look patch replacements', replacements.join('\n')]);
  for (const [path, source] of sources) expect.soft(source, path).not.toMatch(/Google Sans(?: Flex)?|Product Sans|JetBrains Mono/);
});
