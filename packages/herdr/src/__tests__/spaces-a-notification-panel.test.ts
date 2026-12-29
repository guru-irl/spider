// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createUiModules } from './strict-mod-api.mjs';
import { runPanelScene } from './acceptance/i.js';
import { HerdrLabelContract, type IntentionalNotification, type SessionFeed } from '../contracts.js';
import { indexPaneNavigation, projectNavigation } from '../../assets/shared/navigation.js';
import * as children from '../../assets/agents/children.js';
import { projectPanePresentations } from '../../assets/shared/presentations.js';
import { describeOpenFailure } from '../../assets/shared/open-failure.js';
import { italicName } from '../../assets/shared/italic.js';
import { identityPill } from '../../assets/shared/look.js';
import { agentDisplayName, createFeedLoad, createFeedReader as createSharedFeedReader, FEED_DISCONNECT_MS, FEED_REFRESH_MS, panelIpcArgv, parseSessionIpcReply, requestPaneService } from '../../assets/shared/feed.js';
import { createSnapshots } from '../feed/reader.js';
import { runHerdrCli } from '../setup/cli.js';
import * as data from '../../assets/mods/spider-panel/data.js';
import * as sound from '../../assets/mods/spider-panel/sound.js';
import * as paneServiceState from '../../assets/shared/pane-service-state.js';

const now = Date.UTC(2026, 10, 15, 12), day = 86400000;
function feed(session: string, space = 'space-a'): SessionFeed {
  const sessionId = session as SessionFeed['sessionId'], generation = 'g' as SessionFeed['generation'];
  return { version: 2, sessionId, generation, revision: 1, updatedAt: now, lifecycle: 'live',
    owner: { sessionId, generation, terminal: { coreId: 'core' as never, terminalId: session as never, address: session as never, socket: '/fixture/socket', sessionNamespace: 'fixture' }, cwd: '/fixture', sessionFile: null, name: session },
    placement: { spaceId: space as never, spaceName: space, spaceOrder: 0, tabId: null }, status: { native: 'idle', effective: 'idle', message: null },
    runs: { rows: [], total: 0, truncated: false }, ledger: { ready: true, active: 0, paused: 0, ended: 0, due: 0, review: 0, total: 0, staleReport: false, rows: [], truncated: false }, triggers: [],
    pace: { scope: 'shared', used: null, budget: null, projected: null, remaining: null, periodStart: null, periodEnd: null, updatedAt: null, unavailableReason: null },
    approvals: [], notifications: [], ipc: { address: '/fixture/ipc', capabilityFile: '/fixture/cap' }, errors: [] };
}
function notice(source: SessionFeed, id: string, urgency: IntentionalNotification['urgency'], createdAt = now): IntentionalNotification {
  return { id, createdAt, title: 'Owner', body: 'Choose a fix', kind: 'intentional', scope: 'session', sessionId: source.sessionId,
    ownerAddress: source.owner.terminal.address, urgency, runId: null, action: { kind: 'focus-owner', sessionId: source.sessionId, address: source.owner.terminal.address } };
}

it('recognizes only visible layout nodes and active stack children', () => {
  const root = { id: 'root', type: 'row', children: [{ id: 'panel', type: 'column', children: [{ type: 'stack', active: 'spider', children: [
    { id: 'files', type: 'block', content: { mod: 'files' } }, { id: 'spider', type: 'block', content: { mod: 'spider-panel' } },
  ] }] }] };
  expect(data.panelIsShown(root, 'spider-panel')).toBe(true);
  root.children[0].children[0].active = 'files'; expect(data.panelIsShown(root, 'spider-panel')).toBe(false);
  root.children[0].children[0].active = 'spider'; (root.children[0] as any).hidden = true; expect(data.panelIsShown(root, 'spider-panel')).toBe(false);
  expect(data.panelIsShown(null, 'spider-panel')).toBe(false);
});

