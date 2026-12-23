// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { readFileSync } from 'node:fs';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import * as children from '../../assets/agents/children.js';
import * as grouping from '../../assets/agents/grouping.js';
import * as connections from '../../assets/agents/connections.js';
import * as consoleGroups from '../../assets/agents/console-groups.js';
import * as look from '../../assets/shared/look.js';
import * as feed from '../../assets/shared/feed.js';
import * as navigation from '../../assets/shared/navigation.js';
import * as paneServiceState from '../../assets/shared/pane-service-state.js';
import { beginPresentationDrag } from '../../assets/agents/move.js';
import { describeOpenFailure } from '../../assets/shared/open-failure.js';
import { HerdrLabelContract, type CoreId } from '../contracts.js';
import { createUiModules } from './strict-mod-api.mjs';
import * as quickExit from '../../assets/agents/quick-exit.js';
import { italicName } from '../../assets/shared/italic.js';
import * as sound from '../../assets/mods/spider-panel/sound.js';
type SpacesAVersion = '0.1.21';
import { moveRecord, moveReader } from './move-progress-fixture.js';

afterEach(() => vi.restoreAllMocks());

const agentsFactories = new Map<string, (host: Record<string, any>) => any>();
function agentsFactory(version: SpacesAVersion, presented: boolean, host: Record<string, any>) {
  const names = Object.keys(host), key = JSON.stringify([version, presented, names]);
  let factory = agentsFactories.get(key);
  if (!factory) {
    let source = readFileSync(new URL('../../assets/mods/spider-agents/main.js', import.meta.url), 'utf8');
    source = source.replace(/^(?:\/\* spider-look:[a-z0-9-]+ \*\/)*import .*;\s*$/gm, '').replace('export default class ', 'class ');
    const name = /class (\w+) extends View/.exec(source)![1];
    factory = new Function('host', `const { ${names.join(', ')} } = host; ${source}; return ${name};`) as (host: Record<string, any>) => any;
    agentsFactories.set(key, factory);
  }
  return factory(host);
}

function fixture(version: SpacesAVersion, count: number, finished: number, presented = false, initialShared?: [string, unknown][]) {
  const now = Date.now(), contract = HerdrLabelContract;
  const state: any = { agents: [], terminals: [], panes: [], spaces: [{ id: 'space', name: 'Work', tabs: [] }], feeds: [], errors: [],
    focus: { space: 'space', tab: 'tab0', pane: 'pane0', agent: 't0' }, machines: [{ name: null, layout: 'ready' }], inventory: [] };
  let rendering = false, historyReads = 0, allHistoryReads = 0, notifications = 0, agentReads = 0, projections = 0, projectedFinished = 0, navigationProjections = 0, feedReads = 0;
  for (let i = 0; i < count; i++) {
    const address = `t${i}`, sessionId = `s${i}`, tab = `tab${i}`, pane = `pane${i}`, live = `live${i}`;
    const program = { key: 'agent', name: 'Agent', icon: null, agent: true };
    state.agents.push({ address, pane, tab, space: 'space', space_name: 'Work', status: 'working', seq: i, focused: false, title: `Task ${i}`, program });
    state.terminals.push({ address, parent: null, state: 'live', status: 'working', program, labels: { 'spider.session': sessionId } });
    state.terminals.push({ address: `v${i}`, parent: address, state: 'live', status: 'working', labels: { 'spider.kind': 'subagent-viewer', 'spider.session': sessionId, 'spider.run': live } });
    state.panes.push({ pane, tab, terminal: address, title: `Task ${i}`, program, focused: false });
    state.spaces[0].tabs.push({ id: tab, name: `Task ${i}`, named: true });
    const runs: any[] = [{ id: live, ownerSessionId: sessionId, name: `Active ${i}`, status: 'running', childMode: 'rpc', canSteer: true, startedAt: now - 10000, finishedAt: null, viewer: `v${i}`, result: null }];
    for (let j = 0; j < finished; j++) runs.push({ id: `run${i}-${j}`, ownerSessionId: sessionId, name: `Finished ${i}-${j}`, status: 'done', childMode: 'print', canSteer: false, startedAt: now - 60000, finishedAt: now - 5000 - j * 1000, viewer: null, result: null });
    const rows = new Proxy(runs, { get(target, key, receiver) {
      if (key === Symbol.iterator || typeof key === 'string' && /^\d+$/.test(key)) { allHistoryReads++; if (rendering) historyReads++; }
      return Reflect.get(target, key, receiver);
    } });
    const owner = { sessionId, generation: 'gen', terminal: { coreId: 'core', terminalId: address, address, socket: 'socket', sessionNamespace: 'fixture' }, cwd: 'fixture', sessionFile: null, name: `Owner ${i}` };
    state.feeds.push({ version: 2, sessionId, generation: 'gen', revision: 1, updatedAt: now, owner, placement: null, lifecycle: 'live', status: { native: 'working', effective: 'working', message: null }, runs: { rows, total: rows.length, truncated: false }, ledger: { ready: true, active: 0, paused: 0, ended: 0, due: 0, review: 0, total: 0, staleReport: false, rows: [], truncated: false }, triggers: [], pace: { scope: 'shared', used: null, budget: null, projected: null, remaining: null, periodStart: null, periodEnd: null, updatedAt: null, unavailableReason: 'fixture' }, approvals: [], notifications: [], ipc: { address: 'ipc', capabilityFile: 'capability' }, errors: [] });
  }
  const after: { callback: (cx: any) => unknown; cancelled: boolean }[] = [];
  const timers: { ms: number; callback: (cx: any) => unknown }[] = [];
  const cx: any = {
    notify() { notifications++; }, stop_propagation() {},
    timer: {
      every(ms: number, callback: (cx: any) => unknown) { timers.push({ ms, callback }); return { cancel() {} }; },
      after(_ms: number, callback: (cx: any) => unknown) { const task = { callback, cancelled: false }; after.push(task); return { cancel() { task.cancelled = true; } }; },
    },
    spawn(fn: (cx: any) => unknown) { const task = Promise.resolve().then(() => fn(cx)); task.catch(() => {}); return task; },
    sleep: async () => {},
  };
  const commands: ((command: string) => void)[] = [], sharedState = new Map<string, unknown>(initialShared), execCalls: unknown[][] = [], runCalls: unknown[][] = [];
  const nextCommand = () => new Promise<string>(resolve => commands.push(resolve));
  const modules = createUiModules(), kit = modules['gpui-kit'], base = modules['gpui-base'];
  const moveExports = (asset: string, names: string) => {
    const source = readFileSync(new URL(`../../assets/${asset}`, import.meta.url), 'utf8').replace(/^import .*;\s*$/gm, '').replace(/^export /gm, '');
    return new Function('div', 'h_flex', 'v_flex', 'cleanDisplayName', `${source}; return { ${names} };`)(kit.div, base.h_flex, base.v_flex, feed.cleanDisplayName);
  };
  const moves = {
    ...moveExports('shared/move-progress.js', 'createMoveDisplays, movePopupBounds, selectMoveRows'),
    ...moveExports('agents/move-rows.js', 'renderMoveRow, renderMoveStatus, withMoveDetail'),
  };
  const palette = new Proxy({}, { get: (_, key) => key === 'selected' ? '#29292a' : '#808080' });
  const config = { modId: 'spider-agents', feedRoot: 'feeds', nodePath: 'node', cliPath: 'cli', labelContract: contract, ...(presented ? { paneServiceConfigured: true } : {}), retention: { completedRows: 50, completedHours: 24 } };
  const openPopups = new Map<string, unknown>();
  let overlaySequence = 0, sharedWrites = 0; const sharedWriteKeys: string[] = [];
  const storage = new Map<string, string>(), storageWrites: [string, string][] = [];
  const host: Record<string, any> = {
    ...children, ...grouping, ...connections, ...consoleGroups, ...quickExit, ...sound, ...look, ...feed, ...navigation, ...paneServiceState, ...kit, ...base, ...moves, beginPresentationDrag, italicName, SpiderItalicTextView: base.TextView,
    projectAgentChildren: (...args: Parameters<typeof children.projectAgentChildren>) => { const rows = children.projectAgentChildren(...args); projections++; projectedFinished += rows.filter(row => row.retained).length; return rows; },
    projectNavigation: (snapshot: Parameters<typeof navigation.projectNavigation>[0]) => {
      navigationProjections++;
      if (state.throwNavigation) { state.throwNavigation = false; throw new Error('projection failed'); }
      const targets = navigation.projectNavigation(snapshot);
      if (state.noChildAction) for (const target of targets) if (target.kind === 'subagent') target.action = null;
      return targets;
    }, describeOpenFailure,
    requestPaneService: async (_config: unknown, _exec: unknown, request: any) => {
      if (request.op === 'snapshot') return state.paneSnapshot ?? null;
      (state.paneRequests ??= []).push(request); return { status: 'complete' };
    },
    createFeedReader: () => ({ read: async () => {
      feedReads++;
      if (state.throwFeed) throw new Error('read failed');
      return { feeds: state.feeds, errors: state.errors, moves: state.moves };
    }, contentTimes: () => new Map(state.feeds.map((item: any) => [item.sessionId, item.contentAt ?? item.updatedAt])),
    stamps: () => new Map(state.feeds.map((item: any) => [item.sessionId, String(item.stamp ?? item.revision)])), close: async () => {} }),
    initMoveMenu() {}, renderMoveMenu() {}, spiderPlaySound() {}, spiderPostToast() {}, herdr: { checking: () => false, settings: () => ({ zoom: 1 }), notify() {} }, props: () => config,
    agents: () => { agentReads++; return structuredClone(state.agents); }, terminals: () => structuredClone(state.terminals), panes: () => structuredClone(state.panes), spaces: () => structuredClone(state.spaces), machines: () => structuredClone(state.machines),
    focused: () => structuredClone(state.focus), theme: () => palette, shared: (key: string) => sharedState.get(key) ?? null, setShared: (key: string, value: unknown) => { sharedWrites++; sharedWriteKeys.push(key); sharedState.set(key, value); }, setAgentOrder() {},
    layout: () => ({ id: 'root', type: 'row', children: [
      { id: 'sidebar', size: { px: state.sidebarWidth ?? 268 } },
      { id: 'work', type: 'column', children: [{ id: 'work-body', type: 'row', children: [{ id: 'main' }] }] },
    ] }), window: () => ({ platform: 'macos' }),
    globalThis: { window: { viewport_size: () => ({ width: 1440, height: 900 }),
      sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    } },
    run: (...args: unknown[]) => { runCalls.push(args); }, openOverlay(spec: unknown) { const id = `overlay-${++overlaySequence}`; openPopups.set(id, spec); return id; }, closeOverlay(id: string) { openPopups.delete(id); }, nextCommand,
    watchFolder: () => new Promise(() => {}), readTextFile: async () => null,
    exec: async (...args: unknown[]) => { execCalls.push(args); return { code: 0, stdout: '{}' }; }, hc: async (args: string[]) => ({ code: 0, stdout: JSON.stringify(args[0] === 'server' ? { core: { id: 'core' } } : { machines: state.inventory }) }),
    localStorage: { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => { storageWrites.push([key, value]); storage.set(key, value); }, removeItem: (key: string) => storage.delete(key) },
  };
  const Agents = agentsFactory(version, presented, host);
  const view = new Agents(); view.init({}, cx);
  const flush = async () => {
    for (let i = 0; i < 80; i++) {
      await Promise.resolve();
      for (const task of after.splice(0)) if (!task.cancelled) await task.callback(cx);
    }
  };
  const step = async () => { await Promise.resolve(); const task = after.shift(); if (task && !task.cancelled) await task.callback(cx); };
  const render = () => { rendering = true; try { return view.render(cx); } finally { rendering = false; } };
  const text = (node: any): string[] => typeof node === 'string' ? [node] : node && typeof node === 'object' ? (node.items ?? []).flatMap(text) : [];
  return {
    state, config, view, cx, timers, flush, step, render, text,
    pollFeeds() { timers.find(timer => timer.ms === 1000)!.callback(cx); }, storage, storageWrites, sharedState, execCalls, runCalls, openPopups,
    find: findRow,
    get feedReads() { return feedReads; },
    get sharedWrites() { return sharedWrites; },
    sharedWritesFor(key: string) { return sharedWriteKeys.filter(written => written === key).length; },
    get historyReads() { return historyReads; },
    get allHistoryReads() { return allHistoryReads; },
    get notifications() { return notifications; },
    get agentReads() { return agentReads; },
    get projections() { return projections; },
    get projectedFinished() { return projectedFinished; },
    get navigationProjections() { return navigationProjections; },
    async send(command: string) { const resolve = commands.shift(); if (!resolve) throw new Error('No command waiter'); resolve(command); await flush(); },
    async ready() { await flush(); await view.spiderConnections.refresh(); view.spiderRequestRefresh(); await flush(); },
  };
}

for (const version of ['0.1.21'] as const) {
  for (const presented of [false, true]) {
    it(`${version} ${presented ? 'B' : 'A'}: updates space reading order without detaching children or pins`, async () => {
      const h = fixture(version, 6, 1, presented);
      try {
        const { agents, panes, spaces } = h.state;
        spaces[0].tabs = [{ id: 'tab0', index: 1 }, { id: 'tab4', index: 2 }, { id: 'tab5', index: 3 }];
        for (let i = 0; i < 4; i++) agents[i].tab = panes[i].tab = 'tab0';
        agents[5].pinned = true;
        const childId = presented ? 'sub-run:s0:live0' : 'sub-live0';
        if (presented) {
          const rows = h.state.feeds.map(({ owner }: { owner: any }, i: number) => ({
            sessionId: owner.sessionId, generation: owner.generation, owner, name: owner.name, status: 'working', updatedAt: 1,
            target: { ...owner.terminal, createdMs: i + 1, identityLabels: {}, alias: null, machineId: null,
              kind: 'session', sessionId: owner.sessionId, generation: owner.generation, homeEpoch: null,
              runId: null, consoleId: null, name: owner.name, cwd: owner.cwd },
            machineKey: 'core', unavailableReason: null, consoles: [],
            children: [{ runId: `live${i}`, name: `Active ${i}`, status: 'running' }, { runId: `run${i}-0`, name: `Finished ${i}`, status: 'done' }],
          })).reverse();
          h.state.paneSnapshot = { version: 1, kind: 'snapshot', complete: true, omittedRows: 0, revision: 1,
            machines: [], presentations: [], rows, targetFacts: {} };
        }
        await h.ready();
        await h.send('sort-space');

        const ids = (node: any): (string | undefined)[] => [node?.styles?.id?.[0], ...(node?.items ?? []).flatMap(ids)];
        const visible = new Set(['pinned', 'sp-space', 'ag-t0', 'ag-t1', 'ag-t2', 'ag-t3', 'ag-t4', 'ag-t5', childId, 'finished-toggle-t0']);
        const rows = () => ids(h.render()).filter((id): id is string => id !== undefined && visible.has(id));
        const refresh = async (change: () => void) => {
          await h.flush();
          const before = h.notifications;
          change(); h.render(); await h.flush();
          return h.notifications - before;
        };
        expect.soft(rows()).toEqual(['pinned', 'ag-t5', 'sp-space', 'ag-t0', childId, 'finished-toggle-t0', 'ag-t1', 'ag-t2', 'ag-t3', 'ag-t4']);

        expect.soft(await refresh(() => {
          for (let i = 0; i < 4; i++) panes[i].rect = { left: i < 2 ? 0 : 0.5, top: i % 2 ? 0.5 : 0, width: 0.5, height: 0.5 };
        })).toBe(1);
        expect.soft(rows()).toEqual(['pinned', 'ag-t5', 'sp-space', 'ag-t0', childId, 'finished-toggle-t0', 'ag-t2', 'ag-t1', 'ag-t3', 'ag-t4']);

        expect.soft(await refresh(() => { panes[1].scroll = { total: 24, offset: 1, len: 20, from_bottom: 3 }; })).toBe(0);
        expect.soft(await refresh(() => {
          spaces[0].tabs[0].index = 2;
          spaces[0].tabs[1].index = 1;
        })).toBe(1);
        expect(rows()).toEqual(['pinned', 'ag-t5', 'sp-space', 'ag-t4', 'ag-t0', childId, 'finished-toggle-t0', 'ag-t2', 'ag-t1', 'ag-t3']);
      } finally { await h.view.close(); }
    });
  }
}

