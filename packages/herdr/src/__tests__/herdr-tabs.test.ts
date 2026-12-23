// SPDX-License-Identifier: MIT
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { describe, expect, test } from 'vitest';
import patches from '../../assets/look/patches.json' with { type: 'json' };
import { applyLookPatches, applyModPatches, selectLookPatches, type HerdrClones, type LookPatchSet } from '../look/patches.js';
import cross from '../../assets/look/cross-machine-patches.json' with { type: 'json' };
import { applyCrossMachinePatches, selectCrossMachinePatches } from '../look/cross-machine.js';
import { loadPublishedSpacesARecipe, loadSpacesAFiles } from './spaces-a-fixture.js';
import { buildGlassLayout } from '../look/layout.js';
import { createUiModules, createHostModule, tabBarHeight } from './strict-mod-api.mjs';

const fixtureRoot = new URL('./fixtures/herdr-0.1.12/mods/', import.meta.url);
async function clones(): Promise<HerdrClones> {
  const result = {} as HerdrClones;
  for (const name of ['agents', 'spaces', 'pane', 'tabs', 'workspace-chrome'] as const) result[name] = {
    name: `spider-${name}`, clonedFrom: { name, version: '0.1.12' },
    files: { 'main.js': await readFile(new URL(`${name}/main.js`, fixtureRoot), 'utf8'), 'mod.json': await readFile(new URL(`${name}/mod.json`, fixtureRoot), 'utf8') },
  };
  return result;
}
const colors = { chrome: '#161618', selected: '#ffffff14', foreground: '#eeeeee', muted: '#aaaaaa', dim: '#777777', hover: '#ffffff1a', border: '#00000000', accent: '#dddddd', working: '#aaaaaa' };
function nodes(root: any): any[] { return root && typeof root === 'object' ? [root, ...(root.items ?? []).flatMap(nodes)] : []; }
function scene(source: string) {
  const panel = { id: 'panel', hidden: true }, body = { id: 'panel-body', active: 'files' };
  const space = { id: 'one', active: true, tabs: [] as { id: string; name: string; active: boolean; status?: string }[] };
  const panes: { tab: string; program: Record<string, unknown> }[] = [];
  const calls: unknown[] = [], saved = new Map<string, string>();
  const ui = createUiModules();
  const ports = { spaces: () => [space], panes: () => panes, theme: () => colors, window: () => ({}),
    layout: () => ({ children: [panel, body] }), settings: () => ({ zoom: 1 }), openOverlay() {},
    run: (name: string, args: any) => { calls.push([name, args]); if (name === 'layout.select') body.active = args.child; if (name === 'layout.show') panel.hidden = false; if (name === 'layout.hide') panel.hidden = true; },
  };
  const imports = { ScrollHandle: { new: () => ({ scroll_to_item() {} }) }, TAB_BAR_HEIGHT: tabBarHeight(), View: ui['gpui-kit'].View, div: ui['gpui-kit'].div, svg: (asset: string) => Object.assign(ui['gpui-kit'].svg(), { asset }), image: (asset: string) => Object.assign(ui['gpui-kit'].image(), { asset }), h_flex: ui['gpui-base'].h_flex, ...createHostModule(ports), localStorage: { getItem: (key: string) => saved.get(key) ?? null, setItem: (key: string, value: string) => saved.set(key, value) } };
  const code = source.replace(/^(?:\/\* spider-look:[a-z0-9-]+ \*\/)?import .*;\s*$/gm, '').replace('export default class ', 'class ');
  const Tabs = new Function('api', `const { ${Object.keys(imports).join(',')} } = api; ${code}; return Tabs;`)(imports);
  const view = new Tabs(); view.init();
  const render = () => nodes(view.render());
  return { panel, body, space, panes, calls, saved, render };
}

