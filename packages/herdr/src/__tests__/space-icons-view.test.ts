// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import * as catalog from '../../assets/space-icons/catalog.js';
import * as model from '../../assets/space-icons/model.js';
import * as look from '../../assets/shared/look.js';
import { italicName } from '../../assets/shared/italic.js';
import { createHostModule, createUiModules, initView } from './strict-mod-api.mjs';

const source = new URL('../../assets/space-icons/main.js', import.meta.url);
const manifest = new URL('../../assets/space-icons/mod.json', import.meta.url);
const theme = { foreground: '#ececed', muted: '#b4b4b5', dim: '#969697', accent: '#82aaff' };
const iconPath = (name: string) => `mods/spider-space-icons/icons/${name}.svg`;
function nodes(node: any): any[] { return node && typeof node === 'object' ? [node, ...node.items.flatMap(nodes)] : []; }
function texts(node: any): string[] { return typeof node === 'string' ? [node] : node.items.flatMap(texts); }
function nodeId(root: any, id: string) { return nodes(root).find(node => node.styles.id?.[0] === id); }

type PopupOptions = { icons?: unknown; checking?: boolean; noProps?: boolean; fallbackShape?: string; fonts?: { body: string; paths: string } };
type Binding = { keystroke: string; context: string; action: string };
const arrows = ['left', 'right', 'up', 'down'];

function pickerModule(options: PopupOptions = {}) {
  const modules = createUiModules();
  const kit = modules['gpui-kit']!;
  const base = modules['gpui-base']!;
  const calls: unknown[][] = [];
  const spaces = [{ id: 's1', name: 'Dev <Tools>' }, { id: 's2', name: 'Notes' }];
  const bindings: Binding[] = [];
  const v_flex = () => {
    const element = base.v_flex(), onAction = element.on_action.bind(element);
    const actions = new Map<string, (...args: any[]) => void>();
    element.on_action = (name: string, callback: (...args: any[]) => void) => { actions.set(name, callback); return onAction(name, callback); };
    return Object.assign(element, { actions });
  };
  const InputState = { new: ({ placeholder }: { placeholder: string }) => {
    const listeners: Record<string, (...args: any[]) => void> = {};
    return { placeholder, focus: vi.fn(), listeners, text: '', on: (event: string, fn: (...args: any[]) => void) => { listeners[event] = fn; }, value() { return this.text; } };
  } };
  let overlayNumber = 0;
  const herdr = {
    ...createHostModule({
      props: () => options.noProps ? null : { overlay: `popup-${overlayNumber}`, spaceId: 's1', spaceName: spaces[0]!.name, fallbackShape: options.fallbackShape, fonts: options.fonts },
      shared: (key: string) => key === 'space.icons' ? options.icons : null,
      spaces: () => spaces,
      machines: () => [],
      theme: () => theme,
      setShared: (...args: unknown[]) => { calls.push(['setShared', ...args]); },
      closeOverlay: (...args: unknown[]) => { calls.push(['closeOverlay', ...args]); },
    }),
    checking: options.checking ? () => true : undefined,
  };
  const api = { ...kit, ...base, ...catalog, ...model, ...look, italicName, herdr, InputState, v_flex,
    Input: { new: (state: unknown) => Object.assign(kit.div().id('search-input'), { state }) }, svg: (svgPath: string) => Object.assign(kit.svg(), { svgPath }) };
  const body = readFileSync(source, 'utf8').replace(/^import .*;\s*$/gm, '').replace('export default class', 'class');
  const Picker = new Function('api', `const { ${Object.keys(api).join(', ')} } = api; ${body}; return SpaceIconPicker;`)(api);

  function open() {
    overlayNumber++;
    let phase: 'init' | 'render' | 'event' = 'init';
    const cx = { stop_propagation: vi.fn(), notify: vi.fn(), bind_keys: vi.fn((next: Binding[]) => {
      if (phase !== 'init') throw new Error(`The picker must bind keys in init, not during ${phase}`);
      bindings.push(...next);
    }) };
    const view = initView<any>(new Picker(), cx);
    phase = 'event';
    const render = () => {
      phase = 'render';
      try { return view.render(cx); } finally { phase = 'event'; }
    };
    const find = (id: string) => nodeId(render(), id);
    const input = find('search-input').state as ReturnType<typeof InputState.new>;
    const press = (key: string) => {
      const root = render();
      if (input.focus.mock.calls.length && arrows.includes(key)) {
        // Focused Input consumes its default arrow actions before the root sees raw keys.
        const context = `${root.styles.key_context?.[0]} > Input`;
        const binding = bindings.findLast(candidate => candidate.keystroke === key && candidate.context === context);
        if (binding) root.actions.get(binding.action)({ action: binding.action }, cx);
        return;
      }
      return root.events.on_key_down({ key }, cx);
    };
    const click = (id: string) => find(id).events.on_click({}, cx);
    const previewPath = () => nodes(find('space-icon-preview')).find(node => node.svgPath)?.svgPath;
    const grid = () => find('space-icon-grid');
    return { render, calls, bindings, cx, focus: input.focus, press, find, click, previewPath, grid, placeholder: input.placeholder,
      submit: () => input.listeners.submit?.({}, cx), search: (query: string) => { input.text = query; input.listeners.change?.({}, cx); },
      scroll: (y: number) => grid().events.on_scroll_wheel({ delta: { y } }, cx) };
  }
  return { open, resetKeymap: () => { bindings.length = 0; } };
}