function panelHost(options: { checking?: boolean; hidden?: boolean; parked?: boolean; configured?: boolean; storage?: Map<string, unknown>; panelSource?: string; navigation?: typeof projectNavigation; paneService?: typeof requestPaneService; hc?: (args: string[]) => Promise<{ code: number; stdout: string }> } = {}) {
  const source = feed('owner'); source.updatedAt = Date.now(); source.notifications = [notice(source, 'notice-1', 'attention', Date.now())];
  const state: any = { feeds: [source], liveOwners: new Set(['owner']), spaces: [{ id: 'space-a', name: 'Work', index: 1, machine: null, active: true, tabs: [{ id: 'tab-a', name: 'Tab', active: true }] }], terms: [{ address: 'owner', parent: null, labels: {}, state: 'live', status: 'working' }],
    agents: options.parked ? [] : [{ address: 'owner', pane: 'pane-owner', space: 'space-a', tab: 'tab-a', title: 'Pi', program: { name: 'pi' }, status: 'working' }],
    panes: options.parked ? [] : [{ pane: 'pane-owner', terminal: 'owner', tab: 'tab-a' }], failRead: false, reply: null, layout: { id: 'panel', hidden: options.hidden ?? false, content: { mod: 'spider-panel' } } };
  const modules = createUiModules(), kit = modules['gpui-kit'], base = modules['gpui-base'], calls: any[] = [], tasks: any[] = [], timers: any[] = [];
  const storage = options.storage ?? new Map<string, unknown>();
  const config: any = { modId: 'spider-panel', feedRoot: '/fixture/feed', nodePath: '/fixture/node', cliPath: '/fixture/cli.mjs', configPath: '/fixture/config.json', labelContract: HerdrLabelContract, retention: { completedRows: 50, completedHours: 24 }, ...(options.configured ? { paneServiceConfigured: true } : {}) };
  const cx: any = { notify() {}, stop_propagation() {}, focus_handle: () => ({ focus() {} }), timer: { every(ms: number, fn: Function) { const timer = { ms, fn, cancelled: false, cancel() { this.cancelled = true; } }; timers.push(timer); return timer; } },
    spawn(fn: Function) { const task: any = Promise.resolve().then(() => fn(cx)); task.cancel = () => {}; task.catch(() => {}); tasks.push(task); return task; } };
  const herdr: any = { props: () => config, checking: options.checking ? () => true : undefined,
    theme: () => ({ foreground: '#eee', dim: '#aaa', muted: '#aaa', hover: '#ffffff12', ansi1: '#ff6b6b', blocked: '#f2c063' }),
    spaces: () => state.spaces,
    agents: () => state.agents, terminals: () => state.terms, panes: () => state.panes, machines: () => [{ name: null, layout: 'ready' }], focused: () => ({ space: 'space-a', tab: 'tab-a', pane: 'pane-owner' }),
    layout: () => state.layout, shared: (key: string) => storage.get(key), setShared: (key: string, value: unknown) => { storage.set(key, value); calls.push(['setShared', key, value]); },
    setBadge: (value: string | null) => calls.push(['badge', value]), playSound: (value: string) => { calls.push(['playSound', value]); if (state.failSound) throw new Error('device unavailable'); }, run: (name: string, args: unknown) => calls.push(['run', name, args]),
    hc: options.hc ?? (async (args: string[]) => { calls.push(['hc', args]); return { code: 0, stdout: JSON.stringify(args[0] === 'server' ? { core: { id: 'core' } } : { machines: [] }) }; }),
    watchFolder: () => { let finish!: (paths: string[]) => void; const promise: any = new Promise(resolve => { finish = resolve; }); promise.cancel = () => { calls.push(['cancelWatch']); finish([]); }; state.watch = promise; calls.push(['watch']); return promise; },
    nextCommand: () => new Promise(resolve => { state.command = resolve; }),
    exec: async (command: string, args: string[], options?: { timeout?: number }) => { if (args[1] === 'machines') { calls.push(['machineExec', command, args, options]); return state.machineReply(); } calls.push(['exec', command, args]); if (args[1] === 'memory') return state.memoryReply(args.slice(2)); if (args.includes('panes')) return { code: 0, stdout: JSON.stringify({ version: 1, kind: 'outcome', outcome: { status: 'complete', reason: 'presented', presentation: null } }) }; const request = JSON.parse(args[args.indexOf('--request') + 1]);
      return state.reply ? state.reply(request) : { code: 0, stdout: JSON.stringify({ ok: true, op: request.op, ...(request.op === 'openSession' ? { terminal: 'owner' } : { viewer: 'viewer' }) }) }; },
  };
  const createFeedReader = () => ({ read: async () => { calls.push(['read']); if (state.readGate) await state.readGate; if (state.failRead) throw new Error('offline');
    for (const feed of state.feeds) for (const notice of feed.notifications) feed.updatedAt = Math.max(feed.updatedAt, notice.createdAt);
    return { feeds: structuredClone(state.feeds), liveOwners: new Set(state.liveOwners), errors: structuredClone(state.snapshotErrors ?? []) }; }, close: async () => { calls.push(['closeReader']); } });
  const api = { ...kit, ...base, ...data, ...sound, ...herdr, ...paneServiceState, gpuiBase: base, herdr, agentDisplayName, createFeedLoad, createFeedReader, projectNavigation: options.navigation ?? projectNavigation, indexPaneNavigation, validatePaneSnapshot: indexPaneNavigation, describeOpenFailure, italicName, identityPill, FEED_DISCONNECT_MS, FEED_REFRESH_MS, panelIpcArgv, parseSessionIpcReply, requestPaneService: options.paneService ?? requestPaneService };
  const text = (options.panelSource ?? readFileSync(resolve('packages/herdr/assets/mods/spider-panel/main.js'), 'utf8')).replace(/^(?:\/\* spider-look:[a-z0-9-]+ \*\/)*import .*;\s*$/gm, '').replace('export default class SpiderPanel', 'class SpiderPanel');
  const Panel = new Function('api', `const { ${Object.keys(api).join(', ')} } = api; ${text}; return SpiderPanel;`)(api);
  const view = new Panel(); view.init({}, cx);
  const drain = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); await Promise.all(tasks.filter(task => task !== view.watchTask && task !== view.commandTask && task !== view.refreshTask)); };
  return { view, cx, state, calls, tasks, timers, storage, herdr, config, ready: tasks[0] ?? Promise.resolve(), drain };
}
function flatten(root: any): any[] { return root && typeof root === 'object' ? [root, ...(root.items ?? []).flatMap(flatten)] : []; }
function byId(root: any, id: string): any { return flatten(root).find(item => item.styles?.id?.[0] === id); }

it.for([true, false])('opens a remote decision only for the verified machine core (%s)', async (matches, { onTestFinished }) => {
  const h = panelHost({ hc: async (args: string[]) => ({ code: 0, stdout: JSON.stringify(args[0] === 'server'
    ? { core: { id: 'local-core' } } : { machines: [{ name: 'box.invalid', id: matches ? 'remote-core' : 'replacement', state: 'connected' }] }) }) });
  onTestFinished(async () => { await h.drain(); await h.view.close(); });
  const source = h.state.feeds[0] as SessionFeed;
  source.owner.terminal = { ...source.owner.terminal, coreId: 'remote-core' as never, terminalId: 'term' as never, address: 'box.invalid/term' as never };
  source.needs = { openDecisions: 1, waiting: true, decision: { id: 'D1', at: Date.now(), preview: 'Choose' } };
  h.state.terms = [{ address: 'box.invalid/term', state: 'live', labels: { 'spider.session': 'owner', 'spider.owner-core': 'remote-core', 'spider.owner-terminal': 'term' } }];
  h.state.panes = [{ pane: 'remote-pane', terminal: 'box.invalid/term', tab: 'tab-a' }];
  await h.ready; await h.drain();
  const body = byId(h.view.render(h.cx), 'notification-body-["decision","owner","D1"]');
  expect(body?.events.on_click).toBeTypeOf('function');
  body.events.on_click({}, h.cx); await h.drain();
  expect(h.calls.filter((call: any[]) => call[0] === 'run' && call[1] === 'pane.focus'))
    .toEqual(matches ? [['run', 'pane.focus', { terminal: 'box.invalid/term' }]] : []);
  expect(h.calls.filter((call: any[]) => call[0] === 'exec').some((call: any[]) => call[2]?.[1] === 'ipc')).toBe(matches);
});

