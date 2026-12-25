// SPDX-License-Identifier: MIT
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { execFile, spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { createSnapshots } from '../feed/reader.js';
import { buildFeedReaderArtifact } from './feed-reader-artifact.js';
import { expect, it, onTestFinished, vi } from 'vitest';
import * as children from '../../assets/agents/children.js';
import * as quickExit from '../../assets/agents/quick-exit.js';
import emptyRunName from './fixtures/empty-run-name.json' with { type: 'json' };
import * as look from '../../assets/shared/look.js';
import * as feed from '../../assets/shared/feed.js';
import { describeOpenFailure } from '../../assets/shared/open-failure.js';
import * as navigation from '../../assets/shared/navigation.js';
import { projectPanePresentations } from '../../assets/shared/presentations.js';
import * as paneServiceState from '../../assets/shared/pane-service-state.js';
import * as moves from '../../assets/agents/move.js';
// @ts-expect-error Herdr loads this asset directly; it has no TypeScript declaration.
import { createMoveDisplays, movePopupBounds, selectMoveRows } from '../../assets/shared/move-progress.js';
import * as grouping from '../../assets/agents/grouping.js';
import * as connections from '../../assets/agents/connections.js';
import * as consoleGroups from '../../assets/agents/console-groups.js';
import { HerdrLabelContract, type CoreId, type HcClient } from '../contracts.js';
import { createPaneService } from '../panes/service.js';
import { parseMachineChoice, parsePaneInventoryPage } from '../panes/codec.js';
import type { PlacementState } from '../panes/types.js';
import { modApi } from './strict-mod-api.mjs';
import { italicName } from '../../assets/shared/italic.js';
import * as sound from '../../assets/mods/spider-panel/sound.js';
type SpacesAVersion = '0.1.21';

interface Node {
  id?: string; svg?: string; children: unknown[]; calls: [string, unknown[]][];
  events: Record<string, (...args: any[]) => any>;
}
const recorded = new WeakMap<object, Node>();
const methods = new Set<string>(modApi.elements['gpui-kit.NativeElement']);
const textViewMethods = new Set<string>(modApi.elements['gpui-base.TextViewElement']);
function element(svgPath?: string, allowed = methods): any {
  const node: Node = { svg: svgPath, children: [], calls: [], events: {} };
  const proxy: any = new Proxy(node, { get(target, key: string | symbol) {
    if (typeof key === 'symbol') return Reflect.get(target, key);
    if (!allowed.has(key)) throw new Error(`Unknown GPUI method: ${key}`);
    if (key === 'when') return (on: boolean, fn: (element: any) => unknown) => { if (on) fn(proxy); return proxy; };
    const add = (value: unknown) => {
      if (!recorded.has(value as object) && !['string', 'number', 'boolean'].includes(typeof value)) throw new TypeError('Invalid GPUI child');
      node.children.push(value);
    };
    if (key === 'child') return (value: unknown) => { add(value); return proxy; };
    if (key === 'children') return (values: unknown[]) => { values.forEach(add); return proxy; };
    if (key === 'hover') return (fn: (style: any) => unknown) => { node.events.hover = fn; return proxy; };
    return (...args: unknown[]) => {
      node.calls.push([key, args]);
      if (key === 'id') node.id = args[0] as string;
      if (key.startsWith('on_')) {
        const name = key === 'on_mouse_down' || key === 'on_mouse_up' ? `${key}:${args[0]}` : key;
        node.events[name] = args.at(-1) as Node['events'][string];
      }
      return proxy;
    };
  } });
  recorded.set(proxy, node);
  return proxy;
}
function all(root: unknown): Node[] {
  const node = recorded.get(root as object);
  return node ? [node, ...node.children.flatMap(all)] : [];
}
const texts = (root: unknown): string[] => all(root).flatMap(node => node.children.filter((value): value is string => typeof value === 'string'));
const call = (node: Node, name: string) => node.calls.find(([key]) => key === name)?.[1];
const byId = (root: unknown, id: string): Node | undefined => all(root).find(node => node.id === id);
function svgColumn(row: Node, path: string): { x: number; size: unknown[] | undefined } {
  let x = Number(call(row, 'pl')?.[0] ?? 0);
  const gap = Number(call(row, 'gap')?.[0] ?? 0);
  for (const child of row.children) {
    const node = recorded.get(child as object);
    if (!node) continue;
    const icon = all(child).find(item => item.svg === path);
    const absolute = call(node, 'absolute') !== undefined;
    if (icon) return { x: absolute ? Number(call(node, 'left')?.[0]) : x, size: call(icon, 'size') };
    if (!absolute) x += Number(call(node, 'size')?.[0] ?? 0) + gap;
  }
  throw new Error(`Missing ${path} in row ${row.id}`);
}
const palette = { chrome: '#161618', foreground: '#ececed', muted: '#b4b4b5', dim: '#969697', hover: '#262628', selected: '#29292a', raised: '#303031', popover: '#222224', ansi1: '#ff5555', ansi2: '#50fa7b', blocked: '#ffcb6b', working: '#ececed', idle: '#969697', done: '#969697', border: '#2f2f32' };
const ok = (value: unknown = {}) => ({ code: 0, stdout: JSON.stringify(value), stderr: '' });
function agent(address: string, pane: string, pinned = false) {
  return { address, pane, space: 's1', space_name: 'Work', tab: 'tab', title: 'Writer', seq: 1,
    program: { name: 'pi', key: 'pi' }, status: 'idle', pinned, focused: false };
}
function terminal(address: string, labels: Record<string, string> = {}) {
  return { address, parent: null, state: 'live', status: 'idle', labels };
}
const finishedAgent = () => readFileSync(resolve('packages/herdr/assets/mods/spider-agents/main.js'), 'utf8');
function loadView(source: string, ports: Record<string, unknown>): any {
  const code = source.replace(/^(?:\/\* spider-look:[a-z0-9-]+ \*\/)*import .*;\s*$/gm, '')
    .replace('export default class ', 'class ').replaceAll('export function ', 'function ');
  const name = /class (\w+) extends View/.exec(code)![1];
  return new Function('ports', `const { ${Object.keys(ports).join(', ')} } = ports; ${code}; return ${name};`)(ports);
}
function fixture(version: SpacesAVersion, options: { presented?: boolean; checking?: boolean; sortMenu?: boolean; feedRoot?: boolean; clipboard?: boolean; corruptStorage?: boolean; paneServiceConfigured?: boolean; scheduledModel?: boolean; ports?: Record<string, unknown> } = {}) {
  const nativeAgents: (Omit<ReturnType<typeof agent>, 'program'> & { program?: ReturnType<typeof agent>['program'] })[] = [agent('box-1.invalid/unpinned', 'p1'), agent('local', 'p2'), agent('box-1.invalid/pinned', 'p3', true), agent('proxy', 'p4')];
  const nativeTerminals: any[] = [terminal('box-1.invalid/unpinned'), terminal('local'), terminal('box-1.invalid/pinned'),
    terminal('proxy', { 'spider.kind': 'roam-proxy', 'spider.machine': 'box-2.invalid', 'spider.owner-terminal': 'box-2.invalid/owner' })];
  const inventory = [
    { name: 'box-1.invalid', id: 'core-1', state: 'connected', target: 'ssh-one.invalid' },
    { name: 'box-2.invalid', id: 'core-2', state: 'disconnected', target: 'ssh-two.invalid', temporary: true },
    { name: 'box-3.invalid', id: 'core-3', state: 'needs_login', target: 'ssh-three.invalid' },
    { name: 'box-4.invalid', id: 'core-4', state: 'connected', target: 'ssh-four.invalid' },
  ];
  const layouts = [null, ...inventory.map(machine => machine.name)].map(name => ({ name, layout: 'ready' }));
  const spaces = [{ id: 's1', index: 1, name: 'Work', machine: null, active: true, tabs: [{ id: 'tab', name: 'Writer', active: true, named: true, status: null }] }];
  const stored = new Map<string, string>(), state = new Map<string, unknown>([['agents.sort', 'machine']]);
  if (options.corruptStorage) { stored.set('changed', '{broken'); stored.set('pins', '{}'); }
  const commands: [string, any][] = [], hcCalls: string[][] = [], execCalls: unknown[][] = [], timers: { delay: number; callback: (cx: any) => unknown; cancelled?: boolean; kind?: string }[] = [], copied: string[] = [], overlays: unknown[] = [], notices: unknown[] = [], snapshots: any[] = [];
  const targets: any[] = [];
  let failed = false, addFails = false, notifications = 0, execStarted: (() => void) | null = null;
  let execResult: () => Promise<{ code: number; stdout: string; stderr: string }> = async () => ok({ ok: true, op: 'openSession', terminal: 'local' });
  const waits: ((command: string) => void)[] = [], queued: string[] = [], noticeWaiters: (() => void)[] = [];
  const watches: { finish: (value: string[]) => void; cancelled: number }[] = [];
  const deferred: { callback: (cx: any) => unknown; cancelled: boolean }[] = [];
  const watchWaiters: { count: number; resolve: () => void }[] = [];
  let readerClosed = 0;
  const deliver = (command: string) => { const resolve = waits.shift(); if (resolve) resolve(command); else queued.push(command); };
  const storage = { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => stored.set(key, value), removeItem: (key: string) => stored.delete(key) };
  const cx: any = {
    notify() { notifications++; for (const resolve of noticeWaiters.splice(0)) resolve(); }, stop_propagation() {}, write_to_clipboard(value: string) { copied.push(value); },
    timer: {
      every(delay: number, callback: (cx: any) => unknown) { const entry = { delay, callback, cancelled: false }; timers.push(entry); return { cancel() { entry.cancelled = true; } }; },
      after(delay: number, callback: (cx: any) => unknown) { const task = { callback, cancelled: false }; if (delay === 30000) timers.push({ delay, callback, kind: "after", get cancelled() { return task.cancelled; }, set cancelled(value: boolean) { task.cancelled = value; } }); else deferred.push(task); return { cancel() { task.cancelled = true; } }; },
    },
    spawn(fn: (cx: any) => unknown) { return fn(cx); },
  };
  if (options.clipboard === false) delete cx.write_to_clipboard;
  const props = { modId: 'spider-agents', localMachineName: 'desk-fixture', labelContract: HerdrLabelContract, retention: { completedHours: 24, completedRows: 50 }, machines: [{ name: 'box-5.invalid' }], nodePath: 'node', cliPath: 'cli', paneServiceConfigured: options.paneServiceConfigured, feedRoot: options.feedRoot ? '/fixture/feeds' : undefined, sortMenu: options.sortMenu ?? false };
  const host = {
    ...children, ...quickExit, ...look, ...feed, ...sound, createMoveDisplays, movePopupBounds, selectMoveRows, italicName, SpiderItalicTextView: { html: (id: string, value: string) => element(undefined, textViewMethods).id(id).child(value.replace(/<\/?i>/g, '')) }, spiderPostToast: () => {}, spiderPlaySound: () => {}, ...grouping, ...connections, ...consoleGroups, ...navigation, ...paneServiceState, ...moves, describeOpenFailure,
    createFeedReader: () => ({ read: async () => ({ feeds: [], errors: [] }), close: async () => { readerClosed++; } }),
    globalThis: { window: { sessionStorage: storage } }, View: class {}, div: () => element(), h_flex: () => element(), v_flex: () => element(), image: () => element(), svg: (path: string) => element(path),
    Scrollbar: { vertical: () => element() }, gpuiBase: {}, TextView: { html: (id: string, value: string) => element(undefined, textViewMethods).id(id).child(value) },
    initMoveMenu() {}, renderMoveMenu: () => element(),
    projectNavigation: (snapshot: any) => { snapshots.push(snapshot); return [...targets]; },
    herdr: { ...({ checking: () => options.checking ?? false }), notify: (notice: unknown) => notices.push(notice) },
    checking: () => options.checking ?? false,
    agents: () => nativeAgents, terminals: () => nativeTerminals, panes: () => [], machines: () => layouts, spaces: () => spaces,
    focused: () => {
      const active = nativeAgents.find(a => a.focused);
      return { space: 's1', tab: 'tab', pane: active?.pane ?? null, terminal: active?.address ?? null, agent: null };
    },
    theme: () => palette, props: () => props,
    layout: () => ({ id: 'sidebar', size: { px: 268 }, children: [] }), window: () => ({ active: true, platform: 'macos' }),
    shared: (key: string) => state.get(key) ?? null, setShared: (key: string, value: unknown) => state.set(key, value),
    setAgentOrder: () => {}, run: (name: string, args?: any) => { commands.push([name, args]); if (name.startsWith('spider-agents.')) deliver(name.slice('spider-agents.'.length)); },
    openOverlay: (value: unknown) => overlays.push(value), closeOverlay: () => {}, localStorage: storage,
    nextCommand: () => queued.length ? Promise.resolve(queued.shift()!) : new Promise<string>(resolve => waits.push(resolve)),
    hc: async (args: string[]) => { hcCalls.push(args); if (args[0] === 'server') return ok({ core: { id: 'local-core' } }); if (args[1] === 'ls') return failed ? { code: 1, stdout: '', stderr: 'offline' } : ok({ machines: inventory }); if (args[1] === 'add' && addFails) return { code: 1, stdout: JSON.stringify({ error: { message: 'login required' } }), stderr: '' }; return ok(); },
    exec: async (...args: unknown[]) => { execCalls.push(args); execStarted?.(); return execResult(); },
    panelIpcArgv: (_node: string, _cli: string, descriptor: unknown, request: unknown) => ['node', 'cli', JSON.stringify({ descriptor, request })],
    parseSessionIpcReply: (text: string) => JSON.parse(text),
    watchFolder: () => {
      let finish!: (value: string[]) => void;
      const promise = new Promise<string[]>(resolve => { finish = resolve; });
      const watch = { finish, cancelled: 0 };
      Object.assign(promise, { cancel() { watch.cancelled++; finish([]); } });
      watches.push(watch);
      for (const waiter of watchWaiters.filter(item => watches.length >= item.count)) waiter.resolve();
      return promise;
    }, readTextFile: async () => null, ...options.ports,
  };
  const source = finishedAgent();
  const Agents = loadView(source, host);
  const view = new Agents();
  view.init({}, cx);
  const flushTasks = (limit = Infinity) => {
    while (deferred.length && limit > 0) {
      const task = deferred.shift()!;
      if (!task.cancelled) { limit--; task.callback(cx); }
    }
  };
  const render = view.render.bind(view);
  if (!options.scheduledModel) view.render = (context: any) => {
    // These UI tests inject navigation targets independently of the host snapshots.
    // Rebuild before drawing so changes to that fake projection are observable.
    if (view.spiderModelEnabled) {
      if (view.spiderModel) view.spiderModel.inputKey = null;
      view.spiderRequestRefresh();
      flushTasks();
    }
    return render(context);
  };
  return {
    view, cx, host, nativeAgents, nativeTerminals, inventory, layouts, spaces, props, stored, state, commands, hcCalls, execCalls, timers, copied, overlays, notices, snapshots, targets, waits, watches,
    get notifications() { return notifications; },
    get readerClosed() { return readerClosed; },
    failRemote(value = true) { failed = value; },
    failAdd(value = true) { addFails = value; },
    async ready() { if (view.spiderConnections) await view.spiderConnections.refresh(); },
    async send(command: string) { if (!waits.length) throw new Error('command loop is not listening'); deliver(command); await Promise.resolve(); await Promise.resolve(); },
    waitForExec() { return execCalls.length ? Promise.resolve() : new Promise<void>(resolve => { execStarted = resolve; }); },
    waitForNotice() { return new Promise<void>(resolve => noticeWaiters.push(resolve)); },
    waitForWatches(count: number) { return watches.length >= count ? Promise.resolve() : new Promise<void>(resolve => watchWaiters.push({ count, resolve })); },
    flushTasks,
    setExec(fn: typeof execResult) { execResult = fn; },
  };
}

for (const version of ['0.1.21'] as const) {
  for (const presented of [false, true]) {
    it(`${version} ${presented ? 'B' : 'A'}: moves a newly connected machine up on the next render`, async ({ onTestFinished }) => {
      const test = fixture(version, { presented });
      onTestFinished(() => test.view.close());
      const headings = (root: unknown) => all(root).map(node => node.id).filter(id => id?.startsWith('machine:'));
      await test.ready();
      const before = test.view.render(test.cx);
      expect(byId(before, 'machine-reconnect-box-2.invalid')).toBeDefined();

      test.inventory.find(machine => machine.name === 'box-2.invalid')!.state = 'connected';
      await test.ready();
      const after = test.view.render(test.cx);
      expect(byId(after, 'machine-reconnect-box-2.invalid')).toBeUndefined();
      expect({ before: headings(before), after: headings(after) }).toEqual({
        before: ['machine:', 'machine:box-1.invalid', 'machine:box-4.invalid', 'machine:box-2.invalid', 'machine:box-3.invalid', 'machine:box-5.invalid'],
        after: ['machine:', 'machine:box-1.invalid', 'machine:box-2.invalid', 'machine:box-4.invalid', 'machine:box-3.invalid', 'machine:box-5.invalid'],
      });
    });

    it(`${version} ${presented ? 'B' : 'A'}: renders custom icons for live and parked spaces and priority badges`, async ({ onTestFinished }) => {
      const h = fixture(version, { presented });
      onTestFinished(() => h.view.close());
      const parkedSpace = { id: 's2', index: 2, name: 'Parked space', machine: null, active: false, tabs: [] };
      h.spaces.push(parkedSpace);
      h.targets.push({ id: 'session:parked', kind: 'agent', ownerId: null, sessionId: 'parked', terminal: null, pane: null, space: parkedSpace.id, tab: null, name: 'Parked', status: 'idle', machine: null, retained: false, action: null });
      await h.ready();
      const paths = (id: string) => byId(h.view.render(h.cx), id)?.children.flatMap(all).flatMap(node => node.svg ?? []);
      h.state.set('agents.sort', 'grouped');
      h.state.set('space.icons', { s1: 'rocket', s2: 'database' });
      expect(paths('sp-s1')).toContain('mods/spider-space-icons/icons/rocket.svg');
      expect(paths('sp-s2')).toContain('mods/spider-space-icons/icons/database.svg');
      h.state.set('agents.sort', 'priority');
      expect(paths('ag-local')).toContain('mods/spider-space-icons/icons/rocket.svg');
      h.state.set('space.icons', { s1: '../unknown' });
      expect(paths('ag-local')).toContain(`mods/spider-agents/space-${look.assignSpaceIdentities(h.spaces).get('s1')!.shape}.svg`);
    });

    it(`${version} ${presented ? 'B' : 'A'}: interleaved spaces render once and preserve navigation order`, async () => {
      const orders: string[][] = [];
      const test = fixture(version, { presented, ports: {
        setAgentOrder: (order: string[]) => orders.push(order),
      } });
      const items = [
        { ...agent('a1', 'p-a1'), space: 's1', space_name: 'Work', seq: 4, status: 'working' },
        { ...agent('b1', 'p-b1'), space: 's2', space_name: 'Home', seq: 3, status: 'working' },
        { ...agent('a2', 'p-a2'), space: 's1', space_name: 'Work', seq: 2, status: 'working' },
        { ...agent('b2', 'p-b2'), space: 's2', space_name: 'Home', seq: 1, status: 'working' },
        { ...agent('pin', 'p-pin', true), space: 's2', space_name: 'Home', seq: 0, status: 'working' },
      ];
      test.nativeAgents.splice(0, test.nativeAgents.length, ...items);
      test.nativeTerminals.splice(0, test.nativeTerminals.length, ...items.map(item => terminal(item.address)));
      test.spaces.push({ id: 's2', index: 2, name: 'Home', machine: null, active: false, tabs: [] });
      test.targets.push({ id: 'session:parked', kind: 'agent', ownerId: null, sessionId: 'parked', terminal: null, pane: null, space: 's1', tab: 'tab', name: 'Parked', status: 'idle', machine: null, retained: false, action: null });
      await test.ready();
      const rowIds = (root: unknown) => all(root).map(node => node.id).filter((id): id is string => Boolean(id && (id.startsWith('ag-') && !['ag-list', 'ag-sort'].includes(id) || ['pinned', 'sp-s1', 'sp-s2', 'parked-session:parked'].includes(id))));

      test.state.set('agents.sort', 'priority');
      const priority = test.view.render(test.cx);
      expect(rowIds(priority)).toEqual(['ag-pin', 'ag-a1', 'ag-b1', 'ag-a2', 'ag-b2', 'parked-session:parked']);
      expect(orders.at(-1)).toEqual(['pin', 'a1', 'b1', 'a2', 'b2']);
      // The host can return the priority order on the next render.
      test.nativeAgents.splice(0, test.nativeAgents.length, ...orders.at(-1)!.map(id => items.find(item => item.address === id)!));
      test.state.set('agents.sort', 'grouped');
      const grouped = test.view.render(test.cx);
      expect(rowIds(grouped)).toEqual(['pinned', 'ag-pin', 'sp-s1', 'ag-a1', 'ag-a2', 'parked-session:parked', 'sp-s2', 'ag-b1', 'ag-b2']);
      expect(orders.at(-1)).toEqual(['pin', 'a1', 'a2', 'b1', 'b2']);

      await test.view.close();
    });
  }
}

it('keeps machine order during a failed list read and updates it on recovery', async ({ onTestFinished }) => {
  const test = fixture('0.1.21', { presented: true });
  onTestFinished(() => test.view.close());
  const frame = () => {
    const root = test.view.render(test.cx);
    const dot = byId(root, 'machine-dot-remote:box-4.invalid')!;
    return {
      headings: all(root).map(node => node.id).filter(id => id?.startsWith('machine:')),
      color: call(dot, 'bg'),
      status: call(dot, 'tooltip'),
      reconnect: Boolean(byId(root, 'machine-reconnect-box-4.invalid')),
    };
  };
  const connectedOrder = ['machine:', 'machine:box-1.invalid', 'machine:box-4.invalid', 'machine:box-2.invalid', 'machine:box-3.invalid', 'machine:box-5.invalid'];
  const nameOrder = ['machine:', 'machine:box-1.invalid', 'machine:box-2.invalid', 'machine:box-3.invalid', 'machine:box-4.invalid', 'machine:box-5.invalid'];
  await test.ready();
  expect(frame()).toEqual({ headings: connectedOrder, color: [palette.ansi2], status: ['connected'], reconnect: false });

  test.failRemote();
  await test.ready();
  expect.soft(frame()).toEqual({ headings: connectedOrder, color: [palette.dim], status: ['unknown'], reconnect: false });

  test.failRemote(false);
  test.inventory.find(machine => machine.name === 'box-4.invalid')!.state = 'disconnected';
  await test.ready();
  expect(frame()).toEqual({ headings: nameOrder, color: [palette.dim], status: ['disconnected'], reconnect: true });
});

it('0.1.16: keeps a viewed Done agent in priority order until it is left', () => {
  const test = fixture('0.1.21', { presented: true });
  test.state.set('agents.sort', 'priority');
  const viewed = test.nativeAgents[1]!;
  const working = agent('other', 'p5');
  test.nativeAgents.splice(0, test.nativeAgents.length, viewed, working);
  test.nativeTerminals.push(terminal('other'));
  viewed.focused = true; viewed.status = 'done'; working.status = 'working';
  test.view.render(test.cx);
  viewed.status = 'idle';
  const held = test.view.render(test.cx);
  expect(test.view.rank(viewed)).toBe(3);
  expect(all(held).filter(node => node.id === 'ag-local' || node.id === 'ag-other').map(node => node.id)).toEqual(['ag-local', 'ag-other']);
  viewed.focused = false; working.focused = true;
  const left = test.view.render(test.cx);
  expect(test.view.rank(viewed)).toBe(1);
  expect(all(left).filter(node => node.id === 'ag-local' || node.id === 'ag-other').map(node => node.id)).toEqual(['ag-other', 'ag-local']);
  viewed.focused = true; working.focused = false;
  test.view.render(test.cx);
  expect(test.view.rank(viewed)).toBe(1);
});

it('0.1.16: focuses the native local pane when no pane snapshot is available', async () => {
  const test = fixture('0.1.21', { presented: true });
  await test.ready();
  const row = byId(test.view.render(test.cx), 'ag-local');
  expect(row?.events.on_click).toBeDefined();
  row!.events.on_click();
  expect(test.commands).toContainEqual(['pane.focus', { pane: 'p2' }]);
  expect(test.commands).not.toContainEqual(['terminal.peek', { terminal: 'local' }]);
  await test.view.close();
});

it.each([[true, true, false], [true, false, false], [false, true, false], [false, false, false], [true, true, true], [false, true, true]])(
  'a stale sidebar click follows its session or shows a notice (snapshot: %s, replacement: %s, old still listed: %s)', async (hasSnapshot, replaced, oldLingers) => {
    const old = { ...agent('box-1.invalid/t1', 'box-1.invalid/p1'), space: 'box-1.invalid/s1', tab: 'box-1.invalid/tab' };
    const next = replaced ? { ...old, address: 'box-1.invalid/t2', pane: 'box-1.invalid/p2' } : agent('local', 'p2');
    const pane = (value: typeof old) => ({ pane: value.pane, terminal: value.address, tab: value.tab, cwd: '/fixture' });
    const placements = [pane(old)];
    const h = fixture('0.1.21', { presented: true, ports: { projectNavigation: navigation.projectNavigation, panes: () => placements } });
    onTestFinished(() => h.view.close());
    const labels = { 'spider.session': 'writer', 'spider.kind': 'session' };
    h.spaces.push({ ...h.spaces[0], id: old.space, machine: 'box-1.invalid', tabs: [{ ...h.spaces[0].tabs[0], id: old.tab }] } as any);
    h.nativeAgents.splice(0, h.nativeAgents.length, old);
    h.nativeTerminals.splice(0, h.nativeTerminals.length, terminal(old.address, labels));
    const snapshot = { version: 1 as const, kind: 'snapshot' as const, revision: 1, complete: true, omittedRows: 0,
      machines: [], targetFacts: {}, rows: [], presentations: [] };
    if (hasSnapshot) {
      h.view.spiderPaneSnapshot = snapshot;
      h.view.spiderPaneIndex = navigation.indexPaneNavigation(snapshot);
    }
    await h.ready();
    const click = byId(h.view.render(h.cx), `ag-${old.address}`)!.events.on_click;
    h.nativeAgents.splice(0, 1, next);
    h.nativeTerminals.splice(0, oldLingers ? 0 : 1, terminal(next.address, labels));
    placements.splice(0, 1, pane(next));

    click({}, h.cx);
    expect(h.commands.filter(([name]) => name === 'pane.focus')).toEqual(replaced ? [['pane.focus', { pane: next.pane }]] : []);
    expect(h.notices).toEqual(replaced ? [] : [{ title: 'Agent pane unavailable', level: 'info' }]);
  });

it.each([false, true].flatMap(snapshot => [
  'retained', 'retained without listing', 'swapped', 'ambiguous', 'original live', 'different session',
].map(change => ({ snapshot, change }))))(
  'sidebar resolves a $change pane (snapshot: $snapshot)', async ({ snapshot: hasSnapshot, change }) => {
    const old = { ...agent('box-1.invalid/t1', 'box-1.invalid/p1'), space: 'box-1.invalid/s1', tab: 'box-1.invalid/tab' };
    const placements = [{ pane: old.pane, terminal: old.address, tab: old.tab, cwd: '/fixture' }];
    const h = fixture('0.1.21', { presented: true, ports: { projectNavigation: navigation.projectNavigation, panes: () => placements } });
    onTestFinished(() => h.view.close());
    const labels = { 'spider.session': 'writer', 'spider.kind': 'session' };
    h.spaces.push({ ...h.spaces[0], id: old.space, machine: 'box-1.invalid', tabs: [{ ...h.spaces[0].tabs[0], id: old.tab }] } as any);
    h.nativeAgents.splice(0, h.nativeAgents.length, old);
    h.nativeTerminals.splice(0, h.nativeTerminals.length, terminal(old.address, labels));
    if (hasSnapshot) {
      const snapshot = { version: 1 as const, kind: 'snapshot' as const, revision: 1, complete: true, omittedRows: 0,
        machines: [], targetFacts: {}, rows: [], presentations: [] };
      h.view.spiderPaneSnapshot = snapshot;
      h.view.spiderPaneIndex = navigation.indexPaneNavigation(snapshot);
    }
    await h.ready();
    const click = byId(h.view.render(h.cx), `ag-${old.address}`)!.events.on_click;
    const replacement = { ...old, address: 'box-1.invalid/t2' };
    h.nativeAgents.length = 0;
    h.nativeTerminals.length = 0;
    if (change === 'retained') h.nativeTerminals.push({ ...terminal(old.address, labels), state: 'finished' });
    if (['swapped', 'ambiguous', 'different session'].includes(change)) {
      placements[0].terminal = replacement.address;
      h.nativeTerminals.push(terminal(replacement.address, change === 'different session' ? { ...labels, 'spider.session': 'other' } : labels));
    }
    if (change === 'original live') {
      h.nativeAgents.push(old);
      h.nativeTerminals.push(terminal(old.address, labels));
    }
    if (change === 'ambiguous' || change === 'original live') {
      const second = { ...old, address: 'box-1.invalid/t3', pane: 'box-1.invalid/p2' };
      if (change === 'ambiguous') h.nativeAgents.push(replacement);
      h.nativeAgents.push(second);
      h.nativeTerminals.push(terminal(second.address, labels));
      placements.push({ ...placements[0], pane: second.pane, terminal: second.address });
    }
    click({}, h.cx);
    const unavailable = change === 'ambiguous' || change === 'different session';
    expect(h.commands.filter(([name]) => name === 'pane.focus')).toEqual(unavailable ? [] : [['pane.focus', { pane: old.pane }]]);
    expect(h.notices).toEqual(unavailable ? [{ title: 'Agent pane unavailable', level: 'info' }] : []);
  });

it.each([false, true])('hides a kept shell with a stale agent label (presented: %s)', async presented => {
  const h = fixture('0.1.21', { presented, ports: { projectNavigation: navigation.projectNavigation } });
  onTestFinished(() => h.view.close());
  const labels = { 'spider.session': 'writer', 'spider.kind': 'session' };
  const shell = { ...agent('old-shell', 'p5'), program: { key: 'shell', name: 'bash', shell: true } };
  const pi = agent('real-pi', 'p6');
  const reporting = { ...agent('still-reporting', 'p7'), program: undefined };
  h.nativeAgents.splice(0, h.nativeAgents.length, shell, pi, reporting);
  h.nativeTerminals.splice(0, h.nativeTerminals.length,
    { ...terminal(shell.address, labels), program: shell.program },
    { ...terminal(pi.address, labels), program: shell.program },
    { ...terminal(reporting.address, { ...labels, 'spider.session': 'reviewer' }), program: { key: 'shell', name: 'Shell', shell: true } });
  if (presented) {
    const snapshot = { version: 1 as const, kind: 'snapshot' as const, revision: 1, complete: true, omittedRows: 0,
      machines: [], targetFacts: {}, rows: [], presentations: [] };
    h.view.spiderPaneSnapshot = snapshot;
    h.view.spiderPaneIndex = navigation.indexPaneNavigation(snapshot);
  }
  await h.ready();
  const frame = h.view.render(h.cx);
  expect(Boolean(byId(frame, 'ag-old-shell'))).toBe(false);
  expect(Boolean(byId(frame, 'ag-real-pi'))).toBe(true);
  expect(Boolean(byId(frame, 'ag-still-reporting'))).toBe(true);
});

it('groups the old pane under its home without changing local focus or Reconnect', async ({ onTestFinished }) => {
  const h = fixture('0.1.21', { presented: true, ports: { projectNavigation: navigation.projectNavigation } });
  onTestFinished(() => h.view.close());
  await h.ready();
  const closed = feed.parseFeed(JSON.stringify({ ...emptyRunName, lifecycle: 'closed', closeReason: 'quit', ipc: null,
    owner: { ...emptyRunName.owner, terminal: { ...emptyRunName.owner.terminal, address: 'local', terminalId: 'local', coreId: 'local-core' } },
    runs: { rows: [], total: 0, truncated: false },
  }));
  expect(closed).not.toBeNull();
  h.view.spiderFeeds = [closed];
  const snapshot = { version: 1 as const, kind: 'snapshot' as const, revision: 1, complete: true, omittedRows: 0,
    machines: [], targetFacts: {}, rows: [], presentations: [] };
  h.view.spiderPaneSnapshot = snapshot;
  h.view.spiderPaneIndex = navigation.indexPaneNavigation(snapshot);
  const before = h.view.render(h.cx);
  const reconnectIds = (root: unknown) => all(root).map(node => node.id).filter(id => id?.startsWith('machine-reconnect-'));
  expect(reconnectIds(before)).toEqual(['machine-reconnect-box-2.invalid']);

  const moved = { ...snapshot, sessionHomes: { [emptyRunName.sessionId]: { machine: 'box-1.invalid', coreId: 'core-1' as CoreId } } };
  h.view.spiderPaneSnapshot = moved;
  h.view.spiderPaneIndex = navigation.indexPaneNavigation(moved);
  const notifications = h.notifications;
  const after = h.view.render(h.cx);
  expect(reconnectIds(after)).toEqual(reconnectIds(before));
  byId(after, 'ag-local')?.events.on_click?.();
  expect(h.commands.filter(([command]) => command === 'pane.focus')).toEqual([['pane.focus', { pane: 'p2' }]]);
  expect(h.execCalls).toEqual([]);
  const ids = (root: unknown) => all(root).map(node => node.id);
  expect(ids(before).indexOf('ag-local')).toBeLessThan(ids(before).indexOf('machine:box-1.invalid'));
  expect(ids(after).indexOf('ag-local')).toBeGreaterThan(ids(after).indexOf('machine:box-1.invalid'));
  expect(ids(after).indexOf('ag-local')).toBeLessThan(ids(after).indexOf('machine:box-4.invalid'));
  expect(h.notifications).toBe(notifications + 1);
});

it('publishes the grouped leftover homes on a feed tick and clears them on close', async ({ onTestFinished }) => {
  const now = 100_000;
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
  onTestFinished(() => { clock.mockRestore(); });
  const h = fixture('0.1.21', { presented: true, feedRoot: true, ports: {
    projectNavigation: navigation.projectNavigation,
    createMoveDisplays, movePopupBounds, selectMoveRows,
    globalThis: { window: {} }, window: () => ({ active: true, platform: 'macos', visible: false }),
  } });
  let closing: Promise<void> | undefined;
  const close = () => closing ??= h.view.close();
  onTestFinished(close);
  await h.ready();
  const closed = feed.parseFeed(JSON.stringify({ ...emptyRunName, lifecycle: 'closed', closeReason: 'quit', ipc: null,
    owner: { ...emptyRunName.owner, terminal: { ...emptyRunName.owner.terminal, address: 'local', terminalId: 'local', coreId: 'local-core' } },
    runs: { rows: [], total: 0, truncated: false },
  }));
  expect(closed).not.toBeNull();
  h.view.spiderFeeds = [closed];
  const snapshot = { version: 1 as const, kind: 'snapshot' as const, revision: 1, complete: true, omittedRows: 0,
    machines: [], targetFacts: {}, rows: [], presentations: [],
    sessionHomes: { [emptyRunName.sessionId]: { machine: 'box-1.invalid', coreId: 'core-1' as CoreId } } };
  h.view.spiderPaneSnapshot = snapshot;
  h.view.spiderPaneIndex = navigation.indexPaneNavigation(snapshot);
  h.view.render(h.cx);
  const tick = h.timers.find(timer => timer.delay === 1000)!;
  clock.mockReturnValue(now + 1000);
  tick.callback(h.cx);
  const key = 'spider.leftover-homes';
  expect.soft(h.state.get(key)).toEqual({ at: now + 1000, byAddress: { local: 'box-1.invalid' } });

  const noHomes = { ...snapshot, sessionHomes: {} };
  h.view.spiderPaneSnapshot = noHomes;
  h.view.spiderPaneIndex = navigation.indexPaneNavigation(noHomes);
  h.view.render(h.cx);
  clock.mockReturnValue(now + 2000);
  tick.callback(h.cx);
  expect.soft(h.state.get(key)).toBeNull();

  h.view.spiderPaneSnapshot = snapshot;
  h.view.spiderPaneIndex = navigation.indexPaneNavigation(snapshot);
  h.view.render(h.cx);
  clock.mockReturnValue(now + 3000);
  tick.callback(h.cx);
  expect.soft(h.state.get(key)).toEqual({ at: now + 3000, byAddress: { local: 'box-1.invalid' } });
  await close();
  expect(h.state.get(key)).toBeNull();
  tick.callback(h.cx);
  expect(h.state.get(key)).toBeNull();
});

it('0.1.16: falls back to native remote rows only until a pane snapshot is available', async () => {
  const test = fixture('0.1.21', { presented: true, ports: { projectNavigation: navigation.projectNavigation } });
  await test.ready();
  let root = test.view.render(test.cx);
  const remote = byId(root, 'ag-box-1.invalid/unpinned');
  expect(remote?.events.on_click).toBeDefined();
  remote!.events.on_click();
  expect(test.commands).toContainEqual(['pane.focus', { pane: 'p1' }]);
  test.commands.length = 0;

  const target = { coreId: 'core-1', terminalId: 'source', address: 'core-1/source', createdMs: 42, identityLabels: {}, alias: 'box-1.invalid', machineId: 'machine-1', kind: 'session', sessionId: 'source-session', generation: 'source-gen', homeEpoch: 1, runId: null, consoleId: null, name: 'Source writer', cwd: '/home/fixture' };
  test.view.spiderPaneSnapshot = { version: 1, kind: 'snapshot', complete: true, omittedRows: 0, rows: [{ sessionId: 'source-session', generation: 'source-gen', owner: { terminal: { address: 'core-1/source' } }, target, name: 'Source writer', status: 'working', machineKey: 'box-1.invalid', children: [], consoles: [], unavailableReason: null }], presentations: [] };
  test.view.spiderPaneIndex = navigation.indexPaneNavigation(test.view.spiderPaneSnapshot);
  remote!.events.on_click();
  expect(test.commands).not.toContainEqual(['pane.focus', { pane: 'p1' }]);
  test.setExec(async () => ok({ version: 1, kind: 'outcome', outcome: { status: 'complete', reason: 'presented', presentation: null } }));
  root = test.view.render(test.cx);
  expect(byId(root, 'ag-box-1.invalid/unpinned') === undefined).toBe(true);
  const projected = byId(root, 'ag-core-1/source');
  expect(projected?.events.on_click).toBeDefined();
  projected!.events.on_click(); await Promise.resolve();
  expect(test.execCalls.some(args => JSON.parse((args[1] as string[]).at(-1)!).op === 'open-existing')).toBe(true);
  expect(test.commands).not.toContainEqual(['pane.focus', { pane: 'p1' }]);
  await test.view.close();
});

it('0.1.16: configured Agents retain service routing across snapshot failures', async () => {
  const nav = readFileSync(resolve('packages/herdr/assets/shared/navigation.js'), 'utf8')
    .replace(/^import .*;\s*$/gm, '').replaceAll('export function ', 'function ');
  const projectNavigation = new Function('filterTopLevelAgents', 'projectAgentChildren', 'agentDisplayName', 'FEED_DISCONNECT_MS', 'projectPanePresentations', `${nav}; return projectNavigation;`)(children.filterTopLevelAgents, children.projectAgentChildren, feed.agentDisplayName, feed.FEED_DISCONNECT_MS, projectPanePresentations);
  const clock = vi.spyOn(Date, 'now').mockReturnValue(100000);
  const test = fixture('0.1.21', { presented: true, ports: { projectNavigation } });
  (test.props as any).paneServiceConfigured = true;
  test.props.feedRoot = '/fixture/feeds';
  let release!: (value: any) => void;
  test.setExec(() => new Promise(resolve => { release = resolve; }));
  try {
    await test.ready();
    const pending = test.view.reloadSpiderFeeds();
    await Promise.resolve();
    let root = test.view.render(test.cx);
    expect.soft(byId(root, 'ag-box-1.invalid/unpinned')?.events.on_click).toBeUndefined();
    const local = byId(root, 'ag-local');
    expect.soft(local?.events.on_click).toBeDefined();
    local?.events.on_click();
    expect.soft(test.commands).toContainEqual(['pane.focus', { pane: 'p2' }]);
    test.commands.length = 0;
    const address = 'core-1/source';
    const target = { coreId: 'core-1', terminalId: 'source', address, createdMs: 42, identityLabels: {}, alias: 'box-1.invalid', machineId: 'machine-1', kind: 'session', sessionId: 'source-session', generation: 'source-gen', homeEpoch: 1, runId: null, consoleId: null, name: 'Source writer', cwd: '/home/fixture' };
    release(ok({ version: 1, kind: 'snapshot', complete: true, omittedRows: 0, rows: [{ sessionId: 'source-session', generation: 'source-gen', owner: { terminal: { address } }, target, name: 'Source writer', status: 'working', machineKey: 'box-1.invalid', children: [], consoles: [], unavailableReason: null }], presentations: [] }));
    await pending;
    for (let i = 0; i < 10; i++) await Promise.resolve();
    clock.mockReturnValue(106000);
    test.setExec(async () => ({ code: 1, stdout: '', stderr: 'offline' }));
    await test.view.reloadSpiderFeeds();
    for (let i = 0; i < 10; i++) await Promise.resolve();
    root = test.view.render(test.cx);
    const projected = byId(root, `ag-${address}`);
    expect.soft(projected?.events.on_click).toBeDefined();
    test.setExec(async () => ok({ version: 1, kind: 'outcome', outcome: { status: 'complete' } }));
    projected?.events.on_click(); await Promise.resolve();
    expect.soft(test.execCalls.some(args => { const argv = args[1] as string[]; try { return JSON.parse(argv.at(-1)!).op === 'open-existing'; } catch { return false; } })).toBe(true);
    expect.soft(test.commands.filter(([name]) => name === 'pane.focus')).toEqual([]);
    clock.mockReturnValue(121001);
    test.setExec(async () => ({ code: 1, stdout: '', stderr: 'offline' }));
    await test.view.reloadSpiderFeeds();
    root = test.view.render(test.cx);
    expect.soft(byId(root, `ag-${address}`)).toBeDefined();
    expect.soft(byId(root, `ag-${address}`)?.events.on_click).toBeUndefined();
    expect.soft(test.commands.filter(([name]) => name === 'pane.focus')).toEqual([]);
  } finally { clock.mockRestore(); await test.view.close(); }
});

const exitRoot = '/fixture/feeds';
const exitPath = `${exitRoot}/sessions/example/session.json`;
const microtasks = async () => { for (let i = 0; i < 16; i++) await Promise.resolve(); };
function exitFixture(version: SpacesAVersion = '0.1.21') {
  const target = { coreId: 'local-core', terminalId: 'local', address: 'local-core/local', createdMs: 42, identityLabels: {}, alias: null as string | null, machineId: null, kind: 'session', sessionId: 'example', generation: 'gen-one', homeEpoch: 0, runId: null, consoleId: null, name: 'Quitting agent', cwd: '/fixture' };
  const ownTerminal = { ...emptyRunName.owner.terminal, coreId: 'local-core', terminalId: 'local', address: 'local' };
  const owner = { ...emptyRunName.owner, sessionId: 'example', generation: 'gen-one', terminal: ownTerminal };
  const row = { sessionId: 'example', generation: 'gen-one', owner, target, name: 'Quitting agent', status: 'working', machineKey: 'local-core', children: [], consoles: [], unavailableReason: null };
  const binding = { id: 'binding', revision: 1, mode: 'native', role: 'agent', target, proxy: null, slot: { space: 's1', tab: 'tab', pane: 'p2' }, visibility: 'visible', launch: 'acknowledged', closeOperationId: null, conversion: null as null | { state: string; destination: typeof target | null } };
  const closed = { ...emptyRunName, sessionId: 'example', generation: 'gen-one', owner, lifecycle: 'closed', closeReason: 'quit', runs: { rows: [], total: 0, truncated: false } };
  let snapshot = { version: 1, kind: 'snapshot', complete: true, omittedRows: 0, revision: 1, machines: [], targetFacts: {}, rows: [row], presentations: [binding] };
  let read: () => Promise<string | null> = async () => JSON.stringify(closed);
  let reloads = 0, requests = 0, watchNumber = 0, visible = true;
  const pathsRead: string[] = [];
  const moves: Record<string, unknown> = {};
  const clock = vi.spyOn(Date, 'now').mockReturnValue(100000);
  const test = fixture(version, { presented: true, feedRoot: true, paneServiceConfigured: true, scheduledModel: true, ports: {
    projectNavigation: navigation.projectNavigation,
    readTextFile: (path: string) => { pathsRead.push(path); return read(); },
    createFeedReader: () => ({ read: async () => { reloads++; return { feeds: [], errors: [], moves }; }, close: async () => {} }),
    requestPaneService: async () => { requests++; return snapshot; },
    globalThis: { window: { sessionStorage: {} } },
    window: () => ({ active: true, platform: 'macos', visible }),
    createMoveDisplays: () => ({ tick() {}, observe() {}, hasLive: () => false, value: () => null, close() {} }),
  } });
  return {
    test, target, row, binding, closed, pathsRead, moves,
    get reloads() { return reloads; }, get requests() { return requests; },
    setRead(fn: typeof read) { read = fn; },
    setVisible(value: boolean) { visible = value; },
    advance(ms: number) { clock.mockReturnValue(Date.now() + ms); },
    async initial() { await test.ready(); await microtasks(); test.flushTasks(); },
    async change(...paths: string[]) {
      await test.waitForWatches(watchNumber + 1);
      test.watches[watchNumber++].finish(paths);
      await test.waitForWatches(watchNumber + 1);
      await microtasks();
    },
    async reply(rows: typeof snapshot.rows, presentations: typeof snapshot.presentations, complete = true) {
      snapshot = { ...snapshot, rows, presentations, complete };
      clock.mockReturnValue(Date.now() + 6000);
      await test.view.reloadSpiderFeeds(); await microtasks(); test.flushTasks();
    },
    async close() { clock.mockRestore(); await test.view.close(); },
  };
}

it('refreshes the pane list after the clock moves back an hour', async ({ onTestFinished }) => {
  const h = exitFixture();
  onTestFinished(() => h.close());
  await h.initial();
  await h.reply([h.row], [h.binding]);
  expect(h.test.view.spiderPaneSnapshot.rows.map((row: any) => row.sessionId)).toEqual(['example']);
  h.advance(-3_600_000);
  await h.reply([], []);
  expect(h.test.view.spiderPaneSnapshot.rows).toEqual([]);
});

it('checks exits on file notifications but reads snapshots on the refresh tick', async ({ onTestFinished }) => {
  const h = exitFixture();
  onTestFinished(() => h.close());
  await h.initial();
  h.advance(5000);
  await h.change(exitPath);
  expect(h.pathsRead).toEqual([exitPath]);
  expect(h.reloads).toBe(1);
  h.test.timers.find(timer => timer.delay === 1000 && !timer.cancelled)!.callback(h.test.cx);
  await microtasks();
  expect(h.reloads).toBe(2);
});

it.each(['0.1.21'] as const)('%s: hides a closed owner before the next pane snapshot', async version => {
  const h = exitFixture(version);
  try {
    await h.initial();
    expect(byId(h.test.view.render(h.test.cx), 'ag-local-core/local')).toBeDefined();
    await h.change(`${exitRoot}/sessions/example/heartbeat.json`, `${exitRoot}/sessions/../session.json`);
    expect(h.pathsRead).toEqual([]);
    await h.change(exitPath, exitPath);
    h.test.flushTasks();
    const view = h.test.view.render(h.test.cx);
    expect.soft(h.pathsRead).toEqual([exitPath]);
    expect.soft(texts(view)).not.toContain('Quitting agent');
    expect.soft(byId(view, 'ag-local')).toBeUndefined();
    expect(h.requests).toBe(1);
    expect(h.reloads).toBe(1);
  } finally { await h.close(); }
});

it.each([
  ['absent', undefined, 'closed'],
  ['handoff', 'handoff', 'closed'],
  ['replaced', 'replaced', 'closed'],
  ['unknown', 'unexpected', 'closed'],
  ['live with quit', 'quit', 'live'],
  ['live with handoff', 'handoff', 'live'],
  ['live with unknown reason', 'unexpected', 'live'],
] as const)('leaves the row visible on %s close reason until the slow path removes it', async (_label, reason, lifecycle) => {
  const h = exitFixture();
  try {
    await h.initial();
    const { closeReason: _ignored, ...withoutReason } = h.closed;
    h.setRead(async () => JSON.stringify({ ...withoutReason, lifecycle, ...(reason === undefined ? {} : { closeReason: reason }) }));
    await h.change(exitPath); h.test.flushTasks();
    expect(texts(h.test.view.render(h.test.cx))).toContain('Quitting agent');
    expect(h.requests).toBe(1);
    // The slow path gets a fresh snapshot after native status has disappeared.
    h.test.nativeAgents.splice(0, h.test.nativeAgents.length);
    await h.reply([], []);
    expect(texts(h.test.view.render(h.test.cx))).not.toContain('Quitting agent');
    expect(byId(h.test.view.render(h.test.cx), 'ag-local')).toBeUndefined();
  } finally { await h.close(); }
});

it.each(['quit', 'handoff', 'unexpected', null] as const)('ignores a live feed with %s even after a confirmed quit', async reason => {
  const h = exitFixture();
  try {
    await h.initial();
    await h.change(exitPath); h.test.flushTasks();
    expect(Boolean(byId(h.test.view.render(h.test.cx), 'ag-local'))).toBe(false);
    h.setRead(async () => JSON.stringify({ ...h.closed, lifecycle: 'live', closeReason: reason,
      generation: 'gen-two', owner: { ...h.closed.owner, generation: 'gen-two' } }));
    await h.change(exitPath); h.test.flushTasks();
    expect(Boolean(byId(h.test.view.render(h.test.cx), 'ag-local'))).toBe(false);
    expect(texts(h.test.view.render(h.test.cx))).not.toContain('Quitting agent');
  } finally { await h.close(); }
});

it('allows a new live owner without a close reason to clear stale native status', async () => {
  const h = exitFixture();
  try {
    await h.initial();
    await h.change(exitPath); h.test.flushTasks();
    expect(Boolean(byId(h.test.view.render(h.test.cx), 'ag-local'))).toBe(false);
    const { closeReason: _ignored, ...withoutReason } = h.closed;
    h.setRead(async () => JSON.stringify({ ...withoutReason, lifecycle: 'live',
      generation: 'gen-two', owner: { ...h.closed.owner, generation: 'gen-two' } }));
    await h.change(exitPath); h.test.flushTasks();
    expect(Boolean(byId(h.test.view.render(h.test.cx), 'ag-local'))).toBe(true);
  } finally { await h.close(); }
});

it('retains the hide through a stale binding and stale native status, then forgets it', async () => {
  const h = exitFixture();
  try {
    await h.initial();
    await h.change(exitPath); h.test.flushTasks();
    await h.reply([], [h.binding]);
    expect.soft(texts(h.test.view.render(h.test.cx))).not.toContain('Quitting agent');
    await h.reply([], [], false);
    expect.soft(byId(h.test.view.render(h.test.cx), 'ag-local')).toBeUndefined();
    h.test.nativeAgents[1]!.seq++;
    await h.reply([], [], false);
    expect.soft(byId(h.test.view.render(h.test.cx), 'ag-local')).toBeDefined();
    await h.reply([h.row], [h.binding]);
    expect(texts(h.test.view.render(h.test.cx))).toContain('Quitting agent');
  } finally { await h.close(); }
});

it('hides the matching presentation even when the close arrives after inventory drops its row', async () => {
  const h = exitFixture();
  try {
    await h.initial();
    await h.reply([], [h.binding]);
    expect(texts(h.test.view.render(h.test.cx))).toContain('Quitting agent');
    await h.change(exitPath); h.test.flushTasks();
    expect(texts(h.test.view.render(h.test.cx))).not.toContain('Quitting agent');
  } finally { await h.close(); }
});

it.each(['resumed generation', 'other terminal', 'unrelated session', 'remote', 'handoff', 'active move', 'live feed', 'invalid feed'] as const)('does not hide on a close hint for %s', async which => {
  const h = exitFixture();
  try {
    await h.initial();
    const row = { ...h.row }, binding = { ...h.binding }, closed = structuredClone(h.closed);
    let path = exitPath;
    if (which === 'resumed generation') {
      const target = { ...h.target, generation: 'gen-two' };
      Object.assign(row, { generation: 'gen-two', owner: { ...row.owner, generation: 'gen-two' }, target });
      // A stale presentation for the closing generation must not hide the newer row.
    } else if (which === 'other terminal') {
      closed.owner.terminal = { ...closed.owner.terminal, address: 'different', terminalId: 'different' };
    } else if (which === 'unrelated session') {
      path = `${exitRoot}/sessions/other/session.json`;
      closed.sessionId = closed.owner.sessionId = 'other';
    } else if (which === 'remote') {
      const target = { ...h.target, coreId: 'remote-core', address: 'remote-core/local', alias: 'remote.invalid' };
      row.owner = { ...row.owner, terminal: { ...row.owner.terminal, coreId: 'remote-core' } };
      row.target = binding.target = target;
      closed.owner.terminal.coreId = 'remote-core';
    } else if (which === 'handoff') {
      binding.conversion = { state: 'waiting-focus', destination: { ...h.target, address: 'local-core/next', terminalId: 'next' } };
    } else if (which === 'active move') {
      h.moves.example = { sessionId: 'example', state: 'active' };
    } else if (which === 'live feed') {
      closed.lifecycle = 'live';
    }
    await h.reply([row], [binding]);
    h.setRead(async () => which === 'invalid feed' ? '{invalid' : JSON.stringify(closed));
    await h.change(path); h.test.flushTasks();
    expect(texts(h.test.view.render(h.test.cx))).toContain('Quitting agent');
  } finally { await h.close(); }
});

it('coalesces repeated changes during a read without publishing an older close after resume', async () => {
  const h = exitFixture();
  try {
    await h.initial();
    let release!: (text: string) => void;
    h.setRead(() => new Promise(resolve => { release = resolve; }));
    await h.change(exitPath);
    expect(h.pathsRead).toEqual([exitPath]);
    await h.change(exitPath, exitPath);
    await h.change(exitPath);
    expect(h.pathsRead).toEqual([exitPath]);
    h.setRead(async () => JSON.stringify({ ...h.closed, lifecycle: 'live', generation: 'gen-two', owner: { ...h.closed.owner, generation: 'gen-two' } }));
    release(JSON.stringify(h.closed));
    await microtasks(); h.test.flushTasks();
    expect(h.pathsRead).toEqual([exitPath, exitPath]);
    expect(texts(h.test.view.render(h.test.cx))).toContain('Quitting agent');
  } finally { await h.close(); }
});

it('replaces an in-flight model without publishing its stale row, including while hidden', async () => {
  const h = exitFixture();
  try {
    await h.initial();
    h.test.nativeAgents.push(...Array.from({ length: 10 }, (_, i) => agent(`extra-${i}`, `pane-${i}`)));
    h.test.view.spiderRequestRefresh(); h.test.flushTasks(1);
    expect(h.test.view.spiderRefreshBuilding).toBe(true);
    h.setVisible(false);
    const frames: string[][] = [];
    const notify = h.test.cx.notify;
    h.test.cx.notify = () => { notify(); frames.push(texts(h.test.view.render(h.test.cx))); };
    await h.change(exitPath); h.test.flushTasks();
    h.setVisible(true);
    expect.soft(frames.length).toBeGreaterThan(0);
    expect.soft(frames.every(frame => !frame.includes('Quitting agent'))).toBe(true);
    expect(texts(h.test.view.render(h.test.cx))).not.toContain('Quitting agent');
  } finally { await h.close(); }
});

it('0.1.16: opens a remote viewer natively without a snapshot and through the service with one', async () => {
  const test = fixture('0.1.21', { presented: true, ports: { projectNavigation: navigation.projectNavigation } });
  test.nativeTerminals.push({ ...terminal('box-1.invalid/viewer', { 'spider.kind': 'subagent-viewer', 'spider.session': 'session-one', 'spider.run': 'run-one' }), parent: 'box-1.invalid/unpinned', name: 'Viewer' });
  await test.ready();
  let root = test.view.render(test.cx);
  const viewer = byId(root, 'sub-run-one');
  expect(viewer?.events.on_click).toBeDefined();
  viewer!.events.on_click({}, test.cx); await Promise.resolve();
  expect(test.commands).toContainEqual(['terminal.peek', { terminal: 'box-1.invalid/viewer' }]);
  test.commands.length = 0;

  const target = { coreId: 'core-1', terminalId: 'unpinned', address: 'box-1.invalid/unpinned', createdMs: 42, identityLabels: {}, alias: 'box-1.invalid', machineId: 'machine-1', kind: 'session', sessionId: 'session-one', generation: 'gen-one', homeEpoch: 1, runId: null, consoleId: null, name: 'Writer', cwd: '/home/fixture' };
  test.view.spiderPaneSnapshot = { version: 1, kind: 'snapshot', complete: true, omittedRows: 0, rows: [{ sessionId: 'session-one', generation: 'gen-one', owner: { terminal: { address: 'box-1.invalid/unpinned' } }, target, name: 'Writer', status: 'working', machineKey: 'box-1.invalid', children: [{ runId: 'run-one', name: 'Viewer', status: 'running' }], consoles: [], unavailableReason: null }], presentations: [] };
  test.view.spiderPaneIndex = navigation.indexPaneNavigation(test.view.spiderPaneSnapshot);
  viewer!.events.on_click({}, test.cx); await Promise.resolve();
  expect(test.commands).not.toContainEqual(['terminal.peek', { terminal: 'box-1.invalid/viewer' }]);
  test.setExec(async () => ok({ version: 1, kind: 'outcome', outcome: { status: 'complete', reason: 'presented', presentation: null } }));
  root = test.view.render(test.cx);
  const projected = byId(root, 'sub-run:session-one:run-one');
  expect(projected?.events.on_click).toBeDefined();
  projected!.events.on_click({}, test.cx); await Promise.resolve();
  expect(test.execCalls.some(args => { const request = JSON.parse((args[1] as string[]).at(-1)!); return request.op === 'open-auxiliary' && request.view.runId === 'run-one'; })).toBe(true);
  expect(test.commands).not.toContainEqual(['terminal.peek', { terminal: 'box-1.invalid/viewer' }]);
  await test.view.close();
});

it.each(['0.1.21'] as const)('%s: an old viewer click cannot bypass pane-service staleness', async version => {
  const h = fixture(version, { presented: true, ports: { projectNavigation: navigation.projectNavigation } });
  await h.ready();
  const address = 'box-1.invalid/unpinned';
  const target = { coreId: 'core-1', terminalId: 'unpinned', address, createdMs: 42, identityLabels: {}, alias: 'box-1.invalid', machineId: 'machine-1', kind: 'session', sessionId: 'session-one', generation: 'gen-one', homeEpoch: 1, runId: null, consoleId: null, name: 'Writer', cwd: '/home/fixture' };
  const snapshot = { version: 1, kind: 'snapshot', complete: true, omittedRows: 0, rows: [{ sessionId: 'session-one', generation: 'gen-one', owner: { terminal: { address } }, target, name: 'Writer', status: 'working', machineKey: 'box-1.invalid', children: [{ runId: 'run-one', name: 'Viewer', status: 'running' }], consoles: [], unavailableReason: null }], presentations: [] };
  const index = navigation.indexPaneNavigation(snapshot as any); let unavailable = false;
  h.view.spiderPaneIndex = index;
  h.view.spiderPaneService = { state: () => ({ configured: true, unavailable, index, snapshot }), close() {} };
  h.setExec(async () => ok({ version: 1, kind: 'outcome', outcome: { status: 'complete' } }));
  try {
    const child = byId(h.view.render(h.cx), 'sub-run:session-one:run-one');
    expect(child?.events.on_click).toBeDefined();
    child!.events.on_click({}, h.cx); await Promise.resolve();
    expect(h.execCalls.some(args => JSON.parse((args[1] as string[]).at(-1)!).op === 'open-auxiliary')).toBe(true);
    h.execCalls.length = 0; h.commands.length = 0; unavailable = true;
    child!.events.on_click({}, h.cx); await Promise.resolve();
    expect.soft(h.execCalls).toEqual([]);
    expect.soft(h.commands.filter(([name]) => name === 'pane.focus' || name === 'terminal.peek')).toEqual([]);
  } finally { await h.view.close(); }
});

function seedConsoles(test: ReturnType<typeof fixture>) {
  const session = 'session-one', run = 'run-local';
  const labels = (extra: Record<string, string>) => ({ 'spider.session': session, ...extra });
  test.layouts.push({ name: 'box-5.invalid', layout: 'unavailable' });
  test.nativeTerminals.push(
    { ...terminal('subviewer', labels({ 'spider.kind': 'subagent-viewer', 'spider.run': run, 'spider.owner-core': 'local-core', 'spider.owner-terminal': 'local',
      'spider.parent-name': 'Writer', 'spider.steer': 'headless', 'spider.display-name': 'Helper', 'spider.viewer-lifetime': 'live' })), parent: 'local', status: 'working', name: 'Helper' },
    { ...terminal('box-4.invalid/console-a', labels({ 'spider.kind': 'remote-console', 'spider.machine': 'box-4.invalid' })), parent: 'local' },
    { ...terminal('box-4.invalid/job-a', labels({ 'spider.kind': 'exec', 'spider.machine': 'box-4.invalid', 'spider.job': 'job-a' })), parent: 'box-4.invalid/console-a', status: 'working' },
    { ...terminal('box-5.invalid/console-away', labels({ 'spider.kind': 'remote-console', 'spider.machine': 'box-5.invalid' })), parent: 'local' },
    { ...terminal('box-4.invalid/nested', labels({ 'spider.kind': 'remote-console', 'spider.machine': 'box-4.invalid', 'spider.run': run })), parent: 'subviewer' },
    { ...terminal('box-2.invalid/console-b', { 'spider.kind': 'remote-console', 'spider.machine': 'box-2.invalid' }), parent: 'box-1.invalid/pinned' },
  );
  test.view.spiderFeeds = [{ ...emptyRunName, sessionId: session, generation: 'gen', lifecycle: 'live', updatedAt: Date.now(),
    owner: { ...emptyRunName.owner, sessionId: session, generation: 'gen', name: 'Writer', terminal: { ...emptyRunName.owner.terminal, address: 'local', terminalId: 'local', coreId: 'local-core' } },
    ipc: { address: '/fixture/socket', capabilityFile: '/fixture/cap' }, runs: { rows: [{ id: run, ownerSessionId: session, name: 'Helper', status: 'running', childMode: 'rpc', canSteer: true, viewer: null, startedAt: Date.now(), finishedAt: null, result: null }], total: 1, truncated: false } }];
}
const consoleKey = (owner: string, parent: string | null = null) => `console-group:${JSON.stringify([owner, parent])}`;
const consoleId = (owner: string, parent: string | null = null) => `console-group:${encodeURIComponent(consoleKey(owner, parent))}`;

it('renders square agent and child fills, and keeps the idle moon', () => {
  const test = fixture('0.1.21');
  seedConsoles(test);
  test.nativeAgents.find(agent => agent.address === 'local')!.focused = true;
  test.nativeAgents.find(agent => agent.address === 'local')!.status = 'idle';
  const rendered = test.view.render(test.cx);
  const row = byId(rendered, 'ag-local')!;
  const child = byId(rendered, 'sub-run-local')!;
  expect(row).toBeDefined();
  expect(child).toBeDefined();
  expect(call(row, 'bg')).toEqual([palette.selected]);
  expect(child.events.hover).toBeTypeOf('function');
  expect.soft(call(row, 'rounded')).toBeUndefined();
  expect.soft(call(child, 'rounded')).toBeUndefined();
  expect(row.children.flatMap(all).some(node => node.children.includes('\uE3E3'))).toBe(true);
});

it('keeps remote focus working while observing machines', async () => {
  const test = fixture('0.1.21');
  test.nativeTerminals.push({ ...terminal('box-4.invalid/native-child'), parent: 'local' });
  test.nativeAgents.push(agent('box-4.invalid/native-child', 'child-pane'));
  const root = test.view.render(test.cx);
  const remote = byId(root, 'ag-box-1.invalid/unpinned')!;
  expect(remote.events.on_click).toBeDefined();
  remote.events.on_click();
  expect(test.commands).toContainEqual(['pane.focus', { pane: 'p1' }]);
  const child = byId(root, 'sub-box-4.invalid/native-child')!;
  expect(child.events.on_click).toBeDefined();
  child.events.on_click({}, test.cx);
  expect(test.commands).toContainEqual(['pane.focus', { terminal: 'box-4.invalid/native-child' }]);
  const tick = test.timers.find(timer => timer.delay === 15000)!;
  expect(tick).toBeDefined();
  await tick.callback(test.cx);
  expect(test.hcCalls.slice(-2)).toEqual([['server', 'status', '--json'], ['machine', 'ls', '--json']]);
  expect(byId(test.view.render(test.cx), 'machine:box-4.invalid')).toBeDefined();
});

for (const version of ['0.1.21'] as const) {
  it(`${version}: displays an accessible unreachable moon in the idle status slot`, () => {
    const test = fixture(version);
    const unreachable = test.view.status(palette, { status: 'unreachable', address: 'away' }, false);
    const node = all(unreachable).find(item => item.children.includes('\uE3E3'))!;
    expect(node).toBeDefined();
    const idle = all(test.view.status(palette, { status: 'idle', address: 'idle' }, false)).find(item => item.children.includes('\uE3E3'))!;
    for (const name of ['size', 'mx', 'font_family', 'text_size', 'line_height'] as const) {
      expect(call(node, name)).toEqual(call(idle, name));
    }
    expect(call(node, 'flex_none')).toEqual([]);
    expect(call(node, 'text_color')).toEqual([palette.dim]);
    expect(call(node, 'tooltip')).toEqual(['Unreachable']);
    expect(call(node, 'accessibility_label')).toEqual(['Unreachable']);
    expect(texts(unreachable)).not.toContain('Unreachable');
    for (const [status, label] of [['queued', 'Queued'], ['paused', 'Paused'], ['disconnected', 'Disconnected'], ['cancelled', 'Cancelled'], ['unknown', 'Unknown']]) {
      expect(texts(test.view.status(palette, { status, address: 'away' }, false))).toContain(label);
    }
  });

  it(`${version}: shows the unreachable icon on console and subagent rows`, async () => {
    const test = fixture(version);
    seedConsoles(test);
    test.nativeTerminals.push({ ...terminal('box-5.invalid/viewer', { 'spider.kind': 'subagent-viewer', 'spider.run': 'away-run', 'spider.session': 'session-one', 'spider.machine': 'box-5.invalid' }), parent: 'local', name: 'Away subagent' });
    await test.ready();
    let root = test.view.render(test.cx);
    byId(root, consoleId('local'))!.events.on_click({}, test.cx);
    root = test.view.render(test.cx);
    for (const id of ['sub-console:box-5.invalid/console-away', 'sub-away-run']) {
      const row = byId(root, id)!;
      expect(row, id).toBeDefined();
      expect(row.children.flatMap(all).filter(node => node.children.includes('\uE3E3') && call(node, 'accessibility_label')?.[0] === 'Unreachable')).toHaveLength(1);
      expect(row.children.flatMap(all).flatMap(node => node.children)).not.toContain('Unreachable');
    }
  });

  it(`${version}: counts all visible consoles, including unreachable and retained rows`, async () => {
    const test = fixture(version);
    seedConsoles(test);
    test.nativeTerminals.push({ ...terminal('box-4.invalid/old', { 'spider.kind': 'remote-console', 'spider.machine': 'box-4.invalid' }), parent: 'local', state: 'finished', finishedAt: Date.now(), exitCode: 0, reason: 'exited' });
    await test.ready();
    let root = test.view.render(test.cx);
    expect(call(byId(root, consoleId('local'))!, 'accessibility_label')).toEqual(['Consoles, 2, collapsed']);
    byId(root, consoleId('local'))!.events.on_click({}, test.cx);
    root = test.view.render(test.cx);
    expect(byId(root, 'sub-console:box-4.invalid/console-a')).toBeDefined();
    expect(byId(root, 'sub-console:box-5.invalid/console-away')).toBeDefined();
    expect(byId(root, 'sub-console:box-4.invalid/old')).toBeUndefined();
    byId(root, 'finished-toggle-local')!.events.on_click({}, test.cx);
    root = test.view.render(test.cx);
    expect(call(byId(root, consoleId('local'))!, 'accessibility_label')).toEqual(['Consoles, 3, expanded']);
    expect(byId(root, 'sub-console:box-4.invalid/old')).toBeDefined();
  });

  it(`${version}: nested subagents stay collapsed independently of their parent`, async () => {
    const make = (key: string, kind: string, parentKey: string | null, depth: number) => ({
      key, kind, parentKey, depth, retained: false, name: key, address: key, originalAddress: key,
      status: 'working', finishedAt: null, terminal: terminal(key), action: null,
    });
    const rows = [make('parent', 'subagent', null, 0), make('nested', 'subagent', 'parent', 1),
      make('command', 'remote', 'nested', 2)];
    const test = fixture(version, { ports: { projectAgentChildren: () => rows } });
    await test.ready();
    let root = test.view.render(test.cx);
    expect(byId(root, 'sub-parent')).toBeDefined();
    expect(byId(root, 'sub-nested')).toBeUndefined();
    expect(byId(root, 'child-busy-parent')).toBeUndefined();
    byId(root, 'child-fold-parent')!.events.on_click({}, test.cx);
    root = test.view.render(test.cx);
    expect(byId(root, 'sub-nested')).toBeDefined();
    expect(byId(root, 'sub-command')).toBeUndefined();
    expect(byId(root, 'child-busy-nested')).toBeUndefined();
    byId(root, 'child-fold-nested')!.events.on_click({}, test.cx);
    root = test.view.render(test.cx);
    expect(byId(root, 'sub-command')).toBeDefined();
    byId(root, 'child-fold-parent')!.events.on_click({}, test.cx);
    root = test.view.render(test.cx);
    expect(byId(root, 'sub-nested')).toBeUndefined();
    byId(root, 'child-fold-parent')!.events.on_click({}, test.cx);
    expect(byId(test.view.render(test.cx), 'sub-command')).toBeDefined();
  });

  it(`${version}: places the root group before finished children and their toggle`, async () => {
    const make = (key: string, kind: string, parentKey: string | null, depth: number, retained = false) => ({
      key, kind, parentKey, depth, retained, name: key, address: key, originalAddress: key,
      status: retained ? 'done' : 'working', finishedAt: retained ? Date.now() : null,
      terminal: { ...terminal(key), state: retained ? 'finished' : 'live' }, action: null,
    });
    const rows = [make('console', 'console', null, 0), make('live', 'subagent', null, 0),
      make('nested-console', 'console', 'live', 1), make('nested-finished', 'native', 'live', 1, true),
      make('finished', 'subagent', null, 0, true), make('finished-child', 'native', 'finished', 1, true)];
    const test = fixture(version, { ports: { projectAgentChildren: () => rows } });
    test.view.expandedSubagents.add('live');
    test.view.expandedSubagents.add('finished');
    await test.ready();
    test.view.expandedConsoleGroups.add(consoleKey('local'));
    test.view.expandedConsoleGroups.add(consoleKey('local', 'live'));
    const shape = () => test.view.tree(test.nativeTerminals, 'local').map((entry: any) => [entry.group ? `group:${entry.group.parentKey}` : entry.t.key, entry.lines]);
    expect(shape()).toEqual([['live', ['├']], ['group:live', ['│', '└']], ['nested-console', ['│', '', '└']], ['group:null', ['├']], ['console', ['│', '└']]]);
    let root = test.view.render(test.cx);
    byId(root, 'finished-toggle-local')!.events.on_click({}, test.cx);
    expect(shape()).toEqual([['live', ['├']], ['nested-finished', ['│', '├']], ['group:live', ['│', '└']], ['nested-console', ['│', '', '└']], ['group:null', ['├']], ['console', ['│', '└']], ['finished', ['├']], ['finished-child', ['│', '└']]]);
    root = test.view.render(test.cx);
    const ids = byId(root, 'ag-list')!.children.flatMap(all).map(node => node.id);
    expect(ids.indexOf('sub-console')).toBeLessThan(ids.indexOf('sub-finished'));
    expect(ids.indexOf('sub-finished-child')).toBeLessThan(ids.indexOf('finished-toggle-local'));
  });

  it(`${version}: aligns console groups and their children with sibling subagent columns`, async () => {
    const make = (key: string, kind: string, parentKey: string | null, depth: number) => ({
      key, kind, parentKey, depth, retained: false, name: key, address: key, originalAddress: key,
      status: 'working', finishedAt: null, terminal: terminal(key), action: null,
    });
    const rows = [make('peer', 'subagent', null, 0), make('peer-child', 'subagent', 'peer', 1),
      make('parent', 'subagent', null, 0), make('nested-peer', 'subagent', 'parent', 1),
      make('peer-grandchild', 'subagent', 'nested-peer', 2), make('nested-console', 'console', 'parent', 1),
      make('root-console', 'console', null, 0)];
    const test = fixture(version, { ports: { projectAgentChildren: () => rows } });
    test.view.expandedSubagents.add('parent');
    await test.ready();
    let root = test.view.render(test.cx);
    const compareGroup = (parent: string | null, sibling: string, open: boolean) => {
      const group = byId(root, consoleId('local', parent))!, peer = byId(root, `sub-${sibling}`)!;
      const chevron = `mods/spider-chrome/chevron-${open ? 'down' : 'right'}.svg`;
      expect(svgColumn(group, chevron)).toEqual(svgColumn(peer, chevron));
      expect(svgColumn(group, 'mods/spider-agents/list.svg')).toEqual(svgColumn(peer, 'mods/spider-agents/bot.svg'));
    };
    compareGroup(null, 'peer', false);
    compareGroup('parent', 'nested-peer', false);
    byId(root, 'child-fold-peer')!.events.on_click({}, test.cx);
    byId(root, 'child-fold-nested-peer')!.events.on_click({}, test.cx);
    byId(root, consoleId('local'))!.events.on_click({}, test.cx);
    byId(root, consoleId('local', 'parent'))!.events.on_click({}, test.cx);
    root = test.view.render(test.cx);
    compareGroup(null, 'peer', true);
    compareGroup('parent', 'nested-peer', true);
    expect(svgColumn(byId(root, 'sub-root-console')!, 'mods/spider-agents/list.svg'))
      .toEqual(svgColumn(byId(root, 'sub-peer-child')!, 'mods/spider-agents/bot.svg'));
    expect(svgColumn(byId(root, 'sub-nested-console')!, 'mods/spider-agents/list.svg'))
      .toEqual(svgColumn(byId(root, 'sub-peer-grandchild')!, 'mods/spider-agents/bot.svg'));
    for (const [parent, child] of [[null, 'root-console'], ['parent', 'nested-console']] as const) {
      const group = byId(root, consoleId('local', parent))!, consoleRow = byId(root, `sub-${child}`)!;
      const continuation = group.children.flatMap(all).find(node => call(node, 'top')?.[0] === 20 && call(node, 'bottom')?.[0] === 0)!;
      expect(continuation).toBeDefined();
      const branch = consoleRow.children.flatMap(all).find(node => call(node, 'h')?.[0] === 1 && call(node, 'bg')?.[0] === '#3a3a3d' && call(node, 'left')?.[0] === call(continuation, 'left')?.[0]);
      expect(branch).toBeDefined();
    }
    const shape = test.view.tree(test.nativeTerminals, 'local').map((entry: any) => [entry.group ? `group:${entry.group.parentKey}` : entry.t.key, entry.lines]);
    expect(shape.find((entry: any) => entry[0] === 'nested-console')).toEqual(['nested-console', ['│', '', '└']]);
    expect(shape.find((entry: any) => entry[0] === 'root-console')).toEqual(['root-console', ['', '└']]);
  });

  it(`${version}: places the console icon in the subagent icon column`, async () => {
    const test = fixture(version);
    seedConsoles(test);
    await test.ready();
    const group = byId(test.view.render(test.cx), consoleId('local'))!;
    expect(group.children.flatMap(all).some(node => node.svg === 'mods/spider-chrome/terminal.svg')).toBe(false);
    expect(call(group, 'pl')).toEqual([92]); // Subagent padding plus two 26 px tree levels.
    expect(group.children.flatMap(all).some(node => node.svg === 'mods/spider-agents/list.svg')).toBe(true);
  });

  it(`${version}: matches the finished toggle's console label treatment`, async () => {
    const test = fixture(version);
    seedConsoles(test);
    test.nativeTerminals.push({ ...terminal('box-4.invalid/old', { 'spider.kind': 'remote-console', 'spider.machine': 'box-4.invalid' }), parent: 'local', state: 'finished', finishedAt: Date.now(), exitCode: 0, reason: 'exited' });
    test.view.expandedSubagents.add('run-local');
    await test.ready();
    const root = test.view.render(test.cx);
    const group = byId(root, consoleId('local'))!;
    const finished = byId(root, 'finished-toggle-local')!;
    expect(call(group, 'h')).toEqual([26]);
    expect(call(group, 'text_size')).toEqual([11.5]);
    expect(call(group, 'text_color')).toEqual([palette.dim]);
    expect(call(group, 'h')).toEqual(call(byId(root, 'sub-run-local')!, 'h'));
    expect(call(group, 'text_size')).toEqual(call(finished, 'text_size'));
    expect(call(group, 'text_color')).toEqual(call(finished, 'text_color'));
    const hover = element();
    group.events.hover(hover);
    expect(call(all(hover)[0], 'text_color')).toEqual([palette.foreground]);
    const count = byId(root, `console-group-count:${encodeURIComponent(consoleKey('local'))}`)!;
    expect(call(count, 'h')).toEqual([16]);
    expect(texts(root)).toContain('1');
  });

  it(`${version}: puts each console group after its other children and before the finished toggle`, async () => {
    const make = (key: string, kind: string, parentKey: string | null, depth: number, retained = false) => ({
      key, kind, parentKey, depth, retained, name: key, address: key, originalAddress: key,
      status: retained ? 'done' : 'working', finishedAt: retained ? Date.now() : null,
      terminal: { ...terminal(key), state: retained ? 'finished' : 'live' }, action: null,
    });
    const rows = [make('root-console', 'console', null, 0), make('run', 'subagent', null, 0),
      make('nested-console', 'console', 'run', 1), make('nested-live', 'native', 'run', 1),
      make('nested-finished', 'native', 'run', 1, true), make('root-live', 'native', null, 0)];
    const test = fixture(version, { ports: { projectAgentChildren: () => rows } });
    test.view.expandedSubagents.add('run');
    await test.ready();
    const tree = () => test.view.tree(test.nativeTerminals, 'local');
    const shape = () => tree().map((entry: any) => [entry.group ? `group:${entry.group.parentKey}` : entry.t.key, entry.lines]);
    expect(shape()).toEqual([
      ['run', ['├']], ['nested-live', ['│', '├']], ['group:run', ['│', '└']],
      ['root-live', ['├']], ['group:null', ['├']],
    ]);
    expect(byId(test.view.render(test.cx), 'finished-toggle-local')).toBeDefined();
    (test.view.spiderShowFinished ??= new Set()).add('local');
    expect(shape()).toEqual([
      ['run', ['├']], ['nested-live', ['│', '├']], ['nested-finished', ['│', '├']],
      ['group:run', ['│', '└']], ['root-live', ['├']], ['group:null', ['├']],
    ]);
    test.view.expandedConsoleGroups.add(consoleKey('local', 'run'));
    test.view.expandedConsoleGroups.add(consoleKey('local'));
    const expandedKeys = tree().map((entry: any) => entry.group ? `group:${entry.group.parentKey}` : entry.t.key);
    expect(expandedKeys).toEqual(['run', 'nested-live', 'nested-finished', 'group:run', 'nested-console', 'root-live', 'group:null', 'root-console']);
    expect(shape().find((entry: any) => entry[0] === 'nested-console')).toEqual(['nested-console', ['│', '', '└']]);
    expect(shape().find((entry: any) => entry[0] === 'root-console')).toEqual(['root-console', ['│', '└']]);
    const root = test.view.render(test.cx);
    const ids = byId(root, 'ag-list')!.children.flatMap(all).map(node => node.id);
    expect(ids).toContain('sub-root-console');
    expect(ids.indexOf('sub-root-console')).toBeLessThan(ids.indexOf('finished-toggle-local'));
  });

  it(`${version}: keeps a subagent's console group last when its finished child is revealed`, async () => {
    const test = fixture(version);
    seedConsoles(test);
    test.nativeTerminals.push(
      { ...terminal('nested-child'), parent: 'subviewer', name: 'Nested child' },
      { ...terminal('box-4.invalid/nested-old', { 'spider.kind': 'remote-console', 'spider.machine': 'box-4.invalid', 'spider.run': 'run-local', 'spider.session': 'session-one' }), parent: 'subviewer', state: 'finished', finishedAt: Date.now(), exitCode: 0, reason: 'exited' },
    );
    test.view.expandedSubagents.add('run-local');
    await test.ready();
    let root = test.view.render(test.cx);
    expect(byId(root, 'finished-toggle-local')).toBeDefined();
    byId(root, 'finished-toggle-local')!.events.on_click({}, test.cx);
    root = test.view.render(test.cx);
    byId(root, consoleId('local', 'run-local'))!.events.on_click({}, test.cx);
    const tree = test.view.tree(test.nativeTerminals, 'local');
    const order = tree.map((entry: any) => entry.group ? `group:${entry.group.parentKey}` : entry.t.key);
    expect(order.indexOf('nested-child')).toBeLessThan(order.indexOf('group:run-local'));
    expect(order.indexOf('console:box-4.invalid/nested-old')).toBeGreaterThan(order.indexOf('group:run-local'));
    expect(tree.find((entry: any) => entry.group?.parentKey === 'run-local').lines.at(-1)).toBe('└');
    expect(tree.find((entry: any) => entry.t?.key === 'console:box-4.invalid/nested-old').lines.at(-1)).toBe('└');
    root = test.view.render(test.cx);
    const ids = byId(root, 'ag-list')!.children.flatMap(all).map(node => node.id);
    expect(ids.indexOf('sub-console:box-4.invalid/nested-old')).toBeLessThan(ids.indexOf('finished-toggle-local'));
  });

  it(`${version}: draws a console group as the last child without a finished toggle`, async () => {
    const test = fixture(version);
    seedConsoles(test);
    await test.ready();
    const tree = test.view.tree(test.nativeTerminals, 'local');
    expect(test.view.spiderHiddenFinished.get('local')).toBe(0);
    expect(tree.at(-1).group.parentKey).toBeNull();
    expect(tree.at(-1).lines).toEqual(['└']);
  });

  it(`${version}: draws expanded console children beneath their groups`, async () => {
    const test = fixture(version);
    seedConsoles(test);
    test.view.expandedSubagents.add('run-local');
    await test.ready();
    test.view.expandedConsoleGroups.add(consoleKey('local', 'run-local'));
    test.view.expandedConsoleGroups.add(consoleKey('local'));
    test.view.expandedConsoles.add('console:box-4.invalid/console-a');
    const tree = test.view.tree(test.nativeTerminals, 'local');
    const nestedGroup = tree.find((entry: any) => entry.group?.parentKey === 'run-local');
    const nested = tree.find((entry: any) => entry.t?.key === 'console:box-4.invalid/nested');
    const group = tree.find((entry: any) => entry.group?.parentKey === null);
    const console = tree.find((entry: any) => entry.t?.key === 'console:box-4.invalid/console-a');
    expect(nestedGroup.lines).toEqual(['│', '└']);
    expect(nested.lines).toEqual(['│', '', '└']);
    expect(group.lines).toEqual(['└']);
    expect(console.lines).toEqual(['', '├']);
    expect(tree.find((entry: any) => entry.t?.key === 'job-a').lines).toEqual(['', '│', '└']);
  });

  it(`${version}: keeps connector parents distinct when a subagent key matches a group key`, async () => {
    const key = consoleKey('local');
    const make = (name: string, kind: string, parentKey: string | null, depth: number) => ({
      key: name, kind, parentKey, depth, retained: false, name, address: name, originalAddress: name,
      status: 'working', finishedAt: null, terminal: terminal(name), action: null,
    });
    const rows = [make(key, 'subagent', null, 0), make('nested-child', 'native', key, 1), make('console-a', 'console', null, 0)];
    const test = fixture(version, { ports: { projectAgentChildren: () => rows } });
    test.view.expandedSubagents.add(key);
    await test.ready();
    test.view.expandedConsoleGroups.add(key);
    const tree = test.view.tree(test.nativeTerminals, 'local');
    expect(tree.find((entry: any) => entry.t?.key === 'nested-child').lines).toEqual(['│', '└']);
    expect(tree.find((entry: any) => entry.t?.key === 'console-a').lines).toEqual(['', '└']);
  });

  it(`${version}: uses the subagent chevron and a console icon with the count pill`, async () => {
    const test = fixture(version);
    seedConsoles(test);
    test.nativeTerminals.push({ ...terminal('box-4.invalid/old', { 'spider.kind': 'remote-console', 'spider.machine': 'box-4.invalid' }), parent: 'local', state: 'finished', finishedAt: Date.now(), exitCode: 0, reason: 'exited' });
    test.view.expandedSubagents.add('run-local');
    await test.ready();
    let root = test.view.render(test.cx);
    const check = (open: boolean) => {
      const group = byId(root, consoleId('local'))!, sibling = byId(root, 'sub-run-local')!;
      const icon = `mods/spider-chrome/chevron-${open ? 'down' : 'right'}.svg`;
      const caret = group.children.flatMap(all).find(node => node.svg === icon)!;
      const reference = sibling.children.flatMap(all).find(node => node.svg === 'mods/spider-chrome/chevron-down.svg')!;
      expect(caret).toBeDefined();
      expect(reference).toBeDefined();
      expect(call(caret, 'size')).toEqual([11]);
      expect(svgColumn(group, icon).x).toEqual(svgColumn(sibling, 'mods/spider-chrome/chevron-down.svg').x);
      expect(call(group, 'pl')).toEqual(call(sibling, 'pl'));
      expect(call(group, 'gap')).toEqual(call(sibling, 'gap'));
      expect(group.children.flatMap(all).some(node => node.svg === 'mods/spider-agents/list.svg')).toBe(true);
      expect(group.children.flatMap(all).flatMap(node => node.children)).not.toContain('Consoles');
      const pill = byId(root, `console-group-count:${encodeURIComponent(consoleKey('local'))}`)!;
      expect(pill.children).toContain(open ? '3' : '2');
      expect(call(pill, 'h')).toEqual([16]);
      expect(call(pill, 'bg')).toEqual([palette.hover]);
      expect(call(group, 'accessibility_label')).toEqual([`Consoles, ${open ? 3 : 2}, ${open ? 'expanded' : 'collapsed'}`]);
      expect(call(group, 'tooltip')).toEqual([open ? 'Hide consoles' : 'Show consoles']);
    };
    check(false);
    byId(root, consoleId('local'))!.events.on_click({}, test.cx);
    byId(root, 'finished-toggle-local')!.events.on_click({}, test.cx);
    root = test.view.render(test.cx);
    check(true);
  });

  it(`${version}: renders an icon rather than text on the console group`, async () => {
    const test = fixture(version);
    seedConsoles(test);
    await test.ready();
    const group = byId(test.view.render(test.cx), consoleId('local'))!;
    const parts = group.children.flatMap(all);
    expect(parts.some(node => node.svg === 'mods/spider-agents/list.svg')).toBe(true);
    expect(parts.flatMap(node => node.children)).not.toContain('Consoles');
    expect(parts.flatMap(node => node.children)).toContain('2');
  });

  it(`${version}: keeps the descriptive count and tooltip for multiple consoles`, async () => {
    const test = fixture(version);
    seedConsoles(test);
    test.nativeTerminals.push(
      { ...terminal('box-1.invalid/console-extra', { 'spider.kind': 'remote-console', 'spider.machine': 'box-1.invalid' }), parent: 'local' },
      { ...terminal('box-4.invalid/console-extra', { 'spider.kind': 'remote-console', 'spider.machine': 'box-4.invalid' }), parent: 'local' },
    );
    await test.ready();
    let root = test.view.render(test.cx);
    const closed = byId(root, consoleId('local'))!;
    expect(call(closed, 'accessibility_label')).toEqual(['Consoles, 4, collapsed']);
    expect(call(closed, 'tooltip')).toEqual(['Show consoles']);
    const pill = byId(root, `console-group-count:${encodeURIComponent(consoleKey('local'))}`)!;
    expect(pill.children).toContain('4');
    expect(call(pill, 'px')).toEqual([6]);
    expect(call(pill, 'h')).toEqual([16]);
    expect(call(pill, 'rounded')).toEqual([999]);
    expect(call(pill, 'text_size')).toEqual([10]);
    expect(call(pill, 'bg')).toEqual([palette.hover]);
    closed.events.on_click({}, test.cx);
    root = test.view.render(test.cx);
    expect(call(byId(root, consoleId('local'))!, 'accessibility_label')).toEqual(['Consoles, 4, expanded']);
    expect(call(byId(root, consoleId('local'))!, 'tooltip')).toEqual(['Hide consoles']);
  });

  it(`${version}: uses the subagent open chevron for expanded consoles`, async () => {
    const test = fixture(version);
    seedConsoles(test);
    await test.ready();
    let root = test.view.render(test.cx);
    byId(root, consoleId('local'))!.events.on_click({}, test.cx);
    root = test.view.render(test.cx);
    expect(byId(root, consoleId('local'))!.children.flatMap(all).some(node => node.svg === 'mods/spider-chrome/chevron-down.svg')).toBe(true);
  });

  it(`${version}: puts the machine pill immediately after each console icon and keeps the status at the end`, async () => {
    const test = fixture(version);
    seedConsoles(test);
    await test.ready();
    let root = test.view.render(test.cx);
    byId(root, consoleId('local'))!.events.on_click({}, test.cx);
    root = test.view.render(test.cx);
    const row = byId(root, 'sub-console:box-4.invalid/console-a')!;
    const parts = row.children.map(value => recorded.get(value as object)).filter((value): value is Node => Boolean(value));
    const icon = parts.findIndex(node => node.children.flatMap(all).some(child => child.svg === 'mods/spider-agents/list.svg'));
    const pill = parts.findIndex(node => node.id === 'child-machine:console:box-4.invalid/console-a');
    expect(icon).toBeGreaterThanOrEqual(0);
    expect(pill).toBe(icon + 1);
    expect(parts[pill].children).toContain('box-4.invalid');
    expect(parts.slice(0, pill).some(node => call(node, 'flex_1'))).toBe(false);
    expect(parts.slice(pill + 1, -1).some(node => call(node, 'flex_1'))).toBe(true);
    expect(call(parts.at(-1)!, 'frames')).toBeDefined();
    expect(call(parts.at(-1)!, 'size')).toEqual([12]);
    expect(row.children.flatMap(all).flatMap(node => node.children)).not.toContain('Console');
    expect(call(row, 'tooltip')).toEqual(['Console on box-4.invalid']);
    expect(call(row, 'accessibility_label')).toEqual(['Console on box-4.invalid']);
  });

  it(`${version}: labels a local console with the hostname`, async () => {
    const test = fixture(version);
    test.nativeTerminals.push({ ...terminal('local-console', { 'spider.kind': 'remote-console' }), parent: 'local' });
    await test.ready();
    let root = test.view.render(test.cx);
    const group = byId(root, consoleId('local'));
    expect(group).toBeDefined();
    group!.events.on_click({}, test.cx);
    root = test.view.render(test.cx);
    const row = byId(root, 'sub-console:local-console')!;
    const pill = byId(root, 'child-machine:console:local-console')!;
    expect(pill.children).toContain('desk-fixture');
    expect(call(pill, 'bg')).toEqual([palette.hover]);
    expect(call(row, 'tooltip')).toEqual(['Console on desk-fixture']);
    expect(call(row, 'accessibility_label')).toEqual(['Console on desk-fixture']);
  });

  it(`${version}: keeps remote focus available when the first machine observation fails`, async () => {
    const test = fixture(version, { ports: { hc: async () => ({ code: 1, stdout: '', stderr: 'offline' }) } });
    await test.ready();
    const row = byId(test.view.render(test.cx), 'ag-box-1.invalid/unpinned')!;
    expect(row.events.on_click).toBeDefined();
    row.events.on_click?.();
    expect(test.commands).toContainEqual(['pane.focus', { pane: 'p1' }]);
  });

  it(`${version}: restores the space and pinned heading caret, glyph slot, inset and thread stem`, async () => {
    const test = fixture(version);
    await test.ready();
    test.state.set('agents.sort', 'grouped');
    const root = test.view.render(test.cx);
    for (const id of ['sp-s1', 'pinned']) {
      const heading = byId(root, id)!;
      const parts = heading.children.flatMap(all);
      expect(call(heading, 'pl')).toEqual([40]);
      expect(call(byId(root, `group-fold-${id}`) ?? { calls: [] } as any, 'left')).toEqual([4]);
      expect(parts.some(node => node.svg === 'mods/spider-chrome/chevron-down.svg')).toBe(true);
      const stem = parts.find(node => call(node, 'top')?.[0] === 26 && call(node, 'w')?.[0] === 1);
      expect(stem && call(stem, 'left')).toEqual([23.5]);
      expect(stem && call(stem, 'bottom')).toEqual([0]);
    }
    const glyph = byId(root, 'sp-s1')!.children.flatMap(all).find(node => node.svg?.startsWith('mods/spider-agents/space-'));
    expect(glyph && call(glyph, 'left')).toEqual([17]);
    expect(glyph && call(glyph, 'size')).toEqual([14]);
  });




  it(`${version}: restores all folded space pills and blocked native child attention`, async () => {
    const test = fixture(version);
    seedConsoles(test);
    test.view.spiderFeeds[0].runs = { rows: [], total: 0, truncated: false };
    const blockedChild = test.nativeTerminals.find(row => row.address === 'subviewer');
    blockedChild.labels = {}; blockedChild.status = 'blocked';
    await test.ready();
    test.state.set('agents.sort', 'grouped');
    test.view.folded.add('sp-s1');
    const root = test.view.render(test.cx);
    for (const [kind, count, icon] of [
      ['agents', '3', 'mods/spider-tabs/spider.svg'],
      ['subagents', '1', 'mods/spider-agents/bot.svg'],
      ['consoles', '2', 'mods/spider-chrome/terminal.svg'],
    ]) {
      const pill = byId(root, `group-count-${kind}-sp-s1`);
      expect(pill?.children).toContain(count);
      expect(pill?.children.flatMap(all).some(node => node.svg === icon)).toBe(true);
      expect(pill && call(pill, 'bg')).toEqual([palette.hover]);
    }
    expect(call(byId(root, 'group-count-subagents-sp-s1') ?? { calls: [] } as any, 'text_color')).toEqual([palette.blocked]);
    expect(byId(root, 'sp-s1')!.children.flatMap(all).some(node => call(node, 'bg')?.[0] === palette.blocked + '26')).toBe(true);
    expect(byId(root, 'sp-s1')!.children.flatMap(all).some(node => node.svg === 'mods/spider-chrome/chevron-right.svg')).toBe(true);
    expect(byId(root, 'ag-local')).toBeUndefined();
  });

  it(`${version}: a folded machine signals blocked members and native children`, async () => {
    const test = fixture(version);
    seedConsoles(test);
    test.view.spiderFeeds[0].runs = { rows: [], total: 0, truncated: false };
    test.nativeAgents[1].status = 'blocked';
    const blockedChild = test.nativeTerminals.find(row => row.address === 'subviewer');
    blockedChild.labels = {}; blockedChild.status = 'blocked';
    await test.ready();
    test.view.foldedMachines.add('machine:');
    const root = test.view.render(test.cx);
    expect(call(byId(root, 'machine-subagents-local')!, 'text_color')).toEqual([palette.blocked]);
    expect(call(byId(root, 'machine-agents-local')!, 'text_color')).toEqual([palette.blocked]);
    expect(byId(root, 'machine:')!.children.flatMap(all).some(node => call(node, 'bg')?.[0] === palette.blocked + '26')).toBe(true);
  });

  it.each([true, false])(`${version}: a blocked unknown viewer does not count or raise folded attention (model: %s)`, async enabled => {
    const test = fixture(version);
    test.view.spiderModelEnabled = enabled;
    if (!enabled) test.view.spiderModel = null;
    seedConsoles(test);
    test.view.spiderFeeds[0].runs = { rows: [], total: 0, truncated: false };
    const viewer = test.nativeTerminals.find(row => row.address === 'subviewer');
    viewer.status = 'blocked';
    test.nativeTerminals.push({ ...terminal('native-working'), parent: 'local', status: 'working' });
    await test.ready();
    test.state.set('agents.sort', 'grouped');
    test.view.folded.add('sp-s1');
    let root = test.view.render(test.cx);
    expect(byId(root, 'group-count-subagents-sp-s1')!.children).toContain('1');
    expect(call(byId(root, 'group-count-subagents-sp-s1')!, 'text_color')).not.toEqual([palette.blocked]);
    test.state.set('agents.sort', 'machine');
    test.view.foldedMachines.add('machine:');
    root = test.view.render(test.cx);
    expect(byId(root, 'machine-subagents-local')!.children).toContain('1');
    expect(call(byId(root, 'machine-subagents-local')!, 'text_color')).not.toEqual([palette.blocked]);
    viewer.labels = {};
    root = test.view.render(test.cx);
    expect(call(byId(root, 'machine-subagents-local')!, 'text_color')).toEqual([palette.blocked]);
  });

  it(`${version}: folded machine attention includes blocked and failed agents without children`, async () => {
    const test = fixture(version);
    await test.ready();
    test.view.foldedMachines.add('machine:');
    for (const status of ['blocked', 'error']) {
      test.nativeAgents[1].status = status;
      const root = test.view.render(test.cx);
      expect(call(byId(root, 'machine-agents-local')!, 'text_color')).toEqual([palette.blocked]);
      expect(byId(root, 'machine:')!.children.flatMap(all).some(node => call(node, 'bg')?.[0] === palette.blocked + '26')).toBe(true);
    }
  });

  it(`${version}: a stale Reconnect control cannot tear down a newly connected machine`, async () => {
    const test = fixture(version);
    await test.ready();
    const reconnect = byId(test.view.render(test.cx), 'machine-reconnect-box-2.invalid')!;
    test.inventory[1].state = 'connected';
    await test.view.spiderConnections.refresh();
    await reconnect.events.on_click({}, test.cx);
    expect(test.hcCalls.filter(args => args[1] === 'rm' || args[1] === 'add')).toEqual([]);
  });

  it(`${version}: each folded space count pill opens the group in one click`, async () => {
    const test = fixture(version);
    seedConsoles(test);
    await test.ready();
    test.state.set('agents.sort', 'grouped');
    for (const kind of ['agents', 'subagents', 'consoles']) {
      test.view.folded.add('sp-s1');
      const root = test.view.render(test.cx);
      byId(root, `group-count-${kind}-sp-s1`)!.events.on_click({}, test.cx);
      expect(byId(test.view.render(test.cx), 'ag-local')).toBeDefined();
    }
  });

  it(`${version}: offers Reconnect only for disconnected or rebuilt machines`, async () => {
    const test = fixture(version);
    await test.ready();
    let root = test.view.render(test.cx);
    expect(byId(root, 'machine-reconnect-box-1.invalid')).toBeUndefined();
    expect(byId(root, 'machine-reconnect-box-3.invalid')).toBeUndefined();
    expect(byId(root, 'machine-reconnect-box-2.invalid')).toBeDefined();
    test.inventory[1].state = 'unreachable';
    await test.view.spiderConnections.refresh();
    root = test.view.render(test.cx);
    expect(byId(root, 'machine-reconnect-box-2.invalid')).toBeDefined();
  });

  it(`${version}: a saved repair never offers Reconnect on a needs-login machine`, async () => {
    const saved = new Map([['machines.reconnecting', JSON.stringify({ 'box-3.invalid': {
      machine: { name: 'box-3.invalid', state: 'needs_login', target: 'ssh-three.invalid' }, removed: true, busy: false, error: 'login required',
    } })]]);
    const test = fixture(version, { ports: { localStorage: {
      getItem: (key: string) => saved.get(key) ?? null,
      setItem: (key: string, value: string) => saved.set(key, value), removeItem: (key: string) => saved.delete(key),
    } } });
    await test.ready();
    const root = test.view.render(test.cx);
    expect(Boolean(byId(root, 'machine-reconnect-box-3.invalid'))).toBe(false);
    expect(byId(root, 'machine-login-copy-box-3.invalid')).toBeDefined();
  });

  it(`${version}: checks clipboard support on the event context, not the render context`, async () => {
    const test = fixture(version);
    await test.ready();
    const renderCx = { ...test.cx, write_to_clipboard: undefined };
    const root = test.view.render(renderCx);
    expect(texts(root)).not.toContain("Copy isn't available in this Herdr version");
    const copy = byId(root, 'machine-login-copy-box-3.invalid');
    expect(copy).toBeDefined();
    copy?.events.on_click({}, test.cx);
    expect(test.copied).toEqual(['hc machine login box-3.invalid']);
  });

  it(`${version}: native next and previous navigation follows the visible grouping`, async () => {
    const orders: string[][] = [];
    const test = fixture(version, { ports: { setAgentOrder: (order: string[]) => orders.push(order) } });
    await test.ready();
    for (const sort of ['machine', 'grouped', 'priority']) {
      test.state.set('agents.sort', sort);
      const root = test.view.render(test.cx);
      const visible = all(root).filter(node => node.id?.startsWith('ag-') && node.id !== 'ag-list' && node.id !== 'ag-sort').map(node => node.id!.slice(3));
      expect(orders.at(-1)).toEqual(visible);
    }
  });

  it(`${version}: a machine named local does not collide with local machine element ids`, async () => {
    const test = fixture(version);
    test.inventory.push({ name: 'local', id: 'remote-local', state: 'connected', target: 'ssh-local.invalid' });
    test.layouts.push({ name: 'local', layout: 'ready' });
    test.nativeAgents.push(agent('local/owner', 'remote-local-pane'));
    test.nativeTerminals.push(terminal('local/owner'));
    await test.ready();
    test.view.foldedMachines.add('machine:');
    test.view.foldedMachines.add('machine:local');
    const root = test.view.render(test.cx);
    const ids = all(root).flatMap(node => node.id ? [node.id] : []);
    expect(ids.length).toBe(new Set(ids).size);
    expect(byId(root, 'machine-dot-local')).toBeDefined();
    expect(byId(root, 'machine-dot-remote:local')).toBeDefined();
    expect(byId(root, 'machine-agents-remote:local')?.children).toContain('1');
  });

  it(`${version}: one click on the folded agent consoles pill reveals its consoles group`, async () => {
    const test = fixture(version);
    seedConsoles(test);
    await test.ready();
    test.view.folded.add('local');
    let root = test.view.render(test.cx);
    byId(root, 'console-count-local')!.events.on_click({}, test.cx);
    root = test.view.render(test.cx);
    expect(byId(root, 'sub-console:box-4.invalid/console-a')).toBeDefined();
    expect(call(byId(root, consoleId('local'))!, 'accessibility_label')).toEqual(['Consoles, 2, expanded']);
  });

  it(`${version}: the consoles caret shares the subagent column in priority sort`, async () => {
    const test = fixture(version);
    seedConsoles(test);
    test.view.expandedSubagents.add('run-local');
    await test.ready();
    test.state.set('agents.sort', 'priority');
    const root = test.view.render(test.cx);
    const group = byId(root, consoleId('local'))!;
    const caret = group.children.flatMap(all).find(node => node.svg === 'mods/spider-chrome/chevron-right.svg')!;
    const icon = group.children.flatMap(all).find(node => node.svg === 'mods/spider-agents/list.svg');
    expect(call(caret, 'size')).toEqual([11]);
    expect(icon).toBeDefined();
    expect(svgColumn(group, 'mods/spider-chrome/chevron-right.svg').x).toEqual(svgColumn(byId(root, 'sub-run-local')!, 'mods/spider-chrome/chevron-down.svg').x);
    expect(call(group, 'pl')).toEqual([66]);
    expect(group.children.flatMap(all).some(node => node.svg === 'mods/spider-chrome/terminal.svg')).toBe(false);
  });

  it(`${version}: replays malformed agent rows as a muted diagnostic and recovers`, async () => {
    const test = fixture(version);
    await test.ready();
    test.nativeAgents.push({ ...agent('bad', 'bad-pane'), title: {} } as any);
    const root = test.view.render(test.cx);
    expect(byId(root, 'ag-local')).toBeDefined();
    expect(byId(root, 'ag-bad')).toBeUndefined();
    const diagnostic = all(root).find(node => node.children.includes('Some agent rows unavailable (agent)'))!;
    expect(call(diagnostic, 'text_color')).toEqual([palette.dim]);
    test.nativeAgents.pop();
    expect(texts(test.view.render(test.cx)).join(' ')).not.toContain('Some agent rows unavailable');
    expect(test.view.spiderRenderRows).toBeNull();
    expect(test.view.spiderRenderSnapshot).toBeNull();
  });

  it(`${version}: isolates a child builder failure with the muted content-free diagnostic`, async () => {
    const test = fixture(version);
    test.nativeTerminals.push({ ...terminal('good-child'), parent: 'local', name: 'Good child' }, { ...terminal('bad-child'), parent: 'local', name: 'Bad child' });
    await test.ready();
    const render = test.view.subRow.bind(test.view);
    test.view.subRow = (...args: any[]) => { if (args[1].t.key === 'bad-child') throw Error('SECRET'); return render(...args); };
    const root = test.view.render(test.cx);
    expect(byId(root, 'ag-local')).toBeDefined();
    expect(byId(root, 'sub-good-child')).toBeDefined();
    expect(byId(root, 'sub-bad-child')).toBeUndefined();
    const diagnostic = all(root).find(node => node.children.includes('Some agent rows unavailable (child)'))!;
    expect(call(diagnostic, 'text_color')).toEqual([palette.dim]);
    expect(texts(root).join(' ')).not.toContain('SECRET');
  });

  it(`${version}: validates projected children before folded console grouping`, async () => {
    const good = { key: 'good', kind: 'native', depth: 0, name: 'Good child', address: 'good', parentKey: null, status: 'working', retained: false, terminal: null };
    const test = fixture(version, { ports: { projectAgentChildren: () => [null, { ...good, key: 'bad', depth: Infinity }, good] } });
    await test.ready();
    const root = test.view.render(test.cx);
    expect(byId(root, 'sub-good')).toBeDefined();
    expect(byId(root, 'sub-bad')).toBeUndefined();
    expect(texts(root)).toContain('Some agent rows unavailable (child)');
    test.view.foldedMachines.add('machine:');
    expect(() => test.view.render(test.cx)).not.toThrow();
  });

  it(`${version}: retains a key caption for an empty-name run with no viewer`, async () => {
    const test = fixture(version);
    await test.ready();
    const parsed = feed.parseFeed(JSON.stringify({ ...emptyRunName, updatedAt: Date.now(),
      owner: { ...emptyRunName.owner, terminal: { ...emptyRunName.owner.terminal, address: 'local', terminalId: 'local' } } }));
    expect(parsed).not.toBeNull();
    test.view.spiderFeeds = [parsed];
    let root = test.view.render(test.cx);
    expect(byId(root, 'sub-empty-run')).toBeDefined();
    expect(texts(root)).toContain('empty-run');
    expect(texts(root).join(' ')).not.toContain('Some agent rows unavailable');
    test.view.spiderFeeds[0].runs.rows.push(null);
    root = test.view.render(test.cx);
    expect(byId(root, 'sub-empty-run')).toBeDefined();
    expect(texts(root)).toContain('Some agent rows unavailable (run)');
  });

  it(`${version}: rejects malformed terminal and feed neighbors before child projection`, async () => {
    const test = fixture(version);
    test.nativeTerminals.push(null, { ...terminal('good-child'), parent: 'local', name: 'Good child' });
    await test.ready();
    test.view.spiderFeeds = [{ owner: null }];
    const root = test.view.render(test.cx);
    expect(byId(root, 'ag-local')).toBeDefined();
    expect(byId(root, 'sub-good-child')).toBeDefined();
    expect(texts(root)).toContain('Some agent rows unavailable (feed, terminal)');
  });

  it(`${version}: isolates a root builder failure while keeping other machine members`, async () => {
    const test = fixture(version);
    await test.ready();
    const status = test.view.status.bind(test.view);
    test.view.status = (...args: any[]) => { if (args[1].address === 'local') throw Error('SECRET'); return status(...args); };
    const root = test.view.render(test.cx);
    expect(byId(root, 'ag-local')).toBeUndefined();
    expect(byId(root, 'ag-box-1.invalid/pinned')).toBeDefined();
    expect(texts(root)).toContain('Some agent rows unavailable (agent)');
    expect(texts(root).join(' ')).not.toContain('SECRET');
  });

  it(`${version}: uses one validated snapshot throughout machine and parked projections`, async () => {
    let reads = 0, machineReads = 0;
    const test = fixture(version, { ports: {
      terminals: () => ++reads === 1 ? [terminal('local'), { ...terminal('good-child'), parent: 'local', name: 'Good child' }] : [null],
      machines: () => ++machineReads === 1 ? [{ name: null, layout: 'ready' }, { name: 'box-1.invalid', layout: 'ready' }] : [null],
    } });
    await test.ready();
    const root = test.view.render(test.cx);
    expect(byId(root, 'ag-local')).toBeDefined();
    expect(byId(root, 'ag-box-1.invalid/pinned')).toBeDefined();
    expect(byId(root, 'sub-good-child')).toBeDefined();
    expect(reads).toBe(1);
    expect(machineReads).toBe(1);
  });

  it(`${version}: guards group headings, console rows and the finished toggle independently`, async () => {
    const test = fixture(version, { ports: { svg: (path: string) => { if (path.endsWith('/monitor.svg')) throw Error('SECRET'); return element(path); } } });
    seedConsoles(test);
    await test.ready();
    test.view.consoleGroupRow = () => { throw Error('SECRET'); };
    test.view.finishedToggle = () => { throw Error('SECRET'); };
    const root = test.view.render(test.cx);
    expect(byId(root, 'ag-local')).toBeDefined();
    expect(byId(root, 'ag-box-1.invalid/pinned')).toBeDefined();
    expect(texts(root)).toContain('Some agent rows unavailable (child, finished, group)');
    expect(texts(root).join(' ')).not.toContain('SECRET');
  });

  it(`${version}: keeps the muted fallback for an iconless agent`, async () => {
    const test = fixture(version);
    test.nativeAgents[1].program = { name: 'Custom', key: 'custom' };
    await test.ready();
    const root = test.view.render(test.cx);
    expect(byId(root, 'ag-local')).toBeDefined();
    expect(byId(root, 'ag-local')!.children.flatMap(all).some(node => node.svg === 'mods/spider-chrome/terminal.svg')).toBe(true);
    expect(texts(root).join(' ')).not.toContain('Some agent rows unavailable');
  });

  it(`${version}: normalizes primitive numeric titles without discarding the agent`, async () => {
    const test = fixture(version);
    test.spaces[0].tabs[0].name = 42 as any;
    test.nativeAgents.forEach(item => { item.title = 42 as any; });
    await test.ready();
    const root = test.view.render(test.cx);
    expect(byId(root, 'ag-local')).toBeDefined();
    expect(texts(root)).toContain('42');
    expect(texts(root).join(' ')).not.toContain('Some agent rows unavailable');
  });

  it(`${version}: groups native agents once per machine, retaining pin order and proxy ownership`, async () => {
    const test = fixture(version);
    await test.ready();
    const root = test.view.render(test.cx);
    const list = byId(root, 'ag-list')!;
    const ids = list.children.flatMap(all).map(node => node.id).filter(Boolean);
    expect(ids.filter(id => id?.startsWith('machine:'))).toEqual(['machine:', 'machine:box-1.invalid', 'machine:box-4.invalid', 'machine:box-2.invalid', 'machine:box-3.invalid', 'machine:box-5.invalid']);
    expect(ids.filter(id => id === 'ag-box-1.invalid/pinned')).toHaveLength(1);
    expect(ids.indexOf('ag-box-1.invalid/pinned')).toBeLessThan(ids.indexOf('ag-box-1.invalid/unpinned'));
    expect(ids.indexOf('ag-proxy')).toBeGreaterThan(ids.indexOf('machine:box-2.invalid'));
    expect(ids.indexOf('ag-proxy')).toBeLessThan(ids.indexOf('machine:box-3.invalid'));
    expect(texts(root)).toContain('desk-fixture');
    expect(test.hcCalls.filter(args => args[1] === 'rm' || args[1] === 'add')).toEqual([]);
  });

  it(`${version}: focuses an agent's existing pane in a remote-owned space`, async () => {
    const test = fixture(version);
    Object.assign(test.nativeAgents[0], { space: 'remote-space', space_name: 'Remote' });
    test.spaces.push({ id: 'remote-space', index: 2, name: 'Remote', machine: 'box-1.invalid', active: false, tabs: [] } as any);
    await test.ready();
    const root = test.view.render(test.cx);
    byId(root, 'ag-box-1.invalid/unpinned')!.events.on_click();
    expect(test.commands).toContainEqual(['pane.focus', { pane: 'p1' }]);
    expect(test.commands.filter(([name]) => name === 'space.move' || name === 'space.new')).toEqual([]);
  });


  it(`${version}: disables a disconnected remote pane but keeps a local proxy selectable`, async () => {
    const test = fixture(version);
    test.inventory[0].state = 'disconnected';
    test.layouts.find(item => item.name === 'box-1.invalid')!.layout = 'unavailable';
    await test.ready();
    let root = test.view.render(test.cx);
    const remote = byId(root, 'ag-box-1.invalid/unpinned')!;
    expect(remote).toBeDefined();
    expect(remote.events.on_click).toBeUndefined();
    byId(root, 'ag-proxy')!.events.on_click();
    expect(test.commands.filter(([name]) => name === 'pane.focus')).toEqual([['pane.focus', { pane: 'p4' }]]);
    test.failRemote();
    await test.view.spiderConnections.refresh();
    root = test.view.render(test.cx);
    expect(byId(root, 'ag-box-1.invalid/unpinned')!.events.on_click).toBeUndefined();
  });

  it(`${version}: rechecks a remote row when its machine disconnects before the click`, async () => {
    const test = fixture(version);
    await test.ready();
    const row = byId(test.view.render(test.cx), 'ag-box-1.invalid/unpinned')!;
    expect(row.events.on_click).toBeDefined();
    test.inventory[0].state = 'needs_login';
    await test.view.spiderConnections.refresh();
    row.events.on_click();
    expect(test.commands.filter(([name]) => name === 'pane.focus')).toEqual([]);
  });

  it(`${version}: gives every known idle machine a dot, dims failed observations, and copies login guidance`, async () => {
    const test = fixture(version);
    await test.ready();
    let root = test.view.render(test.cx);
    expect(call(byId(root, 'machine-dot-local')!, 'bg')).toEqual([palette.ansi2]);
    expect(call(byId(root, 'machine-dot-remote:box-1.invalid')!, 'bg')).toEqual([palette.ansi2]);
    expect(call(byId(root, 'machine-dot-remote:box-2.invalid')!, 'bg')).toEqual([palette.dim]);
    expect(call(byId(root, 'machine-dot-remote:box-3.invalid')!, 'bg')).toEqual([palette.dim]);
    expect(call(byId(root, 'machine-dot-remote:box-4.invalid')!, 'bg')).toEqual([palette.ansi2]);
    expect(call(byId(root, 'machine-dot-remote:box-5.invalid')!, 'bg')).toEqual([palette.dim]);
    const localHeading = byId(root, 'machine:')!, remoteHeading = byId(root, 'machine:box-3.invalid')!;
    expect(localHeading.children.flatMap(all).some(node => node.svg === 'mods/spider-chrome/monitor.svg')).toBe(true);
    expect(remoteHeading.children.flatMap(all).some(node => node.svg === 'mods/spider-chrome/server.svg')).toBe(true);
    expect(call(localHeading, 'tooltip')).toEqual(['desk-fixture · connected']);
    expect(call(remoteHeading, 'tooltip')).toEqual(['box-3.invalid · needs login']);
    expect(byId(root, 'machine-reconnect-local')).toBeUndefined();
    byId(root, 'machine-login-copy-box-3.invalid')!.events.on_click({}, test.cx);
    expect(test.copied).toEqual(['hc machine login box-3.invalid']);
    test.failRemote();
    await test.view.spiderConnections.refresh();
    root = test.view.render(test.cx);
    expect(call(byId(root, 'machine-dot-remote:box-1.invalid')!, 'bg')).toEqual([palette.dim]);
    expect(call(byId(root, 'machine-dot-local')!, 'bg')).toEqual([palette.ansi2]);
    expect(test.snapshots.at(-1).machines.find((item: any) => item.name === 'box-1.invalid')).toEqual({ name: 'box-1.invalid', layout: 'unavailable' });
    expect(test.hcCalls.filter(args => args[1] === 'rm' || args[1] === 'add')).toEqual([]);
  });

  it(`${version}: offers selectable login guidance when clipboard support is absent`, async () => {
    const test = fixture(version, { clipboard: false });
    await test.ready();
    let root = test.view.render(test.cx);
    byId(root, 'machine-login-copy-box-3.invalid')?.events.on_click({}, test.cx);
    root = test.view.render(test.cx);
    const login = byId(root, 'machine-login-text-box-3.invalid')!;
    expect(call(login, 'selectable')).toEqual([true]);
    expect(login.children).toContain('hc machine login box-3.invalid');
    expect(texts(root)).toContain("Copy isn't available in this Herdr version");
    expect(byId(root, 'machine-login-copy-box-3.invalid')).toBeDefined();
    expect(test.copied).toEqual([]);
  });

  it(`${version}: reports a clipboard capability lost between render and click`, async () => {
    const test = fixture(version);
    await test.ready();
    let root = test.view.render(test.cx);
    const eventCx = { ...test.cx, write_to_clipboard: undefined };
    byId(root, 'machine-login-copy-box-3.invalid')!.events.on_click({}, eventCx);
    root = test.view.render(test.cx);
    expect(texts(root)).toContain("Copy isn't available in this Herdr version");
    expect(call(byId(root, 'machine-login-text-box-3.invalid')!, 'selectable')).toEqual([true]);
    expect(test.copied).toEqual([]);
  });

  it(`${version}: escapes untrusted machine names in selectable login guidance`, async () => {
    const test = fixture(version, { clipboard: false });
    test.inventory.push({ name: 'box<&', id: 'core-unsafe', state: 'needs_login', target: 'ssh-unsafe.invalid' } as any);
    test.layouts.push({ name: 'box<&', layout: 'ready' });
    await test.ready();
    const root = test.view.render(test.cx);
    byId(root, 'machine-login-copy-box<&')?.events.on_click({}, test.cx);
    const login = byId(test.view.render(test.cx), 'machine-login-text-box<&')!;
    expect(call(login, 'selectable')).toEqual([true]);
    expect(login.children).toContain('hc machine login &#39;box&lt;&amp;&#39;');
  });

  it(`${version}: falls back visibly if a clipboard write throws`, async () => {
    const test = fixture(version);
    await test.ready();
    let root = test.view.render(test.cx);
    const eventCx = { ...test.cx, write_to_clipboard: () => { throw new Error('unavailable'); } };
    expect(() => byId(root, 'machine-login-copy-box-3.invalid')!.events.on_click({}, eventCx)).not.toThrow();
    root = test.view.render(test.cx);
    expect(texts(root)).toContain("Copy isn't available in this Herdr version");
    expect(call(byId(root, 'machine-login-text-box-3.invalid')!, 'selectable')).toEqual([true]);
  });

  it(`${version}: keeps a disconnected temporary idle machine as a heading`, async () => {
    const test = fixture(version);
    test.inventory.push({ name: 'box-6.invalid', id: 'core-6', state: 'disconnected', target: 'ssh-six.invalid', temporary: true } as any);
    test.layouts.push({ name: 'box-6.invalid', layout: 'unavailable' });
    await test.ready();
    const root = test.view.render(test.cx);
    expect(byId(root, 'machine:box-6.invalid')).toBeDefined();
    expect(call(byId(root, 'machine-dot-remote:box-6.invalid')!, 'bg')).toEqual([palette.dim]);
  });

  it(`${version}: counts only live reachable children when a machine group is folded`, async () => {
    const test = fixture(version);
    test.layouts.push({ name: 'box-5.invalid', layout: 'unavailable' });
    test.nativeTerminals.push(
      { ...terminal('run-live', { 'spider.kind': 'subagent-viewer', 'spider.session': 'session-one', 'spider.run': 'run-live', 'spider.owner-core': 'local-core', 'spider.owner-terminal': 'local',
        'spider.parent-name': 'Writer', 'spider.steer': 'headless', 'spider.display-name': 'Helper', 'spider.viewer-lifetime': 'live' }), parent: 'local', status: 'working' },
      { ...terminal('box-4.invalid/console', { 'spider.kind': 'remote-console', 'spider.machine': 'box-4.invalid' }), parent: 'local' },
      { ...terminal('box-5.invalid/away', { 'spider.kind': 'remote-console', 'spider.machine': 'box-5.invalid' }), parent: 'local' },
      { ...terminal('run-old', { 'spider.kind': 'subagent-viewer', 'spider.run': 'run-old' }), parent: 'local', state: 'finished', finishedAt: Date.now(), exitCode: 0, reason: 'exited' } as any,
    );
    test.view.spiderFeeds = [{ ...emptyRunName, sessionId: 'session-one', generation: 'gen', lifecycle: 'live', updatedAt: Date.now(),
      owner: { ...emptyRunName.owner, sessionId: 'session-one', generation: 'gen', name: 'Writer', terminal: { ...emptyRunName.owner.terminal, address: 'local', terminalId: 'local', coreId: 'local-core' } },
      ipc: { address: '/fixture/socket', capabilityFile: '/fixture/cap' }, runs: { rows: [{ id: 'run-live', ownerSessionId: 'session-one', name: 'Helper', status: 'running', childMode: 'rpc', canSteer: true, viewer: null, startedAt: Date.now(), finishedAt: null, result: null }], total: 1, truncated: false } }];
    await test.ready();
    let root = test.view.render(test.cx);
    byId(root, 'machine:')!.events.on_click({}, test.cx);
    root = test.view.render(test.cx);
    expect(byId(root, 'machine-subagents-local')!.children).toContain('1');
    expect(byId(root, 'machine-consoles-local')!.children).toContain('1');
    expect(byId(root, 'machine-agents-local')!.children).toContain('1');
    expect(call(byId(root, 'machine-subagents-local')!, 'bg')).toEqual([palette.hover]);
    expect(call(byId(root, 'machine-consoles-local')!, 'bg')).toEqual([palette.hover]);
  });

  it(`${version}: reconnects only from the remote heading action`, async () => {
    const test = fixture(version);
    await test.ready();
    const root = test.view.render(test.cx);
    byId(root, 'machine:box-2.invalid')!.events.on_click({}, test.cx);
    expect(test.hcCalls.filter(args => args[1] === 'rm' || args[1] === 'add')).toEqual([]);
    await byId(root, 'machine-reconnect-box-2.invalid')!.events.on_click({}, test.cx);
    expect(test.hcCalls.filter(args => args[1] === 'rm' || args[1] === 'add')).toEqual([
      ['machine', 'rm', 'box-2.invalid', '--json'],
      ['machine', 'add', 'ssh-two.invalid', '--name', 'box-2.invalid', '--temp', '--json'],
    ]);
  });

  it(`${version}: identifies a rebuilt remote machine before explicit recovery`, async () => {
    const test = fixture(version);
    Object.assign(test.inventory[1], { state: 'unreachable', why: 'a different core answers there ("new-core")' });
    await test.ready();
    const root = test.view.render(test.cx);
    expect(byId(root, 'machine-rebuilt-box-2.invalid')!.children).toContain('Rebuilt');
    expect(call(byId(root, 'machine-rebuilt-box-2.invalid')!, 'tooltip')).toEqual(['This machine was rebuilt or replaced. Reconnect to its new core.']);
    expect(test.hcCalls.filter(args => args[1] === 'rm' || args[1] === 'add')).toEqual([]);
  });

  it(`${version}: shows a reconnect error without automatically retrying`, async () => {
    const test = fixture(version);
    test.failAdd();
    await test.ready();
    let root = test.view.render(test.cx);
    await byId(root, 'machine-reconnect-box-2.invalid')!.events.on_click({}, test.cx);
    root = test.view.render(test.cx);
    expect(byId(root, 'machine-error-box-2.invalid')!.children).toContain('login required');
    expect(call(byId(root, 'machine-reconnect-box-2.invalid')!, 'tooltip')).toEqual(['login required']);
    await test.view.spiderConnections.refresh();
    test.view.render(test.cx);
    expect(test.hcCalls.filter(args => args[1] === 'rm')).toHaveLength(1);
    expect(test.hcCalls.filter(args => args[1] === 'add')).toHaveLength(1);
  });

  it(`${version}: renders numeric titles for agents sharing a native tab`, async () => {
    const test = fixture(version);
    test.spaces[0].tabs[0].name = '42';
    test.nativeAgents.forEach(item => { item.title = '42'; });
    await test.ready();
    expect(() => test.view.render(test.cx)).not.toThrow();
    expect(texts(test.view.render(test.cx))).toContain('42');
  });

  it(`${version}: dispatches parked activation only on click and uses the verified current opener`, async () => {
    const test = fixture(version);
    const sessionId = 'session/a b';
    const target: any = { id: `session:${sessionId}`, kind: 'agent', ownerId: null, sessionId, terminal: 'box-1.invalid/owner', pane: null, space: 's1', tab: 'tab', name: 'Parked Writer', path: '/fixture', status: 'idle', machine: 'box-1.invalid', retained: false,
      action: { kind: 'ipc', descriptor: { version: 1, sessionId, generation: 'gen', address: 'endpoint', capabilityFile: 'cap' }, request: { op: 'openSession', generation: 'gen', destination: null } } };
    test.targets.push(target);
    await test.ready();
    const root = test.view.render(test.cx);
    expect(test.execCalls).toEqual([]);
    expect(test.commands.filter(([name]) => name.startsWith('spider-agents.activate-session:'))).toEqual([]);
    expect(test.snapshots.at(-1)).toMatchObject({ coreId: 'local-core', machines: expect.arrayContaining([{ name: 'box-1.invalid', layout: 'ready', coreId: 'core-1' }]) });
    const row = byId(root, `parked-session:${encodeURIComponent(sessionId)}`)!;
    expect(row).toBeDefined();
    expect(texts(root)).toContain('Parked Writer');
    await test.view.spiderConnections.refresh();
    expect(test.execCalls).toEqual([]);
    const started = test.waitForExec();
    row.events.on_click({}, test.cx);
    await started;
    expect(test.commands.filter(([name]) => name.startsWith('spider-agents.activate-session:'))).toEqual([[`spider-agents.activate-session:${encodeURIComponent(sessionId)}`, undefined]]);
    const request = JSON.parse((test.execCalls[0][1] as string[])[1]);
    expect(request.request).toMatchObject({ op: 'openSession', generation: 'gen' });
    expect(request.descriptor.sessionId).toBe(sessionId);

    target.pane = 'reopened-pane';
    target.action = { kind: 'focus', pane: 'reopened-pane' } as any;
    test.nativeAgents.push(agent('box-1.invalid/owner', 'reopened-pane'));
    const reopened = test.view.render(test.cx);
    expect(byId(reopened, `parked-session:${encodeURIComponent(sessionId)}`)).toBeUndefined();
    expect(all(reopened).filter(node => node.id === 'ag-box-1.invalid/owner')).toHaveLength(1);
  });

  it(`${version}: Enter dispatches the same parked-session activation command`, async () => {
    const test = fixture(version);
    test.targets.push({ id: 'session:one', kind: 'agent', ownerId: null, sessionId: 'one', terminal: 'local', pane: null, space: 's1', tab: 'tab', name: 'Parked', status: 'idle', machine: null, retained: false,
      action: { kind: 'ipc', descriptor: { sessionId: 'one' }, request: { op: 'openSession', generation: 'gen', destination: null } } });
    await test.ready();
    const row = byId(test.view.render(test.cx), 'parked-session:one')!;
    const started = test.waitForExec();
    row.events.on_key_down({ key: 'enter' }, test.cx);
    await started;
    expect(test.commands.filter(([name]) => name.startsWith('spider-agents.activate-session:'))).toEqual([['spider-agents.activate-session:one', undefined]]);
    expect(test.execCalls).toHaveLength(1);
  });

  it(`${version}: coalesces repeated parked activations while the opener is pending`, async () => {
    const test = fixture(version);
    test.targets.push({ id: 'session:one', kind: 'agent', ownerId: null, sessionId: 'one', terminal: 'local', pane: null, space: 's1', tab: 'tab', name: 'Parked', status: 'idle', machine: null, retained: false,
      action: { kind: 'ipc', descriptor: { sessionId: 'one' }, request: { op: 'openSession', generation: 'gen', destination: null } } });
    let release!: (value: ReturnType<typeof ok>) => void;
    test.setExec(() => new Promise(resolve => { release = resolve; }));
    await test.ready();
    const row = byId(test.view.render(test.cx), 'parked-session:one')!;
    const started = test.waitForExec();
    row.events.on_click({}, test.cx);
    await started;
    row.events.on_click({}, test.cx);
    await Promise.resolve();
    await test.send('sort-machine');
    expect(test.execCalls).toHaveLength(1);
    release(ok({ ok: true, op: 'openSession', terminal: 'local' }));
  });

  it(`${version}: reports an old opener without retrying an uncertain dispatch`, async () => {
    const test = fixture(version);
    test.targets.push({ id: 'session:one', kind: 'agent', ownerId: null, sessionId: 'one', terminal: 'local', pane: null, space: 's1', tab: 'tab', name: 'Parked', status: 'idle', machine: null, retained: false,
      action: { kind: 'ipc', descriptor: { sessionId: 'one' }, request: { op: 'openSession', generation: 'gen', destination: null } } });
    let release!: (value: ReturnType<typeof ok>) => void;
    test.setExec(() => new Promise(resolve => { release = resolve; }));
    await test.ready();
    const row = byId(test.view.render(test.cx), 'parked-session:one')!;
    const started = test.waitForExec();
    row.events.on_click({}, test.cx);
    await started;
    const settled = test.waitForNotice();
    release({ code: 1, stdout: JSON.stringify({ ok: false, code: 'unknown-op', message: 'Unknown operation' }), stderr: '' });
    await settled;
    expect(test.view.spiderFeedError).toBe('Run /reload to enable session reopening');
    expect(test.execCalls).toHaveLength(1);
  });

  it(`${version}: explains a timed out session open in plain words`, async () => {
    const test = fixture(version);
    test.targets.push({ id: 'session:one', kind: 'agent', ownerId: null, sessionId: 'one', terminal: 'local', pane: null, space: 's1', tab: 'tab', name: 'Parked', status: 'idle', machine: null, retained: false,
      action: { kind: 'ipc', descriptor: { sessionId: 'one' }, request: { op: 'openSession', generation: 'gen', destination: null } } });
    test.setExec(async () => ok({ ok: false, code: 'unavailable', message: 'pane-timeout' }));
    await test.ready();
    await test.view.activateSession('one');
    expect(test.view.spiderFeedError).toBe('Timed out opening the pane');
  });

  it(`${version}: ignores stale or malformed parked commands and handles the three sort commands`, async () => {
    const test = fixture(version);
    await test.ready();
    for (const [command, selected] of [['sort-priority', 'priority'], ['sort-space', 'grouped'], ['sort-machine', 'machine']] as const) {
      await test.send(command);
      expect(test.state.get('agents.sort')).toBe(selected);
      const rendered = test.view.render(test.cx);
      expect(all(rendered).filter(node => node.id === 'ag-box-1.invalid/pinned')).toHaveLength(1);
      expect(Boolean(byId(rendered, 'machine:box-1.invalid'))).toBe(selected === 'machine');
      if (selected === 'machine') {
        expect(texts(rendered)).toContain('desk-fixture');
        expect(byId(rendered, 'machine:box-4.invalid')).toBeDefined();
        expect(byId(rendered, 'ag-box-4.invalid')).toBeUndefined();
      } else if (selected === 'grouped') expect(texts(rendered)).toContain('Work');
    }
    await test.send('activate-session:%E0%A4%A');
    await test.send('activate-session:missing');
    test.targets.push({ id: 'session:stale', kind: 'agent', ownerId: null, sessionId: 'stale', terminal: 'local', pane: null, name: 'Unavailable', status: 'idle', machine: null, retained: false, action: null });
    await test.send('activate-session:stale');
    expect(test.execCalls).toEqual([]);
  });

  it(`${version}: keeps parked sessions visible in all three sorts`, async () => {
    const test = fixture(version);
    test.targets.push({ id: 'session:one', kind: 'agent', ownerId: null, sessionId: 'one', terminal: 'local', pane: null, space: 's1', tab: 'tab', name: 'Parked', status: 'idle', machine: null, retained: false, action: null });
    await test.ready();
    for (const command of ['sort-priority', 'sort-space', 'sort-machine']) {
      await test.send(command);
      expect(all(test.view.render(test.cx)).filter(node => node.id === 'parked-session:one')).toHaveLength(1);
    }
  });

  it(`${version}: labels parked primaries and shows their owning machines`, async () => {
    const test = fixture(version);
    test.targets.push(
      { id: 'session:local', kind: 'agent', ownerId: null, sessionId: 'local', terminal: 'local', pane: null, space: 's1', tab: 'tab', name: 'Local Writer', status: 'idle', machine: null, retained: false, action: null },
      { id: 'session:remote', kind: 'agent', ownerId: null, sessionId: 'remote', terminal: 'box-1.invalid/parked', pane: null, space: 's1', tab: 'tab', name: 'Remote Writer', status: 'idle', machine: 'box-1.invalid', retained: false, action: null },
    );
    await test.ready();
    const root = test.view.render(test.cx);
    expect(byId(root, 'parked-session:local')).toBeDefined();
    expect(byId(root, 'parked-session:remote')).toBeDefined();
    expect(byId(root, 'parked-label:local')!.children).toContain('Parked');
    expect(byId(root, 'parked-machine:local')!.children).toContain('desk-fixture');
    expect(byId(root, 'parked-label:remote')!.children).toContain('Parked');
    expect(byId(root, 'parked-machine:remote')!.children).toContain('box-1.invalid');
  });

  it(`${version}: cancels the owned feed watch before re-arming and on close`, async () => {
    const test = fixture(version, { feedRoot: true, paneServiceConfigured: true });
    await test.waitForWatches(1);
    const rearmed = test.waitForWatches(2);
    test.watches[0].finish(['/fixture/feeds/sessions/changed']);
    await rearmed;
    expect(test.watches[0].cancelled).toBeGreaterThan(0);
    await test.view.close();
    expect(test.watches[1].cancelled).toBeGreaterThan(0);
    expect(test.readerClosed).toBe(1);
  });

  it(`${version}: shows folded Consoles groups without hiding sibling subagents in every sort`, async () => {
    const test = fixture(version);
    seedConsoles(test);
    test.view.expandedSubagents.add('run-local');
    await test.ready();
    for (const command of ['sort-priority', 'sort-space', 'sort-machine']) {
      await test.send(command);
      const root = test.view.render(test.cx);
      const group = byId(root, consoleId('local'))!;
      expect(group).toBeDefined();
      expect(byId(root, consoleId('local', 'run-local'))).toBeDefined();
      expect(byId(root, consoleId('box-1.invalid/pinned'))).toBeUndefined();
      expect(byId(root, 'sub-run-local')).toBeDefined();
      expect(byId(root, 'sub-console:box-4.invalid/console-a')).toBeUndefined();
      expect(group.children.flatMap(all).some(node => node.svg === 'mods/spider-chrome/chevron-right.svg')).toBe(true);
      expect(group.children.flatMap(all).some(node => node.svg === 'mods/spider-agents/list.svg')).toBe(true);
      expect(group.children.flatMap(all).flatMap(node => node.children)).toContain('2');
      expect(call(group, 'accessibility_label')).toEqual(['Consoles, 2, collapsed']);
      expect(call(group, 'tab_index')).toEqual([0]);
    }
  });

  it(`${version}: expands only the selected owner's consoles and preserves console actions`, async () => {
    const test = fixture(version);
    seedConsoles(test);
    await test.ready();
    let root = test.view.render(test.cx);
    byId(root, consoleId('local'))!.events.on_click({}, test.cx);
    expect(test.execCalls).toEqual([]);
    expect(test.commands.filter(([name]) => name === 'pane.focus' || name === 'terminal.peek')).toEqual([]);
    root = test.view.render(test.cx);
    const open = byId(root, consoleId('local'))!;
    expect(open.children.flatMap(all).some(node => node.svg === 'mods/spider-chrome/chevron-down.svg')).toBe(true);
    expect(call(open, 'accessibility_label')).toEqual(['Consoles, 2, expanded']);
    expect(byId(root, 'sub-console:box-4.invalid/console-a')).toBeDefined();
    const machinePill = byId(root, 'child-machine:console:box-4.invalid/console-a')!;
    expect(machinePill.children).toContain('box-4.invalid');
    expect(call(machinePill, 'bg')).toEqual([palette.hover]);
    expect(byId(root, 'sub-job-a')).toBeUndefined();
    expect(byId(root, 'sub-console:box-4.invalid/nested')).toBeUndefined();
    expect(byId(root, 'sub-console:box-2.invalid/console-b')).toBeUndefined();
    test.setExec(async () => ok({ ok: true, op: 'openJob', viewer: 'console-pane' }));
    const started = test.waitForExec();
    byId(root, 'sub-console:box-4.invalid/console-a')!.events.on_click({}, test.cx);
    await started;
    const request = JSON.parse((test.execCalls[0][1] as string[])[1]);
    expect(request.request).toMatchObject({ op: 'openJob', jobId: 'console:box-4.invalid/console-a' });
  });

  it(`${version}: expands nested consoles independently of their owner and subagent fold`, async () => {
    const test = fixture(version);
    seedConsoles(test);
    test.view.expandedSubagents.add('run-local');
    await test.ready();
    let root = test.view.render(test.cx);
    byId(root, consoleId('local', 'run-local'))!.events.on_click({}, test.cx);
    root = test.view.render(test.cx);
    expect(byId(root, 'sub-console:box-4.invalid/nested')).toBeDefined();
    expect(byId(root, 'sub-console:box-4.invalid/console-a')).toBeUndefined();
    byId(root, 'child-fold-run-local')!.events.on_click({}, test.cx);
    root = test.view.render(test.cx);
    expect(byId(root, consoleId('local', 'run-local'))).toBeUndefined();
    await test.send(`console-group-toggle:${encodeURIComponent(consoleKey('local', 'run-local'))}`);
    byId(root, 'child-fold-run-local')!.events.on_click({}, test.cx);
    root = test.view.render(test.cx);
    expect(byId(root, 'sub-console:box-4.invalid/nested')).toBeDefined();
    expect(call(byId(root, consoleId('local', 'run-local'))!, 'accessibility_label')).toEqual(['Consoles, 1, expanded']);
  });

  it(`${version}: keeps machine and agent folds independent when their keys collide`, async () => {
    const test = fixture(version);
    const address = 'machine:box-1.invalid';
    test.nativeAgents.push(agent(address, 'collision-pane'));
    test.nativeTerminals.push(terminal(address), { ...terminal('collision-child', { 'spider.kind': 'subagent-viewer', 'spider.run': 'collision-run' }), parent: address });
    await test.ready();
    let root = test.view.render(test.cx);
    expect(byId(root, 'sub-collision-run')).toBeDefined();
    byId(root, 'machine:box-1.invalid')!.events.on_click({}, test.cx);
    root = test.view.render(test.cx);
    expect(byId(root, 'ag-box-1.invalid/unpinned')).toBeUndefined();
    expect(byId(root, 'sub-collision-run')).toBeDefined();
    byId(root, 'fold-left-machine:box-1.invalid')!.events.on_click({}, test.cx);
    root = test.view.render(test.cx);
    expect(byId(root, 'sub-collision-run')).toBeUndefined();
    byId(root, 'machine:box-1.invalid')!.events.on_click({}, test.cx);
    root = test.view.render(test.cx);
    expect(byId(root, 'ag-box-1.invalid/unpinned')).toBeDefined();
    expect(byId(root, 'sub-collision-run')).toBeUndefined();
  });

  it(`${version}: keeps a qualified remote subagent and its console under the remote owner`, async () => {
    const test = fixture(version);
    test.nativeTerminals.push(
      { ...terminal('box-1.invalid/sub', { 'spider.kind': 'subagent-viewer', 'spider.run': 'remote-run' }), parent: 'box-1.invalid/pinned', status: 'working' },
      { ...terminal('box-4.invalid/remote-console', { 'spider.kind': 'remote-console', 'spider.machine': 'box-4.invalid', 'spider.run': 'remote-run' }), parent: 'box-1.invalid/sub' },
    );
    test.view.expandedSubagents.add('remote-run');
    await test.ready();
    let root = test.view.render(test.cx);
    expect(byId(root, 'sub-remote-run')).toBeDefined();
    const nested = byId(root, consoleId('box-1.invalid/pinned', 'remote-run'))!;
    expect(nested).toBeDefined();
    nested.events.on_click({}, test.cx);
    root = test.view.render(test.cx);
    expect(byId(root, 'sub-console:box-4.invalid/remote-console')).toBeDefined();
    expect(byId(root, 'child-machine:console:box-4.invalid/remote-console')!.children).toContain('box-4.invalid');
  });

  it(`${version}: disables a stale remote console action and removes it from live counts`, async () => {
    const test = fixture(version);
    seedConsoles(test);
    await test.ready();
    let root = test.view.render(test.cx);
    byId(root, consoleId('local'))!.events.on_click({}, test.cx);
    root = test.view.render(test.cx);
    const oldConsole = byId(root, 'sub-console:box-4.invalid/console-a')!;
    expect(oldConsole.events.on_click).toBeDefined();
    test.failRemote();
    await test.view.spiderConnections.refresh();
    oldConsole.events.on_click({}, test.cx);
    expect(test.execCalls).toEqual([]);
    root = test.view.render(test.cx);
    expect(byId(root, consoleId('local'))).toBeUndefined();
    expect(byId(root, 'sub-console:box-4.invalid/console-a')).toBeUndefined();
  });

  it(`${version}: excludes an unavailable remote native child from focus and live counts`, async () => {
    const test = fixture(version);
    test.nativeTerminals.push({ ...terminal('box-4.invalid/native-child'), parent: 'local' });
    test.nativeAgents.push(agent('box-4.invalid/native-child', 'child-pane'));
    await test.ready();
    let root = test.view.render(test.cx);
    const oldChild = byId(root, 'sub-box-4.invalid/native-child')!;
    expect(oldChild.events.on_click).toBeDefined();
    test.inventory.find(machine => machine.name === 'box-4.invalid')!.state = 'disconnected';
    await test.view.spiderConnections.refresh();
    oldChild.events.on_click({}, test.cx);
    expect(test.commands.filter(([name]) => name === 'pane.focus')).toEqual([]);
    root = test.view.render(test.cx);
    expect(byId(root, 'sub-box-4.invalid/native-child')!.events.on_click).toBeUndefined();
    byId(root, 'machine:')!.events.on_click({}, test.cx);
    root = test.view.render(test.cx);
    expect(Boolean(byId(root, 'machine-subagents-local'))).toBe(false);
  });

  it(`${version}: disables a remote owner's child when the owner disconnects`, async () => {
    const test = fixture(version);
    test.nativeTerminals.push({ ...terminal('box-4.invalid/remote-owner-console', { 'spider.kind': 'remote-console', 'spider.machine': 'box-4.invalid', 'spider.session': 'remote-session' }), parent: 'box-1.invalid/pinned' });
    test.view.spiderFeeds.push({ sessionId: 'remote-session', generation: 'gen', lifecycle: 'live', updatedAt: Date.now(), owner: { sessionId: 'remote-session', generation: 'gen', name: 'Remote', terminal: { address: 'box-1.invalid/pinned' } }, ipc: { address: 'endpoint', capabilityFile: 'cap' }, runs: { rows: [] } });
    await test.ready();
    let root = test.view.render(test.cx);
    byId(root, consoleId('box-1.invalid/pinned'))!.events.on_click({}, test.cx);
    root = test.view.render(test.cx);
    const oldConsole = byId(root, 'sub-console:box-4.invalid/remote-owner-console')!;
    expect(oldConsole.events.on_click).toBeDefined();
    test.inventory[0].state = 'disconnected';
    await test.view.spiderConnections.refresh();
    oldConsole.events.on_click({}, test.cx);
    expect(test.execCalls).toEqual([]);
    root = test.view.render(test.cx);
    expect(byId(root, consoleId('box-1.invalid/pinned'))).toBeUndefined();
    expect(byId(root, 'sub-console:box-4.invalid/remote-owner-console')).toBeUndefined();
  });

  it(`${version}: leaves command history folded until its individual console is opened`, async () => {
    const test = fixture(version);
    seedConsoles(test);
    await test.ready();
    let root = test.view.render(test.cx);
    byId(root, consoleId('local'))!.events.on_click({}, test.cx);
    root = test.view.render(test.cx);
    expect(byId(root, 'sub-job-a')).toBeUndefined();
    byId(root, 'console-fold-console:box-4.invalid/console-a')!.events.on_click({}, test.cx);
    root = test.view.render(test.cx);
    expect(byId(root, 'sub-job-a')).toBeDefined();
    expect(call(byId(root, consoleId('local'))!, 'accessibility_label')).toEqual(['Consoles, 2, expanded']);
    expect(test.execCalls).toEqual([]);
  });

  it(`${version}: leaves raw navigation children unchanged by sidebar folds`, async () => {
    const test = fixture(version);
    seedConsoles(test);
    test.view.expandedSubagents.add('run-local');
    await test.ready();
    const raw = () => children.projectAgentChildren(test.nativeTerminals, test.view.spiderFeeds, 'local', HerdrLabelContract, { machines: test.layouts as any })
      .filter(row => row.kind === 'console').map(row => row.originalAddress).sort();
    const before = raw();
    expect(before).toEqual(['box-4.invalid/console-a', 'box-4.invalid/nested', 'box-5.invalid/console-away']);
    let root = test.view.render(test.cx);
    byId(root, consoleId('local'))!.events.on_click({}, test.cx);
    root = test.view.render(test.cx);
    byId(root, consoleId('local', 'run-local'))!.events.on_click({}, test.cx);
    expect(raw()).toEqual(before);
  });

  it(`${version}: hides a retained-only console group until finished rows are requested`, async () => {
    const test = fixture(version);
    test.nativeTerminals.push({ ...terminal('box-4.invalid/old', { 'spider.kind': 'remote-console', 'spider.machine': 'box-4.invalid' }), parent: 'local', state: 'finished', finishedAt: Date.now(), exitCode: 0, reason: 'exited' });
    await test.ready();
    let root = test.view.render(test.cx);
    expect(byId(root, consoleId('local'))).toBeUndefined();
    expect(byId(root, 'sub-console:box-4.invalid/old')).toBeUndefined();
    byId(root, 'finished-toggle-local')!.events.on_click({}, test.cx);
    root = test.view.render(test.cx);
    expect(call(byId(root, consoleId('local'))!, 'accessibility_label')).toEqual(['Consoles, 1, collapsed']);
    byId(root, consoleId('local'))!.events.on_click({}, test.cx);
    expect(byId(test.view.render(test.cx), 'sub-console:box-4.invalid/old')).toBeDefined();
  });

  it(`${version}: keeps a parked primary's children and consoles under that owner`, async () => {
    const test = fixture(version);
    seedConsoles(test);
    test.nativeAgents.splice(test.nativeAgents.findIndex(item => item.address === 'local'), 1);
    test.targets.push({ id: 'session:session-one', kind: 'agent', ownerId: null, sessionId: 'session-one', terminal: 'local', pane: null, space: 's1', tab: 'tab', name: 'Parked Writer', status: 'idle', machine: null, retained: false,
      action: { kind: 'ipc', descriptor: { sessionId: 'session-one' }, request: { op: 'openSession', generation: 'gen', destination: null } } });
    await test.ready();
    let root = test.view.render(test.cx);
    expect(byId(root, 'parked-session:session-one')).toBeDefined();
    expect(byId(root, 'sub-run-local')).toBeDefined();
    expect(byId(root, consoleId('local'))).toBeDefined();
    byId(root, consoleId('local'))!.events.on_click({}, test.cx);
    root = test.view.render(test.cx);
    expect(byId(root, 'sub-console:box-4.invalid/console-a')).toBeDefined();
    expect(test.execCalls).toEqual([]);
    byId(root, 'machine:')!.events.on_click({}, test.cx);
    root = test.view.render(test.cx);
    expect(byId(root, 'machine-agents-local')!.children.filter(value => typeof value === 'string')).toContain('1');
    expect(byId(root, 'machine-subagents-local')!.children.filter(value => typeof value === 'string')).toContain('1');
    expect(byId(root, 'machine-consoles-local')!.children.filter(value => typeof value === 'string')).toContain('2');
  });

  it(`${version}: Enter and Space toggle a console group without focusing a terminal`, async () => {
    const test = fixture(version);
    seedConsoles(test);
    await test.ready();
    let root = test.view.render(test.cx);
    byId(root, consoleId('local'))!.events.on_key_down({ key: 'enter' }, test.cx);
    root = test.view.render(test.cx);
    expect(byId(root, 'sub-console:box-4.invalid/console-a')).toBeDefined();
    byId(root, consoleId('local'))!.events.on_key_down({ keystroke: { key: 'space' } }, test.cx);
    root = test.view.render(test.cx);
    expect(byId(root, 'sub-console:box-4.invalid/console-a')).toBeUndefined();
    expect(test.commands.filter(([name]) => name === 'pane.focus' || name === 'terminal.peek')).toEqual([]);
    expect(test.execCalls).toEqual([]);
  });

  it(`${version}: validates console commands and hides a group with no live consoles`, async () => {
    const test = fixture(version);
    seedConsoles(test);
    await test.ready();
    const key = consoleKey('local');
    await test.send(`console-group-toggle:${encodeURIComponent(key)}`);
    expect(byId(test.view.render(test.cx), 'sub-console:box-4.invalid/console-a')).toBeDefined();
    await test.send('console-group-toggle:%E0%A4%A');
    await test.send(`console-group-toggle:${encodeURIComponent('console-group:["missing",null]')}`);
    expect(byId(test.view.render(test.cx), 'sub-console:box-4.invalid/console-a')).toBeDefined();
    test.nativeTerminals.splice(test.nativeTerminals.findIndex(item => item.address === 'box-4.invalid/console-a'), 1);
    let root = test.view.render(test.cx);
    expect(byId(root, consoleId('local'))).toBeUndefined();
    expect(byId(root, 'sub-console:box-5.invalid/console-away')).toBeUndefined();
    const [away] = test.nativeTerminals.splice(test.nativeTerminals.findIndex(item => item.address === 'box-5.invalid/console-away'), 1);
    root = test.view.render(test.cx);
    expect(byId(root, consoleId('local'))).toBeUndefined();
    await test.send(`console-group-toggle:${encodeURIComponent(key)}`);
    expect(byId(test.view.render(test.cx), consoleId('local'))).toBeUndefined();
    test.nativeTerminals.push(away);
    root = test.view.render(test.cx);
    expect(byId(root, consoleId('local'))).toBeUndefined();
    expect(test.execCalls).toEqual([]);
  });

  it(`${version}: tolerates malformed stored status and pin data`, async () => {
    let test!: ReturnType<typeof fixture>;
    expect(() => { test = fixture(version, { corruptStorage: true }); }).not.toThrow();
    await test.ready();
    expect(() => test.view.render(test.cx)).not.toThrow();
    expect(test.commands.filter(([name]) => name === 'terminal.pin')).toEqual([]);
  });

  it(`${version}: keeps both existing sort options and adds the machine option`, () => {
    const test = fixture(version, { sortMenu: true });
    const root = test.view.render(test.cx);
    expect(['sort-priority', 'sort-grouped', 'sort-machine'].map(id => Boolean(byId(root, id)))).toEqual([true, true, true]);
    byId(root, 'sort-machine')!.events.on_click();
    expect(test.state.get('agents.sort')).toBe('machine');
  });
}

it('0.1.16: starts no Agents side effects while the app checks the mod', () => {
  const test = fixture('0.1.21', { checking: true, feedRoot: true });
  expect(() => test.view.render(test.cx)).not.toThrow();
  expect(test.timers).toEqual([]);
  expect(test.hcCalls).toEqual([]);
  expect(test.execCalls).toEqual([]);
  expect(test.waits).toEqual([]);
  expect(test.watches).toEqual([]);
  expect(test.stored.size).toBe(0);
});

for (const version of ['0.1.21'] as const) {
  it(`${version}: B sidebar uses source inventory in all sorts without box layout focus`, async () => {
    const h = fixture(version, { presented: true, ports: { projectNavigation: navigation.projectNavigation } }); await h.ready();
    const target = { coreId: 'core-1', terminalId: 'unlisted', address: 'core-1/unlisted', createdMs: 42, identityLabels: {}, alias: 'box-1.invalid', machineId: 'machine-1', kind: 'session', sessionId: 'source-session', generation: 'source-gen', homeEpoch: 1, runId: null, consoleId: null, name: 'Source writer', cwd: '/project' };
    const consoleTarget = { ...target, coreId: 'core-2', terminalId: 'console', address: 'core-2/console', alias: 'box-2.invalid',
      kind: 'console', consoleId: 'console-one', name: 'Remote console' };
    h.view.spiderPaneSnapshot = { version: 1, kind: 'snapshot', complete: true, omittedRows: 0, rows: [{ sessionId: 'source-session', generation: 'source-gen', owner: { terminal: { address: 'core-1/unlisted' } }, target, name: 'Source writer', status: 'working', machineKey: 'box-1.invalid', children: [{ runId: 'child-one', name: 'Source child', status: 'running' }], consoles: [{ consoleId: 'console-one', machineKey: 'box-2.invalid', name: 'Remote console', target: consoleTarget }], unavailableReason: null }], presentations: [] };
    h.view.spiderPaneIndex = navigation.indexPaneNavigation(h.view.spiderPaneSnapshot);
    for (const sort of ['priority', 'grouped', 'machine']) {
      h.state.set('agents.sort', sort);
      const root = h.view.render(h.cx);
      expect(texts(root).filter(text => text === 'Source writer')).toHaveLength(1);
      expect(texts(root)).not.toContain('box-1.invalid/unpinned');
    }
    byId(h.view.render(h.cx), 'machine:box-1.invalid')!.events.on_click({}, h.cx);
    const folded = h.view.render(h.cx);
    expect(byId(folded, 'machine-subagents-remote:box-1.invalid')).toBeDefined();
    expect(byId(folded, 'machine-consoles-remote:box-1.invalid')).toBeDefined();
    byId(folded, 'machine:box-1.invalid')!.events.on_click({}, h.cx);
    h.state.set('agents.sort', 'priority');
    const menuRows = all(h.view.render(h.cx)).filter(node => node.events['on_mouse_down:right']);
    const childMenu = menuRows.find(node => node.id?.includes('child-one'));
    expect(childMenu).toBeDefined();
    childMenu!.events['on_mouse_down:right']({}, h.cx);
    expect((h.overlays.at(-1) as any).props.moveMenu.navigationId).toBe('run:source-session:child-one');
    const groupKey = `console-group:${JSON.stringify(['core-1/unlisted', null])}`;
    byId(h.view.render(h.cx), `console-group:${encodeURIComponent(groupKey)}`)!.events.on_click({}, h.cx);
    const consoleRow = byId(h.view.render(h.cx), 'sub-console:source-session:console-one')!;
    expect(consoleRow).toBeDefined();
    consoleRow.events['on_mouse_down:right']({}, h.cx);
    expect((h.overlays.at(-1) as any).props.moveMenu.navigationId).toBe('console:source-session:console-one');
    h.setExec(async () => ok({ version: 1, kind: 'outcome', outcome: { status: 'complete', reason: 'presented', presentation: null } }));
    consoleRow.events.on_click({}, h.cx); await Promise.resolve();
    expect(h.execCalls.some(args => { const request = JSON.parse((args[1] as string[]).at(-1)!); return request.op === 'open-auxiliary' && request.view.consoleId === 'console-one'; })).toBe(true);
    await h.view.peek('core-1/unlisted');
    expect(h.execCalls.some(args => JSON.parse((args[1] as string[]).at(-1)!).op === 'open-existing')).toBe(true);
    expect(h.commands.filter(([name, args]) => ['pane.focus', 'terminal.keep', 'terminal.peek'].includes(name) && String(args?.terminal ?? args?.pane).includes('/'))).toEqual([]);
    h.spaces[0].tabs.push({ id: 'tab-two', name: 'Two', active: false, named: true, status: null });
    const source = readFileSync(resolve('packages/herdr/assets/mods/spider-tabs/main.js'), 'utf8');
    const pending: unknown[] = [];
    const ports = { ...h.host, presentationHost: h.host, TAB_BAR_HEIGHT: 36, ScrollHandle: { new: () => ({ scroll_to_item() {} }) }, settings: () => ({ zoom: 1 }) };
    if (!/import\s*\{[^}]*\bprops\b[^}]*\}\s*from\s*['"]herdr['"]/.test(source)) delete (ports as any).props;
    const Tabs = loadView(source, ports), tabs = new Tabs(); tabs.init();
    byId(h.view.render(h.cx), 'ag-core-1/unlisted')!.events['on_mouse_down:left']({}, h.cx);
    expect(h.state.get('spider.presentation-drag')).toMatchObject({ sessionId: 'source-session', generation: 'source-gen' });
    const cx = { ...h.cx, spawn: (fn: (cx: any) => unknown) => { pending.push(fn(h.cx)); } };
    byId(tabs.render(cx), 'tab-tab-two')!.events['on_mouse_up:left']({}, cx);
    await Promise.all(pending);
    const requests = h.execCalls.map(args => { try { return JSON.parse((args[1] as string[]).at(-1)!); } catch { return {}; } });
    expect(requests).toContainEqual(expect.objectContaining({ op: 'open-existing', sessionId: 'source-session', generation: 'source-gen', slot: { space: 's1', tab: 'tab-two', pane: null } }));
    expect(h.state.get('spider.presentation-drag')).toBeNull();

    await h.view.close();
  });
}


// Sidebar machine pills and names: every release, including the one in use (0.1.18).
for (const version of ['0.1.21'] as const) {
  it(`${version}: names each space heading's machine in a square pill, but not machine headings`, async () => {
    const test = fixture(version);
    await test.ready();
    test.state.set('agents.sort', 'grouped');
    const grouped = test.view.render(test.cx);
    const pill = byId(grouped, 'space-machine-sp-s1');
    expect(pill?.children).toEqual(['desk-fixture']);
    expect(pill && call(pill, 'bg')).toEqual(['#ffffff14']);
    expect(pill && call(pill, 'rounded')).toEqual([0]);
    expect(byId(grouped, 'sp-s1')!.children.flatMap(all)).toContain(pill);
    expect(all(grouped).some(node => node.id === 'space-machine-pinned')).toBe(false);
    test.state.set('agents.sort', 'machine');
    expect(all(test.view.render(test.cx)).some(node => node.id?.startsWith('space-machine-'))).toBe(false);
  });
  it(`${version}: names the machine of a space that holds only parked sessions`, async () => {
    const test = fixture(version);
    test.spaces.push({ id: 's2', index: 2, name: 'Home', machine: null, active: false, tabs: [] });
    test.spaces.push({ id: 'remote-space', index: 3, name: 'Remote', machine: 'box-1.invalid', active: false, tabs: [] } as any);
    test.targets.push(
      { id: 'session:home', kind: 'agent', ownerId: null, sessionId: 'home', terminal: 'local', pane: null, space: 's2', tab: 'tab', name: 'Parked', status: 'idle', machine: null, retained: false, action: null },
      { id: 'session:away', kind: 'agent', ownerId: null, sessionId: 'away', terminal: 'box-1.invalid/parked', pane: null, space: 'remote-space', tab: 'tab', name: 'Away', status: 'idle', machine: 'box-1.invalid', retained: false, action: null },
    );
    await test.ready();
    test.state.set('agents.sort', 'grouped');
    const root = test.view.render(test.cx);
    expect(byId(root, 'parked-session:home')).toBeDefined();
    expect(byId(root, 'space-machine-sp-s2')?.children).toEqual(['desk-fixture']);
    expect(byId(root, 'space-machine-sp-remote-space')?.children).toEqual(['box-1.invalid']);
  });
  it(`${version}: names an agent without its space shape in the by-machine view`, async () => {
    const test = fixture(version);
    await test.ready();
    const shapes = (sort: string) => {
      test.state.set('agents.sort', sort);
      const row = byId(test.view.render(test.cx), 'ag-local');
      return { row, shapes: row ? row.children.flatMap(all).filter(node => node.svg?.startsWith('mods/spider-agents/space-')).length : -1 };
    };
    const byMachine = shapes('machine');
    expect(byMachine.row).toBeDefined();
    expect(byMachine.shapes).toBe(0);
    expect(byMachine.row!.children.flatMap(all).flatMap(node => node.children).filter(value => typeof value === 'string')).not.toContain('Work');
    expect(shapes('priority').shapes).toBe(1);
  });
  it(`${version}: leaves an agent's machine to its space heading's pill unless the agent runs elsewhere`, async () => {
    const machineText = (test: ReturnType<typeof fixture>, sort: string, id: string) => {
      test.state.set('agents.sort', sort);
      const row = byId(test.view.render(test.cx), id);
      return row ? row.children.flatMap(all).flatMap(node => node.children).filter(value => value === 'box-1.invalid').length : -1;
    };
    const remote = fixture(version);
    Object.assign(remote.nativeAgents[0], { space: 'remote-space', space_name: 'Remote' });
    remote.spaces.push({ id: 'remote-space', index: 2, name: 'Remote', machine: 'box-1.invalid', active: false, tabs: [] } as any);
    await remote.ready();
    expect(machineText(remote, 'grouped', 'ag-box-1.invalid/unpinned')).toBe(0);
    expect(machineText(remote, 'priority', 'ag-box-1.invalid/unpinned')).toBe(1);
    // The pinned group's heading has no pill, so a pinned row still names its machine.
    expect(machineText(remote, 'grouped', 'ag-box-1.invalid/pinned')).toBe(1);
    // An agent in a space on this computer runs elsewhere, so its row keeps the machine.
    const elsewhere = fixture(version);
    await elsewhere.ready();
    expect(machineText(elsewhere, 'grouped', 'ag-box-1.invalid/unpinned')).toBe(1);
  });
}

it(`0.1.18 with Spaces B: leaves an agent's machine to its space heading's pill unless the agent runs elsewhere`, async () => {
  const machineText = (test: ReturnType<typeof fixture>, sort: string, id: string) => {
    test.state.set('agents.sort', sort);
    const row = byId(test.view.render(test.cx), id);
    return row ? row.children.flatMap(all).flatMap(node => node.children).filter(value => value === 'box-1.invalid').length : -1;
  };
  const remote = fixture('0.1.21', { presented: true });
  Object.assign(remote.nativeAgents[0], { space: 'remote-space', space_name: 'Remote' });
  remote.spaces.push({ id: 'remote-space', index: 2, name: 'Remote', machine: 'box-1.invalid', active: false, tabs: [] } as any);
  await remote.ready();
  expect(machineText(remote, 'grouped', 'ag-box-1.invalid/unpinned')).toBe(0);
  expect(machineText(remote, 'priority', 'ag-box-1.invalid/unpinned')).toBe(1);
  const elsewhere = fixture('0.1.21', { presented: true });
  await elsewhere.ready();
  expect(machineText(elsewhere, 'grouped', 'ag-box-1.invalid/unpinned')).toBe(1);
});

it.each(['0.1.21'] as const)('%s: B Move menu reloads authority and opens an Unplaced agent through labels without a waiting tab', async version => {
  const h = fixture(version, { presented: true, feedRoot: true, ports: { projectNavigation: navigation.projectNavigation } }); await h.ready();
  const target = { coreId: 'core-1', terminalId: 'source', address: 'core-1/source', createdMs: 42, identityLabels: {}, alias: 'box-1.invalid', machineId: 'machine-1', kind: 'session', sessionId: 'source-session', generation: 'source-gen', homeEpoch: 1, runId: null, consoleId: null, name: 'Source writer', cwd: '/project' };
  const current = { id: 'pres-menu', revision: 9, mode: 'proxy', role: 'agent', target, proxy: 'menu-proxy', slot: { space: 's1', tab: 'tab', pane: 'old-pane' }, visibility: 'visible', launch: 'acknowledged', closeOperationId: null, conversion: null };
  const service = { version: 1, kind: 'snapshot', complete: true, omittedRows: 0, machines: [{ alias: null, coreId: 'local-core' }], rows: [{ sessionId: 'source-session', generation: 'source-gen', owner: { terminal: { address: 'core-1/source' } }, target, name: 'Source writer', status: 'working', machineKey: 'box-1.invalid', children: [], consoles: [], unavailableReason: null }], presentations: [current] };
  Object.assign(h.props, { paneServiceConfigured: true, moveMenu: { kind: 'pane', navigationId: 'session:source-session', terminal: 'old-stale-display' }, appBinary: '/fixture/mac-app' });
  const displayed: any[] = [], notices: unknown[] = [], pending: unknown[] = [];
  h.setExec(async () => {
    const [binary, args] = h.execCalls.at(-1) as [string, string[]];
    if (binary === '/fixture/mac-app') {
      const props = JSON.parse(args.at(-1)!);
      displayed.push({ pane: 'new-waiting', tab: 'new-tab', mod: 'spider-pane-waiting', props });
      h.spaces[0].tabs.push({ id: 'new-tab', name: 'New', active: true, named: false, status: null });
      return ok({ space: 's1', tab: 'new-tab', pane: 'new-waiting' });
    }
    const request = JSON.parse(args.at(-1)!);
    return ok(request.op === 'snapshot' ? service : { version: 1, kind: 'outcome', outcome: { status: 'complete', reason: 'presented', presentation: current } });
  });
  const ports: any = { ...h.host, panes: () => displayed, notify: (notice: unknown) => notices.push(notice) };
  const menu = readFileSync(new URL('../../assets/agents/move-menu.js', import.meta.url), 'utf8').replace(/^import .*;\s*$/gm, '').replaceAll('export function ', 'function ');
  const api = new Function('ports', `const { ${Object.keys(ports).filter(key => !['initMoveMenu', 'renderMoveMenu'].includes(key)).join(',')} } = ports; ${menu}; return { initMoveMenu, renderMoveMenu };`)(ports);
  Object.assign(ports, api);
  const source = finishedAgent();
  const Agents = loadView(source, ports), view = new Agents();
  const cx = { ...h.cx, focus_handle: () => ({ focus() {} }), spawn: (fn: (cx: any) => unknown) => pending.push(fn(cx)) };
  view.init({}, cx); await Promise.all(pending.splice(0));
  byId(view.render(cx), 'move-new')!.events.on_click({}, cx); await Promise.all(pending.splice(0));
  const requests = h.execCalls.filter(args => args[0] !== '/fixture/mac-app').map(args => JSON.parse((args[1] as string[]).at(-1)!));
  expect(requests).toContainEqual(expect.objectContaining({ op: 'snapshot' }));
  expect(requests).toContainEqual(expect.objectContaining({ op: 'open-existing', sessionId: 'source-session', generation: 'source-gen', slot: null }));
  expect(requests.map(request => request.op)).not.toContain('move');
  expect(h.execCalls.filter(args => args[0] === '/fixture/mac-app')).toEqual([]);
  expect(displayed).toEqual([]);
  expect(h.commands.map(([command]) => command)).not.toContain('pane.close');
  expect(notices).toEqual([]);
  Object.assign(h.props, { moveMenu: { kind: 'pane', navigationId: 'agent:local', terminal: 'local', pane: 'local-pane' } });
  displayed.push({ pane: 'local-pane', terminal: 'local', tab: 'tab' });
  expect(byId(view.render(cx), 'move-kill')).toBeDefined();
  await view.close(); await h.view.close();
});

it.each(['0.1.21'] as const)('%s: B pane service keeps refreshing when a feed read hangs and recovers via a fresh real feed reader', async version => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(100000);
  const address = 'core-1/remote-agent';
  const target = { coreId: 'core-1', terminalId: 'remote-agent', address, createdMs: 42, identityLabels: {}, alias: 'box-1.invalid', machineId: 'machine-1', kind: 'session', sessionId: 'remote-session', generation: 'remote-gen', homeEpoch: 1, runId: null, consoleId: null, name: 'Remote worker', cwd: '/home/fixture' };
  const snap = { version: 1, kind: 'snapshot', complete: true, omittedRows: 0, revision: 1, machines: [], targetFacts: {}, rows: [{ sessionId: 'remote-session', generation: 'remote-gen', owner: { terminal: { address } }, target, name: 'Remote worker', status: 'working', machineKey: 'box-1.invalid', children: [], consoles: [], unavailableReason: null }], presentations: [] };
  let launchCalls = 0, snapshotFetchCalls = 0, closePorts: number[] = [], paneCalls = 0;
  let releaseHungLaunch!: (value: { code: number; stdout: string; stderr: string }) => void;
  const readerAck = (port: number) => ({ version: 1, port, pid: port, token: 'a'.repeat(64) });
  const h = fixture(version, { presented: true, feedRoot: true, paneServiceConfigured: true, scheduledModel: true, ports: {
    projectNavigation: navigation.projectNavigation,
    createFeedReader: feed.createFeedReader,
    exec: (program: string, args: string[]) => {
      if (args[0]?.endsWith('feed-reader.mjs')) {
        launchCalls++;
        if (launchCalls === 1) return new Promise(resolve => { releaseHungLaunch = resolve; });
        return Promise.resolve({ code: 0, stdout: JSON.stringify(readerAck(40000 + launchCalls)), stderr: '' });
      }
      return Promise.resolve({ code: 0, stdout: JSON.stringify({ version: 1, kind: 'outcome', outcome: { status: 'complete' } }), stderr: '' });
    },
    fetch: async (url: string) => {
      const port = Number(new URL(url).port);
      if (url.endsWith('/close')) { closePorts.push(port); return { ok: true, json: async () => ({}) }; }
      snapshotFetchCalls++;
      return { ok: true, json: async () => ({ version: 1, entries: [], changes: [], errors: [] }) };
    },
    requestPaneService: async () => { paneCalls++; return snap; },
    globalThis: { window: { sessionStorage: {} } },
    window: () => ({ active: true, platform: 'macos', visible: true }),
    createMoveDisplays: () => ({ tick() {}, observe() {}, hasLive: () => false, value: () => null, close() {} }),
  } });
  const settle = async () => {
    await h.view.spiderFeedLoad;
    await microtasks();
    h.flushTasks();
  };
  try {
    await h.ready();
    await microtasks();
    h.flushTasks();
    // First real reader launch hung inside connect() (orphaned exec + timeout),
    // but the initial pane snapshot succeeded.
    expect(launchCalls).toBe(1);
    expect(paneCalls).toBe(1);
    expect(h.view.spiderFeedLoad).toBeInstanceOf(Promise);
    let root = h.view.render(h.cx);
    expect(byId(root, `ag-${address}`)?.events.on_click).toBeDefined();

    const tickDelay = version === '0.1.21' ? 1000 : feed.FEED_REFRESH_MS;
    const feedTick = h.timers.find(timer => !timer.cancelled && timer.delay === tickDelay)!;
    expect(feedTick).toBeDefined();

    // Deliver a pane tick before the delayed reader deadline. Pane refresh
    // must not wait for the pending session feed.
    clock.mockReturnValue(106000);
    feedTick.callback(h.cx);
    await microtasks();
    h.flushTasks();
    expect(paneCalls).toBe(2);
    expect(launchCalls).toBe(1);
    const joined = h.view.reloadSpiderFeeds();
    expect(launchCalls).toBe(1);

    const deadline = h.timers.find(timer => !timer.cancelled && timer.delay > 1000 && timer.delay < feed.FEED_REFRESH_MS)!;
    deadline.callback(h.cx);
    await joined; await settle();
    expect(paneCalls).toBe(2);
    expect(launchCalls).toBe(2);
    expect(snapshotFetchCalls).toBe(1);
    expect(h.view.spiderFeedLoad).toBeNull();
    expect(h.view.spiderFeedError).toBeNull();
    root = h.view.render(h.cx);
    expect(byId(root, `ag-${address}`)?.events.on_click).toBeDefined();

    // If the orphaned launch #1 acknowledges late after its reader was closed,
    // createFeedReader closes the stray helper instead of corrupting the active reader.
    releaseHungLaunch({ code: 0, stdout: JSON.stringify(readerAck(40001)), stderr: '' });
    await microtasks();
    await microtasks();
    expect(closePorts).toContain(40001);
    expect(h.view.spiderFeedError).toBeNull();
  } finally {
    clock.mockRestore();
    await h.view.close();
  }
});

