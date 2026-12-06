// SPDX-License-Identifier: MIT
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { afterEach, expect, it, vi } from 'vitest';
import { localSpaceCreateArgs, localSpaceRows, localSpaces } from '../../assets/spaces/local.js';
import { assignSpaceIdentities, spaceIconPath, threadKeylines } from '../../assets/shared/look.js';
import { loadSpacesAFiles, loadPublishedSpacesARecipe, replaySpacesARecipe, type SpacesAPatch, type SpacesAVersion } from './spaces-a-fixture.js';
import * as sidebarApi from '../../assets/spaces/sidebar.js';
import { modApi } from './strict-mod-api.mjs';
import { italicizeClone } from '../look/sharp-icons.js';

const localB = { id: 's2', index: 2, name: 'Branch B', machine: null, active: false, tabs: [], repository: '/fixture/repo' };
const localA = { id: 's1', index: 4, name: 'Branch A', machine: null, active: true, tabs: [], repository: '/fixture/repo' };
const remoteA = { id: 'r1', index: 1, name: 'Remote A', machine: 'box-1.invalid', active: false, tabs: [] };
const remoteB = { id: 'r2', index: 3, name: 'Remote B', machine: 'box-2.invalid', active: false, tabs: [] };

it('lists only local spaces at one depth in stored order', () => {
  const writes: string[] = [];
  const watch = <T extends object>(space: T): T => new Proxy(space, {
    set(_target, key) { writes.push(`set ${String(key)}`); return false; },
    defineProperty(_target, key) { writes.push(`define ${String(key)}`); return false; },
    deleteProperty(_target, key) { writes.push(`delete ${String(key)}`); return false; },
  });
  const b = watch(localB);
  const a = watch(localA);
  const spaces = Object.freeze([watch(remoteA), b, watch(remoteB), a]);

  expect(localSpaces(spaces).map(space => space.id)).toEqual(['s2', 's1']);
  const rows = localSpaceRows(spaces);
  expect(rows.map(row => row.tree)).toEqual([null, null]);
  expect(rows.map(row => row.index)).toEqual([2, 4]);
  expect(rows.map(row => row.space.id)).toEqual(['s2', 's1']);
  expect(rows[0].space).toBe(b);
  expect(rows[1].space).toBe(a);
  expect(writes).toEqual([]);
});

it('keeps local create arguments independent of remote selection', () => {
  expect(localSpaces([remoteA, remoteB])).toEqual([]);
  expect(localSpaceRows([remoteA, remoteB])).toEqual([]);
  expect(localSpaceCreateArgs()).toEqual({ machine: '' });
});

