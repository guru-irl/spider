// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { readFileSync } from 'node:fs';
import { createUiModules, initView } from './strict-mod-api.mjs';
import { describe, expect, it } from 'vitest';
import * as data from '../../assets/mods/spider/data.js';
import { italicName } from '../../assets/shared/italic.js';
import { identityPill } from '../../assets/shared/look.js';
import { parseFeed } from '../../assets/shared/feed.js';
import type { SessionFeed, SessionNeeds } from '../contracts.js';

const now = 60_000;
function feed(id: string, needs?: SessionNeeds): SessionFeed {
  const sessionId = id as SessionFeed['sessionId'], generation = 'g' as SessionFeed['generation'];
  return { version: 1, sessionId, generation, revision: 1, updatedAt: now, lifecycle: 'live',
    owner: { sessionId, generation, terminal: { coreId: 'core' as never, terminalId: id as never, address: id as never, socket: '/fixture/socket', sessionNamespace: 'fixture' }, cwd: '/fixture', sessionFile: null, name: id },
    placement: { spaceId: 'work' as never, tabId: 't1' as never, spaceName: 'Work', spaceOrder: 0 }, status: { native: 'idle', effective: 'idle', message: null },
    runs: { rows: [], total: 0, truncated: false }, todos: { rows: [], total: 0, truncated: false }, triggers: [],
    pace: { scope: 'shared', used: null, budget: null, projected: null, remaining: null, periodStart: null, periodEnd: null, updatedAt: null, unavailableReason: null },
    approvals: [], notifications: [], ipc: null, errors: [], ...(needs ? { needs } : {}) };
}
const active = { id: 'work', name: 'Work', active: true, tabs: [{ id: 't1' }, { id: 't2' }] };
const decision = (at = 40_000, n = 1): SessionNeeds => ({ openDecisions: n, waiting: true, decision: { id: 'd1', at, preview: 'Choose a plan' } });
const update = { at: 50_000, headline: 'The build is ready' };
const pane = (terminal: string, tab = 't1', key = 'pi') => ({ pane: `pane-${terminal}`, terminal, tab, program: { key } });
const terminal = (address: string, state = 'live', labels: Record<string, string> = {}) => ({ address, state, labels });
function project(feeds: SessionFeed[], options: { panes?: ReturnType<typeof pane>[]; terminals?: ReturnType<typeof terminal>[]; read?: 'pending' | 'ready' | 'failed'; errors?: { source: string }[]; seen?: Map<string, number>; liveOwners?: Set<string>; space?: typeof active | null } = {}) {
  const space = options.space === undefined ? active : options.space;
  return data.projectSpaceNotifications({ feeds: feeds.map(item => parseFeed(JSON.stringify(item))!), space,
    scope: { spaces: space ? [space] : [], panes: options.panes ?? feeds.map(item => pane(item.sessionId)), terminals: options.terminals ?? feeds.map(item => terminal(item.sessionId)),
      liveOwners: options.liveOwners ?? new Set(feeds.map(item => item.sessionId)) },
    now, read: options.read ?? 'ready', errors: options.errors ?? [], seen: options.seen });
}