it('recovers the Agents sidebar when a read and its timer are lost', async ({ onTestFinished }) => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(100_000);
  let starts = 0, requests = 0;
  const closes: number[] = [];
  let old!: (response: any) => void, fresh!: (response: any) => void;
  const response = (name: string) => {
    const row = { ...structuredClone(emptyRunName), updatedAt: Date.now(), owner: { ...emptyRunName.owner, name },
      runs: { ...emptyRunName.runs, rows: emptyRunName.runs.rows.map(run => ({ ...run, name: `${name} run` })) } };
    return { ok: true, json: async () => ({ version: 1, entries: [{ source: row.sessionId, stamp: name, updatedAt: row.updatedAt }], changes: [{ source: row.sessionId, stamp: name, feed: row }], errors: [] }) };
  };
  const h = fixture('0.1.21', { feedRoot: true, ports: {
    createFeedReader: feed.createFeedReader,
    exec: async () => ({ code: 0, stdout: JSON.stringify({ version: 1, port: 42000 + ++starts, pid: starts, token: 'a'.repeat(64) }), stderr: '' }),
    fetch: (url: string) => {
      if (url.endsWith('/close')) { closes.push(Number(new URL(url).port)); return Promise.resolve({ ok: true, json: async () => ({}) }); }
      return new Promise(resolve => { if (++requests === 1) old = resolve; else fresh = resolve; });
    },
  } });
  onTestFinished(async () => { clock.mockRestore(); old?.(response('Stale')); fresh?.(response('Fresh')); await h.view.close(); });
  h.nativeAgents.splice(0, h.nativeAgents.length, agent('t1', 'p1'));
  h.nativeTerminals.splice(0, h.nativeTerminals.length, terminal('t1', { 'spider.session': 'planner' }));
  await microtasks();
  expect(requests).toBe(1);
  clock.mockReturnValue(100_000 + feed.FEED_DISCONNECT_MS + 1);
  h.timers.find(timer => timer.delay === 1000 && !timer.cancelled)!.callback(h.cx);
  await microtasks(); await microtasks();
  expect(requests).toBe(2);
  old(response('Stale')); await microtasks(); await microtasks();
  expect(h.view.spiderFeedLoad).toBeInstanceOf(Promise);
  expect(h.view.spiderFeeds).toEqual([]);
  expect(closes).not.toContain(42002);
  fresh(response('Fresh')); await h.view.spiderFeedLoad; await microtasks(); h.flushTasks();
  expect(h.view.spiderFeeds.map((row: any) => row.owner.name)).toEqual(['Fresh']);
  expect(texts(h.view.render(h.cx))).toContain('Fresh run');
});

