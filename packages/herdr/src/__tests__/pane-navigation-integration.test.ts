// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import * as childNavigation from '../../assets/agents/children.js';
import { agentDisplayName, FEED_DISCONNECT_MS, parseFeed } from '../../assets/shared/feed.js';
import { groupAgentsByMachine } from '../../assets/agents/grouping.js';
import { disableUnavailableRemoteActions } from '../../assets/shared/pane-service-state.js';
import emptyRunName from './fixtures/empty-run-name.json' with { type: 'json' };
import { projectPanePresentations } from '../../assets/shared/presentations.js';
import { applyModPatches } from '../look/patches.js';
import { pickerRows } from '../../assets/picker/model.js';
import { openExistingPane, type PaneOpenPorts } from '../panes/open.js';
import { expect, test, vi } from 'vitest';
import { parsePaneAgentRow, parsePaneTarget, parsePanePresentation, parsePaneSlot } from '../panes/codec.js';
import { HerdrLabelContract, type CoreId } from '../contracts.js';
import { HerdrError } from '../client/parse.js';
import { indexPaneNavigation, projectNavigation, navigationAgents, type NavigationSnapshot } from '../../assets/shared/navigation.js';
import { moveTarget, beginPresentationDrag, dropPresentation, menuItems } from '../../assets/agents/move.js';
import { requestPaneService } from '../../assets/shared/feed.js';
import { parkFocusedTerminal } from '../../assets/pane/park.js';
import type { PaneAgentRow, PanePresentation, PaneServiceSnapshot, PaneTarget } from '../panes/types.js';

const execution = parsePaneTarget({ coreId: 'core-box', terminalId: 't2', address: 'core-box/t2', createdMs: 42, identityLabels: {}, alias: 'box-1.invalid', machineId: 'machine-1', kind: 'session', sessionId: 'writer', generation: 'gen-1', homeEpoch: 1, runId: null, consoleId: null, name: 'Writer', cwd: '/project' });
const presentation = parsePanePresentation({ id: 'pres-1', revision: 3, mode: 'proxy', role: 'agent', target: execution, proxy: 'proxy', slot: { space: 's1', tab: 'tb1', pane: 'p1' }, visibility: 'visible', launch: 'acknowledged', closeOperationId: null, conversion: null });
const row = parsePaneAgentRow({ sessionId: 'writer', generation: 'gen-1', owner: { sessionId: 'writer', generation: 'gen-1', terminal: { coreId: 'core-box', terminalId: 't2', address: 'core-box/t2', socket: '/fixture/source.sock', sessionNamespace: 'fixture' }, cwd: '/project', sessionFile: null, name: 'Writer' }, name: 'Writer', status: 'working', updatedAt: 100, machineKey: 'box-1.invalid', target: execution, unavailableReason: null, children: [{ runId: 'run-1', name: 'Child', status: 'done' }], consoles: [{ consoleId: 'console-' + 'a'.repeat(64), machineKey: 'box-1.invalid', name: 'Console', target: null }] });
function snapshot(presentations: PanePresentation[] = [presentation], rows: PaneAgentRow[] = [row]): NavigationSnapshot {
  return { coreId: 'core-local', destination: parsePaneSlot({ space: 's1', tab: 'tb1', pane: null }), agents: [{ address: 'box-1.invalid/t2', pane: 'box-1.invalid/p2', space: 'remote', tab: 'remote-tab', title: 'Duplicate', space_name: 'Remote', status: 'working', pinned: false, focused: false, program: { name: 'pi' } }],
    terminals: [], panes: [{ pane: 'p1', terminal: 'proxy', tab: 'tb1', cwd: null }], spaces: [{ id: 's1', index: 1, name: 'Work', machine: null, active: true, tabs: [{ id: 'tb1', name: 'One', active: true, status: null }, { id: 'tb2', name: 'Two', active: false, status: null }] }, { id: 'remote', index: 2, name: 'Remote', machine: 'box-1.invalid', active: false, tabs: [{ id: 'remote-tab', name: 'Remote', active: true, status: null }] }],
    feeds: [], machines: [], contract: HerdrLabelContract, now: 100, completedHours: 24, completedRows: 50,
    paneSnapshot: { version: 1, kind: 'snapshot', complete: true, omittedRows: 0, revision: 1, rows, presentations, machines: [], targetFacts: {} } } as NavigationSnapshot;
}
const movedHome = { machine: 'box-2.invalid', coreId: 'core-box-2' as CoreId };
const nextHome = { machine: 'box-3.invalid', coreId: 'core-box-3' as CoreId };
const localFocus = { kind: 'focus', pane: 'p-left' };
function leftoverFeed(sessionId = 'moved', updatedAt = 90, coreId = 'core-local', lifecycle: 'closed' | 'live' = 'closed') {
  const parsed = parseFeed(JSON.stringify({ ...emptyRunName, sessionId, updatedAt, lifecycle,
    ...(lifecycle === 'closed' ? { closeReason: 'quit' } : {}), ipc: null,
    owner: { ...emptyRunName.owner, sessionId, terminal: { ...emptyRunName.owner.terminal, coreId, address: 't-left', terminalId: 't-left' } },
    runs: { rows: [], total: 0, truncated: false },
  }));
  if (!parsed) throw new Error('Invalid leftover feed fixture');
  return parsed;
}
function leftoverSnapshot() {
  const input = snapshot([], []);
  input.agents = [{ ...input.agents[0], address: 't-left', pane: 'p-left', space: 's1', tab: 'tb1' }];
  input.panes = [{ pane: 'p-left', terminal: 't-left', tab: 'tb1', cwd: null }];
  input.terminals = [{ address: 't-left', parent: null, labels: {}, state: 'live', status: 'idle' }];
  input.feeds = [leftoverFeed()];
  input.paneSnapshot = { ...input.paneSnapshot!, sessionHomes: { moved: movedHome } };
  return input;
}
function groupsFor(input: NavigationSnapshot) {
  return groupAgentsByMachine(navigationAgents(input), input.terminals, input.contract, [{ name: movedHome.machine }]);
}
function groupWithPane(input: NavigationSnapshot) {
  return groupsFor(input).find(group => group.members.some(member => member.pane === 'p-left'))?.machine;
}

