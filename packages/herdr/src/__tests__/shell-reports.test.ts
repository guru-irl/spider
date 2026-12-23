// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createUiModules, initView } from './strict-mod-api.mjs';
import { planReportModFiles } from '../setup/report-assets.js';
import { createReportClient, type Report } from '../../assets/mods/spider-reports/backend.js';
import { panelIsShown, selectedSpace } from '../../assets/mods/spider-panel/data.js';
import { identityPill } from '../../assets/shared/look.js';
import { italicName } from '../../assets/shared/italic.js';

const now = new Date(2026, 0, 2, 12).getTime();
const row: Report = { id: 'r-1', title: 'summary.md', agent: 'lumen', app: 'Zed', spaceId: 'a', createdAt: now, unread: true };
const config = { modId: 'spider-reports', nodePath: '/fixture/node', cliPath: '/fixture/herdr/cli.mjs' };
const palette = { foreground: '#ececed', dim: '#999999', hover: '#ffffff12', accent: '#ffffff',
  ansi2: '#82aaff', ansi4: '#82aaff', ansi5: '#82aaff', ansi6: '#82aaff', ansi12: '#82aaff', ansi13: '#82aaff' };
const staged = await planReportModFiles(fileURLToPath(new URL('../../assets/', import.meta.url)), '/fixture');
const files = new Map(staged.map(file => [file.path, file.bytes.toString()]));
const directory = '/fixture/mods/spider-reports';
const main = files.get(join(directory, 'main.js'))!;

it('stages a standalone panel with all its relative imports', () => {
  expect(JSON.parse(files.get(join(directory, 'mod.json'))!)).toMatchObject({ place: 'none' });
  for (const [, name] of main.matchAll(/from '(\.\/[^']+)'/g)) expect(files.get(join(directory, name))).toBeTruthy();
});

function nodes(el: any): any[] { return typeof el === 'object' ? [el, ...el.items.flatMap(nodes)] : []; }
function text(el: any): string[] { return typeof el === 'string' ? [el] : el.items.flatMap(text); }
function mount(reports: Report[], hidden = false) {
  const ui = createUiModules(), tasks: Promise<unknown>[] = [], commands: unknown[] = [], calls: unknown[] = [];
  const panel = { hidden, content: { mod: config.modId } };
  const state = { now, space: 'a', fail: '', cancelled: false, listGate: undefined as Promise<void> | undefined };
  let tick: () => void;
  const cx = { notify() {}, stop_propagation() {}, spawn(fn: (cx: unknown) => unknown) { tasks.push(Promise.resolve().then(() => fn(cx))); },
    timer: { every(_ms: number, fn: (cx: unknown) => void) { tick = () => fn(cx); return { cancel() { state.cancelled = true; } }; } } };
  const api = { ...ui['gpui-kit'], ...ui['gpui-base'], identityPill, italicName, panelIsShown, selectedSpace, createReportClient,
    Date: class extends Date { static now() { return state.now; } }, herdr: {}, theme: () => palette, props: () => config, layout: () => panel,
    spaces: () => ['a', 'b'].map(id => ({ id, name: id === 'a' ? 'Studio' : 'Home', active: id === state.space })),
    run: (...args: unknown[]) => commands.push(args),
    async exec(node: string, argv: string[]) {
      calls.push([node, ...argv]);
      const op = argv[2];
      if (op === state.fail) return { code: 1, stdout: 'private detail' };
      if (op === 'list') {
        const stdout = JSON.stringify(reports);
        await state.listGate;
        return { code: 0, stdout };
      }
      if (op !== 'open' || !reports.some(item => item.id === argv[3])) return { code: 1, stdout: '' };
      reports = reports.map(item => item.id === argv[3] ? { ...item, unread: false } : item);
      return { code: 0, stdout: '' };
    },
  };
  const source = main.replace(/^import .*;$/gm, '').replace('export default class ', 'return class ');
  const Reports = new Function('api', `const { ${Object.keys(api).join(',')} } = api; ${source}`)(api);
  const view = initView(new Reports(), cx);
  const render = () => view.render(cx);
  const find = (id: string) => nodes(render()).find(el => el.styles.id?.[0] === id);
  return { panel, state, calls, commands, find, render, tick: () => tick(), close: () => view.close(),
    click: (id: string) => find(id).events.on_click({}, cx), key: (id: string) => find(id).events.on_key_down({ key: 'enter' }, cx),
    lastTask: () => tasks.at(-1),
    async drain() { while (tasks.length) await Promise.all(tasks.splice(0)); } };
}