it('keeps Agents, Notifications and Machines healthy with ten old and seven current feeds', async ({ onTestFinished }) => {
  const root = mkdtempSync(resolve('.spider/scratch/mixed-feeds-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const at = Date.now(), current: SessionFeed[] = [];
  for (let i = 0; i < 17; i++) {
    const id = `${i < 10 ? 'old' : 'live'}-${i}`, value = feed(id);
    value.updatedAt = i < 10 ? at - 12 * day : at;
    if (i >= 10) {
      value.needs = { openDecisions: 1, waiting: true, decision: { id: 'D1', at, preview: `Decision ${id}` }, status: { at, headline: `Status ${id}` } };
      value.runs = { rows: [{ id: `run-${i}` as never, ownerSessionId: value.sessionId, name: `Worker ${i}`, status: 'running', childMode: 'rpc', canSteer: true, startedAt: at, finishedAt: null, viewer: null, result: null }], total: 1, truncated: false };
      current.push(value);
    }
    const directory = join(root, 'sessions', id); mkdirSync(directory, { recursive: true, mode: 0o700 });
    const { ledger: _ledger, ...legacy } = value;
    writeFileSync(join(directory, 'session.json'), JSON.stringify(i < 10 ? { ...legacy, version: 1, todos: { rows: [], total: 0, truncated: false } } : value), { mode: 0o600 });
  }
  const snapshot = await createSnapshots(root)({});
  const agentReader = createSharedFeedReader({ nodePath: '/fixture/node', cliPath: '/fixture/cli.mjs', feedRoot: root }, {
    timer: { every: () => ({ cancel() {} }) },
    exec: async () => ({ code: 0, stdout: JSON.stringify({ version: 1, port: 32000, pid: 1, token: 'a'.repeat(64) }), stderr: '' }),
    fetch: async () => ({ ok: true, json: async () => structuredClone(snapshot) }),
  });
  onTestFinished(() => agentReader.close());
  const agents = await agentReader.read();
  expect(agents.errors).toEqual([]);
  expect(agents.feeds).toHaveLength(17);
  for (const original of current) expect(agents.feeds.find(row => row.sessionId === original.sessionId)).toEqual(original);

  const h = panelHost(); onTestFinished(async () => { await h.view.close(); });
  h.state.feeds = agents.feeds; h.state.snapshotErrors = agents.errors;
  h.state.liveOwners = new Set(current.map(row => row.sessionId));
  h.state.terms = current.map(row => ({ address: row.owner.terminal.address, state: 'live', labels: {} }));
  h.state.panes = current.map(row => ({ pane: `pane-${row.sessionId}`, terminal: row.owner.terminal.address, tab: 'tab-a' }));
  h.state.machineReply = async () => {
    let stdout = '', stderr = '';
    const code = await runHerdrCli(['machines', '--json'], {
      request: async () => { throw new Error('unexpected request'); }, setupParts: async () => { throw new Error('unexpected setup'); }, doctorParts: async () => { throw new Error('unexpected doctor'); },
      stdout: text => { stdout += text; }, stderr: text => { stderr += text; },
      machines: { runHc: async () => JSON.stringify({ machines: [] }), sshConfig: async () => '', listeners: async () => () => false,
        localHerdrVersion: async () => null, readRoamConfig: async () => null, readRecordedReleases: async () => null,
        macBuild: async () => null, localName: () => 'local.invalid', now: () => at },
    });
    return { code, stdout, stderr };
  };
  await h.ready; await h.drain();
  expect(h.view.errors).toEqual([]);
  for (const original of current) expect(byId(h.view.render(h.cx), `notification-[\"decision\",\"${original.sessionId}\",\"D1\"]`)).toBeDefined();
  expect(h.view.notifications(h.state.spaces[0], at).rows).toHaveLength(14);
  h.config.rail = true; h.storage.set('spider.dock-view/space-a', { view: 'notifications', filter: 'all' });
  expect(byId(h.view.render(h.cx), 'notifications-list')).toBeDefined();
  const text = (node: any): string => typeof node === 'string' ? node : (node?.items ?? []).map(text).join(' ');
  expect(text(h.view.render(h.cx))).not.toContain('Notifications are unavailable');
  h.storage.set('spider.dock-view/space-a', { view: 'machines' });
  h.view.render(h.cx); await h.drain();
  const machines = h.view.render(h.cx);
  expect(byId(machines, 'machines-error')).toBeUndefined();
  expect(text(byId(machines, 'machine-0'))).toContain('local.invalid');
});

it('follows verified decisions when the active space changes', async () => {
  const h = panelHost(), b = feed('other'); b.updatedAt = Date.now();
  for (const source of [h.state.feeds[0], b]) source.needs = { openDecisions: 1, waiting: true, decision: { id: 'D1', at: Date.now(), preview: 'Choose' } };
  h.state.feeds.push(b); h.state.liveOwners.add('other');
  h.state.spaces.push({ id: 'space-b', name: 'Other', active: false, tabs: [{ id: 'tab-b' }] });
  h.state.panes.push({ pane: 'pane-b', terminal: 'other', tab: 'tab-b' });
  h.state.terms.push({ address: 'other', state: 'live', labels: {} });
  try {
    await h.ready; await h.drain();
    let root = h.view.render(h.cx);
    expect(byId(root, 'notification-["decision","owner","D1"]')).toBeDefined();
    expect(byId(root, 'notification-["decision","other","D1"]')).toBeUndefined();
    h.state.spaces[0].active = false; h.state.spaces[1].active = true;
    h.timers.find(timer => timer.ms === 2000)!.fn(h.cx); root = h.view.render(h.cx);
    expect(byId(root, 'notification-["decision","owner","D1"]')).toBeUndefined();
    expect(byId(root, 'notification-["decision","other","D1"]')).toBeDefined();
    h.state.liveOwners.delete('other'); await h.view.reload(h.cx);
    expect(byId(h.view.render(h.cx), 'notification-["decision","other","D1"]')).toBeUndefined();
  } finally { await h.view.close(); }
});

it('plays at most one sound for a mixed batch of new intentional notices', async () => {
  const h = panelHost(); await h.ready; await h.drain();
  expect(h.calls.filter(call => call[0] === 'playSound')).toEqual([]);
  h.state.feeds[0].status = { native: 'blocked', effective: 'blocked', message: 'waiting' };
  h.state.feeds[0].notifications.push({ ...notice(h.state.feeds[0], 'automatic', 'urgent', Date.now()), kind: 'job-result' });
  await h.view.reload(h.cx); expect(h.calls.filter(call => call[0] === 'playSound')).toEqual([]);
  h.state.feeds[0].status = { native: 'idle', effective: 'idle', message: 'done' };
  h.state.feeds[0].notifications.push(notice(h.state.feeds[0], 'urgent-new', 'urgent', Date.now()), notice(h.state.feeds[0], 'attention-new', 'attention', Date.now()), notice(h.state.feeds[0], 'low-new', 'low', Date.now()));
  await h.view.reload(h.cx); await h.view.reload(h.cx);
  expect(h.calls.filter(call => call[0] === 'playSound')).toEqual([['playSound', 'blocked']]);
  expect(h.calls.filter(call => call[0] === 'exec' || call[0] === 'run')).toEqual([]); await h.view.close();
});

it.each([-60_000, 60_000])('sounds fresh panel arrivals with a producer clock offset of %i ms', async offset => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const start = Date.UTC(2026, 10, 15, 12); vi.setSystemTime(start);
  const h = panelHost();
  h.state.feeds[0].updatedAt = start + offset;
  h.state.feeds[0].notifications[0].createdAt = start + offset;
  try {
    await h.ready; await h.drain();
    expect(h.calls.filter(call => call[0] === 'playSound')).toEqual([]);
    vi.setSystemTime(start + 2_000);
    h.state.feeds[0].updatedAt = start + offset + 2_000;
    h.state.feeds[0].notifications.push(notice(h.state.feeds[0], 'skewed-new', 'attention', start + offset + 1_000));
    await h.view.reload(h.cx); await h.view.reload(h.cx);
    expect(h.calls.filter(call => call[0] === 'playSound')).toEqual([['playSound', 'blocked']]);
    h.state.feeds[0].notifications.push(notice(h.state.feeds[0], 'skewed-old', 'low', start + offset - 30_000));
    await h.view.reload(h.cx);
    expect(h.calls.filter(call => call[0] === 'playSound')).toEqual([['playSound', 'blocked']]);
  } finally { await h.view.close(); vi.useRealTimers(); }
});

it('does not replay history from before this app panel mounted even if shared claims persisted', async () => {
  const storage = new Map<string, unknown>([['spider.notifications.sounded', { baselineAt: Date.now() - 86400000, observed: [] }]]);
  const h = panelHost({ storage }); h.state.feeds[0].notifications[0].createdAt = Date.now() - 5000;
  await h.ready; await h.drain();
  expect(h.calls.filter(call => call[0] === 'playSound')).toEqual([]);
  h.state.feeds[0].notifications.push(notice(h.state.feeds[0], 'after-restart', 'attention', Date.now())); await h.view.reload(h.cx);
  expect(h.calls.filter(call => call[0] === 'playSound')).toEqual([['playSound', 'blocked']]); await h.view.close();
});

it('silences initial history even when its timestamp equals the mount time', async () => {
  vi.useFakeTimers(); vi.setSystemTime(Date.UTC(2026, 10, 15, 12));
  const storage = new Map<string, unknown>([['spider.notifications.sounded', { baselineAt: Date.now() - 86400000, observed: [] }]]);
  const h = panelHost({ storage });
  try {
    await h.ready; await h.drain(); await h.view.reload(h.cx);
    expect(h.calls.filter(call => call[0] === 'playSound')).toEqual([]);
    vi.setSystemTime(Date.now() + 1); h.state.feeds[0].notifications.push(notice(h.state.feeds[0], 'later', 'attention', Date.now())); await h.view.reload(h.cx);
    expect(h.calls.filter(call => call[0] === 'playSound')).toEqual([['playSound', 'blocked']]);
  } finally { await h.view.close(); vi.useRealTimers(); }
});

it('does not establish a sound baseline before the first successful feed snapshot', async () => {
  const h = panelHost(); h.state.failRead = true; await h.ready; await h.drain();
  h.timers.find(timer => timer.ms === 2000)!.fn(h.cx);
  expect(h.storage.has('spider.notifications.sounded')).toBe(false);
  h.state.failRead = false; await h.view.reload(h.cx);
  expect(h.calls.filter(call => call[0] === 'playSound')).toEqual([]); await h.view.close();
});

it('does not baseline a failed sessions listing as empty history', async () => {
  const h = panelHost(), original = h.state.feeds; h.state.feeds = []; h.state.snapshotErrors = [{ source: 'sessions', message: 'offline' }];
  await h.ready; await h.drain(); expect(h.storage.has('spider.notifications.sounded')).toBe(false);
  h.state.feeds = original; h.state.snapshotErrors = []; await h.view.reload(h.cx);
  expect(h.calls.filter(call => call[0] === 'playSound')).toEqual([]); await h.view.close();
});

it('observes muted arrivals and re-reads sound props before later arrivals', async () => {
  const h = panelHost(); h.config.notifications = { sound: false }; await h.ready; await h.drain();
  h.state.feeds[0].notifications.push(notice(h.state.feeds[0], 'muted', 'urgent', Date.now())); await h.view.reload(h.cx);
  h.config.notifications.sound = true; await h.view.reload(h.cx);
  expect(h.calls.filter(call => call[0] === 'playSound')).toEqual([]);
  h.state.feeds[0].notifications.push(notice(h.state.feeds[0], 'enabled', 'low', Date.now())); await h.view.reload(h.cx);
  expect(h.calls.filter(call => call[0] === 'playSound')).toEqual([['playSound', 'done']]); await h.view.close();
});

it('rejects malformed sound settings without playback or replay after repair', async () => {
  const h = panelHost(); h.config.notifications = { sound: 'yes' }; await h.ready; await h.drain();
  h.state.feeds[0].notifications.push(notice(h.state.feeds[0], 'bad-config', 'attention', Date.now())); await h.view.reload(h.cx);
  expect(h.calls.filter(call => call[0] === 'playSound')).toEqual([]);
  expect(h.view.errors.some((error: any) => error.source === 'Notification sound')).toBe(true);
  h.config.notifications.sound = true; await h.view.reload(h.cx);
  expect(h.calls.filter(call => call[0] === 'playSound')).toEqual([]); await h.view.close();
});

it('does not replay a hidden backlog when the panel is revealed', async () => {
  vi.useFakeTimers(); vi.setSystemTime(Date.UTC(2026, 10, 15, 12));
  const h = panelHost({ hidden: true });
  try {
    await h.ready; await h.drain();
    for (let i = 0; i < 5; i++) {
      vi.setSystemTime(Date.now() + 3600000);
      h.state.feeds[0].notifications.push(notice(h.state.feeds[0], `backlog-${i}`, 'attention', Date.now()));
      await h.view.reload(h.cx);
    }
    h.state.layout.hidden = false; await h.view.reload(h.cx);
    expect(h.calls.filter(call => call[0] === 'playSound')).toEqual([]);
    h.state.feeds[0].notifications.push(notice(h.state.feeds[0], 'new-after-reveal', 'low', Date.now()));
    await h.view.reload(h.cx);
    expect(h.calls.filter(call => call[0] === 'playSound')).toEqual([['playSound', 'done']]);
  } finally { await h.view.close(); vi.useRealTimers(); }
});

it('shares arrival claims between Agents and a hidden or visible panel', async () => {
  const h = panelHost({ hidden: true }); await h.ready; await h.drain();
  const agentSound = sound.createNotificationSound({ shared: h.herdr.shared, setShared: h.herdr.setShared, playSound: h.herdr.playSound, props: () => h.config, report: () => {} });
  agentSound.observe({ feeds: h.state.feeds, errors: [] });
  h.state.feeds[0].notifications.push(notice(h.state.feeds[0], 'hidden-mixed-low', 'low', Date.now()), notice(h.state.feeds[0], 'hidden-mixed-urgent', 'urgent', Date.now()));
  h.state.feeds[0].updatedAt = Date.now();
  agentSound.observe({ feeds: h.state.feeds, errors: [] }); await h.view.reload(h.cx);
  expect(h.calls.filter(call => call[0] === 'playSound')).toEqual([['playSound', 'blocked']]);
  h.state.layout.hidden = false; await h.view.reload(h.cx);
  expect(h.calls.filter(call => call[0] === 'playSound')).toEqual([['playSound', 'blocked']]);
  h.state.feeds[0].notifications.push(notice(h.state.feeds[0], 'visible-new', 'low', Date.now()));
  await h.view.reload(h.cx); agentSound.observe({ feeds: h.state.feeds, errors: [] });
  expect(h.calls.filter(call => call[0] === 'playSound')).toEqual([['playSound', 'blocked'], ['playSound', 'done']]);
  await h.view.close();
});

it('does not consume arrivals in hidden or inactive-stack panels', async () => {
  vi.useFakeTimers(); vi.setSystemTime(Date.UTC(2026, 10, 15, 12));
  const storage = new Map<string, unknown>(), visible = panelHost({ storage }), hidden = panelHost({ storage, hidden: true });
  try {
    await visible.ready; await visible.drain(); await hidden.ready; await hidden.drain();
    const next = notice(hidden.state.feeds[0], 'hidden', 'attention', Date.now()); hidden.state.feeds[0].notifications.push(next);
    await hidden.view.reload(hidden.cx); expect(hidden.calls.filter(call => call[0] === 'playSound')).toEqual([]);
    hidden.state.layout = { type: 'stack', active: 'other', children: [{ id: 'spider', content: { mod: 'spider-panel' } }, { id: 'other', content: { mod: 'other' } }] };
    await hidden.view.reload(hidden.cx); expect(hidden.calls.filter(call => call[0] === 'playSound')).toEqual([]);
    hidden.state.layout.active = 'spider'; await hidden.view.reload(hidden.cx);
    expect(hidden.calls.filter(call => call[0] === 'playSound')).toEqual([]);
  } finally { await visible.view.close(); await hidden.view.close(); vi.useRealTimers(); }
});

it('plays once when one of two same-mod layout blocks is visible', async () => {
  const storage = new Map<string, unknown>();
  const layout = { type: 'row', children: [{ id: 'visible', content: { mod: 'spider-panel' } }, { id: 'hidden', hidden: true, content: { mod: 'spider-panel' } }] };
  const a = panelHost({ storage }), b = panelHost({ storage }); a.state.layout = layout; b.state.layout = layout;
  await Promise.all([a.ready, b.ready]); await a.drain(); await b.drain();
  const next = notice(a.state.feeds[0], 'one-visible', 'urgent', Date.now()); a.state.feeds[0].notifications.push(next); b.state.feeds[0].notifications.push(next);
  await Promise.all([a.view.reload(a.cx), b.view.reload(b.cx)]);
  expect([...a.calls, ...b.calls].filter(call => call[0] === 'playSound')).toEqual([['playSound', 'blocked']]);
  (layout.children[0] as any).hidden = true;
  const later = notice(a.state.feeds[0], 'now-hidden', 'attention', Date.now()); a.state.feeds[0].notifications.push(later); b.state.feeds[0].notifications.push(later);
  await Promise.all([a.view.reload(a.cx), b.view.reload(b.cx)]);
  expect([...a.calls, ...b.calls].filter(call => call[0] === 'playSound')).toEqual([['playSound', 'blocked']]);
  expect((storage.get('spider.notifications.sounded') as any).observed.some((entry: any) => entry.token === 'intentional:owner:now-hidden')).toBe(false);
  await a.view.close(); await b.view.close();
});

it('does not sound or claim when both same-mod layout blocks are hidden', async () => {
  const storage = new Map<string, unknown>();
  const layout = { type: 'row', children: [{ id: 'first', hidden: true, content: { mod: 'spider-panel' } }, { id: 'second', hidden: true, content: { mod: 'spider-panel' } }] };
  const a = panelHost({ storage }), b = panelHost({ storage }); a.state.layout = layout; b.state.layout = layout;
  await Promise.all([a.ready, b.ready]); await a.drain(); await b.drain();
  const next = notice(a.state.feeds[0], 'all-hidden', 'attention', Date.now()); a.state.feeds[0].notifications.push(next); b.state.feeds[0].notifications.push(next);
  await Promise.all([a.view.reload(a.cx), b.view.reload(b.cx)]);
  expect([...a.calls, ...b.calls].filter(call => call[0] === 'playSound')).toEqual([]);
  expect(storage.has('spider.notifications.sounded')).toBe(false);
  layout.children[0].hidden = false;
  await Promise.all([a.view.reload(a.cx), b.view.reload(b.cx)]);
  expect([...a.calls, ...b.calls].filter(call => call[0] === 'playSound')).toEqual([]);
  await a.view.close(); await b.view.close();
});

it('does not silently consume an arrival when another visible panel mounts first', async () => {
  const storage = new Map<string, unknown>(), a = panelHost({ storage }); await a.ready; await a.drain();
  const next = notice(a.state.feeds[0], 'during-second-mount', 'urgent', Date.now());
  const b = panelHost({ storage }); b.state.feeds[0].notifications = [next]; await b.ready; await b.drain();
  a.state.feeds[0].notifications.push(next); await a.view.reload(a.cx);
  expect([...a.calls, ...b.calls].filter(call => call[0] === 'playSound')).toEqual([['playSound', 'blocked']]);
  await a.view.close(); await b.view.close();
});

it('claims each arrival synchronously across duplicate visible panels', async () => {
  const storage = new Map<string, unknown>(), a = panelHost({ storage }), b = panelHost({ storage }); await Promise.all([a.ready, b.ready]); await a.drain(); await b.drain();
  const next = notice(a.state.feeds[0], 'shared', 'urgent', Date.now()); a.state.feeds[0].notifications.push(next); b.state.feeds[0].notifications.push(next);
  await Promise.all([a.view.reload(a.cx), b.view.reload(b.cx)]);
  expect([...a.calls, ...b.calls].filter(call => call[0] === 'playSound')).toEqual([['playSound', 'blocked']]);
  const winner = a.calls.some(call => call[0] === 'playSound') ? a.calls : b.calls;
  const played = winner.findIndex(call => call[0] === 'playSound');
  expect(winner.slice(0, played).some(call => call[0] === 'setShared' && call[1] === 'spider.notifications.sounded' && call[2].observed.some((entry: any) => entry.token === 'intentional:owner:shared'))).toBe(true);
  await a.view.close(); await b.view.close();
});

it('does not replay or show a background playback failure', async () => {
  const h = panelHost(); await h.ready; await h.drain(); h.state.failSound = true;
  h.state.feeds[0].notifications.push(notice(h.state.feeds[0], 'failed-sound', 'attention', Date.now()));
  await h.view.reload(h.cx); await h.view.reload(h.cx);
  expect(h.calls.filter(call => call[0] === 'playSound')).toEqual([['playSound', 'blocked']]);
  expect(h.view.errors.some((error: any) => error.source === 'Notification sound')).toBe(true);
  const tree = h.view.render(h.cx);
  expect(byId(tree, 'spider-problems')).toBeUndefined();
  expect(byId(tree, 'card-intentional:owner:failed-sound')).toBeUndefined(); await h.view.close();
});

it('does not show a background sound problem reported by the sidebar', async () => {
  const h = panelHost({ hidden: true }); await h.ready; await h.drain();
  h.storage.set('spider.notifications.soundProblem', { at: Date.now(), message: 'Notification sound unavailable' });
  h.timers.find(timer => timer.ms === 2000)!.fn(h.cx);
  expect(h.view.errors.some((error: any) => error.source === 'Notification sound')).toBe(true);
  expect(byId(h.view.render(h.cx), 'spider-problems')).toBeUndefined();
  h.timers.find(timer => timer.ms === 2000)!.fn(h.cx);
  expect(h.view.errors.filter((error: any) => error.source === 'Notification sound')).toHaveLength(1);
  await h.view.close();
  const stale = panelHost({ storage: new Map([['spider.notifications.soundProblem', { at: Date.now() - 60001, message: 'Notification sound unavailable' }]]) });
  await stale.ready; await stale.drain();
  expect(stale.view.errors.some((error: any) => error.source === 'Notification sound')).toBe(false);
  await stale.view.close();
});

it('does not establish sound baselines or play sound while the app checks mods', async () => {
  const h = panelHost({ checking: true }); await h.ready;
  expect(h.storage.has('spider.notifications.sounded')).toBe(false);
  expect(h.calls.filter(call => call[0] === 'playSound')).toEqual([]); await h.view.close();
});

it('does not focus a reused terminal after the owner identity changes', async () => {
  const h = panelHost(); h.state.feeds[0].needs = { openDecisions: 1, waiting: true, decision: { id: 'D1', at: Date.now(), preview: 'Choose' } };
  await h.ready; await h.drain(); const root = h.view.render(h.cx);
  h.state.terms[0].labels['spider.session'] = 'another-session';
  byId(root, 'notification-body-["decision","owner","D1"]').events.on_click({}, h.cx); await h.drain();
  expect(h.calls.filter(call => call[0] === 'run')).toEqual([]);
  await h.view.close();
});

it('keeps the app badge while decisions are open even if the panel is hidden', async () => {
  const h = panelHost({ hidden: true }); h.state.feeds[0].needs = { openDecisions: 2, waiting: true };
  await h.ready; await h.drain();
  expect(h.calls.filter(call => call[0] === 'badge').at(-1)).toEqual(['badge', '1']);
  h.state.feeds[0].needs.openDecisions = 0; await h.view.reload(h.cx);
  expect(h.calls.filter(call => call[0] === 'badge').at(-1)).toEqual(['badge', null]); await h.view.close();
});

it('clears the badge on close and restores it from a remaining panel', async () => {
  const storage = new Map<string, unknown>(), a = panelHost({ storage }), b = panelHost({ storage });
  for (const h of [a, b]) h.state.feeds[0].needs = { openDecisions: 1, waiting: true };
  await Promise.all([a.ready, b.ready]); await a.drain(); await b.drain();
  await a.view.close();
  expect(a.calls.filter(call => call[0] === 'badge').at(-1)).toEqual(['badge', null]);
  b.view.updateBadge(); expect(b.calls.filter(call => call[0] === 'badge').at(-1)).toEqual(['badge', '1']);
  await b.view.close(); expect(b.calls.filter(call => call[0] === 'badge').at(-1)).toEqual(['badge', null]);
});

it('does not open a decision that disappears during owner verification', async () => {
  const h = panelHost(); h.state.feeds[0].needs = { openDecisions: 1, waiting: true, decision: { id: 'D1', at: Date.now(), preview: 'Choose' } };
  await h.ready; await h.drain();
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; }), gate = new Promise<void>(resolve => { release = resolve; });
  h.herdr.hc = async () => { entered(); await gate; return { code: 0, stdout: JSON.stringify({ core: { id: 'core' } }) }; };
  try {
    byId(h.view.render(h.cx), 'notification-body-["decision","owner","D1"]').events.on_click({}, h.cx); await started;
    h.state.feeds[0].needs.openDecisions = 0; release(); await h.drain();
    expect(h.calls.filter(call => call[0] === 'run' || call[0] === 'exec')).toEqual([]);
  } finally { release(); await h.view.close(); }
});