test('a leftover native row groups by its session home but keeps local focus and no session action identity', () => {
  const input = leftoverSnapshot();
  const targets = projectNavigation(input);
  expect(disableUnavailableRemoteActions(targets, true, input.coreId)).toMatchObject([
    { terminal: 't-left', machine: null, sessionId: null, action: localFocus },
  ]);
  expect(groupWithPane(input)).toBe('box-2.invalid');
});

test.each([
  ['a newer terminal', 91, {}, null],
  ['a different session label', 80, { 'spider.session': 'replacement' }, null],
  ['a matching label at the close time', 90, { 'spider.session': 'moved' }, movedHome.machine],
  ['an older terminal with no session label', 80, {}, movedHome.machine],
  ['an older terminal with a matching label', 80, { 'spider.session': 'moved' }, movedHome.machine],
] as const)('uses the closed feed only for an eligible terminal: %s', (_case, created_ms, labels, machine) => {
  const input = leftoverSnapshot();
  input.terminals = [{ ...input.terminals[0], created_ms, labels: { ...labels } }];
  expect(groupWithPane(input)).toBe(machine);
});

const localExecution = parsePaneTarget({ ...execution, address: 'core-local/t-left', terminalId: 't-left',
  coreId: 'core-local', alias: null, machineId: null });
const liveOwner = leftoverFeed('writer', 95, 'core-local', 'live').owner;
test.each<[string, (input: NavigationSnapshot) => void]>([
  ['a live feed on that terminal', input => { input.feeds = [...input.feeds, leftoverFeed('live', 80, 'core-local', 'live')]; }],
  ['a presentation on that terminal', input => {
    input.paneSnapshot = { ...input.paneSnapshot!, presentations: [parsePanePresentation({ ...presentation,
      mode: 'native', proxy: null, target: localExecution })] };
  }],
  ['an inventory row on that terminal', input => {
    input.paneSnapshot = { ...input.paneSnapshot!, rows: [parsePaneAgentRow({ ...row, owner: { ...liveOwner,
      generation: row.generation }, target: localExecution, machineKey: 'core-local' })] };
  }],
  ['no home entry', input => { input.paneSnapshot = { ...input.paneSnapshot!, sessionHomes: { other: nextHome } }; }],
  ['a feed from another core', input => { input.feeds = [leftoverFeed('moved', 90, 'core-other')]; }],
  ['no snapshot', input => { input.paneSnapshot = null; }],
])('the local group wins with %s, unlike the eligible leftover row', (_label, change) => {
  const input = leftoverSnapshot();
  change(input);
  expect(groupWithPane(input)).toBeNull();
  expect(groupWithPane(leftoverSnapshot())).toBe('box-2.invalid');
});

test('the newest closed feed wins even when its machine has no existing group', () => {
  const input = leftoverSnapshot();
  input.feeds = [leftoverFeed('newer', 95), ...input.feeds];
  input.paneSnapshot = { ...input.paneSnapshot!, sessionHomes: { moved: movedHome, newer: nextHome } };
  for (const feeds of [input.feeds, [...input.feeds].reverse()]) {
    const group = groupsFor({ ...input, feeds }).find(item => item.id === 'machine:box-3.invalid');
    expect(group?.members.map(member => member.address)).toEqual(['t-left']);
  }
  input.paneSnapshot = { ...input.paneSnapshot, sessionHomes: { moved: movedHome } };
  expect(groupWithPane(input)).toBeNull();
});

test('equal-time closed feeds for different sessions leave the row local in either order', () => {
  const input = leftoverSnapshot();
  const feeds = [...input.feeds, leftoverFeed('other', 90)];
  expect([feeds, [...feeds].reverse()].map(order => groupWithPane({ ...input, feeds: order }))).toEqual([null, null]);
});

test('a home on the local core does not create a second local heading', () => {
  const input = leftoverSnapshot();
  input.localMachineName = 'desk-fixture';
  input.paneSnapshot = { ...input.paneSnapshot!, sessionHomes: { moved: { machine: input.localMachineName, coreId: input.coreId as CoreId } } };
  const groups = groupAgentsByMachine(navigationAgents(input), input.terminals, input.contract, [], undefined, input.localMachineName);
  expect(groups.map(({ machine, label, members }) => ({ machine, label, addresses: members.map(row => row.address) })))
    .toEqual([{ machine: null, label: 'desk-fixture', addresses: ['t-left'] }]);
});