function expectReportsRestored(source: string) {
  const s = scene(source);
  s.body.active = 'reports'; s.panel.hidden = false; s.render();
  s.space.id = 'two'; s.render(); s.render();
  expect(s.panel.hidden).toBe(true);
  s.body.active = 'spider'; s.space.id = 'one'; s.render();
  expect(s.body.active).toBe('reports'); expect(s.panel.hidden).toBe(false);
}

test.each(['0.1.13', '0.1.16', '0.1.18', '0.1.21'] as const)('Herdr %s restores Reports after both verified setup stages', async version => {
  const selected = selectLookPatches(patches as LookPatchSet, version);
  const stock = loadSpacesAFiles(version);
  const inputs = {} as HerdrClones;
  const mods = { ...selected.mods, 'new-menu': [] };
  for (const name of Object.keys(mods) as (keyof HerdrClones)[]) {
    inputs[name] = { name: `spider-${name}`, clonedFrom: { name, version }, files: stock[name]! };
  }
  const staged = await applyLookPatches(inputs, { ...selected, mods }, { requireCompleteSources: true });
  const files = Object.fromEntries(Object.entries(staged).map(([name, clone]) => [name, { ...clone.files }]));
  for (const { mod, file, contents } of loadPublishedSpacesARecipe(version).derivedFiles) {
    if (files[mod]) files[mod][file] = contents;
  }
  const tabs = staged.tabs.files['main.js']!;
  expect(createHash('sha256').update(tabs).digest('hex')).toBe(selected.recipe!.outputHashes['tabs/main.js']);
  const final = applyCrossMachinePatches(files, selectCrossMachinePatches(cross, version));
  expectReportsRestored(tabs);
  expectReportsRestored(final.tabs['main.js']!);
});

test('0.1.21 converts the stock Sheet slots to Spider and refuses an unknown layout', async () => {
  const source = JSON.parse(await readFile(new URL('./fixtures/herdr-0.1.21/layouts/main.json', import.meta.url), 'utf8'));
  const names = { agents: 'spider-agents', spaces: 'spider-spaces', pane: 'spider-pane', tabs: 'spider-tabs', spider: 'spider-panel', chrome: 'spider-chrome', rail: 'spider-rail' };
  const options = { ...names, release: '0.1.21' };
  const result = JSON.stringify(buildGlassLayout(source, options));
  for (const mod of [...Object.values(names), 'spider-reports']) expect(result).toContain(`"mod":"${mod}"`);
  expect(result).not.toContain('sheet-');
  expect(result).toContain('"autoHideTabsEdge":true');
  expect(() => buildGlassLayout({ ...source, children: [] }, options)).toThrow(/layout/i);
});

