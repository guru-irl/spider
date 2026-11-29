// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
// Download the unmodified Apache-2.0 SVGs used by spider's Herdr chrome.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const revision = '10ecc14790612ca8fd164e3f4ffe9c16fc50d5b7';
const icons = {
  archive: 'archive', branch: 'account_tree', check: 'check',
  'chevron-down': 'keyboard_arrow_down', 'chevron-left': 'keyboard_arrow_left',
  'chevron-right': 'keyboard_arrow_right', 'circle-check': 'check_circle',
  clock: 'schedule', 'file-text': 'description', files: 'folder_open',
  'folder-plus': 'create_new_folder', folder: 'folder', 'git-branch': 'fork_right',
  'git-compare': 'compare_arrows', layers: 'layers', minus: 'remove',
  monitor: 'desktop_windows', 'panel-bottom': 'bottom_panel_close',
  'panel-left': 'left_panel_close', 'panel-right': 'right_panel_close',
  'pin-off': 'keep_off', pin: 'keep', plus: 'add', search: 'search',
  server: 'dns', settings: 'settings', sidebar: 'left_panel_close',
  'square-pen': 'edit_square', square: 'check_box_outline_blank',
  terminal: 'terminal', x: 'close', more: 'more_horiz',
};
if (process.argv.slice(2).some(arg => arg !== '--check') || process.argv.length > 3) throw new Error('Expected only --check');
const check = process.argv.includes('--check');
const directory = fileURLToPath(new URL('../packages/herdr/assets/sharp/', import.meta.url));
if (!check) mkdirSync(directory, { recursive: true });
for (const [name, upstream] of Object.entries(icons)) {
  const url = `https://raw.githubusercontent.com/google/material-design-icons/${revision}/symbols/web/${upstream}/materialsymbolssharp/${upstream}_24px.svg`;
  const bytes = execFileSync('curl', ['-fsSL', '--max-time', '20', url]);
  const path = `${directory}${name}.svg`;
  if (check) {
    if (!readFileSync(path).equals(bytes)) throw new Error(`Icon differs from upstream: ${name}`);
  } else writeFileSync(path, bytes);
  console.log(`${name}: ${upstream}`);
}