type RecordedNode = {
  id?: string; svg?: string; items: unknown[]; calls: [string, unknown[]][];
  events: Record<string, (...args: any[]) => any>;
};
const nodes = new WeakMap<object, RecordedNode>();
const elementMethods = new Set<string>(modApi.elements['gpui-kit.NativeElement']);
function element(svgPath?: string): any {
  const node: RecordedNode = { svg: svgPath, items: [], calls: [], events: {} };
  const proxy: any = new Proxy(node, { get(_target, key: string) {
    if (!elementMethods.has(key)) throw new Error(`Unknown GPUI method: ${key}`);
    if (key === 'when') return (condition: boolean, apply: (el: unknown) => unknown) => { if (condition) apply(proxy); return proxy; };
    if (key === 'child') return (item: unknown) => { node.items.push(item); return proxy; };
    if (key === 'children') return (items: unknown[]) => { node.items.push(...items); return proxy; };
    if (key === 'hover') return () => proxy;
    return (...args: unknown[]) => {
      node.calls.push([key, args]);
      if (key === 'id') node.id = args[0] as string;
      if (key.startsWith('on_')) {
        const name = key === 'on_mouse_down' || key === 'on_mouse_up' ? `${key}:${args[0]}` : key;
        node.events[name] = args[key === 'on_mouse_down' || key === 'on_mouse_up' ? 1 : 0] as (...args: any[]) => any;
      }
      return proxy;
    };
  } });
  nodes.set(proxy, node);
  return proxy;
}
function all(root: unknown): RecordedNode[] {
  if (!root || typeof root !== 'object') return [];
  const node = nodes.get(root);
  return node ? [node, ...node.items.flatMap(all)] : [];
}
// Every node drawn inside a recorded node.
function within(node: RecordedNode | undefined): RecordedNode[] {
  return node ? node.items.flatMap(all) : [];
}
function bubbleMouse(event: string, cx: { notify: () => void }, ...path: RecordedNode[]) {
  let stopped = false;
  const context = { ...cx, stop_propagation: () => { stopped = true; } };
  for (const node of path) {
    node.events[event]?.({}, context);
    if (stopped) break;
  }
  return stopped;
}
function text(root: unknown): string[] {
  return all(root).flatMap(node => node.items.filter((item): item is string => typeof item === 'string'));
}
function fragment(version: SpacesAVersion): SpacesAPatch[] {
  try { return JSON.parse(readFileSync(new URL(`../../assets/look/spaces-a-sidebar/spaces-${version}.json`, import.meta.url), 'utf8')); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
}
const viewSources = new Map<SpacesAVersion, string>();
function spacesSource(version: SpacesAVersion): string {
  const cached = viewSources.get(version);
  if (cached) return cached;
  const result = replaySpacesARecipe(version, loadSpacesAFiles(version), { spaces: fragment(version) });
  const source = result.spaces!['main.js']!;
  viewSources.set(version, source);
  return source;
}
const palette = { chrome: '#161618', foreground: '#ededed', muted: '#b8b8ba', dim: '#88888b',
  hover: '#262628', selected: '#29292a', raised: '#303031', accent: '#ededed', ansi1: '#ff5555',
  ansi2: '#50fa7b', blocked: '#ffcb6b', working: '#ededed', idle: '#88888b', done: '#88888b', unknown: '#88888b' };

function renderFixture(version: SpacesAVersion, options: { width?: number; checking?: boolean; spaces?: any[]; icons?: unknown; hidden?: string[]; published?: boolean; pathFont?: string; bodyFont?: string; italics?: boolean; zoom?: number; localMachineName?: string; machines?: { name: string | null; layout: string }[] } = {}) {
  const spaces = options.spaces ?? [
    { ...remoteA, folder: '/fixture/remote', status: null },
    { ...localB, folder: '/fixture/branch-b', status: null },
    { ...remoteB, folder: '/fixture/remote-two', status: null },
    { ...localA, folder: '/fixture/branch-a', status: null },
  ];
  const block = (id: string) => ({ id, hidden: options.hidden?.includes(id) ?? false });
  const brand = { ...block('brand'), size: { px: 46 } };
  const footer = { ...block('sidebar-footer'), size: { px: 41 } };
  const fit = { id: 'spaces', size: { px: 124 } };
  const agents = { ...block('agents'), min: 90, size: { px: 157 } as { px: number } | { weight: number } };
  const blocks = [brand, agents, footer];
  const sidebar = { id: 'sidebar', size: { px: options.width ?? 268 }, children: [
    brand, { id: 'sidebar-lists', children: [fit, agents] }, footer,
  ] };
  const stored = new Map<string, string>([['machines.folded', JSON.stringify([null, 'box-1.invalid'])]]);
  const shared = new Map<string, unknown>([['sidebar.width', 268], ['space.icons', options.icons]]);
  const commands: [string, any][] = [], hcCalls: unknown[][] = [], execCalls: unknown[][] = [], overlays: unknown[] = [], reads: string[] = [], scrolls: number[] = [];
  const italicNames: [string, string, string][] = [];
  const timers: { delay: number; callback: (cx: any) => void }[] = [], pending: ((cx: any) => Promise<void>)[] = [];
  let machineReads = 0, notifications = 0;
  const cx = {
    timer: { every: (delay: number, callback: (cx: any) => void) => timers.push({ delay, callback }) },
    spawn: (task: (cx: any) => Promise<void>) => { pending.push(task); },
    notify: () => { notifications++; }, stop_propagation: () => {},
  };
  const run = (name: string, args?: any) => {
    commands.push([name, args]);
    const block = blocks.find(item => item.id === args?.id);
    if (name === 'layout.hide' && block) block.hidden = true;
    if (name === 'layout.show' && block) block.hidden = false;
    if (name === 'layout.resize' && args?.id === 'sidebar') sidebar.size.px = args.px;
    if (name === 'layout.resize' && args?.id === 'spaces') fit.size.px = args.px;
    if (name === 'layout.resize' && args?.id === 'agents') agents.size = { weight: args.weight };
    return null;
  };
  const listMachines = () => { machineReads++; return options.machines ?? []; };
  const ports: Record<string, unknown> = {
    View: class {}, div: () => element(), h_flex: () => element(), v_flex: () => element(),
    image: () => element(), svg: (path: string) => element(path),
    Scrollbar: { vertical: () => element() }, ScrollHandle: { new: () => ({ scroll_to_item: (index: number) => scrolls.push(index) }) },
    props: () => ({ modId: 'spider-spaces', fonts: { body: options.bodyFont, paths: options.pathFont }, ...(options.localMachineName ? { localMachineName: options.localMachineName } : {}) }),
    spaces: () => spaces, panes: () => [], machines: listMachines,
    run, openOverlay: (value: unknown) => overlays.push(value), exec: async (...args: unknown[]) => { execCalls.push(args); return { code: 1, stdout: '', stderr: '' }; },
    hc: async (...args: unknown[]) => { hcCalls.push(args); return { code: 0, stdout: '{"machines":[]}', stderr: '' }; },
    theme: () => palette, shared: (key: string) => shared.get(key) ?? null, setShared: (key: string, value: unknown) => shared.set(key, value),
    watchFolder: () => Promise.resolve([]), window: () => options.checking ? null : ({ active: false, platform: 'macos' }), layout: () => sidebar,
    localStorage: { getItem: (key: string) => { reads.push(key); return stored.get(key) ?? null; }, setItem: (key: string, value: string) => stored.set(key, value) },
    checking: () => options.checking ?? false, herdr: { ...(version === '0.1.13' && !options.checking ? {} : { checking: () => options.checking ?? false }), machines: listMachines },
    settings: () => ({ zoom: options.zoom ?? 1 }),
    ...sidebarApi, localSpaces, localSpaceRows, localSpaceCreateArgs, assignSpaceIdentities, spaceIconPath, threadKeylines,
    SpiderItalicTextView: {}, italicName: (_view: unknown, id: string, name: string, color: string) => { italicNames.push([id, name, color]); return element().child(name); },
  };
  const recipe = options.published ? loadPublishedSpacesARecipe(version) : null;
  const published = recipe ? replaySpacesARecipe(version, loadSpacesAFiles(version), recipe.aFragments, recipe) : null;
  const original = published ? published.spaces!['main.js']! : spacesSource(version);
  const source = options.italics ? italicizeClone(original, 'spaces') : original;
  // Like the app, a Herdr name the module doesn't import by name is not defined; only the namespace import reaches it.
  const imported = new Set([...source.matchAll(/import \{([^}]*)\} from "herdr";/g)].flatMap(match => match[1].split(',')).map(name => name.trim()).filter(Boolean));
  for (const name of ['props', 'spaces', 'machines', 'panes', 'run', 'openOverlay', 'exec', 'hc', 'theme', 'shared', 'setShared', 'watchFolder', 'window', 'layout', 'settings', 'checking']) {
    if (!imported.has(name)) ports[name] = () => { throw new ReferenceError(`${name} is not defined`); };
  }
  const code = source.replace(/^(?:(?:\/\* spider-look:[a-z0-9-]+ \*\/)\s*)*import [^\n]+$/gm, '')
    .replace('export default class ', 'class ').replaceAll('export function ', 'function ');
  const View = new Function('ports', `const { ${Object.keys(ports).join(', ')} } = ports; ${code}; return Spaces;`)(ports);
  const view = new View();
  view.init({}, cx);
  return {
    view, spaces, blocks, sidebar, stored, commands, agents, hcCalls, execCalls, overlays, reads, scrolls, timers, cx, italicNames,
    menuSource: published?.menu?.['main.js'],
    machineReads: () => machineReads, notifications: () => notifications,
    flush: async () => { while (pending.length) await pending.shift()!(cx); },
  };
}

