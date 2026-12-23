// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';

it('does not select retired font families in the look defaults', () => {
  const root = resolve('packages/herdr');
  const sources = [
    'assets/look/layout-edits.json', 'assets/machines/picker.js', 'assets/picker/main.js',
    'assets/mods/spider-panel/main.js', 'assets/tabs/autohide.js', 'assets/toast/main.js',
    'assets/toast/main.js', 'src/config.ts', 'src/contracts.ts', 'src/look/layout.ts',
  ].map(path => [path, readFileSync(resolve(root, path), 'utf8')] as const);
  const fonts = readFileSync(resolve(root, 'src/look/fonts.ts'), 'utf8');
  sources.push(['src/look/fonts.ts defaults', fonts.match(/const families = [^;]+;/)?.[0] ?? '']);
  for (const mod of ['agents', 'spaces', 'pane', 'tabs', 'chrome', 'menu', 'new-menu']) {
    const path = `assets/mods/spider-${mod}/main.js`;
    sources.push([path, readFileSync(resolve(root, path), 'utf8')]);
  }
  for (const [path, source] of sources) expect.soft(source, path).not.toMatch(/Google Sans(?: Flex)?|Product Sans|JetBrains Mono/);
});