it('accepts only the exact refresh command and cancels its retained watch on close', async () => {
  const h = panelHost(); await h.ready; await h.drain();
  const before = h.calls.filter(call => call[0] === 'read').length;
  h.state.command('refresh'); for (let i = 0; i < 20; i++) await Promise.resolve();
  expect(h.calls.filter(call => call[0] === 'read').length).toBe(before + 1);
  h.state.command('refresh:extra'); for (let i = 0; i < 20; i++) await Promise.resolve();
  expect(h.calls.filter(call => call[0] === 'read').length).toBe(before + 1);
  await h.view.close(); expect(h.calls.some(call => call[0] === 'cancelWatch')).toBe(true);
});

it('does not report a notification action failure when a background core query fails', async () => {
  const h = panelHost({ hc: async () => ({ code: 1, stdout: '' }) });
  try {
    await h.ready; await h.drain();
    h.state.command('refresh'); await h.drain();
    expect(byId(h.view.render(h.cx), 'spider-problems')).toBeUndefined();
  } finally { await h.view.close(); }
});

it('queries identity for explicit activation and refresh, not passive work', async () => {
  const h = panelHost(); h.state.feeds[0].needs = { openDecisions: 1, waiting: true, decision: { id: 'D1', at: Date.now(), preview: 'Choose' } };
  await h.ready; await h.drain(); expect(h.calls.filter(call => call[0] === 'hc')).toEqual([]);
  h.view.render(h.cx); h.view.pendingReload = true; h.view.reloadAt = Date.now() - 4000; h.timers.find(timer => timer.ms === 2000).fn(h.cx); await h.drain();
  expect(h.calls.filter(call => call[0] === 'hc')).toEqual([]);
  byId(h.view.render(h.cx), 'notification-body-["decision","owner","D1"]').events.on_click({}, h.cx); await h.drain();
  expect(h.calls.filter(call => call[0] === 'hc')).toEqual([['hc', ['server', 'status', '--json']]]);
  h.state.command('refresh'); for (let i = 0; i < 30; i++) await Promise.resolve();
  expect(h.calls.filter(call => call[0] === 'hc')).toEqual([['hc', ['server', 'status', '--json']], ['hc', ['server', 'status', '--json']]]);
  await h.view.close();
});