function popup(options?: PopupOptions) { return pickerModule(options).open(); }

it('opens an 8-column, square-cornered popup with a focused search field and automatic preview', () => {
  expect(JSON.parse(readFileSync(manifest, 'utf8'))).toEqual({ place: 'none', title: 'Space icon', overlay: { kind: 'popup', width: 344, height: 396, frame: 'none' } });
  const h = popup({ fallbackShape: 'star', fonts: { body: 'Body', paths: 'Paths' } });
  const root = h.render(), grid = h.grid(), firstRow = grid.items[0];
  expect(root.styles).toMatchObject({ rounded: [0], bg: ['#161618'], border_1: [], border_color: ['#58585b'], font_family: ['Body'] });
  expect(h.find('search-input').styles.font_family).toEqual(['Body']);
  expect(nodes(root).filter(node => node.styles.rounded?.[0] !== 0)).toEqual([]);
  expect(grid.styles).toMatchObject({ h: [224], overflow_hidden: [] });
  expect(grid.items).toHaveLength(6);
  expect(firstRow.items).toHaveLength(8);
  expect(firstRow.styles.gap).toEqual([4]);
  expect(firstRow.items[0].styles).toMatchObject({ w: [36], h: [34] });
  expect(h.focus).toHaveBeenCalledOnce();
  expect(h.placeholder).toBe('Search 200 icons…');
  expect(texts(root)).toContain('200');
  expect(nodes(root).some(node => node.richHtml === '<i>Dev &lt;Tools&gt;</i>')).toBe(true);
  expect(h.previewPath()).toBe('mods/spider-agents/space-star.svg');
  expect(texts(h.find('space-icon-preview'))).toContain('star');
});

it('scrolls to the saved icon at open and resets scroll and selection when search changes', () => {
  const h = popup({ icons: { s1: 'palette' } });
  expect(h.find('space-icon-choice-terminal')).toBeUndefined();
  expect(h.find('space-icon-choice-palette').styles.border_color).toEqual([theme.accent]);
  expect(h.previewPath()).toBe(iconPath('palette'));
  h.search('launch rock');
  expect(texts(h.render())).toContain('1');
  expect(h.grid().items[0].styles.top).toEqual([0]);
  expect(h.previewPath()).toBe(iconPath('rocket'));
  expect(texts(h.find('space-icon-preview'))).toEqual(['rocket', 'release · boost']);
  expect(h.calls).toEqual([]);
});

it('follows the keyboard beyond the viewport and saves the highlighted icon exactly once', () => {
  const h = popup({ icons: { s2: 'database' } });
  const context = h.render().styles.key_context?.[0];
  expect(context).toBeTruthy();
  expect(h.bindings).toEqual(expect.arrayContaining(arrows.map(keystroke =>
    expect.objectContaining({ keystroke, context: `${context} > Input` }))));
  h.press('right');
  expect(h.previewPath()).toBe(iconPath('terminal'));
  h.press('right');
  expect(h.previewPath()).toBe(iconPath('square-terminal'));
  h.press('left');
  for (let row = 0; row < 6; row++) h.press('down');
  expect(h.previewPath()).toBe(iconPath('network'));
  expect(h.find('space-icon-choice-network')).toBeDefined();
  expect(h.find('space-icon-choice-terminal')).toBeUndefined();
  expect(h.cx.stop_propagation).toHaveBeenCalledTimes(9);
  h.press('enter');
  h.submit();
  expect(h.calls).toEqual([['setShared', 'space.icons', { s1: 'network', s2: 'database' }], ['closeOverlay', 'popup-1']]);
});