describe('phase 4 Notifications projection', () => {
  it('combines both kinds newest first and derives all three badge counts from the rows', () => {
    const planner = feed('planner', { ...decision(40_000, 2), status: update }), worker = feed('worker', decision(45_000));
    const model = project([planner, worker], { panes: [pane('planner', 't2'), pane('worker')] });
    expect(model.health).toBe('ready');
    expect(model.counts).toEqual({ all: 3, decisions: 3, status: 1 });
    expect(model.rows.map(row => [row.kind, row.name, row.action, row.detail, row.at])).toEqual([
      ['status', 'planner', 'posted a status update', 'The build is ready', 50_000],
      ['decisions', 'worker', 'is waiting on 1 decision', 'Choose a plan', 45_000],
      ['decisions', 'planner', 'is waiting on 2 decisions', 'Choose a plan', 40_000],
    ]);
    expect(new Set(model.rows.map(row => row.key)).size).toBe(3);
  });

  it('requires live pi placement in a tab of the active space, not a feed placement hint', () => {
    const ids = ['active', 'other', 'floating', 'exited', 'closed', 'node', 'reused'];
    const feeds = ids.map(id => feed(id, decision()));
    feeds.find(item => item.sessionId === 'closed')!.lifecycle = 'closed';
    feeds.find(item => item.sessionId === 'floating')!.placement = null;
    const model = project(feeds, {
      panes: [pane('active', 't2'), pane('other', 'elsewhere'), pane('exited'), pane('closed'), pane('node', 't1', 'node'), pane('reused')],
      liveOwners: new Set(ids.filter(id => id !== 'node')),
      terminals: ids.map(id => terminal(id, id === 'exited' ? 'exited' : 'live', id === 'reused' ? { 'spider.session': 'replacement' } : {})),
    });
    expect(model.rows.map(row => row.sessionId)).toEqual(['active']);
    expect(project(feeds, { space: null }).rows).toEqual([]);
  });

  it('uses the same verified owner join as Sessions and normalizes a core-qualified local owner', () => {
    const source = feed('owner', decision()), unverified = feed('unverified', decision());
    source.owner.terminal.address = 'core/owner' as typeof source.owner.terminal.address;
    const panes = [pane('owner'), pane('unverified')], terminals = [terminal('owner'), terminal('unverified')];
    const liveOwners = new Set(['owner']);
    const panel = data.projectSpacePanel([source, unverified], active, now, { scope: { spaces: [active], panes, terminals, liveOwners } });
    expect(panel.sessions.map(row => row.feed.sessionId)).toEqual(['owner']);
    expect(project([source, unverified], { panes, terminals, liveOwners }).rows.map(row => row.sessionId))
      .toEqual(panel.sessions.map(row => row.feed.sessionId));
    expect(project([source, unverified], { panes, terminals, liveOwners: new Set() }).rows).toEqual([]);
    expect(project([source], { panes, terminals: [terminal('owner', 'live', { 'spider.owner-terminal': 'someone-else' })] }).rows).toEqual([]);
  });

  it('breaks timestamp ties by stable ID and keeps a count when the preview is absent', () => {
    const z = feed('z', decision()), a = feed('a', decision()), aggregate = feed('aggregate', { openDecisions: 4, waiting: true });
    expect(project([z, aggregate, a]).rows.map(row => row.sessionId)).toEqual(['a', 'z', 'aggregate']);
    expect(project([a, aggregate, z]).rows.at(-1)).toMatchObject({ name: 'aggregate', action: 'is waiting on 4 decisions', detail: null, at: null });
  });

  it('distinguishes fresh zero, startup, stale and failed reads without counting stale items', () => {
    const old = feed('old', decision()); old.updatedAt = now - 20_001;
    const legacy = feed('legacy'); legacy.notifications = [{ kind: 'intentional', urgency: 'urgent', id: 'unrelated', scope: 'session', runId: null,
      sessionId: legacy.sessionId, ownerAddress: legacy.owner.terminal.address, createdAt: now, title: 'Other', body: 'Do not show',
      action: { kind: 'focus-owner', sessionId: legacy.sessionId, address: legacy.owner.terminal.address } }];
    expect(project([legacy])).toMatchObject({ health: 'ready', rows: [], counts: { all: 0, decisions: 0, status: 0 } });
    expect(project([], { read: 'pending' }).health).toBe('pending');
    expect(project([old])).toMatchObject({ health: 'stale', rows: [] });
    expect(project([old], { panes: [pane('old', 'elsewhere')] }).health).toBe('ready');
    expect(project([feed('cached', decision())], { read: 'failed' })).toMatchObject({ health: 'failed', rows: [] });
    expect(project([feed('healthy', decision())], { errors: [{ source: 'another-feed' }] })).toMatchObject({ health: 'failed', counts: { all: 1, decisions: 1, status: 0 } });
  });

  it('treats a new status timestamp for the same session as unread', () => {
    const source = feed('planner', { openDecisions: 0, waiting: false, status: update });
    expect(project([source]).rows[0]).toMatchObject({ kind: 'status', unread: true });
    const seen = new Map([['planner', update.at]]);
    expect(project([source], { seen }).rows[0]).toMatchObject({ unread: false });
    source.needs!.status = { ...update, at: update.at + 1 };
    expect(project([source], { seen }).rows[0]).toMatchObject({ unread: true });
  });
});

function elements(root: any): any[] {
  return root && typeof root === 'object' ? [root, ...(root.items ?? []).flatMap(elements)] : [];
}
const textOf = (root: any) => elements(root).flatMap(node => (node.items ?? []).filter((item: unknown) => typeof item === 'string'));