it('bounds a hanging identity query and never dispatches a stale action', async () => {
  const h = panelHost(); h.state.feeds[0].needs = { openDecisions: 1, waiting: true, decision: { id: 'D1', at: Date.now(), preview: 'Choose' } };
  await h.ready; await h.drain(); h.herdr.hc = () => new Promise(() => {});
  byId(h.view.render(h.cx), 'notification-body-["decision","owner","D1"]').events.on_click({}, h.cx);
  for (let i = 0; i < 20; i++) await Promise.resolve();
  const timeout = h.timers.find(timer => timer.ms === 5000 && !timer.cancelled); expect(timeout).toBeDefined(); timeout.fn(h.cx);
  await h.drain(); expect(h.calls.filter(call => call[0] === 'run')).toEqual([]);
  expect(h.view.errors.some((error: any) => /timed out/i.test(error.message))).toBe(true); await h.view.close();
});

it('starts no reader, watch, timer, command, or badge work during checking', async () => {
  const h = panelHost({ checking: true }); await h.ready; await h.drain();
  expect(h.calls).toEqual([]); expect(h.timers).toEqual([]); await h.view.close();
});

describe('Machines view', () => {
  const reply = {
    version: 1,
    machines: [
      { name: 'local.invalid', state: 'connected', tunnel: 'direct', local: true, herdrVersion: '1.2.3', release: { id: 'aaa1111', label: 'aaa111111', newest: null } },
      { name: 'down.invalid', state: 'unreachable', tunnel: 'down', herdrVersion: '0.1.17', sinceMs: 7200000, reason: 'Connection refused with a long reason', release: { id: 'bbb2222', label: 'bbb2222', newest: false } },
      { name: 'unknown.invalid', state: 'unknown', tunnel: 'unknown', reason: 'not added to Herdr', release: null },
    ],
    releases: [{ id: 'aaa1111', label: 'aaa111111', newest: true, count: 1 }, { id: 'bbb2222', label: 'bbb2222', newest: false, count: 1 }], errors: [],
  };
  const text = (node: any): string[] => typeof node === 'string' ? [node] : (node?.items ?? []).flatMap(text);
  function show(h: ReturnType<typeof panelHost>) {
    h.config.rail = true;
    h.storage.set('spider.dock-view/space-a', { view: 'machines' });
    return h.view.render(h.cx);
  }
  function response(value: unknown) { return { code: 0, stdout: JSON.stringify(value), stderr: '' }; }
  it('renders names, status colours, releases, details and reasons', async ({ onTestFinished }) => {
    const h = panelHost(); onTestFinished(async () => { await h.view.close(); });
    h.state.machineReply = async () => response(reply);
    await h.ready; show(h); await h.drain(); const tree = h.view.render(h.cx);
    expect(text(byId(tree, 'machines-header'))).toEqual(['M', 'A', 'C', 'H', 'I', 'N', 'E', 'S', '1 of 3 connected']);
    expect(byId(tree, 'machines-title')?.styles.gap?.[0]).toBe(0.88);
    expect(text(byId(tree, 'machine-0'))).toEqual(['local.invalid', 'aaa111111', 'local', ' · Herdr 1.2.3']);
    expect(text(byId(tree, 'machine-1'))).toEqual(['down.invalid', 'bbb2222', 'tunnel down', ' · Herdr 0.1.17', ' · for 2h', 'Connection refused with a long reason']);
    expect(text(byId(tree, 'machine-2'))).toEqual(['unknown.invalid', 'none', 'unknown', 'not added to Herdr']);
    expect([0, 1, 2].map((i: number) => byId(tree, `machine-dot-${i}`)?.styles.bg?.[0])).toEqual(['#4fc27a', '#e0a33a', '#6e6e72']);
    expect(byId(tree, 'machine-release-0')?.styles.border_color?.[0]).toBe('#58585b');
    expect(byId(tree, 'machine-release-1')?.styles.border_color?.[0]).toBe('#e0a33a');
    expect(byId(tree, 'machine-release-2')?.styles.border_color?.[0]).toBe('#58585b');
    expect(byId(tree, 'machine-reason-2')?.styles.text_color?.[0]).toBe('#8e8e92');
    expect(byId(tree, 'machine-reason-1')?.styles.tooltip?.[0]).toBe('Connection refused with a long reason');
    expect(byId(tree, 'machine-reason-1')?.styles.truncate).toBeDefined();
  });
  it('pauses polling while the window is not visible and resumes when visible', async ({ onTestFinished }) => {
    const h = panelHost(); onTestFinished(async () => { await h.view.close(); });
    let visible = false; h.herdr.window = () => ({ visible }); h.state.machineReply = async () => response(reply);
    await h.ready; show(h); await h.drain();
    const calls = () => h.calls.filter((call: any[]) => call[0] === 'machineExec');
    expect(calls()).toHaveLength(0);
    visible = true; h.timers.find((timer: any) => timer.ms === 2000)!.fn(h.cx); await h.drain(); expect(calls()).toHaveLength(1);
    visible = false; h.timers.find((timer: any) => timer.ms === 2000)!.fn(h.cx);
    expect(h.timers.find((timer: any) => timer.ms === 10000)?.cancelled).toBe(true);
  });
  it('shows release counts only when multiple releases are in use', async ({ onTestFinished }) => {
    const h = panelHost(); onTestFinished(async () => { await h.view.close(); });
    let value = reply; h.state.machineReply = async () => response(value);
    await h.ready; show(h); await h.drain();
    expect(text(byId(h.view.render(h.cx), 'machines-footer'))).toEqual(['aaa111111', ' 1 machine (this machine)', ' · ', 'bbb2222', ' 1 machine (older)']);
    value = { ...reply, releases: [reply.releases[0]] };
    h.timers.find((timer: any) => timer.ms === 10000 && !timer.cancelled)?.fn(h.cx); await h.drain();
    expect(byId(h.view.render(h.cx), 'machines-footer')).toBeUndefined();
  });
  it('does not show the footer for groups with the same release ID', async ({ onTestFinished }) => {
    const h = panelHost(); onTestFinished(async () => { await h.view.close(); });
    const value = { ...reply, releases: [{ ...reply.releases[0] }, { ...reply.releases[1], id: reply.releases[0].id }] };
    h.state.machineReply = async () => response(value);
    await h.ready; show(h); await h.drain();
    expect(byId(h.view.render(h.cx), 'machines-footer')).toBeUndefined();
  });
  it('labels a local-only release in the footer', async ({ onTestFinished }) => {
    const h = panelHost(); onTestFinished(async () => { await h.view.close(); });
    const value = { ...reply, releases: [{ ...reply.releases[1], count: 2 }, { ...reply.releases[0], count: 1 }] };
    h.state.machineReply = async () => response(value);
    await h.ready; show(h); await h.drain();
    expect(text(byId(h.view.render(h.cx), 'machines-footer'))).toEqual(['bbb2222', ' 2 machines (older)', ' · ', 'aaa111111', ' 1 machine (this machine)']);
  });
  it('keeps release pills and groups plain when newest is unknown', async ({ onTestFinished }) => {
    const h = panelHost(); onTestFinished(async () => { await h.view.close(); });
    const neutral = { ...reply, machines: reply.machines.map(row => ({ ...row, release: row.release && { ...row.release, newest: null } })), releases: reply.releases.map(release => ({ ...release, newest: null })) };
    h.state.machineReply = async () => response(neutral);
    await h.ready; show(h); await h.drain(); const tree = h.view.render(h.cx);
    expect(byId(tree, 'machine-release-1')?.styles.border_color?.[0]).toBe('#58585b');
    expect(text(byId(tree, 'machines-footer'))).toEqual(['aaa111111', ' 1 machine (this machine)', ' · ', 'bbb2222', ' 1 machine']);
  });
  it('shows unavailable with the command error on failure', async ({ onTestFinished }) => {
    const h = panelHost(); onTestFinished(async () => { await h.view.close(); });
    h.state.machineReply = async () => ({ code: 1, stdout: '', stderr: 'core stopped' });
    await h.ready; show(h); await h.drain(); const tree = h.view.render(h.cx), error = byId(tree, 'machines-error');
    expect(text(error)).toEqual(['Machine status is unavailable']);
    expect(error?.styles.tooltip?.[0]).toBe('core stopped');
  });
  it('starts on show, polls at ten seconds, and stops on hide and close', async ({ onTestFinished }) => {
    vi.useFakeTimers(); onTestFinished(() => { vi.useRealTimers(); });
    const h = panelHost(); onTestFinished(async () => { await h.view.close(); });
    h.state.machineReply = async () => response(reply);
    h.cx.timer.every = (ms: number, fn: (cx: any) => void) => { const id = setInterval(() => fn(h.cx), ms); return { cancel: () => clearInterval(id) }; };
    await h.ready; h.view.render(h.cx); await h.drain();
    const calls = () => h.calls.filter((call: any[]) => call[0] === 'machineExec');
    expect(calls()).toHaveLength(0);
    show(h); await h.drain(); expect(calls()).toEqual([['machineExec', '/fixture/node', ['/fixture/cli.mjs', 'machines', '--json'], { timeout: 5000 }]]);
    await vi.advanceTimersByTimeAsync(9999); expect(calls()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1); await h.drain(); expect(calls()).toHaveLength(2);
    h.state.layout.hidden = true; h.timers.find((timer: any) => timer.ms === 2000)!.fn(h.cx);
    await vi.advanceTimersByTimeAsync(20000); expect(calls()).toHaveLength(2);
    h.state.layout.hidden = false; show(h); await h.drain(); expect(calls()).toHaveLength(3);
    await h.view.close(); await vi.advanceTimersByTimeAsync(20000); expect(calls()).toHaveLength(3);
  });
  it('cancels the poll when the panel close control hides it', async ({ onTestFinished }) => {
    const h = panelHost(); onTestFinished(async () => { await h.view.close(); });
    h.state.machineReply = async () => response(reply);
    await h.ready; show(h); await h.drain();
    const timer = h.timers.find((entry: any) => entry.ms === 10000 && !entry.cancelled);
    expect(timer).toBeDefined();
    byId(h.view.render(h.cx), 'panel-close').events.on_click({}, h.cx);
    expect(timer.cancelled).toBe(true);
    expect(h.calls).toContainEqual(['run', 'layout.hide', { id: 'panel' }]);
  });
  it('does not overlap a slow call, including after hide and show', async ({ onTestFinished }) => {
    const h = panelHost(); let finish!: (value: ReturnType<typeof response>) => void;
    onTestFinished(async () => { finish?.(response(reply)); await h.view.close(); });
    let requests = 0;
    h.state.machineReply = () => ++requests === 1
      ? new Promise<ReturnType<typeof response>>((resolve: (value: ReturnType<typeof response>) => void) => { finish = resolve; })
      : Promise.resolve(response(reply));
    await h.ready; show(h); await Promise.resolve();
    const calls = () => h.calls.filter((call: any[]) => call[0] === 'machineExec');
    expect(calls()).toHaveLength(1);
    h.timers.find((timer: any) => timer.ms === 10000 && !timer.cancelled)?.fn(h.cx);
    h.state.layout.hidden = true; h.timers.find((timer: any) => timer.ms === 2000)!.fn(h.cx);
    h.state.layout.hidden = false; show(h); await Promise.resolve();
    expect(calls()).toHaveLength(1);
    finish(response(reply)); await h.drain(); expect(calls()).toHaveLength(2);
    h.timers.find((timer: any) => timer.ms === 10000 && !timer.cancelled)?.fn(h.cx);
    await h.drain(); expect(calls()).toHaveLength(3);
  });
  it('refreshes after a hidden request settles while the view is shown again', async ({ onTestFinished }) => {
    const h = panelHost(); let finish!: (value: ReturnType<typeof response>) => void, calls = 0;
    onTestFinished(async () => { finish?.(response(reply)); await h.view.close(); });
    h.state.machineReply = () => ++calls === 1
      ? new Promise<ReturnType<typeof response>>((resolve: (value: ReturnType<typeof response>) => void) => { finish = resolve; })
      : Promise.resolve(response(reply));
    await h.ready; show(h); await Promise.resolve();
    h.state.layout.hidden = true; h.timers.find((timer: any) => timer.ms === 2000)!.fn(h.cx);
    h.state.layout.hidden = false; show(h); await Promise.resolve();
    expect(calls).toBe(1);
    finish(response({ ...reply, machines: [], releases: [] })); await h.drain();
    expect(calls).toBe(2);
    expect(text(byId(h.view.render(h.cx), 'machines-header'))).toEqual(['M', 'A', 'C', 'H', 'I', 'N', 'E', 'S', '1 of 3 connected']);
  });
  it('bounds untrusted replies and drops malformed rows', async ({ onTestFinished }) => {
    const h = panelHost(); onTestFinished(async () => { await h.view.close(); });
    const long = 'x'.repeat(240);
    h.state.machineReply = async () => response({ version: 1, machines: [{ name: 'bad.invalid', state: 'broken', tunnel: 'up', release: null }, ...Array.from({ length: 70 }, (_: unknown, i: number) => ({ name: `box${i}.invalid`, state: 'connected', tunnel: 'direct', reason: long, release: null }))], releases: [], errors: [] });
    await h.ready; show(h); await h.drain(); const tree = h.view.render(h.cx);
    expect(flatten(tree).filter((node: any) => /^machine-\d+$/.test(node.styles?.id?.[0] ?? ''))).toHaveLength(63);
    expect(text(byId(tree, 'machine-0'))[0]).toBe('box0.invalid');
    expect(byId(tree, 'machine-reason-0')?.styles.tooltip?.[0]).toHaveLength(200);
  });
});
