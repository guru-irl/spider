// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { expect, test } from 'vitest';
import { ACTIVITY_FRAMES } from '../../../ui/src/icons.js';
import { cleanDisplayName, middlePath } from '../../assets/shared/feed.js';
import { identityPill } from '../../assets/shared/look.js';
import { italicName } from '../../assets/shared/italic.js';
import { createUiModules, tabBarHeight } from './strict-mod-api.mjs';

type Element = { items: (Element | string)[]; styles: Record<string, unknown[]>; asset?: string };
function all(root: Element): Element[] {
  return [root, ...root.items.filter((item): item is Element => typeof item !== 'string').flatMap(all)];
}
async function sources(): Promise<Record<string, string>> {
  const kinds = ['agents', 'spaces', 'pane', 'tabs', 'chrome', 'menu', 'new-menu'];
  return Object.fromEntries(await Promise.all(kinds.map(async kind => [kind, await readFile(new URL(`../../assets/mods/spider-${kind}/main.js`, import.meta.url), 'utf8')])));
}
function render(source: string, mod: 'agents' | 'tabs' | 'pane', status: string, tab?: { program: { key?: string; name: string; icon: string }; sidebarWidth: number; trafficLightsX?: number; terminalLabels?: Record<string, string> }): Element {
  const ui = createUiModules();
  const working = '#123456';
  const theme = { working, foreground: '#eeeeee', muted: '#aaaaaa', dim: '#777777', hover: '#333333', selected: '#444444', raised: '#555555', chrome: '#161618', border: '#222222', background: '#161618', done: '#888888', blocked: '#ffcc00' };
  const machineCode = readFileSync(new URL('../../assets/pane/machine.js', import.meta.url), 'utf8')
    .replace(/^import .*;\s*$/gm, '').replace(/export /g, '');
  const machine = new Function('div', `${machineCode}; return { panePresentation, paneTargetFacts, resolvePaneHeaderFacts, renderMachinePill, initPaneHeaderProjection, closePaneHeaderProjection };`)(ui['gpui-kit'].div);
  const ports: Record<string, unknown> = {
    italicName, SpiderItalicTextView: ui['gpui-base'].TextView, View: ui['gpui-kit'].View, div: ui['gpui-kit'].div, h_flex: ui['gpui-base'].h_flex, v_flex: ui['gpui-base'].v_flex, cleanDisplayName, middlePath, identityPill, ...machine,
    svg: (asset: string) => Object.assign(ui['gpui-kit'].svg(), { asset }),
    image: (asset: string) => Object.assign(ui['gpui-kit'].image(), { asset }),
    props: () => ({ pane: 'p1' }),
    panes: () => [{ pane: 'p1', terminal: 't1', tab: 'tab', cwd: '/fixture', status, program: tab?.program }],
    spaces: () => [{ id: 's1', active: true, tabs: [{ id: 'tab', name: 'Work', active: false, status }] }],
    terminals: () => tab?.terminalLabels ? [{ address: 't1', labels: tab.terminalLabels }] : [], theme: () => theme, home: () => '/home/fixture',
    layout: () => tab ? { id: 'root', traffic_lights: [tab.trafficLightsX ?? -60, -60], children: [{ id: 'sidebar', size: { px: tab.sidebarWidth } }] } : { id: 'root', children: [] },
    window: () => tab ? { platform: 'macos', titlebar: 'none', fullscreen: false } : {}, shared: () => null,
    settings: () => ({ zoom: 1 }), run: () => {}, openOverlay: () => {},
    localStorage: { getItem: () => null, setItem: () => {} },
    ScrollHandle: { new: () => ({ scroll_to_item() {} }) }, herdrApi: {},
    parkFocusedTerminal: () => {},
  };
  if (mod === 'tabs') ports.TAB_BAR_HEIGHT = tabBarHeight();
  const code = source.replace(/^(?:\/\* spider-look:[a-z0-9-]+ \*\/)*import .*;\s*$/gm, '').replace('export default class ', 'class ');
  const name = /class (\w+) extends View/.exec(code)![1];
  const View = new Function('ports', `const { ${Object.keys(ports).join(', ')} } = ports; ${code}; return ${name};`)(ports);
  const view = new View();
  if (mod === 'agents') return view.status(theme, { status, address: 't1' }, false);
  view.init();
  return view.render({ notify() {} });
}

