// SPDX-License-Identifier: MIT
import { readFile } from 'node:fs/promises';
import { describe, expect, test } from 'vitest';
import { buildGlassLayout } from '../look/layout.js';
import { createUiModules, createHostModule, tabBarHeight } from './strict-mod-api.mjs';

const finishedTabs = () => readFile(new URL('../../assets/mods/spider-tabs/main.js', import.meta.url), 'utf8');
const colors = { chrome: '#161618', selected: '#ffffff14', foreground: '#eeeeee', muted: '#aaaaaa', dim: '#777777', hover: '#ffffff1a', border: '#00000000', accent: '#dddddd', working: '#aaaaaa' };
function nodes(root: any): any[] { return root && typeof root === 'object' ? [root, ...(root.items ?? []).flatMap(nodes)] : []; }
function scene(source: string) {
  const panel = { id: 'panel', hidden: true }, body = { id: 'panel-body', active: 'files', children: ['reports', 'spider', 'ext-notes-panel'].map(id => ({ id })) };
  const space = { id: 'one', active: true, tabs: [] as { id: string; name: string; active: boolean; named?: boolean; status?: string }[] };
  const panes: { tab: string; program: Record<string, unknown> }[] = [];
  const calls: unknown[] = [], saved = new Map<string, string>();
  const ui = createUiModules();
  const ports = { spaces: () => [space], panes: () => panes, theme: () => colors, window: () => ({}),
    layout: () => ({ children: [panel, body] }), settings: () => ({ zoom: 1 }), openOverlay() {},
    run: (name: string, args: any) => { calls.push([name, args]); if (name === 'layout.select') body.active = args.child; if (name === 'layout.show') panel.hidden = false; if (name === 'layout.hide') panel.hidden = true; },
  };
  const imports = { SpiderItalicTextView: {}, italicName: (_view: unknown, _id: string, name: string) => name, ScrollHandle: { new: () => ({ scroll_to_item() {} }) }, TAB_BAR_HEIGHT: tabBarHeight(), View: ui['gpui-kit'].View, div: ui['gpui-kit'].div, svg: (asset: string) => Object.assign(ui['gpui-kit'].svg(), { asset }), image: (asset: string) => Object.assign(ui['gpui-kit'].image(), { asset }), h_flex: ui['gpui-base'].h_flex, ...createHostModule(ports), localStorage: { getItem: (key: string) => saved.get(key) ?? null, setItem: (key: string, value: string) => saved.set(key, value) } };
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

test('the finished tabs restore Reports on return to a space', async () => {
  expectReportsRestored(await finishedTabs());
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

describe('finished Spider tabs', () => {
  test('a working tab shows its name followed by the status moon', async () => {
    const s = scene(await finishedTabs());
    s.space.tabs.push({ id: 'pi-tab', name: 'Planner', named: true, active: true, status: 'working' });
    s.panes.push({ tab: 'pi-tab', program: { key: 'pi', name: 'Pi', icon: 'pi.svg', agent: true } });
    const tab = s.render().find(node => node.styles.id?.[0] === 'tab-pi-tab');
    expect(tab.items[0].items).toEqual(['Planner']);
    expect(tab.items).toHaveLength(2);
    expect(nodes(tab.items[1]).find(item => item.styles.frames)).toMatchObject({ styles: { size: [12], text_color: [colors.working] } });
  });

  test('restores Reports on return to its space', async () => {
    expectReportsRestored(await finishedTabs());
  });

  test('leaves dock buttons to the rail but remains the only per-space layout restore owner', async () => {
    const s = scene(await finishedTabs());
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

  test('restores a registered external panel and closes a removed one', async () => {
    const s = scene(await finishedTabs());
    s.body.active = 'ext-notes-panel'; s.panel.hidden = false; s.render();
    s.space.id = 'two'; s.render(); s.render();
    expect(s.panel.hidden).toBe(true);
    s.space.id = 'one'; s.render(); s.render();
    expect(s.body.active).toBe('ext-notes-panel'); expect(s.panel.hidden).toBe(false);
    s.space.id = 'two'; s.render(); s.render();
    s.body.children = s.body.children.filter(child => child.id !== 'ext-notes-panel');
    s.space.id = 'one'; s.render(); s.render();
    expect(s.panel.hidden).toBe(true);
    expect(s.calls).not.toContainEqual(['layout.select', { stack: 'panel-body', child: 'ext-missing' }]);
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