it('keeps one move row in the composed sidebar when the terminal exits or the sidebar narrows', async () => {
  const h = fixture('0.1.21', 1, 0, true), now = Date.now();
  try {
    h.state.feeds[0].owner.name = 'spiderman';
    h.state.terminals[0].labels['spider.kind'] = 'session';
    const move = moveRecord({ sessionId: 's0', updatedAt: now, startedAt: now - 12_300, phase: 'starting', phaseStartedAt: now - 9000,
      step: 'commit-home', stepStartedAt: now - 8000, elapsedMs: 12_300 });
    await h.ready();
    h.state.moves = (await moveReader([{ moves: { s0: move } }]).read()).moves;
    h.view.spiderReloadAt = null;
    await h.view.reloadSpiderFeeds();
    h.view.spiderRequestRefresh(); await h.flush();
    const currentText = () => h.text(h.render());
    expect(currentText().filter(value => value === 'Starting · 12 s')).toHaveLength(1);
    expect(currentText()).toEqual(expect.arrayContaining(['spiderman', 'Saving the new session location']));
    h.state.agents = []; h.state.terminals = []; h.state.feeds = []; h.state.panes = [];
    h.view.spiderReloadAt = null;
    await h.view.reloadSpiderFeeds();
    h.view.spiderRequestRefresh(); await h.flush();
    expect(currentText().filter(value => value === 'Starting · 12 s')).toHaveLength(1);
    expect(currentText()).toEqual(expect.arrayContaining(['spiderman', 'Saving the new session location']));
    expect(currentText().join(' ')).not.toContain('No agent status yet.');
    h.state.sidebarWidth = 120;
    expect(currentText()).toEqual(expect.arrayContaining(['spiderman', '◆', 'Starting · 12 s']));
    expect(currentText()).not.toContain('Saving the new session location');
  } finally { await h.view.close(); }
});

it('polls the helper every five seconds when moves is empty and every second while a move is live', async () => {
  let now = 1_000_000; vi.spyOn(Date, 'now').mockImplementation(() => now);
  const h = fixture('0.1.21', 1, 0, true); h.state.moves = {};
  const tick = async () => { now += 1000; await h.timers.find(timer => timer.ms === 1000)!.callback(h.cx); await h.flush(); };
  try {
    await h.ready(); const before = h.feedReads, notices = h.notifications;
    for (let i = 0; i < 4; i++) await tick();
    expect(h.feedReads).toBe(before);
    expect(h.notifications).toBe(notices);
    h.state.moves = { s0: moveRecord({ sessionId: 's0', updatedAt: now, elapsedMs: 12_300 }) };
    await tick();
    expect(h.feedReads).toBe(before + 1);
    await tick();
    expect(h.feedReads).toBe(before + 2);
    expect(h.text(h.render())).toContain('Copying · 12 s');
    h.state.moves = {};
    await tick();
    expect(h.feedReads).toBe(before + 3);
    expect(h.text(h.render())).not.toContain('Copying · 12 s');
    for (let i = 0; i < 4; i++) await tick();
    expect(h.feedReads).toBe(before + 3);
    await tick();
    expect(h.feedReads).toBe(before + 4);
  } finally { await h.view.close(); }
});

it.each([['arrival', 'relocated'], ['already home', null]])('uses the fast cadence until the %s notice closes', async (_label, outcome) => {
  const start = 1_000_000;
  let now = start; vi.spyOn(Date, 'now').mockImplementation(() => now);
  const h = fixture('0.1.21', 1, 0, true);
  h.state.moves = { s0: moveRecord({ sessionId: 's0', updatedAt: start, startedAt: start - 3000,
    state: 'settled', outcome, ...(outcome ? { phase: 'done', finishedAt: start } : { phase: 'starting' }), phaseStartedAt: start,
    step: undefined, stepStartedAt: undefined, availability: { state: 'running', machineLabel: 'Build box', homeEpoch: 5 } }) };
  const tick = async () => { now += 1000; await h.timers.find(timer => timer.ms === 1000)!.callback(h.cx); await h.flush(); };
  try {
    await h.ready(); const before = h.feedReads;
    for (let i = 0; i < 5; i++) await tick();
    expect(h.openPopups.size).toBe(1);
    expect(h.feedReads - before).toBe(5);
    await tick();
    expect(h.openPopups.size).toBe(0);
    expect(h.feedReads - before).toBe(5);
    for (let i = 0; i < 4; i++) await tick();
    expect(h.feedReads - before).toBe(6);
  } finally { await h.view.close(); }
});

it.each([['one active move', 1, false], ['four concurrent moves', 4, false], ['a settled failure', 1, true]] as const)(
  'keeps the existing render budget at one-second polls with %s', async (_label, count, failed) => {
    let now = 1_000_000; vi.spyOn(Date, 'now').mockImplementation(() => now);
    const h = fixture('0.1.21', 100, 48, true);
    for (let i = 0; i < count; i++) h.state.terminals[i * 2].labels['spider.kind'] = 'session';
    const moves = (revision: number) => Object.fromEntries(Array.from({ length: count }, (_, i) => [`s${i}`, moveRecord({
      sessionId: `s${i}`, requestId: `77777777-7777-4777-8777-77777777777${i}`, revision, updatedAt: now, elapsedMs: 12_300,
      ...(failed ? { state: 'settled', outcome: 'failed', finishedAt: 1_000_000, reasonCode: 'transfer-failed', step: undefined, stepStartedAt: undefined } : {}),
    })]));
    try {
      h.state.moves = moves(14);
      await h.ready();
      const first = h.text(h.render()); await h.flush();
      expect(first.filter(value => value === (failed ? 'Move failed' : 'Copying · 12 s'))).toHaveLength(count);
      expect(h.openPopups.size).toBe(count);
      const before = h.feedReads, renderHistory = h.historyReads, totalHistory = h.allHistoryReads, notices = h.notifications, writes = h.sharedWrites;
      for (let i = 0; i < 3; i++) {
        now += 1000; h.state.moves = moves(15 + i);
        await h.timers.find(timer => timer.ms === 1000)!.callback(h.cx); await h.flush();
        const rendered = h.text(h.render()); await h.flush();
        expect(rendered).toContain('Active 99');
        expect(rendered.filter(value => value === '48 finished')).toHaveLength(100);
      }
      expect(h.feedReads - before).toBe(3);
      expect(h.historyReads - renderHistory).toBeLessThan(500);
      expect(h.allHistoryReads - totalHistory).toBeLessThan(500);
      expect(h.notifications).toBe(notices);
      expect(h.sharedWrites).toBe(writes);
      expect(h.openPopups.size).toBe(count);
      h.state.moves = {};
      now += 1000; await h.timers.find(timer => timer.ms === 1000)!.callback(h.cx); await h.flush();
      expect(h.openPopups.size).toBe(0);
      expect(h.text(h.render())).not.toContain(failed ? 'Move failed' : 'Copying · 12 s');
      now += 1000; await h.timers.find(timer => timer.ms === 1000)!.callback(h.cx); await h.flush();
      expect(h.feedReads - before).toBe(4);
    } finally { await h.view.close(); }
  },
);

const leftoverHomesKey = 'spider.leftover-homes';
const leftoverHome = { machine: 'box-1.invalid', coreId: 'core-box' as CoreId };
function leftoverHomeFixture(initialShared?: [string, unknown][]) {
  const h = fixture('0.1.21', 1, 0, true, initialShared);
  h.state.feeds[0].lifecycle = 'closed';
  const snapshot = { version: 1 as const, kind: 'snapshot' as const, complete: true, omittedRows: 0, revision: 1,
    rows: [], presentations: [], machines: [], targetFacts: {}, sessionHomes: { s0: leftoverHome } };
  h.state.paneSnapshot = snapshot;
  const tick = async () => { await h.timers.find(timer => timer.ms === 1000)!.callback(h.cx); await h.flush(); };
  const homes = async (sessionHomes: NonNullable<Parameters<typeof navigation.indexPaneNavigation>[0]['sessionHomes']>) => {
    const reply = { ...snapshot, sessionHomes };
    h.state.paneSnapshot = h.view.spiderPaneSnapshot = reply;
    h.view.spiderPaneIndex = navigation.indexPaneNavigation(reply);
    h.view.spiderPaneRevision++;
    h.view.spiderRequestRefresh();
    await h.flush();
  };
  return { h, tick, homes };
}

it('bounds shared writes for steady, changed, and cleared leftover homes', async ({ onTestFinished }) => {
  const start = 1_000_000;
  let now = start;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  const { h, tick, homes } = leftoverHomeFixture();
  let closing: Promise<void> | undefined;
  const close = () => closing ??= h.view.close();
  onTestFinished(close);
  await h.ready();
  const before = h.sharedWrites;
  const at = (offset: number, machine = leftoverHome.machine) => ({ at: start + offset, byAddress: { t0: machine } });
  await tick();
  expect.soft(h.sharedState.get(leftoverHomesKey)).toEqual(at(0));
  for (let i = 1; i <= 10; i++) {
    now = start + i * 1000;
    await tick();
    expect.soft(h.sharedWrites - before).toBe(1 + Math.floor(i / 5));
    expect.soft(h.sharedState.get(leftoverHomesKey)).toEqual(at(Math.floor(i / 5) * 5000));
  }

  const next = { machine: 'box-2.invalid', coreId: 'core-next' as CoreId };
  await homes({ s0: next });
  now = start + 11_000;
  await tick();
  expect.soft(h.sharedWrites - before).toBe(4);
  expect.soft(h.sharedState.get(leftoverHomesKey)).toEqual(at(11_000, next.machine));

  await homes({});
  now = start + 12_000;
  await tick();
  expect.soft(h.sharedWrites - before).toBe(5);
  expect(h.sharedState.get(leftoverHomesKey)).toBeNull();
  now = start + 13_000;
  await tick();
  await close();
  expect(h.sharedWrites - before).toBe(5);
});

it(`keeps a leftover home when its session's own pane on the home machine is listed first`, async ({ onTestFinished }) => {
  const now = 1_000_000;
  vi.spyOn(Date, 'now').mockReturnValue(now);
  const { h, tick } = leftoverHomeFixture();
  const program = { key: 'agent', name: 'Agent', icon: null, agent: true };
  h.state.spaces.push({ id: 'remote', name: 'Remote', machine: leftoverHome.machine, tabs: [{ id: 'remote-tab', name: 'Remote', named: true }] });
  h.state.agents.push({ address: 'box-1.invalid/t9', pane: 'box-1.invalid/p9', tab: 'remote-tab', space: 'remote', space_name: 'Remote', status: 'idle', seq: 9, focused: false, title: 'Remote', program });
  h.state.terminals.push({ address: 'box-1.invalid/t9', parent: null, state: 'live', status: 'idle', program, labels: { 'spider.session': 's0' } });
  h.state.panes.push({ pane: 'box-1.invalid/p9', tab: 'remote-tab', terminal: 'box-1.invalid/t9', title: 'Remote', program, focused: false });
  let closing: Promise<void> | undefined;
  const close = () => closing ??= h.view.close();
  onTestFinished(close);
  await h.ready();
  await tick();
  expect(h.sharedState.get(leftoverHomesKey)).toEqual({ at: now, byAddress: { t0: leftoverHome.machine } });
});

it('refreshes a leftover home after the clock steps back', async ({ onTestFinished }) => {
  const start = 1_000_000;
  let now = start;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  const { h, tick } = leftoverHomeFixture();
  let closing: Promise<void> | undefined;
  const close = () => closing ??= h.view.close();
  onTestFinished(close);
  await h.ready();
  await tick();
  expect.soft(h.sharedState.get(leftoverHomesKey)).toEqual({ at: start, byAddress: { t0: leftoverHome.machine } });
  // The pane header ignores a hint stamped in its future, so the sidebar must restamp it.
  now = start - 60_000;
  await tick();
  expect(h.sharedState.get(leftoverHomesKey)).toEqual({ at: start - 60_000, byAddress: { t0: leftoverHome.machine } });
});

it('a reloaded sidebar uses the shared timestamp and clears a published home once on close', async ({ onTestFinished }) => {
  const now = 1_000_000;
  vi.spyOn(Date, 'now').mockReturnValue(now);
  const published = { at: now - 1000, byAddress: { t0: leftoverHome.machine } };
  const { h, tick } = leftoverHomeFixture([[leftoverHomesKey, published]]);
  let closing: Promise<void> | undefined;
  const close = () => closing ??= h.view.close();
  onTestFinished(close);
  await h.ready();
  await tick();
  expect.soft(h.sharedWritesFor(leftoverHomesKey)).toBe(0);
  expect.soft(h.sharedState.get(leftoverHomesKey)).toEqual(published);
  await close();
  expect(h.sharedWritesFor(leftoverHomesKey)).toBe(1);
  expect(h.sharedState.get(leftoverHomesKey)).toBeNull();
});

it('exposes stable content stamps while heartbeats change and new content replaces a feed', async () => {
  const current = {
    version: 2, sessionId: 's', generation: 'g', revision: 1, updatedAt: 100,
    owner: { sessionId: 's', generation: 'g', terminal: { coreId: 'core', terminalId: 'owner', address: 'owner', socket: '/fixture/socket', sessionNamespace: 'fixture' }, cwd: '/fixture', sessionFile: null, name: null },
    placement: null, lifecycle: 'live', status: { native: 'working', effective: 'working', message: null },
    runs: { rows: [], total: 0, truncated: false },
    ledger: { ready: true, active: 0, paused: 0, ended: 0, due: 0, review: 0, total: 0, staleReport: false, rows: [], truncated: false },
    triggers: [], pace: { scope: 'shared', used: null, budget: null, projected: null, remaining: null, periodStart: null, periodEnd: null, updatedAt: null, unavailableReason: 'fixture' },
    approvals: [], notifications: [], ipc: null, errors: [],
  };
  const run = { id: 'new', ownerSessionId: 's', name: null, status: 'running', childMode: 'rpc', canSteer: true, startedAt: 1, finishedAt: null, viewer: null, result: null };
  const snapshots = [
    { version: 1, entries: [{ source: 's', stamp: 'first', updatedAt: 100 }], changes: [{ source: 's', stamp: 'first', feed: current }], errors: [] },
    { version: 1, entries: [{ source: 's', stamp: 'first', updatedAt: 200 }], changes: [], errors: [] },
    { version: 1, entries: [{ source: 's', stamp: 'second', updatedAt: 300 }], changes: [{ source: 's', stamp: 'second', feed: { ...current, revision: 2, runs: { rows: [run], total: 1, truncated: false } } }], errors: [] },
  ];
  const reader = feed.createFeedReader({ nodePath: 'node', cliPath: 'cli', feedRoot: 'feeds' }, {
    timer: { every: () => ({ cancel() {} }) },
    exec: async () => ({ code: 0, stdout: JSON.stringify({ version: 1, port: 1234, pid: 1, token: 'a'.repeat(64) }), stderr: '' }),
    fetch: async url => ({ ok: true, json: async () => url.endsWith('/close') ? {} : snapshots.shift() }),
  });
  try {
    const first = await reader.read();
    expect(first.feeds[0].updatedAt).toBe(100);
    expect(reader.stamps().get('s')).toBe('first');
    const heartbeat = await reader.read();
    expect(heartbeat.feeds[0].updatedAt).toBe(200);
    expect(reader.contentTimes().get('s')).toBe(100);
    expect(reader.stamps().get('s')).toBe('first');
    const changed = await reader.read();
    expect(changed.feeds[0].runs.rows).toHaveLength(1);
    expect(reader.stamps().get('s')).toBe('second');
  } finally { await reader.close(); }
});

function localInventory(count = 1) {
  const start = 1_000_000, clock = vi.spyOn(Date, 'now').mockReturnValue(start);
  const h = fixture('0.1.21', count, 0, true);
  const rows = h.state.feeds.map(({ owner }: any, i: number) => ({
    sessionId: owner.sessionId, generation: owner.generation, owner, name: owner.name, status: 'working', updatedAt: start,
    target: { ...owner.terminal, address: `core/t${i}`, createdMs: 1, identityLabels: {}, alias: null, machineId: null,
      kind: 'session', sessionId: owner.sessionId, generation: owner.generation, homeEpoch: null,
      runId: null, consoleId: null, name: owner.name, cwd: owner.cwd },
    machineKey: 'core', unavailableReason: null, consoles: [],
    children: [{ runId: `live${i}`, name: `Active ${i}`, status: 'running' }],
  }));
  const snapshot = { version: 1, kind: 'snapshot', complete: true, omittedRows: 0, revision: 1,
    machines: [], presentations: [], rows, targetFacts: {} };
  h.state.paneSnapshot = snapshot;
  const original = h.state.feeds[0];
  const idle = { ...original, revision: 2, updatedAt: start + 5000, status: { effective: 'idle', native: 'idle', message: null },
    runs: { rows: [{ ...original.runs.rows[0], status: 'done', finishedAt: start + 4000 }], total: 1, truncated: false } };
  const refresh = async (elapsed: number) => {
    clock.mockReturnValue(start + elapsed);
    await h.timers.find(timer => timer.ms === 1000)!.callback(h.cx); await h.flush();
  };
  const parent = () => h.view.spiderModel.list.find((a: any) => a.address === 'core/t0').status;
  const children = () => h.view.spiderModel.rows.get('core/t0');
  const toggle = () => h.find(h.render(), 'finished-toggle-core/t0').events.on_click({}, h.cx);
  return { ...h, start, clock, snapshot, idle, refresh, parent, children, toggle };
}

