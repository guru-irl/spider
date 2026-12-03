// SPDX-License-Identifier: MIT
import { readFile } from 'node:fs/promises';
import { afterEach, expect, test, vi } from 'vitest';
import patches from '../../assets/look/patches.json' with { type: 'json' };
import { applyLookPatches, type HerdrClones, type LookPatchSet } from '../look/patches.js';
import { loadPublishedSpacesARecipe, loadSpacesAFiles, replaySpacesARecipe } from './spaces-a-fixture.js';
import { createUiModules, createHostModule, initView } from './strict-mod-api.mjs';

const fixture = new URL('./fixtures/herdr-0.1.12/mods/', import.meta.url);
const colors = { chrome: '#00000000', raised: '#ffffff1c', selected: '#ffffff14', foreground: '#eeeeee', muted: '#aaaaaa', dim: '#777777', hover: '#ffffff12', border: '#00000000', popover: '#161618f0', input: '#ffffff0f', accent: '#dddddd', working: '#aaaaaa', blocked: '#ee9988', done: '#88ccaa', background: '#161618' };
function nodes(root: any): any[] {
  if (!root || typeof root !== 'object') return [];
  return [root, ...(root.items ?? []).flatMap(nodes), ...['content', 'trigger'].flatMap(key => nodes(root.styles?.[key]?.[0]))];
}
function compile(source: string, ports: Record<string, unknown>, result: string) {
  const code = source.replace(/^(?:\/\* spider-look:[a-z0-9-]+ \*\/)?import .*;\s*$/gm, '').replaceAll('export default class ', 'class ').replaceAll('export function ', 'function ').replaceAll('export const ', 'const ');
  return new Function('api', `const { ${Object.keys(ports).join(',')} } = api; ${code}; return ${result};`)(ports);
}
async function baseTabsSource() {
  const clones = {} as HerdrClones;
  for (const kind of ['agents', 'spaces', 'pane', 'tabs', 'workspace-chrome'] as const) clones[kind] = { name: `spider-${kind}`, clonedFrom: { name: kind, version: '0.1.12' }, files: { 'main.js': await readFile(new URL(`${kind}/main.js`, fixture), 'utf8'), 'mod.json': await readFile(new URL(`${kind}/mod.json`, fixture), 'utf8') } };
  return (await applyLookPatches(clones, patches as LookPatchSet)).tabs.files['main.js'];
}
async function scene(autoHideTabs = true, buttons = false, options: { deferLayout?: boolean; savedHeight?: number; zoom?: number; source?: string; blockId?: string; edge?: boolean } = {}) {
  const source = options.source ?? await baseTabsSource();
  const ui = createUiModules(), kit = ui['gpui-kit'], base = ui['gpui-base'];
  const space: { id: string; name: string; active: boolean; machine?: string; tabs: { id: string; name: string; active: boolean; status?: string }[] } = { id: 'one', name: 'Example', active: true, tabs: [{ id: 'a', name: 'First', active: true }, { id: 'b', name: 'Second', active: false }] };
  const calls: unknown[] = [], overlays: unknown[] = [], storage = new Map<string, string>(), sharedValues = new Map<string, unknown>();
  let agentSource = async (): Promise<any[]> => [];
  const id = options.blockId ?? 'tabs';
  const props = { autoHideTabs, ...(autoHideTabs ? { autoHideTabsBlock: id } : {}), ...(options.edge ? { autoHideTabsEdge: true } : {}) };
  const tabBlock = { id, window_drag: true, size: { px: options.savedHeight ?? (autoHideTabs ? 6 : 26) } };
  const resizeCalls: unknown[] = [];
  const queue: number[] = [];
  const applyLayout = () => { const px = queue.shift(); if (px !== undefined) tabBlock.size = { px }; };
  let windowActive = true;
  const ports: Record<string, any> = { ...kit, ...base, globalThis: { window: { viewport_size: () => ({ width: 1200, height: 800 }), is_window_active: () => windowActive } },
    Popup: { new: (id: string, trigger: any) => kit.div().id(id).child(trigger) }, Popover: { new: (id: string) => kit.div().id(id) },
    ScrollHandle: { new: () => ({ scroll_to_item() {} }) },
    InputState: { new: ({ value }: { value: string }) => ({ text: value, handlers: {} as Record<string, Function>, value() { return this.text; }, on(name: string, handler: Function) { this.handlers[name] = handler; }, focus() {}, set_selected_range() {} }) }, Input: { new: (input: unknown) => Object.assign(kit.div(), { input }) },
    ...createHostModule({ props: () => props, spaces: () => [space], panes: () => [], focused: () => ({ pane: 'p1', terminal: 't1' }),
      layout: () => ({ id: 'root', traffic_lights: [-60, -60], children: [{ ...tabBlock }, { id: 'sidebar', size: { px: 44 } }] }), window: () => ({ platform: buttons ? 'windows' : 'macos', buttons, titlebar: 'none', fullscreen: false }), settings: () => ({ zoom: options.zoom ?? 1 }), shared: (key: string) => sharedValues.get(key) ?? null,
      theme: () => colors, keys: () => [], knownAgents: () => agentSource(), run: (name: string, args: unknown) => {
        if (name !== 'layout.resize') { calls.push([name, args]); return; }
        resizeCalls.push(args);
        const { id, px } = args as { id: string; px: number };
        if (id === tabBlock.id) queue.push(px);
      }, openOverlay: (spec: unknown) => overlays.push(spec), closeOverlay() {}, setShared(key: string, value: unknown) { sharedValues.set(key, value); },
    }), localStorage: { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value) } };
  // The shared API fixture predates the 0.1.18 window-scoped observers.
  if (options.edge) ports.div = () => {
    const el = kit.div();
    el.on_window_mouse_move = (handler: Function) => { el.styles.on_window_mouse_move = [handler]; return el; };
    el.on_window_mouse_up = (button: string, handler: Function) => { el.mouseEvents ??= {}; el.mouseEvents[`on_window_mouse_up:${button}`] = handler; return el; };
    return el;
  };
  delete ports.Tabs;
  try { Object.assign(ports, compile(await readFile(new URL('../../assets/tabs/autohide.js', import.meta.url), 'utf8'), ports, '({ initTabAutoHide, renderTabAutoHide, closeTabAutoHide, TAB_BAR_HEIGHT })')); } catch (error: any) { if (error.code !== 'ENOENT') throw error; }
  const cx: any = { notify: vi.fn(), stop_propagation() {}, focus_handle: () => ({ focus() {} }), spawn: (fn: Function) => fn(cx), timer: { after: (ms: number, fn: Function) => { const id = setTimeout(() => fn(cx), ms); return { cancel: () => clearTimeout(id) }; } } };
  const Tabs = compile(source, ports, 'Tabs'), view = initView(new Tabs(), cx);
  const render = () => {
    const frame = view.render(cx);
    if (options.deferLayout || !queue.length) return frame;
    applyLayout();
    return view.render(cx);
  };
  const byId = (id: string) => nodes(render()).find(node => node.styles.id?.[0] === id);
  const event = (id: string, key: string, ...args: unknown[]) => { const node = byId(id); const style = node?.styles[key]; const handler = node?.mouseEvents?.[`${key}:${args[0]}`] ?? style?.find((value: unknown) => typeof value === 'function'); if (!handler) throw new Error(`Missing ${key} on ${id}`); handler(...(key === 'on_mouse_down' || key === 'on_mouse_up' ? args.slice(1) : args), cx); };
  const enter = () => event('tabs-strip', 'on_hover', true);
  const leave = () => { event('tabs-strip', 'on_hover', false); if (byId('tabs-revealed')) event('tabs-revealed', 'on_hover', false); };
  const full = () => Boolean(byId('tabs-revealed'));
  // The bar is fading away: still drawn, already transparent.
  const leaving = () => full() && byId('tabs-slide')?.styles.opacity?.[0] === 0;
  const typeIn = (id: string, text: string) => { const input = nodes(byId(id)).find(node => Object.hasOwn(node, 'input')).input; input.text = text; input.handlers.change({}, cx); };
  return { view, cx, space, props, calls, resizeCalls, tabBlock, applyLayout, overlays, sharedValues, render, byId, event, enter, leave, full, leaving, typeIn, deactivateWindow() { windowActive = false; }, setAgentSource(source: () => Promise<any[]>) { agentSource = source; } };
}
const SLIDE = 140;
const EDGE_DWELL = 250;
const edgeBounds = { x: 200, y: 0, width: 792, height: 0 };
const edgePointer = (x: number, y: number) => ({ position: { x: x + edgeBounds.x, y }, local_position: { x, y }, bounds: edgeBounds, modifiers: {} });
const moveAtEdge = (s: Awaited<ReturnType<typeof scene>>, x: number, y: number, pressed_button?: string) =>
  s.event('tabs-strip', 'on_window_mouse_move', { ...edgePointer(x, y), pressed_button });