it('renders transformed space names with their theme color and keeps them clickable', () => {
  for (const version of ['0.1.13', '0.1.16', '0.1.18'] as const) {
    const fixture = renderFixture(version, { published: true, italics: true, spaces: [localA, localB] });
    const root = fixture.view.render();
    expect.soft(fixture.italicNames).toEqual([['space-s1', 'Branch A', palette.foreground], ['space-s2', 'Branch B', palette.foreground]]);
    const item = all(root).find(node => node.id === 'space-s2')!;
    item.events['on_mouse_down:left']({}, fixture.cx);
    item.events['on_mouse_up:left']({}, fixture.cx);
    expect.soft(fixture.commands).toContainEqual(['space.select', { id: 's2' }]);
  }
});

it('0.1.16: uses the configured path font for space names and falls back when absent', () => {
  for (const [pathFont, expected] of [['Fixture Paths', 'Fixture Paths'], [undefined, 'CaskaydiaCove Nerd Font']] as const) {
    const fixture = renderFixture('0.1.16', { published: true, pathFont, spaces: [localA] });
    const name = all(fixture.view.render()).find(node => node.items.includes('Branch A'))!;
    expect(name.calls.find(([method]) => method === 'font_family')?.[1]).toEqual([expected]);
  }
});

for (const version of ['0.1.13', '0.1.16'] as const) {
  it(`${version}: shows branches and counts without a repository name`, () => {
    const fixture = renderFixture(version, { spaces: [
      { ...localA, name: 'harness', folder: '/fixture/main', status: null },
      { ...localB, name: 'work', folder: '/fixture/spike', status: null },
    ] });
    const main = { name: 'spider', repo: 'spider', branch: 'main', linked: false, ahead: 0, behind: 0 };
    fixture.view.git[JSON.stringify([null, '/fixture/main'])] = main;
    fixture.view.git[JSON.stringify([null, '/fixture/spike'])] = { ...main, branch: 'spike', ahead: 2, behind: 1 };
    for (const branch of ['main', 'master', 'harness']) {
      main.branch = branch;
      const root = fixture.view.render();
      const harness = all(root).find(node => node.id === 'space-s1')!;
      const spike = all(root).find(node => node.id === 'space-s2')!;
      expect(harness.items.flatMap(all).flatMap(node => node.items).filter(item => typeof item === 'string')).toEqual(['harness']);
      expect(spike.items.flatMap(all).flatMap(node => node.items).filter(item => typeof item === 'string')).toEqual(expect.arrayContaining(['work', 'spike', '↑2', '↓1']));
      expect(text(root)).not.toContain('spider');
    }
  });

  it(`${version}: uses overflow-only scrollbars and 14 pixel shapes in wide and narrow lists`, () => {
    for (const width of [268, 76]) {
      const fixture = renderFixture(version, { width });
      const rendered = all(fixture.view.render());
      const shapes = rendered.filter(node => node.svg?.startsWith('mods/spider-agents/space-'));
      expect(shapes.map(node => node.calls.find(([name]) => name === 'size')?.[1])).toEqual([[14], [14], [14], [14]]);
      expect(rendered.filter(node => node.calls.some(([name]) => name === 'mode')).map(node => node.calls.find(([name]) => name === 'mode')?.[1])).toEqual([['scrolling']]);
      expect(rendered.some(node => node.calls.some(([name]) => name === 'overflow_y_scrollbar'))).toBe(false);
      if (version === '0.1.16' && width === 268) {
        expect(rendered.find(node => node.id === 'spaces-list')?.calls.some(([name]) => name === 'track_scroll')).toBe(true);
      }
    }
  });

  it(`${version}: renders local shapes in stored order, then other machines' spaces, without machine activity or automatic moves`, async () => {
    const fixture = renderFixture(version);
    await fixture.flush();
    fixture.view.git[JSON.stringify([null, '/fixture/branch-b'])] = { name: 'repo', repo: 'same-repo', branch: 'topic', linked: true, ahead: 2, behind: 1 };
    fixture.view.git[JSON.stringify([null, '/fixture/branch-a'])] = { name: 'repo', repo: 'same-repo', branch: 'main', linked: false, ahead: 0, behind: 0 };
    const root = fixture.view.render();
    const rendered = all(root);
    expect(rendered.filter(node => /^space-(?:s|r)\d+$/.test(node.id ?? '')).map(node => node.id)).toEqual(['space-s2', 'space-s1', 'space-r1', 'space-r2']);
    expect(rendered.filter(node => node.svg?.startsWith('mods/spider-agents/space-')).map(node => node.svg).slice(0, 2)).toEqual([
      'mods/spider-agents/space-triangle.svg', 'mods/spider-agents/space-octagon.svg',
    ]);
    expect(rendered.some(node => node.id?.startsWith('spaces-machine-'))).toBe(false);
    expect(rendered.filter(node => node.id?.startsWith('space-machine-')).map(node => node.items)).toEqual([['box-1.invalid'], ['box-2.invalid']]);
    expect(text(root)).toContain('topic');
    expect(text(root)).not.toContain('repo');
    expect(rendered.some(node => node.id?.startsWith('machine-'))).toBe(false);
    expect(fixture.commands.filter(([name]) => name === 'space.move' || name.startsWith('machine.'))).toEqual([]);
    expect(fixture.hcCalls).toEqual([]);
    expect(fixture.machineReads()).toBe(0);
    expect(fixture.reads).not.toContain('machines.folded');
    expect(fixture.reads).not.toContain('machines.reconnecting');
    expect(fixture.timers.map(timer => timer.delay)).not.toContain(15000);
    const ahead = rendered.find(node => node.items.includes('↑2'))!;
    expect(ahead.calls.find(([name]) => name === 'text_color')?.[1]).toEqual([palette.dim]);
  });

  it(`${version}: migrates old collapsed chrome without changing intentional hides or machine folds`, () => {
    const fixture = renderFixture(version, { width: 44, hidden: ['brand', 'agents', 'sidebar-footer'] });
    fixture.stored.set('spider.sidebar.rail', JSON.stringify({ folded: true, userHidden: ['sidebar-footer'] }));
    fixture.view.render();
    expect.soft(fixture.blocks.map(block => block.hidden)).toEqual([false, true, true]);
    fixture.sidebar.size.px = 268;
    fixture.view.render();
    expect.soft(fixture.blocks.map(block => block.hidden)).toEqual([false, false, true]);
    expect(fixture.reads).not.toContain('machines.folded');
  });

  it(`${version}: creates a local space after remote focus and lists the remote space with its machine`, () => {
    const fixture = renderFixture(version, { spaces: [{ ...remoteA, active: true, folder: '/fixture/remote', status: null }] });
    const root = fixture.view.render();
    expect(text(root)).toEqual(['Remote A', 'box-1.invalid', 'New space']);
    expect(all(root).some(node => node.id === 'space-r1')).toBe(true);
    all(root).find(node => node.id === 'space-new')!.events.on_click({}, fixture.cx);
    expect(fixture.commands).toContainEqual(['space.new', { machine: '' }]);
  });

  it(`${version}: drags the correct local ID to the target global index with interleaved remote spaces`, () => {
    const fonts = { body: 'Fixture Body', paths: 'Fixture Paths' };
    const fixture = renderFixture(version, { bodyFont: fonts.body, pathFont: fonts.paths });
    const root = fixture.view.render();
    const source = all(root).find(node => node.id === 'space-s2')!;
    const target = all(root).find(node => node.id === 'space-s1')!;
    source.events['on_mouse_down:left']({}, fixture.cx);
    target.events.on_mouse_move({}, fixture.cx);
    target.events['on_mouse_up:left']({}, fixture.cx);
    expect(fixture.commands.filter(([name]) => name === 'space.move')).toEqual([['space.move', { id: 's2', index: 4 }]]);
    target.events['on_mouse_down:right']({}, fixture.cx);
    expect(fixture.overlays).toContainEqual({ mod: 'spider-menu', kind: 'popup', width: 200, height: 260, props: { tab: 'space', target: { id: 's1' }, fonts } });
  });

  it(`${version}: uses the target's native index instead of its array offset`, () => {
    const fixture = renderFixture(version);
    fixture.spaces[3].index = 9;
    const root = fixture.view.render();
    const source = all(root).find(node => node.id === 'space-s2')!;
    const target = all(root).find(node => node.id === 'space-s1')!;
    source.events['on_mouse_down:left']({}, fixture.cx);
    target.events.on_mouse_move({}, fixture.cx);
    target.events['on_mouse_up:left']({}, fixture.cx);
    expect(fixture.commands.filter(([name]) => name === 'space.move')).toEqual([['space.move', { id: 's2', index: 9 }]]);
  });

  it(`${version}: refuses a drag when its source becomes remote before release`, () => {
    const fixture = renderFixture(version);
    const root = fixture.view.render();
    const source = all(root).find(node => node.id === 'space-s2')!;
    const target = all(root).find(node => node.id === 'space-s1')!;
    source.events['on_mouse_down:left']({}, fixture.cx);
    target.events.on_mouse_move({}, fixture.cx);
    fixture.spaces[1].machine = 'box-1.invalid';
    target.events['on_mouse_up:left']({}, fixture.cx);
    expect(fixture.commands.filter(([name]) => name === 'space.move')).toEqual([]);
  });

  it(`${version}: does not schedule side effects while the app checks the mod`, async () => {
    const fixture = renderFixture(version, { checking: true });
    await fixture.flush();
    expect(fixture.timers).toEqual([]);
    expect(fixture.hcCalls).toEqual([]);
    expect(fixture.commands).toEqual([]);
  });

  it(`${version}: announces newly added local spaces without polling machines`, () => {
    const fixture = renderFixture(version);
    fixture.spaces.push({ id: 's3', index: 5, name: 'New', machine: null, folder: '', active: false, tabs: [], status: null });
    fixture.timers.find(timer => timer.delay === 250)!.callback(fixture.cx);
    expect(fixture.notifications()).toBeGreaterThan(0);
    expect(all(fixture.view.render()).some(node => node.id === 'space-s3')).toBe(true);
    expect(fixture.machineReads()).toBe(0);
  });

  it(`${version}: refreshes git only for local spaces`, async () => {
    const fixture = renderFixture(version);
    fixture.timers.find(timer => timer.delay === 250)!.callback(fixture.cx);
    await fixture.flush();
    expect(fixture.execCalls.length).toBeGreaterThan(0);
    expect(fixture.execCalls.map(call => (call[2] as { on: string | null }).on)).toEqual(fixture.execCalls.map(() => null));
    expect(fixture.hcCalls).toEqual([]);
  });

  it(`${version}: replays the actual fragment, checks syntax, and repeats byte-identically`, () => {
    const patches = fragment(version);
    expect(patches.length).toBeGreaterThan(0);
    const files = loadSpacesAFiles(version);
    const output = replaySpacesARecipe(version, files, { spaces: patches });
    expect(replaySpacesARecipe(version, output, { spaces: patches })).toEqual(output);
    const checked = spawnSync(process.execPath, ['--check', '--input-type=module'], { input: output.spaces!['main.js'], encoding: 'utf8' });
    expect(checked.status, checked.stderr).toBe(0);
  });
}