describe('Spider tabs against shipped Herdr 0.1.12', () => {
  test('a working tab shows its name followed by the status moon', async () => {
    const patched = await applyLookPatches(await clones(), patches as LookPatchSet);
    const s = scene(patched.tabs.files['main.js']);
    s.space.tabs.push({ id: 'pi-tab', name: 'Planner', active: true, status: 'working' });
    s.panes.push({ tab: 'pi-tab', program: { key: 'pi', name: 'Pi', icon: 'pi.svg', agent: true } });
    const tab = s.render().find(node => node.styles.id?.[0] === 'tab-pi-tab');
    expect(tab.items[0].items).toEqual(['Planner']);
    expect(tab.items).toHaveLength(2);
    expect(nodes(tab.items[1]).find(item => item.styles.frames)).toMatchObject({ styles: { size: [12], text_color: [colors.working] } });
  });

  test('restores Reports on return to its space', async () => {
    const patched = await applyLookPatches(await clones(), patches as LookPatchSet);
    expectReportsRestored(patched.tabs.files['main.js']!);
  });

  test('leaves dock buttons to the rail but remains the only per-space layout restore owner', async () => {
    const patched = await applyLookPatches(await clones(), patches as LookPatchSet);
    const s = scene(patched.tabs.files['main.js']);
    expect(s.render().filter(n => n.styles.id?.[0]?.startsWith('panel-'))).toEqual([]);
    // The rail has selected Spider in this space. Tabs observes and remembers the native layout.
    s.body.active = 'spider'; s.panel.hidden = false; s.render();
    expect(JSON.parse(s.saved.get('panels')!).one).toBe('spider');
    expect(s.calls).toEqual([]);
    s.space.id = 'two'; s.render(); s.render();
    expect(s.calls.splice(0)).toEqual([['layout.hide', { id: 'panel' }]]);
    expect(s.panel.hidden).toBe(true);
    s.space.id = 'one'; s.render(); s.render();
    expect(s.calls.splice(0)).toEqual([['layout.select', { stack: 'panel-body', child: 'spider' }], ['layout.show', { id: 'panel' }]]);
    expect(s.body.active).toBe('spider'); expect(s.panel.hidden).toBe(false);
    s.panel.hidden = true; s.render();
    expect(JSON.parse(s.saved.get('panels')!).one).toBeNull();
  });

  test('a moved or repeated tabs anchor refuses pure staging without changing inputs', async () => {
    const original = await clones();
    for (const source of [original.tabs.files['main.js'].replace('const enabled =', 'const allowed ='), original.tabs.files['main.js'] + '\n' + patches.mods.tabs.find(patch => patch.id === 'tab-dock-restore')!.anchor]) {
      const changed = structuredClone(original); changed.tabs.files = { ...changed.tabs.files, 'main.js': source };
      const before = structuredClone(changed);
      // A hypothetical recognized source can still have an invalid patch anchor.
      const recognized = structuredClone(patches);
      recognized.sourceHashes.tabs['main.js'] = createHash('sha256').update(source).digest('hex');
      await expect(applyLookPatches(changed, recognized as LookPatchSet)).rejects.toMatchObject({ code: 'patch-anchor-mismatch', message: expect.stringContaining('tabs:') });
      expect(changed).toEqual(before);
    }
  });

  test.each(['0.1.13', '0.1.16', '0.1.18', '0.1.21'])('Herdr %s refuses a changed stock tab shape before writing anything', async version => {
    const stock = await readFile(new URL(`./fixtures/herdr-${version}/mods/tabs/main.js`, import.meta.url), 'utf8');
    const recipe = selectLookPatches(patches as LookPatchSet, version);
    expect(applyModPatches({ 'main.js': stock }, recipe.mods.tabs)['main.js']).toContain('spider-look:tab-chip-fill');
    const unknown = stock.replace('.h(29).px(10)', '.h(30).px(10)');
    expect(unknown).not.toBe(stock);
    const files = { 'main.js': unknown };
    expect(() => applyModPatches(files, recipe.mods.tabs, 'tabs')).toThrow(/expected one anchor for tab-autohide-pill/);
    expect(files).toEqual({ 'main.js': unknown });
  });

  test('patching the tabs clone is idempotent and detects later edits', async () => {
    const patched = await applyLookPatches(await clones(), patches as LookPatchSet);
    expect(await applyLookPatches(patched, patches as LookPatchSet)).toEqual(patched);
    patched.tabs.files = { ...patched.tabs.files, 'main.js': patched.tabs.files['main.js'] + '\n// user edit' };
    await expect(applyLookPatches(patched, patches as LookPatchSet)).rejects.toMatchObject({ code: 'clone-modified' });
  });

  test('the glass layout routes the shipped top bar through the tabs clone without changing the source', async () => {
    const source = JSON.parse(await readFile(new URL('./fixtures/herdr-0.1.12/layouts/main.json', import.meta.url), 'utf8'));
    const before = structuredClone(source);
    const result = buildGlassLayout(source, { agents: 'spider-agents', spaces: 'spider-spaces', pane: 'spider-pane', tabs: 'spider-tabs', spider: 'spider-panel', chrome: 'spider-chrome' });
    function mods(node: any): string[] { return [node.content?.mod, ...(node.children ?? []).flatMap(mods)].filter(Boolean); }
    expect(mods(result)).toContain('spider-tabs'); expect(mods(result)).not.toContain('tabs');
    expect(source).toEqual(before);
  });
});