afterEach(() => vi.useRealTimers());

test('the resting strip replaces the tab row without resizing any terminal', async () => {
  const s = await scene();
  expect(s.byId('tabs-strip')?.styles.h).toEqual([6]);
  expect(s.byId('tab-a')).toBeUndefined();
  expect(s.byId('tabs-popup')?.styles.content).toBeUndefined();
  expect(s.resizeCalls).toEqual([]);
});
test('the 0.1.18 window edge reveals the bar without reserving any space while hidden', async () => {
  vi.useFakeTimers();
  const s = await scene(true, false, { edge: true, savedHeight: 6 });
  expect(s.full()).toBe(false);
  expect.soft(s.tabBlock.size.px).toBe(0);
  expect.soft(s.byId('tabs-strip')?.styles.h).toEqual([0]);
  moveAtEdge(s, -1, 2);
  moveAtEdge(s, 792, 2);
  moveAtEdge(s, 20, 6);
  moveAtEdge(s, 20, -1);
  moveAtEdge(s, 20, 2, 'left');
  vi.advanceTimersByTime(EDGE_DWELL);
  expect(s.resizeCalls).toEqual([{ id: 'tabs', px: 0 }]);
  moveAtEdge(s, 20, 2);
  vi.advanceTimersByTime(EDGE_DWELL);
  expect(s.full()).toBe(true);
  s.enter();
  s.event('tabs-revealed', 'on_hover', true);
  vi.advanceTimersByTime(500);
  expect(s.byId('tabs-slide')?.styles.w).toEqual([792]);
  expect(s.tabBlock.size.px).toBe(34);
  s.leave();
  vi.advanceTimersByTime(300 + SLIDE);
  expect(s.full()).toBe(false);
  expect(s.tabBlock.size.px).toBe(0);
  expect(s.resizeCalls).toEqual([{ id: 'tabs', px: 0 }, { id: 'tabs', px: 34 }, { id: 'tabs', px: 0 }]);
});
test.each([6, -1])('passing through the top band and leaving at y=%i never reveals or resizes the bar', async y => {
  vi.useFakeTimers();
  const s = await scene(true, false, { edge: true, savedHeight: 0 });
  const move = s.byId('tabs-strip')?.styles.on_window_mouse_move[0];
  move(edgePointer(20, 2), s.cx);
  vi.advanceTimersByTime(EDGE_DWELL - 1);
  move(edgePointer(20, y), s.cx);
  expect(s.full()).toBe(false);
  vi.advanceTimersByTime(EDGE_DWELL);
  expect(s.full()).toBe(false);
  expect(s.resizeCalls).toEqual([]);
});
test('sliding sideways along the top band for 400 ms does not reveal the bar', async () => {
  vi.useFakeTimers();
  const s = await scene(true, false, { edge: true, savedHeight: 0 });
  moveAtEdge(s, 20, 2);
  // 120 pairs of 2 px and 3 px moves cover 600 px in 400 ms.
  for (let step = 1; step <= 240; step++) {
    vi.advanceTimersByTime(Math.floor(step * 400 / 240) - Math.floor((step - 1) * 400 / 240));
    expect(s.full()).toBe(false);
    moveAtEdge(s, 20 + Math.floor(step * 2.5), 2);
  }
  expect(s.resizeCalls).toEqual([]);
});
test('resting at the top edge reveals the bar after 250 ms', async () => {
  vi.useFakeTimers();
  const s = await scene(true, false, { edge: true, savedHeight: 0 });
  moveAtEdge(s, 20, 2);
  vi.advanceTimersByTime(EDGE_DWELL - 1);
  expect(s.full()).toBe(false);
  expect(s.resizeCalls).toEqual([]);
  vi.advanceTimersByTime(1);
  expect(s.full()).toBe(true);
  expect(s.resizeCalls).toEqual([{ id: 'tabs', px: 34 }]);
});
test('small jitter around the resting point keeps the top-edge dwell deadline', async () => {
  vi.useFakeTimers();
  const s = await scene(true, false, { edge: true, savedHeight: 0 });
  moveAtEdge(s, 20, 2);
  vi.advanceTimersByTime(80);
  moveAtEdge(s, 21, 3);
  vi.advanceTimersByTime(80);
  moveAtEdge(s, 19, 3);
  vi.advanceTimersByTime(EDGE_DWELL - 161);
  moveAtEdge(s, 18, 2);
  expect(s.full()).toBe(false);
  expect(s.resizeCalls).toEqual([]);
  vi.advanceTimersByTime(1);
  expect(s.full()).toBe(true);
  expect(s.resizeCalls).toEqual([{ id: 'tabs', px: 34 }]);
});
test.each(['press', 'pressed move', 'release', 'focus loss'] as const)('top-edge dwell does not reveal the bar after %s', async interruption => {
  vi.useFakeTimers();
  const s = await scene(true, false, { edge: true, savedHeight: 0 });
  const strip = s.byId('tabs-strip');
  const atEdge = edgePointer(20, 2);
  strip.styles.on_window_mouse_move[0](atEdge, s.cx);
  vi.advanceTimersByTime(EDGE_DWELL - 1);
  // The zero-height strip is outside every press, even one in the dwell band.
  const click = { ...atEdge, button: 'left', click_count: 1 };
  if (interruption === 'press') strip.styles.on_mouse_down_out?.[0](click, s.cx);
  else if (interruption === 'release') strip.mouseEvents?.['on_window_mouse_up:left']?.(click, s.cx);
  else if (interruption === 'pressed move') strip.styles.on_window_mouse_move[0]({ ...atEdge, pressed_button: 'left' }, s.cx);
  else s.deactivateWindow();
  vi.advanceTimersByTime(1);
  expect(s.full()).toBe(false);
  expect(s.resizeCalls).toEqual([]);
});
test('close cancels a pending top-edge dwell', async () => {
  vi.useFakeTimers();
  const s = await scene(true, false, { edge: true, savedHeight: 0 });
  moveAtEdge(s, 20, 2);
  s.view.close();
  expect.soft(vi.getTimerCount()).toBe(0);
  const notifications = s.cx.notify.mock.calls.length;
  vi.advanceTimersByTime(EDGE_DWELL);
  expect(s.cx.notify.mock.calls.length).toBe(notifications);
  expect(s.full()).toBe(false);
  expect(s.resizeCalls).toEqual([]);
});
test('hover resizes once before painting, then restores the six pixel strip after the fade', async () => {
  vi.useFakeTimers(); const s = await scene(); s.enter();
  expect(s.byId('tabs-revealed')?.styles.h).toEqual([26]);
  expect(s.tabBlock.size.px).toBe(34);
  s.event('tabs-revealed', 'on_hover', true);
  vi.advanceTimersByTime(16); s.render();
  s.leave(); vi.advanceTimersByTime(300 + SLIDE - 1);
  expect(s.leaving()).toBe(true);
  expect(s.tabBlock.size.px).toBe(34);
  expect(s.resizeCalls).toEqual([{ id: 'tabs', px: 34 }]);
  vi.advanceTimersByTime(1);
  expect(s.full()).toBe(false);
  expect(s.tabBlock.size.px).toBe(6);
  expect(s.resizeCalls).toEqual([{ id: 'tabs', px: 34 }, { id: 'tabs', px: 6 }]);
});
test('waiting for the host to make room cannot paint over a terminal or repeat the request', async () => {
  vi.useFakeTimers(); const s = await scene(true, false, { deferLayout: true }); s.enter();
  expect(s.full()).toBe(false);
  vi.advanceTimersByTime(16);
  expect(s.full()).toBe(false);
  expect(s.full()).toBe(false);
  expect(s.resizeCalls).toEqual([{ id: 'tabs', px: 34 }]);
  s.applyLayout();
  expect(s.full()).toBe(true);
});
test('a late open acknowledgement cannot put the bar back after the pointer leaves', async () => {
  vi.useFakeTimers(); const s = await scene(true, false, { deferLayout: true }); s.enter();
  expect(s.full()).toBe(false);
  s.leave(); vi.advanceTimersByTime(300 + SLIDE);
  expect(s.full()).toBe(false);
  s.applyLayout(); expect(s.full()).toBe(false);
  s.applyLayout(); expect(s.full()).toBe(false);
  expect(s.tabBlock.size.px).toBe(6);
  expect(s.resizeCalls).toEqual([{ id: 'tabs', px: 34 }, { id: 'tabs', px: 6 }]);
});
test.each(['0.1.13', '0.1.16', '0.1.18'] as const)('the composed Herdr %s mod resizes its configured block', async version => {
  const recipe = loadPublishedSpacesARecipe(version);
  const source = replaySpacesARecipe(version, loadSpacesAFiles(version), recipe.aFragments, recipe).tabs['main.js'];
  const s = await scene(true, false, { source, blockId: 'custom-tabs' }); s.enter();
  expect(s.full()).toBe(true);
  expect(s.resizeCalls).toEqual([{ id: 'custom-tabs', px: 34 }]);
});
test('restores a previously saved open height when a fresh view starts hidden', async () => {
  const s = await scene(true, false, { savedHeight: 52 });
  expect(s.full()).toBe(false);
  expect(s.tabBlock.size.px).toBe(6);
  s.render();
  expect(s.resizeCalls).toEqual([{ id: 'tabs', px: 6 }]);
});
test('reserves room for the same popup at half zoom', async () => {
  const s = await scene(true, false, { zoom: 0.5 }); s.enter();
  expect(s.full()).toBe(true);
  expect(s.resizeCalls).toEqual([{ id: 'tabs', px: 68 }]);
});
test('the bar matches the entire measured work strip', async () => {
  vi.useFakeTimers(); const s = await scene(); s.event('tabs-strip', 'on_size_change', { width: 792, height: 6 }); s.enter(); vi.advanceTimersByTime(16);
  expect(s.byId('tabs-slide')?.styles.w).toEqual([792]);
  s.event('tabs-strip', 'on_size_change', { width: 592, height: 6 });
  expect(s.byId('tabs-slide')?.styles.w).toEqual([592]); expect(s.byId('tabs-revealed')?.styles.w).toEqual([592]);
  expect(s.calls).toEqual([]);
});