function style(node: RecordedNode, name: string) {
  return node.calls.find(([key]) => key === name)?.[1];
}

afterEach(() => vi.unstubAllGlobals());

it.each(['0.1.13', '0.1.16', '0.1.18'] as const)('%s keeps 30 pt rows and 22 pt icon centers on collapse', (version) => {
  const fixture = renderFixture(version, { published: true, spaces: [localA, localB, remoteA] });
  for (const width of [268, 44]) {
    fixture.sidebar.size.px = width;
    const root = fixture.view.render();
    const rows = all(root).filter(node => /^space-(?:s\d|r\d|new)$/.test(node.id ?? ''));
    expect.soft(rows.map(row => row.id)).toEqual(['space-s1', 'space-s2', 'space-r1', 'space-new']);
    for (const row of rows) {
      expect.soft(style(row, 'h')).toEqual([30]);
      expect.soft(row.calls.some(([name]) => name.startsWith('rounded'))).toBe(false);
      const slot = row.id === 'space-new' || row.id === 'space-r1' || width === 268 ? row.items.flatMap(all).find(node => style(node, 'w')?.[0] === 44) : row;
      expect.soft(slot && style(slot, 'w')).toEqual([44]);
      expect.soft(slot && style(slot, 'justify_center')).toEqual([]);
      if (width === 44) {
        expect.soft(style(row, 'pr'), `${row.id} pr when collapsed`).toBeUndefined();
        expect.soft(style(row, 'pl'), `${row.id} pl when collapsed`).toBeUndefined();
      }
    }
    expect.soft(style(all(root)[0]!, 'border_b')).toEqual([1]);
    expect.soft(style(all(root)[0]!, 'border_color')).toEqual(['#58585b']);
    expect.soft(text(root)).not.toContain('Spaces');
    const add = rows.find(row => row.id === 'space-new');
    expect.soft(style(add!, 'tooltip')).toEqual(['New space']);
    expect.soft(text(root).includes('New space')).toBe(width === 268);
    add!.events.on_click({}, fixture.cx);
    expect(fixture.commands.at(-1)).toEqual(['space.new', { machine: '' }]);
    add!.events.on_key_down({ keystroke: { key: 'enter' } }, fixture.cx);
    expect(fixture.commands.slice(-2)).toEqual(Array(2).fill(['space.new', { machine: '' }]));
  }
  expect(fixture.blocks.map(block => block.hidden)).toEqual([false, true, false]);
});