test('finished tab labels do not show program icons', async () => {
  const source = (await sources()).tabs!;
  const assets = (program: { key?: string; name: string; icon: string }) => {
    const row = render(source, 'tabs', 'working', { program, sidebarWidth: 268 });
    return all(all(row).find(node => node.styles.id?.[0] === 'tab-tab')!).flatMap(node => node.asset ? [node.asset] : []);
  };
  expect(assets({ key: 'pi', name: 'Pi', icon: 'pi.svg' })).toEqual([]);
  expect(assets({ name: 'Pi', icon: 'pi.svg' })).toEqual([]);
  expect(assets({ key: 'shell', name: 'Shell', icon: 'shell.svg' })).toEqual([]);
});

test('finished tabs stay flush unless the traffic lights need room', async () => {
  const source = (await sources()).tabs!;
  const program = { name: 'Shell', icon: 'shell.svg' };
  expect.soft(render(source, 'tabs', 'idle', { program, sidebarWidth: 268 }).styles.pl).toEqual([0]);
  expect(render(source, 'tabs', 'idle', { program, sidebarWidth: 8, trafficLightsX: -40 }).styles.pl).toEqual([16]);
});

const flippedMoon = [
  '\uE3E3', '\uE3E1', '\uE3DF', '\uE3DD', '\uE3DB', '\uE3D9', '\uE3D7',
  '\uE3D5', '\uE3D3', '\uE3D1', '\uE3CF', '\uE3CD', '\uE3CB', '\uE3C9',
];

{
  const version = 'finished';
  test(`${version} keeps the non-pi animation but hides it in a working pi pane`, async () => {
    const source = (await sources()).pane;
    const animations = (program: { key?: string; name: string; icon: string }) =>
      all(render(source, 'pane', 'working', { program, sidebarWidth: 268 })).filter(node => node.styles.frames);
    expect(animations({ key: 'pi', name: 'Pi', icon: 'pi.svg' })).toHaveLength(0);
    expect(animations({ name: 'Pi', icon: 'pi.svg' })).toHaveLength(0);
    expect(animations({ key: 'shell', name: 'Shell', icon: 'shell.svg' })).toHaveLength(1);
  });
  test(`${version} hides the working viewer header moon but keeps other auxiliary pane moons`, async () => {
    const source = (await sources()).pane;
    const animations = (kind: string) => all(render(source, 'pane', 'working', {
      program: { key: 'shell', name: 'Shell', icon: 'shell.svg' },
      sidebarWidth: 268,
      terminalLabels: { 'spider.kind': kind },
    })).filter(node => node.styles.frames);
    expect(animations('subagent-viewer')).toHaveLength(0);
    expect(animations('remote-observer')).toHaveLength(1);
    expect(animations('remote-console')).toHaveLength(1);
  });
  for (const mod of ['agents', 'tabs', 'pane'] as const) {
    test(`${version} ${mod} shows Spider's moon only while working`, async () => {
      const source = (await sources())[mod];
      const working = all(render(source, mod, 'working'));
      const animation = working.filter(node => node.styles.frames);
      expect(animation).toHaveLength(1);
      expect(animation[0].styles.frames).toEqual([flippedMoon, 1000 / 14]);
      expect(animation[0].styles.frames[0]).toEqual(ACTIVITY_FRAMES.nerd.working);
      expect(animation[0].styles).toMatchObject({ size: [12], text_size: [12], font_family: ['CaskaydiaCove Nerd Font'], text_color: ['#123456'], flex_none: [] });
      expect(working.some(node => node.asset === 'mods/workspace-chrome/spinner.svg')).toBe(false);
      expect(all(render(source, mod, 'idle')).some(node => node.styles.frames)).toBe(false);
    });
  }
}
