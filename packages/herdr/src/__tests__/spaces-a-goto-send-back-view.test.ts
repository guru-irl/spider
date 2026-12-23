// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { expect, it } from 'vitest';
import { createUiModules } from './strict-mod-api.mjs';
import { readFile } from 'node:fs/promises';
import { parkFocusedTerminal } from '../../assets/pane/park.js';
import { HerdrLabelContract } from '../contracts.js';
import * as look from '../../assets/shared/look.js';
import { middlePath } from '../../assets/shared/feed.js';

const source = (mod: 'pane' | 'menu') => readFile(new URL(`../../assets/mods/spider-${mod}/main.js`, import.meta.url), 'utf8');
async function actionPorts() {
  const code = (await readFile(new URL('../../assets/pane/actions.js', import.meta.url), 'utf8')).replace(/^import .*;\s*$/gm, '').replace(/^export /gm, '');
  return new Function('panePresentation', `${code}; return { capturePaneAction, handlePaneCommand, paneActionPorts, routeMenuPaneCommand };`)(() => null);
}

it('opens the space icon popup from a square menu row after Rename', async () => {
    const modules = createUiModules(), kit = modules['gpui-kit']!, base = modules['gpui-base']!;
    const calls: unknown[][] = [], fonts = { body: 'Fixture Body', paths: 'Fixture Paths' };
    const ports = { ...kit, ...base, svg: (svgPath: string) => Object.assign(kit.svg(), { svgPath }),
      window: () => ({}), props: () => ({ tab: 'space', target: { id: 's1' }, overlay: 'menu-1', fonts }), spaces: () => [{ id: 's1', name: 'Work', tabs: [] }], panes: () => [], keys: () => [],
      theme: () => ({ foreground: '#ececed', muted: '#b4b4b5', dim: '#969697', hover: '#262628', selected: '#29292a', border: '#58585b', popover: '#161618' }),
      closeOverlay: (id: string) => calls.push(['close', id]), openOverlay: (details: unknown) => calls.push(['open', details]),
      run: (...args: unknown[]) => calls.push(['run', ...args]),
    };
    const code = (await source('menu')).replace(/\/\* spider-look:[a-z0-9-]+ \*\//g, '').replace(/^import .*;\s*$/gm, '').replace('export default class ', 'class ');
    const Menu = new Function('ports', `const { ${Object.keys(ports).join(',')} } = ports; ${code}; return Menu;`)(ports);
    const cx = { focus_handle: () => ({ focus() {} }), notify() {} };
    const menu = new Menu(); menu.init({}, cx);
    const rendered = menu.render(cx).items.map((wrapper: any) => wrapper.items.at(-1));
    expect(rendered.slice(0, 2).map((row: any) => row.items[1].items[0])).toEqual(['Rename', 'Change icon']);
    expect(rendered.map((row: any) => row.styles.rounded[0])).toEqual([0, 0, 0]);
    expect(rendered[1].items[0].svgPath).toBe('mods/spider-chrome/layers.svg');
    rendered[1].events.on_click({}, cx);
    expect(calls).toEqual([['close', 'menu-1'], ['open', { mod: 'spider-space-icons', kind: 'popup', width: 344, height: 396, frame: 'none',
      props: { spaceId: 's1', spaceName: 'Work', fonts } }]]);
});

  it.each(['remote', 'proxy']) ('Send back key refuses a %s pane with a notice', async kind => {
    const paneSource = await source('pane');
    const commands: unknown[] = [], notices: unknown[] = [];
    const terminal = kind === 'remote' ? { address: 'box-1.invalid/t2', state: 'live' as const, labels: { 'spider.kind': 'session' } }
      : { address: 'proxy', state: 'live' as const, labels: { 'spider.kind': 'roam-proxy' } };
    const focus = { pane: 'p2', terminal: terminal.address };
    const host = { focused: () => focus, terminals: () => [terminal], panes: () => [{ pane: 'p2', terminal: terminal.address, tab: 'tab' }], spaces: () => [{ id: 's1', tabs: [{ id: 'tab' }] }], notify: (notice: unknown) => notices.push(notice) };
    const ports = { View: class {}, ...look, ...await actionPorts(), initPaneHeaderProjection() {}, middlePath, parkFocusedTerminal,
      herdrApi: host,
      props: () => ({ labelContract: HerdrLabelContract }), terminals: () => [terminal],
      run: (name: string, args: unknown) => { commands.push([name, args]); return null; },
      nextCommand: (() => { let sent = false; return () => sent ? new Promise<string>(() => {}) : (sent = true, Promise.resolve('park')); })(),
    };
    const code = paneSource.replace(/\/\* spider-look:[a-z0-9-]+ \*\//g, '').replace(/^import .*;\s*$/gm, '').replace('export default class ', 'class ');
    const name = /class (\w+) extends View/.exec(code)![1];
    const view = new (new Function('ports', `const { ${Object.keys(ports).join(',')} } = ports; ${code}; return ${name};`)(ports))();
    view.me = () => ({ pane: focus.pane, terminal: focus.terminal, focused: true, app: 'pi' });
    view.init({}, { spawn: (fn: any) => fn({ notify() {} }) });
    await Promise.resolve(); await Promise.resolve();
    expect(commands).toEqual([]);
    expect(notices).toContainEqual(expect.objectContaining({ title: kind === 'proxy' ? "Pane target is unavailable" : "Send back works only for this computer's panes for now" }));
  });

  it('Send back menu refuses a remote pane and keeps local menu behavior', async () => {
    const menuSource = await source('menu');
    const commands: unknown[] = [], notices: any[] = [];
    let target = 'box-1.invalid/t2', proxy = false;
    const terminals = () => [{ address: target, parent: target.includes('/') ? 'box-1.invalid/t1' : 't1', labels: proxy ? { 'spider.kind': 'roam-proxy' } : {} },
      { address: target.includes('/') ? 'box-1.invalid/t1' : 't1', name: 'Owner', labels: {} }];
    const host = { terminals, panes: () => [{ pane: 'p2', terminal: target, tab: 'tab' }], spaces: () => [{ id: 's1', tabs: [{ id: 'tab' }] }], appHome: () => '/fixture', readTextFile: async () => null, shared: () => null, setShared() {}, notify: (value: unknown) => notices.push(value), run: (name: string, args: unknown) => commands.push([name, args]) };
    const ports = { View: class {}, ...await actionPorts(), machineHerdr: host, run: (name: string, args: unknown) => commands.push([name, args]),
      notify: (value: unknown) => notices.push(value), props: () => ({ tab: 'pane', target: { pane: 'p2', terminal: target }, overlay: 'overlay' }),
      closeOverlay() {}, openOverlay() {}, terminals, spaces: () => [], panes: () => [], keys: () => [] };
    const code = menuSource.replace(/\/\* spider-look:[a-z0-9-]+ \*\//g, '').replace(/^import .*;\s*$/gm, '').replace('export default class ', 'class ');
    const api = new Function('ports', `const { ${Object.keys(ports).join(',')} } = ports; ${code}; return { Menu, items };`)(ports);
    const menu = new api.Menu();
    const choose = () => menu.choose(api.items(ports.props(), null).findIndex((item: any[]) => item[1] === 'terminal.park'), {});
    choose(); await new Promise(resolve => setTimeout(resolve, 0));
    expect(commands).toEqual([]);
    expect(notices).toContainEqual(expect.objectContaining({ title: "Send back works only for this computer's panes for now" }));
    target = 'proxy'; proxy = true; choose(); await new Promise(resolve => setTimeout(resolve, 0));
    expect(commands).toEqual([]);
    expect(notices).toHaveLength(2);
    target = 't2'; proxy = false; choose(); await new Promise(resolve => setTimeout(resolve, 0));
    expect(commands).toEqual([['terminal.park', { terminal: 't2' }]]);
  });