test('moving the leftover row does not change availability or actions for inventory rows', () => {
  const input = leftoverSnapshot();
  input.paneSnapshot = { ...input.paneSnapshot!, rows: [row] };
  const baseline = projectNavigation({ ...input, paneSnapshot: { ...input.paneSnapshot, sessionHomes: {} } });
  const current = projectNavigation(input);
  expect(current.filter(target => target.sessionId === 'writer')).toStrictEqual(baseline.filter(target => target.sessionId === 'writer'));
  for (const target of disableUnavailableRemoteActions(current, true, input.coreId)) {
    if (target.sessionId === 'writer') expect(target).toMatchObject({ action: null, disabledReason: 'Pane service unavailable; run doctor' });
    else expect(target.action).toEqual(localFocus);
  }
  expect(groupWithPane(input)).toBe('box-2.invalid');
});

const complete = (p = presentation) => ({ status: 'complete' as const, reason: 'presented', presentation: p });

test('box layout agent appears once and never focuses a remote pane', () => {
  const targets = projectNavigation(snapshot());
  expect(targets.filter(target => target.ownerId === null)).toHaveLength(1);
  expect(targets[0]).toMatchObject({ id: 'session:writer', name: 'Writer', machine: 'box-1.invalid', action: { kind: 'focus', pane: 'p1' } });
  expect(targets.some(target => target.action?.kind === 'focus' && target.action.pane.includes('/'))).toBe(false);
});
test.each(['0.1.13', '0.1.16'])('%s configured remote presentations focus through the service', version => {
  let source = readFileSync(resolve('packages/herdr/assets/shared/navigation.js'), 'utf8');
  for (const patch of [version === '0.1.16' ? 'packages/herdr/assets/look/native-navigation-0.1.16.json' : '', 'packages/herdr/assets/look/pane-navigation-b.json']) {
    if (patch && existsSync(resolve(patch))) source = applyModPatches({ 'navigation.js': source }, JSON.parse(readFileSync(resolve(patch), 'utf8')), 'navigation')['navigation.js'];
  }
  source = source.replace(/^import .*;\s*$/gm, '').replaceAll('export function ', 'function ');
  const project = new Function('filterTopLevelAgents', 'projectAgentChildren', 'agentDisplayName', 'FEED_DISCONNECT_MS', 'projectPanePresentations', `${source}; return projectNavigation;`)(childNavigation.filterTopLevelAgents, childNavigation.projectAgentChildren, agentDisplayName, FEED_DISCONNECT_MS, projectPanePresentations);
  const target = project({ ...snapshot(), paneServiceConfigured: true }).find((item: any) => item.id === 'session:writer');
  expect(target.action).toMatchObject({ kind: 'pane', request: { op: 'open-existing', sessionId: 'writer', generation: 'gen-1' } });
  const unaliased = { ...execution, alias: null };
  const unknownCore = snapshot([{ ...presentation, target: unaliased }], [parsePaneAgentRow({ ...row, target: unaliased })]);
  const beforeIdentity = project({ ...unknownCore, coreId: null, paneServiceConfigured: true }).find((item: any) => item.id === 'session:writer');
  expect(beforeIdentity.action).toMatchObject({ kind: 'pane', request: { op: 'open-existing', sessionId: 'writer', generation: 'gen-1' } });
});
const nativeRemote = (space = 'remote', paneTab = 'remote-tab') => {
  const base = snapshot([], []);
  return { ...base,
    agents: [{ address: 'box-1.invalid/t9', pane: 'box-1.invalid/p9', space, tab: paneTab, title: 'Native', space_name: 'Remote', status: 'idle', pinned: false, focused: false, program: { name: 'pi' } }],
    terminals: [{ address: 'box-1.invalid/t9', parent: null, state: 'live', status: null, labels: { 'spider.kind': 'session', 'spider.session': 'native-1' } }],
    panes: [...base.panes, { pane: 'box-1.invalid/p9', terminal: 'box-1.invalid/t9', tab: paneTab, cwd: '/home/box' }] } as NavigationSnapshot;
};
test('an agent in its own pane in its machine space is listed under that machine and focuses that pane', () => {
  const top = projectNavigation(nativeRemote()).filter(target => target.ownerId === null);
  expect(top).toEqual([expect.objectContaining({ id: 'session:native-1', machine: 'box-1.invalid', space: 'remote', pane: 'box-1.invalid/p9',
    action: { kind: 'focus', pane: 'box-1.invalid/p9' } })]);
  expect(navigationAgents(nativeRemote())).toEqual([expect.objectContaining({ address: 'box-1.invalid/t9', space_name: 'Remote' })]);
});
test('an agent from another machine outside that machine space stays unlisted', () => {
  expect(projectNavigation(nativeRemote('s1', 'tb1')).filter(target => target.ownerId === null)).toEqual([]);
});
test('an agent from another machine shows its pi session name and the status its terminal reports', () => {
  const remote = nativeRemote();
  const titled = { ...remote, agents: [{ ...remote.agents[0], title: 'π - writer - project' }],
    terminals: [{ ...remote.terminals[0], status: { state: 'working' } }] } as NavigationSnapshot;
  expect(projectNavigation(titled).filter(target => target.ownerId === null))
    .toEqual([expect.objectContaining({ id: 'session:native-1', name: 'writer', status: 'working', machine: 'box-1.invalid' })]);
  const labelled = { ...titled, terminals: [{ ...titled.terminals[0], labels: { ...titled.terminals[0].labels, 'spider.display-name': 'Box agent' } }] } as NavigationSnapshot;
  expect(projectNavigation(labelled).filter(target => target.ownerId === null)).toEqual([expect.objectContaining({ name: 'Box agent', status: 'working' })]);
  expect(projectNavigation(remote).filter(target => target.ownerId === null)).toEqual([expect.objectContaining({ name: 'Native', status: 'unknown' })]);
});
test('a local agent keeps its row when a remote pane with the same session is listed first', () => {
  const remote = nativeRemote();
  const local = { ...remote,
    agents: [...remote.agents, { address: 't7', pane: 'p7', space: 's1', tab: 'tb1', title: 'Local', space_name: 'Work', status: 'idle', pinned: false, focused: false, program: { name: 'pi' } }],
    terminals: [...remote.terminals, { address: 't7', parent: null, state: 'live', status: null, labels: { 'spider.kind': 'session', 'spider.session': 'native-1' } }],
    panes: [...remote.panes, { pane: 'p7', terminal: 't7', tab: 'tb1', cwd: '/project' }] } as NavigationSnapshot;
  const top = projectNavigation(local).filter(target => target.ownerId === null);
  expect(top).toEqual([expect.objectContaining({ id: 'session:native-1', machine: null, pane: 'p7', action: { kind: 'focus', pane: 'p7' } })]);
});
test('a leftover local row yields to its session\'s own pane in its home machine space', () => {
  const remote = nativeRemote();
  const input = { ...remote,
    agents: [{ address: 't-left', pane: 'p-left', space: 's1', tab: 'tb1', title: 'Local', space_name: 'Work', status: 'idle', pinned: false, focused: false, program: { name: 'pi' } }, ...remote.agents],
    terminals: [{ address: 't-left', parent: null, state: 'live', status: null, labels: { 'spider.kind': 'session', 'spider.session': 'native-1' } }, ...remote.terminals],
    panes: [...remote.panes, { pane: 'p-left', terminal: 't-left', tab: 'tb1', cwd: '/project' }],
    feeds: [leftoverFeed('native-1')],
    paneSnapshot: { ...remote.paneSnapshot!, sessionHomes: { 'native-1': { machine: 'box-1.invalid', coreId: 'core-box' as CoreId } } } } as NavigationSnapshot;
  const top = projectNavigation(input).filter(target => target.ownerId === null);
  expect(top).toEqual([expect.objectContaining({ id: 'session:native-1', machine: 'box-1.invalid', pane: 'box-1.invalid/p9',
    action: { kind: 'focus', pane: 'box-1.invalid/p9' } })]);
  // The leftover pane still names its home on its header, though its row yields.
  expect(top[0].leftoverHomes).toEqual([{ address: 't-left', machine: 'box-1.invalid' }]);
  // Without that pane, the leftover row still groups under the home and focuses locally.
  const alone = projectNavigation({ ...input, agents: input.agents.slice(0, 1) }).filter(target => target.ownerId === null);
  expect(alone).toEqual([expect.objectContaining({ id: 'session:native-1', machine: null, pane: 'p-left', action: { kind: 'focus', pane: 'p-left' } })]);
  expect(alone[0].leftoverHomes).toBeUndefined();
});
test('a session that moved twice is listed from its pane on its home machine, not the pane it left on the machine before', () => {
  const remote = nativeRemote();
  // The session ran here, then on box-1, and now runs on box-2; Herdr lists box-1's old pane before box-2's.
  const input = { ...remote,
    spaces: [...remote.spaces, { id: 'remote-2', index: 2, name: 'Remote 2', machine: 'box-2.invalid', active: false, tabs: [{ id: 'remote-2-tab', name: 'Remote 2', active: false, status: null }] }],
    agents: [{ address: 't-left', pane: 'p-left', space: 's1', tab: 'tb1', title: 'Local', space_name: 'Work', status: 'idle', pinned: false, focused: false, program: { name: 'pi' } }, ...remote.agents,
      { address: 'box-2.invalid/t3', pane: 'box-2.invalid/p3', space: 'remote-2', tab: 'remote-2-tab', title: 'Native', space_name: 'Remote 2', status: 'idle', pinned: false, focused: false, program: { name: 'pi' } }],
    terminals: [{ address: 't-left', parent: null, state: 'live', status: null, labels: { 'spider.kind': 'session', 'spider.session': 'native-1' } }, ...remote.terminals,
      { address: 'box-2.invalid/t3', parent: null, state: 'live', status: null, labels: { 'spider.kind': 'session', 'spider.session': 'native-1' } }],
    panes: [...remote.panes, { pane: 'p-left', terminal: 't-left', tab: 'tb1', cwd: '/project' }, { pane: 'box-2.invalid/p3', terminal: 'box-2.invalid/t3', tab: 'remote-2-tab', cwd: '/home/box' }],
    feeds: [leftoverFeed('native-1')],
    paneSnapshot: { ...remote.paneSnapshot!, sessionHomes: { 'native-1': { machine: 'box-2.invalid', coreId: 'core-box-2' as CoreId } } } } as NavigationSnapshot;
  const top = projectNavigation(input).filter(target => target.ownerId === null);
  expect(top).toEqual([expect.objectContaining({ id: 'session:native-1', machine: 'box-2.invalid', pane: 'box-2.invalid/p3',
    action: { kind: 'focus', pane: 'box-2.invalid/p3' } })]);
  expect(top[0].leftoverHomes).toEqual([{ address: 't-left', machine: 'box-2.invalid' }]);
  // Without box-2's pane, the leftover row here groups under box-2; box-1's old pane still doesn't win.
  const fallback = projectNavigation({ ...input, agents: input.agents.slice(0, 2) } as NavigationSnapshot).filter(target => target.ownerId === null);
  expect(fallback).toEqual([expect.objectContaining({ id: 'session:native-1', machine: null, groupMachine: 'box-2.invalid', pane: 'p-left',
    action: { kind: 'focus', pane: 'p-left' } })]);
});
test('a service row for the same session keeps the agent listed once without a remote focus', () => {
  const known = nativeRemote();
  const target9 = parsePaneTarget({ ...execution, terminalId: 't9', address: 'core-box/t9', sessionId: 'native-1' });
  const serviceRow = parsePaneAgentRow({ ...row, sessionId: 'native-1', owner: { ...row.owner!, sessionId: 'native-1', terminal: { ...row.owner!.terminal, terminalId: 't9', address: 'core-box/t9' } }, target: target9 });
  const top = projectNavigation({ ...known, paneSnapshot: { ...known.paneSnapshot!, rows: [serviceRow] } } as NavigationSnapshot).filter(target => target.ownerId === null);
  expect(top).toHaveLength(1);
  expect(top[0]).toMatchObject({ id: 'session:native-1' });
  expect(top[0].action?.kind === 'focus' && top[0].action.pane.includes('/')).toBe(false);
});
test('owner-only pane navigation never walks child or console history', () => {
  const input = snapshot(), service = input.paneSnapshot!;
  let reads = 0;
  const watch = <T>(values: readonly T[]) => new Proxy(values, { get(target, key, receiver) {
    if (key === Symbol.iterator || typeof key === 'string' && /^\d+$/.test(key)) reads++;
    return Reflect.get(target, key, receiver);
  } });
  input.paneSnapshot = { ...service, rows: [{ ...service.rows[0], children: watch(service.rows[0].children),
    consoles: watch(service.rows[0].consoles) } as PaneAgentRow] };
  const owners = projectNavigation({ ...input, includeChildren: false });
  expect(owners.map(target => target.id)).toEqual(['session:writer']);
  expect(navigationAgents(input).map(agent => agent.navigation.id)).toEqual(['session:writer']);
  expect(reads).toBe(0);
});
test('indexed pane navigation changes when a newer duplicate session wins', () => {
  const input = snapshot(), service = input.paneSnapshot!;
  const older = { ...row, name: 'Older owner', updatedAt: 50 };
  const current = { ...row, name: 'Current owner', updatedAt: 100 };
  const first = indexPaneNavigation({ ...service, rows: [older, current] });
  const second = indexPaneNavigation({ ...service, rows: [{ ...older, updatedAt: 101 }, current] });
  expect(projectNavigation({ ...input, paneSnapshot: first.snapshot })[0].name).toBe('Current owner');
  expect(projectNavigation({ ...input, paneSnapshot: second.snapshot })[0].name).toBe('Older owner');
  expect(second.key).not.toBe(first.key);
});
test('a live unnamed session without a pane is still openable under Unplaced', () => {
  const unnamed = parsePaneAgentRow({ ...row, name: null, owner: { ...row.owner, name: null },
    target: { ...execution, name: null, cwd: '/fixture/Release work' }, status: 'idle', children: [], consoles: [] });
  const input = snapshot([], [unnamed]);
  expect(navigationAgents(input)).toMatchObject([{ title: 'Release work', space_name: 'Unplaced', pane: null, status: 'idle',
    navigation: { action: { kind: 'pane', request: { op: 'open-existing', sessionId: 'writer' } } } }]);
});
test('parked proxy reopens via service not target terminal keep', () => {
  const targets = projectNavigation(snapshot([{ ...presentation, visibility: 'parked', proxy: null, launch: 'none' }]));
  expect(targets[0]).toMatchObject({ pane: null, action: { kind: 'pane', request: { op: 'open-existing', sessionId: 'writer', generation: 'gen-1' } } });
  expect(targets[0].terminal).toBe('core-box/t2');
});
test('parked shell uses presentation revision and exact target incarnation', () => {
  const shell = { ...presentation, role: 'shell', visibility: 'parked', target: { ...execution, kind: 'terminal', sessionId: null, generation: null } } as PanePresentation;
  expect(projectNavigation(snapshot([shell], []))[0]).toMatchObject({ action: { kind: 'pane', request: { op: 'open-existing', presentationId: 'pres-1', expectedRevision: 3, targetIncarnation: { coreId: 'core-box', terminalId: 't2', createdMs: 42 } } } });
});
test('retained auxiliary opens use source-owned keys and not target addresses', () => {
  const targets = projectNavigation(snapshot());
  expect(targets.find(target => target.kind === 'subagent')).toMatchObject({ action: { kind: 'pane', request: { op: 'open-auxiliary', sessionId: 'writer', generation: 'gen-1', view: { kind: 'subagent', runId: 'run-1' } } } });
  expect(targets.find(target => target.kind === 'console')).toMatchObject({ action: { kind: 'pane', request: { op: 'open-auxiliary', sessionId: 'writer', generation: 'gen-1', view: { kind: 'console', consoleId: 'console-' + 'a'.repeat(64), machineKey: 'box-1.invalid' } } } });
});
test('not-in-hc rows disable every placement action', () => {
  const unavailable = { ...row, owner: null, target: null, unavailableReason: 'not-in-hc', children: [], consoles: [] } as PaneAgentRow;
  const target = projectNavigation(snapshot([], [unavailable]))[0];
  expect(target).toMatchObject({ action: null, disabledReason: 'Not in an hc terminal' });
  expect(menuItems({ kind: 'session', navigation: target, pane: false }, snapshot().spaces, null, null).filter(item => item.kind === 'action' || item.kind === 'tabs').every(item => item.disabled)).toBe(true);
});
test('unplaced box agent Move to tab places proxy and remembers choice', async () => {
  const target = projectNavigation(snapshot([]))[0], pane = vi.fn(async () => complete()), movePlain = vi.fn(), ipc = vi.fn();
  await moveTarget({ kind: 'session', navigation: target, pane: false }, { kind: 'tab', tab: 'tb2' }, { pane, spaces: snapshot().spaces, movePlain, ipc });
  expect(pane).toHaveBeenCalledWith(expect.objectContaining({ op: 'open-existing', sessionId: 'writer', generation: 'gen-1', slot: { space: 's1', tab: 'tb2', pane: null } }));
  expect(movePlain).not.toHaveBeenCalled(); expect(ipc).not.toHaveBeenCalled();
});
test('Move to new tab refuses before allocating for a visible managed pane', async () => {
  const target = projectNavigation(snapshot())[0], pane = vi.fn(), createTab = vi.fn(), removePlaceholder = vi.fn();
  await expect(moveTarget({ kind: 'session', navigation: target, pane: true }, { kind: 'new' }, { pane, spaces: snapshot().spaces, createTab, removePlaceholder, ipc: vi.fn(), movePlain: vi.fn() })).rejects.toThrow(/already visible/i);
  expect(createTab).not.toHaveBeenCalled();
  expect(pane).not.toHaveBeenCalled();
});
test('Open in new tab delegates to adoption without allocating a placeholder', async () => {
  const target = projectNavigation(snapshot([]))[0], pane = vi.fn(async () => complete()), createTab = vi.fn();
  await moveTarget({ kind: 'session', navigation: target, pane: false }, { kind: 'new' }, { pane, createTab, spaces: snapshot().spaces, ipc: vi.fn(), movePlain: vi.fn() });
  expect(pane).toHaveBeenCalledWith(expect.objectContaining({ op: 'open-existing', sessionId: 'writer', slot: null }));
  expect(createTab).not.toHaveBeenCalled();
});
test('drag of proxied agent moves presentation not target', async () => {
  const values = new Map(), store = { shared: (key: string) => values.get(key), setShared: (key: string, value: unknown) => values.set(key, value), now: () => 100 };
  const target = projectNavigation(snapshot())[0], pane = vi.fn(async () => complete());
  beginPresentationDrag(target, store);
  expect(JSON.stringify([...values.values()])).not.toContain('/project');
  await dropPresentation({ space: 's1', tab: 'tb2' }, { ...store, pane });
  await dropPresentation({ space: 's1', tab: 'tb2' }, { ...store, pane });
  expect(pane).toHaveBeenCalledTimes(1);
  expect(pane).toHaveBeenCalledWith(expect.objectContaining({ op: 'move', presentationId: 'pres-1', expectedRevision: 3, slot: { space: 's1', tab: 'tb2', pane: null } }));
});
test('A park records proxy intent before ending attach', async () => {
  const run = vi.fn(), request = vi.fn(async () => complete());
  await parkFocusedTerminal({ pane: 'p1', terminal: 'proxy' }, [{ address: 'proxy', state: 'live', parent: null, status: null, labels: { 'spider.kind': 'pane-proxy', 'spider.pane-id': 'pres-1' } }], HerdrLabelContract, run, vi.fn(), { snapshot: snapshot().paneSnapshot!, request });
  expect(request).toHaveBeenCalledWith(expect.objectContaining({ op: 'park', presentationId: 'pres-1', expectedRevision: 3 }));
  expect(run).not.toHaveBeenCalled();
});
test('pane transport refuses pending acknowledgement rather than reporting success', async () => {
  const exec = vi.fn(async () => ({ code: 0, stdout: JSON.stringify({ version: 1, kind: 'outcome', outcome: { status: 'pending', reason: 'proxy-launch-uncertain', presentation: null } }) }));
  await expect(requestPaneService({ nodePath: '/fixture/node', cliPath: '/fixture/cli.mjs' }, exec, { op: 'move', presentationId: 'pres-1', expectedRevision: 3, slot: presentation.slot! })).rejects.toThrow('proxy-launch-uncertain');
});