function findRow(node: any, id: string): any {
  return node?.styles?.id?.[0] === id ? node : node?.items?.map((item: any) => findRow(item, id)).find(Boolean);
}

function selectedAgents(h: ReturnType<typeof fixture>, addresses: string[]) {
  const frame = h.render();
  return addresses.filter(address => h.find(frame, `ag-${address}`).styles.bg?.[0] === '#29292a');
}

it('moves the selected agent on the first frame of a same-tab pane switch', async ({ onTestFinished }) => {
  const h = localInventory(2);
  onTestFinished(() => h.view.close());
  const { agents, panes, spaces, focus } = h.state;
  agents[1].tab = panes[1].tab = 'tab0';
  spaces[0].tabs.length = 1;
  agents[0].focused = panes[0].focused = true;
  focus.terminal = 't0';
  await h.ready();
  const selected = () => selectedAgents(h, ['core/t0', 'core/t1']);
  expect(selected()).toEqual(['core/t0']);
  await h.flush();
  agents[0].focused = panes[0].focused = false;
  agents[1].focused = panes[1].focused = true;
  // The agent block can keep showing t0 while the keyboard moves to pane1.
  Object.assign(focus, { pane: 'pane1', terminal: 't1' });
  expect.soft(selected()).toEqual(['core/t1']);
  await h.flush();
  expect(selected()).toEqual(['core/t1']);
});

for (const version of ['0.1.21'] as const) {
  it(`${version}: follows a pane switch while the sidebar is collapsed without a pane service`, async ({ onTestFinished }) => {
    const h = fixture(version, 2, 0);
    onTestFinished(() => h.view.close());
    await h.ready();
    expect(selectedAgents(h, ['t0', 't1'])).toEqual(['t0']);
    h.state.sidebarWidth = 76;
    h.state.focus = { space: 'space', tab: 'tab1', pane: 'pane1', terminal: 't1', agent: 't0' };
    expect(h.find(h.render(), 'ag-list')).toBeUndefined();
    h.state.sidebarWidth = 268;
    expect(selectedAgents(h, ['t0', 't1'])).toEqual(['t1']);
  });
}

it('follows a remote session without a navigation pane by its exact terminal', async ({ onTestFinished }) => {
  const h = localInventory(2);
  onTestFinished(() => h.view.close());
  const row = h.snapshot.rows[1];
  const alias = 'box.invalid', address = `${alias}/t1`, pane = `${alias}/pane1`;
  // The pane service uses core IDs. Herdr's mirror uses the machine alias.
  row.target = { ...row.target, coreId: 'remote', alias, address: 'remote/t1' };
  row.owner = { ...row.owner, terminal: { ...row.owner.terminal, coreId: 'remote' } };
  row.machineKey = alias;
  const { agents, terminals, panes, feeds } = h.state;
  feeds.pop();
  Object.assign(agents[1], { address, pane });
  terminals.find((t: { address: string }) => t.address === 't1').address = address;
  Object.assign(panes[1], { terminal: address, pane });
  await h.ready();
  const selected = () => selectedAgents(h, ['core/t0', 'remote/t1']);
  expect(selected()).toEqual(['core/t0']);
  h.state.focus = { space: 'space', tab: 'tab1', pane, terminal: address, agent: 't0' };
  expect.soft(selected()).toEqual(['remote/t1']);
  await h.flush();
  expect.soft(selected()).toEqual(['remote/t1']);
  h.state.focus = { ...h.state.focus, pane: 'other.invalid/pane1', terminal: 'other.invalid/t1' };
  expect(selected()).toEqual([]);
});

it('follows live focus across machines and clears selection outside agents with unchanged inventory', async ({ onTestFinished }) => {
  const h = localInventory();
  onTestFinished(() => h.view.close());
  const { agents, panes, spaces, terminals, focus } = h.state;
  const machine = 'box.invalid', address = `${machine}/t0`, pane = `${machine}/pane0`;
  const remote = { space: 'remote', tab: 'remote-tab', pane };
  spaces.push({ id: remote.space, name: 'Remote', machine, tabs: [{ id: remote.tab, name: 'Remote' }] });
  agents.push({ ...agents[0], ...remote, address, space_name: 'Remote' });
  terminals.push({ ...terminals[0], address, labels: {} });
  panes.push({ ...panes[0], ...remote, terminal: address });
  agents[0].focused = panes[0].focused = true;
  focus.terminal = 't0';
  await h.ready();
  const selected = () => selectedAgents(h, ['core/t0', address]);
  expect(selected()).toEqual(['core/t0']);
  await h.flush();
  h.state.focus = { ...remote, terminal: address, agent: 't0' };
  expect.soft(selected()).toEqual([address]);
  await h.flush();
  expect.soft(selected()).toEqual([address]);
  h.state.focus = { ...remote, pane: null, terminal: address, agent: 't0' };
  expect.soft(selected()).toEqual([address]);
  h.state.focus = { ...focus, pane: 'shell', terminal: 'shell' };
  expect.soft(selected()).toEqual([]);
  h.state.focus = { ...focus, pane: 'mod', terminal: null };
  expect.soft(selected()).toEqual([]);
  h.state.focus = null;
  expect.soft(selected()).toEqual([]);
  h.state.focus = { ...focus, shown: address };
  expect(selected()).toEqual(['core/t0']);
});

it('updates local activity through a failed request and repeated old inventory, then accepts newer pane content', async () => {
  const h = localInventory();
  try {
    await h.ready();
    expect(h.parent()).toBe('working');
    expect(h.text(h.render())).toContain('Active 0');
    h.state.paneSnapshot = null;
    h.state.feeds[0] = h.idle;
    await h.refresh(21000);
    expect(h.view.spiderPaneUnavailable).toBe(true);
    expect(h.parent()).toBe('idle');
    expect(h.text(h.render())).toContain('1 finished');
    expect(h.text(h.render())).not.toContain('Active 0');
    h.toggle();
    expect(h.children()).toMatchObject([{ runId: 'live0', status: 'done', retained: true, action: { kind: 'pane' } }]);
    h.state.paneSnapshot = h.snapshot;
    h.state.feeds[0] = { ...h.idle, contentAt: h.idle.updatedAt, updatedAt: h.start + 26000 };
    await h.refresh(26000);
    expect(h.view.spiderPaneUnavailable).toBe(false);
    expect(h.children()[0].retained).toBe(true);
    h.toggle();
    expect(h.text(h.render())).toContain('1 finished');
    // Only the pane timestamp changes: the compressed content key is unchanged.
    h.state.paneSnapshot = { ...h.snapshot, rows: [{ ...h.snapshot.rows[0], updatedAt: h.start + 30000 }] };
    await h.refresh(31000);
    expect(h.parent()).toBe('working');
    expect(h.text(h.render())).toContain('Active 0');
    expect(h.text(h.render())).not.toContain('1 finished');
  } finally { await h.view.close(); }
});

it.each([1, undefined])('replaces all three old runs on an accent-only native terminal (created_ms: %s)', async created => {
  const h = localInventory();
  const row = h.snapshot.rows[0], terminal = h.state.terminals[0];
  terminal.labels = { 'spider.session-accent': 's0:#86efac' };
  if (created !== undefined) terminal.created_ms = created;
  row.owner.sessionFile = '/fixture/s0.jsonl';
  const running = Array.from({ length: 3 }, (_, i) => ({ runId: `old${i}`, name: `Old ${i}`, status: 'running' }));
  const saved = Array.from({ length: 50 }, (_, i) => ({ runId: `saved${i}`, name: `Saved ${i}`, status: 'done' }));
  row.children = [...running, ...saved];
  h.state.feeds = [];
  try {
    await h.ready();
    expect(h.text(h.render())).toEqual(expect.arrayContaining(['Old 0', 'Old 1', 'Old 2', '50 finished']));
    const rows = saved.map(run => ({ ...h.idle.runs.rows[0], id: run.runId, name: run.name }));
    h.state.feeds = [{ ...h.idle, runs: { rows, total: 53, truncated: true } }];
    await h.refresh(5000);
    expect(h.parent()).toBe('idle');
    expect(h.children()).toHaveLength(0);
    expect(h.text(h.render())).toContain('50 finished');
    h.toggle();
    expect(h.children().map((child: any) => child.runId)).toEqual(saved.map(run => run.runId));
    expect(h.children()[0].action).toMatchObject({ kind: 'pane' });
    h.toggle();
    await h.refresh(feed.FEED_DISCONNECT_MS + 1);
    expect(h.parent()).toBe('idle');
    expect(h.children()).toHaveLength(0);
  } finally { await h.view.close(); }
});

it.each([
  { reason: 'reused address', terminal: { created_ms: 2 } },
  { reason: 'finished terminal', terminal: { state: 'finished' } },
  { reason: 'other generation', terminal: { labels: { 'spider.owner-generation': 'other' } } },
  { reason: 'empty session label', terminal: { labels: { 'spider.session': '' } } },
  { reason: 'other target session', target: { identityLabels: { 'spider.session': 'other' } } },
  { reason: 'proxy target', target: { identityLabels: { 'spider.kind': 'pane-proxy' } } },
  { reason: 'missing creation time', target: { createdMs: undefined } },
  { reason: 'zero creation time', target: { createdMs: 0 } },
  { reason: 'creation after snapshot', target: { createdMs: 1_000_001 } },
  { reason: 'missing session file', sessionFile: null },
  { reason: 'other session file', sessionFile: '/fixture/other.jsonl' },
])('rejects an incomplete or conflicting native identity: $reason', async ({ terminal, target, sessionFile = '/fixture/s0.jsonl' }) => {
  const h = localInventory();
  const row = h.snapshot.rows[0];
  h.state.terminals[0] = { ...h.state.terminals[0], labels: {}, ...terminal };
  row.owner = { ...row.owner, sessionFile };
  Object.assign(row.target, target);
  h.idle.owner.sessionFile = sessionFile === null ? null : '/fixture/s0.jsonl';
  try {
    await h.ready();
    h.state.feeds = [h.idle];
    await h.refresh(5000);
    expect(h.parent()).toBe('working');
    expect(h.text(h.render())).toContain('Active 0');
  } finally { await h.view.close(); }
});

it('requires one local claim on the native terminal across pane rows and live feeds', async () => {
  const h = localInventory();
  const row = h.snapshot.rows[0], terminal = h.state.terminals[0];
  row.owner.sessionFile = '/fixture/s0.jsonl';
  terminal.labels = {};
  const other = { ...h.idle, sessionId: 'other', owner: { ...row.owner, sessionId: 'other' }, runs: { rows: [], total: 0, truncated: false } };
  try {
    await h.ready();
    h.state.feeds = [h.idle, other];
    await h.refresh(5000);
    expect(h.parent()).toBe('working');
    h.state.feeds = [h.idle];
    h.state.terminals = [terminal, { ...terminal, address: 'core/t0' }];
    await h.refresh(10000);
    expect(h.parent()).toBe('working');
    h.state.terminals = [terminal];
    h.state.paneSnapshot = { ...h.snapshot, rows: [row, { ...row, sessionId: 'other', owner: other.owner,
      target: { ...row.target, sessionId: 'other' }, children: [] }] };
    await h.refresh(15000);
    expect(h.parent()).toBe('working');
    h.state.paneSnapshot = h.snapshot;
    await h.refresh(20000);
    expect(h.parent()).toBe('idle');
  } finally { await h.view.close(); }
});

it.each(['old session label', 'no session file'])('keeps confirmed idle content past the pane content deadline: %s', async scenario => {
  const h = localInventory();
  const row = h.snapshot.rows[0];
  row.status = 'idle';
  if (scenario === 'old session label') row.target.identityLabels = { 'spider.session': 'prior' };
  if (scenario === 'no session file') h.state.terminals[0].labels = { 'spider.session-accent': 's0:#86efac' };
  try {
    await h.ready();
    const elapsed = feed.FEED_DISCONNECT_MS + 5000;
    h.state.feeds = [{ ...h.state.feeds[0], contentAt: h.start, updatedAt: h.start + elapsed }];
    await h.refresh(elapsed);
    expect(h.parent()).toBe('idle');
    expect(h.children()).toMatchObject([{ runId: 'live0', status: 'working' }]);

  } finally { await h.view.close(); }
});

it.each(['reader failure', 'older feed'])('does not count workers from expired pane data with %s', async scenario => {
  const h = localInventory();
  onTestFinished(() => h.view.close());
  await h.ready();
  h.find(h.render(), 'fold-left-core/t0').events.on_click({}, h.cx);
  const row = () => h.find(h.render(), 'ag-core/t0');
  expect(h.text(row())).toContain('1');
  // The pane service answers, but keeps returning the original row.
  if (scenario === 'reader failure') h.state.throwFeed = true;
  else h.state.feeds = [{ ...h.state.feeds[0], updatedAt: h.start - 1 }];
  await h.refresh(feed.FEED_DISCONNECT_MS + 1000);
  expect(h.text(row())).toContain('Disconnected');
  expect(h.text(row())).not.toContain('1');
  h.state.throwFeed = false;
  h.state.feeds = [{ ...h.idle, updatedAt: h.start + 26_000 }];
  await h.refresh(26_000);
  expect(h.text(row())).not.toContain('Disconnected');
});

it.each(['missing', 'closed', 'wrong generation', 'expired', 'unrelated error', 'owner read error'])('checks the local heartbeat independently of other owners: %s', async scenario => {
  const h = localInventory();
  try {
    await h.ready();
    if (scenario === 'missing' || scenario === 'owner read error') h.state.feeds = [];
    if (scenario === 'closed') h.state.feeds = [{ ...h.idle, lifecycle: 'closed' }];
    if (scenario === 'wrong generation') h.state.feeds = [{ ...h.idle, generation: 'other', owner: { ...h.idle.owner, generation: 'other' } }];
    if (scenario.endsWith('error')) h.state.errors = [{ source: scenario === 'owner read error' ? 's0' : 'other', message: 'Unavailable' }];
    await h.refresh(feed.FEED_DISCONNECT_MS + 1);
    expect(h.parent()).toBe('disconnected');
    expect(h.children()).toMatchObject([{ status: 'disconnected', retained: false }]);
    h.state.errors = [];
    h.state.feeds = [{ ...h.idle, updatedAt: h.start + 30000 }];
    await h.refresh(30000);
    expect(h.parent()).toBe('idle');
    expect(h.text(h.render())).toContain('1 finished');
  } finally { await h.view.close(); }
});

it('releases a conflicting claim when only the current owner renews its heartbeat', async () => {
  const h = localInventory();
  const other = { ...h.idle, updatedAt: h.start, sessionId: 'other', owner: { ...h.idle.owner, sessionId: 'other' } };
  try {
    await h.ready();
    h.state.feeds = [h.idle, other];
    await h.refresh(feed.FEED_DISCONNECT_MS);
    expect(h.parent()).toBe('working');
    h.clock.mockReturnValue(h.start + feed.FEED_DISCONNECT_MS + 1);
    h.render(); await h.flush();
    expect(h.parent()).toBe('idle');
    expect(h.text(h.render())).toContain('1 finished');
  } finally { await h.view.close(); }
});

it('drops the cached right-click handler when a child becomes display-only despite identical null actions', async () => {
  const h = localInventory();
  h.state.noChildAction = true;
  const rightClick = () => h.find(h.render(), 'sub-run:s0:live0').mouseEvents?.['on_mouse_down:right'];
  try {
    await h.ready();
    expect(h.children()[0].action).toBeNull();
    expect(rightClick()).toBeTypeOf('function');
    h.state.paneSnapshot = { ...h.snapshot, rows: [{ ...h.snapshot.rows[0], children: [] }] };
    h.state.feeds = [{ ...h.state.feeds[0], updatedAt: h.start + 5000 }];
    await h.refresh(5000);
    expect(rightClick()).toBeUndefined();
    h.state.paneSnapshot = h.snapshot;
    await h.refresh(10000);
    expect(rightClick()).toBeTypeOf('function');
  } finally { await h.view.close(); }
});