function views(ownerLabels: Record<string, string> = {}) {
  const ui = createUiModules();
  const sessionFeeds = [feed('planner', { ...decision(40_000, 2), status: update }), feed('worker', decision(45_000))];
  for (const feed of sessionFeeds) feed.updatedAt = Date.now();
  const stack = { id: 'panel-body', active: 'files', type: 'stack', children: [
    { id: 'files', content: { mod: 'files' } }, { id: 'changes', content: { mod: 'changes' } }, { id: 'spider', content: { mod: 'spider-panel' } },
  ] };
  const panel = { id: 'panel', hidden: true, children: [stack] }, layout = { id: 'root', children: [panel] };
  const storage = new Map<string, unknown>(), calls: unknown[] = [], ticks: { ms: number; tick: () => void }[] = [];
  const sources: { id: string; reads: number; closes: number }[] = [], requests = new Map<string, unknown>();
  let fail = false, snapshot = sessionFeeds, config = { modId: 'spider-rail', feedRoot: '/fixture/feeds', cliPath: '/fixture/cli.mjs', nodePath: '/fixture/node', configPath: '/fixture/config.json', rail: true };
  const configFor = (id: string) => { config = { ...config, modId: id }; };
  const herdr = {
    props: () => config, shared: (key: string) => storage.get(key), setShared: (key: string, value: unknown) => { storage.set(key, value); calls.push(['shared', key, value]); },
    spaces: () => [active], panes: () => sessionFeeds.map(item => pane(item.sessionId)), terminals: () => sessionFeeds.map((item, index) => ({ ...terminal(item.sessionId, 'live', index === 0 ? ownerLabels : {}), pid: 100 + index })), layout: () => layout,
    theme: () => ({ foreground: '#ececed', muted: '#b4b4b5', dim: '#9e9ea0', hover: '#ffffff12', accent: '#d9d9db' }),
    run: (command: string, args: Record<string, string>) => { calls.push([command, args]);
      if (command === 'layout.select') stack.active = args.child!;
      if (command === 'layout.show') panel.hidden = false;
      if (command === 'layout.hide') panel.hidden = true;
    },
    exec: async () => { throw new Error('Fixture did not expect a subprocess'); },
    watchFolder() {
      let cancel!: () => void;
      const promise = new Promise<void>(resolve => { cancel = resolve; });
      return Object.assign(promise, { cancel });
    },
  };
  const cx = { focus_handle: () => ({}), notify() {}, stop_propagation() {},
    spawn(fn: (ctx: unknown) => Promise<unknown>) { return Object.assign(Promise.resolve().then(() => fn(cx)), { cancel() {} }); },
    timer: { every(ms: number, fn: (ctx: unknown) => void) {
      const slot = { ms, tick: () => fn(cx) }; ticks.push(slot);
      return { cancel() { ticks.splice(ticks.indexOf(slot), 1); } };
    } },
  };
  const createFeedReader = (props: typeof config) => {
    const source = { id: props.modId, reads: 0, closes: 0 }; sources.push(source);
    return { async read(options: unknown) { source.reads++; requests.set(props.modId, options); if (fail) throw new Error('Reader failed');
      return { feeds: snapshot, errors: [], liveOwners: new Set(snapshot.map(item => item.sessionId)) }; },
      async close() { source.closes++; } };
  };
  const load = (name: string) => {
    configFor(name === 'spider' ? 'spider-panel' : 'spider-rail');
    const path = new URL(`../../assets/mods/${name}/main.js`, import.meta.url);
    const source = readFileSync(path, 'utf8').replace(/^import .*;\s*$/gm, '').replace('export default class ', 'class ');
    const className = /class (\w+) extends View/.exec(source)![1];
    const api = { ...ui['gpui-kit'], ...ui['gpui-base'], ...data, ...herdr, herdr, italicName, identityPill, createFeedReader, FEED_REFRESH_MS: 5000,
      soundNotifications: () => [], observeNotificationSounds: () => undefined };
    const View = new Function('api', `const { ${Object.keys(api).join(', ')} } = api; ${source}; return ${className};`)(api);
    const view = initView(new View(), cx);
    const render = () => view.render(cx);
    const byId = (id: string) => elements(render()).find(node => node.styles.id?.[0] === id);
    return { view, render, byId, click(id: string) { byId(id).events.on_click({}, cx); } };
  };
  const drain = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
  return { load, cx, drain, storage, calls, ticks, sources, requests, setFailed(value: boolean) { fail = value; }, setFeeds(value: SessionFeed[]) { snapshot = value; } };
}