test('drag of an unplaced agent captures session identity and no target launch', async () => {
  const values = new Map(), store = { shared: (key: string) => values.get(key), setShared: (key: string, value: unknown) => values.set(key, value), now: () => 100 };
  const target = projectNavigation(snapshot([]))[0], pane = vi.fn(async () => complete());
  expect(beginPresentationDrag(target, store)).toBe(true);
  await dropPresentation({ space: 's1', tab: 'tb2' }, { ...store, pane });
  expect(pane).toHaveBeenCalledWith({ op: 'open-existing', sessionId: 'writer', generation: 'gen-1', slot: { space: 's1', tab: 'tb2', pane: null } });
});
test('an expired or remote drop consumes intent without any placement effect', async () => {
  const values = new Map(), store = { shared: (key: string) => values.get(key), setShared: (key: string, value: unknown) => values.set(key, value), now: () => 100 };
  const pane = vi.fn(); beginPresentationDrag(projectNavigation(snapshot())[0], store);
  expect(await dropPresentation({ space: 'box-1.invalid/s1', tab: 'remote-tab' }, { ...store, pane })).toBe(false);
  beginPresentationDrag(projectNavigation(snapshot())[0], store);
  expect(await dropPresentation({ space: 's1', tab: 'tb2' }, { ...store, now: () => 40000, pane })).toBe(false);
  expect(pane).not.toHaveBeenCalled();
});