it('Agents view reads ten old feeds alongside seven complete live feeds without errors', async ({ onTestFinished }) => {
  const root = mkdtempSync(resolve('.spider/scratch/agent-mixed-feeds-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const now = Date.now(), current: unknown[] = [];
  for (let i = 0; i < 17; i++) {
    const id = `${i < 10 ? 'old' : 'live'}-${i}`;
    const row = { ...emptyRunName, sessionId: id, updatedAt: i < 10 ? now - 12 * 86400000 : now,
      owner: { ...emptyRunName.owner, sessionId: id, name: id, terminal: { ...emptyRunName.owner.terminal, terminalId: id, address: id } },
      runs: { ...emptyRunName.runs, rows: emptyRunName.runs.rows.map(run => ({ ...run, ownerSessionId: id })) } };
    const { ledger: _ledger, ...legacy } = row;
    if (i >= 10) current.push(row);
    const dir = join(root, 'sessions', id); mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, 'session.json'), JSON.stringify(i < 10 ? { ...legacy, version: 1, todos: { rows: [], total: 0, truncated: false } } : row), { mode: 0o600 });
  }
  const snapshot = await createSnapshots(root)({});
  const h = fixture('0.1.21', { feedRoot: true, ports: {
    createFeedReader: feed.createFeedReader,
    exec: async () => ({ code: 0, stdout: JSON.stringify({ version: 1, port: 32000, pid: 1, token: 'a'.repeat(64) }), stderr: '' }),
    fetch: async () => ({ ok: true, json: async () => structuredClone(snapshot) }),
  } });
  onTestFinished(() => h.view.close());
  h.nativeAgents.splice(0, h.nativeAgents.length, ...Array.from({ length: 7 }, (_, i) => agent(`live-${i + 10}`, `pane-${i}`)));
  h.nativeTerminals.splice(0, h.nativeTerminals.length, ...Array.from({ length: 7 }, (_, i) => terminal(`live-${i + 10}`)));
  await h.ready();
  await h.view.spiderFeedLoad;
  expect(h.view.spiderFeedError).toBeNull();
  expect(h.view.spiderFeeds).toHaveLength(17);
  for (const original of current as any[]) expect(h.view.spiderFeeds.find((row: any) => row.sessionId === original.sessionId)).toEqual(original);
  const tree = h.view.render(h.cx);
  for (let i = 10; i < 17; i++) expect(byId(tree, `ag-live-${i}`)).toBeDefined();
});