test('the bar fades in at a fixed native offset with square full-height controls', async () => {
  vi.useFakeTimers(); const s = await scene(); s.event('tabs-strip', 'on_size_change', { width: 792, height: 6 }); s.enter();
  const holder = () => s.byId('tabs-slide'), bar = () => s.byId('tabs-revealed');
  expect(holder()?.items.map((item: any) => item.styles.id?.[0])).toEqual(['tabs-revealed']);
  expect(holder()?.styles.opacity).toEqual([0]); expect(holder()?.styles.transition).toEqual(['opacity', { duration: SLIDE, easing: 'ease-out' }]);
  expect(s.byId('tabs-popup')?.styles.absolute).toBeDefined(); expect(s.byId('tabs-popup')?.styles.top).toEqual([8]);
  expect(s.byId('tabs-popup')?.styles.transition).toBeUndefined();
  expect(holder()?.styles.w).toEqual([0]); expect(holder()?.styles.h).toEqual([0]); expect(bar()?.styles.invisible).toBeDefined();
  vi.advanceTimersByTime(16);
  expect(holder()?.styles.opacity).toEqual([1]); expect(s.byId('tabs-popup')?.styles.top).toEqual([8]);
  expect(s.byId('tabs-popup')?.styles.left).toEqual([0]); expect(holder()?.styles.w).toEqual([792]);
  expect(bar()?.styles.rounded).toBeUndefined(); expect(bar()?.styles.border_1).toBeUndefined();
  expect(bar()?.styles.h).toEqual([26]); expect(holder()?.styles.h).toEqual([26]);
  expect(bar()?.styles.bg).toBeUndefined();
  expect(s.byId('tabs-strip')?.styles.bg).toBeUndefined();
  for (const id of ['panel-files', 'panel-changes', 'panel-spider']) expect(s.byId(id)).toBeUndefined();
});
test.each(['0.1.12', '0.1.13', '0.1.16', '0.1.18'] as const)('Herdr %s renders compact, square, borderless tabs over the window glass', async version => {
  const recipe = version === '0.1.12' ? undefined : loadPublishedSpacesARecipe(version);
  const source = version === '0.1.12' || !recipe ? undefined : replaySpacesARecipe(version, loadSpacesAFiles(version), recipe.aFragments, recipe).tabs['main.js'];
  const s = await scene(false, true, { source });
  const first = s.byId('tab-a'), last = s.byId('tab-b'), add = s.byId('tab-new'), scroll = s.byId('tab-scroll');
  const chip = { h: [20], px: [10], rounded: [0], text_size: [12], items_center: [] };
  expect.soft(first?.styles).toMatchObject({ ...chip, bg: ['#ffffff1f'], text_color: [colors.foreground] });
  expect.soft(last?.styles).toMatchObject({ ...chip, bg: ['#ffffff0d'], text_color: [colors.muted] });
  expect.soft(add?.styles).toMatchObject({ size: [20], rounded: [4] });
  expect.soft(add?.styles.bg).toBeUndefined();
  const kit = createUiModules()['gpui-kit'];
  expect.soft(last?.styles.hover?.[0](kit.div()).styles.bg).toEqual(['#ffffff17']);
  expect.soft(add?.styles.hover?.[0](kit.div()).styles.bg).toEqual(['#ffffff17']);
  expect.soft(scroll?.styles).toMatchObject({ gap: [4], items_center: [] });
  expect.soft(scroll?.items.map((tab: any) => tab.styles.id[0])).toEqual(['tab-a', 'tab-b', 'tab-new']);
  const row = s.render();
  expect.soft(row.styles.bg).toBeUndefined();
  expect.soft(s.byId('tabs-bottom-rule')).toBeUndefined();
  expect.soft(s.byId('tab-accent-a')).toBeUndefined();
  for (const node of [row, first, last, add, scroll]) {
    expect.soft(Object.keys(node.styles).filter(key => key.startsWith('border'))).toEqual([]);
  }
  for (const id of ['minimize', 'maximize', 'close-window']) expect.soft(s.byId(id)?.styles.size).toEqual([26]);
});
test('hover replaces only that tab’s status with a close button in the same slot', async () => {
  const s = await scene(false);
  s.space.tabs[0]!.status = 'working'; s.space.tabs[1]!.status = 'done';
  const slot = (id: string) => s.byId(`tab-${id}`).items.at(-1);
  expect.soft(s.byId('close-a')).toBeUndefined();
  expect.soft(s.byId('close-b')).toBeUndefined();
  expect.soft(slot('a')?.styles.size).toEqual([12]);
  expect.soft(slot('a')?.items[0]?.styles.frames).toBeDefined();
  expect.soft(slot('b')?.items[0]?.styles.bg).toEqual([colors.done]);
  s.event('tab-b', 'on_hover', true);
  expect(s.byId('close-a')).toBeUndefined();
  expect(slot('b')?.styles.size).toEqual([12]);
  expect(slot('b')?.items.map((item: any) => item.styles.id?.[0])).toEqual(['close-b']);
  s.event('close-b', 'on_mouse_down', 'left', {});
  s.event('tab-b', 'on_mouse_up', 'left', {});
  s.event('close-b', 'on_click', {});
  expect(s.calls).toEqual([['tab.close', { id: 'b' }]]);
  s.event('tab-a', 'on_hover', true);
  s.event('tab-b', 'on_hover', false);
  expect(s.byId('close-a')).toBeDefined();
  expect(s.byId('close-b')).toBeUndefined();
  expect(slot('a')?.styles.size).toEqual([12]);
  s.event('tab-a', 'on_hover', false);
  expect(s.byId('close-a')).toBeUndefined();
  expect(slot('a')?.items[0]?.styles.frames).toBeDefined();
  expect(slot('b')?.items[0]?.styles.bg).toEqual([colors.done]);
});
test('the popup hit area follows only the visible bar through fade-out', async () => {
  vi.useFakeTimers(); const s = await scene(); s.event('tabs-strip', 'on_size_change', { width: 792, height: 6 });
  expect(s.byId('tabs-popup')?.styles.content).toBeUndefined();
  s.enter(); vi.advanceTimersByTime(16);
  expect(s.byId('tabs-slide')?.styles.w).toEqual([792]);
  expect(s.byId('tabs-slide')?.styles.h).toEqual([26]);
  expect(s.byId('tabs-revealed')?.styles.left ?? [0]).toEqual([0]);
  expect(s.byId('tabs-revealed')?.styles.top ?? [0]).toEqual([0]);
  s.leave(); vi.advanceTimersByTime(300);
  expect(s.byId('tabs-slide')?.styles.w).toEqual([792]);
  expect(s.byId('tabs-slide')?.styles.h).toEqual([26]);
  vi.advanceTimersByTime(SLIDE);
  expect(s.byId('tabs-popup')?.styles.content).toBeUndefined();
  expect(s.byId('tab-a')).toBeUndefined();
});
test('leaving fades the bar out before removing it and re-entry brings it back', async () => {
  vi.useFakeTimers(); const s = await scene(); s.enter(); vi.advanceTimersByTime(16); s.leave();
  vi.advanceTimersByTime(300); expect(s.leaving()).toBe(true);
  vi.advanceTimersByTime(SLIDE - 1); expect(s.full()).toBe(true);
  s.enter(); vi.advanceTimersByTime(SLIDE); expect(s.full()).toBe(true); expect(s.leaving()).toBe(false);
  vi.advanceTimersByTime(16); expect(s.byId('tabs-popup')?.styles.top).toEqual([8]);
  s.leave(); vi.advanceTimersByTime(300 + SLIDE); expect(s.full()).toBe(false);
});
test('leaving waits 300 milliseconds and re-entry cancels the pending hide', async () => {
  vi.useFakeTimers(); const s = await scene(); s.enter(); s.leave();
  vi.advanceTimersByTime(299); expect(s.full()).toBe(true);
  s.enter(); vi.advanceTimersByTime(1); expect(s.full()).toBe(true);
  s.leave(); vi.advanceTimersByTime(300); expect(s.leaving()).toBe(true); vi.advanceTimersByTime(SLIDE); expect(s.full()).toBe(false);
});
test('a context menu keeps the bar open until dismissal', async () => {
  vi.useFakeTimers(); const s = await scene(); s.enter();
  s.event('tab-a', 'on_mouse_down', 'right', {}); s.leave();
  vi.advanceTimersByTime(2000); expect(s.full()).toBe(true);
  expect(s.resizeCalls).toEqual([{ id: 'tabs', px: 34 }]);
  expect(s.byId('tabs-context-menu')).toBeDefined();
  s.event('tabs-context-menu', 'on_key_down', { key: 'escape', modifiers: {}, stop_propagation() {} });
  vi.advanceTimersByTime(300); expect(s.leaving()).toBe(true); vi.advanceTimersByTime(SLIDE); expect(s.full()).toBe(false);
});
test('rename stays visible until save and sends the entered name', async () => {
  vi.useFakeTimers(); const s = await scene(); s.enter();
  s.event('tab-a', 'on_mouse_down', 'left', { click_count: 2 }); s.leave();
  vi.advanceTimersByTime(2000); expect(s.byId('tabs-rename')).toBeDefined();
  s.typeIn('tabs-rename', 'Updated name');
  s.event('tabs-rename-save', 'on_click', {});
  expect(s.calls).toContainEqual(['tab.rename', { id: 'a', name: 'Updated name' }]);
  vi.advanceTimersByTime(300); expect(s.leaving()).toBe(true); vi.advanceTimersByTime(SLIDE); expect(s.full()).toBe(false);
});
test.each(['   ', 'First', ' First '])('rename dismisses without sending the invalid or unchanged name %j', async name => {
  vi.useFakeTimers(); const s = await scene(); s.enter();
  s.event('tab-a', 'on_mouse_down', 'left', { click_count: 2 }); s.leave();
  s.typeIn('tabs-rename', name); s.event('tabs-rename-save', 'on_click', {});
  expect(s.calls.filter(([command]: any) => command === 'tab.rename')).toEqual([]);
  expect(s.byId('tabs-rename')).toBeUndefined();
  vi.advanceTimersByTime(300 + SLIDE); expect(s.full()).toBe(false);
});
test('the plus menu holds the row open until it closes', async () => {
  vi.useFakeTimers(); const s = await scene(); s.enter(); s.event('tab-new', 'on_click', {}); s.leave();
  vi.advanceTimersByTime(2000); expect(s.byId('tabs-new-menu')).toBeDefined();
  expect(nodes(s.byId('tabs-new-menu')).map(node => node.styles)).toContainEqual(expect.objectContaining({ h: [1], bg: ['#58585b'] }));
  s.event('tabs-new-menu', 'on_key_down', { key: 'escape', modifiers: {} });
  vi.advanceTimersByTime(300); expect(s.leaving()).toBe(true); vi.advanceTimersByTime(SLIDE); expect(s.full()).toBe(false);
});
test('a second plus menu shows cached agents while refreshing instead of checking again', async () => {
  const s = await scene(), agent = { key: 'sample', name: 'Sample', installed: true, run: ['sh'], icon: 'shell.svg', tint: true };
  s.setAgentSource(async () => [agent]); s.enter(); s.event('tab-new', 'on_click', {});
  await Promise.resolve(); expect(s.byId('tabs-agent-sample')).toBeDefined();
  s.event('tabs-new-menu', 'on_key_down', { key: 'escape', modifiers: {} });
  let finish!: (agents: any[]) => void;
  s.setAgentSource(() => new Promise(resolve => { finish = resolve; })); s.event('tab-new', 'on_click', {});
  expect(s.byId('tabs-agent-sample')).toBeDefined();
  expect(nodes(s.byId('tabs-new-menu')).flatMap(node => node.items).filter(item => typeof item === 'string').join(' ')).not.toContain('Checking installed agents...');
  finish([{ ...agent, key: 'fresh', name: 'Fresh' }]); await Promise.resolve();
  expect(s.byId('tabs-agent-fresh')).toBeDefined(); expect(s.byId('tabs-agent-sample')).toBeUndefined();
});
test('the plus menu reads the stock cache for the active machine only', async () => {
  const s = await scene(), agent = { key: 'remote', name: 'Remote', installed: true, run: ['sh'], icon: 'shell.svg', tint: true };
  s.sharedValues.set('new-menu.agents', { '': [{ ...agent, key: 'local' }], 'remote.invalid': [agent] });
  s.space.machine = 'remote.invalid'; s.setAgentSource(() => new Promise(() => {}));
  s.enter(); s.event('tab-new', 'on_click', {});
  expect(s.byId('tabs-agent-remote')).toBeDefined(); expect(s.byId('tabs-agent-local')).toBeUndefined();
});
test('a reopened plus menu ignores results from an older request', async () => {
  const s = await scene(), resolve: ((agents: any[]) => void)[] = [];
  s.setAgentSource(() => new Promise(done => resolve.push(done)));
  s.enter(); s.event('tab-new', 'on_click', {});
  s.event('tabs-new-menu', 'on_key_down', { key: 'escape', modifiers: {} });
  s.event('tab-new', 'on_click', {});
  resolve[1]!([{ key: 'current', name: 'Current', installed: true, run: ['sh'], icon: 'shell.svg', tint: true }]);
  await Promise.resolve();
  expect(s.byId('tabs-agent-current')).toBeDefined();
  resolve[0]!([{ key: 'old', name: 'Old', installed: true, run: ['sh'], icon: 'shell.svg', tint: true }]);
  await Promise.resolve();
  expect(s.byId('tabs-agent-current')).toBeDefined();
  expect(s.byId('tabs-agent-old')).toBeUndefined();
});