test.each(['subagent', 'console'] as const)('Move to tab refuses to open an unopened %s', async kind => {
  const input = snapshot();
  const target = projectNavigation(input).find(target => target.kind === kind)!;
  expect(target).toMatchObject({ presentationId: null, action: { kind: 'pane', request: { op: 'open-auxiliary' } } });
  const pane = vi.fn(async () => complete({ ...presentation, id: 'aux-view', role: 'subagent' as const }));
  await expect(moveTarget({ kind: kind === 'console' ? 'command' : kind, navigation: target, pane: false }, { kind: 'tab', tab: 'tb2' }, { pane, spaces: input.spaces, ipc: vi.fn(), movePlain: vi.fn() })).rejects.toThrow('Open this view with Go to.');
  expect(pane).not.toHaveBeenCalled();
});
test('drag never reports a pending placement as complete', async () => {
  const values = new Map(), store = { shared: (key: string) => values.get(key), setShared: (key: string, value: unknown) => values.set(key, value), now: () => 100 };
  beginPresentationDrag(projectNavigation(snapshot())[0], store);
  await expect(dropPresentation({ space: 's1', tab: 'tb2' }, { ...store, pane: async () => ({ status: 'pending', reason: 'unplaced-target', presentation: null }) })).rejects.toThrow('unplaced-target');
  expect(values.get('spider.presentation-drag')).toBeNull();
});


