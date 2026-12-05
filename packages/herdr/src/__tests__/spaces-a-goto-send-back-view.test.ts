// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { expect, it } from 'vitest';
import { createUiModules } from './strict-mod-api.mjs';
import { loadPublishedSpacesARecipe, loadSpacesAFiles, replaySpacesARecipe, type SpacesAFragments } from './spaces-a-fixture.js';
import { replaySpacesBRecipe } from './spaces-b-fixture.js';
import crossMachine from '../../assets/look/cross-machine-patches.json' with { type: 'json' };
import { parkFocusedTerminal } from '../../assets/pane/park.js';
import { HerdrLabelContract } from '../contracts.js';
import * as look from '../../assets/shared/look.js';
import { middlePath } from '../../assets/shared/feed.js';

it.each(['0.1.13', '0.1.16', '0.1.18'] as const)('%s opens the space icon popup from a square menu row after Rename', version => {
  const stock = loadSpacesAFiles(version), a = loadPublishedSpacesARecipe(version);
  const b: SpacesAFragments = crossMachine.versions[version];
  for (const files of [replaySpacesARecipe(version, stock, a.aFragments, a), replaySpacesBRecipe(version, stock, b)]) {
    const modules = createUiModules(), kit = modules['gpui-kit']!, base = modules['gpui-base']!;
    const calls: unknown[][] = [], fonts = { body: 'Fixture Body', paths: 'Fixture Paths' };
    const ports = { ...kit, ...base, svg: (svgPath: string) => Object.assign(kit.svg(), { svgPath }),
      props: () => ({ tab: 'space', target: { id: 's1' }, overlay: 'menu-1', fonts }), spaces: () => [{ id: 's1', name: 'Work', tabs: [] }], panes: () => [], keys: () => [],
      theme: () => ({ foreground: '#ececed', muted: '#b4b4b5', dim: '#969697', hover: '#262628', selected: '#29292a', border: '#58585b', popover: '#161618' }),
      closeOverlay: (id: string) => calls.push(['close', id]), openOverlay: (details: unknown) => calls.push(['open', details]),
      run: (...args: unknown[]) => calls.push(['run', ...args]),
    };
    const code = files.menu!['main.js']!.replace(/\/\* spider-look:[a-z0-9-]+ \*\//g, '').replace(/^import .*;\s*$/gm, '').replace('export default class ', 'class ');
    const Menu = new Function('ports', `const { ${Object.keys(ports).join(',')} } = ports; ${code}; return Menu;`)(ports);
    const cx = { focus_handle: () => ({ focus() {} }), notify() {} };
    const menu = new Menu(); menu.init({}, cx);
    const rendered = menu.render(cx).items.map((wrapper: any) => wrapper.items.at(-1));
    expect(rendered.slice(0, 2).map((row: any) => row.items[1].items[0])).toEqual(['Rename', 'Change icon']);
    expect(rendered.map((row: any) => row.styles.rounded[0])).toEqual([0, 0, 0]);
    expect(rendered[1].items[0].svgPath).toBe('mods/workspace-chrome/layers.svg');
    rendered[1].events.on_click({}, cx);
    expect(calls).toEqual([['close', 'menu-1'], ['open', { mod: 'spider-space-icons', kind: 'popup', width: 344, height: 396, frame: 'none',
      props: { spaceId: 's1', spaceName: 'Work', fonts } }]]);
  }
});

for (const version of ['0.1.13', '0.1.16'] as const) {
  it.each(['remote', 'proxy']) (`${version}: Send back key refuses a %s pane with a notice`, async kind => {
    const recipe = loadPublishedSpacesARecipe(version);
    const source = replaySpacesARecipe(version, loadSpacesAFiles(version), recipe.aFragments, recipe).pane!['main.js']!;
    const commands: unknown[] = [], notices: unknown[] = [];
    const terminal = kind === 'remote' ? { address: 'box-1.invalid/t2', state: 'live' as const, labels: { 'spider.kind': 'session' } }
      : { address: 'proxy', state: 'live' as const, labels: { 'spider.kind': 'roam-proxy' } };
    const focus = { pane: 'p2', terminal: terminal.address };
    const ports = { View: class {}, ...look, middlePath, parkFocusedTerminal,
      herdrApi: { focused: () => focus, terminals: () => [terminal], notify: (notice: unknown) => notices.push(notice) },
      props: () => ({ labelContract: HerdrLabelContract }), terminals: () => [terminal],
      run: (name: string, args: unknown) => { commands.push([name, args]); return null; },
      nextCommand: (() => { let sent = false; return () => sent ? new Promise<string>(() => {}) : (sent = true, Promise.resolve('park')); })(),
    };
    const code = source.replace(/\/\* spider-look:[a-z0-9-]+ \*\//g, '').replace(/^import .*;\s*$/gm, '').replace('export default class ', 'class ');
    const name = /class (\w+) extends View/.exec(code)![1];
    const view = new (new Function('ports', `const { ${Object.keys(ports).join(',')} } = ports; ${code}; return ${name};`)(ports))();
    view.me = () => ({ pane: focus.pane, terminal: focus.terminal, focused: true, app: 'pi' });
    view.init({}, { spawn: (fn: any) => fn({ notify() {} }) });
    await Promise.resolve(); await Promise.resolve();
    expect(commands).toEqual([]);
    expect(notices).toContainEqual(expect.objectContaining({ title: kind === 'proxy' ? "Pane target is unavailable" : "Send back works only for this computer's panes for now" }));
  });

  it(`${version}: Send back menu refuses a remote pane and keeps local menu behavior`, () => {
    const recipe = loadPublishedSpacesARecipe(version);
    const source = replaySpacesARecipe(version, loadSpacesAFiles(version), recipe.aFragments, recipe).menu!['main.js']!;
    const commands: unknown[] = [], notices: any[] = [];
    let target = 'box-1.invalid/t2', proxy = false;
    const terminals = () => [{ address: target, parent: target.includes('/') ? 'box-1.invalid/t1' : 't1', labels: proxy ? { 'spider.kind': 'roam-proxy' } : {} },
      { address: target.includes('/') ? 'box-1.invalid/t1' : 't1', name: 'Owner', labels: {} }];
    const ports = { View: class {}, run: (name: string, args: unknown) => commands.push([name, args]),
      notify: (value: unknown) => notices.push(value), props: () => ({ tab: 'pane', target: { pane: 'p2', terminal: target }, overlay: 'overlay' }),
      closeOverlay() {}, openOverlay() {}, terminals, spaces: () => [], panes: () => [], keys: () => [] };
    const code = source.replace(/\/\* spider-look:[a-z0-9-]+ \*\//g, '').replace(/^import .*;\s*$/gm, '').replace('export default class ', 'class ');
    const api = new Function('ports', `const { ${Object.keys(ports).join(',')} } = ports; ${code}; return { Menu, items };`)(ports);
    const menu = new api.Menu();
    const choose = () => menu.choose(api.items(ports.props(), null).findIndex((item: any[]) => item[1] === 'terminal.park'), {});
    choose();
    expect(commands).toEqual([]);
    expect(notices).toContainEqual(expect.objectContaining({ title: "Send back works only for this computer's panes for now" }));
    target = 'proxy'; proxy = true; choose();
    expect(commands).toEqual([]);
    expect(notices).toHaveLength(2);
    target = 't2'; proxy = false; choose();
    expect(commands).toEqual([['terminal.park', { terminal: 't2' }]]);
  });
}
