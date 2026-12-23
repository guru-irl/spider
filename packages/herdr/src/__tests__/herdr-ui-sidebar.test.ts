// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as sidebarApi from '../../assets/spaces/sidebar.js';
import { localSpaceCreateArgs } from '../../assets/spaces/local.js';
import theme from '../../assets/themes/spider-glass.json' with { type: 'json' };
import { readFinishedMods } from './finished-mods-fixture.js';
import * as localSpaces from '../../assets/spaces/local.js';
import * as nav from '../../assets/shared/navigation.js';
import * as feedHelpers from '../../assets/shared/feed.js';
import * as groups from '../../assets/agents/grouping.js';
import * as connections from '../../assets/agents/connections.js';
import * as consoleGroups from '../../assets/agents/console-groups.js';
import * as quickExit from '../../assets/agents/quick-exit.js';
import * as paneState from '../../assets/shared/pane-service-state.js';
import * as moves from '../../assets/agents/move.js';
import * as sound from '../../assets/mods/spider-panel/sound.js';
import { italicName } from '../../assets/shared/italic.js';
import { describeOpenFailure } from '../../assets/shared/open-failure.js';
// @ts-expect-error Herdr loads this asset directly.
import { createMoveDisplays, movePopupBounds, selectMoveRows } from '../../assets/shared/move-progress.js';

import { projectAgentChildren, filterTopLevelAgents, loadAgentFeeds, selectAgentChildren, agentRenderInputs, agentChildRows } from '../../assets/agents/children.js';
import { HerdrLabelContract } from '../contracts.js';
import { FEED_REFRESH_MS, middlePath, panelIpcArgv, parseSessionIpcReply } from '../../assets/shared/feed.js';
import { identityPill, assignSpaceIdentities, spaceIconPath, threadKeylines } from '../../assets/shared/look.js';

import { sessionDisplayName } from '../../assets/shared/navigation.js';

const ownerTerminal = (address: string) => ({ coreId: 'core-local', terminalId: address, address, socket: '/fixture/core.sock', sessionNamespace: 'fixture' });

// A recording stand-in for gpui elements: every call is kept with its arguments.
interface Node { calls: [string, unknown[]][]; children: unknown[]; svg?: string; image?: string; scrollbar?: string; id?: string; click?: (...args: any[]) => unknown; hoverChange?: (...args: any[]) => unknown; hoverStyle?: (value: any) => unknown }
const data = new WeakMap<object, Node>();
function element(svgPath?: string): any {
  const node: Node = { calls: [], children: [], svg: svgPath };
  const proxy: any = new Proxy(node, { get(_o, key: string) {
    if (key === 'when') return (on: boolean, fn: (el: unknown) => unknown) => { if (on) fn(proxy); return proxy; };
    if (key === 'child') return (value: unknown) => { node.children.push(value); return proxy; };
    if (key === 'children') return (values: unknown[]) => { node.children.push(...values); return proxy; };
    if (key === 'hover') return (fn: Node['hoverStyle']) => { node.hoverStyle = fn; return proxy; };
    return (...args: unknown[]) => { node.calls.push([key, args]); if (key === 'id') node.id = args[0] as string; if (key === 'on_click') node.click = args[0] as Node['click']; if (key === 'on_hover') node.hoverChange = args[0] as Node['hoverChange']; return proxy; };
  } });
  data.set(proxy, node); return proxy;
}
const ui = { div: () => element(), h_flex: () => element(), v_flex: () => element(), image: (path: string) => { const result = element(); data.get(result)!.image = path; return result; }, svg: (path: string) => element(path), Scrollbar: { vertical: (id: string) => { const result = element(); data.get(result)!.scrollbar = id; return result; } } };
function all(root: unknown): Node[] {
  const node = data.get(root as object); if (!node) return [];
  return [node, ...node.children.flatMap(all)];
}
const call = (node: Node, name: string) => node.calls.find(([key]) => key === name)?.[1];
const texts = (root: unknown): string[] => all(root).flatMap(node => node.children.filter((c): c is string => typeof c === 'string'));

function loadView(source: string, supplied: Record<string, unknown>): any {
  const italicView = { html: (_id: string, value: string) => element().child(value.replace(/<\/?i>/g, '')) };
  const ports = { ...localSpaces, ...nav, ...feedHelpers, ...groups, ...connections, ...consoleGroups, ...quickExit, ...paneState, ...moves, ...sound, italicName, SpiderItalicTextView: italicView, TextView: italicView, describeOpenFailure, createMoveDisplays, movePopupBounds, selectMoveRows, initMoveMenu() {}, renderMoveMenu: () => element(), spiderPostToast() {}, spiderPlaySound() {}, hc: async () => ({ code: 0, stdout: '{"machines":[]}' }), nextCommand: () => new Promise(() => {}), globalThis, herdr: { checking: () => false, settings: () => ({ zoom: 1 }), notify() {}, ...supplied }, ...sidebarApi, localSpaceCreateArgs, settings: () => ({ zoom: 1 }), FEED_REFRESH_MS, middlePath, identityPill, assignSpaceIdentities, spaceIconPath, threadKeylines, layout: () => ({}), herdrApi: supplied, panePresentation: () => null, paneTargetFacts: () => null, resolvePaneHeaderFacts: (facts: any) => ({ name: facts.nativeTitle, status: facts.nativeStatus, cwd: facts.nativeCwd, machine: null }), initPaneHeaderProjection() {}, projectAgentChildren, filterTopLevelAgents, loadAgentFeeds, selectAgentChildren, agentRenderInputs, agentChildRows, machines: () => [], View: class {}, ...ui, localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} }, ...supplied };
  const code = source.replace(/^(?:\/\* spider-look:[a-z0-9-]+ \*\/)*import .*;\s*$/gm, '').replace('export default class ', 'class ').replaceAll('export function ', 'function ');
  const name = /class (\w+) extends View/.exec(code)![1];
  const Base = new Function('ports', `const { ${Object.keys(ports).join(', ')} } = ports; ${code}; return ${name};`)(ports);
  return class extends Base {
    tasks: (() => void)[] = [];
    init(props: unknown, cx: any) {
      if (cx) {
        cx.spawn ??= (fn: Function) => fn(cx);
        if (cx.timer) cx.timer.after ??= (_delay: number, fn: Function) => { this.tasks.push(() => fn(cx)); return { cancel() {} }; };
      }
      return super.init(props, cx);
    }
    render(cx: any) { for (const task of this.tasks.splice(0)) task(); return super.render(cx); }
  };
}
const palette = { background: '#161618', chrome: '#101012', foreground: '#ececed', muted: '#b4b4b5', dim: '#969697', hover: '#262628', selected: '#29292a', raised: '#303031', input: '#242426', ansi1: '#ff5555', blocked: '#ffcb6b', working: '#ececed', idle: '#969697', done: '#969697' };
const brandThemes = [
  { name: 'dark', colors: palette, mark: 'mods/spider-chrome/spider-mark.svg' },
  { name: 'light', colors: { ...palette, background: '#e8ede8', chrome: '#eeedef', foreground: '#262628' }, mark: 'mods/spider-chrome/spider-mark-light.svg' },
];
const neutral = (hex: string) => { const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16)); return Math.max(r, g, b) - Math.min(r, g, b) <= 8; };

describe('Herdr UI theme accents', () => {
  it('keeps chrome accents neutral and status colours only for failure and needs-you', () => {
    for (const key of ['accent', 'working', 'done', 'idle', 'selected', 'hover']) expect([key, neutral((theme.colors as Record<string, string>)[key])]).toEqual([key, true]);
    expect(neutral(theme.colors.blocked)).toBe(false);
    // The terminal palette stays Dracula+.
    expect(theme.ansi[1]).toBe('#ff5555'); expect(theme.ansi[6]).toBe('#8be9fd');
  });
});