it('shows the current space newest first with local date groups, then includes unassigned reports in All', async () => {
  const s = mount([
    { ...row, id: 'r-2', title: 'old.md', createdAt: new Date(2025, 11, 31, 10).getTime(), unread: false },
    { ...row, id: 'r-3', title: 'other.html', app: 'Firefox', spaceId: 'b' },
    { ...row, id: 'r-4', title: 'draft.md', spaceId: null },
    { ...row, id: 'r-5', title: 'yesterday.md', createdAt: new Date(2026, 0, 1, 23, 59).getTime(), unread: false }, row,
  ]);
  expect(text(s.render())).toContain('Loading reports…'); await s.drain();
  const visible = text(s.render());
  expect(visible).toEqual(expect.arrayContaining(['Studio · 3 reports', '1 unread', 'Today', 'Yesterday', '2025-12-31', '23:59']));
  expect(visible.filter(t => /\.(md|html)$/.test(t))).toEqual(['summary.md', 'yesterday.md', 'old.md']);
  expect(s.find('report-unread-r-1')).toBeDefined(); expect(s.find('report-unread-r-2')).toBeUndefined();
  s.state.space = 'b';
  expect(text(s.render())).toContain('Home · 1 report'); expect(text(s.render())).not.toContain(row.title);
  s.click('reports-all'); expect(text(s.render())).toEqual(expect.arrayContaining(['All spaces · 5 reports', '3 unread', 'draft.md', 'Firefox ↗']));
  s.state.space = ''; s.key('reports-current');
  expect(text(s.render())).not.toContain('draft.md');
  s.click('reports-close'); expect(s.commands).toEqual([['layout.hide', { id: 'panel' }]]);
});

it('opens from the entire row once, passing only its ID, with a real pill and a muted app hint', async () => {
  const title = 'long title '.repeat(30) + 'summary.md';
  const s = mount([{ ...row, title }]); await s.drain();
  const button = s.find('report-r-1');
  expect(button.styles).toMatchObject({ role: ['button'], tab_index: [0] });
  expect(button.styles.accessibility_label[0]).toContain(title);
  expect(nodes(button).filter(el => el.events.on_click)).toEqual([button]);
  expect(nodes(button).find(el => el.items.includes(title)).styles).toMatchObject({ truncate: [], tooltip: [title] });
  expect(nodes(button).some(el => el.richHtml === '<i>lumen</i>')).toBe(true);
  expect(nodes(button).some(el => el.styles.bg?.[0] === identityPill(row.agent, palette)?.background)).toBe(true);
  expect(text(button)).toContain('Zed ↗'); expect(text(button)).not.toContain('MD');
  s.click('report-r-1'); button.events.on_click({}, { spawn() { throw new Error('duplicate open'); } });
  await s.drain();
  expect(s.calls[0]).toEqual([config.nodePath, config.cliPath, 'reports', 'list']);
  expect(s.calls.filter(call => (call as string[])[3] === 'open')).toEqual([[config.nodePath, config.cliPath, 'reports', 'open', row.id]]);
  expect(s.find('report-unread-r-1')).toBeUndefined();
});