it('renders the six square rail buttons and derives badges before the panel mounts', async () => {
  const s = views(), rail = s.load('spider-rail'); await s.drain();
  expect(s.sources).toEqual([{ id: 'spider-rail', reads: 1, closes: 0 }]);
  expect(s.requests.get('spider-rail')).toEqual({ ownerTerminals: ['planner', 'worker'], ownerPids: { planner: 100, worker: 101 } });
  const buttons = elements(rail.render()).filter(node => node.styles.role?.[0] === 'button');
  expect(buttons.map(button => button.styles.id[0])).toEqual(['rail-files', 'rail-changes', 'rail-sessions', 'rail-all', 'rail-decisions', 'rail-status']);
  for (const button of buttons) {
    expect(button.styles).toMatchObject({ w: [44], h: [40], tab_index: [0] });
    expect(button.styles.rounded).toBeUndefined();
    expect(elements(button).some(node => node.styles.size?.[0] === 15)).toBe(true);
  }
  const frame = rail.render();
  expect(frame.styles.border_l).toBeUndefined();
  expect(frame.items.filter((item: any) => item.styles?.left?.[0] === 0 && item.styles?.top?.[0] === 0 && item.styles?.bottom?.[0] === 0)).toEqual([]);
  expect(rail.byId('rail-divider')).toBeDefined();
  for (const [button, count, label] of [['all', '3', 'Notifications: 3 items'], ['decisions', '3', 'Decisions: 3 open decisions'], ['status', '1', 'Status updates: 1 status update']]) {
    expect(textOf(rail.byId(`rail-${button}-count`))).toEqual([count]);
    expect(rail.byId(`rail-${button}`).styles).toMatchObject({ tooltip: [label], accessibility_label: [label] });
  }
  rail.click('rail-decisions');
  expect(rail.byId('rail-decisions').styles.bg).toEqual(['#ffffff1a']);
  expect(rail.byId('rail-decisions-pressed').styles.w).toEqual([1]);
  expect(rail.byId('rail-all-pressed')).toBeUndefined();
  rail.click('rail-all');
  expect(rail.byId('rail-decisions-pressed')).toBeUndefined();
  expect(rail.byId('rail-all-pressed')).toBeDefined();
  s.setFailed(true);
  s.ticks[0]!.tick(); await s.drain();
  expect(textOf(rail.byId('rail-all-count'))).toEqual(['?']);
  expect(rail.byId('rail-all').styles.tooltip[0]).toContain('unavailable');
  await rail.view.close();
  expect(s.ticks).toHaveLength(0);
  expect(s.sources[0]?.closes).toBe(1);
});

it('renders one Notifications view with the live filter, separate from Sessions', async () => {
  const s = views(), panel = s.load('spider'); await s.drain();
  s.storage.set('spider.dock-view/work', { view: 'notifications', filter: 'all' });
  expect(textOf(panel.byId('notifications-header'))).toContain('Notifications');
  expect(elements(panel.byId('notifications-list')).flatMap(node => node.styles.accessibility_label ?? [])).toEqual([
    'planner posted a status update, unread', 'worker is waiting on 1 decision', 'planner is waiting on 2 decisions',
  ]);
  expect(panel.byId('spider-sessions')).toBeUndefined();
  s.storage.set('spider.dock-view/work', { view: 'notifications', filter: 'decisions' });
  expect(textOf(panel.byId('notifications-header'))).toContain('Notifications · Decisions');
  expect(textOf(panel.byId('notifications-list'))).not.toContain('The build is ready');
  s.storage.set('spider.dock-view/work', { view: 'notifications', filter: 'status' });
  expect(textOf(panel.byId('notifications-header'))).toContain('Notifications · Status updates');
  expect(textOf(panel.byId('notifications-list'))).toContain('The build is ready');
  expect(textOf(panel.byId('notifications-list'))).not.toContain('Choose a plan');
  panel.click('panel-close'); expect(s.calls.at(-1)).toEqual(['layout.hide', { id: 'panel' }]);
  s.storage.set('spider.dock-view/work', { view: 'sessions' });
  expect(panel.byId('spider-sessions')).toBeDefined();
  expect(panel.byId('notifications-header')).toBeUndefined();
  await panel.view.close();
});