it('never falls back to stale running rows when the newer feed has inconsistent history', async () => {
  const h = localInventory();
  try {
    await h.ready();
    h.state.feeds = [{ ...h.idle, runs: { ...h.idle.runs, total: 2 } }];
    await h.refresh(feed.FEED_DISCONNECT_MS + 1);
    expect(h.parent()).toBe('disconnected');
    expect(h.children()).toMatchObject([{ status: 'disconnected', retained: false }]);
    expect(h.text(h.render())).not.toContain('1 finished');
  } finally { await h.view.close(); }
});

it('drops displaced activity but keeps active runs and capped history across a suspended model build', async () => {
  const h = localInventory(9);
  try {
    await h.ready(); h.render(); await h.flush();
    h.state.agents[1].title = 'Changed'; h.render(); await h.step();
    expect(h.view.spiderRefreshBuilding).toBe(true);
    const run = h.idle.runs.rows[0];
    h.state.feeds[0] = { ...h.idle, runs: { total: 60, truncated: true, rows: [
      { ...run, id: 'new', name: 'Still running', status: 'running', finishedAt: null },
      ...Array.from({ length: 50 }, (_, i) => ({ ...run, id: `saved${i}`, name: `Saved ${i}` })),
    ] } };
    await h.refresh(5000);
    const text = h.text(h.render());
    expect(text).not.toContain('Active 0');
    expect(text).toEqual(expect.arrayContaining(['50 finished', 'Still running', 'Active 1']));
    expect(h.children()).toMatchObject([{ runId: 'new', status: 'working', action: null }]);
    const passive = h.find(h.render(), 'sub-run:s0:new');
    expect(passive.events.on_click).toBeUndefined();
    expect(passive.mouseEvents?.['on_mouse_down:right']).toBeUndefined();
    h.toggle();
    expect(h.children()).toHaveLength(51);
    expect(h.text(h.render())).toContain('Saved 49');
    h.toggle();
    expect(h.text(h.render())).toContain('50 finished');
    expect(h.view.spiderPaneIndex.sources.get('s0').children[0].runId).toBe('live0');
    const { runs } = h.state.feeds[0];
    h.state.feeds[0] = { ...h.idle, revision: 3, updatedAt: h.start + 10000, runs: { ...runs, rows: runs.rows.slice(1) } };
    await h.refresh(10000);
    expect(h.children()).toHaveLength(0);
    expect(h.text(h.render())).toContain('50 finished');
  } finally { await h.view.close(); }
});

it('does not let a heartbeat, conflicting owner or ambiguous feed replace local inventory', async () => {
  const h = localInventory();
  try {
    await h.ready();
    const { idle, start } = h, { owner } = idle;
    const cases = [[], [{ ...idle, contentAt: start - 1 }], [{ ...idle, contentAt: start }], [idle, idle],
      [{ ...idle, lifecycle: 'closed' }], [{ ...idle, updatedAt: start + 6000 }],
      [{ ...idle, generation: 'other', owner: { ...owner, generation: 'other' } }],
      [{ ...idle, owner: { ...owner, sessionId: 's1' } }],
      ...[{ coreId: 'remote' }, { terminalId: 't1' }, { address: 'remote/t0' }, { socket: 'other' }, { sessionNamespace: 'other' }].map(change =>
        [{ ...idle, owner: { ...owner, terminal: { ...owner.terminal, ...change } } }]),
      [{ ...idle, runs: { ...idle.runs, rows: [{ ...idle.runs.rows[0], ownerSessionId: 's1' }] } }]];
    for (const feeds of cases) {
      h.state.feeds = feeds; h.view.spiderReloadAt = -Infinity;
      await h.refresh(5000);
      expect(h.parent()).toBe('working');
      expect(h.text(h.render())).toContain('Active 0');
    }
    h.state.feeds = [{ ...idle, revision: 3 }];
    h.state.terminals[0].labels['spider.kind'] = 'subagent-viewer';
    await h.refresh(10000);
    expect(h.parent()).toBe('working');
    h.state.terminals[0].labels = { 'spider.session': 's1' };
    h.view.spiderReloadAt = -Infinity;
    await h.refresh(10000);
    expect(h.parent()).toBe('working');
    h.state.terminals[0].labels['spider.session'] = 's0';
    await h.refresh(15000);
    expect(h.parent()).toBe('idle');
  } finally { await h.view.close(); }
});

it('skips unchanged pane rows between refreshes but expires local activity without another reply', async () => {
  const h = localInventory();
  try {
    h.state.feeds = [];
    await h.ready(); h.render(); await h.flush();
    const indexed = h.view.spiderPaneIndex.snapshot;
    let reads = 0;
    indexed.rows = new Proxy(indexed.rows, { get(rows, key, receiver) {
      if (key === Symbol.iterator || key === '0') reads++;
      return Reflect.get(rows, key, receiver);
    } });
    h.render(); await h.flush();
    expect(reads).toBe(0);
    expect(h.parent()).toBe('working');
    h.clock.mockReturnValue(h.start + feed.FEED_DISCONNECT_MS + 1);
    h.render(); await h.flush();
    expect(h.parent()).toBe('disconnected');
  } finally { await h.view.close(); }
});

it('marks stale local activity disconnected without counting it as finished or changing remote rows', async () => {
  const h = localInventory(2);
  const remote = h.snapshot.rows[1];
  remote.owner = { ...remote.owner, terminal: { ...remote.owner.terminal, coreId: 'remote' } };
  remote.target = { ...remote.target, coreId: 'remote', alias: 'box.invalid', address: 'box.invalid/t1' };
  remote.machineKey = 'remote';
  try {
    await h.ready();
    await h.refresh(feed.FEED_DISCONNECT_MS + 1);
    expect(h.parent()).toBe('disconnected');
    expect(h.children()).toMatchObject([{ status: 'disconnected', retained: false }]);
    expect(h.text(h.render())).toContain('Active 0');
    expect(h.text(h.render())).not.toContain('1 finished');
    expect(h.view.spiderModel.list.find((a: any) => a.navigation.sessionId === 's1').status).toBe('working');
    expect(h.text(h.render())).toContain('Active 1');
  } finally { await h.view.close(); }
});

it('projects a large owner history without repeatedly traversing the history', () => {
  const h = fixture('0.1.21', 1, 400);
  let reads = 0;
  const source = h.state.feeds[0];
  const rows = new Proxy(source.runs.rows, { get(target, key, receiver) {
    if (typeof key === 'string' && /^\d+$/.test(key)) reads++;
    return Reflect.get(target, key, receiver);
  } });
  const input = { ...source, runs: { ...source.runs, rows } };
  const result = children.projectAgentChildren([], [input], 't0', HerdrLabelContract, { now: Date.now(), completedRows: 50 });
  expect(result).toHaveLength(51);
  expect(result[0]).toMatchObject({ key: 'live0', status: 'working' });
  expect(reads).toBeLessThan(10000);
  void h.view.close();
});

it('counts collapsed finished runs without projecting their rows', () => {
  const h = fixture('0.1.21', 1, 400);
  const summary: { hiddenFinished?: number } = {};
  const rows = children.projectAgentChildren(h.state.terminals, h.state.feeds, 't0', HerdrLabelContract,
    { now: Date.now(), completedRows: 50, finishedSummary: summary });
  expect(rows.map(row => row.key)).toContain('live0');
  expect(rows.filter(row => row.retained)).toHaveLength(0);
  expect(summary.hiddenFinished).toBe(50);
  void h.view.close();
});

it.each([['run0-0', 2, true], ['run0-3', 2, false], ['run0-3', 4, true]] as const)(
  'retains a finished run %s only when its live child and retention require it', (runId, limit, retained) => {
    const h = fixture('0.1.21', 1, 4), now = Date.now();
    h.state.terminals.push({ address: 'remote/job', parent: 't0', state: 'live', status: 'working',
      labels: { 'spider.kind': 'exec', 'spider.session': 's0', 'spider.job': 'job', 'spider.run': runId, 'spider.machine': 'box-1.invalid' } });
    const options = { now, completedRows: limit }, summary: { hiddenFinished?: number } = {};
    const full = children.projectAgentChildren(h.state.terminals, h.state.feeds, 't0', HerdrLabelContract, options);
    const visible = children.projectAgentChildren(h.state.terminals, h.state.feeds, 't0', HerdrLabelContract, { ...options, finishedSummary: summary });
    expect(visible.find(row => row.key === 'job')?.parentKey).toBe(full.find(row => row.key === 'job')?.parentKey);
    expect(visible.some(row => row.key === runId)).toBe(retained);
    expect(summary.hiddenFinished).toBe(limit - Number(retained));
    void h.view.close();
  },
);

it('counts deduplicated finished runs and respects equal-time retention ties', () => {
  const h = fixture('0.1.21', 1, 4), now = Date.now(), runs = h.state.feeds[0].runs.rows;
  for (const run of runs.slice(1)) run.finishedAt = now - 1000;
  runs.push({ ...runs[1], name: 'duplicate' });
  h.state.terminals.push({ address: 'remote/job', parent: 't0', state: 'live', status: 'working',
    labels: { 'spider.kind': 'exec', 'spider.session': 's0', 'spider.job': 'job', 'spider.run': 'run0-3', 'spider.machine': 'box-1.invalid' } });
  const options = { now, completedRows: 2 }, summary: { hiddenFinished?: number } = {};
  const full = children.projectAgentChildren(h.state.terminals, h.state.feeds, 't0', HerdrLabelContract, options);
  const visible = children.projectAgentChildren(h.state.terminals, h.state.feeds, 't0', HerdrLabelContract, { ...options, finishedSummary: summary });
  expect(full.filter(row => row.retained).map(row => row.key)).toEqual(['run0-0', 'run0-1']);
  expect(visible.find(row => row.key === 'job')?.parentKey).toBeNull();
  expect(summary.hiddenFinished).toBe(2);
  void h.view.close();
});

it('preserves visible row order when a finished duplicate becomes active', () => {
  const h = fixture('0.1.21', 1, 0), now = Date.now(), active = h.state.feeds[0].runs.rows[0];
  h.state.feeds[0].runs.rows = [{ ...active, status: 'done', finishedAt: now - 1000 }, active];
  h.state.terminals.push({ address: 'remote/job', parent: 't0', state: 'live', status: 'working',
    labels: { 'spider.kind': 'exec', 'spider.session': 's0', 'spider.job': 'job', 'spider.machine': 'box-1.invalid' } });
  const options = { now, completedRows: 50 }, summary: { hiddenFinished?: number } = {};
  const full = children.projectAgentChildren(h.state.terminals, h.state.feeds, 't0', HerdrLabelContract, options);
  const compact = children.projectAgentChildren(h.state.terminals, h.state.feeds, 't0', HerdrLabelContract, { ...options, finishedSummary: summary });
  expect(full.map(row => row.key)).toEqual(['live0', 'job']);
  expect(compact.map(row => row.key)).toEqual(full.map(row => row.key));
  void h.view.close();
});

it('does not count a retained terminal hidden under a folded finished run', () => {
  const h = fixture('0.1.21', 1, 4), now = Date.now();
  h.state.terminals.push({ address: 'remote/old-console', parent: 't0', state: 'finished', status: 'idle', finishedAt: now - 2000,
    labels: { 'spider.kind': 'remote-console', 'spider.session': 's0', 'spider.run': 'run0-0', 'spider.machine': 'box-1.invalid' } });
  const summary: { hiddenFinished?: number } = {};
  const rows = children.projectAgentChildren(h.state.terminals, h.state.feeds, 't0', HerdrLabelContract,
    { now, completedRows: 50, finishedSummary: summary, folded: new Set(['run0-0']), expandedConsoles: new Set() });
  expect(rows.filter(row => row.retained)).toHaveLength(0);
  expect(summary.hiddenFinished).toBe(4);
  void h.view.close();
});

it('counts deferred history only through expanded subagent ancestors', () => {
  const h = fixture('0.1.21', 1, 0), first = h.state.feeds[0].runs.rows[0], now = Date.now();
  for (const [id, parent] of [['done-parent', 'v0'], ['done-child', 'done-parent-viewer']] as const) {
    h.state.feeds[0].runs.rows.push({ ...first, id, status: 'done', finishedAt: now - 1000, viewer: `${id}-viewer` });
    h.state.terminals.push({ address: `${id}-viewer`, parent, state: 'finished', status: 'idle', finishedAt: now - 1000, exitCode: 0, reason: 'exited',
      labels: { 'spider.kind': 'subagent-viewer', 'spider.session': 's0', 'spider.run': id } });
  }
  const count = (expandedSubagents: string[]) => {
    const summary: { hiddenFinished?: number } = {};
    children.projectAgentChildren(h.state.terminals, h.state.feeds, 't0', HerdrLabelContract,
      { now, finishedSummary: summary, expandedSubagents: new Set(expandedSubagents) });
    return summary.hiddenFinished;
  };
  expect(count([])).toBe(0);
  expect(count(['done-parent'])).toBe(0);
  expect(count(['live0'])).toBe(1);
  expect(count(['live0', 'done-parent'])).toBe(2);
  void h.view.close();
});

it('can resolve parked owners without projecting their children', () => {
  const h = fixture('0.1.21', 1, 48);
  h.state.agents[0].pane = null;
  h.state.panes = [];
  const snapshot = { ...h.state, coreId: 'core', destination: null, contract: HerdrLabelContract,
    machines: [{ name: null, layout: 'ready' }], now: Date.now(), completedRows: 50, completedHours: 24 };
  const owners = navigation.projectNavigation({ ...snapshot, includeChildren: false });
  expect(owners).toHaveLength(1);
  expect(owners[0]).toMatchObject({ kind: 'agent', sessionId: 's0', pane: null, name: 'Owner 0' });
  void h.view.close();
});

it('0.1.18 sidebar insets Agents and draws a square child branch', async () => {
  const h = fixture('0.1.21', 1, 0);
  const nodes = (node: any): any[] => node && typeof node === 'object' ? [node, ...(node.items ?? []).flatMap(nodes)] : [];
  try {
    await h.ready();
    const root = h.render();
    expect(root.styles.pt).toEqual([8]);
    expect(root.styles.border_t).toBeUndefined();
    const child = nodes(root).find(node => node.styles.id?.[0] === 'sub-live0');
    expect(child).toBeDefined();
    const parts = nodes(child).filter(node => node.styles.bg?.[0] === '#3a3a3d');
    const horizontal = parts.find(node => node.styles.h?.[0] === 1);
    const vertical = parts.find(node => node.styles.w?.[0] === 1);
    expect(horizontal).toBeDefined();
    expect(vertical).toBeDefined();
    expect(horizontal.styles.left).toEqual(vertical.styles.left);
    expect(horizontal.styles.rounded_bl).toBeUndefined();
  } finally { await h.view.close(); }
});

