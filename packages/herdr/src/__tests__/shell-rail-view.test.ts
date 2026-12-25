// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { createUiModules } from './strict-mod-api.mjs';
import { HerdrLabelContract } from '../contracts.js';
import * as data from '../../assets/mods/spider-panel/data.js';
import { createFeedLoad, createFeedReader, FEED_DISCONNECT_MS } from '../../assets/shared/feed.js';
import emptyRunName from './fixtures/empty-run-name.json' with { type: 'json' };

const entries = [
  { id: 'ext-notes-panel', name: 'Notes', icon: 'mods/notes-panel/notes.svg', badge: '~/notes.json' },
  { id: 'ext-reading-panel', name: 'Reading', icon: 'mods/reading-panel/book.svg', badge: '/fixture/reading.json' },
];
const source = readFileSync(new URL('../../assets/mods/spider-rail/main.js', import.meta.url), 'utf8')
  .replace(/^import .*;$/gm, '').replace('export default class SpiderRail', 'class SpiderRail');

function mount(overrides?: typeof entries, readTextFile: (path: string) => string | null | Promise<string | null> = () => null, ports?: Record<string, unknown>) {
  const { 'gpui-kit': kit, 'gpui-base': base } = createUiModules();
  const body = { id: 'panel-body', active: 'reports', children: ['reports', 'spider', ...entries.map(({ id }: { id: string }) => id)].map((id: string) => ({ id })) };
  const panel = { id: 'panel', hidden: true, children: [body] };
  const config = { modId: 'spider-rail', feedRoot: '/fixture/feed', nodePath: '/fixture/node', cliPath: '/fixture/cli.mjs', configPath: '/fixture/config.json', labelContract: HerdrLabelContract, entries: overrides };
  const store = new Map<string, unknown>();
  const herdr = { props: () => config, home: () => '/fixture/home', readTextFile,
    layout: () => ({ id: 'root', children: [panel] }), spaces: () => [{ id: 'work', active: true, tabs: [] }], panes: () => [], terminals: () => [],
    shared: (key: string) => store.get(key), setShared: (key: string, value: unknown) => { store.set(key, value); }, exec: () => { throw new Error('Unexpected exec'); },
    theme: () => ({ hover: '#ffffff12', accent: '#ffffff' }),
    run: (command: string, args: { child: string }) => {
      if (command === 'layout.select') body.active = args.child;
      if (command === 'layout.hide' || command === 'layout.show') panel.hidden = command === 'layout.hide';
    },
  };
  const api = { ...kit, ...base, ...data, ...herdr, herdr,
    svg: (svgPath: string) => Object.assign(kit.svg(), { svgPath }), FEED_REFRESH_MS: 5000, createFeedLoad,
    createFeedReader: () => ({ read: async () => ({ feeds: [], errors: [], liveOwners: new Set() }), close: async () => {} }), ...ports,
  };
  const Rail = new Function('api', `const { ${Object.keys(api).join(', ')} } = api; ${source}; return SpiderRail;`)(api);
  const work: Promise<unknown>[] = [], timers: { ms: number; tick: () => void }[] = [];
  const cx = { notify() {}, spawn(fn: (ctx: unknown) => unknown) { const task = Promise.resolve().then(() => fn(cx)); work.push(task); return task; },
    timer: { every(ms: number, fn: (ctx: unknown) => void) { timers.push({ ms, tick: () => fn(cx) }); return { cancel() {} }; } },
  };
  const view = new Rail(); view.init({}, cx);
  const byId = (id: string) => view.render().items.find((item: any) => item.styles.id?.[0] === id);
  const count = (id: string) => byId(`rail-${id}`).items.find((item: any) => item.styles.id?.[0] === `rail-${id}-count`)?.items[0];
  const drain = async () => { while (work.length) await Promise.all(work.splice(0)); };
  return { view, count, byId, drain, timers, panel, body };
}

it('keeps the existing rail when there are no registrations', () => {
  const { view } = mount();
  expect(view.render().items.map((item: any) => item.styles.id[0])).toEqual([
    'rail-reports', 'rail-sessions', 'rail-machines', 'rail-divider', 'rail-all', 'rail-decisions', 'rail-status',
  ]);
});