test('a drag holds the bar open until release', async () => {
  vi.useFakeTimers(); const s = await scene(); s.enter(); s.event('tab-a', 'on_mouse_down', 'left', { click_count: 1 }); s.leave();
  vi.advanceTimersByTime(2000); expect(s.full()).toBe(true);
  s.event('tab-b', 'on_mouse_up', 'left', {});
  vi.advanceTimersByTime(300); expect(s.leaving()).toBe(true); vi.advanceTimersByTime(SLIDE); expect(s.full()).toBe(false);
  expect(s.calls).toContainEqual(['tab.move', { id: 'a', index: 2 }]);
});
test('releasing a drag over a terminal dismisses the bar without selecting a tab', async () => {
  vi.useFakeTimers(); const s = await scene(); s.enter();
  s.event('tab-a', 'on_mouse_down', 'left', { click_count: 1 }); s.leave();
  vi.advanceTimersByTime(2000); expect(s.full()).toBe(true);
  expect(s.byId('tabs-drag-capture')).toBeDefined();
  s.event('tabs-drag-capture', 'on_mouse_up', 'left', {});
  vi.advanceTimersByTime(300); expect(s.leaving()).toBe(true); vi.advanceTimersByTime(SLIDE); expect(s.full()).toBe(false);
  expect(s.calls).toEqual([]);
});