function unplacedProxyPorts() {
  let state = { version: 2, revision: 1, presentations: [{ ...presentation, proxy: null, slot: null, launch: 'none' }], slots: [], attempts: [], choices: [], launches: [] } as import('../panes/types.js').PlacementState;
  let placed: import('../contracts.js').OwnerPlacement | null = null;
  const selected = { space: 's1', tab: 'tb2', pane: 'shown' } as import('../contracts.js').OwnerPlacement;
  const labels = { 'spider.kind': 'pane-proxy', 'spider.pane-id': 'pres-1', 'spider.target-core': 'core-box', 'spider.target-terminal': 't2', 'spider.pane-operation': 'pres-1' };
  const ports = { app: {
    listSpaces: async () => [{ id: 's1', machine: null, tabs: [{ id: 'tb2' }] }],
    ownerPlacement: async () => { if (!placed) throw new HerdrError('owner-unplaced', 'Not shown'); return placed; },
    command: vi.fn(async () => ({})),
  }, store: { read: async () => state, update: async (change: (s: typeof state) => typeof state) => state = change(state) },
  hc: { identity: async () => ({ coreId: 'core-local' }), get: async () => ({ address: 'new-proxy', state: 'live', labels }),
    setLabels: vi.fn(async (_address, value) => { expect(value).toEqual({ 'herdr.space': 's1', 'herdr.tab': 'tb2' }); placed = selected; }) },
  findProxy: async () => null,
  launchProxy: vi.fn(async () => { expect(state.presentations[0]).toMatchObject({ launch: 'claimed', proxy: null }); return 'new-proxy'; }),
  } as unknown as PaneOpenPorts;
  return { ports, selected, state: () => state, open: () => openExistingPane(state.presentations[0], selected, ports) };
}