it.each(['replacement', 'disk error', 'wire error', 'window show', 'watch error', 'hung snapshot'] as const)('shows newer runs with a private reader after %s', async fault => {
  const artifact = await buildFeedReaderArtifact();
  const scratch = resolve('.spider/scratch'); mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, 'agents-reader-'));
  const start = 1_000_000, now = vi.spyOn(Date, 'now').mockReturnValue(start);
  const leases: { port: number; pid: number; token: string }[] = [];
  const readerPath = join(root, 'feed-reader.mjs'), cliPath = join(root, 'cli.mjs');
  const launch = (program = process.execPath, args = [readerPath, '--root', root]) => new Promise<{ code: number; stdout: string; stderr: string }>((finish, reject) => {
    execFile(program, args, { env: { ...process.env, TMPDIR: root } }, (error, stdout, stderr) => {
      if (error) { reject(new Error('Private reader launch failed', { cause: error })); return; }
      leases.push(JSON.parse(stdout)); finish({ code: 0, stdout, stderr });
    });
  });
  const release = ({ port, token }: typeof leases[number]) => fetch(`http://127.0.0.1:${port}/close`, {
    method: 'POST', headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(2000),
  }).then(response => response.json());
  let teardown: (() => Promise<void>) | undefined;
  let paneService: ReturnType<typeof createPaneService> | undefined;
  onTestFinished(async () => {
    try { await teardown?.(); await paneService?.stop(); await Promise.allSettled(leases.map(release)); }
    finally { now.mockRestore(); rmSync(root, { recursive: true, force: true }); }
  });
  writeFileSync(readerPath, artifact);
  const publish = (id: string, address: string, name: string | null, revision: number) => {
    const dir = join(root, 'sessions', id); mkdirSync(dir, { recursive: true });
    const template = structuredClone(emptyRunName);
    const updated = { ...template, sessionId: id, revision, updatedAt: Date.now(),
      owner: { ...template.owner, sessionId: id, terminal: { ...template.owner.terminal, coreId: 'local-core', terminalId: address, address } },
      runs: { ...template.runs, rows: [{ ...template.runs.rows[0], id: `${id}-run`, ownerSessionId: id, name }] } };
    writeFileSync(join(dir, '.next'), name === null ? '{invalid' : JSON.stringify(updated), { mode: 0o600 });
    renameSync(join(dir, '.next'), join(dir, 'session.json'));
  };
  publish('left', 'local', 'Initial run', 1);
  publish('right', 'second', 'Other run', 1);
  if (fault === 'replacement' || fault === 'watch error') {
    const state: PlacementState = { version: 2, revision: 0, slots: [], attempts: [], presentations: [], choices: [], launches: [] };
    paneService = createPaneService({
      root: join(root, 'panes'), store: { read: async () => state, update: async () => { throw new Error('Unexpected placement write'); } },
      hc: { identity: async () => ({ coreId: 'local-core', socket: '/fixture/core.sock', sessionNamespace: 'fixture' }) } as HcClient,
      app: null, clock: Date.now, coreAvailable: async () => true,
      machines: async () => [parseMachineChoice({ key: 'local-core', alias: null, label: 'Desk', coreId: 'local-core', machineId: null, state: 'connected' })],
      inventory: async () => {
        // Observe the same files the endpoint reads, independently of the HTTP reader.
        const rows = ['left', 'right'].map(id => {
          const source = feed.parseFeed(readFileSync(join(root, 'sessions', id, 'session.json'), 'utf8'))!;
          const { terminal, sessionId, generation } = source.owner;
          return { sessionId, generation, owner: source.owner, name: source.owner.name, status: source.status.effective, updatedAt: source.updatedAt,
            target: { coreId: terminal.coreId, terminalId: terminal.terminalId, address: `${terminal.coreId}/${terminal.terminalId}`, createdMs: 1,
              identityLabels: {}, alias: null, machineId: null, kind: 'session', sessionId, generation, homeEpoch: null, runId: null, consoleId: null, name: null, cwd: source.owner.cwd },
            machineKey: 'local-core', unavailableReason: null, consoles: [], children: source.runs.rows.map(run => ({ runId: run.id, name: run.name, status: run.status })) };
        });
        return parsePaneInventoryPage({ version: 1, rows, next: null, complete: true });
      },
      validateTarget: async target => target, closeSession: async () => 'ended', targetFacts: async () => ({}), renewLeases: async () => {},
      appCapabilities: async () => ({ backgroundTabCreation: false, explicitTargetSwap: false, noFocusConversion: false, commandDigest: 'a'.repeat(64) }),
      subscribe: () => () => {}, schedule: () => () => {}, dispatch: async () => { throw new Error('Unexpected pane action'); },
    });
    await paneService.reconcile();
  }
  let paneReads = 0;
  const paneSnapshot = () => paneService?.request({ version: 1, op: 'snapshot', operationId: `reader-test-${++paneReads}` });
  let visible = true, incompatible = false, watchWorks = true, wakeWatch: ((paths: string[]) => void) | undefined;
  let pendingRead: Promise<unknown> | undefined;
  let holdNextReply = false, replyHeld!: () => void, releaseReply!: () => void;
  const reachedReply = new Promise<void>(resolve => { replyHeld = resolve; });
  const heldReply = new Promise<void>(resolve => { releaseReply = resolve; });
  onTestFinished(releaseReply);
  const mount = () => fixture('0.1.21', { feedRoot: true, scheduledModel: true, ports: {
    props: () => ({ feedRoot: root, nodePath: process.execPath, cliPath, labelContract: HerdrLabelContract, paneServiceConfigured: Boolean(paneService) }),
    window: () => ({ visible, platform: 'macos' }),
    exec: launch,
    requestPaneService: paneSnapshot,
    projectNavigation: navigation.projectNavigation,
    createFeedReader: (...args: Parameters<typeof feed.createFeedReader>) => {
      const reader = feed.createFeedReader(...args);
      return { ...reader, read: () => (pendingRead = reader.read()) };
    },
    fetch: async (url: string, init: RequestInit) => {
      const response = await fetch(url, { ...init, signal: AbortSignal.timeout(2000) });
      if (!url.endsWith('/snapshot')) return response;
      if (holdNextReply) {
        holdNextReply = false;
        await response.json(); replyHeld();
        await heldReply;
        return { ok: true, json: async () => ({ version: 1, entries: [], changes: [], errors: [] }) };
      }
      if (!incompatible) return response;
      return { ok: response.ok, json: async () => {
        const snapshot = await response.json();
        // A mixed-version daemon can emit a feed that this mod's decoder rejects.
        for (const change of snapshot.changes) if (change.source === 'right') change.feed.status.effective = 'future-status';
        return snapshot;
      } };
    },
    watchFolder: () => {
      if (!watchWorks) throw new Error('Watch unavailable');
      const pending = new Promise<string[]>(resolve => { wakeWatch = resolve; });
      return Object.assign(pending, { cancel() {} });
    },
  } });
  const open = () => {
    const view = mount();
    teardown = () => view.view.close();
    view.nativeAgents.splice(0, view.nativeAgents.length, agent('local', 'p1'), agent('second', 'p2'));
    view.nativeTerminals.splice(0, view.nativeTerminals.length, terminal('local', { 'spider.session': 'left' }), terminal('second', { 'spider.session': 'right' }));
    return view;
  };
  const h = open();
  const settle = async () => { await pendingRead?.catch(() => {}); await microtasks(); h.flushTasks(); };
  const tick = (ms: number) => {
    now.mockReturnValue(start + ms);
    h.timers.find(timer => timer.delay === 1000 && !timer.cancelled)!.callback(h.cx);
  };
  const advance = async (ms: number) => { tick(ms); await settle(); };
  await h.ready(); await settle();
  expect(texts(h.view.render(h.cx))).toEqual(expect.arrayContaining(['Initial run', 'Other run']));

  if (fault === 'window show') { visible = false; await advance(25_000); }
  if (fault === 'replacement' || fault === 'window show') {
    const original = leases[0];
    expect(await release(original)).toEqual({ ok: true });
    await launch();
    expect(leases.at(-1)?.pid).not.toBe(original.pid);
  }
  const changedAt = fault === 'window show' ? 30_000 : 5000;
  now.mockReturnValue(start + changedAt);
  publish('left', 'local', 'Current run', 2);
  publish('right', 'second', fault === 'disk error' ? null : 'New sibling', 2);
  incompatible = fault === 'wire error';
  if (fault === 'watch error') { watchWorks = false; wakeWatch?.([]); await microtasks(); }
  if (fault === 'hung snapshot') {
    holdNextReply = true;
    tick(changedAt);
    await reachedReply;
    const deadline = h.timers.find(timer => !timer.cancelled && timer.delay > 1000 && timer.delay < feed.FEED_REFRESH_MS)!;
    now.mockReturnValue(start + changedAt + deadline.delay);
    deadline.callback(h.cx);
    await settle();
    releaseReply(); await microtasks();
  } else await advance(changedAt);
  // The host can report the window shown after its last refresh tick.
  visible = true;
  expect(texts(h.view.render(h.cx))).toContain('Current run');
  expect(texts(h.view.render(h.cx))).not.toContain('Initial run');
  if (fault === 'replacement' && paneService) {
    expect(await paneSnapshot()).toMatchObject({ rows: [expect.objectContaining({ sessionId: 'left', children: [expect.objectContaining({ name: 'Initial run' })] }), expect.anything()] });
    const survivor = leases.at(-1)?.pid;
    await h.view.close();
    const rebuilt = open();
    await rebuilt.ready(); await rebuilt.view.spiderFeedLoad; await microtasks(); rebuilt.flushTasks();
    expect(leases.at(-1)?.pid).toBe(survivor);
    expect(texts(rebuilt.view.render(rebuilt.cx))).toContain('Current run');
    await paneService.reconcile();
    expect(await paneSnapshot()).toMatchObject({ rows: [expect.objectContaining({ sessionId: 'left', children: [expect.objectContaining({ name: 'Current run' })] }), expect.anything()] });
  }
  if (fault === 'wire error' || fault === 'disk error') {
    incompatible = false;
    if (fault === 'disk error') publish('right', 'second', 'New sibling', 3);
    await advance(changedAt + 5000);
    expect(texts(h.view.render(h.cx))).toContain('New sibling');
  }
});