it('fits actual rows once, caps overflow at the viewport, and clears only a stale Agents pixel span', () => {
  let height = 320;
  vi.stubGlobal('window', { viewport_size: () => ({ height, width: 920 }) });
  const fixture = renderFixture('0.1.18', { published: true, spaces: [{ ...localA }, { ...localB }] });
  const sizes = () => fixture.commands.filter(([name]) => name === 'layout.resize').map(([, args]) => args);
  fixture.view.render();
  fixture.view.render();
  expect.soft(sizes()).toEqual([{ id: 'agents', weight: 1 }, { id: 'spaces', px: 103 }]);
  fixture.spaces.push({ ...localA, id: 's3', active: false, index: 7 });
  fixture.view.render();
  expect.soft(sizes().at(-1)).toEqual({ id: 'spaces', px: 133 });
  fixture.spaces.push(...Array.from({ length: 10 }, (_, index) => ({ ...localA, id: `extra-${index}`, active: false, index: index + 10 })));
  const overflow = fixture.view.render();
  expect.soft(all(overflow).some(node => style(node, 'overflow_y_scroll'))).toBe(true);
  expect.soft(sizes().at(-1)).toEqual({ id: 'spaces', px: 143 });
  fixture.spaces.pop();
  fixture.sidebar.size.px = 44;
  fixture.view.render();
  expect.soft(sizes()).toHaveLength(4);
  height = 300;
  fixture.view.render();
  expect.soft(sizes().at(-1)).toEqual({ id: 'spaces', px: 123 });
  fixture.spaces.splice(0);
  fixture.view.render();
  expect(sizes().at(-1)).toEqual({ id: 'spaces', px: 43 });
});

