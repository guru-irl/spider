// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createUiModules, initView } from './strict-mod-api.mjs';
import { planReportModFiles } from '../setup/report-assets.js';
import { createReportClient, type Report } from '../../assets/mods/spider-reports/backend.js';
import { panelIsShown, selectedSpace } from '../../assets/mods/spider-panel/data.js';
import { accentPill, DEFAULT_SESSION_ACCENT, sessionAccent } from '../../assets/shared/look.js';
import { italicName } from '../../assets/shared/italic.js';

const now = new Date(2026, 0, 2, 12).getTime();
const row: Report = { id: 'r-1', title: 'summary.md', agent: 'lumen', app: 'Zed', spaceId: 'a', createdAt: now, unread: true };
const config = { modId: 'spider-reports', nodePath: '/fixture/node', cliPath: '/fixture/herdr/cli.mjs' };
const palette = { foreground: '#ececed', dim: '#999999', hover: '#ffffff12', accent: '#ffffff',
  ansi2: '#bd93f9', ansi4: '#bd93f9', ansi5: '#bd93f9', ansi6: '#bd93f9', ansi12: '#bd93f9', ansi13: '#bd93f9' };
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
function agent(name: string, id: string, accent?: string, space = 'a') {
  // reports: Herdr lists an agent only while its program reports a status.
  return { reports: true, pane: { pane: `pane-${id}`, terminal: id, tab: `tab-${space}`, title: `π - ${name} - work` },
    terminal: { address: id, state: 'live', labels: { 'spider.kind': 'session', 'spider.session': id,
      ...(accent === undefined ? {} : { 'spider.session-accent': accent }) } as Record<string, string> } };
}
function mount(reports: Report[], hidden = false, agents: ReturnType<typeof agent>[] = []) {
  const ui = createUiModules(), tasks: Promise<unknown>[] = [], commands: unknown[] = [], calls: unknown[] = [];
  const panel = { hidden, content: { mod: config.modId } };
  const state = { now, space: 'a', fail: '', cancelled: false, listGate: undefined as Promise<void> | undefined };
  let tick: () => void;
  const cx = { notify() {}, stop_propagation() {}, spawn(fn: (cx: unknown) => unknown) { tasks.push(Promise.resolve().then(() => fn(cx))); },
    timer: { every(_ms: number, fn: (cx: unknown) => void) { tick = () => fn(cx); return { cancel() { state.cancelled = true; } }; } } };
  const shown = () => agents.filter(a => a.terminal.state === 'live' && a.pane.tab);
  const inventory = { panes: () => shown().map(a => a.pane), terminals: () => [...new Map(agents.map(a => [a.terminal.address, a.terminal])).values()],
    agents: () => shown().filter(a => a.reports).map(a => ({ address: a.terminal.address, pane: a.pane.pane, space: a.pane.tab.replace('tab-', '') })) };
  const api = { ...ui['gpui-kit'], ...ui['gpui-base'], accentPill, DEFAULT_SESSION_ACCENT, sessionAccent, italicName, panelIsShown, selectedSpace, createReportClient, ...inventory,
    Date: class extends Date { static now() { return state.now; } }, herdr: inventory, theme: () => palette, props: () => config, layout: () => panel,
    spaces: () => ['a', 'b'].map(id => ({ id, name: id === 'a' ? 'Studio' : 'Home', active: id === state.space, tabs: [{ id: `tab-${id}` }] })),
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
  const pill = (id: string) => nodes(find(`report-${id}`)).find(el => el.styles.tooltip?.[0] && el.items.some((item: any) => item.richHtml));
  return { panel, state, calls, commands, find, render, pill, tick: () => tick(), close: () => view.close(),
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

it('shows a report from another machine in the space its agent is in now', async () => {
  const remote = agent('lumen', 'gpn/t7', 'session-r:#8b2020', 'b');
  const s = mount([{ ...row, spaceId: null, sessionId: 'session-r' }], false, [remote]);
  await s.drain();
  expect(text(s.render())).toContain('Studio · 0 reports');
  s.state.space = 'b';
  expect(text(s.render())).toEqual(expect.arrayContaining(['Home · 1 report', '1 unread', row.title]));
  remote.pane.tab = 'tab-a';
  expect(text(s.render())).not.toContain(row.title);
  s.state.space = 'a';
  expect(text(s.render())).toContain(row.title);
  remote.reports = false; // Pi has quit; its shell and labels are still there.
  expect(text(s.render())).not.toContain(row.title);
  s.click('reports-all');
  expect(text(s.render())).toContain(row.title);
});

it('keeps a report under All when its agent is open in two spaces or its pane shows another session', async () => {
  const report = { ...row, spaceId: null, sessionId: 'session-r' };
  const twice = mount([report], false, [agent('lumen', 'one', 'session-r:#8b2020'), agent('lumen', 'two', 'session-r:#8b2020', 'b')]);
  await twice.drain();
  expect(text(twice.render())).not.toContain(row.title);
  const one = agent('lumen', 'one', 'session-r:#8b2020', 'b'), other = { ...one, pane: { ...one.pane, pane: 'pane-again', tab: 'tab-a' } };
  for (const order of [[one, other], [other, one]]) {
    const mirrored = mount([report], false, order);
    await mirrored.drain();
    expect(text(mirrored.render())).not.toContain(row.title);
  }
  const switched = mount([report], false, [agent('lumen', 'one', 'session-n:#8b2020')]);
  await switched.drain();
  expect(text(switched.render())).not.toContain(row.title);
});

it('finds the space of an agent whose session ID contains a colon', async () => {
  const id = 'Pi.agent_1:two-three';
  const s = mount([{ ...row, spaceId: null, sessionId: id }], false, [agent('lumen', 'one', `${id}:#8b2020`)]);
  await s.drain();
  expect(text(s.render())).toContain(row.title);
});

it('finds the space of an agent whose session also has a terminal without a pane or a labelled viewer elsewhere', async () => {
  const hidden = agent('lumen', 'two', 'session-r:#8b2020'), viewer = agent('lumen', 'three', 'session-r:#8b2020', 'b');
  hidden.pane.tab = ''; viewer.terminal.labels['spider.kind'] = 'viewer';
  const s = mount([{ ...row, spaceId: null, sessionId: 'session-r' }], false, [agent('lumen', 'one', 'session-r:#8b2020'), hidden, viewer]);
  await s.drain();
  expect(text(s.render())).toContain(row.title);
});

it('keeps the space saved with a report from this Mac after its agent moves', async () => {
  const s = mount([{ ...row, sessionId: 'session-m' }], false, [agent('lumen', 'one', 'session-m:#8b2020', 'b')]);
  await s.drain();
  expect(text(s.render())).toContain(row.title);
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
  expect(s.pill(row.id).styles.bg).toEqual(['#82aaff33']);
  expect(text(button)).toContain('Zed ↗'); expect(text(button)).not.toContain('MD');
  s.click('report-r-1'); button.events.on_click({}, { spawn() { throw new Error('duplicate open'); } });
  await s.drain();
  expect(s.calls[0]).toEqual([config.nodePath, config.cliPath, 'reports', 'list']);
  expect(s.calls.filter(call => (call as string[])[3] === 'open')).toEqual([[config.nodePath, config.cliPath, 'reports', 'open', row.id]]);
  expect(s.find('report-unread-r-1')).toBeUndefined();
});

it('uses the pane accents for existing reports, preferring an exact name in the report space', async () => {
  const spider = agent('spiderman', 'spider', 'spider:#8b2020');
  delete spider.terminal.labels['spider.kind'];
  delete spider.terminal.labels['spider.session'];
  const s = mount([{ ...row, agent: 'peter parker' }, { ...row, id: 'r-2', agent: 'spiderman' }], false, [
    agent('peter parker', 'peter-home', 'peter-home:#bd93f9', 'b'),
    agent('Peter Parker', 'other', 'other:#ffffff'),
    agent('peter parker', 'peter', 'peter:#8be9fd'), spider,
  ]);
  await s.drain();
  expect([s.pill('r-1').styles.bg[0], s.pill('r-2').styles.bg[0]]).toEqual(['#8be9fd33', '#8b202033']);
});

it.each([undefined, 'owner:not-a-color', 'previous:#8b2020'])('uses the pane default for an absent, malformed or stale label (%s)', async accent => {
  const s = mount([row], false, [agent(row.agent, 'owner', accent)]);
  await s.drain();
  expect(s.pill(row.id).styles.bg).toEqual(['#82aaff33']);
});

it('does not guess when live agents with the same name have different colors', async () => {
  const s = mount([row], false, [agent(row.agent, 'one', 'one:#8b2020'), agent(row.agent, 'two', 'two:#bd93f9')]);
  await s.drain();
  expect(s.pill(row.id).styles.bg).toEqual(['#82aaff33']);
});

it('uses a remote report session ID instead of a same-name local pane', async () => {
  const remote = agent('Renamed', 'remote', 'remote:#8b2020', 'b');
  const report = { ...row, sessionId: 'remote' };
  const s = mount([report, { ...report, id: 'r-2', sessionId: 'missing' }], false, [agent(row.agent, 'local', 'local:#bd93f9'), remote]);
  await s.drain();
  expect([s.pill(row.id).styles.bg[0], s.pill('r-2').styles.bg[0]]).toEqual(['#8b202033', '#82aaff33']);
  remote.terminal.state = 'finished';
  expect(s.pill(row.id).styles.bg).toEqual(['#8b202033']);
});

it('uses the saved local accent after the pane and terminal are gone', async () => {
  const report = { ...row, sessionId: 'closed', accent: '#8b2020' };
  const owner = agent(row.agent, 'closed', 'closed:#bd93f9');
  delete owner.terminal.labels['spider.kind'];
  delete owner.terminal.labels['spider.session'];
  const agents = [agent(row.agent, 'other', 'other:#ffffff'), owner];
  const s = mount([report], false, agents);
  await s.drain();
  expect(s.pill(row.id).styles.bg).toEqual(['#bd93f933']);
  agents.pop();
  expect(s.pill(row.id).styles.bg).toEqual(['#8b202033']);
});

it('uses the saved color after the pane switches to another session', async () => {
  const switched = agent('new session', 'first-pane', 'session-b:#bd93f9');
  switched.terminal.labels['spider.session'] = 'session-a';
  const s = mount([{ ...row, sessionId: 'session-a', accent: '#8b2020' }], false, [switched]);
  await s.drain();
  expect(s.pill(row.id).styles.bg).toEqual(['#8b202033']);
});

it('uses the resumed session color when its old pane has switched sessions', async () => {
  const switched = agent('new session', 'first-pane', 'session-b:#bd93f9');
  switched.terminal.labels['spider.session'] = 'session-a';
  const resumed = agent(row.agent, 'second-pane', 'session-a:#8b2020', 'b');
  resumed.terminal.labels['spider.session'] = 'session-a';
  const s = mount([{ ...row, sessionId: 'session-a', accent: '#8b2020' }], false, [switched, resumed]);
  await s.drain();
  expect(s.pill(row.id).styles.bg).toEqual(['#8b202033']);
  resumed.terminal.labels['spider.session-accent'] = 'session-a:#50fa7b';
  expect(s.pill(row.id).styles.bg).toEqual(['#50fa7b33']);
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