it('0.1.18: B stalled snapshot fetch on real feed reader retires old reader so late reply cannot corrupt new cache', async () => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(100000);
  const address = 'core-1/remote-agent';
  const target = { coreId: 'core-1', terminalId: 'remote-agent', address, createdMs: 42, identityLabels: {}, alias: 'box-1.invalid', machineId: 'machine-1', kind: 'session', sessionId: 'remote-session', generation: 'remote-gen', homeEpoch: 1, runId: null, consoleId: null, name: 'Remote worker', cwd: '/home/fixture' };
  const snap = { version: 1, kind: 'snapshot', complete: true, omittedRows: 0, revision: 1, machines: [], targetFacts: {}, rows: [{ sessionId: 'remote-session', generation: 'remote-gen', owner: { terminal: { address } }, target, name: 'Remote worker', status: 'working', machineKey: 'box-1.invalid', children: [], consoles: [], unavailableReason: null }], presentations: [] };
  const sessionFeed = { ...emptyRunName, sessionId: 'fresh-session', runs: { ...emptyRunName.runs,
    rows: emptyRunName.runs.rows.map(row => ({ ...row, ownerSessionId: 'fresh-session' })) } };
  const freshFeed = { ...sessionFeed, generation: 'g2', updatedAt: 102500, owner: { ...emptyRunName.owner, sessionId: 'fresh-session', generation: 'g2', name: 'Fresh' } };
  const staleFeed = { ...sessionFeed, generation: 'g1', updatedAt: 100000, owner: { ...emptyRunName.owner, sessionId: 'fresh-session', generation: 'g1', name: 'Stale' } };
  let launchCalls = 0, snapshotCalls = 0;
  const closePorts: number[] = [];
  let releaseHungFetch!: (value: any) => void;
  const readerAck = (port: number) => ({ version: 1, port, pid: port, token: 'b'.repeat(64) });
  const h = fixture('0.1.21', { presented: true, feedRoot: true, paneServiceConfigured: true, scheduledModel: true, ports: {
    projectNavigation: navigation.projectNavigation,
    createFeedReader: feed.createFeedReader,
    exec: async (_program: string, args: string[]) => {
      if (args[0]?.endsWith('feed-reader.mjs')) {
        launchCalls++;
        return { code: 0, stdout: JSON.stringify(readerAck(41000 + launchCalls)), stderr: '' };
      }
      return { code: 0, stdout: JSON.stringify({ version: 1, kind: 'outcome', outcome: { status: 'complete' } }), stderr: '' };
    },
    fetch: (url: string, init?: { body?: string }) => {
      const port = Number(new URL(url).port);
      if (url.endsWith('/close')) { closePorts.push(port); return Promise.resolve({ ok: true, json: async () => ({}) }); }
      snapshotCalls++;
      if (snapshotCalls === 1) return new Promise(resolve => { releaseHungFetch = resolve; });
      const body = JSON.parse(init?.body ?? '{}');
      const knownStamp = body.known?.['fresh-session'];
      return Promise.resolve({
        ok: true,
        json: async () => ({
          version: 1,
          entries: [{ source: 'fresh-session', stamp: 'stamp-2', updatedAt: freshFeed.updatedAt }],
          changes: knownStamp === 'stamp-2' ? [] : [{ source: 'fresh-session', stamp: 'stamp-2', feed: freshFeed }],
          errors: [],
        }),
      });
    },
    requestPaneService: async () => snap,
    globalThis: { window: { sessionStorage: {} } },
    window: () => ({ active: true, platform: 'macos', visible: true }),
    createMoveDisplays: () => ({ tick() {}, observe() {}, hasLive: () => false, value: () => null, close() {} }),
  } });
  const settle = async () => {
    await h.view.spiderFeedLoad;
    await microtasks();
    h.flushTasks();
  };
  try {
    await h.ready();
    await microtasks();
    h.flushTasks();
    expect(launchCalls).toBe(1);
    expect(snapshotCalls).toBe(1);
    expect(h.view.spiderFeedLoad).toBeInstanceOf(Promise);

    const feedTick = h.timers.find(timer => !timer.cancelled && timer.delay === 1000)!;
    const deadline = h.timers.find(timer => !timer.cancelled && timer.delay > 1000 && timer.delay < feed.FEED_REFRESH_MS)!;
    clock.mockReturnValue(100000 + deadline.delay);
    deadline.callback(h.cx);
    await settle();
    expect(launchCalls).toBe(2);
    expect(closePorts).toContain(41001);
    expect(h.view.spiderFeeds).toHaveLength(1);
    expect(h.view.spiderFeeds[0].owner.name).toBe('Fresh');
    expect(h.view.spiderFeedError).toBeNull();

    // Release the orphaned fetch from reader 41001 with stale stamps; it must not corrupt reader 41002's cache or view state.
    releaseHungFetch({
      ok: true,
      json: async () => ({
        version: 1,
        entries: [{ source: 'fresh-session', stamp: 'stamp-1', updatedAt: 100000 }],
        changes: [{ source: 'fresh-session', stamp: 'stamp-1', feed: staleFeed }],
        errors: [],
      }),
    });
    await microtasks();
    await microtasks();
    expect(h.view.spiderFeeds[0].owner.name).toBe('Fresh');

    // A subsequent delta read on reader 41002 still validates cleanly with stamp-2.
    clock.mockReturnValue(105000);
    feedTick.callback(h.cx);
    await settle();
    expect(launchCalls).toBe(2);
    expect(snapshotCalls).toBe(3);
    expect(h.view.spiderFeeds[0].owner.name).toBe('Fresh');
    expect(h.view.spiderFeedError).toBeNull();
  } finally {
    clock.mockRestore();
    await h.view.close();
  }
});