it('preserves the Agents minimum when Herdr zooms both cells and layout spans', () => {
  vi.stubGlobal('window', { viewport_size: () => ({ height: 640, width: 1400 }) });
  const spaces = Array.from({ length: 10 }, (_, index) => ({ ...localA, id: `extra-${index}`, index }));
  const fixture = renderFixture('0.1.18', { published: true, zoom: 2, spaces });
  fixture.view.render();
  expect(fixture.commands).toContainEqual(['layout.resize', { id: 'spaces', px: 143 }]);
});

it('shares the 44 pt brand and Settings icon slots and keeps the footer rule in both widths', () => {
  const recipe = loadPublishedSpacesARecipe('0.1.18');
  const files = replaySpacesARecipe('0.1.18', loadSpacesAFiles('0.1.18'), recipe.aFragments, recipe);
  const source = files['workspace-chrome']!['main.js']!.replace(/^(?:(?:\/\* spider-look:[a-z0-9-]+ \*\/)\s*)*import [^\n]+$/gm, '').replace('export default class ', 'class ');
  let footer = false;
  const sidebar = { id: 'sidebar', size: { px: 268 } };
  const commands: unknown[][] = [];
  const ports = {
    View: class {}, div: () => element(), h_flex: () => element(), v_flex: () => element(), svg: element, image: element,
    theme: () => palette, props: () => ({ footer }), layout: () => sidebar,
    updates: () => ({ app: { ready: false } }), shared: () => 268, setShared: () => {},
    run: (...args: unknown[]) => commands.push(args),
  };
  const Chrome = new Function('ports', `const { ${Object.keys(ports).join(', ')} } = ports; ${source}; return WorkspaceChrome;`)(ports);
  for (const width of [268, 44]) {
    sidebar.size.px = width;
    footer = false;
    const brand = all(new Chrome().render());
    const markSlot = brand.find(node => style(node, 'w')?.[0] === 44 && node.items.flatMap(all).some(child => child.svg?.endsWith('/spider-mark.svg')));
    expect.soft(markSlot && style(markSlot, 'justify_center')).toEqual([]);
    expect.soft(brand.some(node => node.svg?.endsWith('/spider-wordmark.svg'))).toBe(width === 268);
    const toggle = brand.find(node => node.id === 'sidebar-toggle');
    expect.soft(toggle?.calls.some(([name]) => name.startsWith('rounded'))).toBe(false);
    toggle!.events.on_click();
    expect.soft(commands.at(-1)).toEqual(['layout.resize', { id: 'sidebar', px: width === 44 ? 268 : 44 }]);
    footer = true;
    const foot = all(new Chrome().render());
    expect.soft(style(foot[0]!, 'border_t')).toEqual([1]);
    expect.soft(style(foot[0]!, 'border_color')).toEqual(['#58585b']);
    const settings = foot.find(node => node.id === 'settings')!;
    const slot = settings.items.flatMap(all).find(node => style(node, 'w')?.[0] === 44);
    expect.soft(slot && style(slot, 'justify_center')).toEqual([]);
    expect.soft(settings.calls.some(([name]) => name.startsWith('rounded'))).toBe(false);
    settings.events.on_click();
    expect(commands.at(-1)).toEqual(['app.settings']);
  }
});

it('0.1.16: cancels an obsolete local git watch when its space disappears', () => {
  const fixture = renderFixture('0.1.16');
  const gitKey = JSON.stringify([null, '/fixture/gone']);
  const repo = '/fixture/repo';
  const cancelled: string[] = [];
  fixture.view.git[gitKey] = { repo: JSON.stringify([null, repo]) };
  fixture.view.watching.set(repo, { cancel: () => cancelled.push(repo) });
  fixture.view.due(10000, [], []);
  expect(cancelled).toEqual(['/fixture/repo']);
  expect(fixture.view.watching.has(repo)).toBe(false);
  expect(fixture.view.git[gitKey]).toBeUndefined();
});

it('0.1.16: scrolls to the active row, local rows first, then other machines\' rows', () => {
  const fixture = renderFixture('0.1.16');
  fixture.view.render();
  expect(fixture.scrolls).toEqual([1]);
  fixture.spaces[0].active = true;
  fixture.spaces[3].active = false;
  fixture.view.render();
  expect(fixture.scrolls).toEqual([1, 2]);
});