for (const version of ['0.1.21'] as const) {
  it(`${version}: bounds saved expansions and prunes only after a complete feed load`, async () => {
    const h = fixture(version, 1, 0), first = h.state.feeds[0].runs.rows[0];
    const find = (node: any, id: string): any => node?.styles?.id?.[0] === id ? node : node?.items?.map((item: any) => find(item, id)).find(Boolean);
    for (let i = 0; i < 250; i++) {
      const id = `saved-${i}`, viewer = `viewer-${i}`;
      h.state.feeds[0].runs.rows.push({ ...first, id, viewer });
      h.state.terminals.push({ address: viewer, parent: 't0', state: 'live', status: 'working',
        labels: { 'spider.kind': 'subagent-viewer', 'spider.session': 's0', 'spider.run': id } },
      { address: `native-${i}`, parent: viewer, state: 'live', status: 'idle', labels: {} });
    }
    h.state.feeds[0].runs.total = h.state.feeds[0].runs.rows.length;
    try {
      await h.ready();
      for (let i = 0; i < 250; i++) find(h.render(), `child-fold-saved-${i}`).events.on_click({}, h.cx);
      const saved = () => JSON.parse(h.storage.get('spider.subagents.expanded')!);
      expect(saved()).toEqual(Array.from({ length: 200 }, (_, i) => `saved-${i + 50}`));
      // Finished runs remain in the feed and still preserve their expansion.
      for (const run of h.state.feeds[0].runs.rows.slice(1)) { run.status = 'done'; run.finishedAt = Date.now(); }
      h.state.feeds[0].revision++; h.view.spiderReloadAt = -Infinity;
      await h.view.reloadSpiderFeeds(); h.view.spiderRequestRefresh(); await h.flush();
      expect(saved()).toHaveLength(200);
      // One incomplete run list must not remove keys from the other feeds either.
      h.state.feeds[0].runs.rows = [first]; h.state.feeds[0].runs.total = 1; h.state.feeds[0].runs.truncated = true;
      h.state.feeds[0].revision++; h.view.spiderReloadAt = -Infinity;
      await h.view.reloadSpiderFeeds(); h.view.spiderRequestRefresh(); await h.flush();
      expect(saved()).toHaveLength(200);
      h.state.feeds[0].runs.truncated = false; h.state.feeds[0].revision++;
      h.view.spiderReloadAt = -Infinity; await h.view.reloadSpiderFeeds(); h.view.spiderRequestRefresh(); await h.flush();
      expect(saved()).toEqual([]);
    } finally { await h.view.close(); }
  });

  it(`${version}: limits an oversized saved list when the view loads`, async () => {
    const h = fixture(version, 1, 0), keys = Array.from({ length: 250 }, (_, i) => `key-${i}`);
    let loaded: any, again: any;
    try {
      await h.ready(); h.storage.set('spider.subagents.expanded', JSON.stringify(keys));
      loaded = new h.view.constructor(); loaded.init({}, h.cx);
      expect(JSON.parse(h.storage.get('spider.subagents.expanded')!)).toEqual(keys.slice(-200));
      const writes = h.storageWrites.filter(([key]) => key === 'spider.subagents.expanded').length;
      again = new h.view.constructor(); again.init({}, h.cx);
      expect(h.storageWrites.filter(([key]) => key === 'spider.subagents.expanded')).toHaveLength(writes);
    } finally { await again?.close(); await loaded?.close(); await h.view.close(); }
  });

  it(`${version}: one truncated feed protects keys across every feed`, async () => {
    const h = fixture(version, 2, 0);
    const find = (node: any, id: string): any => node?.styles?.id?.[0] === id ? node : node?.items?.map((item: any) => find(item, id)).find(Boolean);
    for (let i = 0; i < 2; i++) h.state.terminals.push({ address: `native-${i}`, parent: `v${i}`, state: 'live', status: 'idle', labels: {} });
    const refresh = async () => {
      h.state.feeds[0].revision++; h.state.feeds[1].revision++; h.view.spiderReloadAt = -Infinity;
      await h.view.reloadSpiderFeeds(); h.view.spiderRequestRefresh(); await h.flush();
    };
    try {
      await h.ready();
      for (let i = 0; i < 2; i++) find(h.render(), `child-fold-live${i}`).events.on_click({}, h.cx);
      expect(JSON.parse(h.storage.get('spider.subagents.expanded')!)).toEqual(['live0', 'live1']);
      h.state.feeds[0].runs.rows = []; h.state.feeds[0].runs.total = 0; h.state.feeds[1].runs.truncated = true;
      await refresh();
      expect(JSON.parse(h.storage.get('spider.subagents.expanded')!)).toEqual(['live0', 'live1']);
      h.state.feeds[1].runs.truncated = false; h.state.feeds[1].runs.total = 2; await refresh();
      expect(JSON.parse(h.storage.get('spider.subagents.expanded')!)).toEqual(['live0', 'live1']);
      h.state.feeds[1].runs.total = 1; await refresh();
      expect(JSON.parse(h.storage.get('spider.subagents.expanded')!)).toEqual(['live1']);
    } finally { await h.view.close(); }
  });

  it(`${version}: retains saved keys through feed errors and prunes them after recovery`, async () => {
    const h = fixture(version, 1, 0), first = h.state.feeds[0].runs.rows[0];
    const find = (node: any, id: string): any => node?.styles?.id?.[0] === id ? node : node?.items?.map((item: any) => find(item, id)).find(Boolean);
    h.state.terminals.push({ address: 'child', parent: 'v0', state: 'live', status: 'idle', labels: {} });
    const refresh = async () => {
      h.state.feeds[0].revision++; h.view.spiderReloadAt = -Infinity;
      await h.view.reloadSpiderFeeds(); h.view.spiderRequestRefresh(); await h.flush();
    };
    try {
      await h.ready(); find(h.render(), 'child-fold-live0').events.on_click({}, h.cx);
      const writes = () => h.storageWrites.filter(([key]) => key === 'spider.subagents.expanded').length;
      expect(writes()).toBe(1);
      await refresh(); expect(writes()).toBe(1);
      h.state.feeds[0].runs.rows = []; h.state.feeds[0].runs.total = 0; h.state.errors = [{ source: 's0', message: 'read failed' }];
      await refresh(); expect(h.storage.get('spider.subagents.expanded')).toBe('["live0"]');
      expect(writes()).toBe(1);
      h.state.errors = []; h.state.feeds[0].runs.rows = [first]; h.state.feeds[0].runs.total = 1; await refresh();
      h.state.feeds[0].runs.rows = []; h.state.feeds[0].runs.total = 0; h.state.throwFeed = true; await refresh();
      h.view.spiderFeedError = null; h.view.spiderModel.inputKey = null;
      h.view.spiderRequestRefresh(); await h.flush();
      expect(h.storage.get('spider.subagents.expanded')).toBe('["live0"]');
      h.state.throwFeed = false; await refresh();
      expect(h.storage.get('spider.subagents.expanded')).toBe('[]');
      expect(writes()).toBe(2);
    } finally { await h.view.close(); }
  });

  it(`${version}: defers saved-key pruning until after the first render`, async () => {
    const h = fixture(version, 1, 0);
    let reloaded: any;
    try {
      await h.ready();
      h.storage.set('spider.subagents.expanded', '["gone"]');
      reloaded = new h.view.constructor(); reloaded.init({}, h.cx);
      reloaded.spiderFeeds = h.state.feeds; reloaded.spiderFeedComplete = true;
      reloaded.render(h.cx);
      expect(h.storage.get('spider.subagents.expanded')).toBe('["gone"]');
      await h.flush();
      expect(h.storage.get('spider.subagents.expanded')).toBe('[]');
    } finally { await reloaded?.close(); await h.view.close(); }
  });

  it(`${version}: finished count follows subagent expansion`, async () => {
    const h = fixture(version, 1, 0), first = h.state.feeds[0].runs.rows[0], now = Date.now();
    const find = (node: any, id: string): any => node?.styles?.id?.[0] === id ? node : node?.items?.map((item: any) => find(item, id)).find(Boolean);
    h.state.feeds[0].runs.rows.push({ ...first, id: 'nested-done', name: 'Nested done', status: 'done', finishedAt: now - 1000, viewer: 'nested-viewer' },
      { ...first, id: 'root-done', name: 'Root done', status: 'done', finishedAt: now - 1000, viewer: null });
    h.state.terminals.push({ address: 'nested-viewer', parent: 'v0', state: 'finished', status: 'idle', finishedAt: now - 1000, exitCode: 0, reason: 'exited',
      labels: { 'spider.kind': 'subagent-viewer', 'spider.session': 's0', 'spider.run': 'nested-done' } });
    try {
      await h.ready(); let root = h.render();
      expect(h.text(root)).toContain('1 finished');
      find(root, 'child-fold-live0').events.on_click({}, h.cx); await h.flush(); root = h.render();
      expect(h.text(root)).toContain('2 finished');
      find(root, 'finished-toggle-t0').events.on_click({}, h.cx); root = h.render();
      expect(find(root, 'sub-root-done')).toBeDefined();
      expect(find(root, 'sub-nested-done')).toBeDefined();
      find(root, 'finished-toggle-t0').events.on_click({}, h.cx); await h.flush(); root = h.render();
      find(root, 'child-fold-live0').events.on_click({}, h.cx); await h.flush(); root = h.render();
      expect(h.text(root)).toContain('1 finished');
    } finally { await h.view.close(); }
  });

  it(`${version}: a leaf has no chevron, stays aligned, and gains and loses one with a child`, async () => {
    const h = fixture(version, 1, 0), first = h.state.feeds[0].runs.rows[0];
    const find = (node: any, id: string): any => node?.styles?.id?.[0] === id ? node : node?.items?.map((item: any) => find(item, id)).find(Boolean);
    h.state.feeds[0].runs.rows.push({ ...first, id: 'peer', name: 'Peer', viewer: 'peer-viewer' });
    h.state.terminals.push({ address: 'peer-viewer', parent: 't0', state: 'live', status: 'working',
      labels: { 'spider.kind': 'subagent-viewer', 'spider.session': 's0', 'spider.run': 'peer' } },
    { address: 'peer-child', parent: 'peer-viewer', state: 'live', status: 'idle', labels: {} });
    const child = { address: 'new-child', parent: 'v0', state: 'live', status: 'idle', labels: {} };
    try {
      await h.ready(); let root = h.render();
      expect(find(root, 'child-fold-live0')).toBeUndefined();
      expect(find(root, 'child-fold-peer')).toBeDefined();
      expect(find(root, 'sub-live0').styles.pl?.[0]).toEqual(expect.any(Number));
      expect(find(root, 'sub-live0').styles.pl).toEqual(find(root, 'sub-peer').styles.pl);
      h.state.terminals.push(child); h.render(); await h.flush(); root = h.render();
      expect(find(root, 'child-fold-live0')?.styles.tooltip?.[0]).toBe('Show children');
      find(root, 'child-fold-live0').events.on_click({}, h.cx); root = h.render();
      expect(find(root, 'sub-new-child')).toBeDefined();
      find(root, 'child-fold-live0').events.on_click({}, h.cx); await h.flush();
      h.state.terminals = h.state.terminals.filter((terminal: any) => terminal !== child);
      h.render(); await h.flush(); root = h.render();
      expect(find(root, 'child-fold-live0')).toBeUndefined();
    } finally { await h.view.close(); }
  });

  it.each(['run', 'console'] as const)(`${version}: a projected %s can be revealed from its parent`, async kind => {
    const h = fixture(version, 1, 0), first = h.state.feeds[0].runs.rows[0];
    const find = (node: any, id: string): any => node?.styles?.id?.[0] === id ? node : node?.items?.map((item: any) => find(item, id)).find(Boolean);
    try {
      await h.ready(); expect(find(h.render(), 'child-fold-live0')).toBeUndefined();
      if (kind === 'run') {
        h.state.feeds[0].runs.rows.push({ ...first, id: 'nested-live', name: 'Nested live', viewer: 'nested-live-viewer' });
        h.state.terminals.push({ address: 'nested-live-viewer', parent: 'v0', state: 'live', status: 'working',
          labels: { 'spider.kind': 'subagent-viewer', 'spider.session': 's0', 'spider.run': 'nested-live' } });
        h.state.feeds[0].revision++; h.view.spiderReloadAt = -Infinity;
        await h.view.reloadSpiderFeeds(); h.view.spiderRequestRefresh(); await h.flush();
      } else {
        h.state.terminals.push({ address: 'local-console', parent: 't0', state: 'live', status: 'idle',
          labels: { 'spider.kind': 'remote-console', 'spider.session': 's0', 'spider.run': 'live0' } });
        h.render(); await h.flush();
      }
      let root = h.render();
      expect(find(root, 'child-fold-live0')).toBeDefined();
      find(root, 'child-fold-live0').events.on_click({}, h.cx); await h.flush(); root = h.render();
      if (kind === 'run') expect(find(root, 'sub-nested-live')).toBeDefined();
      else {
        const group = `console-group:${encodeURIComponent(`console-group:${JSON.stringify(['t0', 'live0'])}`)}`;
        expect(find(root, group)).toBeDefined();
        find(root, group).events.on_click({}, h.cx); root = h.render();
        expect(find(root, 'sub-console:local-console')).toBeDefined();
      }
    } finally { await h.view.close(); }
  });

  it(`${version}: an unavailable hidden console alone does not make a subagent expandable`, async () => {
    const h = fixture(version, 1, 0);
    const find = (node: any, id: string): any => node?.styles?.id?.[0] === id ? node : node?.items?.map((item: any) => find(item, id)).find(Boolean);
    try {
      await h.ready();
      h.state.terminals.push({ address: 'box-1.invalid/console', parent: 't0', state: 'live', status: 'idle',
        labels: { 'spider.kind': 'remote-console', 'spider.session': 's0', 'spider.run': 'live0', 'spider.machine': 'box-1.invalid' } });
      h.render(); await h.flush();
      expect(find(h.render(), 'child-fold-live0')).toBeUndefined();
      const available = { address: 'local-console', parent: 't0', state: 'live', status: 'idle',
        labels: { 'spider.kind': 'remote-console', 'spider.session': 's0', 'spider.run': 'live0' } };
      h.state.terminals.push(available); h.render(); await h.flush(); let root = h.render();
      find(root, 'child-fold-live0').events.on_click({}, h.cx); await h.flush(); root = h.render();
      const group = `console-group:${encodeURIComponent(`console-group:${JSON.stringify(['t0', 'live0'])}`)}`;
      expect(find(root, group)).toBeDefined();
      find(root, group).events.on_click({}, h.cx); root = h.render();
      expect(find(root, 'sub-console:local-console')).toBeDefined();
      expect(find(root, 'sub-console:box-1.invalid/console')).toBeDefined();
      find(root, 'child-fold-live0').events.on_click({}, h.cx); await h.flush();
      h.state.terminals = h.state.terminals.filter((terminal: any) => terminal !== available);
      h.render(); await h.flush();
      expect(find(h.render(), 'child-fold-live0')).toBeUndefined();
    } finally { await h.view.close(); }
  });

  it(`${version}: a retained console makes its parent expandable through finished history`, async () => {
    const h = fixture(version, 1, 0), now = Date.now();
    const find = (node: any, id: string): any => node?.styles?.id?.[0] === id ? node : node?.items?.map((item: any) => find(item, id)).find(Boolean);
    h.state.terminals.push({ address: 'old-console', parent: 't0', state: 'finished', status: 'idle', finishedAt: now - 1000, exitCode: 0, reason: 'exited',
      labels: { 'spider.kind': 'remote-console', 'spider.session': 's0', 'spider.run': 'live0' } });
    try {
      await h.ready(); let root = h.render();
      expect(find(root, 'child-fold-live0')).toBeDefined();
      find(root, 'child-fold-live0').events.on_click({}, h.cx); await h.flush(); root = h.render();
      expect(h.text(root)).toContain('1 finished');
      find(root, 'finished-toggle-t0').events.on_click({}, h.cx); await h.flush(); root = h.render();
      const group = `console-group:${encodeURIComponent(`console-group:${JSON.stringify(['t0', 'live0'])}`)}`;
      expect(find(root, group)).toBeDefined();
      find(root, group).events.on_click({}, h.cx); root = h.render();
      expect(find(root, 'sub-console:old-console')).toBeDefined();
    } finally { await h.view.close(); }
  });

  it(`${version}: showing finished history exposes an otherwise hidden console group`, async () => {
    const h = fixture(version, 1, 0), first = h.state.feeds[0].runs.rows[0];
    const find = (node: any, id: string): any => node?.styles?.id?.[0] === id ? node : node?.items?.map((item: any) => find(item, id)).find(Boolean);
    h.state.feeds[0].runs.rows.push({ ...first, id: 'root-done', status: 'done', finishedAt: Date.now() - 1000, viewer: null });
    h.state.terminals.push({ address: 'box-1.invalid/console', parent: 't0', state: 'live', status: 'idle',
      labels: { 'spider.kind': 'remote-console', 'spider.session': 's0', 'spider.run': 'live0', 'spider.machine': 'box-1.invalid' } });
    try {
      await h.ready(); let root = h.render();
      expect(find(root, 'child-fold-live0')).toBeUndefined();
      find(root, 'finished-toggle-t0').events.on_click({}, h.cx); await h.flush(); root = h.render();
      expect(find(root, 'child-fold-live0')).toBeDefined();
      find(root, 'child-fold-live0').events.on_click({}, h.cx); await h.flush(); root = h.render();
      const group = `console-group:${encodeURIComponent(`console-group:${JSON.stringify(['t0', 'live0'])}`)}`;
      expect(find(root, group)).toBeDefined();
    } finally { await h.view.close(); }
  });

  it(`${version}: the chevron follows which finished run retention selects`, async () => {
    const h = fixture(version, 1, 0), first = h.state.feeds[0].runs.rows[0], now = Date.now();
    const find = (node: any, id: string): any => node?.styles?.id?.[0] === id ? node : node?.items?.map((item: any) => find(item, id)).find(Boolean);
    const rootDone = { ...first, id: 'root-done', status: 'done', finishedAt: now - 1000, viewer: null };
    const nestedDone = { ...first, id: 'nested-done', status: 'done', finishedAt: now - 2000, viewer: 'nested-viewer' };
    const nestedViewer = { address: 'nested-viewer', parent: 'v0', state: 'finished', status: 'idle', finishedAt: now - 2000, exitCode: 0, reason: 'exited',
      labels: { 'spider.kind': 'subagent-viewer', 'spider.session': 's0', 'spider.run': 'nested-done' } };
    h.config.retention.completedRows = 1;
    h.state.feeds[0].runs.rows.push(rootDone, nestedDone); h.state.terminals.push(nestedViewer);
    const refresh = async () => {
      h.state.feeds[0].revision++; h.view.spiderReloadAt = -Infinity;
      await h.view.reloadSpiderFeeds(); h.view.spiderRequestRefresh(); await h.flush();
    };
    try {
      await h.ready(); expect(find(h.render(), 'child-fold-live0')).toBeUndefined();
      nestedDone.finishedAt = now - 500; nestedViewer.finishedAt = nestedDone.finishedAt;
      await refresh(); expect(find(h.render(), 'child-fold-live0')).toBeDefined();
      rootDone.finishedAt = now - 100; await refresh();
      expect(find(h.render(), 'child-fold-live0')).toBeUndefined();
    } finally { await h.view.close(); }
  });

  it(`${version}: the last summarized child's chevron expires with retention`, async () => {
    const now = Date.now(), clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    const h = fixture(version, 1, 0), first = h.state.feeds[0].runs.rows[0];
    const find = (node: any, id: string): any => node?.styles?.id?.[0] === id ? node : node?.items?.map((item: any) => find(item, id)).find(Boolean);
    h.config.retention.completedHours = 0.001;
    h.state.feeds[0].runs.rows.push({ ...first, id: 'nested-done', status: 'done', finishedAt: now - 1000, viewer: 'nested-viewer' });
    h.state.terminals.push({ address: 'nested-viewer', parent: 'v0', state: 'finished', status: 'idle', finishedAt: now - 1000, exitCode: 0, reason: 'exited',
      labels: { 'spider.kind': 'subagent-viewer', 'spider.session': 's0', 'spider.run': 'nested-done' } });
    try {
      await h.ready(); expect(find(h.render(), 'child-fold-live0')).toBeDefined();
      clock.mockReturnValue(now + 3000); h.render(); await h.flush();
      expect(find(h.render(), 'child-fold-live0')).toBeUndefined();
    } finally { await h.view.close(); }
  });

  it(`${version}: a summarized descendant makes its parent expandable until it is removed`, async () => {
    const h = fixture(version, 1, 0), first = h.state.feeds[0].runs.rows[0];
    const find = (node: any, id: string): any => node?.styles?.id?.[0] === id ? node : node?.items?.map((item: any) => find(item, id)).find(Boolean);
    const refresh = async () => {
      h.state.feeds[0].revision++; h.view.spiderReloadAt = -Infinity;
      await h.view.reloadSpiderFeeds(); h.view.spiderRequestRefresh(); await h.flush();
    };
    try {
      await h.ready(); expect(find(h.render(), 'child-fold-live0')).toBeUndefined();
      h.state.feeds[0].runs.rows.push({ ...first, id: 'nested-done', name: 'Nested done', status: 'done', finishedAt: Date.now() - 1000, viewer: 'nested-viewer' });
      h.state.terminals.push({ address: 'nested-viewer', parent: 'v0', state: 'finished', status: 'idle', finishedAt: Date.now() - 1000, exitCode: 0, reason: 'exited',
        labels: { 'spider.kind': 'subagent-viewer', 'spider.session': 's0', 'spider.run': 'nested-done' } });
      await refresh(); let root = h.render();
      expect(find(root, 'child-fold-live0')).toBeDefined();
      find(root, 'child-fold-live0').events.on_click({}, h.cx); await h.flush(); root = h.render();
      expect(h.text(root)).toContain('1 finished');
      find(root, 'finished-toggle-t0').events.on_click({}, h.cx); root = h.render();
      expect(find(root, 'sub-nested-done')).toBeDefined();
      find(root, 'finished-toggle-t0').events.on_click({}, h.cx); await h.flush(); root = h.render();
      find(root, 'child-fold-live0').events.on_click({}, h.cx); await h.flush();
      h.state.feeds[0].runs.rows = [first];
      h.state.terminals = h.state.terminals.filter((terminal: any) => terminal.address !== 'nested-viewer');
      await refresh(); root = h.render();
      expect(find(root, 'child-fold-live0')).toBeUndefined();
    } finally { await h.view.close(); }
  });

  it(`${version}: a folded native descendant can reveal summarized runs`, async () => {
    const h = fixture(version, 1, 0), first = h.state.feeds[0].runs.rows[0], now = Date.now();
    const find = (node: any, id: string): any => node?.styles?.id?.[0] === id ? node : node?.items?.map((item: any) => find(item, id)).find(Boolean);
    h.state.feeds[0].runs.rows.push({ ...first, id: 'nested-done', status: 'done', finishedAt: now - 1000, viewer: 'nested-viewer' });
    h.state.terminals.push({ address: 'native', parent: 'v0', state: 'live', status: 'idle', labels: {} },
      { address: 'nested-viewer', parent: 'native', state: 'finished', status: 'idle', finishedAt: now - 1000, exitCode: 0, reason: 'exited',
        labels: { 'spider.kind': 'subagent-viewer', 'spider.session': 's0', 'spider.run': 'nested-done' } });
    h.view.folded.add('native');
    try {
      await h.ready(); let root = h.render();
      find(root, 'child-fold-live0').events.on_click({}, h.cx); await h.flush(); root = h.render();
      expect(find(root, 'child-fold-native')).toBeDefined();
      find(root, 'child-fold-native').events.on_click({}, h.cx); await h.flush(); root = h.render();
      expect(h.text(root)).toContain('1 finished');
      find(root, 'finished-toggle-t0').events.on_click({}, h.cx); root = h.render();
      expect(find(root, 'sub-nested-done')).toBeDefined();
    } finally { await h.view.close(); }
  });

  it(`${version}: subagent folding survives command activity and a reload`, async () => {
    const h = fixture(version, 1, 0);
    const find = (node: any, id: string): any => node?.styles?.id?.[0] === id ? node : node?.items?.map((item: any) => find(item, id)).find(Boolean);
    const ids = (node: any): string[] => node && typeof node === 'object'
      ? [...(node.styles?.id?.[0] ? [node.styles.id[0]] : []), ...(node.items ?? []).flatMap(ids)] : [];
    const command = { address: 'job-terminal', parent: 't0', state: 'live', status: 'working',
      labels: { 'spider.kind': 'exec', 'spider.session': 's0', 'spider.job': 'job', 'spider.run': 'live0' } };
    let reloaded: any;
    try {
      await h.ready();
      let root = h.render(); await h.flush();
      expect(find(root, 'ag-t0')).toBeDefined();
      expect(find(root, 'sub-live0')).toBeDefined();
      const before = ids(root).filter(id => id.startsWith('sub-')).length;
      const rowSnapshot = () => JSON.stringify(find(root, 'sub-live0'), (_key, value) => typeof value === 'function' ? undefined : value);
      const beforeCommand = rowSnapshot();
      h.state.terminals.push(command);
      h.render(); await h.flush(); root = h.render();
      expect(ids(root).filter(id => id.startsWith('sub-'))).toHaveLength(before);
      expect(find(root, 'sub-job')).toBeUndefined();
      expect(find(root, 'child-busy-live0')).toBeUndefined();
      expect(rowSnapshot()).not.toBe(beforeCommand);
      expect(find(root, 'child-fold-live0')?.styles.tooltip?.[0]).toBe('Show children');
      const withCommand = rowSnapshot();
      const second = { ...command, address: 'job-terminal-2', labels: { ...command.labels, 'spider.job': 'job-2' } };
      h.state.terminals.push(second); h.render(); await h.flush(); root = h.render();
      expect(rowSnapshot()).toBe(withCommand);
      h.state.terminals = h.state.terminals.filter((terminal: any) => terminal !== second);
      h.render(); await h.flush(); root = h.render();
      expect(rowSnapshot()).toBe(withCommand);
      command.state = 'finished';
      h.render(); await h.flush(); root = h.render();
      expect(find(root, 'sub-job')).toBeUndefined();
      expect(find(root, 'child-busy-live0')).toBeUndefined();
      expect(rowSnapshot()).toBe(beforeCommand);
      command.state = 'live';
      h.render(); await h.flush(); root = h.render();
      expect(find(root, 'child-fold-live0')?.styles.tooltip?.[0]).toBe('Show children');
      find(root, 'child-fold-live0').events.on_click({}, h.cx);
      root = h.render();
      expect(find(root, 'sub-job')).toBeDefined();
      expect(find(root, 'child-fold-live0')?.styles.tooltip?.[0]).toBe('Hide children');
      expect(find(h.render(), 'sub-job')).toBeDefined();
      command.state = 'finished';
      h.render(); await h.flush(); root = h.render();
      expect(find(root, 'sub-job')).toBeUndefined();
      command.state = 'live';
      h.render(); await h.flush(); root = h.render();
      expect(find(root, 'sub-job')).toBeDefined();
      reloaded = new h.view.constructor(); reloaded.init({}, h.cx); reloaded.spiderFeeds = h.state.feeds;
      const afterReload = reloaded.render(h.cx);
      expect(find(afterReload, 'sub-job')).toBeDefined();
      find(afterReload, 'child-fold-live0').events.on_click({}, h.cx);
      expect(find(reloaded.render(h.cx), 'sub-job')).toBeUndefined();
      const again = new h.view.constructor(); again.init({}, h.cx); again.spiderFeeds = h.state.feeds;
      expect(find(again.render(h.cx), 'sub-job')).toBeUndefined();
      await again.close();
      find(reloaded.render(h.cx), 'fold-left-t0').events.on_click({}, h.cx);
      expect(find(reloaded.render(h.cx), 'sub-live0')).toBeUndefined();
      find(reloaded.render(h.cx), 'fold-left-t0').events.on_click({}, h.cx);
      expect(find(reloaded.render(h.cx), 'sub-live0')).toBeDefined();
      expect(find(reloaded.render(h.cx), 'sub-job')).toBeUndefined();
    } finally { await reloaded?.close(); await h.view.close(); }
  });

  it.each(['blocked', 'error'])(`${version}: collapsed subagents signal a live %s descendant`, async status => {
    const h = fixture(version, 1, 0);
    const find = (node: any, id: string): any => node?.styles?.id?.[0] === id ? node : node?.items?.map((item: any) => find(item, id)).find(Boolean);
    h.state.terminals.push({ address: 'native', parent: 'v0', state: 'live', status, labels: {} },
      { address: 'command', parent: 't0', state: 'live', status: 'working',
        labels: { 'spider.kind': 'exec', 'spider.session': 's0', 'spider.job': 'job', 'spider.run': 'live0' } });
    try {
      await h.ready(); let root = h.render();
      const attention = find(root, 'child-busy-live0');
      expect(attention?.styles.tooltip?.[0]).toBe('Needs attention');
      expect(attention?.styles.accessibility_label?.[0]).toBe('Needs attention');
      expect(h.text(attention)).toContain('!');
      expect(find(root, 'sub-native')).toBeUndefined();
      find(root, 'child-fold-live0').events.on_click({}, h.cx); root = h.render();
      expect(find(root, 'sub-native')).toBeDefined();
      expect(find(root, 'child-busy-live0')).toBeUndefined();
    } finally { await h.view.close(); }
  });

  it(`${version}: hidden attention follows a native agent's listed status`, async () => {
    const h = fixture(version, 1, 0);
    const find = (node: any, id: string): any => node?.styles?.id?.[0] === id ? node : node?.items?.map((item: any) => find(item, id)).find(Boolean);
    h.state.terminals.push({ address: 'native', parent: 'v0', state: 'live', status: 'working', labels: {} });
    h.state.agents.push({ ...h.state.agents[0], address: 'native', status: 'blocked', seq: 2 });
    try {
      await h.ready(); let root = h.render();
      expect(find(root, 'child-busy-live0')?.styles.tooltip?.[0]).toBe('Needs attention');
      h.state.agents[1].status = 'working';
      h.render(); await h.flush(); root = h.render();
      expect(find(root, 'child-busy-live0')).toBeUndefined();
    } finally { await h.view.close(); }
  });

  it(`${version}: real nested viewers require each ancestor to be expanded`, async () => {
    const h = fixture(version, 1, 0), first = h.state.feeds[0].runs.rows[0];
    const find = (node: any, id: string): any => node?.styles?.id?.[0] === id ? node : node?.items?.map((item: any) => find(item, id)).find(Boolean);
    h.state.feeds[0].runs.rows.push({ ...first, id: 'nested', viewer: 'nested-viewer', name: 'Nested' });
    h.state.terminals.push({ address: 'nested-viewer', parent: 'v0', state: 'live', status: 'working',
      labels: { 'spider.kind': 'subagent-viewer', 'spider.session': 's0', 'spider.run': 'nested' } },
    { address: 'job-terminal', parent: 't0', state: 'live', status: 'working',
      labels: { 'spider.kind': 'exec', 'spider.session': 's0', 'spider.job': 'job', 'spider.run': 'nested' } });
    try {
      await h.ready(); let root = h.render();
      expect(find(root, 'sub-live0')).toBeDefined();
      expect(find(root, 'sub-nested')).toBeUndefined();
      expect(find(root, 'sub-job')).toBeUndefined();
      find(root, 'child-fold-live0').events.on_click({}, h.cx); root = h.render();
      expect(find(root, 'sub-nested')).toBeDefined();
      expect(find(root, 'sub-job')).toBeUndefined();
      find(root, 'child-fold-nested').events.on_click({}, h.cx);
      expect(find(h.render(), 'sub-job')).toBeDefined();
    } finally { await h.view.close(); }
  });

  it(`${version}: a retained subagent with a live command stays collapsed and shows activity`, async () => {
    const h = fixture(version, 1, 0), now = Date.now();
    const find = (node: any, id: string): any => node?.styles?.id?.[0] === id ? node : node?.items?.map((item: any) => find(item, id)).find(Boolean);
    h.state.feeds[0].runs.rows[0].status = 'done'; h.state.feeds[0].runs.rows[0].finishedAt = now - 1000;
    h.state.terminals[1].state = 'finished'; h.state.terminals[1].finishedAt = now - 1000;
    h.state.terminals.push({ address: 'job-terminal', parent: 't0', state: 'live', status: 'working',
      labels: { 'spider.kind': 'exec', 'spider.session': 's0', 'spider.job': 'job', 'spider.run': 'live0' } });
    h.storage.set('folded', JSON.stringify(['live0']));
    const reloaded = new h.view.constructor(); reloaded.init({}, h.cx); reloaded.spiderFeeds = h.state.feeds;
    try {
      const root = reloaded.render(h.cx);
      expect(find(root, 'sub-live0')).toBeDefined();
      expect(find(root, 'sub-job')).toBeUndefined();
      expect(find(root, 'child-busy-live0')?.styles.tooltip?.[0]).toBe('Active work');
      expect(find(root, 'child-fold-live0')?.styles.tooltip?.[0]).toBe('Show children');
      expect(h.storage.get('folded')).toBe(JSON.stringify(['live0']));
    } finally { await reloaded.close(); await h.view.close(); }
  });

  it(`${version}: collapsed subagents keep console groups and their commands out of rendered rows`, async () => {
    const h = fixture(version, 1, 0);
    const find = (node: any, id: string): any => node?.styles?.id?.[0] === id ? node : node?.items?.map((item: any) => find(item, id)).find(Boolean);
    for (let i = 0; i < 80; i++) h.state.terminals.push({ address: `console${i}`, parent: 't0', state: 'live', status: 'idle',
      labels: { 'spider.kind': 'remote-console', 'spider.session': 's0', 'spider.run': 'live0' } });
    let drawing = false, reads = 0;
    const project = h.view.projectChildren.bind(h.view), wrapped = new WeakMap<object, any>();
    h.view.projectChildren = (all: unknown, owner: string) => {
      const rows = project(all, owner); let proxy = wrapped.get(rows);
      if (!proxy) {
        proxy = new Proxy(rows, { get(target, key, receiver) {
          if (drawing && (key === Symbol.iterator || typeof key === 'string' && /^\d+$/.test(key))) reads++;
          return Reflect.get(target, key, receiver);
        } });
        wrapped.set(rows, proxy); wrapped.set(proxy, proxy);
        if (h.view.spiderRenderRows?.get(owner) === rows) h.view.spiderRenderRows.set(owner, proxy);
      }
      return proxy;
    };
    try {
      await h.ready(); h.render(); await h.flush();
      reads = 0; drawing = true; const root = h.render(); drawing = false;
      expect(find(root, 'sub-live0')).toBeDefined();
      expect(find(root, 'console-group:' + encodeURIComponent(`console-group:${JSON.stringify(['t0', 'live0'])}`))).toBeUndefined();
      expect(reads).toBeLessThan(10);
      find(root, 'child-fold-live0').events.on_click({}, h.cx);
      const expanded = h.render();
      expect(find(expanded, 'console-group:' + encodeURIComponent(`console-group:${JSON.stringify(['t0', 'live0'])}`))).toBeDefined();
    } finally { drawing = false; await h.view.close(); }
  });

  it(`${version}: rendering does not scan saved expansions for hidden subagents`, async () => {
    const h = fixture(version, 1, 0);
    let drawing = false, reads = 0;
    class TrackedSet extends Set<string> {
      *[Symbol.iterator](): SetIterator<string> {
        for (const key of super[Symbol.iterator]()) { if (drawing) reads++; yield key; }
      }
    }
    try {
      await h.ready(); h.render(); await h.flush();
      h.view.expandedSubagents = new TrackedSet(Array.from({ length: 400 }, (_, i) => `old-${i}`));
      expect(h.view.expandedSubagents.size).toBe(400);
      drawing = true; h.render(); drawing = false;
      expect(reads).toBe(0);
    } finally { drawing = false; await h.view.close(); }
  });

  it(`${version}: rendering does not serialize hidden subagent expansion keys`, async () => {
    const h = fixture(version, 1, 0), first = h.state.feeds[0].runs.rows[0], now = Date.now();
    for (let i = 0; i < 400; i++) {
      const id = `nested-${i}`;
      h.state.feeds[0].runs.rows.push({ ...first, id, viewer: `viewer-${i}`, status: 'done', finishedAt: now - 1000 });
      h.state.terminals.push({ address: `viewer-${i}`, parent: 'v0', state: 'finished', status: 'idle', finishedAt: now - 1000, exitCode: 0, reason: 'exited',
        labels: { 'spider.kind': 'subagent-viewer', 'spider.session': 's0', 'spider.run': id } });
    }
    h.state.feeds[0].runs.total = h.state.feeds[0].runs.rows.length;
    let drawing = false, bytes = 0;
    const stringify = JSON.stringify;
    vi.spyOn(JSON, 'stringify').mockImplementation(((...args: any[]) => {
      const value = Reflect.apply(stringify, JSON, args);
      if (drawing && typeof value === 'string') bytes += value.length;
      return value;
    }) as typeof JSON.stringify);
    const measure = () => { bytes = 0; drawing = true; try { h.render(); return bytes; } finally { drawing = false; } };
    try {
      await h.ready(); h.render(); await h.flush();
      const empty = measure();
      // Inject an oversized historical set to stress the render path beyond the load cap.
      for (let i = 0; i < 400; i++) h.view.expandedSubagents.add(`nested-${i}`);
      h.storage.set('spider.subagents.expanded', JSON.stringify([...h.view.expandedSubagents]));
      h.view.spiderModel.inputKey = null; h.view.spiderRequestRefresh(); await h.flush();
      h.render(); await h.flush();
      expect(measure()).toBe(empty);
    } finally { drawing = false; await h.view.close(); }
  });

  it(`${version}: B navigation keeps finished history out of render and opens console rows`, async () => {
    const start = Date.now(), clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    const h = fixture(version, 100, 48, true);
    let drawing = false, historyReads = 0, finishedNameReads = 0;
    const rows = h.state.feeds.map((item: any, i: number) => {
      const address = `t${i}`, sessionId = `s${i}`;
      const target = { coreId: 'core', terminalId: address, address, createdMs: i + 1, identityLabels: {}, alias: null,
        machineId: null, kind: 'session', sessionId, generation: 'gen', homeEpoch: null, runId: null, consoleId: null, name: `Owner ${i}`, cwd: '/fixture' };
      const runs = [{ runId: `live${i}`, name: `Active ${i}`, status: 'running' },
        ...Array.from({ length: 48 }, (_, j) => ({ runId: `run${i}-${j}`, get name() { finishedNameReads++; return `Finished ${i}-${j}`; }, status: j === 0 ? 'failed' : 'done' }))];
      item.contentAt = 1; // Old content, current heartbeat.
      const tracked = new Proxy(runs, { get(value, key, receiver) {
        if (drawing && (key === Symbol.iterator || typeof key === 'string' && /^\d+$/.test(key))) historyReads++;
        return Reflect.get(value, key, receiver);
      } });
      const consoleTarget = { ...target, coreId: 'remote-core', terminalId: `c${i}`, address: `box-1.invalid/c${i}`,
        alias: 'box-1.invalid', kind: 'console', consoleId: `console-live-${i}`, name: `Remote console ${i}` };
      return { sessionId, generation: 'gen', owner: item.owner, target, name: `Owner ${i}`, status: 'working', updatedAt: 1,
        machineKey: 'core', unavailableReason: null, children: tracked, consoles: [
          { consoleId: `console-live-${i}`, machineKey: 'box-1.invalid', name: `Remote console ${i}`, target: consoleTarget },
          { consoleId: `console-saved-${i}`, machineKey: 'box-1.invalid', name: `Saved console ${i}`, target: null },
        ] };
    });
    const find = (node: any, id: string): any => node?.styles?.id?.[0] === id ? node : node?.items?.map((item: any) => find(item, id)).find(Boolean);
    const hasStyle = (node: any, name: string, value: unknown): boolean => node?.styles?.[name]?.[0] === value || Boolean(node?.items?.some((item: any) => hasStyle(item, name, value)));
    const hasMoon = (node: any): boolean => node?.styles?.frames?.[1] === 1000 / 14 || Boolean(node?.items?.some(hasMoon));
    const render = () => { drawing = true; try { return h.render(); } finally { drawing = false; } };
    try {
      const first = h.text(render());
      expect(first).toContain('Task 0');
      expect(first).not.toContain('Loading agent status…');
      await h.ready();
      h.state.paneSnapshot = { version: 1, kind: 'snapshot', complete: true, omittedRows: 0, revision: 1,
        machines: [], presentations: [], rows, targetFacts: {} };
      clock.mockReturnValue(start + 5000); h.view.spiderReloadAt = -Infinity;
      await h.view.reloadSpiderFeeds(); await h.flush();
      finishedNameReads = 0;
      h.view.spiderRequestRefresh(); await h.flush();
      expect(finishedNameReads).toBe(0);
      historyReads = 0;
      const navigationBeforeRender = h.navigationProjections;
      const root = render();
      expect(h.text(root)).toContain('Owner 0');
      expect(h.text(root)).toContain('Owner 99');
      expect(h.text(root)).toContain('Active 0');
      expect(hasMoon(find(root, 'sub-run:s0:live0'))).toBe(true);
      expect(h.text(root).filter(value => value === '49 finished')).toHaveLength(100);
      expect(h.text(root)).not.toContain('Finished 0-0');
      expect(h.view.spiderModel.rows.get('t0').filter((row: any) => row.retained)).toHaveLength(0);
      render(); await h.flush(); render();
      expect(historyReads).toBe(0);
      expect(finishedNameReads).toBe(0);
      expect(h.navigationProjections).toBe(navigationBeforeRender);
      const lastGroup = `console-group:${JSON.stringify(['t99', null])}`;
      const beforeToggle = h.navigationProjections;
      find(root, `console-group:${encodeURIComponent(lastGroup)}`).events.on_click({}, h.cx);
      expect(h.navigationProjections - beforeToggle).toBeLessThan(3);
      find(root, 'finished-toggle-t0').events.on_click({}, h.cx);
      const withHistory = render();
      expect(h.text(withHistory)).toContain('Finished 0-0');
      expect(hasStyle(find(withHistory, 'sub-run:s0:run0-0'), 'tooltip', 'Failed')).toBe(true);
      const key = `console-group:${JSON.stringify(['t0', null])}`;
      find(render(), `console-group:${encodeURIComponent(key)}`).events.on_click({}, h.cx);
      const expanded = render();
      expect(find(expanded, 'sub-console:s0:console-live-0')).toBeDefined();
      expect(find(expanded, 'sub-console:s0:console-saved-0')).toBeDefined();
      find(expanded, 'sub-console:s0:console-live-0').events.on_click({}, h.cx);
      await Promise.resolve();
      expect(h.state.paneRequests).toContainEqual({ op: 'open-auxiliary', sessionId: 's0', generation: 'gen',
        view: { kind: 'console', consoleId: 'console-live-0', machineKey: 'box-1.invalid' } });
      find(expanded, 'finished-toggle-t0').events.on_click({}, h.cx);
      expect(h.text(render())).toContain('49 finished');
      expect(h.view.spiderModel.rows.get('t0').filter((row: any) => row.retained)).toHaveLength(0);
      const staleOwner = find(expanded, 'ag-t0'), validSnapshot = h.state.paneSnapshot;
      h.state.paneSnapshot = { ...validSnapshot, rows: [{ ...rows[0], children: null }] };
      clock.mockReturnValue(start + 10000); h.view.spiderReloadAt = -Infinity;
      await h.view.reloadSpiderFeeds(); await h.flush();
      const beforeInvalid = h.runCalls.length;
      staleOwner.events.on_click({}, h.cx); await Promise.resolve();
      expect(h.runCalls).toHaveLength(beforeInvalid + 1);
      expect(h.view.spiderFeedError).toBeNull();
      h.state.paneSnapshot = validSnapshot;
      clock.mockReturnValue(start + 15000); h.view.spiderReloadAt = -Infinity;
      await h.view.reloadSpiderFeeds(); h.view.spiderRequestRefresh(); await h.flush();
      h.state.paneSnapshot = { ...h.state.paneSnapshot, rows: rows.map((row: any, i: number) => i ? row :
        { ...row, name: 'Unavailable owner', owner: null, target: null, generation: null, unavailableReason: 'not-in-hc', children: [], consoles: [] }) };
      clock.mockReturnValue(start + 20000); h.view.spiderReloadAt = -Infinity;
      await h.view.reloadSpiderFeeds(); for (let i = 0; i < 30; i++) await Promise.resolve(); h.view.spiderRequestRefresh();
      expect(h.text(render())).toContain('Owner 0');
      const runsBefore = h.runCalls.length, requestsBefore = h.state.paneRequests.length;
      staleOwner.events.on_click({}, h.cx); await Promise.resolve();
      expect(h.runCalls).toHaveLength(runsBefore);
      expect(h.state.paneRequests).toHaveLength(requestsBefore);
      await h.flush();
      expect(h.text(render())).toContain('Unavailable owner');
    } finally { await h.view.close(); }
  });

  it(`${version}: B first frame uses indexed visible rows without reading hidden history`, async () => {
    const h = fixture(version, 1, 40, true), source = h.state.feeds[0];
    let drawing = false, reads = 0, keyReads = 0;
    const target = { coreId: 'core', terminalId: 't0', address: 't0', createdMs: 1, identityLabels: {}, alias: null,
      machineId: null, kind: 'session', sessionId: 's0', generation: 'gen', homeEpoch: null, runId: null, consoleId: null, name: 'Owner 0', cwd: '/fixture' };
    const children = new Proxy([{ runId: 'live0', name: 'Active 0', status: 'running' },
      ...Array.from({ length: 40 }, (_, i) => ({ runId: `done-${i}`, name: `Saved ${i}`, status: 'done' }))], {
      get(value, key, receiver) {
        if (drawing && (key === Symbol.iterator || typeof key === 'string' && /^\d+$/.test(key))) reads++;
        return Reflect.get(value, key, receiver);
      },
    });
    h.state.paneSnapshot = { version: 1, kind: 'snapshot', complete: true, omittedRows: 0, revision: 1, machines: [], presentations: [], targetFacts: {},
      rows: [{ sessionId: 's0', generation: 'gen', owner: source.owner, target, name: 'Owner 0', status: 'working', updatedAt: 1,
        machineKey: 'core', unavailableReason: null, children, consoles: [] }] };
    try {
      await h.view.reloadSpiderFeeds();
      for (let i = 0; i < 30; i++) await Promise.resolve();
      expect(h.view.spiderModel).toBeUndefined();
      const index = h.view.spiderPaneIndex, key = index.key;
      Object.defineProperty(index, 'key', { get() { if (drawing) keyReads++; return key; } });
      drawing = true;
      const first = h.text(h.render());
      drawing = false;
      expect(first).toContain('Owner 0');
      expect(first).toContain('Active 0');
      expect(first).toContain('40 finished');
      expect(first).not.toContain('Loading agent status…');
      expect(reads).toBe(0);
      expect(keyReads).toBe(0);
    } finally { drawing = false; await h.view.close(); }
  });

  it(`${version}: B refreshes drag authority when only a presentation revision changes`, async () => {
    const start = Date.now(), clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    const h = fixture(version, 1, 0, true), source = h.state.feeds[0];
    const target = { coreId: 'core', terminalId: 't0', address: 't0', createdMs: 1, identityLabels: {}, alias: null,
      machineId: null, kind: 'session', sessionId: 's0', generation: 'gen', homeEpoch: null, runId: null, consoleId: null, name: 'Owner 0', cwd: '/fixture' };
    const presentation = { id: 'pres-0', revision: 1, mode: 'proxy', role: 'agent', target, proxy: 't0',
      slot: { space: 'space', tab: 'tab0', pane: 'pane0' }, visibility: 'visible', launch: 'acknowledged', closeOperationId: null, conversion: null };
    const row = { sessionId: 's0', generation: 'gen', owner: source.owner, target, name: 'Owner 0', status: 'working', updatedAt: 1,
      machineKey: 'core', unavailableReason: null, children: [{ runId: 'live0', name: 'Active 0', status: 'working' }], consoles: [] };
    const service = { version: 1, kind: 'snapshot', complete: true, omittedRows: 0, revision: 1,
      machines: [], presentations: [presentation], rows: [row], targetFacts: {} };
    const find = (node: any, id: string): any => node?.styles?.id?.[0] === id ? node : node?.items?.map((item: any) => find(item, id)).find(Boolean);
    try {
      h.state.paneSnapshot = service; await h.ready();
      h.view.spiderReloadAt = -Infinity;
      await h.view.reloadSpiderFeeds(); h.view.spiderRequestRefresh(); await h.flush();
      h.render(); await h.flush();
      const before = h.notifications, beforeProjection = h.navigationProjections;
      h.state.paneSnapshot = { ...service, rows: [{ ...row, updatedAt: 2 }] };
      clock.mockReturnValue(start + 5000); h.view.spiderReloadAt = -Infinity;
      await h.view.reloadSpiderFeeds(); h.view.spiderRequestRefresh(); await h.flush();
      expect(h.navigationProjections).toBe(beforeProjection);
      expect(h.notifications).toBe(before);
      h.state.paneSnapshot = { ...service, presentations: [{ ...presentation, revision: 2 }] };
      clock.mockReturnValue(start + 10000); h.view.spiderReloadAt = -Infinity;
      await h.view.reloadSpiderFeeds(); h.view.spiderRequestRefresh(); await h.flush();
      expect(h.notifications).toBe(before + 1);
      find(h.render(), 'ag-t0').mouseEvents['on_mouse_down:left']({}, h.cx);
      expect(h.sharedState.get('spider.presentation-drag')).toMatchObject({ presentationId: 'pres-0', expectedRevision: 2 });
    } finally { await h.view.close(); }
  });

  it(`${version}: renders actual rows in the first frame`, async () => {
    const h = fixture(version, 2, 4);
    h.view.spiderFeeds = h.state.feeds;
    try {
      const first = h.text(h.render());
      expect(first).toContain('Owner 0');
      expect(first).toContain('Active 0');
      expect(first).toContain('4 finished');
      expect(first).not.toContain('Loading agent status…');
    } finally { await h.view.close(); }
  });

  it(`${version}: builds finished rows only when their history is expanded`, async () => {
    const h = fixture(version, 20, 48);
    h.view.spiderFeeds = h.state.feeds;
    const find = (node: any, id: string): any => node?.styles?.id?.[0] === id ? node : node?.items?.map((item: any) => find(item, id)).find(Boolean);
    try {
      const first = h.render();
      expect(h.text(first).filter(value => value === '48 finished')).toHaveLength(20);
      expect(h.projectedFinished).toBe(0);
      const button = find(first, 'finished-toggle-t0');
      button.events.on_click({}, h.cx);
      const expanded = h.text(h.render());
      expect(expanded).toContain('Finished 0-0');
      expect(expanded.filter(value => value === '48 finished')).toHaveLength(19);
      expect(h.projectedFinished).toBe(48);
      await h.flush();
      const before = h.projections;
      h.render(); await h.flush(); h.render(); await h.flush();
      expect(h.projections).toBe(before);
    } finally { await h.view.close(); }
  });

  it(`${version}: does not read hidden run names again to build row objects`, async () => {
    const h = fixture(version, 1, 48); let nameReads = 0;
    const runs = h.state.feeds[0].runs.rows;
    for (let i = 1; i < runs.length; i++) runs[i] = new Proxy(runs[i], { get(target, key, receiver) {
      if (key === 'name') nameReads++;
      return Reflect.get(target, key, receiver);
    } });
    h.view.spiderFeeds = h.state.feeds;
    h.view.spiderFeedStamps = new Map([['s0', 'content']]);
    try {
      expect(h.text(h.render())).toContain('48 finished');
      expect(nameReads).toBe(48);
    } finally { await h.view.close(); }
  });

  it(`${version}: revalidates a visible child without building collapsed history`, async () => {
    const h = fixture(version, 1, 48); h.view.spiderFeeds = h.state.feeds;
    const find = (node: any, id: string): any => node?.styles?.id?.[0] === id ? node : node?.items?.map((item: any) => find(item, id)).find(Boolean);
    try {
      const row = find(h.render(), 'sub-live0');
      expect(h.projectedFinished).toBe(0);
      row.events.on_click({}, h.cx); await Promise.resolve();
      expect(h.projectedFinished).toBe(0);
      expect(h.execCalls).toHaveLength(1);
    } finally { await h.view.close(); }
  });

  it(`${version}: renders a large unchanged snapshot without traversing finished history`, async () => {
    const h = fixture(version, 100, 48);
    try {
      await h.ready();
      const first = h.text(h.render());
      await h.flush();
      const before = h.historyReads;
      const next = h.text(h.render());
      expect(first).toContain('Owner 99');
      expect(next).toContain('Active 99');
      expect(next.filter(value => value === '48 finished')).toHaveLength(100);
      expect(h.historyReads - before).toBeLessThan(500);
      await h.flush();
      const historyBeforeInvalidations = h.allHistoryReads;
      for (let i = 0; i < 3; i++) { h.render(); await h.flush(); }
      expect(h.allHistoryReads - historyBeforeInvalidations).toBeLessThan(500);
    } finally { await h.view.close(); }
  });

  it(`${version}: keeps hidden history out of render and prepares expanded rows on demand`, async () => {
    const h = fixture(version, 100, 48);
    let rendering = false, reads = 0;
    const wrapped = new WeakMap<object, any>(), project = h.view.projectChildren.bind(h.view);
    h.view.projectChildren = (all: unknown, owner: string) => {
      const rows = project(all, owner);
      let proxy = wrapped.get(rows);
      if (!proxy) {
        proxy = new Proxy(rows, { get(target, key, receiver) {
          if (rendering && (key === Symbol.iterator || typeof key === 'string' && /^\d+$/.test(key))) reads++;
          return Reflect.get(target, key, receiver);
        } });
        wrapped.set(rows, proxy); wrapped.set(proxy, proxy);
        if (h.view.spiderRenderRows?.get(owner) === rows) h.view.spiderRenderRows.set(owner, proxy);
      }
      return proxy;
    };
    const render = () => { rendering = true; try { return h.render(); } finally { rendering = false; } };
    const find = (node: any, id: string): any => node?.styles?.id?.[0] === id ? node : node?.items?.map((item: any) => find(item, id)).find(Boolean);
    try {
      await h.ready();
      const first = render();
      expect(h.text(first)).toContain('48 finished');
      expect(reads).toBeLessThan(500);
      find(first, 'finished-toggle-t0').events.on_click({}, h.cx);
      reads = 0;
      const expanded = render();
      expect(h.text(expanded)).toContain('Finished 0-0');
      expect(h.text(expanded)).toContain('Hide finished');
      expect(reads).toBeLessThan(500);
    } finally { await h.view.close(); }
  });

  it(`${version}: coalesces host invalidations and no-op commands`, async () => {
    const h = fixture(version, 4, 2);
    try {
      await h.ready(); h.render(); await h.flush();
      const notices = h.notifications, reads = h.agentReads;
      for (let i = 0; i < 5; i++) h.render();
      await h.flush();
      expect(h.agentReads - reads).toBe(1);
      expect(h.notifications).toBe(notices);
      await h.send('sort-priority');
      expect(h.sharedState.get('agents.sort')).toBe('priority');
      await h.send('activate-session:missing');
      await h.send('console-group-toggle:%E0%A4%A');
      await h.send('unrecognized');
      await h.send('toString');
      expect(h.notifications).toBe(notices);
      await h.send('sort-machine');
      expect(h.notifications).toBe(notices + 1);
    } finally { await h.view.close(); }
  });

  it(`${version}: does not notify for an unrelated native terminal label`, async () => {
    const h = fixture(version, 1, 0);
    try {
      await h.ready(); h.render(); await h.flush();
      const before = h.notifications;
      h.state.terminals[0].labels['unrelated.label'] = 'updated';
      h.render(); await h.flush();
      expect(h.notifications).toBe(before);
    } finally { await h.view.close(); }
  });

  it(`${version}: can retry after a projection task fails`, async () => {
    const h = fixture(version, 1, 0);
    try {
      await h.ready(); h.render(); await h.flush();
      h.state.agents[0].status = 'idle'; h.state.throwNavigation = true;
      h.render();
      await expect(h.step()).rejects.toThrow('projection failed');
      expect(h.view.spiderRefreshing).toBe(false);
      h.render(); await h.flush();
      expect(h.view.spiderModel.list[0].status).toBe('idle');
    } finally { await h.view.close(); }
  });

  it(`${version}: displays native rows before asynchronous feeds are available`, async () => {
    const h = fixture(version, 1, 4);
    try {
      const first = h.text(h.render());
      expect(first).toContain('Task 0');
      expect(first).not.toContain('Loading agent status…');
      await h.flush();
      expect(h.text(h.render())).toContain('Owner 0');
    } finally { await h.view.close(); }
  });

  it(`${version}: keeps the previous visible model while an update is built`, async () => {
    const h = fixture(version, 20, 8);
    try {
      await h.ready(); const before = h.text(h.render()); await h.flush();
      const feed = h.state.feeds[0];
      h.state.feeds[0] = { ...feed, revision: 2, owner: { ...feed.owner, name: 'Updated owner' } };
      h.view.spiderReloadAt = -Infinity; h.pollFeeds();
      for (let i = 0; i < 10; i++) await Promise.resolve();
      await h.step();
      expect(h.text(h.render())).toEqual(before);
      await h.flush();
      expect(h.text(h.render())).toContain('Updated owner');
    } finally { await h.view.close(); }
  });

  it(`${version}: preserves an expansion made while an update is in flight`, async () => {
    const h = fixture(version, 20, 8);
    const find = (node: any, id: string): any => node?.styles?.id?.[0] === id ? node : node?.items?.map((item: any) => find(item, id)).find(Boolean);
    try {
      await h.ready(); const first = h.render(); await h.flush();
      h.state.agents[0].status = 'blocked'; h.render(); await h.step();
      find(first, 'finished-toggle-t0').events.on_click({}, h.cx);
      expect(h.text(h.render())).toContain('Finished 0-0');
      await h.flush();
      expect(h.text(h.render())).toContain('Finished 0-0');
      expect(h.view.spiderModel.list[0].status).toBe('blocked');
    } finally { await h.view.close(); }
  });

  it(`${version}: catches changes arriving while a projection is in progress`, async () => {
    const h = fixture(version, 20, 8);
    try {
      await h.ready(); h.render(); await h.flush();
      h.state.agents[0].status = 'idle';
      h.render(); await h.step();
      h.state.agents[1].status = 'blocked';
      h.render(); await h.flush();
      expect(h.view.spiderModel.list[0].status).toBe('idle');
      expect(h.view.spiderModel.list[1].status).toBe('blocked');
    } finally { await h.view.close(); }
  });

  it(`${version}: notifies only when a pin hover changes the visible state`, async () => {
    const h = fixture(version, 1, 0);
    const find = (node: any, id: string): any => node?.styles?.id?.[0] === id ? node : node?.items?.map((item: any) => find(item, id)).find(Boolean);
    try {
      await h.ready(); const pin = find(h.render(), 'agent-pin-t0'); await h.flush();
      const before = h.notifications;
      pin.events.on_hover(true, h.cx); pin.events.on_hover(true, h.cx);
      pin.events.on_hover(false, h.cx); pin.events.on_hover(false, h.cx);
      expect(h.notifications).toBe(before + 2);
    } finally { await h.view.close(); }
  });

  it(`${version}: updates changed native and feed rows while reusing unaffected owners`, async () => {
    let now = 1000000000; vi.spyOn(Date, 'now').mockImplementation(() => now);
    const h = fixture(version, 2, 2);
    try {
      await h.ready(); h.render(); await h.flush();
      const unaffected = h.view.spiderModel.rows.get('t1'), before = h.notifications;
      h.state.agents[0].status = 'blocked'; h.state.agents[0].focused = true;
      h.state.terminals[0].status = 'blocked';
      h.render(); await h.flush();
      const changed = h.render(); await h.flush();
      expect(h.view.spiderModel.list[0]).toMatchObject({ status: 'blocked', focused: true });
      expect(h.text(changed)).toContain('!');
      expect(h.view.spiderModel.rows.get('t1')).toBe(unaffected);
      expect(h.notifications).toBe(before + 1);
      now += 5000;
      const first = h.state.feeds[0];
      h.state.feeds[0] = { ...first, stamp: 'changed-content', updatedAt: now,
        runs: { ...first.runs, rows: first.runs.rows.map((row: any, i: number) => i ? row : { ...row, name: 'Updated child' }) } };
      h.pollFeeds(); await h.flush();
      expect(h.text(h.render())).toContain('Updated child');
      expect(h.view.spiderModel.rows.get('t1')).toBe(unaffected);
      expect(h.notifications).toBe(before + 2);
    } finally { await h.view.close(); }
  });

  it(`${version}: revalidates child actions against newer snapshots before dispatch`, async () => {
    let now = 1000000000; vi.spyOn(Date, 'now').mockImplementation(() => now);
    const h = fixture(version, 1, 0);
    const find = (node: any, id: string): any => node?.styles?.id?.[0] === id ? node : node?.items?.map((item: any) => find(item, id)).find(Boolean);
    try {
      await h.ready(); const row = find(h.render(), 'sub-live0'); await h.flush();
      expect(row.events.on_click).toBeTypeOf('function');
      now += 5000;
      h.state.feeds[0] = { ...h.state.feeds[0], revision: 2, updatedAt: now, lifecycle: 'closed', ipc: null };
      h.state.terminals[1].state = 'finished';
      h.pollFeeds();
      for (let i = 0; i < 10; i++) await Promise.resolve();
      expect(h.view.spiderFeeds[0].lifecycle).toBe('closed');
      row.events.on_click({}, h.cx); await Promise.resolve();
      expect(h.execCalls).toEqual([]);
      expect(h.runCalls).toEqual([]);
    } finally { await h.view.close(); }
  });

  it(`${version}: expires retained history and updates disconnected feeds at the correct time`, async () => {
    let now = 1000000000; vi.spyOn(Date, 'now').mockImplementation(() => now);
    const h = fixture(version, 1, 2);
    h.state.feeds[0].runs.rows[1].finishedAt = now - 24 * 3600000 + 999;
    try {
      await h.ready(); expect(h.text(h.render())).toContain('2 finished'); await h.flush();
      const before = h.notifications;
      now += 1000; h.state.feeds[0].updatedAt = now;
      h.timers.find(timer => timer.ms === 30000)!.callback(h.cx); await h.flush();
      expect(h.text(h.render())).toContain('1 finished'); await h.flush();
      expect(h.notifications).toBe(before + 1);
      now += 20001;
      h.timers.find(timer => timer.ms === 30000)!.callback(h.cx); await h.flush();
      expect(h.text(h.render())).toContain('Disconnected'); await h.flush();
      expect(h.notifications).toBe(before + 2);
      h.state.feeds[0] = { ...h.state.feeds[0], updatedAt: now };
      h.pollFeeds(); await h.flush();
      expect(h.text(h.render())).not.toContain('Disconnected');
      expect(h.notifications).toBe(before + 3);
    } finally { await h.view.close(); }
  });

  it(`${version}: refreshes elapsed labels and machines only when their visible value changes`, async () => {
    let now = 1000000000; vi.spyOn(Date, 'now').mockImplementation(() => now);
    const h = fixture(version, 1, 0);
    try {
      await h.ready(); h.render(); await h.flush();
      const before = h.notifications;
      now += 30000; h.state.feeds[0].updatedAt = now;
      h.timers.find(timer => timer.ms === 30000)!.callback(h.cx); await h.flush();
      await h.timers.find(timer => timer.ms === 15000)!.callback(h.cx); await h.flush();
      expect(h.notifications).toBe(before);
      now += 30000; h.state.feeds[0].updatedAt = now;
      h.timers.find(timer => timer.ms === 30000)!.callback(h.cx); await h.flush();
      expect(h.notifications).toBe(before + 1);
      expect(h.text(h.render())).toContain('1m');
    } finally { await h.view.close(); }
  });

  it(`${version}: notifies for machine changes but not repeated identical polls`, async () => {
    const h = fixture(version, 1, 0);
    try {
      await h.ready(); h.render(); await h.flush();
      const before = h.notifications;
      h.state.inventory = [{ name: 'remote.invalid', id: 'remote-core', state: 'needs_login', target: 'ssh-remote.invalid' }];
      await h.timers.find(timer => timer.ms === 15000)!.callback(h.cx); await h.flush();
      expect(h.notifications).toBe(before + 1);
      await h.timers.find(timer => timer.ms === 15000)!.callback(h.cx); await h.flush();
      expect(h.notifications).toBe(before + 1);
      await h.send('sort-machine');
      expect(h.text(h.render())).toContain('remote.invalid');
      expect(h.text(h.render())).toContain('needs a login: run');
    } finally { await h.view.close(); }
  });

  it(`${version}: updates parked status when its feed changes`, async () => {
    let now = 1000000000; vi.spyOn(Date, 'now').mockImplementation(() => now);
    const h = fixture(version, 1, 0);
    h.state.agents[0].pane = null; h.state.panes = [];
    try {
      await h.ready(); expect(h.text(h.render())).toContain('Parked'); await h.flush();
      const before = h.notifications;
      now += 5000;
      h.state.feeds[0] = { ...h.state.feeds[0], revision: 2, updatedAt: now,
        status: { ...h.state.feeds[0].status, effective: 'blocked' } };
      h.pollFeeds(); await h.flush();
      expect(h.view.spiderModel.parked[0].status).toBe('blocked');
      expect(h.notifications).toBe(before + 1);
    } finally { await h.view.close(); }
  });

  it(`${version}: cancels queued projection work when the view closes`, async () => {
    const h = fixture(version, 10, 4);
    await h.ready(); h.render();
    const before = h.notifications;
    await h.view.close(); await h.flush();
    expect(h.notifications).toBe(before);
  });

  it(`${version}: does not request renders on unchanged feed refreshes`, async () => {
    let now = 1000000; vi.spyOn(Date, 'now').mockImplementation(() => now);
    const h = fixture(version, 1, 2);
    try {
      await h.ready(); h.render(); await h.flush();
      const before = h.notifications;
      for (let i = 0; i < 5; i++) { h.pollFeeds(); await h.flush(); }
      expect(h.notifications).toBe(before);
      const rows = h.view.spiderModel.rows.get('t0');
      now += 5000;
      h.state.feeds = [{ ...h.state.feeds[0], updatedAt: now }];
      h.pollFeeds(); await h.flush();
      expect(h.notifications).toBe(before);
      expect(h.view.spiderModel.rows.get('t0')).toBe(rows);
      now += 5000;
      h.state.feeds = [{ ...h.state.feeds[0], revision: 2, updatedAt: now, status: { ...h.state.feeds[0].status, message: 'not shown' } }];
      h.pollFeeds(); await h.flush();
      expect(h.notifications).toBe(before);
      now += 5000;
      h.state.feeds = [{ ...h.state.feeds[0], revision: 3, updatedAt: now, owner: { ...h.state.feeds[0].owner, name: 'Renamed' } }];
      h.pollFeeds(); await h.flush();
      expect(h.notifications).toBe(before + 1);
      expect(h.text(h.render())).toContain('Renamed');
    } finally { await h.view.close(); }
  });
}