it('0.1.18: B pane service keeps refreshing while window is hidden so remote actions never go stale on wake', async () => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(100000);
  const address = 'core-1/remote-agent';
  const target = { coreId: 'core-1', terminalId: 'remote-agent', address, createdMs: 42, identityLabels: {}, alias: 'box-1.invalid', machineId: 'machine-1', kind: 'session', sessionId: 'remote-session', generation: 'remote-gen', homeEpoch: 1, runId: null, consoleId: null, name: 'Remote worker', cwd: '/home/fixture' };
  const snap = { version: 1, kind: 'snapshot', complete: true, omittedRows: 0, revision: 1, machines: [], targetFacts: {}, rows: [{ sessionId: 'remote-session', generation: 'remote-gen', owner: { terminal: { address } }, target, name: 'Remote worker', status: 'working', machineKey: 'box-1.invalid', children: [], consoles: [], unavailableReason: null }], presentations: [] };
  let paneCalls = 0, visible = false;
  const h = fixture('0.1.21', { presented: true, feedRoot: true, paneServiceConfigured: true, scheduledModel: true, ports: {
    projectNavigation: navigation.projectNavigation,
    createFeedReader: () => ({ read: () => new Promise(() => {}), close: async () => {} }),
    requestPaneService: async () => { paneCalls++; return snap; },
    globalThis: { window: { sessionStorage: {} } },
    window: () => ({ active: true, platform: 'macos', visible }),
    createMoveDisplays: () => ({ tick() {}, observe() {}, hasLive: () => false, value: () => null, close() {} }),
  } });
  try {
    await h.ready();
    await microtasks();
    h.flushTasks();
    expect(paneCalls).toBe(1);
    const feedTick = h.timers.find(timer => !timer.cancelled && timer.delay === 1000)!;
    // Display stays hidden for 25s (past FEED_DISCONNECT_MS); hidden tick refreshes pane service.
    clock.mockReturnValue(125000);
    feedTick.callback(h.cx);
    await microtasks();
    h.flushTasks();
    expect(paneCalls).toBe(2);
    // Waking immediately (before any new tick fires) renders enabled remote rows with no stale flash.
    visible = true;
    const root = h.view.render(h.cx);
    expect(byId(root, `ag-${address}`)?.events.on_click).toBeDefined();
  } finally {
    clock.mockRestore();
    await h.view.close();
  }
});