it('renders each agent name as an italic highlight and keeps the action plain', async () => {
  const s = views({ 'spider.session-accent': 'planner:#e0bcf6' }), panel = s.load('spider'); await s.drain();
  s.storage.set('spider.dock-view/work', { view: 'notifications', filter: 'all' });
  const list = panel.byId('notifications-list');
  for (const [title, name, action, background, color] of [
    ['planner posted a status update', 'planner', 'posted a status update', '#e0bcf633', '#e0bcf6'],
    ['worker is waiting on 1 decision', 'worker', 'is waiting on 1 decision', '#82aaff33', '#ececed'],
    ['planner is waiting on 2 decisions', 'planner', 'is waiting on 2 decisions', '#e0bcf633', '#e0bcf6'],
  ]) {
    const headline = elements(list).find(node => node.styles.tooltip?.[0] === title);
    expect(headline?.styles.text_size).toEqual([11.5]);
    const [badge, suffix] = headline?.items ?? [];
    expect(badge?.styles).toMatchObject({ bg: [background], px: [4] });
    expect(badge?.items[0]).toMatchObject({ richHtml: `<i>${name}</i>`, styles: { text_color: [color] } });
    expect(suffix?.items).toEqual([action]);
    expect(suffix?.styles.bg).toBeUndefined();
    expect(suffix?.styles.font_semibold).toBeUndefined();
  }
  await panel.view.close();
});

it('bounds a long name without interpreting its markup or losing the full tooltip', async () => {
  const s = views(), panel = s.load('spider'); await s.drain();
  s.storage.set('spider.dock-view/work', { view: 'notifications', filter: 'all' });
  const source = feed('planner', { openDecisions: 0, waiting: false, status: update });
  source.updatedAt = Date.now();
  const longName = '<a href="x">Build & review a very long release branch</a>';
  source.owner.name = longName;
  s.setFeeds([source]); await panel.view.reload(s.cx);
  const headline = elements(panel.byId('notifications-list')).find(node => node.styles.tooltip?.[0] === `${longName} posted a status update`);
  const [badge, suffix] = headline?.items ?? [];
  expect(badge?.styles).toMatchObject({ min_w: [0], max_w_1_2: [] });
  expect(badge?.items[0]).toMatchObject({
    richHtml: '<i>&lt;a href=&quot;x&quot;&gt;Build &amp; review a very long release branch&lt;/a&gt;</i>',
    styles: { truncate: [] },
  });
  expect(suffix?.items).toEqual(['posted a status update']);
  await panel.view.close();
});

it('shows a service problem instead of a fresh empty list after a failed panel feed read', async () => {
  const s = views(), panel = s.load('spider'); await s.drain();
  s.storage.set('spider.dock-view/work', { view: 'notifications', filter: 'all' });
  s.setFeeds([]); await panel.view.reload(s.cx);
  expect(textOf(panel.byId('notifications-list'))).toContain('No notifications in this space.');
  s.setFailed(true); await panel.view.reload(s.cx);
  expect(textOf(panel.byId('notifications-list'))).not.toContain('No notifications in this space.');
  expect(textOf(panel.byId('notifications-list'))).toContain('Notifications are unavailable.');
  await panel.view.close();
});

it('marks a status timestamp seen only while the dock shows status rows', async () => {
  const s = views(), rail = s.load('spider-rail'), panel = s.load('spider'); await s.drain();
  const tick = () => s.ticks.find(timer => timer.ms === 2000)!.tick();
  const key = 'spider.notifications.statusSeen';
  rail.click('rail-decisions'); tick();
  expect(s.storage.has(key)).toBe(false);
  rail.click('rail-status'); tick();
  expect(s.storage.get(key)).toEqual([['planner', 50_000]]);
  const next = feed('planner', { openDecisions: 0, waiting: false, status: { ...update, at: 55_000 } });
  next.updatedAt = Date.now(); s.setFeeds([next]); await panel.view.reload(s.cx);
  rail.click('rail-status'); tick();
  expect(s.storage.get(key)).toEqual([['planner', 50_000]]);
  rail.click('rail-all'); tick();
  expect(s.storage.get(key)).toEqual([['planner', 55_000]]);
  await panel.view.close(); await rail.view.close();
});
