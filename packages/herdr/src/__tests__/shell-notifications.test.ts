// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { readFileSync } from 'node:fs';
import { createUiModules, initView } from './strict-mod-api.mjs';
import { describe, expect, it } from 'vitest';
import * as data from '../../assets/mods/spider-panel/data.js';
import { italicName } from '../../assets/shared/italic.js';
import { identityPill } from '../../assets/shared/look.js';
import { agentDisplayName, createFeedLoad, FEED_DISCONNECT_MS, panelIpcArgv, parseFeed, parsePanelIpcArgv, parseSessionIpcReply, requestPaneService } from '../../assets/shared/feed.js';
import { indexPaneNavigation, projectNavigation } from '../../assets/shared/navigation.js';
import { describeOpenFailure } from '../../assets/shared/open-failure.js';
import * as paneService from '../../assets/shared/pane-service-state.js';
import { createDecisionToasts } from '../../assets/mods/spider-panel/sound.js';
import type { SessionFeed, SessionNeeds } from '../contracts.js';

const now = 60_000;
function feed(id: string, needs?: SessionNeeds): SessionFeed {
  const sessionId = id as SessionFeed['sessionId'], generation = 'g' as SessionFeed['generation'];
  return { version: 2, sessionId, generation, revision: 1, updatedAt: now, lifecycle: 'live',
    owner: { sessionId, generation, terminal: { coreId: 'core' as never, terminalId: id as never, address: id as never, socket: '/fixture/socket', sessionNamespace: 'fixture' }, cwd: '/fixture', sessionFile: null, name: id },
    placement: { spaceId: 'work' as never, tabId: 't1' as never, spaceName: 'Work', spaceOrder: 0 }, status: { native: 'idle', effective: 'idle', message: null },
    runs: { rows: [], total: 0, truncated: false }, ledger: { ready: true, active: 0, paused: 0, ended: 0, due: 0, review: 0, total: 0, staleReport: false, rows: [], truncated: false }, triggers: [],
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
  it('combines both kinds newest first and counts one row per kind', () => {
    const planner = feed('planner', { ...decision(40_000, 2), status: update }), worker = feed('worker', decision(45_000));
    const model = project([planner, worker], { panes: [pane('planner', 't2'), pane('worker')] });
    expect(model.health).toBe('ready');
    expect(model.rows).toHaveLength(3);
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

  it('normalizes a verified core-qualified local owner', () => {
    const source = feed('owner', decision()), unverified = feed('unverified', decision());
    source.owner.terminal.address = 'core/owner' as typeof source.owner.terminal.address;
    const panes = [pane('owner'), pane('unverified')], terminals = [terminal('owner'), terminal('unverified')];
    const liveOwners = new Set(['owner']);
    expect(project([source, unverified], { panes, terminals, liveOwners }).rows.map(row => row.sessionId)).toEqual(['owner']);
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
    expect(project([legacy])).toMatchObject({ health: 'ready', rows: [] });
    expect(project([], { read: 'pending' }).health).toBe('pending');
    expect(project([old])).toMatchObject({ health: 'stale', rows: [] });
    expect(project([old], { panes: [pane('old', 'elsewhere')] }).health).toBe('ready');
    expect(project([feed('cached', decision())], { read: 'failed' })).toMatchObject({ health: 'failed', rows: [] });
    expect(project([feed('healthy', decision())], { errors: [{ source: 'another-feed' }] })).toMatchObject({ health: 'failed', rows: [{ kind: 'decisions' }] });
  });

  it('orders all verified live spaces while the rail stays scoped to one space', () => {
    const other = { id: 'other', name: 'Other project', active: false, tabs: [{ id: 't3' }] };
    const third = { id: 'third', name: 'Third project', active: false, tabs: [{ id: 't4' }] };
    const current = feed('current', { openDecisions: 0, waiting: false, status: { at: 20_000, headline: 'Current title' } });
    const remote = feed('remote', { openDecisions: 0, waiting: false, status: { at: 55_000, headline: 'Other title' } });
    const older = feed('older', { openDecisions: 0, waiting: false, status: { at: 45_000, headline: 'Third title' } });
    const silent = feed('silent'), closed = feed('closed', decision()), unverified = feed('unverified', decision());
    closed.lifecycle = 'closed';
    const feeds = [current, older, remote, silent, closed, unverified];
    const scope = { spaces: [active, other, third], panes: feeds.map(item => pane(item.sessionId, item === older ? 't4' : item === current || item === silent ? 't1' : 't3')),
      terminals: feeds.map(item => terminal(item.sessionId)), liveOwners: new Set(['current', 'remote', 'older', 'silent', 'closed']) };
    const projectAll = (items: SessionFeed[], space: typeof active | typeof other, spaces = scope.spaces) =>
      data.projectSpaceNotifications({ feeds: items, space, scope: { ...scope, spaces }, now, read: 'ready', errors: [] });
    expect(projectAll(feeds, active).rows.map(row => [row.sessionId, row.spaceName])).toEqual([['current', 'Work'], ['remote', 'Other project'], ['older', 'Third project']]);
    expect(projectAll(feeds, other).rows.map(row => row.sessionId)).toEqual(['remote', 'older', 'current']);
    expect(projectAll(feeds.filter(item => item !== current), active).rows.map(row => row.sessionId)).toEqual(['remote', 'older']);
    expect(projectAll(feeds, active, [active]).rows).toHaveLength(1);
    expect(projectAll(feeds, other, [other]).rows).toHaveLength(1);
  });

  it('sets the notification display name in the projection', () => {
    const source = feed('worker', decision()); source.owner.name = null; source.owner.cwd = '/fixture/project-name';
    const scope = { spaces: [active], panes: [pane('worker')], terminals: [terminal('worker')], liveOwners: new Set(['worker']) };
    const result = data.projectSpaceNotifications({ feeds: [source], space: active, scope, now, read: 'ready', errors: [], displayName: agentDisplayName });
    expect(result.rows[0]?.name).toBe('project-name');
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

function views(ownerLabels: Record<string, string> = {}, withIpc = false, withScroll: boolean | 'legacy' = true) {
  const ui = createUiModules();
  const viewport = { offset: 0, height: 500, visible: true };
  const scroll = { offset: () => ({ x: 0, y: viewport.offset }), viewport_size: () => ({ width: 300, height: viewport.height }), scroll_to_item: (index: number) => { viewport.offset = index * 64; }, release: () => true };
  const gpuiBase = { ...ui['gpui-base'], ScrollHandle: withScroll === 'legacy' ? { new: () => ({ scroll_to_item() {} }) } : withScroll ? { new: () => scroll } : {} };
  const tabs = new Map<string, string>();
  const other = { id: 'other', name: 'Other project', active: false, tabs: [{ id: 'other-tab' }] };
  const sessionFeeds = [feed('planner', { ...decision(40_000, 2), status: update }), feed('worker', decision(45_000))];
  for (const feed of sessionFeeds) {
    feed.updatedAt = Date.now();
    if (withIpc) feed.ipc = { address: `/fixture/${feed.sessionId}.sock`, capabilityFile: `/fixture/${feed.sessionId}.cap` };
  }
  const stack = { id: 'panel-body', active: 'reports', type: 'stack', children: [
    { id: 'reports', content: { mod: 'spider-reports' } }, { id: 'spider', content: { mod: 'spider-panel' } },
  ] };
  const panel = { id: 'panel', hidden: true, children: [stack] }, layout = { id: 'root', children: [panel] };
  const storage = new Map<string, unknown>(), calls: unknown[] = [], badges: (string | null)[] = [], ticks: { ms: number; tick: () => void }[] = [];
  const sources: { id: string; reads: number; closes: number }[] = [], requests = new Map<string, unknown>();
  let fail = false, snapshot = sessionFeeds, activeSpaceId = active.id;
  let checkIdentity = () => {};
  let config = { modId: 'spider-rail', feedRoot: '/fixture/feeds', cliPath: '/fixture/cli.mjs', nodePath: '/fixture/node', configPath: '/fixture/config.json', rail: true,
    labelContract: { labels: { ownerCore: 'spider.owner-core' }, kinds: { session: 'session' } } };
  const configFor = (id: string) => { config = { ...config, modId: id }; };
  const herdr = {
    setBadge: (value: string | null) => badges.push(value),
    props: () => config, shared: (key: string) => storage.get(key), setShared: (key: string, value: unknown) => { storage.set(key, value); calls.push(['shared', key, value]); },
    spaces: () => [active, other].map(space => ({ ...space, active: space.id === activeSpaceId })), panes: () => sessionFeeds.map(item => pane(item.sessionId, tabs.get(item.sessionId) ?? 't1')), window: () => ({ visible: viewport.visible }), terminals: () => sessionFeeds.map((item, index) => ({ ...terminal(item.sessionId, 'live', index === 0 ? ownerLabels : {}), pid: 100 + index })), layout: () => layout,
    theme: () => ({ foreground: '#ececed', muted: '#b4b4b5', dim: '#9e9ea0', hover: '#ffffff12', accent: '#d9d9db' }),
    run: (command: string, args: Record<string, string>) => { calls.push([command, args]);
      if (command === 'layout.select') stack.active = args.child!;
      if (command === 'layout.show') panel.hidden = false;
      if (command === 'layout.hide') panel.hidden = true;
    },
    hc: async (args: string[]) => {
      if (args.join(' ') !== 'server status --json') throw new Error('Unexpected identity query');
      checkIdentity();
      return { code: 0, stdout: JSON.stringify({ core: { id: 'core' } }) };
    },
    exec: async (command: string, args: string[]) => {
      const parsed = parsePanelIpcArgv([command, ...args]);
      if (!withIpc || !parsed || !['openStatus', 'openDecisions'].includes(parsed.request.op)) throw new Error('Unexpected IPC request');
      calls.push(['ipc', parsed.descriptor.sessionId, parsed.request]);
      return { code: 0, stdout: JSON.stringify({ ok: true, op: parsed.request.op }) };
    },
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
    const path = new URL(`../../assets/mods/${name === 'spider' ? 'spider-panel' : name}/main.js`, import.meta.url);
    const source = readFileSync(path, 'utf8').replace(/^(?:\/\* spider-look:[a-z0-9-]+ \*\/)*import .*;\s*$/gm, '').replace('export default class ', 'class ');
    const className = /class (\w+) extends View/.exec(source)![1];
    const api = { ...ui['gpui-kit'], ...gpuiBase, gpuiBase, ...data, ...herdr, ...paneService, herdr, italicName, identityPill, agentDisplayName, createFeedLoad, createFeedReader, FEED_REFRESH_MS: 5000, FEED_DISCONNECT_MS, panelIpcArgv, parseSessionIpcReply,
      projectNavigation, indexPaneNavigation, validatePaneSnapshot: indexPaneNavigation, describeOpenFailure, requestPaneService, createDecisionToasts,
      soundNotifications: () => [], observeNotificationSounds: () => undefined };
    const View = new Function('api', `const { ${Object.keys(api).join(', ')} } = api; ${source}; return ${className};`)(api);
    const view = initView(new View(), cx);
    const render = () => view.render(cx);
    const byId = (id: string) => elements(render()).find(node => node.styles.id?.[0] === id);
    return { view, render, byId, click(id: string) { byId(id).events.on_click({}, cx); } };
  };
  const drain = async () => { await new Promise<void>(resolve => setImmediate(resolve)); };
  return { load, cx, drain, storage, calls, badges, ticks, sources, requests, sessionFeeds, viewport, tabs,
    onIdentityCheck(fn: () => void) { checkIdentity = fn; }, setSpace(id: string) { activeSpaceId = id; },
    setFailed(value: boolean) { fail = value; }, setFeeds(value: SessionFeed[]) { snapshot = value; } };
}

it('replaces an old Sessions selection with Notifications and omits notice cards', async () => {
  const s = views(), panel = s.load('spider'); await s.drain();
  const owner = s.sessionFeeds[0]!;
  owner.notifications = [{ kind: 'intentional', urgency: 'attention', id: 'legacy', scope: 'session', runId: null,
    sessionId: owner.sessionId, ownerAddress: owner.owner.terminal.address, createdAt: Date.now(), title: 'Old notice', body: 'Old card',
    action: { kind: 'focus-owner', sessionId: owner.sessionId, address: owner.owner.terminal.address } }];
  await panel.view.reload(s.cx);
  s.storage.set('spider.dock-view/work', { view: 'sessions' });
  expect(panel.byId('notifications-header')).toBeDefined();
  expect(panel.byId('spider-sessions')).toBeUndefined();
  expect(textOf(panel.render())).not.toContain('Old card');
  expect(s.storage.get('spider.dock-view/work')).toEqual({ view: 'sessions' });
  await panel.view.close();
});

it('sets the app badge to sessions with open decisions in the current space', async () => {
  const s = views(), panel = s.load('spider'); await s.drain();
  expect(s.badges.at(-1)).toBe('2');
  s.storage.set('spider.notifications.dismissed', ['["decision","planner","d1"]']);
  s.tabs.set('worker', 'other-tab');
  s.ticks.find(timer => timer.ms === 2000)!.tick();
  expect(s.badges.at(-1)).toBe('1');
  s.sessionFeeds[0]!.needs!.openDecisions = 0;
  await panel.view.reload(s.cx);
  expect(s.badges.at(-1)).toBeNull();
  await panel.view.close();
});

it('filters Notifications by space and type without changing the dock', async () => {
  const s = views(), panel = s.load('spider'); await s.drain();
  const worker = s.sessionFeeds[1]!;
  worker.needs = { ...decision(45_000), status: { at: 55_000, headline: 'Other status' } };
  s.tabs.set('worker', 'other-tab'); await panel.view.reload(s.cx);
  const keys = () => elements(panel.byId('notifications-list')).flatMap(node => {
    const id = node.styles.id?.[0]; return typeof id === 'string' && id.startsWith('notification-[') ? [id] : [];
  });
  const current = ['notification-["status","planner",50000]', 'notification-["decision","planner","d1"]'];
  expect(keys()).toEqual(current);
  const scopeAll = panel.byId('notifications-all');
  expect(scopeAll.styles).toMatchObject({ role: ['button'], tab_index: [0], border: [1], border_color: ['#58585b'] });
  expect(scopeAll.styles.focus).toBeDefined();
  scopeAll.events.on_key_down({ keystroke: { key: 'enter' } }, s.cx);
  expect(keys()).toEqual([...current, 'notification-["status","worker",55000]', 'notification-["decision","worker","d1"]']);
  const status = panel.byId('notifications-type-status');
  status.events.on_key_down({ keystroke: { key: 'space' } }, s.cx);
  expect(keys()).toEqual(['notification-["status","planner",50000]', 'notification-["status","worker",55000]']);
  expect(status.styles.accessibility_label).toEqual(['Status updates']);
  expect(panel.byId('notifications-type-status').styles.accessibility_label).toEqual(['Status updates, selected']);
  panel.click('notifications-current');
  expect(keys()).toEqual(['notification-["status","planner",50000]']);
  panel.click('notifications-type-decisions');
  expect(keys()).toEqual(['notification-["decision","planner","d1"]']);
  panel.click('notifications-all');
  expect(keys()).toEqual(['notification-["decision","planner","d1"]', 'notification-["decision","worker","d1"]']);
  panel.click('notifications-type-all');
  expect(keys()).toHaveLength(4);
  expect(s.calls.filter(([op]: any) => op.startsWith('layout.'))).toEqual([]);
  expect(s.storage.get('spider.dock-view/work')).toEqual({ view: 'notifications', filter: 'all' });
  await panel.view.close();
});

it('reports stale feeds only within the chosen space scope', async ({ onTestFinished }) => {
  const s = views(), rail = s.load('spider-rail'), panel = s.load('spider');
  onTestFinished(async () => { await panel.view.close(); await rail.view.close(); });
  s.sessionFeeds[0]!.needs = { openDecisions: 0, waiting: false };
  s.sessionFeeds[1]!.updatedAt = Date.now() - 60_000;
  s.tabs.set('worker', 'other-tab');
  await s.drain(); await panel.view.reload(s.cx);
  expect(rail.byId('rail-all').styles.accessibility_label).toEqual(['Notifications: 0 items']);
  expect(textOf(panel.byId('notifications-list'))).toContain('No notifications.');
  panel.click('notifications-all');
  expect(textOf(panel.byId('notifications-list'))).toContain('Some notification feeds are stale.');
  panel.click('notifications-current');
  s.sessionFeeds[0]!.updatedAt = Date.now() - 60_000; await panel.view.reload(s.cx);
  expect(textOf(panel.byId('notifications-list'))).toContain('Some notification feeds are stale.');
});

it('keeps a no-space type choice transient and offers All spaces', async () => {
  const s = views(), panel = s.load('spider'); await s.drain(); s.setSpace('missing');
  expect(textOf(panel.byId('notifications-list'))).toContain('Select a space or choose All.');
  panel.click('notifications-type-decisions');
  expect(s.storage.has('spider.dock-view/missing')).toBe(false);
  panel.click('notifications-all');
  expect(textOf(panel.byId('notifications-list'))).toContain('is waiting on 2 decisions');
  await panel.view.close();
});

it('ignores outdated scope and type controls after the active space changes', async ({ onTestFinished }) => {
  const s = views(), panel = s.load('spider');
  onTestFinished(() => panel.view.close());
  await s.drain();
  const oldScope = panel.byId('notifications-all'), oldType = panel.byId('notifications-type-decisions');
  s.setSpace('other');
  oldScope.events.on_click({}, s.cx); oldType.events.on_click({}, s.cx);
  expect(panel.byId('notifications-current').styles.accessibility_label).toEqual(['Current space, selected']);
  expect(panel.byId('notifications-type-all').styles.accessibility_label).toEqual(['All types, selected']);
  expect(s.storage.has('spider.dock-view/work')).toBe(false);
  expect(s.storage.has('spider.dock-view/other')).toBe(false);
  panel.click('notifications-all'); panel.click('notifications-type-decisions');
  expect(s.storage.get('spider.dock-view/other')).toEqual({ view: 'notifications', filter: 'decisions' });
});

it('ignores an outdated type control after its scope or type changes', async ({ onTestFinished }) => {
  const s = views(), panel = s.load('spider');
  onTestFinished(() => panel.view.close());
  await s.drain();
  const oldType = panel.byId('notifications-type-decisions');
  panel.click('notifications-all'); oldType.events.on_click({}, s.cx);
  expect(s.storage.has('spider.dock-view/work')).toBe(false);
  const oldStatus = panel.byId('notifications-type-status');
  panel.click('notifications-type-decisions'); oldStatus.events.on_click({}, s.cx);
  expect(s.storage.get('spider.dock-view/work')).toEqual({ view: 'notifications', filter: 'decisions' });
});

it('returns the notification list to the top after either choice', async ({ onTestFinished }) => {
  const s = views(), panel = s.load('spider');
  onTestFinished(() => panel.view.close());
  await s.drain();
  s.viewport.offset = 128; panel.click('notifications-all');
  expect(s.viewport.offset).toBe(0);
  s.viewport.offset = 128; panel.click('notifications-type-status');
  expect(s.viewport.offset).toBe(0);
});

it('ignores a stale Clear callback after a choice changes', async () => {
  const s = views(), panel = s.load('spider'); await s.drain();
  const stale = panel.byId('notifications-clear');
  panel.click('notifications-type-status');
  stale.events.on_click({}, s.cx);
  expect(s.storage.has('spider.notifications.dismissed')).toBe(false);
  panel.click('notifications-clear');
  expect(s.storage.get('spider.notifications.dismissed')).toEqual(['["status","planner",50000]']);
  await panel.view.close();
});

it('clears only the displayed type and space, including offscreen rows', async () => {
  const s = views(), rail = s.load('spider-rail'), panel = s.load('spider'); await s.drain();
  s.tabs.set('worker', 'other-tab'); await panel.view.reload(s.cx);
  rail.click('rail-all'); panel.click('notifications-type-decisions');
  expect(textOf(panel.byId('notifications-clear'))).toEqual(['Clear this space']);
  s.viewport.height = 1;
  panel.click('notifications-clear');
  expect(s.storage.get('spider.notifications.dismissed')).toEqual(['["decision","planner","d1"]']);
  expect(textOf(rail.byId('rail-all-count'))).toEqual(['1']);
  panel.click('notifications-all');
  expect(textOf(panel.byId('notifications-clear'))).toEqual(['Clear all spaces']);
  panel.click('notifications-clear');
  expect(s.storage.get('spider.notifications.dismissed')).toEqual(['["decision","planner","d1"]', '["decision","worker","d1"]']);
  expect(s.sessionFeeds[0]!.needs!.status).toEqual(update);
  await panel.view.close(); await rail.view.close();
});

it('does not clear a row that arrived after the Clear control was drawn', async () => {
  const s = views(), panel = s.load('spider'); await s.drain();
  const clear = panel.byId('notifications-clear');
  s.sessionFeeds[0]!.needs!.status = { at: 59_000, headline: 'New status' };
  await panel.view.reload(s.cx);
  clear.events.on_click({}, s.cx);
  expect(panel.byId('notification-["status","planner",59000]')).toBeDefined();
  expect(s.storage.get('spider.notifications.dismissed')).not.toContain('["status","planner",59000]');
  await panel.view.close();
});

it('does not mark a status read after the space scope changes until it renders again', async () => {
  const s = views(), rail = s.load('spider-rail'), panel = s.load('spider'); await s.drain();
  s.sessionFeeds[1]!.needs = { openDecisions: 0, waiting: false, status: { at: 55_000, headline: 'Other status' } };
  s.tabs.set('worker', 'other-tab'); await panel.view.reload(s.cx);
  rail.click('rail-all'); panel.click('notifications-type-status'); panel.render();
  panel.click('notifications-all');
  s.ticks.find(timer => timer.ms === 2000)!.tick();
  expect(s.storage.has('spider.notifications.statusSeen')).toBe(false);
  s.viewport.height = 96; panel.render(); s.ticks.find(timer => timer.ms === 2000)!.tick();
  expect(s.storage.get('spider.notifications.statusSeen')).toEqual([['planner', 50_000]]);
  await panel.view.close(); await rail.view.close();
});

it('renders one bell with the current row count before the panel mounts', async () => {
  const s = views(), rail = s.load('spider-rail'); await s.drain();
  expect(s.sources).toEqual([{ id: 'spider-rail', reads: 1, closes: 0 }]);
  expect(s.requests.get('spider-rail')).toEqual({ ownerTerminals: ['planner', 'worker'], ownerPids: { planner: 100, worker: 101 } });
  const buttons = elements(rail.render()).filter(node => node.styles.role?.[0] === 'button');
  expect(buttons.map(button => button.styles.id[0])).toEqual(['rail-reports', 'rail-machines', 'rail-all']);
  for (const button of buttons) {
    expect(button.styles).toMatchObject({ w: [44], h: [40], tab_index: [0] });
    expect(button.styles.rounded).toBeUndefined();
    expect(elements(button).some(node => node.styles.size?.[0] === 15)).toBe(true);
  }
  expect(rail.byId('rail-divider')).toBeUndefined();
  expect(textOf(rail.byId('rail-all-count'))).toEqual(['3']);
  expect(rail.byId('rail-all').styles.accessibility_label).toEqual(['Notifications: 3 items']);
  rail.click('rail-all'); expect(rail.byId('rail-all-pressed')).toBeDefined();
  s.setFailed(true); s.ticks[0]!.tick(); await s.drain();
  expect(textOf(rail.byId('rail-all-count'))).toEqual(['?']);
  expect(rail.byId('rail-all').styles.tooltip[0]).toContain('unavailable');
  await rail.view.close(); expect(s.ticks).toHaveLength(0); expect(s.sources[0]?.closes).toBe(1);
});

it('shows only each active space’s own row count on its rail', async () => {
  const s = views(), rail = s.load('spider-rail'); await s.drain();
  s.tabs.set('worker', 'other-tab');
  expect(textOf(rail.byId('rail-all-count'))).toEqual(['2']);
  s.setSpace('other'); expect(textOf(rail.byId('rail-all-count'))).toEqual(['1']);
  await rail.view.close();
});

it('renders one Notifications view with the live filter, separate from Sessions', async () => {
  const s = views(), panel = s.load('spider'); await s.drain();
  s.storage.set('spider.dock-view/work', { view: 'notifications', filter: 'all' });
  expect(textOf(panel.byId('notifications-header'))).toContain('Notifications');
  expect(panel.byId('notifications-header')?.styles).toMatchObject({ border_b: [1], border_color: ['#58585b'] });
  const list = panel.byId('notifications-list');
  expect(list.items).toHaveLength(3);
  for (const row of list.items) expect(row.styles).toMatchObject({ border_b: [1], border_color: ['#58585bb3'] });
  expect(elements(list).flatMap(node => node.styles.accessibility_label ?? []).filter(label => label !== 'Dismiss')).toEqual([
    'planner posted a status update, unread', 'worker is waiting on 1 decision', 'planner is waiting on 2 decisions',
  ]);
  expect(panel.byId('spider-sessions')).toBeUndefined();
  s.storage.set('spider.dock-view/work', { view: 'notifications', filter: 'decisions' });
  expect(textOf(panel.byId('notifications-header'))).toContain('Notifications');
  expect(textOf(panel.byId('notifications-list'))).not.toContain('The build is ready');
  s.storage.set('spider.dock-view/work', { view: 'notifications', filter: 'status' });
  expect(textOf(panel.byId('notifications-header'))).toContain('Notifications');
  expect(textOf(panel.byId('notifications-list'))).toContain('The build is ready');
  expect(textOf(panel.byId('notifications-list'))).not.toContain('Choose a plan');
  panel.click('panel-close'); expect(s.calls.at(-1)).toEqual(['layout.hide', { id: 'panel' }]);
  s.storage.set('spider.dock-view/work', { view: 'sessions' });
  expect(panel.byId('spider-sessions')).toBeUndefined();
  expect(panel.byId('notifications-header')).toBeDefined();
  await panel.view.close();
});

it('shows only the existing notification fields and space name for another project', async () => {
  const s = views({}, true), panel = s.load('spider'); await s.drain();
  const worker = s.sessionFeeds[1]!;
  worker.owner.name = 'Reviewer'; worker.owner.cwd = '/private/project-secret';
  worker.status.message = 'secret message body';
  if (!worker.ledger.ready) throw new Error('Expected a ready ledger');
  worker.ledger.rows = [{ sessionId: worker.sessionId, id: 'secret', state: 'Next', goal: 'secret ledger goal', next: 'secret ledger next', latest: 'secret ledger detail' }];
  worker.needs = { openDecisions: 0, waiting: false, status: { at: Date.now() - 60_000, headline: 'Ready for review' } };
  s.tabs.set('worker', 'other-tab'); await panel.view.reload(s.cx);
  s.storage.set('spider.dock-view/work', { view: 'notifications', filter: 'status' });
  panel.click('notifications-all');
  const row = panel.byId(`notification-[\"status\",\"worker\",${worker.needs.status!.at}]`);
  const text = textOf(row);
  expect(text).toEqual(expect.arrayContaining(['Reviewer', 'posted a status update', 'Ready for review', 'Other project', '1m ago']));
  expect(textOf(panel.byId('notification-["status","planner",50000]'))).not.toContain('Work');
  expect(JSON.stringify(row)).not.toMatch(/project-secret|secret message|secret ledger/);
  const headline = elements(row).find(node => node.styles.tooltip?.[0] === 'Reviewer posted a status update');
  expect(headline?.items[1]?.styles.font_semibold).toEqual([]);
  s.storage.set('spider.notifications.statusSeen', [['worker', worker.needs.status!.at]]);
  const read = panel.byId(`notification-[\"status\",\"worker\",${worker.needs.status!.at}]`);
  const readHeadline = elements(read).find(node => node.styles.tooltip?.[0] === 'Reviewer posted a status update');
  expect(readHeadline?.items[1]?.styles.font_semibold).toBeUndefined();
  await panel.view.close();
});

it('renders the projected fallback name when an agent has no name', async () => {
  const s = views(), panel = s.load('spider'); await s.drain();
  s.sessionFeeds[1]!.owner.name = null; s.sessionFeeds[1]!.owner.cwd = '/private/project-name';
  await panel.view.reload(s.cx);
  s.storage.set('spider.dock-view/work', { view: 'notifications', filter: 'decisions' });
  const row = panel.byId('notification-["decision","worker","d1"]');
  expect(JSON.stringify(row)).toContain('project-name');
  expect(JSON.stringify(row)).not.toContain('/private/');
  await panel.view.close();
});

it('marks only rendered, on-screen status rows as read across spaces', async () => {
  const s = views(), rail = s.load('spider-rail'), panel = s.load('spider'); await s.drain();
  s.sessionFeeds[1]!.needs = { openDecisions: 0, waiting: false, status: { at: 55_000, headline: 'Other report' } };
  s.tabs.set('worker', 'other-tab'); await panel.view.reload(s.cx);
  rail.click('rail-all'); panel.click('notifications-all'); panel.click('notifications-type-status');
  s.viewport.height = 96; // One full row and part of the next row.
  const tick = () => s.ticks.find(timer => timer.ms === 2000)!.tick();
  tick(); expect(s.storage.has('spider.notifications.statusSeen')).toBe(false);
  panel.render();
  s.viewport.visible = false; tick(); expect(s.storage.has('spider.notifications.statusSeen')).toBe(false);
  s.viewport.visible = true; tick();
  expect(s.storage.get('spider.notifications.statusSeen')).toEqual([['planner', 50_000]]);
  s.viewport.offset = 64; tick();
  expect(s.storage.get('spider.notifications.statusSeen')).toEqual([['planner', 50_000], ['worker', 55_000]]);
  await panel.view.close(); await rail.view.close();
});

it('marks visible statuses read under All with no selected space', async ({ onTestFinished }) => {
  const s = views(), rail = s.load('spider-rail'), panel = s.load('spider');
  onTestFinished(async () => { await panel.view.close(); await rail.view.close(); });
  await s.drain(); rail.click('rail-all'); s.setSpace('missing');
  panel.click('notifications-all'); panel.click('notifications-type-status'); panel.render();
  s.ticks.find(timer => timer.ms === 2000)!.tick();
  expect(s.storage.get('spider.notifications.statusSeen')).toEqual([['planner', 50_000]]);
});

it('shows notifications instead of a saved Machines view without a rail', async ({ onTestFinished }) => {
  const s = views(), panel = s.load('spider');
  onTestFinished(() => panel.view.close());
  await s.drain();
  panel.view.config.rail = false;
  s.storage.set('spider.dock-view/work', { view: 'machines' });
  expect(panel.byId('notifications-header')).toBeDefined();
  expect(panel.byId('machines-header')).toBeUndefined();
  expect(textOf(panel.byId('notifications-list'))).toContain('The build is ready');
});

it.each([false, 'legacy'] as const)('does not mark statuses seen without viewport bounds (%s)', async mode => {
  const s = views({}, false, mode), rail = s.load('spider-rail'), panel = s.load('spider'); await s.drain();
  rail.click('rail-all'); panel.click('notifications-type-status'); panel.render();
  s.ticks.find(timer => timer.ms === 2000)!.tick();
  expect(s.storage.has('spider.notifications.statusSeen')).toBe(false);
  await panel.view.close(); await rail.view.close();
});

it('opens and dismisses a notification in another space', async () => {
  const s = views({}, true), panel = s.load('spider'); await s.drain();
  s.tabs.set('worker', 'other-tab');
  await panel.view.reload(s.cx);
  s.storage.set('spider.dock-view/work', { view: 'notifications', filter: 'all' });
  panel.click('notifications-all');
  const key = '[\"decision\",\"worker\",\"d1\"]';
  const body = panel.byId(`notification-body-${key}`);
  expect(body?.events.on_click).toBeTypeOf('function');
  body.events.on_click({}, s.cx); await s.drain();
  expect(s.calls.slice(0, 2)).toEqual([['pane.focus', { terminal: 'worker' }], ['ipc', 'worker', { op: 'openDecisions', generation: 'g' }]]);
  panel.click(`dismiss-notification-${key}`);
  expect(panel.byId(`notification-${key}`)).toBeUndefined();
  await panel.view.close();
});

it('renders agent pills and emphasizes unread actions', async () => {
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
    expect(badge?.styles).toMatchObject({ bg: [background], px: [8], font_semibold: [] });
    expect(badge?.items[0]).toMatchObject({ richHtml: `<i>${name}</i>`, styles: { text_color: [color] } });
    expect(suffix?.items).toEqual([action]);
    expect(suffix?.styles.bg).toBeUndefined();
    expect(suffix?.styles.font_semibold).toEqual(action === 'posted a status update' ? [] : undefined);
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
  expect(textOf(panel.byId('notifications-list'))).toContain('No notifications.');
  s.setFailed(true); await panel.view.reload(s.cx);
  expect(textOf(panel.byId('notifications-list'))).not.toContain('No notifications.');
  expect(textOf(panel.byId('notifications-list'))).toContain('Notifications are unavailable.');
  const problem = panel.byId('problem-0');
  expect(textOf(problem)).toContain("Spider couldn't read the session feeds.");
  expect(problem.styles.tooltip).toEqual(['Reader failed']);
  await panel.view.close();
});

it('insets the problem group above the notification controls', async ({ onTestFinished }) => {
  const s = views(), panel = s.load('spider');
  onTestFinished(() => panel.view.close());
  await s.drain();
  panel.view.unavailable('Notification action', 'Owner unavailable', s.cx);
  expect(panel.byId('spider-problems').styles).toMatchObject({ flex_none: [], px: [9], pt: [11], pb: [12] });
});

it('marks a status timestamp seen only while the dock shows status rows', async () => {
  const s = views(), rail = s.load('spider-rail'), panel = s.load('spider'); await s.drain();
  const tick = () => s.ticks.find(timer => timer.ms === 2000)!.tick();
  const key = 'spider.notifications.statusSeen';
  rail.click('rail-all'); panel.click('notifications-type-decisions'); tick();
  expect(s.storage.has(key)).toBe(false);
  panel.click('notifications-type-status'); panel.render(); tick();
  expect(s.storage.get(key)).toEqual([['planner', 50_000]]);
  const next = feed('planner', { openDecisions: 0, waiting: false, status: { ...update, at: 55_000 } });
  next.updatedAt = Date.now(); s.setFeeds([next]); await panel.view.reload(s.cx);
  rail.click('rail-all'); panel.render(); tick();
  expect(s.storage.get(key)).toEqual([['planner', 50_000]]);
  rail.click('rail-all'); panel.click('notifications-type-all'); panel.render(); tick();
  expect(s.storage.get(key)).toEqual([['planner', 55_000]]);
  await panel.view.close(); await rail.view.close();
});

const dock = 'spider.dock-view/work';
const dismissed = 'spider.notifications.dismissed';
const statusKey = '["status","planner",50000]';
const decisionKey = '["decision","planner","d1"]';

it('dismisses one row without opening it and drops it from the rail count', async () => {
  const s = views({}, true), rail = s.load('spider-rail'), panel = s.load('spider'); await s.drain();
  s.storage.set(dock, { view: 'notifications', filter: 'all' });
  const close = panel.byId(`dismiss-notification-${statusKey}`);
  expect(close?.styles.tooltip).toEqual(['Dismiss']);
  close.events.on_key_down({ keystroke: { key: 'space' } }, s.cx);
  await s.drain();
  expect(s.storage.get(dismissed)).toEqual([statusKey]);
  expect(panel.byId(`notification-${statusKey}`)).toBeUndefined();
  expect(textOf(rail.byId('rail-all-count'))).toEqual(['2']);
  expect(s.calls.filter(([op]: any) => op === 'pane.focus' || op === 'ipc')).toEqual([]);
  expect(s.sessionFeeds[0]!.needs?.status).toEqual(update);
  await panel.view.close(); await rail.view.close();
});

it('clears the displayed filter across spaces and leaves open decisions intact', async () => {
  const s = views(), rail = s.load('spider-rail'), panel = s.load('spider'); await s.drain();
  s.tabs.set('worker', 'other-tab'); await panel.view.reload(s.cx);
  s.storage.set(dock, { view: 'notifications', filter: 'decisions' });
  panel.click('notifications-all');
  const header = panel.byId('notifications-header');
  expect(header.items.map((item: any) => item.styles.id?.[0]).slice(-2)).toEqual(['notifications-clear', 'panel-close']);
  const clear = panel.byId('notifications-clear');
  expect(textOf(clear)).toContain('Clear all spaces');
  expect(clear.styles.tooltip).toEqual(['Clear all spaces']);
  expect(clear.styles.accessibility_label).toEqual(['Clear all spaces']);
  panel.click('notifications-clear');
  expect(s.storage.get(dismissed)).toEqual([decisionKey, '["decision","worker","d1"]']);
  expect(textOf(panel.byId('notifications-list'))).toContain('No open decisions.');
  expect(textOf(rail.byId('rail-all-count'))).toEqual(['1']);
  expect(s.sessionFeeds.map(source => source.needs?.openDecisions)).toEqual([2, 1]);
  await panel.view.close(); await rail.view.close();
});

it('keeps only the latest 512 dismissals and shows new occurrences after remount', async () => {
  const s = views(), panel = s.load('spider'); await s.drain();
  s.storage.set(dock, { view: 'notifications', filter: 'all' });
  s.storage.set(dismissed, Array.from({ length: 512 }, (_, index) => `["status","other",${index}]`));
  const clear = panel.byId('notifications-clear');
  expect(clear?.events.on_click).toBeTypeOf('function');
  clear.events.on_click({}, s.cx);
  const stored = s.storage.get(dismissed) as string[];
  expect(stored).toHaveLength(512);
  expect(stored[0]).toBe('["status","other",3]');
  expect(stored.slice(-3)).toEqual([statusKey, '["decision","worker","d1"]', decisionKey]);
  await panel.view.close();

  const remounted = s.load('spider'); await s.drain();
  expect(textOf(remounted.byId('notifications-list'))).toContain('No notifications.');
  const replacement = feed('planner', { ...decision(51_000, 3), decision: { id: 'd2', at: 51_000, preview: 'A new choice' }, status: { at: 52_000, headline: 'A newer report' } });
  replacement.updatedAt = Date.now();
  s.setFeeds([replacement, s.sessionFeeds[1]!]); await remounted.view.reload(s.cx);
  expect(textOf(remounted.byId('notifications-list'))).toEqual(expect.arrayContaining(['A new choice', 'A newer report']));
  expect(remounted.byId('notification-["decision","worker","d1"]')).toBeUndefined();
  await remounted.view.close();
});

it.each([
  { key: statusKey, event: 'on_click', input: {}, op: 'openStatus' },
  { key: decisionKey, event: 'on_key_down', input: { keystroke: { key: 'enter' } }, op: 'openDecisions' },
  { key: decisionKey, event: 'on_key_down', input: { key: 'space' }, op: 'openDecisions' },
])('focuses the owner terminal before $op via $event $input', async ({ key, event, input, op }) => {
  const s = views({}, true), panel = s.load('spider'); await s.drain();
  s.storage.set(dock, { view: 'notifications', filter: 'all' });
  const body = panel.byId(`notification-body-${key}`);
  expect(body?.events[event]).toBeTypeOf('function');
  body.events[event](input, s.cx);
  await s.drain();
  expect(s.calls.slice(0, 2)).toEqual([['pane.focus', { terminal: 'planner' }], ['ipc', 'planner', { op, generation: 'g' }]]);
  expect(s.storage.get('spider.notifications.statusSeen')).toEqual(op === 'openStatus' ? [['planner', 50_000]] : undefined);
  expect(panel.byId(`notification-${key}`)).toBeDefined();
  expect(s.storage.has(dismissed)).toBe(false);
  await panel.view.close();
});

it.each(['before reload', 'during the identity check'])('does not focus or open when the generation changes %s', async when => {
  const s = views({}, true), panel = s.load('spider'); await s.drain();
  s.storage.set(dock, { view: 'notifications', filter: 'all' });
  const body = panel.byId(`notification-body-${statusKey}`);
  expect(body?.events.on_click).toBeTypeOf('function');
  const replace = () => {
    const [old, worker] = s.sessionFeeds as [SessionFeed, SessionFeed];
    const generation = 'replacement' as SessionFeed['generation'];
    s.setFeeds([{ ...old, generation, owner: { ...old.owner, generation } }, worker]);
  };
  if (when === 'before reload') replace();
  else s.onIdentityCheck(replace);
  body.events.on_click({}, s.cx);
  await s.drain();
  expect(s.calls).toEqual([]);
  await panel.view.close();
});

it('leaves a row without an owner endpoint dismissible but not openable', async () => {
  const s = views(), panel = s.load('spider'); await s.drain();
  s.storage.set(dock, { view: 'notifications', filter: 'all' });
  const body = panel.byId(`notification-body-${statusKey}`);
  expect(body?.styles.tooltip).toEqual(['Owner unavailable']);
  expect(body.events.on_click).toBeUndefined();
  expect(body.styles.tab_index).toBeUndefined();
  panel.click(`dismiss-notification-${statusKey}`);
  expect(panel.byId(`notification-${statusKey}`)).toBeUndefined();
  await panel.view.close();
});