it.each(['0.1.21'] as const)('%s: B surfaces the unavailable banner and disables remote rows when pane service stops responding even if feed read is hung', async version => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(100000);
  const address = 'core-1/remote-agent';
  const target = { coreId: 'core-1', terminalId: 'remote-agent', address, createdMs: 42, identityLabels: {}, alias: 'box-1.invalid', machineId: 'machine-1', kind: 'session', sessionId: 'remote-session', generation: 'remote-gen', homeEpoch: 1, runId: null, consoleId: null, name: 'Remote worker', cwd: '/home/fixture' };
  const snap = { version: 1, kind: 'snapshot', complete: true, omittedRows: 0, revision: 1, machines: [], targetFacts: {}, rows: [{ sessionId: 'remote-session', generation: 'remote-gen', owner: { terminal: { address } }, target, name: 'Remote worker', status: 'working', machineKey: 'box-1.invalid', children: [], consoles: [], unavailableReason: null }], presentations: [] };
  let paneOk = true;
  const h = fixture(version, { presented: true, feedRoot: true, paneServiceConfigured: true, scheduledModel: true, ports: {
    projectNavigation: navigation.projectNavigation,
    createFeedReader: () => ({ read: () => new Promise(() => {}), close: async () => {} }),
    requestPaneService: async () => {
      if (paneOk) return snap;
      throw new Error('pane service down');
    },
    globalThis: { window: { sessionStorage: {} } },
    window: () => ({ active: true, platform: 'macos', visible: true }),
    createMoveDisplays: () => ({ tick() {}, observe() {}, hasLive: () => false, value: () => null, close() {} }),
  } });
  try {
    await h.ready();
    await microtasks();
    h.flushTasks();
    const tickDelay = version === '0.1.21' ? 1000 : feed.FEED_REFRESH_MS;
    const feedTick = h.timers.find(timer => !timer.cancelled && timer.delay === tickDelay)!;

    // Pane service goes down after initial success; advance past FEED_DISCONNECT_MS (20s).
    paneOk = false;
    clock.mockReturnValue(125000);
    feedTick.callback(h.cx);
    await microtasks();
    h.flushTasks();
    const unavailableRoot = h.view.render(h.cx);
    expect(byId(unavailableRoot, `ag-${address}`)?.events.on_click).toBeUndefined();
    expect(texts(unavailableRoot)).toContain('Pane service unavailable; run doctor');

    // When pane service comes back after backoff, remote actions re-enable and banner clears.
    paneOk = true;
    clock.mockReturnValue(140000);
    feedTick.callback(h.cx);
    await microtasks();
    h.flushTasks();
    const recoveredRoot = h.view.render(h.cx);
    expect(byId(recoveredRoot, `ag-${address}`)?.events.on_click).toBeDefined();
    expect(texts(recoveredRoot)).not.toContain('Pane service unavailable; run doctor');
  } finally {
    clock.mockRestore();
    await h.view.close();
  }
});