it.each(['0.1.13', '0.1.16', '0.1.18'] as const)('%s shows other machines\' spaces with select on left-click and space menu on right-click', version => {
  for (const width of [268, 76]) {
    const fixture = renderFixture(version, { width });
    const rendered = all(fixture.view.render());
    const row = rendered.find(node => node.id === 'space-r1')!;
    const pill = within(row).find(node => node.id === 'space-machine-box-1.invalid');
    expect(rendered.some(node => node.id?.startsWith('spaces-machine-'))).toBe(false);
    expect(Object.keys(row.events).sort()).toEqual(['on_click', 'on_mouse_down:right']);
    expect(pill ? Object.keys(pill.events) : null).toEqual(width === 268 ? [] : null);
    row.events.on_click({}, fixture.cx);
    expect(fixture.commands).toContainEqual(['space.select', { id: 'r1' }]);
    expect(fixture.commands.filter(([name]) => name === 'space.move')).toEqual([]);
    expect(fixture.overlays).toEqual([]);
    row.events['on_mouse_down:right']({}, fixture.cx);
    expect(fixture.overlays).toEqual([expect.objectContaining({ mod: 'spider-menu', props: expect.objectContaining({ tab: 'space', target: { id: 'r1' } }) })]);
    expect(row.calls.find(([name]) => name === 'tooltip')?.[1]).toEqual(['Remote A on box-1.invalid']);
    expect(rendered.some(node => node.items.includes('Remote A'))).toBe(width === 268);
  }
});

it.each(['0.1.13', '0.1.16', '0.1.18'] as const)('%s opens the icon picker without selecting or dragging an expanded space', version => {
  const fonts = { body: 'Fixture Body', paths: 'Fixture Paths' };
  const fixture = renderFixture(version, { published: true, spaces: [localA, remoteA, localB], bodyFont: fonts.body, pathFont: fonts.paths,
    icons: { s1: 'rocket', r1: 'database', s2: '../unknown' } });
  const rendered = all(fixture.view.render());
  const list = rendered.find(node => node.id === 'spaces-list')!;
  const paths = (row: RecordedNode) => within(row).flatMap(node => node.svg ?? []);
  for (const [space, expectedIcon] of [[localA, 'rocket'], [remoteA, 'database']] as const) {
    const row = rendered.find(node => node.id === `space-${space.id}`)!;
    const slot = within(row).find(node => node.id === `space-icon-${space.id}`);
    expect(slot).toBeDefined();
    expect(style(slot!, 'tooltip')).toEqual(['Change icon']);
    expect(paths(slot!)).toEqual([`mods/spider-space-icons/icons/${expectedIcon}.svg`]);
    for (const event of ['on_mouse_down:left', 'on_mouse_up:left', 'on_click']) {
      const stopped = bubbleMouse(event, fixture.cx, slot!, row, list);
      expect(stopped, `${space.id} ${event}`).toBe(event !== 'on_mouse_up:left');
      expect(fixture.view.pressed).toBeNull();
    }
  }
  const identities = assignSpaceIdentities(fixture.spaces);
  expect(paths(rendered.find(node => node.id === 'space-s2')!)).toContain(`mods/spider-agents/space-${identities.get('s2')!.shape}.svg`);
  expect(fixture.overlays).toEqual([localA, remoteA].map(space => ({ mod: 'spider-space-icons', kind: 'popup', width: 344, height: 396, frame: 'none',
    props: { spaceId: space.id, spaceName: space.name, fallbackShape: identities.get(space.id)!.shape, fonts } })));
  rendered.find(node => node.id === 'space-s1')!.events['on_mouse_down:right']({}, fixture.cx);
  expect(fixture.overlays.at(-1)).toMatchObject({ mod: 'spider-menu', props: { tab: 'space', target: { id: 's1' }, fonts } });
  expect(fixture.commands.filter(([command]) => command === 'space.move' || command === 'space.select')).toEqual([]);
});

it.each(['0.1.13', '0.1.16', '0.1.18'] as const)('%s completes a space drag released over the target icon slot', version => {
  const fixture = renderFixture(version, { published: true });
  const rendered = all(fixture.view.render());
  const source = rendered.find(node => node.id === 'space-s2')!;
  const target = rendered.find(node => node.id === 'space-s1')!;
  const slot = within(target).find(node => node.id === 'space-icon-s1')!;
  const list = rendered.find(node => node.id === 'spaces-list')!;
  source.events['on_mouse_down:left']({}, fixture.cx);
  target.events.on_mouse_move({}, fixture.cx);
  expect(fixture.view.pressed).toBe('s2');
  expect.soft(slot.events['on_mouse_up:left']).toBeUndefined();
  bubbleMouse('on_mouse_up:left', fixture.cx, slot, target, list);
  expect.soft(fixture.commands.filter(([name]) => name === 'space.move' || name === 'space.select')).toEqual([['space.move', { id: 's2', index: 4 }]]);
  expect(fixture.view.pressed).toBeNull();
  expect(fixture.overlays).toEqual([]);
});