describe('sidebar look on the finished mods', () => {
  afterEach(() => vi.unstubAllGlobals());
  const props = { modId: 'spider-agents', labelContract: HerdrLabelContract, labelFont: 'Example Label' };

  async function railFixture(colors = palette) {
    const clones = await readFinishedMods();
    const spaces: any[] = [
      { id: 'a', name: 'space-00', index: 1, machine: null, tabs: [] },
      { id: 'b', name: 'space-06', index: 2, machine: null, tabs: [], active: true },
      { id: 'c', name: 'relay', machine: 'alpha.invalid', tabs: [] },
    ];
    const sidebar: any = { id: 'sidebar', size: { px: 44 }, children: [
      { id: 'brand', size: { px: 46 }, hidden: false }, { id: 'sidebar-lists', children: [{ id: 'spaces', size: { px: 43 } }, { id: 'agents', size: { weight: 1 }, min: 90, hidden: false }] }, { id: 'sidebar-footer', size: { px: 41 }, hidden: false },
    ] };
    const sharedValues = new Map<string, unknown>([['sidebar.width', 310]]);
    const stored = new Map<string, string>();
    const commands: unknown[][] = [];
    const run = (name: string, args: any) => {
      commands.push([name, args]);
      if (name === 'layout.resize' && args.id === 'sidebar') sidebar.size.px = args.px;
      if (name === 'layout.hide' || name === 'layout.show') {
        const node = [sidebar.children[0], ...sidebar.children[1].children, sidebar.children[2]].find((n: any) => n.id === args.id);
        if (node) node.hidden = name === 'layout.hide';
      }
    };
    const ports = { spaces: () => spaces, machines: () => [{ name: 'alpha.invalid', layout: 'ready' }], panes: () => [],
      theme: () => colors, props: () => props, shared: (key: string) => sharedValues.get(key) ?? null,
      setShared: (key: string, value: unknown) => sharedValues.set(key, value), layout: () => sidebar,
      window: () => ({ platform: 'macos' }), run, localStorage: { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => stored.set(key, value), removeItem: (key: string) => stored.delete(key) },
      agents: () => [{ address: 't1', pane: 'p1', space: 'a', space_name: 'space-00', status: 'working', seq: 1 }],
      terminals: () => [], focused: () => null, setAgentOrder: () => {}, openOverlay: () => {}, closeOverlay: () => {} };
    const Spaces = loadView(clones.spaces, ports), Agents = loadView(clones.agents, ports);
    const Chrome = loadView(clones['workspace-chrome'], { ...ports, props: () => ({}), updates: () => ({ app: { ready: false } }) });
    const Footer = loadView(clones['workspace-chrome'], { ...ports, props: () => ({ footer: true }), updates: () => ({ app: { ready: false } }) });
    const makeSpaceView = () => Object.assign(new Spaces(), { shown: new Set(spaces.map(s => s.id)), git: {}, born: {}, machines: [{ name: 'alpha.invalid', state: 'connected' }], reconnecting: {}, folded: new Set(), pressed: null, over: null });
    const spaceView = makeSpaceView();
    const agentView = new Agents();
    Object.assign(agentView, { folded: new Set(), changed: {}, pendingPins: [], migratingPins: new Set(), spiderFeeds: [], listed: new Map() });
    return { spaceView, agentView, brandView: new Chrome(), footerView: new Footer(), sidebar, sharedValues, stored, commands, spaces, restart: () => { sharedValues.clear(); return makeSpaceView(); } };
  }

  it('expands from the mounted brand and restores the previous width', async () => {
    const { spaceView, brandView, agentView, sidebar, sharedValues, commands } = await railFixture();
    const folded = all(spaceView.render());
    expect(folded.some(node => node.id === 'collapse' || node.id === 'rail-settings')).toBe(false);
    expect([sidebar.children[0].hidden, sidebar.children[1].children[1].hidden, sidebar.children[2].hidden]).toEqual([false, true, false]);
    const expand = all(brandView.render()).find(node => call(node, 'tooltip')?.[0] === 'Expand sidebar')!;
    expand.click!();
    expect(commands).toContainEqual(['layout.resize', { id: 'sidebar', px: 310 }]);
    expect(sharedValues.get('sidebar.collapsed')).toBe(false);
    expect(texts(spaceView.render())).not.toContain('Spaces');
    expect(texts(agentView.render({}))).toContain('Agents');
    expect(sidebar.children[1].children[1].hidden).toBe(false);
  });

  it('shows Settings without an Add machine row in the footer', async () => {
    const clones = await readFinishedMods();
    const commands: string[] = [];
    const Chrome = loadView(clones['workspace-chrome'], {
      theme: () => palette, props: () => ({ footer: true }), layout: () => ({ id: 'sidebar', size: { px: 268 } }),
      updates: () => ({ app: { ready: false } }), run: (name: string) => commands.push(name),
    });
    const footer = new Chrome().render();
    expect(texts(footer)).toEqual(['Settings']);
    expect(all(footer).some(node => node.id === 'machine')).toBe(false);
    all(footer).find(node => node.id === 'settings')!.click!();
    expect(commands).toEqual(['app.settings']);
  });

  it('draws a neutral full-width border above the footer', async () => {
    const clones = await readFinishedMods();
    const Chrome = loadView(clones['workspace-chrome'], {
      theme: () => ({ ...palette, border: '#00000000' }), props: () => ({ footer: true }), layout: () => ({ id: 'sidebar', size: { px: 268 } }),
      updates: () => ({ app: { ready: false } }),
    });
    const footer = data.get(new Chrome().render())!;
    expect(call(footer, 'size_full')).toEqual([]);
    expect(call(footer, 'border_t')).toEqual([1]);
    expect(call(footer, 'border_color')).toEqual(['#58585b']);
  });

  it('fits local and remote rows using the same geometry in both widths', async () => {
    vi.stubGlobal('window', { viewport_size: () => ({ width: 900, height: 600 }) });
    const { spaceView, sidebar, commands } = await railFixture();
    spaceView.shown.delete('c');
    const seen: string[][] = [];
    for (const width of [268, 44]) {
      sidebar.size.px = width;
      const root = spaceView.render(), nodes = all(root), outer = data.get(root)!;
      const list = nodes.find(node => node.id === 'spaces-list')!;
      const rows = list.children.map(node => data.get(node as object)!);
      seen.push(rows.map(row => row.id!));
      expect(rows.map(row => call(row, 'h')?.[0])).toEqual([30, 30, 30, 30]);
      expect(call(outer, 'pt')).toEqual([4]);
      expect(call(outer, 'pb')).toEqual([8]);
      expect(call(outer, 'border_b')).toEqual([1]);
      expect(call(outer, 'border_color')).toEqual(['#58585b']);
    }
    expect(seen).toEqual(Array(2).fill(['space-a', 'space-b', 'space-c', 'space-new']));
    expect(commands.filter(([name]) => name === 'layout.resize')).toEqual([['layout.resize', { id: 'spaces', px: 133 }]]);
  });

  it.each(brandThemes)('centres the unchanged $name theme tile at 22 pt in both widths', async ({ colors, mark: tile }) => {
    const { brandView, sidebar } = await railFixture(colors);
    for (const width of [268, 44]) {
      sidebar.size.px = width;
      const brand = all(brandView.render());
      const mark = brand.find(node => node.image === tile)!;
      expect(mark).toBeDefined();
      expect(call(mark, 'size')).toEqual([20]);
      expect(call(mark, 'text_color')).toBeUndefined();
      const slot = brand.find(node => node.children.some(child => data.get(child as object) === mark))!;
      expect(call(slot, 'w')).toEqual([44]);
      expect(call(slot, 'h_full')).toEqual([]);
      expect(call(slot, 'justify_center')).toEqual([]);
      const wordmark = brand.find(node => node.svg === 'mods/spider-chrome/spider-wordmark.svg');
      if (width === 44) expect(wordmark).toBeUndefined();
      else {
        expect(call(wordmark!, 'w')).toEqual([46]);
        expect(call(wordmark!, 'h')).toEqual([20]);
        expect(call(wordmark!, 'text_color')).toEqual([colors.foreground]);
      }
    }
  });

  it.each([['spaces', 'spaces-list'], ['agents', 'ag-list']])('shows an overlay scrollbar only while %s scrolls', async (kind, id) => {
    const { spaceView, agentView, sidebar } = await railFixture();
    sidebar.size.px = 268;
    const nodes = all((kind === 'spaces' ? spaceView : agentView).render({}));
    const list = nodes.find(node => node.id === id)!;
    const bar = nodes.find(node => node.scrollbar === id)!;
    expect(list).toBeDefined();
    expect(call(list, 'overflow_y_scroll')).toEqual([]);
    expect(call(list, 'overflow_y_scrollbar')).toBeUndefined();
    expect(bar).toBeDefined();
    expect(call(bar, 'absolute')).toEqual([]);
    expect(call(bar, 'mode')).toEqual(['scrolling']);
    expect(nodes.some(node => call(node, 'mode')?.[0] === 'always')).toBe(false);
  });

  it('opens the compact Settings button without drawing a second Settings control', async () => {
    const { spaceView, footerView, commands } = await railFixture();
    expect(all(spaceView.render()).some(node => node.id === 'settings' || node.id === 'rail-settings')).toBe(false);
    const footer = all(footerView.render());
    expect(call(footer[0]!, 'border_t')).toEqual([1]);
    const settings = footer.find(node => node.id === 'settings')!;
    expect(call(settings, 'tooltip')).toEqual(['Settings']);
    expect(call(settings, 'rounded')).toBeUndefined();
    settings.click!();
    expect(commands).toContainEqual(['app.settings', undefined]);
  });

  it('shows compact spaces as ordered selectable shapes', async () => {
    const { spaceView, commands } = await railFixture();
    const buttons = all(spaceView.render()).filter(node => /^space-[abc]$/.test(node.id ?? ''));
    expect(buttons.map(node => node.id)).toEqual(['space-a', 'space-b', 'space-c']);
    expect(buttons.map(node => call(node, 'tooltip')?.[0])).toEqual(['space-00', 'space-06', 'relay on alpha.invalid']);
    const icons = buttons.map(node => node.children.flatMap(all).find(child => child.svg)!);
    expect(icons.map(node => node.svg)).toEqual([
      'mods/spider-agents/space-diamond.svg', 'mods/spider-agents/space-pentagon.svg', 'mods/spider-agents/space-triangle.svg',
    ]);
    expect(icons.map(node => call(node, 'text_color')?.[0])).toEqual([palette.muted, palette.foreground, palette.muted]);
    expect(buttons.map(node => call(node, 'bg')?.[0] ?? null)).toEqual([null, palette.selected, null]);
    const hover = element(); buttons[0]!.hoverStyle!(hover);
    expect(call(data.get(hover)!, 'bg')).toEqual([palette.hover]);
    for (const button of buttons) button.click!();
    expect(commands.filter(([name]) => name === 'space.select')).toEqual([
      ['space.select', { id: 'a' }], ['space.select', { id: 'b' }], ['space.select', { id: 'c' }],
    ]);
  });

  it('keeps the expanded machine ordering for differently cased names', async () => {
    const { spaceView, spaces } = await railFixture();
    spaces.push({ id: 'd', name: 'staging', machine: 'Beta.invalid', tabs: [] });
    spaceView.shown.add('d');
    spaceView.machines.push({ name: 'Beta.invalid', state: 'connected' });
    expect(all(spaceView.render()).filter(node => /^space-[abcd]$/.test(node.id ?? '')).map(node => node.id))
      .toEqual(['space-a', 'space-b', 'space-d', 'space-c']);
  });

  it('tracks width changes without revealing panels that were already hidden', async () => {
    const { spaceView, sidebar, commands } = await railFixture();
    sidebar.size.px = 268;
    spaceView.render();
    sidebar.children[2].hidden = true;
    expect(commands.filter(([name]) => name === 'layout.show' || name === 'layout.hide')).toEqual([]);
    sidebar.size.px = 44;
    spaceView.render();
    expect(sidebar.children[1].children[1].hidden).toBe(true);
    sidebar.size.px = 268;
    spaceView.render();
    expect(sidebar.children[0].hidden).toBe(false);
    expect(sidebar.children[1].children[1].hidden).toBe(false);
    expect(sidebar.children[2].hidden).toBe(true);
  });

  it('restores all folded blocks after a restart with saved state', async () => {
    const { spaceView, sidebar, stored, restart } = await railFixture();
    spaceView.render();
    expect(stored.size).toBeGreaterThan(0);
    const restarted = restart();
    sidebar.size.px = 268;
    restarted.render();
    expect([sidebar.children[0].hidden, sidebar.children[1].children[1].hidden, sidebar.children[2].hidden]).toEqual([false, false, false]);
  });

  it('restores Agents after it restarts while collapsed without saved fold state', async () => {
    const { spaceView, sidebar, stored, restart } = await railFixture();
    spaceView.render();
    stored.clear();
    const restarted = restart();
    restarted.render();
    expect([sidebar.children[0].hidden, sidebar.children[1].children[1].hidden, sidebar.children[2].hidden]).toEqual([false, true, false]);
    sidebar.size.px = 268;
    restarted.render();
    expect([sidebar.children[0].hidden, sidebar.children[1].children[1].hidden, sidebar.children[2].hidden]).toEqual([false, false, false]);
  });

  it('does not undo a user-hidden footer when fold state is missing', async () => {
    const { spaceView, sidebar, stored, restart } = await railFixture();
    sidebar.size.px = 268;
    spaceView.render();
    sidebar.children[2].hidden = true;
    sidebar.size.px = 44;
    spaceView.render();
    stored.clear();
    const restarted = restart();
    sidebar.size.px = 268;
    restarted.render();
    expect([sidebar.children[0].hidden, sidebar.children[1].children[1].hidden, sidebar.children[2].hidden]).toEqual([false, true, true]);
  });

  it('keeps a block hidden by the user before folding across a restart', async () => {
    const { spaceView, sidebar, restart } = await railFixture();
    sidebar.size.px = 268;
    spaceView.render();
    sidebar.children[2].hidden = true;
    sidebar.size.px = 44;
    spaceView.render();
    const restarted = restart();
    restarted.render();
    expect([sidebar.children[0].hidden, sidebar.children[1].children[1].hidden, sidebar.children[2].hidden]).toEqual([false, true, true]);
    sidebar.size.px = 268;
    restarted.render();
    restarted.render();
    expect([sidebar.children[0].hidden, sidebar.children[1].children[1].hidden, sidebar.children[2].hidden]).toEqual([false, false, true]);
  });

  it('lists a new space even while its metadata is pending', async () => {
    const { spaceView } = await railFixture();
    spaceView.shown.delete('c');
    expect(all(spaceView.render()).some(node => node.id === 'space-c')).toBe(true);
  });

  it('renders no agent rows or divider in the folded sidebar', async () => {
    const { agentView } = await railFixture();
    const root = agentView.render({}), nodes = all(root);
    expect(nodes.some(node => node.id?.startsWith('ag-'))).toBe(false);
    expect(nodes.some(node => call(node, 'border_t'))).toBe(false);
    expect(texts(root)).toEqual([]);
    expect(nodes.some(node => node.svg)).toBe(false);
  });

  it('placed sessions focus normally without promising to restore a parked main terminal', async () => {
    const clones = await readFinishedMods();
    const calls: unknown[] = [];
    const parked = { address: 't1', parent: null, state: 'live', status: 'working', name: 'planner',
      labels: { 'spider.kind': 'session', 'spider.session': 'planner' }, program: { key: 'pi', name: 'Pi', agent: true } };
    let placed: any[] = [{ ...parked, pane: 'p1', space: 's1', space_name: 'planner', tab: 'tb1' }];
    const Agents = loadView(clones.agents, { agents: () => placed, terminals: () => [parked], panes: () => [], focused: () => null, spaces: () => [], theme: () => palette,
      shared: () => null, setShared: () => {}, setAgentOrder: () => {}, props: () => props,
      layout: () => ({ id: 'sidebar', size: { px: 268 } }), run: (name: string, args: unknown) => calls.push({ name, args }), localStorage: { removeItem: () => {}, getItem: () => null, setItem: () => {} } });
    const view = new Agents(); view.folded = new Set(); view.changed = {}; view.pendingPins = []; view.migratingPins = new Set(); view.spiderFeeds = []; view.listed = new Map();
    const row = all(view.render({})).find(node => node.id === 'ag-t1');
    expect(row).toBeDefined();
    row!.click!({}, { stop_propagation() {} });
    expect(calls).toEqual([{ name: 'pane.focus', args: { pane: 'p1' } }]);
    placed = [];
    expect(all(view.render({})).find(node => node.id === 'ag-t1')).toBeUndefined();
  });

  it('a running subagent without a viewer has a clickable row, spinner and owner request', async () => {
    const clones = await readFinishedMods();
    const requests: unknown[] = [];
    const run = { id: 'run-one', ownerSessionId: 'owner-session', name: 'Worker', status: 'running', viewer: null, finishedAt: null };
    const feed = { sessionId: 'owner-session', generation: 'activation', owner: { terminal: ownerTerminal('owner') }, lifecycle: 'live', updatedAt: Date.now(),
      ipc: { address: '/fixture/ipc.sock', capabilityFile: '/fixture/capability' }, runs: { rows: [run] } };
    const Agents = loadView(clones.agents, {
      props: () => ({ ...props, nodePath: 'node', cliPath: '/fixture/cli.mjs' }), terminals: () => [], theme: () => palette, panelIpcArgv, parseSessionIpcReply,
      exec: async (binary: string, args: string[]) => { requests.push([binary, ...args]); return { code: 0, stdout: JSON.stringify({ ok: true, op: 'openRun', viewer: 'new-viewer' }) }; },
    });
    const view = new Agents(); view.listed = new Map(); view.folded = new Set(); view.spiderFeeds = [feed];
    const [child] = view.tree([], 'owner');
    const nodes = all(view.subRow(palette, child, null, false));
    expect(child.t.address).toBeNull();
    expect(nodes.some(node => call(node, 'frames'))).toBe(true);
    const row = nodes.find(node => node.click); expect(row).toBeDefined();
    await row!.click!({}, { spawn: (fn: (cx: unknown) => unknown) => fn({ notify() {} }) });
    expect(requests).toEqual([['node', '/fixture/cli.mjs', 'ipc', '--descriptor', JSON.stringify({ version: 1, sessionId: 'owner-session', generation: 'activation', address: '/fixture/ipc.sock', capabilityFile: '/fixture/capability' }),
      '--request', JSON.stringify({ op: 'openRun', runId: 'run-one', generation: 'activation' })]]);
    expect(view.spiderFeedError).toBeNull();
  });

  it('keeps the native Agents title and replaces the Spaces title with a row', async () => {
    const clones = await readFinishedMods();
    const Agents = loadView(clones.agents, { agents: () => [], terminals: () => [], panes: () => [], focused: () => null, spaces: () => [], theme: () => palette,
      shared: () => null, setShared: () => {}, setAgentOrder: () => {}, openOverlay: () => {}, closeOverlay: () => {}, props: () => props, window: () => ({}),
      layout: () => ({ id: 'sidebar', size: { px: 268 } }), run: () => {}, localStorage: { removeItem: () => {}, getItem: () => null, setItem: () => {} } });
    const agents = new Agents(); agents.folded = new Set(); agents.changed = {}; agents.pendingPins = []; agents.migratingPins = new Set(); agents.spiderFeeds = []; agents.listed = new Map();
    const Spaces = loadView(clones.spaces, { machines: () => [], spaces: () => [], panes: () => [], focused: () => null, theme: () => palette, shared: () => null, setShared: () => {},
      run: () => {}, props: () => props, window: () => ({}), layout: () => ({ id: 'sidebar', size: { px: 268 } }), openOverlay: () => {}, closeOverlay: () => {} });
    const spaces = new Spaces(); spaces.folded = new Set(); spaces.machines = []; spaces.reconnecting = {}; spaces.shown = new Set();
    for (const [view, title] of [[agents.render({}), 'Agents'], [spaces.render(), 'New space']] as const) {
      const nodes = all(view);
      expect(texts(view)).toContain(title);
      expect(texts(view)).not.toContain(title.toUpperCase());
      expect(nodes.some(node => call(node, 'font_family'))).toBe(false);
    }
  });

  it('space shapes use the foreground ink only when selected', async () => {
    const clones = await readFinishedMods();
    const spaces = [{ id: 'a', name: 'space-00' }, { id: 'b', name: 'space-06' }];
    const colors = { ...palette, ansi5: '#c792ea', ansi6: '#8be9fd' };
    const Spaces = loadView(clones.spaces, { machines: () => [], spaces: () => spaces, panes: () => [], theme: () => colors, props: () => props,
      shared: () => null, setShared: () => {}, run: () => {} });
    const view = new Spaces();
    const row = (active: boolean, i: number) => view.row({ w: { ...spaces[i], active }, i, g: null, tree: null }, colors);
    const off = row(false, 0), on = row(true, 1);
    expect(all(off).find(node => node.svg === 'mods/spider-agents/space-triangle.svg') && call(all(off).find(node => node.svg === 'mods/spider-agents/space-triangle.svg')!, 'text_color')).toEqual([colors.muted]);
    expect(all(on).find(node => node.svg === 'mods/spider-agents/space-pentagon.svg') && call(all(on).find(node => node.svg === 'mods/spider-agents/space-pentagon.svg')!, 'text_color')).toEqual([colors.foreground]);
    expect(call(data.get(off)!, 'bg')).toBeUndefined();
    expect(call(data.get(on)!, 'bg')).toEqual([palette.selected]);
  });

  it('child rows show a kind icon, thread keylines and state glyphs without coloured dots', async () => {
    const clones = await readFinishedMods();
    const Agents = loadView(clones.agents, { props: () => props, terminals: () => [], run: () => {}, theme: () => palette });
    const view = new Agents(); view.listed = new Map(); view.expandedConsoles = new Set();
    const row = (kind: string, status: string, lines: string[], extra: Record<string, unknown> = {}) =>
      all(view.subRow(palette, { t: { key: `${kind}-key`, kind, status, address: 'x', name: `${kind} row`, spider: kind !== 'native', outcome: null, action: null, ...extra }, lines }, null, false));
    const icon = (nodes: Node[]) => nodes.find(node => node.svg && /\/(bot|server|list|terminal)\.svg$/.test(node.svg))?.svg;
    expect(icon(row('subagent', 'working', ['├']))).toBe('mods/spider-agents/bot.svg');
    expect(icon(row('remote', 'working', ['├']))).toBe('mods/spider-chrome/server.svg');
    expect(icon(row('console', 'idle', ['└']))).toBe('mods/spider-agents/list.svg');
    expect(icon(row('native', 'idle', ['└'], { spider: false }))).toBe('mods/spider-chrome/terminal.svg');

    // A continuing branch draws a full-height rail and an elbow; a passing rail has no elbow; the last child only an elbow.
    const rails = row('remote', 'working', ['│', '├', '└']).filter(node => call(node, 'bg')?.[0] === '#3a3a3d');
    const elbows = rails.filter(node => call(node, 'h')?.[0] === 1);
    const fullRails = rails.filter(node => call(node, 'w')?.[0] === 1 && call(node, 'bottom'));
    expect(elbows).toHaveLength(2); expect(fullRails).toHaveLength(2);

    const done = row('subagent', 'done', ['└']);
    expect(done.find(node => node.svg === 'mods/spider-chrome/check.svg')).toBeDefined();
    expect(done.some(node => call(node, 'rounded') && call(node, 'size')?.[0] === 7)).toBe(false);
    const check = done.find(node => node.svg === 'mods/spider-chrome/check.svg')!;
    expect(call(check, 'text_color')).toEqual([palette.dim]);

    const failed = row('remote', 'error', ['└'], { outcome: 'exit 1' });
    const cross = failed.find(node => node.svg === 'mods/spider-chrome/x.svg')!;
    expect(call(cross, 'text_color')).toEqual([palette.ansi1]);
    expect(texts(view.subRow(palette, { t: { key: 'k', kind: 'remote', status: 'error', address: 'x', name: 'build', spider: true, outcome: 'exit 1', action: null }, lines: ['└'] }, null, false))).toContain('exit 1');

    const working = row('subagent', 'working', ['└']).find(node => call(node, 'frames'))!;
    expect(neutral((call(working, 'text_color') as string[])[0])).toBe(true);
  });

  it('insets Agents without adding a second border under Spaces', async () => {
    const clones = await readFinishedMods();
    const Agents = loadView(clones.agents, { agents: () => [], terminals: () => [], panes: () => [], focused: () => null, spaces: () => [], theme: () => ({ ...palette, border: '#00000000' }),
      shared: () => null, setShared: () => {}, setAgentOrder: () => {}, props: () => props, layout: () => ({ id: 'sidebar', size: { px: 268 } }), run: () => {}, localStorage: { removeItem: () => {}, getItem: () => null, setItem: () => {} } });
    const view = new Agents(); view.folded = new Set(); view.changed = {}; view.pendingPins = []; view.migratingPins = new Set(); view.spiderFeeds = []; view.listed = new Map();
    const root = data.get(view.render({}))!;
    expect(call(root, 'border_t')).toBeUndefined(); expect(call(root, 'pt')).toEqual([8]);
  });

  it('one priority list with no state headers; names are monospace and nothing says parked', async () => {
    const clones = await readFinishedMods();
    const mains = [{ address: 't1', status: 'idle', seq: 1, space_name: 'spider' }, { address: 't9', status: 'blocked', seq: 2, space_name: 'tools' }, { address: 'edge.invalid/t3', status: 'working', seq: 3, space_name: 'remote' }];
    const child = { address: 't5', parent: 't1', state: 'live', status: 'idle', labels: {}, name: 'helper' };
    const order: string[][] = [];
    const Agents = loadView(clones.agents, { agents: () => mains, terminals: () => [child], panes: () => [], focused: () => null, spaces: () => [], theme: () => palette,
      shared: () => null, setShared: () => {}, setAgentOrder: (ids: string[]) => order.push(ids), props: () => props, layout: () => ({ id: 'sidebar', size: { px: 268 } }), run: () => {}, localStorage: { removeItem: () => {}, getItem: () => null, setItem: () => {} } });
    const view = new Agents(); view.folded = new Set(); view.changed = {}; view.pendingPins = []; view.migratingPins = new Set(); view.spiderFeeds = []; view.listed = new Map();
    const rendered = all(view.render({}));
    expect(rendered.filter(node => node.id && /^(sec-|pinned$)/.test(node.id))).toEqual([]);
    for (const word of ['Needs you', 'Working', 'Idle', 'Done', 'Pinned', 'parked']) expect(texts(view.render({}))).not.toContain(word);
    expect(order.at(-1)).toEqual(['t9', 'edge.invalid/t3', 't1']);
    const mono = (text: string) => rendered.find(node => (node.children.includes(text) || node.children.some(child => texts(child).includes(text))) && call(node, 'font_family')?.[0] === 'CaskaydiaCove Nerd Font');
    for (const name of ['spider', 'tools', 'remote', 'edge.invalid', 'helper']) expect([name, Boolean(mono(name))]).toEqual([name, true]);

    const Spaces = loadView(clones.spaces, { machines: () => [], spaces: () => [], panes: () => [], theme: () => palette, props: () => props, shared: () => null, setShared: () => {}, run: () => {} });
    const space = all(new Spaces().row({ w: { id: 's', name: 'docs · build tools', active: false }, i: 0, g: null, tree: null }, palette));
    expect(space.some(node => node.children.some(child => texts(child).includes('docs · build tools')) && call(node, 'font_family')?.[0] === 'CaskaydiaCove Nerd Font')).toBe(true);
  });

  it('names each shared-tab agent from its own session or terminal while preserving a lone tab label', async () => {
    const clones = await readFinishedMods();
    const program = { name: 'pi', key: 'pi', agent: true };
    const mains = [
      { address: 't1', pane: 'p1', tab: 'shared', space_name: 'workspace', status: 'working', seq: 1, title: 'old owner title', program },
      { address: 't2', pane: 'p2', tab: 'shared', space_name: 'workspace', status: 'working', seq: 2, title: '✳ Builder two', program },
      { address: 't3', pane: 'p3', tab: 'single', space_name: 'workspace', status: 'working', seq: 3, title: 'other title', program },
      { address: 't4', pane: 'p4', tab: 'shared', space_name: 'workspace', status: 'working', seq: 4, title: '123', program },
    ];
    const panes = mains.map(a => ({ ...a, terminal: a.address }));
    const tabs = [{ id: 'shared', name: 'Shared tab' }, { id: 'single', name: 'Named tab', named: true }];
    let sorting = 'priority';
    const Agents = loadView(clones.agents, { agents: () => mains, terminals: () => [], panes: () => panes, focused: () => null,
      spaces: () => [{ id: 'space', name: 'workspace', tabs }], theme: () => palette, shared: (key: string) => key === 'agents.sort' ? sorting : null, setShared: () => {}, setAgentOrder: () => {},
      props: () => props, layout: () => ({ id: 'sidebar', size: { px: 268 } }), run: () => {}, localStorage: { removeItem: () => {}, getItem: () => null, setItem: () => {} } });
    const view = new Agents(); view.folded = new Set(); view.changed = {}; view.pendingPins = []; view.migratingPins = new Set(); view.listed = new Map();
    view.spiderFeeds = [{ sessionId: 'planner', updatedAt: Date.now(), owner: { name: 'Planner', terminal: ownerTerminal('t1') }, runs: { rows: [] } }];
    let rendered = view.render({});
    const rowWords = (id: string) => {
      const node = all(rendered).find(node => node.id === id)!;
      return [node, ...node.children.flatMap(all)].flatMap(n => n.children.filter((c): c is string => typeof c === 'string'));
    };
    expect(rowWords('ag-t1')).toContain('Planner');
    expect(rowWords('ag-t2')).toContain('Builder two');
    expect(rowWords('ag-t3')).toContain('Named tab');
    expect(rowWords('ag-t4')).toContain('123');
    view.spiderFeeds.push({ sessionId: 'numeric', updatedAt: Date.now(), owner: { name: '42', terminal: ownerTerminal('t3') }, runs: { rows: [] } });
    rendered = view.render({});
    expect(rowWords('ag-t3')).toContain('42');
    sorting = 'grouped'; rendered = view.render({});
    expect(rowWords('ag-t1')).toContain('Planner');
    expect(rowWords('ag-t2')).toContain('Builder two');
    expect(rowWords('ag-t3')).toContain('42');
    expect(rowWords('ag-t4')).toContain('123');
  });

  it('subagent headers have two pills and no path or steer chip; consoles keep middle-truncated paths', async () => {
    const clones = await readFinishedMods();
    const render = (labels: Record<string, string>, title: string, cwd = '/fixture/home/src/spider', width?: number) => {
      const Pane = loadView(clones.pane, { panes: () => [{ pane: 'p1', terminal: 't4', focused: false, status: 'idle', cwd, title }],
        props: () => ({ pane: 'p1', labelContract: HerdrLabelContract }), run: () => {}, theme: () => palette, home: () => '/fixture/home',
        terminals: () => [{ address: 't4', labels }] });
      const view = new Pane(); view.init(); if (width !== undefined) view.spiderPathWidth = width; return view.render({});
    };
    const viewer = render({ 'spider.kind': 'subagent-viewer', 'spider.parent-name': 'planner', 'spider.steer': 'rpc' }, 'e2e-task1 viewer');
    const nodes = all(viewer), words = texts(viewer);
    const at = (text: string) => words.indexOf(text);
    expect([at('e2e-task1') >= 0, at('e2e-task1') < at('planner'), at('~/src/spider') === -1, at('Can steer') === -1]).toEqual([true, true, true, true]);
    expect(words.join(' ')).not.toMatch(/viewer|observer|console|\u21b3/i);
    for (const text of ['e2e-task1', 'planner']) expect(nodes.some(node => node.children.some(child => texts(child).includes(text)) && call(node, 'font_family')?.[0] === 'CaskaydiaCove Nerd Font')).toBe(true);
    const pill = nodes.find(node => node.children.some(child => texts(child).includes('planner')) && call(node, 'rounded'))!;
    expect([call(pill, 'rounded'), call(pill, 'bg')]).toEqual([[0], ['#82aaff33']]);
    const consoleNodes = all(render({ 'spider.kind': 'remote-console', 'spider.parent-name': 'planner' }, 'console'));
    const path = consoleNodes.find(node => node.children.includes('~/src/spider'))!;
    expect(call(path, 'tooltip')).toEqual(['~/src/spider']); expect(call(path, 'truncate')).toBeUndefined();
    // A narrow header keeps the prefix and the last folder, with the full path on hover.
    const narrow = all(render({ 'spider.kind': 'remote-observer', 'spider.parent-name': 'planner' }, 'command', '/fixture/home/src/spider/worktrees/feature/checkout-01', 22 * 7));
    const cut = narrow.find(node => node.children.includes('~/src/spi\u2026/checkout-01'))!;
    expect(call(cut, 'tooltip')).toEqual(['~/src/spider/worktrees/feature/checkout-01']);
    const nested = texts(render({ 'spider.kind': 'subagent-viewer', 'spider.parent-name': 'parent-run', 'spider.steer': 'print' }, 'nested'));
    expect(nested).toEqual(expect.arrayContaining(['nested', 'parent-run']));
    expect(nested).not.toContain('Read-only');
    expect(texts(render({ 'spider.kind': 'remote-observer' }, 'npm test observer'))).toContain('npm test');
    expect(texts(render({ 'spider.kind': 'remote-console' }, 'console \u00b7 build.invalid'))).toContain('build.invalid');
    const plain = texts(render({}, 'zsh'));
    expect(plain).toContain('zsh'); expect(plain.join(' ')).not.toMatch(/Can steer|Read-only/);
  });

  it('pane headers show the display-name label first and fall back to the terminal name', async () => {
    const clones = await readFinishedMods();
    const render = (labels: Record<string, string>, title: string) => {
      const Pane = loadView(clones.pane, { panes: () => [{ pane: 'p1', terminal: 't4', focused: false, status: 'idle', cwd: '/fixture/home/src', title }],
        props: () => ({ pane: 'p1', labelContract: { ...HerdrLabelContract, labels: { ...HerdrLabelContract.labels, displayName: 'spider.display-name' } } }), run: () => {}, theme: () => palette, home: () => '/fixture/home',
        terminals: () => [{ address: 't4', labels }] });
      const view = new Pane(); view.init(); return texts(view.render({}));
    };
    // hc slugs the terminal name; the label carries the readable one.
    const labelled = render({ 'spider.kind': 'subagent-viewer', 'spider.display-name': 'Review pass 2' }, 'review-pass-2');
    expect(labelled).toContain('Review pass 2'); expect(labelled).not.toContain('review-pass-2');
    expect(render({ 'spider.kind': 'subagent-viewer' }, 'review-pass-2')).toContain('review-pass-2');
  });

  it('sidebar child rows show the display-name label first and fall back to the terminal name', () => {
    const contract = HerdrLabelContract;
    const row = (labels: Record<string, string>) => projectAgentChildren([{ address: 'w/t2', parent: 'w/t1', state: 'live', status: 'working', name: 'make-test-build', labels }], [], 'w/t1', contract)[0]!.name;
    expect(row({ 'spider.display-name': 'make test build' })).toBe('make test build');
    expect(row({})).toBe('make-test-build');
  });

  it('cleans terminal labels, titles and names in session navigation', () => {
    const agent = { address: 'alpha.invalid/t1', pane: 'p1', space: 's1', space_name: 'Work', tab: 'tab',
      title: 'Plan\u202ener', program: { name: 'Pi' }, status: 'idle', pinned: false, focused: false };
    const terminal = { address: agent.address, parent: null, state: 'live' as const, status: null, name: 'Term\u034final' };
    expect.soft(sessionDisplayName(agent, { ...terminal, labels: { 'spider.display-name': 'Re\u200dview' } }, [])).toBe('Review');
    expect.soft(sessionDisplayName(agent, { ...terminal, labels: {} }, [])).toBe('Planner');
    expect.soft(sessionDisplayName({ ...agent, title: '' }, { ...terminal, labels: {} }, [])).toBe('Terminal');
  });

  it('cleans child names and console machine labels without changing their identities', () => {
    const child = { address: 't2', parent: 't1', state: 'live' as const, status: null, name: 're\u200cview' };
    const machine = 'build\u202e.invalid', consoleAddress = `${machine}/console`;
    const rows = projectAgentChildren([{ ...child, labels: {} },
      { ...child, address: consoleAddress, labels: { 'spider.kind': 'remote-console', 'spider.machine': machine } }], [], 't1', HerdrLabelContract);
    expect(rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'review', address: 't2' }),
      expect.objectContaining({ name: 'build.invalid', description: 'Agent console on build.invalid', address: consoleAddress, machine }),
    ]));
  });

  it('middlePath keeps short paths, cuts long ones in the middle, and never exceeds the budget', () => {
    expect(middlePath('~/src/spider', 40)).toBe('~/src/spider');
    expect(middlePath('~/src/spider', 12)).toBe('~/src/spider');
    expect(middlePath('~/src/spider/worktrees/feature/checkout-01', 22)).toBe('~/src/spi\u2026/checkout-01');
    expect(middlePath('~/src/spider/worktrees/feature/checkout-01', 13)).toBe('\u2026/checkout-01');
    // A last folder too long to keep whole falls back to a plain middle cut.
    expect(middlePath('/a/very-long-final-segment-name', 12)).toBe('/a/ver\u2026-name');
    expect([middlePath('~/abc', 0), middlePath('~/abc', 1)]).toEqual(['', '\u2026']);
    const wide = '~/\u6587\u6863/\u{1F600}\u{1F600}\u{1F600}\u{1F600}/\u00fcn\u00efc\u00f8d\u00e9/\u{1F680}\u{1F680}';
    const length = [...wide].length;
    for (let max = 0; max <= length + 2; max++) {
      const out = middlePath(wide, max), points = [...out];
      expect([max, points.length]).toEqual([max, Math.min(max, length)]);
      expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(out)).toBe(false);
      if (max >= 4 && max < length) expect(out.endsWith('/\u{1F680}\u{1F680}')).toBe(true);
    }
  });

  it('keeps parked runs and finished ancestors of running work visible, with independent finished toggles', async () => {
    const clones = await readFinishedMods();
    const now = Date.now(), program = { name: 'pi', icon: 'mods/pi.svg', tint: true, agent: true };
    const makeFeed = (id: string, address: string, runs: any[]) => ({ sessionId: id, generation: 'generation', updatedAt: now, lifecycle: 'live',
      owner: { sessionId: id, name: id, terminal: ownerTerminal(address) }, ipc: null, runs: { rows: runs.map(run => ({ ownerSessionId: id, ...run })) } });
    const run = (id: string, status: string, viewer: string | null) => ({ id, name: id, status, viewer, finishedAt: status === 'running' ? null : now - 1000 });
    const feeds = [makeFeed('session-one', 't1', [run('parked', 'running', null), run('parent-done', 'done', null), run('hidden-done', 'failed', null)]),
      makeFeed('session-two', 't9', [run('other-done', 'done', null)])];
    const job = { address: 'remote.invalid/t2', parent: 't1', state: 'live', status: 'working', name: 'running job', labels: { 'spider.kind': 'exec', 'spider.session': 'session-one', 'spider.run': 'parent-done', 'spider.job': 'job', 'spider.machine': 'remote.invalid' } };
    const mains = [{ address: 't1', pane: 'p1', status: 'idle', seq: 1, program }, { address: 't9', pane: 'p9', status: 'idle', seq: 2, program }];
    const Agents = loadView(clones.agents, { agents: () => mains, terminals: () => [job], panes: () => [], focused: () => null, spaces: () => [], theme: () => palette,
      shared: () => null, setShared: () => {}, setAgentOrder: () => {}, props: () => props, layout: () => ({ id: 'sidebar', size: { px: 268 } }), run: () => {}, localStorage: { removeItem: () => {}, getItem: () => null, setItem: () => {} } });
    const view = new Agents(); view.folded = new Set(); view.changed = {}; view.pendingPins = []; view.migratingPins = new Set(); view.spiderFeeds = feeds; view.listed = new Map();
    const cx = { notify() {}, stop_propagation() {} };
    let root = view.render({}), nodes = all(root), ids = nodes.map(node => node.id);
    expect(ids).not.toContain('sub-job');
    nodes.find(node => node.id === 'child-fold-parent-done')!.click!({}, cx);
    root = view.render({}); nodes = all(root); ids = nodes.map(node => node.id);
    expect(ids).toEqual(expect.arrayContaining(['sub-parked', 'sub-parent-done', 'sub-job', 'finished-toggle-t1', 'finished-toggle-t9']));
    expect(ids).not.toContain('sub-hidden-done'); expect(ids).not.toContain('sub-other-done');
    const toggle = nodes.find(node => node.id === 'finished-toggle-t1')!;
    expect(toggle.children).toContain('1 finished');
    expect(toggle.children.flatMap(all).some(node => node.svg === 'mods/spider-chrome/chevron-right.svg')).toBe(true);
    expect(all(root).find(node => node.id === 'finished-toggle-t9')!.children).toContain('1 finished');
    toggle.click!({}, cx); root = view.render({}); nodes = all(root); ids = nodes.map(node => node.id);
    expect(ids).toContain('sub-hidden-done'); expect(ids).not.toContain('sub-other-done');
    const expanded = nodes.find(node => node.id === 'finished-toggle-t1')!;
    expect(expanded.children).toContain('Hide finished');
    expect(expanded.children.flatMap(all).some(node => node.svg === 'mods/spider-agents/chevron-up.svg')).toBe(true);
    expanded.click!({}, cx); root = view.render({});
    expect(all(root).map(node => node.id)).not.toContain('sub-hidden-done');
    expect(all(root).find(node => node.id === 'finished-toggle-t1')!.children).toContain('1 finished');
  });

  it('a finished console is hidden even when a nested job still runs', async () => {
    const clones = await readFinishedMods();
    const now = Date.now(), program = { name: 'pi', icon: 'mods/pi.svg', tint: true, agent: true };
    const feed = { sessionId: 'session-one', generation: 'generation', updatedAt: now, lifecycle: 'live', owner: { sessionId: 'session-one', name: 'planner', terminal: ownerTerminal('t1') }, ipc: null,
      runs: { rows: [{ id: 'parent-done', ownerSessionId: 'session-one', name: 'parent', status: 'done', viewer: null, finishedAt: now - 1000 }] } };
    const labels = { 'spider.session': 'session-one', 'spider.run': 'parent-done', 'spider.machine': 'remote.invalid' };
    const console = { address: 'remote.invalid/console', parent: 't1', state: 'finished', status: 'done', exitCode: 0, reason: 'exited', finishedAt: now - 1000, labels: { ...labels, 'spider.kind': 'remote-console' } };
    const job = { address: 'remote.invalid/job', parent: 't1', state: 'live', status: 'blocked', labels: { ...labels, 'spider.kind': 'exec', 'spider.job': 'job' } };
    const order: string[][] = [];
    const Agents = loadView(clones.agents, { agents: () => [{ address: 't1', pane: 'p1', status: 'idle', seq: 1, program }, { address: 't9', pane: 'p9', status: 'working', seq: 2, program }],
      terminals: () => [console, job], panes: () => [], focused: () => null, spaces: () => [], theme: () => palette, shared: () => null, setShared: () => {},
      setAgentOrder: (ids: string[]) => order.push(ids), props: () => props, layout: () => ({ id: 'sidebar', size: { px: 268 } }), run: () => {}, localStorage: { removeItem: () => {}, getItem: () => null, setItem: () => {} } });
    const view = new Agents(); view.folded = new Set(); view.changed = {}; view.pendingPins = []; view.migratingPins = new Set(); view.spiderFeeds = [feed]; view.listed = new Map();
    view.expandedSubagents = new Set(['parent-done']);
    view.expandedConsoles = new Set(['console:remote.invalid/console']);
    view.expandedConsoleGroups = new Set([`console-group:${JSON.stringify(['t1', 'parent-done'])}`]);
    const cx = { notify() {}, stop_propagation() {} };
    let root = view.render({}), ids = all(root).map(node => node.id);
    expect(ids).toContain('sub-parent-done');
    expect(ids).not.toContain('sub-console:remote.invalid/console');
    expect(ids).not.toContain('sub-job');
    expect(ids).not.toContain('finished-toggle-t1');
    expect(order.at(-1)).toEqual(['t1', 't9']);
    all(root).find(node => node.id === 'fold-left-t1')!.click!({}, cx); root = view.render({});
    expect(all(root).find(node => node.id === 'fold-t1')).toBeUndefined();
    expect(all(root).find(node => node.id === 'console-count-t1')).toBeUndefined();
    expect(order.at(-1)).toEqual(['t1', 't9']);
  });

  it('places a centred fold chevron before the agent icon without shifting childless icons', async () => {
    const clones = await readFinishedMods();
    const now = Date.now(), program = { name: 'pi', icon: 'mods/pi.svg', tint: true, agent: true };
    const mains = [{ address: 't1', pane: 'p1', status: 'idle', seq: 1, program }, { address: 't9', pane: 'p9', status: 'idle', seq: 2, program }];
    const child = { address: 't2', parent: 't1', state: 'live', status: 'blocked', labels: {}, name: 'live child' };
    const feed = { sessionId: 'session-one', generation: 'generation', updatedAt: now, lifecycle: 'live', owner: { sessionId: 'session-one', name: 'planner', terminal: ownerTerminal('t1') }, ipc: null,
      runs: { rows: [{ id: 'finished', ownerSessionId: 'session-one', name: 'finished', status: 'done', viewer: null, finishedAt: now - 1000 }] } };
    const Agents = loadView(clones.agents, { agents: () => mains, terminals: () => [child], panes: () => [], focused: () => null, spaces: () => [], theme: () => palette,
      shared: () => null, setShared: () => {}, setAgentOrder: () => {}, props: () => props, layout: () => ({ id: 'sidebar', size: { px: 268 } }), run: () => {}, localStorage: { removeItem: () => {}, getItem: () => null, setItem: () => {} } });
    const view = new Agents(); view.folded = new Set(); view.changed = {}; view.pendingPins = []; view.migratingPins = new Set(); view.spiderFeeds = [feed]; view.listed = new Map();
    const cx = { notify() {}, stop_propagation() {} };
    let root = view.render({});
    for (const id of ['t1']) {
      const slot = all(root).find(node => node.id === `fold-slot-${id}`)!;
      expect(slot).toBeDefined();
      expect(call(slot, 'size')).toEqual([11]);
    }
    expect(all(root).find(node => node.id === 'fold-left-t9')).toBeUndefined();
    expect(all(root).find(node => node.id === 'fold-slot-t9')).toBeUndefined();
    expect(call(all(root).find(node => node.id === 'agent-pin-t1')!, 'left')).toEqual(call(all(root).find(node => node.id === 'agent-pin-t9')!, 'left'));
    const chevron = all(root).find(node => node.id === 'fold-left-t1')!;
    for (const method of ['flex', 'items_center', 'justify_center', 'flex_none']) expect(call(chevron, method)).toEqual([]);
    expect(all(root).find(node => node.id === 'finished-toggle-t9')).toBeUndefined();
    const row = all(root).find(node => node.id === 'ag-t1')!;
    const rowNodes = [row, ...row.children.flatMap(all)];
    expect(rowNodes.findIndex(node => node.id === 'fold-slot-t1')).toBeLessThan(rowNodes.findIndex(node => node.id === 'agent-pin-t1'));
    expect(call(all(root).find(node => node.id === 'sub-t2')!, 'pl')).toEqual([66]);
    expect(call(all(root).find(node => node.id === 'finished-toggle-t1')!, 'pl')).toEqual([45]);
    chevron.click!({}, cx); root = view.render({});
    expect(all(root).map(node => node.id)).not.toContain('sub-t2');
    all(root).find(node => node.id === 'fold-left-t1')!.click!({}, cx); root = view.render({});
    expect(all(root).map(node => node.id)).toContain('sub-t2');
  });

  it('puts a fixed fold slot before parent icons and a running-only pill on folded rows', async () => {
    const clones = await readFinishedMods();
    const now = Date.now(), program = { name: 'pi', icon: 'mods/pi.svg', tint: true, agent: true };
    const mains = [{ address: 't1', pane: 'p1', status: 'idle', seq: 1, program }, { address: 't9', pane: 'p9', status: 'idle', seq: 2, program }];
    const child = { address: 't2', parent: 't1', state: 'live', status: 'blocked', labels: {}, name: 'live child' };
    const feed = { sessionId: 'session-one', generation: 'generation', updatedAt: now, lifecycle: 'live', owner: { sessionId: 'session-one', name: 'planner', terminal: ownerTerminal('t1') }, ipc: null,
      runs: { rows: [{ id: 'finished', ownerSessionId: 'session-one', name: 'finished', status: 'done', viewer: null, finishedAt: now - 1000 }] } };
    const Agents = loadView(clones.agents, { agents: () => mains, terminals: () => [child], panes: () => [], focused: () => null, spaces: () => [], theme: () => palette,
      shared: () => null, setShared: () => {}, setAgentOrder: () => {}, props: () => props, layout: () => ({ id: 'sidebar', size: { px: 268 } }), run: () => {}, localStorage: { removeItem: () => {}, getItem: () => null, setItem: () => {} } });
    const view = new Agents(); view.folded = new Set(); view.changed = {}; view.pendingPins = []; view.migratingPins = new Set(); view.spiderFeeds = [feed]; view.listed = new Map();
    const cx = { notify() {}, stop_propagation() {} };
    let root = view.render({});
    for (const id of ['t1']) {
      const slot = all(root).find(node => node.id === `fold-slot-${id}`)!;
      expect(slot).toBeDefined();
      expect(call(slot, 'size')).toEqual([11]);
    }
    expect(all(root).find(node => node.id === 'fold-left-t9')).toBeUndefined();
    expect(all(root).find(node => node.id === 'fold-slot-t9')).toBeUndefined();
    expect(call(all(root).find(node => node.id === 'agent-pin-t1')!, 'left')).toEqual(call(all(root).find(node => node.id === 'agent-pin-t9')!, 'left'));
    const chevron = all(root).find(node => node.id === 'fold-left-t1')!;
    for (const method of ['flex', 'items_center', 'justify_center', 'flex_none']) expect(call(chevron, method)).toEqual([]);
    expect(all(root).find(node => node.id === 'finished-toggle-t9')).toBeUndefined();
    const row = all(root).find(node => node.id === 'ag-t1')!;
    const rowNodes = [row, ...row.children.flatMap(all)];
    expect(rowNodes.findIndex(node => node.id === 'fold-slot-t1')).toBeLessThan(rowNodes.findIndex(node => node.id === 'agent-pin-t1'));
    expect(call(all(root).find(node => node.id === 'sub-t2')!, 'pl')).toEqual([66]);
    expect(call(all(root).find(node => node.id === 'finished-toggle-t1')!, 'pl')).toEqual([45]);
    all(root).find(node => node.id === 'finished-toggle-t1')!.click!({}, cx); root = view.render({});
    expect(all(root).map(node => node.id)).toContain('sub-finished');
    all(root).find(node => node.id === 'fold-left-t1')!.click!({}, cx); root = view.render({});
    const pill = all(root).find(node => node.id === 'fold-t1')!;
    expect(pill.children).toContain('1');
    expect(call(pill, 'rounded')).toEqual([999]); expect(call(pill, 'bg')).toEqual([palette.hover]);
    const hover = element(); pill.hoverStyle!(hover);
    expect(call(data.get(hover)!, 'bg')).toEqual([palette.selected]);
    expect(call(pill, 'text_color')).toEqual([palette.blocked]); expect(call(pill, 'tooltip')).toEqual(['1 subagent']);
    expect(pill.children.flatMap(all).some(node => node.svg === 'mods/spider-agents/bot.svg' && call(node, 'size')?.[0] === 11)).toBe(true);
    expect(pill.children.flatMap(all).some(node => node.svg?.includes('chevron'))).toBe(false);
    pill.click!({}, cx); root = view.render({}); expect(all(root).map(node => node.id)).toContain('sub-t2');
  });

  it('shows pin only on icon hover and keeps the elapsed time visible', async () => {
    const clones = await readFinishedMods();
    const program = { name: 'pi', icon: 'mods/pi.svg', tint: true, agent: true }, actions: unknown[] = [], writes: string[] = [];
    const main = { address: 't1', pane: 'p1', status: 'working', seq: 1, program, pinned: false };
    const terminal = { address: 't1', parent: null, state: 'live', status: 'working', labels: {} };
    const child = { address: 't2', parent: 't1', state: 'live', status: 'working', labels: {}, name: 'child' };
    const Agents = loadView(clones.agents, { agents: () => [main], terminals: () => [terminal, child], panes: () => [], focused: () => null, spaces: () => [], theme: () => palette,
      shared: () => null, setShared: () => {}, setAgentOrder: () => {}, props: () => props, layout: () => ({ id: 'sidebar', size: { px: 268 } }), run: (...args: unknown[]) => actions.push(args),
      localStorage: { removeItem: () => {}, getItem: () => null, setItem: (_key: string, value: string) => writes.push(value) } });
    const view = new Agents(); view.folded = new Set(); view.changed = { t1: { s: 'working', at: Date.now() - 60000 } }; view.pendingPins = []; view.migratingPins = new Set(); view.spiderFeeds = []; view.listed = new Map();
    const cx = { notify() {}, stop_propagation() {} };
    let root = view.render({});
    const icon = () => all(root).find(node => node.id === 'agent-pin-t1')!;
    expect(icon()).toBeDefined();
    expect(call(icon(), 'size')).toEqual([14]); expect(texts(root)).toContain('1m');
    expect(icon().children.flatMap(all).some(node => node.svg === 'mods/spider-tabs/spider.svg')).toBe(true);
    expect(all(root).some(node => node.id === 'pin-t1')).toBe(false);
    all(root).find(node => node.id === 'ag-t1')!.hoverChange?.(true, cx); root = view.render({});
    expect(icon().children.flatMap(all).some(node => node.svg === 'mods/spider-tabs/spider.svg')).toBe(true);
    expect(texts(root)).toContain('1m');
    icon().hoverChange!(true, cx); root = view.render({});
    expect(texts(root)).toContain('1m');
    expect(icon().children.flatMap(all).some(node => node.svg === 'mods/spider-chrome/pin.svg')).toBe(true);
    expect(call(icon(), 'tooltip')).toEqual(['Pin to the top']);
    icon().click!({}, cx); expect(view.pendingPins).toEqual([]); expect(view.folded.has('t1')).toBe(false); expect(actions).toEqual([['terminal.pin', { terminal: 't1', pinned: true }]]); expect(writes).toEqual([]);
    expect(main.pinned).toBe(false); main.pinned = true;
    root = view.render({}); icon().hoverChange!(true, cx); root = view.render({});
    expect(icon().children.flatMap(all).some(node => node.svg === 'mods/spider-chrome/pin-off.svg')).toBe(true);
    expect(call(icon(), 'tooltip')).toEqual(['Unpin']);
    icon().click!({}, cx); expect(view.pendingPins).toEqual([]); expect(actions).toEqual([['terminal.pin', { terminal: 't1', pinned: true }], ['terminal.pin', { terminal: 't1', pinned: false }]]);
  });

  it('ships a small Lucide up-chevron for hiding finished rows', async () => {
    const icon = await readFile(join('packages/herdr/assets/agents/chevron-up.svg'), 'utf8').catch(() => '');
    expect(icon).toContain('stroke-width="2"');
    expect(icon).toContain('d="m18 15-6-6-6 6"');
  });

  it('centres the console chevron in the shared fixed slot and toggles commands', async () => {
    const clones = await readFinishedMods();
    const Agents = loadView(clones.agents, { props: () => props, terminals: () => [] });
    const view = new Agents(); view.listed = new Map(); view.expandedConsoles = new Set();
    const row = () => view.subRow(palette, { t: { key: 'console', kind: 'console', status: 'idle', address: 'x', name: 'console', spider: true, outcome: null, action: null }, lines: ['└'], hasChildren: true, open: view.expandedConsoles.has('console') }, null, false);
    const toggle = () => all(row()).find(node => node.id === 'console-fold-console')!;
    const cx = { notify() {}, stop_propagation() {} };
    let target = toggle();
    expect(call(target, 'size')).toEqual([11]);
    expect(call(target, 'left')).toEqual([30]);
    for (const method of ['flex', 'items_center', 'justify_center', 'flex_none']) expect(call(target, method)).toEqual([]);
    expect(call(target, 'tooltip')).toEqual(['Show commands']);
    expect(target.children.flatMap(all).some(node => node.svg === 'mods/spider-chrome/chevron-right.svg' && call(node, 'size')?.[0] === 11)).toBe(true);
    target.click!({}, cx); target = toggle();
    expect(call(target, 'tooltip')).toEqual(['Hide commands']);
    expect(target.children.flatMap(all).some(node => node.svg === 'mods/spider-chrome/chevron-down.svg')).toBe(true);
    target.click!({}, cx);
    expect(call(toggle(), 'tooltip')).toEqual(['Show commands']);
  });

  it('needs-you rows keep their amber mark with a glyph', async () => {
    const clones = await readFinishedMods();
    const Agents = loadView(clones.agents, { props: () => props, terminals: () => [] });
    const view = new Agents();
    const blocked = all(view.status(palette, { status: 'blocked' }, true));
    expect(blocked.some(node => node.children.includes('!') && call(node, 'text_color')?.[0] === palette.blocked)).toBe(true);
  });
});