it.each(['0.1.21'] as const)('%s: installed navigation clears a remote viewer open after its pane appears', async version => {
  vi.useFakeTimers();
  onTestFinished(() => { vi.useRealTimers(); });
  const nav = readFileSync(resolve('packages/herdr/assets/shared/navigation.js'), 'utf8')
    .replace(/^import .*;\s*$/gm, '').replaceAll('export function ', 'function ');
  const projectNavigation = new Function('filterTopLevelAgents', 'projectAgentChildren', 'agentDisplayName', 'FEED_DISCONNECT_MS', 'projectPanePresentations', `${nav}; return projectNavigation;`)(children.filterTopLevelAgents, children.projectAgentChildren, feed.agentDisplayName, feed.FEED_DISCONNECT_MS, projectPanePresentations);
  const panes: { pane: string; terminal: string; tab: string; cwd: string | null }[] = [];
  const h = fixture(version, { presented: true, paneServiceConfigured: true, ports: { projectNavigation, panes: () => panes } });
  let release!: (value: { code: number; stdout: string; stderr: string }) => void;
  onTestFinished(async () => { release?.(ok()); await h.view.close(); });
  await h.ready();
  const originalTimer = h.view.spiderFeedTimer;
  h.view.spiderFeedTimer = { ...originalTimer, after: (delay: number, callback: (cx: unknown) => void) => {
    if (delay !== 30000) return originalTimer.after(delay, callback);
    const id = setTimeout(() => callback(h.cx), delay);
    return { cancel: () => clearTimeout(id) };
  } };
  const address = 'core-1/source';
  const target = { coreId: 'core-1', terminalId: 'source', address, createdMs: 42, identityLabels: {}, alias: 'box-1.invalid', machineId: 'machine-1', kind: 'session', sessionId: 'source-session', generation: 'source-gen', homeEpoch: 1, runId: null, consoleId: null, name: 'Source writer', cwd: '/fixture' };
  const snapshot = { version: 1, kind: 'snapshot', complete: true, omittedRows: 0, rows: [{ sessionId: 'source-session', generation: 'source-gen', owner: { terminal: { address } }, target, name: 'Source writer', status: 'working', machineKey: 'box-1.invalid', children: [{ runId: 'child-one', name: 'Source child', status: 'running' }], consoles: [], unavailableReason: null }], presentations: [] };
  h.view.spiderPaneSnapshot = snapshot;
  h.view.spiderPaneIndex = navigation.indexPaneNavigation(snapshot as any);
  h.setExec(() => new Promise((resolve: (value: { code: number; stdout: string; stderr: string }) => void) => { release = resolve; }));
  const row = () => byId(h.view.render(h.cx), 'sub-run:source-session:child-one')!;
  const label = () => row().children.flatMap(child => typeof child === 'string' ? [child] : texts(child));
  row().events.on_click({}, h.cx);
  expect(label()).toContain('Opening');
  h.setExec(async () => ok(snapshot));
  release(ok({ version: 1, kind: 'outcome', outcome: { status: 'pending', reason: 'operation-in-progress' } }));
  await microtasks();
  const viewer = { id: 'viewer', revision: 1, mode: 'proxy', role: 'subagent', target: { ...target, terminalId: 'viewer-source', address: 'core-1/viewer-source', kind: 'subagent', runId: 'child-one' }, proxy: 'local-viewer', slot: { space: 's1', tab: 'tab', pane: 'viewer-pane' }, visibility: 'visible', launch: 'acknowledged', closeOperationId: null, conversion: null };
  const shown = { ...snapshot, presentations: [viewer] };
  h.view.spiderPaneSnapshot = shown;
  h.view.spiderPaneIndex = navigation.indexPaneNavigation(shown as any);
  expect(label()).toContain('Opening');
  panes.push({ pane: 'other-pane', terminal: 'other-viewer', tab: 'tab', cwd: null });
  expect(label()).toContain('Opening');
  panes.push({ pane: 'viewer-pane', terminal: 'local-viewer', tab: 'tab', cwd: null });
  expect(h.view.spiderCurrentNavigation(h.nativeTerminals).children.get('session:source-session')[0].action.kind).toBe('pane');
  expect(label()).toContain('Open');
  vi.advanceTimersByTime(30000);
  expect(label()).toContain('Open');
  expect(label()).not.toContain('Viewer not confirmed. Try again.');
  const key = { sessionId: 'source-session', generation: 'source-gen', runId: 'child-one', coreId: 'core-1', terminalId: 'source', createdMs: 42 };
  expect(h.view.spiderSubagentOpens.state(key)).toBeNull();
});

for (const version of ['0.1.21'] as const) {
 it(`${version}: shows Opening until a slow subagent has a focusable pane`, async ({ onTestFinished }) => {
  const panes: { pane: string; terminal: string; tab: string; cwd: string | null }[] = [];
  const h = fixture(version, { presented: true, paneServiceConfigured: true, ports: { projectNavigation: navigation.projectNavigation, panes: () => panes } });
  let release!: (value: { code: number; stdout: string; stderr: string }) => void;
  onTestFinished(async () => { release?.(ok()); await h.view.close(); });
  await h.ready();
  const address = 'core-1/source';
  const target = { coreId: 'core-1', terminalId: 'source', address, createdMs: 42, identityLabels: {}, alias: 'box-1.invalid', machineId: 'machine-1', kind: 'session', sessionId: 'source-session', generation: 'source-gen', homeEpoch: 1, runId: null, consoleId: null, name: 'Source writer', cwd: '/fixture' };
  const snapshot = { version: 1, kind: 'snapshot', complete: true, omittedRows: 0, rows: [{ sessionId: 'source-session', generation: 'source-gen', owner: { terminal: { address } }, target, name: 'Source writer', status: 'working', machineKey: 'box-1.invalid', children: [{ runId: 'child-one', name: 'Source child', status: 'running' }], consoles: [], unavailableReason: null }], presentations: [] };
  h.view.spiderPaneSnapshot = snapshot;
  h.view.spiderPaneIndex = navigation.indexPaneNavigation(snapshot as any);
  h.setExec(() => new Promise((resolve: (value: { code: number; stdout: string; stderr: string }) => void) => { release = resolve; }));
  const row = () => byId(h.view.render(h.cx), 'sub-run:source-session:child-one')!;
  expect(row()?.events.on_click).toBeDefined();
  row().events.on_click({}, h.cx);
  expect(row().children.flatMap(child => typeof child === 'string' ? [child] : texts(child))).toContain('Opening');
  row().events.on_click({}, h.cx);
  expect(h.execCalls).toHaveLength(1);
  expect(h.view.spiderFeedError).toBeFalsy();
  h.setExec(async () => ok(snapshot));
  release(ok({ version: 1, kind: 'outcome', outcome: { status: 'pending', reason: 'operation-in-progress' } }));
  await microtasks();
  expect(row().children.flatMap(child => typeof child === 'string' ? [child] : texts(child))).toContain('Opening');
  expect(h.view.spiderFeedError).toBeFalsy();
  expect(h.execCalls.slice(1).every(args => JSON.parse((args[1] as string[]).at(-1)!).op === 'snapshot')).toBe(true);
  const viewer = { id: 'viewer', revision: 1, mode: 'proxy', role: 'subagent', target: { ...target, terminalId: 'viewer-source', address: 'core-1/viewer-source', kind: 'subagent', runId: 'child-one' }, proxy: 'local-viewer', slot: { space: 's1', tab: 'tab', pane: 'viewer-pane' }, visibility: 'visible', launch: 'acknowledged', closeOperationId: null, conversion: null };
  const shown = { ...snapshot, presentations: [viewer] };
  h.view.spiderPaneSnapshot = shown;
  h.view.spiderPaneIndex = navigation.indexPaneNavigation(shown as any);
  expect(row().children.flatMap(child => typeof child === 'string' ? [child] : texts(child))).toContain('Opening');
  const expiry = h.timers.find(timer => timer.delay === 30000 && timer.kind === "after")!;
  expect(expiry).toBeDefined();
  expect(h.timers.filter(timer => timer.delay === 30000 && timer.kind === "after").map(timer => timer.cancelled)).toEqual([false]);
  const key = { sessionId: 'source-session', generation: 'source-gen', runId: 'child-one', coreId: 'core-1', terminalId: 'source', createdMs: 42 };
  expect(h.view.spiderSubagentOpens.state(key)).toEqual({ kind: 'opening' });
  expiry.callback(h.cx);
  expect(h.view.spiderSubagentOpens.state(key)).toEqual({ kind: 'error', reason: 'Viewer not confirmed. Try again.' });
  expect(row().children.flatMap(child => typeof child === 'string' ? [child] : texts(child))).toContain('Viewer not confirmed. Try again.');
  panes.push({ pane: 'viewer-pane', terminal: 'local-viewer', tab: 'tab', cwd: null });
  const root = h.view.render(h.cx);
  expect(texts(root)).toContain('Source writer');
  expect(texts(root)).toContain('Open');
  expect(byId(root, 'machine:box-1.invalid')).toBeDefined();
  byId(root, 'sub-run:source-session:child-one')!.events.on_click({}, h.cx);
  // The installed navigation rechecks remote-owned viewers via the pane service.
  // The old fixture injected the unpatched navigation helper and focused directly.
  expect(h.commands).not.toContainEqual(['pane.focus', { pane: 'viewer-pane' }]);
  const opens = h.execCalls.map(args => JSON.parse((args[1] as string[]).at(-1)!)).filter(request => request.op === 'open-auxiliary');
  expect(opens).toHaveLength(2);
  expect(opens[1]).toMatchObject({ sessionId: 'source-session', generation: 'source-gen', view: { kind: 'subagent', runId: 'child-one' } });
});

it(`${version}: shows a viewer refusal on its child without changing run status`, async ({ onTestFinished }) => {
  const h = fixture(version, { presented: true, ports: { projectNavigation: navigation.projectNavigation } });
  onTestFinished(() => h.view.close());
  await h.ready();
  const address = 'core-1/source';
  const target = { coreId: 'core-1', terminalId: 'source', address, createdMs: 42, identityLabels: {}, alias: 'box-1.invalid', machineId: 'machine-1', kind: 'session', sessionId: 'source-session', generation: 'source-gen', homeEpoch: 1, runId: null, consoleId: null, name: 'Source writer', cwd: '/fixture' };
  const snapshot = { version: 1, kind: 'snapshot', complete: true, omittedRows: 0, rows: [{ sessionId: 'source-session', generation: 'source-gen', owner: { terminal: { address } }, target, name: 'Source writer', status: 'working', machineKey: 'box-1.invalid', children: [{ runId: 'child-one', name: 'Source child', status: 'running' }], consoles: [], unavailableReason: null }], presentations: [] };
  h.view.spiderPaneSnapshot = snapshot;
  h.view.spiderPaneIndex = navigation.indexPaneNavigation(snapshot as any);
  h.setExec(async () => ok({ version: 1, kind: 'outcome', outcome: { status: 'pending', reason: 'destination-missing' } }));
  const before = byId(h.view.render(h.cx), 'sub-run:source-session:child-one')!;
  const icons = before.children.flatMap(all).map(node => node.svg).filter(Boolean);
  before.events.on_click({}, h.cx);
  await microtasks();
  const child = byId(h.view.render(h.cx), 'sub-run:source-session:child-one')!;
  expect(child.children.flatMap(all).map(node => node.svg).filter(Boolean)).toEqual(icons);
  expect(child.children.flatMap(value => typeof value === 'string' ? [value] : texts(value))).toContain('Select a local space and try again.');
  const message = child.children.flatMap(all).find(node => node.children.includes('Select a local space and try again.'))!;
  expect(call(message, 'tooltip')).toEqual(['Select a local space and try again.']);
  expect(call(message, 'accessibility_label')).toEqual(['Select a local space and try again.']);
  expect(h.view.spiderFeedError).toBeFalsy();
  expect(child.events.on_click).toBeDefined();
  child.events.on_click({}, h.cx);
  await microtasks();
  expect(h.execCalls.filter(args => JSON.parse((args[1] as string[]).at(-1)!).op === 'open-auxiliary')).toHaveLength(2);
});
}


it('0.1.18: scheduled model notifies before a viewer request settles', async ({ onTestFinished }) => {
  const h = fixture('0.1.21', { presented: true, scheduledModel: true, ports: { projectNavigation: navigation.projectNavigation } });
  let release!: (value: { code: number; stdout: string; stderr: string }) => void;
  onTestFinished(async () => { release?.(ok()); await h.view.close(); });
  await h.ready();
  const address = 'core-1/source';
  const target = { coreId: 'core-1', terminalId: 'source', address, createdMs: 42, identityLabels: {}, alias: 'box-1.invalid', machineId: 'machine-1', kind: 'session', sessionId: 'source-session', generation: 'source-gen', homeEpoch: 1, runId: null, consoleId: null, name: 'Source writer', cwd: '/fixture' };
  const snapshot = { version: 1, kind: 'snapshot', complete: true, omittedRows: 0, rows: [{ sessionId: 'source-session', generation: 'source-gen', owner: { terminal: { address } }, target, name: 'Source writer', status: 'working', machineKey: 'box-1.invalid', children: [{ runId: 'child-one', name: 'Source child', status: 'running' }], consoles: [], unavailableReason: null }], presentations: [] };
  h.view.spiderPaneSnapshot = snapshot; h.view.spiderPaneIndex = navigation.indexPaneNavigation(snapshot as any);
  h.view.spiderPaneRevision = (h.view.spiderPaneRevision ?? 0) + 1;
  h.view.spiderRequestRefresh(); h.flushTasks();
  h.setExec(() => new Promise((resolve: (value: { code: number; stdout: string; stderr: string }) => void) => { release = resolve; }));
  const before = h.notifications;
  byId(h.view.render(h.cx), 'sub-run:source-session:child-one')!.events.on_click({}, h.cx);
  expect(h.notifications).toBeGreaterThan(before);
  h.flushTasks();
  expect(texts(h.view.render(h.cx))).toContain('Opening');
});


it('0.1.18: ignores incomplete and stale source snapshots during replacement', async ({ onTestFinished }) => {
  const h = fixture('0.1.21', { presented: true, ports: { projectNavigation: navigation.projectNavigation } });
  const releases: ((value: { code: number; stdout: string; stderr: string }) => void)[] = [];
  onTestFinished(async () => { for (const release of releases) release(ok()); await h.view.close(); });
  await h.ready();
  const address = 'core-1/source';
  const target = { coreId: 'core-1', terminalId: 'source', address, createdMs: 42, identityLabels: {}, alias: 'box-1.invalid', machineId: 'machine-1', kind: 'session', sessionId: 'source-session', generation: 'source-gen', homeEpoch: 1, runId: null, consoleId: null, name: 'Source writer', cwd: '/fixture' };
  const row = { sessionId: 'source-session', generation: 'source-gen', owner: { terminal: { address } }, target, name: 'Source writer', status: 'working', machineKey: 'box-1.invalid', children: [{ runId: 'child-one', name: 'Source child', status: 'running' }], consoles: [], unavailableReason: null };
  const snapshot = { version: 1, kind: 'snapshot', complete: true, omittedRows: 0, rows: [row], presentations: [] };
  const oldIndex = navigation.indexPaneNavigation(snapshot as any);
  h.view.spiderPaneIndex = oldIndex; h.view.spiderPaneSnapshot = snapshot;
  h.setExec(() => new Promise((resolve: (value: { code: number; stdout: string; stderr: string }) => void) => { releases.push(resolve); }));
  byId(h.view.render(h.cx), 'sub-run:source-session:child-one')!.events.on_click({}, h.cx);
  const oldModel = h.view.spiderModel.snapshot;
  const oldKey = { sessionId: 'source-session', generation: 'source-gen', runId: 'child-one', coreId: 'core-1', terminalId: 'source', createdMs: 42 };
  const nextRow = { ...row, generation: 'source-gen-two', target: { ...target, generation: 'source-gen-two', createdMs: 43 } };
  const incomplete = { ...snapshot, complete: false, rows: [nextRow] };
  h.view.spiderPaneIndex = navigation.indexPaneNavigation(incomplete as any); h.view.spiderPaneSnapshot = incomplete;
  h.view.render(h.cx);
  expect(h.view.spiderSubagentOpens.state(oldKey)).toEqual({ kind: 'opening' });
  const missingCount = { ...incomplete, complete: true, omittedRows: undefined };
  h.view.spiderPaneIndex = navigation.indexPaneNavigation(missingCount as any); h.view.spiderPaneSnapshot = missingCount;
  h.view.render(h.cx);
  expect(h.view.spiderSubagentOpens.state(oldKey)).toEqual({ kind: 'opening' });
  const current = { ...incomplete, complete: true };
  h.view.spiderPaneIndex = navigation.indexPaneNavigation(current as any); h.view.spiderPaneSnapshot = current;
  h.view.spiderPaneService = { state: () => ({ configured: true, unavailable: true }), close() {} };
  h.view.render(h.cx);
  expect(h.view.spiderSubagentOpens.state(oldKey)).toEqual({ kind: 'opening' });
  h.view.spiderPaneService = null;
  const next = byId(h.view.render(h.cx), 'sub-run:source-session:child-one')!;
  expect(h.view.spiderSubagentOpens.state(oldKey)).toBeNull();
  next.events.on_click({}, h.cx);
  const newKey = { ...oldKey, generation: 'source-gen-two', createdMs: 43 };
  expect(h.view.spiderSubagentOpens.state(newKey)).toEqual({ kind: 'opening' });
  h.view.spiderProjectNavigation(oldModel, oldIndex, h.host.focused(), Date.now());
  expect(h.view.spiderSubagentOpens.state(newKey)).toEqual({ kind: 'opening' });
  expect(h.execCalls).toHaveLength(2);
});


it('0.1.18: clears a pending child when a complete source snapshot drops it', async ({ onTestFinished }) => {
  const h = fixture('0.1.21', { presented: true, ports: { projectNavigation: navigation.projectNavigation } });
  let release!: (value: { code: number; stdout: string; stderr: string }) => void;
  onTestFinished(async () => { release?.(ok()); await h.view.close(); });
  await h.ready();
  const address = 'core-1/source';
  const target = { coreId: 'core-1', terminalId: 'source', address, createdMs: 42, identityLabels: {}, alias: 'box-1.invalid', machineId: 'machine-1', kind: 'session', sessionId: 'source-session', generation: 'source-gen', homeEpoch: 1, runId: null, consoleId: null, name: 'Source writer', cwd: '/fixture' };
  const row = { sessionId: 'source-session', generation: 'source-gen', owner: { terminal: { address } }, target, name: 'Source writer', status: 'working', machineKey: 'box-1.invalid', children: [{ runId: 'child-one', name: 'Source child', status: 'running' }], consoles: [], unavailableReason: null };
  const snapshot = { version: 1, kind: 'snapshot', complete: true, omittedRows: 0, rows: [row], presentations: [] };
  const setSnapshot = (value: typeof snapshot) => { h.view.spiderPaneIndex = navigation.indexPaneNavigation(value as any); h.view.spiderPaneSnapshot = value; h.view.render(h.cx); };
  setSnapshot(snapshot);
  h.setExec(() => new Promise((resolve: (value: { code: number; stdout: string; stderr: string }) => void) => { release = resolve; }));
  const child = () => byId(h.view.render(h.cx), 'sub-run:source-session:child-one')!;
  const text = () => child().children.flatMap(value => typeof value === 'string' ? [value] : texts(value));
  child().events.on_click({}, h.cx);
  expect(text()).toContain('Opening');
  setSnapshot({ ...snapshot, complete: false, rows: [{ ...row, children: [] }] });
  setSnapshot(snapshot);
  expect(text()).toContain('Opening');
  setSnapshot({ ...snapshot, rows: [{ ...row, children: [] }] });
  setSnapshot(snapshot);
  expect(text()).not.toContain('Opening');
  expect(h.timers.filter(timer => timer.delay === 30000 && timer.kind === 'after').every(timer => timer.cancelled)).toBe(true);
});

it('0.1.18: viewer status uses bounded dim and error chip styles', async ({ onTestFinished }) => {
  const h = fixture('0.1.21', { presented: true, ports: { projectNavigation: navigation.projectNavigation } });
  let release!: (value: { code: number; stdout: string; stderr: string }) => void;
  onTestFinished(async () => { release?.(ok()); await h.view.close(); });
  await h.ready();
  const address = 'core-1/source';
  const target = { coreId: 'core-1', terminalId: 'source', address, createdMs: 42, identityLabels: {}, alias: 'box-1.invalid', machineId: 'machine-1', kind: 'session', sessionId: 'source-session', generation: 'source-gen', homeEpoch: 1, runId: null, consoleId: null, name: 'Source writer', cwd: '/fixture' };
  const snapshot = { version: 1, kind: 'snapshot', complete: true, omittedRows: 0, rows: [{ sessionId: 'source-session', generation: 'source-gen', owner: { terminal: { address } }, target, name: 'Source writer', status: 'working', machineKey: 'box-1.invalid', children: [{ runId: 'child-one', name: 'Source child', status: 'running' }], consoles: [], unavailableReason: null }], presentations: [] };
  h.view.spiderPaneSnapshot = snapshot; h.view.spiderPaneIndex = navigation.indexPaneNavigation(snapshot as any);
  h.setExec(() => new Promise((resolve: (value: { code: number; stdout: string; stderr: string }) => void) => { release = resolve; }));
  byId(h.view.render(h.cx), 'sub-run:source-session:child-one')!.events.on_click({}, h.cx);
  const chip = (label: string) => all(h.view.render(h.cx)).find(node => node.children.includes(label))!;
  expect(call(chip('Opening'), 'max_w')).toEqual([140]);
  expect(call(chip('Opening'), 'text_size')).toEqual([10]);
  expect(call(chip('Opening'), 'text_color')).toEqual([palette.dim]);
  release(ok({ version: 1, kind: 'outcome', outcome: { status: 'refused', reason: 'destination-missing' } }));
  await microtasks();
  const error = chip('Select a local space and try again.');
  expect(call(error, 'max_w')).toEqual([140]);
  expect(call(error, 'text_color')).toEqual([palette.blocked]);
});

it('0.1.18: a wrong source binding cannot finish or focus an opening', async ({ onTestFinished }) => {
  const panes = [{ pane: 'viewer-pane', terminal: 'local-viewer', tab: 'tab', cwd: null }];
  const h = fixture('0.1.21', { presented: true, ports: { projectNavigation: navigation.projectNavigation, panes: () => panes } });
  let release!: (value: { code: number; stdout: string; stderr: string }) => void;
  onTestFinished(async () => { release?.(ok()); await h.view.close(); });
  await h.ready();
  const address = 'core-1/source';
  const target = { coreId: 'core-1', terminalId: 'source', address, createdMs: 42, identityLabels: {}, alias: 'box-1.invalid', machineId: 'machine-1', kind: 'session', sessionId: 'source-session', generation: 'source-gen', homeEpoch: 1, runId: null, consoleId: null, name: 'Source writer', cwd: '/fixture' };
  const row = { sessionId: 'source-session', generation: 'source-gen', owner: { terminal: { address } }, target, name: 'Source writer', status: 'working', machineKey: 'box-1.invalid', children: [{ runId: 'child-one', name: 'Source child', status: 'running' }], consoles: [], unavailableReason: null };
  const snapshot = { version: 1, kind: 'snapshot', complete: true, omittedRows: 0, rows: [row], presentations: [] as any[] };
  h.view.spiderPaneIndex = navigation.indexPaneNavigation(snapshot as any); h.view.spiderPaneSnapshot = snapshot;
  h.setExec(() => new Promise((resolve: (value: { code: number; stdout: string; stderr: string }) => void) => { release = resolve; }));
  byId(h.view.render(h.cx), 'sub-run:source-session:child-one')!.events.on_click({}, h.cx);
  const wrong = { id: 'viewer', revision: 1, mode: 'proxy', role: 'subagent', target: { ...target, coreId: 'other-core', terminalId: 'viewer-source', address: 'other-core/viewer-source', kind: 'subagent', runId: 'child-one' }, proxy: 'local-viewer', slot: { space: 's1', tab: 'tab', pane: 'viewer-pane' }, visibility: 'visible', launch: 'acknowledged', closeOperationId: null, conversion: null };
  for (const binding of [wrong, { ...wrong, target: { ...wrong.target, coreId: 'core-1', generation: 'other-gen' } }, { ...wrong, target: { ...wrong.target, coreId: 'core-1', runId: 'other-run' } }]) {
    const current = { ...snapshot, presentations: [binding] };
    h.view.spiderPaneIndex = navigation.indexPaneNavigation(current as any); h.view.spiderPaneSnapshot = current;
    const child = byId(h.view.render(h.cx), 'sub-run:source-session:child-one')!;
    expect(child.children.flatMap(value => typeof value === 'string' ? [value] : texts(value))).toContain('Opening');
    child.events.on_click?.({}, h.cx);
    expect(h.commands.filter(([name]) => name === 'pane.focus')).toEqual([]);
    expect(h.execCalls).toHaveLength(1);
  }
});


it('0.1.18: reconciles a finished child while its history is folded', async ({ onTestFinished }) => {
  const panes: { pane: string; terminal: string; tab: string; cwd: string | null }[] = [];
  const h = fixture('0.1.21', { presented: true, ports: { projectNavigation: navigation.projectNavigation, panes: () => panes } });
  let release!: (value: { code: number; stdout: string; stderr: string }) => void;
  onTestFinished(async () => { release?.(ok()); await h.view.close(); });
  await h.ready();
  const address = 'core-1/source';
  const target = { coreId: 'core-1', terminalId: 'source', address, createdMs: 42, identityLabels: {}, alias: 'box-1.invalid', machineId: 'machine-1', kind: 'session', sessionId: 'source-session', generation: 'source-gen', homeEpoch: 1, runId: null, consoleId: null, name: 'Source writer', cwd: '/fixture' };
  const row = { sessionId: 'source-session', generation: 'source-gen', owner: { terminal: { address } }, target, name: 'Source writer', status: 'working', machineKey: 'box-1.invalid', children: [{ runId: 'child-one', name: 'Source child', status: 'running' }], consoles: [], unavailableReason: null };
  const snapshot = { version: 1, kind: 'snapshot', complete: true, omittedRows: 0, rows: [row], presentations: [] as any[] };
  h.view.spiderPaneIndex = navigation.indexPaneNavigation(snapshot as any); h.view.spiderPaneSnapshot = snapshot;
  h.setExec(() => new Promise((resolve: (value: { code: number; stdout: string; stderr: string }) => void) => { release = resolve; }));
  byId(h.view.render(h.cx), 'sub-run:source-session:child-one')!.events.on_click({}, h.cx);
  const key = { sessionId: 'source-session', generation: 'source-gen', runId: 'child-one', coreId: 'core-1', terminalId: 'source', createdMs: 42 };
  const done = { ...row, children: [{ ...row.children[0]!, status: 'done' }] };
  const finished = { ...snapshot, rows: [done] };
  h.view.spiderPaneIndex = navigation.indexPaneNavigation(finished as any); h.view.spiderPaneSnapshot = finished;
  expect(byId(h.view.render(h.cx), 'sub-run:source-session:child-one')).toBeUndefined();
  expect(h.view.spiderSubagentOpens.state(key)).toEqual({ kind: 'opening' });
  const viewer = { id: 'viewer', revision: 1, mode: 'proxy', role: 'subagent', target: { ...target, terminalId: 'viewer-source', address: 'core-1/viewer-source', kind: 'subagent', runId: 'child-one' }, proxy: 'local-viewer', slot: { space: 's1', tab: 'tab', pane: 'viewer-pane' }, visibility: 'visible', launch: 'acknowledged', closeOperationId: null, conversion: null };
  panes.push({ pane: 'viewer-pane', terminal: 'local-viewer', tab: 'tab', cwd: null });
  const shown = { ...finished, presentations: [viewer] };
  h.view.spiderPaneIndex = navigation.indexPaneNavigation(shown as any); h.view.spiderPaneSnapshot = shown;
  h.view.render(h.cx);
  expect(h.view.spiderSubagentOpens.state(key)).toBeNull();
  (h.view.spiderShowFinished ??= new Set()).add(address);
  const root = h.view.render(h.cx);
  expect(texts(root)).toContain('Open');
  byId(root, 'sub-run:source-session:child-one')!.events.on_click({}, h.cx);
  expect(h.commands).toContainEqual(['pane.focus', { pane: 'viewer-pane' }]);
  expect(h.execCalls).toHaveLength(1);
});


it('0.1.18: native subagent IPC still dispatches immediately', async ({ onTestFinished }) => {
  const h = fixture('0.1.21', { presented: true });
  seedConsoles(h);
  h.nativeTerminals.splice(h.nativeTerminals.findIndex(item => item.address === 'subviewer'), 1);
  let release!: (value: { code: number; stdout: string; stderr: string }) => void;
  onTestFinished(async () => { release?.(ok({ ok: true, op: 'openRun' })); await h.view.close(); });
  await h.ready();
  h.setExec(() => new Promise((resolve: (value: { code: number; stdout: string; stderr: string }) => void) => { release = resolve; }));
  const child = byId(h.view.render(h.cx), 'sub-run-local')!;
  child.events.on_click({}, h.cx);
  expect(h.execCalls).toHaveLength(1);
  const ipc = JSON.parse((h.execCalls[0]![1] as string[])[1]!);
  expect(ipc.request).toMatchObject({ op: 'openRun', runId: 'run-local' });
  expect(h.view.spiderSubagentOpens).toBeUndefined();
  expect(texts(h.view.render(h.cx))).not.toContain('Opening');
});