it('distinguishes empty and failed reads, keeps unread on open failure and lets the keyboard retry', async () => {
  const s = mount([row]); s.state.fail = 'list'; await s.drain();
  expect(text(s.render())).toContain('Could not load reports.'); expect(text(s.render())).not.toContain('private detail');
  s.state.fail = 'open'; s.tick(); await s.drain();
  s.key('report-r-1'); await s.drain();
  expect(s.find('report-unread-r-1')).toBeDefined(); expect(text(s.render())).toContain('Could not open in Zed. Try again.');
  s.state.fail = ''; s.key('report-r-1'); await s.drain(); expect(s.find('report-unread-r-1')).toBeUndefined();
  s.state.space = 'b'; expect(text(s.render())).toContain('No reports in this space.');
  const empty = mount([]); await empty.drain(); empty.click('reports-all'); expect(text(empty.render())).toContain('No reports yet.');
});

it('explains an unavailable HTML preview without losing the unread report and allows retry', async () => {
  const s = mount([{ ...row, title: 'report.html', app: 'Firefox' }]); await s.drain();
  s.state.fail = 'open'; s.click('report-r-1'); await s.drain();
  expect(s.find('report-unread-r-1')).toBeDefined();
  expect(text(s.render())).toContain('Preview unavailable or expired. Confirm a fresh preview and try again.');
  expect(s.find('report-r-1').styles.accessibility_label[0]).toContain('Preview unavailable or expired');
  expect(text(s.render())).not.toContain('private detail');
  s.tick(); await s.drain();
  expect(s.find('report-r-1')).toBeDefined(); expect(s.find('report-unread-r-1')).toBeDefined();
  s.state.fail = ''; s.key('report-r-1'); await s.drain();
  expect(s.find('report-unread-r-1')).toBeUndefined();
  expect(text(s.render())).not.toContain('Preview unavailable or expired. Confirm a fresh preview and try again.');
});

it('keeps the read marker when an older list response arrives after opening', async () => {
  const s = mount([row]); await s.drain();
  let finish!: () => void;
  s.state.listGate = new Promise<void>(resolve => { finish = resolve; });
  s.tick(); s.click('report-r-1');
  try { await s.lastTask(); } finally { finish(); await s.drain(); }
  expect(s.find('report-unread-r-1')).toBeUndefined();
});

it('loads new reports on reopening a stale pane without waiting for the next tick', async () => {
  const reports: Report[] = [];
  const s = mount(reports); await s.drain();
  s.panel.hidden = true;
  reports.push(row);
  s.state.now += 2_000;
  s.panel.hidden = false;
  s.render(); s.render(); await s.drain();
  expect(text(s.render())).toContain(row.title);
  await s.drain();
  expect(s.calls).toHaveLength(2);
});

it('does not start queued reads after leaving the pane', async () => {
  const s = mount([]); s.close(); await s.drain(); expect(s.calls).toEqual([]);
});

it('does not launch a CLI while hidden or after closing and coalesces in-flight refreshes', async () => {
  const s = mount([], true); s.tick(); await s.drain(); expect(s.calls).toEqual([]);
  s.panel.hidden = false; s.tick(); s.tick(); await s.drain(); expect(s.calls).toHaveLength(1);
  s.close(); expect(s.state.cancelled).toBe(true); s.tick(); await s.drain(); expect(s.calls).toHaveLength(1);
});

it('rejects malformed responses and never forwards a path as an ID', async () => {
  const calls: string[][] = [];
  let stdout = '';
  const client = createReportClient({ ...config, exec: async (_node, argv) => { calls.push(argv); return { code: 0, stdout }; } });
  for (const value of [{}, [{ ...row, id: '/file.md' }], [{ ...row, app: 'Other' }], [{ ...row, createdAt: null }], [row, row]]) {
    stdout = JSON.stringify(value); await expect(client.list()).rejects.toThrow();
  }
  await expect(client.open('/file.md')).rejects.toThrow();
  expect(calls.every(argv => argv[2] === 'list')).toBe(true);
});