test('neither a keyboard tab switch nor changing spaces reveals the bar', async () => {
  vi.useFakeTimers(); const s = await scene(); s.render();
  s.space.tabs[0]!.active = false; s.space.tabs[1]!.active = true; s.render();
  expect(s.full()).toBe(false); vi.advanceTimersByTime(16); expect(s.full()).toBe(false);
  s.space.id = 'two'; s.space.tabs = [{ id: 'c', name: 'Third', active: true }]; s.render();
  vi.advanceTimersByTime(2000); expect(s.full()).toBe(false);
  expect(s.resizeCalls).toEqual([]);
});
test('a keyboard switch cannot interrupt fade-out, but entering the bar can', async () => {
  vi.useFakeTimers(); const s = await scene(); s.enter(); vi.advanceTimersByTime(16); s.leave();
  vi.advanceTimersByTime(350); expect(s.leaving()).toBe(true);
  s.space.tabs[0]!.active = false; s.space.tabs[1]!.active = true; s.render();
  vi.advanceTimersByTime(16); expect(s.leaving()).toBe(true);
  s.event('tabs-revealed', 'on_hover', true);
  vi.advanceTimersByTime(16); expect(s.byId('tabs-slide')?.styles.opacity).toEqual([1]);
});
test.each(['context', 'newMenu', 'renameTab', 'hold'] as const)('%s during fade-out reveals and holds the bar', async action => {
  vi.useFakeTimers(); const s = await scene(); s.enter(); vi.advanceTimersByTime(16); s.leave();
  vi.advanceTimersByTime(350);
  if (action === 'context') s.view.tabAuto.context(s.space.tabs[0], s.space, s.cx);
  else if (action === 'renameTab') s.view.tabAuto.renameTab(s.space.tabs[0], s.cx);
  else { if (action === 'hold') s.view.pressed = 0; s.view.tabAuto[action](s.cx); }
  vi.advanceTimersByTime(16); expect(s.byId('tabs-slide')?.styles.opacity).toEqual([1]);
  vi.advanceTimersByTime(2000); expect(s.byId('tabs-slide')?.styles.opacity).toEqual([1]);
});
test.each(['entrance', 'hide delay', 'fade-out'])('close cancels callbacks during %s', async phase => {
  vi.useFakeTimers(); const s = await scene(); s.enter();
  if (phase !== 'entrance') { vi.advanceTimersByTime(16); s.leave(); }
  if (phase === 'fade-out') vi.advanceTimersByTime(300);
  const notifications = s.cx.notify.mock.calls.length;
  s.view.close(); vi.advanceTimersByTime(2000);
  expect(s.cx.notify.mock.calls.length).toBe(notifications);
  expect(vi.getTimerCount()).toBe(0);
});
test('the opt-out keeps the original row, stock menus and window buttons', async () => {
  const on = await scene(), off = await scene(false, true);
  expect(Boolean(on.byId('tab-a'))).not.toBe(Boolean(off.byId('tab-a')));
  expect(off.byId('tabs-strip')).toBeUndefined();
  expect(off.resizeCalls).toEqual([]);
  off.event('tab-a', 'on_mouse_down', 'right', {});
  expect(off.overlays).toContainEqual({ mod: 'menu', kind: 'popup', width: 200, props: { tab: 'tab', target: { id: 'a', space: 'one' } } });
  off.overlays.length = 0;
  off.event('tab-new', 'on_click', {});
  expect(off.overlays).toEqual([{ mod: 'new-menu', kind: 'popup', width: 250, height: 512 }]);
  for (const [id, command] of [['minimize', 'window.minimize'], ['maximize', 'window.maximize'], ['close-window', 'window.close']] as const) {
    expect(off.byId(id)).toBeDefined();
    off.event(id, 'on_click', {});
    expect(off.calls).toContainEqual([command, undefined]);
  }
});