it('shows current decisions on the next rail refresh after a reader is replaced', async ({ onTestFinished }) => {
  const terminal = emptyRunName.owner.terminal.address;
  let decisions = 1, generation = 1;
  const rail = mount(undefined, undefined, {
    createFeedReader,
    spaces: () => [{ id: 'work', active: true, tabs: [{ id: 'tab' }] }],
    panes: () => [{ terminal, tab: 'tab' }], terminals: () => [{ address: terminal, state: 'live', labels: {} }],
    exec: async () => ({ code: 0, stdout: JSON.stringify({ version: 1, port: 34567 + generation, pid: generation, token: 'a'.repeat(64) }), stderr: '' }),
    fetch: async (url: string) => {
      if (!url.includes(`:${34567 + generation}/`)) throw new Error('Reader stopped');
      if (url.endsWith('/close')) return { ok: true, json: async () => ({}) };
      const feed = { ...structuredClone(emptyRunName), updatedAt: Date.now(), needs: { openDecisions: decisions, waiting: true } };
      const entry = { source: feed.sessionId, stamp: String(generation), updatedAt: feed.updatedAt, ownerLive: true };
      return { ok: true, json: async () => ({ version: 1, entries: [entry], changes: [{ ...entry, feed }], errors: [] }) };
    },
  });
  onTestFinished(() => rail.view.close());
  await rail.drain();
  expect(rail.count('decisions')).toBe('1');
  generation++; decisions = 2;
  rail.timers.find(timer => timer.ms === 5000)!.tick(); await rail.drain();
  expect(rail.count('decisions')).toBe('2');
});

it('recovers rail counts when a read and its timer are lost', async ({ onTestFinished }) => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(100_000);
  const terminal = emptyRunName.owner.terminal.address;
  let starts = 0, requests = 0;
  const closes: number[] = [];
  let old!: (response: any) => void, fresh!: (response: any) => void;
  const response = (decisions: number) => {
    const feed = { ...structuredClone(emptyRunName), updatedAt: Date.now(), needs: { openDecisions: decisions, waiting: true } };
    const entry = { source: feed.sessionId, stamp: String(decisions), updatedAt: feed.updatedAt, ownerLive: true };
    return { ok: true, json: async () => ({ version: 1, entries: [entry], changes: [{ ...entry, feed }], errors: [] }) };
  };
  const rail = mount(undefined, undefined, {
    createFeedReader,
    spaces: () => [{ id: 'work', active: true, tabs: [{ id: 'tab' }] }],
    panes: () => [{ terminal, tab: 'tab' }], terminals: () => [{ address: terminal, state: 'live', labels: {} }],
    exec: async () => ({ code: 0, stdout: JSON.stringify({ version: 1, port: 42000 + ++starts, pid: starts, token: 'a'.repeat(64) }), stderr: '' }),
    fetch: (url: string) => {
      if (url.endsWith('/close')) { closes.push(Number(new URL(url).port)); return Promise.resolve({ ok: true, json: async () => ({}) }); }
      return new Promise(resolve => { if (++requests === 1) old = resolve; else fresh = resolve; });
    },
  });
  onTestFinished(async () => { old?.(response(1)); fresh?.(response(2)); await rail.view.close(); clock.mockRestore(); });
  const flush = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };
  await flush(); expect(requests).toBe(1);
  clock.mockReturnValue(100_000 + FEED_DISCONNECT_MS + 1);
  rail.timers.find(timer => timer.ms === 5000)!.tick(); await flush();
  expect(requests).toBe(2);
  old(response(1)); await flush();
  expect(rail.count('decisions')).toBeUndefined();
  expect(rail.view.reloading).toBe(true);
  expect(closes).not.toContain(42002);
  fresh(response(2)); await flush();
  expect(rail.count('decisions')).toBe('2');
});

it('opens Reports from Sessions and hides it on a second press', async () => {
  const { byId, panel, body, drain } = mount(); await drain();
  byId('rail-sessions').events.on_click();
  const reports = byId('rail-reports');
  expect(reports.items[0].svgPath).toBe('mods/spider-chrome/file-text.svg');
  reports.events.on_click();
  expect(body.active).toBe('reports'); expect(panel.hidden).toBe(false);
  expect(byId('rail-reports').styles.accessibility_label).toEqual(['Reports, open']);
  byId('rail-reports').events.on_key_down({ key: 'space' }, { stop_propagation() {} });
  expect(panel.hidden).toBe(true);
});

it('renders Machines after Sessions with a server icon and tooltip', () => {
  const { view, byId } = mount();
  const ids = view.render().items.map((item: any) => item.styles.id[0]);
  expect(ids.indexOf('rail-machines')).toBe(ids.indexOf('rail-sessions') + 1);
  const machines = byId('rail-machines');
  expect(machines.styles.tooltip).toEqual(['Machines']);
  expect(machines.styles.accessibility_label).toEqual(['Machines']);
  expect(machines.items[0].svgPath).toBe('mods/spider-rail/icons/dns.svg');
});

