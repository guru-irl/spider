// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { stageSpacesAFiles } from '../../fixtures/spaces-a-inputs.js';
import { scratchRoot } from '../environment.js';

for (const version of ['0.1.13', '0.1.16'] as const) {
  it(`${version}: stages exact finished files with resolved imports and digest manifest`, async ({ onTestFinished }) => {
    const parent = join(scratchRoot(), 'e2-tests'); mkdirSync(parent, { recursive: true });
    const exportRoot = process.env.SPIDER_SPACES_A_STAGE_ROOT;
    const root = exportRoot ? join(exportRoot, version) : mkdtempSync(join(parent, 'a-files-'));
    if (!exportRoot) onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const staged = await stageSpacesAFiles(root, version);
    expect(staged.unresolved).toEqual([]);
    const paths = staged.files.map(file => file.path);
    expect(paths).toContain('mods/spider-picker/shared/navigation.js');
    const spaceIcons = 'mods/spider-space-icons/';
    expect(paths).toEqual(expect.arrayContaining(['main.js', 'model.js', 'catalog.js', 'mod.json', 'LICENSE-LUCIDE.txt', 'shared/look.js', 'shared/italic.js', 'icons/rocket.svg'].map(file => spaceIcons + file)));
    expect(paths.filter(path => path.startsWith(`${spaceIcons}icons/`))).toHaveLength(200);
    expect(staged.files.map(file => file.path)).toContain('mods/spider-panel/sound.js');
    expect(staged.files.map(file => file.path)).toContain('mods/spider-agents/sound.js');
    expect(readFileSync(join(root, 'mods/spider-agents/main.js'), 'utf8')).toContain('this.spiderNotificationSound ??= createNotificationSound(');
    expect(staged.files.map(file => file.path)).toContain('mods/spider-menu/main.js');
    expect(staged.files.map(file => file.path)).not.toContain('mods/spider-agents/unreachable.svg');
    const menu = readFileSync(join(root, 'mods/spider-menu/main.js'), 'utf8');
    expect(menu).toContain('spider-look:a-menu-remote-park');
    expect(menu).toContain('routeMenuPaneCommand');
    expect(readFileSync(join(root, 'mods/spider-menu/actions.js'), 'utf8')).toContain('roam-proxy');
    for (const mod of ['agents', 'spaces', 'pane', 'tabs', 'chrome', 'menu', 'new-menu']) {
      expect(readFileSync(join(root, `mods/spider-${mod}/main.js`))).toEqual(readFileSync(new URL(`../../../assets/mods/spider-${mod}/main.js`, import.meta.url)));
    }
    expect(JSON.parse(readFileSync(join(root, 'mods/spider-menu/mod.json'), 'utf8'))).toHaveProperty('place');
    expect(JSON.parse(readFileSync(join(root, 'layouts/main.json'), 'utf8')).terminal_menu).toBe('spider-menu');
    expect(staged.files.some(file => file.path.startsWith('mods/toast/'))).toBe(false);
    expect(staged.files.some(file => file.path === 'mods/spider-toast/main.js')).toBe(true);
    expect(readFileSync(join(root, 'mods/spider-toast/main.js'))).toEqual(readFileSync(new URL('../../../assets/toast/main.js', import.meta.url)));
    const pane = readFileSync(join(root, 'mods/spider-pane/main.js'), 'utf8');
    expect(pane).toContain('parkFocusedTerminal');
    expect(readFileSync(staged.manifest, 'utf8').split('\n')).toHaveLength(staged.files.length + 2);
    expect(await stageSpacesAFiles(root, version)).toEqual(staged);
  });
}