test('a removed parked proxy reopens the same real target in an explicit tab', async () => {
  const h = unplacedProxyPorts(), get = h.ports.hc.get;
  await h.ports.store.update(state => ({ ...state, presentations: state.presentations.map(p => ({ ...p, visibility: 'parked', proxy: 'removed-proxy' as never, slot: h.selected })) }));
  h.ports.hc.get = async (address, options) => {
    if (address === 'removed-proxy') throw new HerdrError('not_found', 'Terminal no longer exists');
    return get(address, options);
  };
  const result = await h.open();
  expect(result).toMatchObject({ status: 'complete', presentation: { visibility: 'visible', proxy: 'new-proxy', target: execution, slot: h.selected } });
  expect(h.state().slots).toEqual([{ session: 'writer', space: 's1', tab: 'tb2' }]);
  expect(h.ports.hc.setLabels).toHaveBeenCalledExactlyOnceWith('new-proxy', { 'herdr.space': 's1', 'herdr.tab': 'tb2' });
  expect(h.ports.launchProxy).toHaveBeenCalledTimes(1);
  expect(h.ports.app!.command).toHaveBeenCalledExactlyOnceWith('pane.focus', { pane: 'shown' });
});
test.each(['core-unavailable', 'invalid-reply'])('a parked saved proxy %s error cannot authorize a replacement', async code => {
  const h = unplacedProxyPorts();
  await h.ports.store.update(state => ({ ...state, presentations: state.presentations.map(p => ({ ...p, visibility: 'parked', proxy: 'saved-proxy' as never, slot: h.selected })) }));
  const before = structuredClone(h.state());
  h.ports.hc.get = async () => { throw new HerdrError(code, 'Inspection unavailable'); };
  await expect(h.open()).rejects.toMatchObject({ code });
  expect(h.state()).toEqual(before);
  expect(h.ports.launchProxy).not.toHaveBeenCalled();
});
test('a missing visible proxy is not mistaken for a parked or ended target', async () => {
  const h = unplacedProxyPorts();
  await h.ports.store.update(state => ({ ...state, presentations: state.presentations.map(p => ({ ...p, proxy: 'missing-proxy' as never })) }));
  h.ports.hc.get = async () => { throw new HerdrError('not_found', 'Terminal no longer exists'); };
  await expect(h.open()).rejects.toMatchObject({ code: 'not_found' });
  expect(h.ports.launchProxy).not.toHaveBeenCalled();
  expect(h.state().presentations[0].visibility).toBe('visible');
});
test('an uncertain first proxy launch recovers its live display without a duplicate', async () => {
  const h = unplacedProxyPorts(); let launched = false;
  vi.mocked(h.ports.launchProxy).mockImplementation(async () => { launched = true; throw new Error('lost acknowledgement'); });
  h.ports.findProxy = async () => launched ? 'new-proxy' as never : null;
  expect(await h.open()).toMatchObject({ status: 'pending', reason: 'proxy-launch-uncertain' });
  expect(h.state().presentations[0]).toMatchObject({ launch: 'uncertain', proxy: null });
  expect(h.state().slots).toEqual([]);
  expect(await h.open()).toMatchObject({ status: 'complete', presentation: { proxy: 'new-proxy', launch: 'acknowledged' } });
  expect(h.ports.launchProxy).toHaveBeenCalledTimes(1);
  expect(h.state().slots).toEqual([{ session: 'writer', space: 's1', tab: 'tb2' }]);
});
test('a proved absent uncertain proxy launch can be retried', async () => {
  const h = unplacedProxyPorts();
  vi.mocked(h.ports.launchProxy).mockRejectedValueOnce(new Error('launch failed'));
  expect(await h.open()).toMatchObject({ status: 'pending', reason: 'proxy-launch-uncertain' });
  expect(await h.open()).toMatchObject({ status: 'complete', presentation: { proxy: 'new-proxy', launch: 'acknowledged' } });
  expect(h.ports.launchProxy).toHaveBeenCalledTimes(2);
});
test.each(['closing', 'ended'] as const)('a refused %s reopen allocates nothing', async visibility => {
  const h = unplacedProxyPorts();
  await h.ports.store.update(state => ({ ...state, presentations: state.presentations.map(p => ({ ...p, visibility, closeOperationId: visibility === 'closing' ? 'close-1' : null })) }));
  expect(await h.open()).toMatchObject({ status: 'refused', reason: 'stale-presentation' });
  expect(h.ports.app!.command).not.toHaveBeenCalled();
  expect(h.ports.launchProxy).not.toHaveBeenCalled();
});
test('a missing Mac tab creates no proxy and saves no preference', async () => {
  const h = unplacedProxyPorts(); h.ports.app!.listSpaces = async () => [];
  expect(await h.open()).toMatchObject({ status: 'refused', reason: 'destination-missing' });
  expect(h.ports.launchProxy).not.toHaveBeenCalled();
  expect(h.state().slots).toEqual([]);
});