it('shows Machines pressed only while its stored view is visible', () => {
  const { byId, panel, body } = mount();
  const pressed = (id: string) => byId(`rail-${id}`).items.some((item: any) => item.styles.id?.[0] === `rail-${id}-pressed`);
  expect(byId('rail-machines')).toBeDefined();
  byId('rail-machines').events.on_click();
  expect(panel.hidden).toBe(false);
  expect(body.active).toBe('spider');
  expect(pressed('machines')).toBe(true);
  expect(pressed('sessions')).toBe(false);
  byId('rail-sessions').events.on_click();
  expect(pressed('machines')).toBe(false);
  expect(pressed('sessions')).toBe(true);
  byId('rail-machines').events.on_click();
  expect(pressed('machines')).toBe(true);
  byId('rail-machines').events.on_click();
  expect(panel.hidden).toBe(true);
  expect(pressed('machines')).toBe(false);
});

it('renders registered icons between Machines and the divider and follows the stack', () => {
  const { view, byId, panel, body } = mount(entries);
  expect(view.render().items.map((item: any) => item.styles.id[0]).slice(1, 6)).toEqual([
    'rail-sessions', 'rail-machines', 'rail-ext-notes-panel', 'rail-ext-reading-panel', 'rail-divider',
  ]);
  const id = 'rail-ext-notes-panel';
  const notes = byId(id);
  expect(notes.items[0].svgPath).toBe('mods/notes-panel/notes.svg');
  expect(notes.items[0].styles.size).toEqual(byId('rail-reports').items[0].styles.size);
  expect(notes.styles.role).toEqual(['button']);
  notes.events.on_click();
  expect(panel.hidden).toBe(false); expect(body.active).toBe('ext-notes-panel');
  expect(byId(id).items.map((item: any) => item.styles.id?.[0])).toContain(`${id}-pressed`);
  expect(byId(id).styles.accessibility_label).toEqual(['Notes']);
  byId(id).events.on_key_down({ key: 'enter' }, { stop_propagation() {} });
  expect(panel.hidden).toBe(true);
  expect(byId(id).items.map((item: any) => item.styles.id?.[0])).not.toContain(`${id}-pressed`);
});

it.each([
  ['zero', '{"count":0}'], ['absent', null], ['unreadable', new Error('permission denied')],
  ['invalid JSON', '{'], ['missing count', '{}'], ['negative', '{"count":-1}'], ['fractional', '{"count":1.5}'], ['string', '{"count":"3"}'],
  ['over 4 KiB in UTF-8 bytes', JSON.stringify({ count: 3, padding: 'é'.repeat(2048) })],
])('hides a %s badge without hiding another entry’s count', async (_case, input) => {
  const { byId, count, drain } = mount(entries, path => {
    if (path === '/fixture/reading.json') return '{"count":3}';
    expect(path).toBe('/fixture/home/notes.json');
    if (input instanceof Error) return Promise.reject(input);
    return input;
  });
  await drain();
  expect(count('ext-notes-panel')).toBeUndefined();
  expect(byId('rail-ext-notes-panel').styles.tooltip).toEqual(['Notes']);
  expect(count('ext-reading-panel')).toBe('3');
});

it('updates badges on the refresh cycle while render stays available', async () => {
  let resolveNotes!: (text: string) => void;
  const pending = new Promise<string>(resolve => { resolveNotes = resolve; });
  let reading = '{"count":120}';
  const { byId, count, drain, timers } = mount(entries, path => path === '/fixture/reading.json' ? reading : pending);
  expect(count('ext-reading-panel')).toBeUndefined();
  // Reading's count can paint while Notes is still waiting for its file.
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(count('ext-reading-panel')).toBe('99+');
  expect(byId('rail-ext-reading-panel').styles.tooltip).toEqual(['Reading: 120']);
  expect(count('ext-notes-panel')).toBeUndefined();
  resolveNotes('{"count":3}'); await drain();
  expect(count('ext-notes-panel')).toBe('3');
  expect(byId('rail-ext-notes-panel').styles.accessibility_label).toEqual(['Notes: 3']);
  reading = '{"count":0}';
  expect(timers.map(timer => timer.ms)).toEqual([5000]);
  timers[0]!.tick(); await drain();
  expect(count('ext-reading-panel')).toBeUndefined();
  expect(byId('rail-ext-reading-panel').styles.tooltip).toEqual(['Reading']);
});