it.each(['0.1.13', '0.1.16', '0.1.18'] as const)('%s opens Change icon from the local space context menu', async version => {
  const fonts = { body: 'Fixture Body', paths: 'Fixture Paths' };
  const fixture = renderFixture(version, { published: true, bodyFont: fonts.body, pathFont: fonts.paths });
  const row = all(fixture.view.render()).find(node => node.id === 'space-s1')!;
  row.events['on_mouse_down:right']({}, fixture.cx);
  const request = fixture.overlays[0] as { mod: string; props: Record<string, unknown> };
  expect(request).toMatchObject({ mod: 'spider-menu', kind: 'popup', width: 200, height: 260 });

  const closed: string[] = [];
  const ports = {
    View: class {}, div: () => element(), v_flex: () => element(), h_flex: () => element(), svg: element,
    props: () => ({ ...request.props, overlay: 'menu-1' }), spaces: () => fixture.spaces, panes: () => [], keys: () => [],
    theme: () => ({ ...palette, popover: palette.chrome, border: '#58585b' }),
    exec: async (_command: string, args: string[]) => ({ code: 0, stdout: args.includes('--show-toplevel') ? '/fixture/branch-a' : '/fixture/repo/.git' }),
    closeOverlay: (id: string) => closed.push(id), openOverlay: (details: unknown) => fixture.overlays.push(details),
  };
  const code = fixture.menuSource!.replace(/\/\* spider-look:[a-z0-9-]+ \*\//g, '').replace(/^import .*;\s*$/gm, '').replace('export default class ', 'class ');
  const Menu = new Function('ports', `const { ${Object.keys(ports).join(', ')} } = ports; ${code}; return Menu;`)(ports);
  const menu = new Menu();
  menu.init({}, { ...fixture.cx, focus_handle: () => ({ focus() {} }) });
  await fixture.flush();
  const rows = all(menu.render(fixture.cx)).filter(node => node.id?.startsWith('mi-'));
  const labels = rows.map(item => within(item).flatMap(node => node.items).find(value => typeof value === 'string'));
  expect(labels).toEqual(['Rename', 'Change icon', 'New worktree', 'Open worktree', 'Remove worktree', 'Close']);
  expect(rows.map(row => style(row, 'rounded'))).toEqual(Array(6).fill([0]));
  rows[1]!.events.on_click({}, fixture.cx);
  expect(closed).toEqual(['menu-1']);
  expect(fixture.overlays.slice(1)).toEqual([{ mod: 'spider-space-icons', kind: 'popup', width: 344, height: 396, frame: 'none',
    props: { spaceId: 's1', spaceName: 'Branch A', fonts } }]);
});

it.each(['0.1.13', '0.1.16', '0.1.18'] as const)('%s draws custom icons in the collapsed rail and selects with one click', version => {
  const fixture = renderFixture(version, { width: 44, published: true, spaces: [localA, remoteA], icons: { s1: 'rocket', r1: 'database' } });
  const rendered = all(fixture.view.render());
  for (const [space, icon] of [[localA, 'rocket'], [remoteA, 'database']] as const) {
    const row = rendered.find(node => node.id === `space-${space.id}`)!;
    expect(within(row).some(node => node.id === `space-icon-${space.id}`)).toBe(false);
    expect(within(row).some(node => node.svg === `mods/spider-space-icons/icons/${icon}.svg`)).toBe(true);
    row.events.on_click({}, fixture.cx);
  }
  expect(fixture.commands.filter(([command]) => command === 'space.select')).toEqual([['space.select', { id: 's1' }], ['space.select', { id: 'r1' }]]);
  expect(fixture.overlays).toEqual([]);
});

it.each(['0.1.13', '0.1.16', '0.1.18'] as const)('%s names this computer in a pill on each local row when its name is known', version => {
  const named = all(renderFixture(version, { localMachineName: 'home.invalid' }).view.render());
  for (const id of ['space-s1', 'space-s2']) {
    const pill = within(named.find(node => node.id === id)).find(node => node.id === 'space-machine-home.invalid');
    expect(pill?.items).toEqual(['home.invalid']);
    expect(pill?.calls.find(([name]) => name === 'bg')?.[1]).toEqual(['#ffffff14']);
    expect(pill?.calls.find(([name]) => name === 'rounded')?.[1]).toEqual([0]);
  }
  const unnamed = all(renderFixture(version).view.render());
  expect(within(unnamed.find(node => node.id === 'space-s1')).some(node => node.id?.startsWith('space-machine-'))).toBe(false);
  expect(within(unnamed.find(node => node.id === 'space-s1')).length).toBeGreaterThan(0);
});

it.each(['0.1.13', '0.1.16', '0.1.18'] as const)('%s asks which machine for a new space only when another machine is connected', version => {
  const machines = [{ name: null, layout: 'ready' }, { name: 'box-1.invalid', layout: 'ready' }, { name: 'box-2.invalid', layout: 'unavailable' }, { name: 'box-3.invalid', layout: 'loading' }];
  const asked = renderFixture(version, { localMachineName: 'home.invalid', machines });
  const root = asked.view.render();
  expect(asked.machineReads()).toBe(0);
  all(root).find(node => node.id === 'space-new')!.events.on_click({}, asked.cx);
  expect(asked.commands.filter(([name]) => name === 'space.new')).toEqual([]);
  expect(asked.overlays).toEqual([{ mod: 'spider-menu', kind: 'popup', width: 220, height: 134, props: { tab: 'new-space', machines: [
    { name: null, label: 'home.invalid', note: 'This computer', ready: true },
    { name: 'box-1.invalid', label: 'box-1.invalid', note: null, ready: true },
    { name: 'box-2.invalid', label: 'box-2.invalid', note: 'Unreachable', ready: false },
    { name: 'box-3.invalid', label: 'box-3.invalid', note: 'Loading', ready: false },
  ] } }]);
  // With no other machine connected, New space makes the space here at once, as before.
  const alone = renderFixture(version, { machines: [machines[0], machines[2]] });
  all(alone.view.render()).find(node => node.id === 'space-new')!.events.on_click({}, alone.cx);
  expect(alone.commands).toContainEqual(['space.new', { machine: '' }]);
  expect(alone.overlays).toEqual([]);
});

it('italicizes other machines\' space names in the installed clone', () => {
  for (const version of ['0.1.13', '0.1.16', '0.1.18'] as const) {
    const fixture = renderFixture(version, { published: true, italics: true, spaces: [localA, remoteA] });
    fixture.view.render();
    expect.soft(fixture.italicNames).toEqual([['space-s1', 'Branch A', palette.foreground], ['space-r1', 'Remote A', palette.foreground]]);
  }
});