it('binds arrows in init when a cached picker opens after the app keymap resets', () => {
  const { open, resetKeymap } = pickerModule();
  const first = open();
  first.press('right');
  expect(first.previewPath()).toBe(iconPath('terminal'));
  expect(first.cx.bind_keys).toHaveBeenCalledOnce();
  first.press('escape');
  expect(first.calls).toEqual([['closeOverlay', 'popup-1']]);
  resetKeymap();

  const second = open();
  expect.soft(second.bindings.map(binding => binding.keystroke)).toEqual(arrows);
  second.press('right');
  second.press('down');
  expect.soft(second.previewPath()).toBe(iconPath('git-commit-horizontal'));
  second.press('up');
  second.press('right');
  second.press('left');
  expect.soft(second.previewPath()).toBe(iconPath('terminal'));
  expect(second.cx.bind_keys).toHaveBeenCalledOnce();
});

it('stops a background left press from reaching the overlay', () => {
  const h = popup();
  h.render().mouseEvents?.['on_mouse_down:left']?.({}, h.cx);
  expect(h.cx.stop_propagation).toHaveBeenCalledOnce();
});

it('clears a hover highlight when its row is fully scrolled out of view', () => {
  const h = popup({ fallbackShape: 'star' });
  h.press('right');
  h.find('space-icon-choice-terminal').events.on_mouse_move({}, h.cx);
  h.scroll(-33);
  expect(h.previewPath()).toBe(iconPath('terminal'));
  h.scroll(-1);
  expect(h.previewPath()).toBe('mods/spider-agents/space-star.svg');
  h.press('enter');
  expect(h.calls).toEqual([]);

  h.scroll(29); // Reveal only the first pixel of row 7 at the bottom.
  h.find('space-icon-choice-network').events.on_mouse_move({}, h.cx);
  expect(h.previewPath()).toBe(iconPath('network'));
  h.scroll(1);
  expect(h.previewPath()).toBe('mods/spider-agents/space-star.svg');
});

it('keeps a keyboard highlight when the wheel scrolls its row out of view', () => {
  const h = popup();
  h.find('space-icon-choice-terminal').events.on_mouse_move({}, h.cx);
  h.press('right');
  h.scroll(-38);
  expect(h.find('space-icon-choice-square-terminal')).toBeUndefined();
  expect(h.previewPath()).toBe(iconPath('square-terminal'));
});

it('scrolls with the wheel, previews a hovered icon, and saves a click', () => {
  const h = popup();
  h.scroll(-38);
  expect(h.find('space-icon-choice-terminal')).toBeUndefined();
  h.find('space-icon-choice-folder-code').events.on_mouse_move({}, h.cx);
  expect(h.previewPath()).toBe(iconPath('folder-code'));
  h.click('space-icon-choice-folder-code');
  expect(h.calls).toEqual([['setShared', 'space.icons', { s1: 'folder-code' }], ['closeOverlay', 'popup-1']]);
});

it('saves a match through the search field’s submit event', () => {
  const h = popup();
  h.search('rocket');
  h.submit();
  expect(h.calls).toEqual([['setShared', 'space.icons', { s1: 'rocket' }], ['closeOverlay', 'popup-1']]);
});

it('resets the current space to Auto shape without clearing another live space', () => {
  const h = popup({ icons: { s1: 'rocket', s2: 'database' } });
  h.click('space-icon-auto');
  expect(h.calls).toEqual([['setShared', 'space.icons', { s2: 'database' }], ['closeOverlay', 'popup-1']]);
});

it('does not save or close for an empty search result, but still closes on Escape', () => {
  const h = popup();
  h.search('no matching spaceship 123');
  h.press('down');
  h.press('enter');
  h.submit();
  expect(h.calls).toEqual([]);
  expect(texts(h.render())).toContain('No matching icons');
  h.press('escape');
  expect(h.calls).toEqual([['closeOverlay', 'popup-1']]);
});

it.each([{ checking: true }, { noProps: true }])('does not take focus or write without a live popup (%j)', options => {
  const h = popup(options);
  expect(h.render()).toBeDefined();
  expect(h.focus).not.toHaveBeenCalled();
  expect(h.cx.bind_keys).not.toHaveBeenCalled();
  expect(h.bindings).toEqual([]);
  h.click('space-icon-auto');
  h.click('space-icon-choice-terminal');
  h.press('escape');
  expect(h.calls).toEqual([]);
});