test('child action authority follows the projected session generation, not an older duplicate row', () => {
  const older = { ...row, generation: 'old-gen', updatedAt: 50, target: { ...execution, generation: 'old-gen' } } as PaneAgentRow;
  const targets = projectNavigation(snapshot([], [older, row]));
  expect(targets.find(target => target.kind === 'subagent')).toMatchObject({ action: { kind: 'pane', request: { sessionId: 'writer', generation: 'gen-1', view: { kind: 'subagent', runId: 'run-1' } } } });
});
test('the sidebar includes only agents while Go to retains parked shell navigation', () => {
  const shell = { ...presentation, role: 'shell', visibility: 'parked', target: { ...execution, kind: 'terminal', sessionId: null, generation: null } } as PanePresentation;
  const input = snapshot([shell], []);
  expect(projectNavigation(input).map(target => target.kind)).toEqual(['terminal']);
  expect(navigationAgents(input)).toEqual([]);
});


test.each(['pane-proxy', 'roam-proxy'])('fallback navigation never mistakes a box %s for a Mac display', kind => {
  const input = snapshot([], []); input.paneSnapshot = null;
  input.terminals = [{ address: 'box-1.invalid/t2', parent: null, labels: { 'spider.kind': kind }, state: 'live', status: 'working' }];
  input.panes = [{ pane: 'remote-pane', terminal: 'box-1.invalid/t2', tab: 'remote-tab', cwd: null }];
  expect(projectNavigation(input).map(target => target.action)).toEqual([null]);
});


test('native Mac spaces with an omitted machine field retain local grouping and Move destinations', async () => {
  const input = snapshot([], []);
  input.spaces = input.spaces.filter(space => space.machine === null).map(space => { const { machine, ...native } = space; return native; });
  input.agents = [{ ...input.agents[0], address: 'native-local', pane: 'local-pane', space: 's1', tab: 'tb1' }];
  input.panes = [{ pane: 'local-pane', terminal: 'native-local', tab: 'tb1', cwd: null }];
  expect(pickerRows(input.spaces, projectNavigation(input), '').some(row => row.kind === 'space' && row.label === 'Work')).toBe(true);
  expect(navigationAgents(input)[0]).toMatchObject({ space: 's1', tab: 'tb1', navigation: { action: { kind: 'focus', pane: 'local-pane' } } });
  const pane = vi.fn(async () => complete());
  await moveTarget({ kind: 'session', navigation: projectNavigation(snapshot())[0] }, { kind: 'tab', tab: 'tb2' }, { pane, spaces: input.spaces, ipc: vi.fn(), movePlain: vi.fn() });
  expect(pane).toHaveBeenCalledWith(expect.objectContaining({ slot: { space: 's1', tab: 'tb2', pane: null } }));
});
