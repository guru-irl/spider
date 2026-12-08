// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { expect, onTestFinished, test } from 'vitest';
import { createAuxiliaryPanes, type AuxiliaryPaneOptions } from '../jobs/placement.js';
import { readPlacementRepairs, writePlacementRepair } from '../jobs/placement-repairs.js';
import { createClientFixture } from './testutil.js';
import { HerdrError } from '../client/parse.js';
import type { AppClient, AppPaneInspection, AppSpaceInfo, ConsoleId, CoreId, HcClient, HcEvent, HcRunRequest, Owner, OwnerPlacement, RunId, TerminalAddress, TerminalHandle, TerminalSummary } from '../contracts.js';

const run = '10000000-0000-4000-8000-000000000001' as RunId;
const consoleId = '10000000-0000-4000-8000-000000000002' as ConsoleId;
const otherRun = '10000000-0000-4000-8000-000000000003' as RunId;
const display = 't1' as TerminalAddress;
const macCore = 'mac-core' as CoreId;
function fixture(cols = 200, rows = 60, limit = 2) {
  const owner = { sessionId: 'session', generation: 'generation', name: 'Writer', cwd: '/home/example/work', sessionFile: null,
    terminal: { coreId: 'box-core', terminalId: 't7', address: 'box-1.invalid/t7', socket: '/home/example/core.sock', sessionNamespace: 'default' } } as Owner;
  const placement = { space: 'mac-space', tab: 'mac-tab', pane: 'owner-pane' } as OwnerPlacement;
  const spaces: { id: OwnerPlacement['space']; name: string; machine: string | null; tabs: { id: OwnerPlacement['tab']; name: string; placeholder?: OwnerPlacement['pane'] }[] }[] = [
    { id: placement.space, name: 'Work', machine: null, tabs: [{ id: placement.tab, name: 'Original' }] },
  ];
  const tabs = (space: OwnerPlacement['space']) => spaces.find((row: AppSpaceInfo) => row.id === space)?.tabs;
  const layout = new Map<TerminalAddress, OwnerPlacement>([[display, placement]]);
  const terminal = (address: TerminalAddress, labels: Record<string, string> = {}): TerminalSummary => ({ address, parent: null, labels, state: 'live', status: null,
    exitCode: null, reason: null, signal: null, finishedAt: null, cols, rows });
  const terminals = new Map<TerminalAddress, TerminalSummary>([[display, terminal(display, { 'spider.kind': 'pane-proxy' })]]);
  const created: HcRunRequest[] = [], killed: TerminalAddress[] = [], lookups: TerminalAddress[] = [], sourceLaunches: RunId[] = [];
  const writes: { address: TerminalAddress; labels: Readonly<Record<string, string | null>> }[] = [];
  const removed: TerminalAddress[] = [];
  const claims = new Map<string, TerminalHandle>();
  const claimKey = (kind: 'subagent' | 'console', id: RunId | ConsoleId, actualOwner: Owner) => JSON.stringify([kind, id, actualOwner.sessionId, actualOwner.generation]);
  const commands: { name: string; args: Readonly<Record<string, unknown>> }[] = [];
  const events = new Set<(event: HcEvent) => void>();
  let sequence = 1, tabSequence = 0, focused: OwnerPlacement | null = placement, ownerDisplay: TerminalAddress | null = display;
  let onFocusRead: (() => void) | undefined;
  let acknowledgementFault: 'wrong' | 'lost' | 'receipt' | 'existing-receipt' | undefined;
  let otherPlacementError: string | undefined;
  const app: AppClient & AppPaneInspection = {
    ownerPlacement: async (address: TerminalAddress) => {
      lookups.push(address);
      if (address === owner.terminal.address) throw new Error('Box app placement must not be queried');
      if (address === ownerDisplay && otherPlacementError) throw new HerdrError(otherPlacementError, 'Owner placement is uncertain');
      const p = layout.get(address); if (!p) throw new HerdrError('owner-unplaced', 'No local pane'); return p;
    },
    listSpaces: async () => structuredClone(spaces),
    tabTerminals: async (target: Pick<OwnerPlacement, 'space' | 'tab'>) => (await app.tabPanes(target)).map((row: { terminal: TerminalAddress }) => row.terminal),
    tabPanes: async (target: Pick<OwnerPlacement, 'space' | 'tab'>) => {
      if (!tabs(target.space)?.some(row => row.id === target.tab)) throw new HerdrError('tab-unplaced', 'No tab');
      return [...layout].filter(([, p]) => p.space === target.space && p.tab === target.tab).map(([terminal, p]) => ({ terminal, pane: p.pane }));
    },
    tabIndex: async (target: Pick<OwnerPlacement, 'space' | 'tab'>) => 1 + (tabs(target.space)?.findIndex(row => row.id === target.tab) ?? -1),
    focusedPane: async () => { const current = focused; onFocusRead?.(); return current; },
    awaitPane: async (address: TerminalAddress, target: OwnerPlacement) => {
      const labels = terminals.get(address)?.labels;
      if (labels?.['herdr.space'] !== target.space || labels['herdr.tab'] !== target.tab || !tabs(target.space)?.some(row => row.id === target.tab))
        throw new HerdrError('pane-timeout', 'No matching labels for an existing tab');
      const p = { ...(acknowledgementFault === 'wrong' ? placement : target), pane: `pane-${address}` as OwnerPlacement['pane'] };
      layout.set(address, p);
      if (acknowledgementFault === 'lost') throw new HerdrError('pane-timeout', 'Lost pane acknowledgement');
      return p.pane;
    },
    command: async (name: string, args: Readonly<Record<string, unknown>>) => {
      commands.push({ name, args });
      const address = args.terminal as TerminalAddress;
      if (name === 'pane.focus') focused = (args.pane ? [...layout.values()].find(p => p.pane === args.pane) : layout.get(address)) ?? null;
      if (name === 'pane.go' && focused) { const currentTab = focused.tab; const panes = [...layout.values()].filter(p => p.tab === currentTab); const next = panes[panes.indexOf(focused) + 1]; if (next) focused = next; }
      if (name === 'terminal.park') {
        layout.delete(address);
        const t = terminals.get(address)!;
        const { 'herdr.space': _space, 'herdr.tab': _tab, ...labels } = t.labels;
        terminals.set(address, { ...t, labels });
      }
      if (name === 'terminal.keep' && focused) { focused = { ...focused, pane: `pane-${address}` as OwnerPlacement['pane'] }; layout.set(address, focused); return { pane: focused.pane }; }
      if (name === 'tab.new') {
        const space = args.space as OwnerPlacement['space'];
        const tab = `new-tab-${++tabSequence}` as OwnerPlacement['tab'], pane = `empty-pane-${tabSequence}` as OwnerPlacement['pane'];
        tabs(space)!.push({ id: tab, name: String(args.name ?? ''), placeholder: pane });
        focused = { space, tab, pane };
        if (acknowledgementFault === 'receipt') throw new HerdrError('lost-reply', 'Tab receipt was lost');
        if (acknowledgementFault === 'existing-receipt') return placement;
        return { space, tab, pane };
      }
      if (name === 'pane.close') {
        const tab = spaces.flatMap(space => space.tabs).find(row => row.placeholder === args.pane);
        if (!tab) throw new Error('Only a verified placeholder may be closed');
        delete tab.placeholder;
      }
      if (name === 'tab.move') {
        const space = spaces.find(space => space.tabs.some(tab => tab.id === args.id))!;
        const [tab] = space.tabs.splice(space.tabs.findIndex(tab => tab.id === args.id), 1);
        space.tabs.splice(Number(args.index) - 1, 0, tab);
      }
      return {};
    },
  };
  const hc: HcClient = {
    identity: async () => ({ coreId: macCore, socket: '/fixture/mac.sock', sessionNamespace: 'fixture' }),
    caller: async () => { throw new Error('No caller lookup'); }, machines: async () => [],
    run: async (request: HcRunRequest) => { created.push(request); const address = `t${++sequence}` as TerminalAddress; terminals.set(address, terminal(address, { ...request.labels })); return { address, coreId: macCore }; },
    get: async (address: TerminalAddress) => { const t = terminals.get(address); if (!t) throw new HerdrError('not_found', 'No terminal'); return t; },
    read: async () => 'Waiting for view',
    kill: async (address: TerminalAddress) => { killed.push(address); terminals.delete(address); }, rm: async (address: TerminalAddress) => { removed.push(address); terminals.delete(address); },
    setLabels: async (address: TerminalAddress, labels: Readonly<Record<string, string | null>>) => { writes.push({ address, labels }); const t = terminals.get(address)!; terminals.set(address, { ...t, labels: { ...t.labels, ...Object.fromEntries(Object.entries(labels).filter((entry): entry is [string, string] => entry[1] !== null)) } }); },
    fileRead: async () => { throw new Error('No source file reads'); }, fileWrite: async () => { throw new Error('No source file writes'); },
    events: () => ({ ready: Promise.resolve(), lookup: async (address: TerminalAddress) => terminals.get(address) ?? null,
      subscribe: (listener: (event: HcEvent) => void) => { events.add(listener); return () => { events.delete(listener); }; }, dispose: async () => {} }),
  };
  const options: AuxiliaryPaneOptions = {
    hc, app, limit, clock: Date.now,
    subagentViewer: async (id: RunId) => { sourceLaunches.push(id); throw new Error('Source launch before reservation'); }, discardSubagentViewer: async () => {},
    ownerPresentation: async (actualOwner: Owner) => { expect(actualOwner).toBe(owner); return ownerDisplay; },
    waitingPresentation: async (kind: 'subagent' | 'console', id: RunId | ConsoleId, actualOwner: Owner) => {
      const key = claimKey(kind, id, actualOwner), existing = claims.get(key);
      if (existing) return existing;
      const result = await hc.run({ argv: ['waiting-display'], cwd: null, parent: null, background: true, noNotify: true, outliveParent: true,
        labels: { 'spider.kind': 'pane-proxy', 'spider.session': actualOwner.sessionId, 'spider.owner-core': actualOwner.terminal.coreId,
          'spider.owner-terminal': actualOwner.terminal.terminalId, 'spider.pane-role': kind, 'spider.reservation': id } });
      claims.set(key, result); return result;
    },
    recoverWaitingPresentation: async (kind: 'subagent' | 'console', id: RunId | ConsoleId, actualOwner: Owner) => claims.get(claimKey(kind, id, actualOwner)) ?? 'absent' as const,
    releaseWaitingPresentation: async (kind: 'subagent' | 'console', id: RunId | ConsoleId, actualOwner: Owner, address: TerminalAddress) => {
      const key = claimKey(kind, id, actualOwner);
      if (claims.get(key)?.address === address) claims.delete(key);
    },
  };
  const panes = createAuxiliaryPanes(options);
  return { owner, placement, layout, terminals, created, killed, removed, lookups, sourceLaunches, commands, options, panes, hc, tabs, writes, claims,
    setDimensions: (address: TerminalAddress, cols: number, rows: number) => terminals.set(address, { ...terminals.get(address)!, cols, rows }),
    addSpace: (id: string, machine: string | null = null): OwnerPlacement => {
      const p = { space: id, tab: `${id}-tab`, pane: `${id}-pane` } as OwnerPlacement;
      spaces.push({ id: p.space, name: id, machine, tabs: [{ id: p.tab, name: id }] }); return p;
    },
    setFocus: (p: OwnerPlacement | null) => { focused = p; },
    onFocusRead: (callback: () => void) => { onFocusRead = callback; },
    failAcknowledgement: (fault: typeof acknowledgementFault) => { acknowledgementFault = fault; },
    failOwnerPlacement: (code: string) => { otherPlacementError = code; },
    emit: (event: HcEvent) => { for (const listener of events) listener(event); },
    setOwnerDisplay: (value: TerminalAddress | null) => { ownerDisplay = value; },
    finish: (address: TerminalAddress) => {
      const ended = { ...terminals.get(address)!, state: 'finished' as const, finishedAt: Date.now(), exitCode: 0 };
      terminals.set(address, ended); layout.delete(address);
      for (const listener of events) listener({ type: 'finished', seq: 1, terminal: address,
        data: { exitCode: 0, signal: null, reason: 'exited', finishedAt: ended.finishedAt } });
    },
  };
}

const independent = { timeoutMs: 1000, ownerRelative: true, independentTab: { name: 'Researcher' } };
const newTabs = (f: ReturnType<typeof fixture>) => f.commands.filter(command => command.name === 'tab.new');

test('opens a source child without an owner display', async () => {
  const f = fixture(); f.setOwnerDisplay(null);
  let restarted: ReturnType<typeof createAuxiliaryPanes> | undefined;
  onTestFinished(async () => {
    if (restarted) f.panes.forgetPresented(() => true);
    await f.panes.dispose(); await restarted?.dispose();
  });
  const reservation = await f.panes.reservePresented('subagent', run, f.owner, independent);
  expect(reservation?.viewer).toBe('t2');
  expect(f.layout.get(reservation!.viewer)).toEqual({ space: f.placement.space, tab: 'new-tab-1', pane: 'pane-t2' });
  expect(newTabs(f)).toEqual([{ name: 'tab.new', args: { space: f.placement.space, mod: 'pane', name: 'Researcher' } }]);
  expect(f.commands.filter(command => command.name === 'pane.focus')).toEqual([{ name: 'pane.focus', args: { terminal: 't2' } }]);
  expect(f.writes.filter(write => 'herdr.tab' in write.labels)).toEqual([{ address: 't2', labels: { 'herdr.space': f.placement.space, 'herdr.tab': 'new-tab-1' } }]);
  expect(f.lookups).not.toContain(f.owner.terminal.address);
  expect(await f.panes.reservePresented('subagent', run, f.owner, independent)).toBe(reservation);
  // A fresh actor sees the same claim and app layout, not the first actor's slots.
  restarted = createAuxiliaryPanes(f.options);
  expect(await restarted.reservePresented('subagent', run, f.owner, independent)).toEqual(reservation);
  f.setFocus(f.addSpace('other/space', 'other'));
  expect(await restarted.reservePresented('subagent', run, f.owner, independent)).toEqual(reservation);
  expect(f.created).toHaveLength(1);
  expect(newTabs(f)).toHaveLength(1);
  expect(f.layout.get(display)).toEqual(f.placement);
  expect(f.sourceLaunches).toEqual([]);
});

test.each(['unplaced', 'small', 'missing', 'finished'])('opens a source child when its owner slot is unusable: %s', async (reason: string) => {
  const f = fixture(); onTestFinished(() => f.panes.dispose());
  if (reason === 'unplaced') f.layout.delete(display);
  if (reason === 'small') f.setDimensions(display, 59, 7);
  if (reason === 'missing') f.terminals.delete(display);
  if (reason === 'finished') f.terminals.set(display, { ...f.terminals.get(display)!, state: 'finished' });
  const before = f.layout.get(display), ownerTerminal = f.terminals.get(display);
  const reservation = await f.panes.reservePresented('subagent', run, f.owner, independent);
  expect(reservation?.viewer).toBe('t2');
  expect(f.layout.get(reservation!.viewer)).toMatchObject({ space: f.placement.space, tab: 'new-tab-1' });
  expect(f.layout.get(display)).toEqual(before);
  expect(f.terminals.get(display)).toEqual(ownerTerminal);
  expect(f.writes.every(write => write.address === reservation!.viewer)).toBe(true);
});

test.each(['no focus', 'qualified space', 'remote owner', 'focus moved'])('refuses a foreign or changed destination before tab creation: %s', async (reason: string) => {
  const f = fixture(); onTestFinished(() => f.panes.dispose());
  f.setOwnerDisplay(null);
  const remote = f.addSpace(reason === 'qualified space' ? 'other/space' : 'other-space', reason === 'remote owner' ? 'other' : null);
  if (reason === 'focus moved') f.onFocusRead(() => f.setFocus(remote));
  else f.setFocus(reason === 'no focus' ? null : remote);
  await expect(f.panes.reservePresented('subagent', run, f.owner, independent)).rejects.toMatchObject({ code: 'destination-missing' });
  expect(newTabs(f)).toEqual([]);
  expect(f.commands).toEqual([]);
  expect(f.sourceLaunches).toEqual([]);
  expect(f.writes.every(write => write.address === 't2' && !('herdr.space' in write.labels))).toBe(true);
  expect([...f.layout]).toEqual([[display, f.placement]]);
});

test.each(['wrong', 'lost', 'receipt', 'existing-receipt'] as const)('rejects wrong-tab acknowledgement without touching another pane: %s', async (fault: 'wrong' | 'lost' | 'receipt' | 'existing-receipt') => {
  const f = fixture(); onTestFinished(() => f.panes.dispose());
  f.setOwnerDisplay(null); f.failAcknowledgement(fault);
  const original = structuredClone(f.tabs(f.placement.space)![0]);
  const unknown = fault === 'receipt' || fault === 'existing-receipt';
  await expect(f.panes.reservePresented('subagent', run, f.owner, independent)).rejects.toMatchObject({
    code: fault === 'receipt' ? 'lost-reply' : fault === 'existing-receipt' ? 'invalid-reply' : 'pane-timeout',
  });
  expect(newTabs(f)).toHaveLength(1);
  expect(f.commands.filter(command => command.name === 'pane.close').map(command => command.args)).toEqual(unknown ? [] : [{ pane: 'empty-pane-1' }]);
  expect(f.commands.filter(command => command.name === 'terminal.park').map(command => command.args)).toEqual(unknown ? [] : [{ terminal: 't2' }]);
  expect(f.tabs(f.placement.space)![0]).toEqual(original);
  expect([...f.layout]).toEqual([[display, f.placement]]);
  expect(f.sourceLaunches).toEqual([]);
  expect(f.killed).toEqual([]); expect(f.removed).toEqual([]);
  expect(f.claims.size).toBe(1);
});

test('refuses to use a focused terminal as the waiting proxy', async () => {
  const f = fixture(); onTestFinished(() => f.panes.dispose()); f.setOwnerDisplay(null);
  f.terminals.set(display, { ...f.terminals.get(display)!, labels: {} });
  f.options.waitingPresentation = async () => ({ address: display, coreId: macCore });
  await expect(f.panes.reservePresented('subagent', run, f.owner, independent)).rejects.toMatchObject({ code: 'pane-not-owned' });
  expect(f.commands).toEqual([]);
  expect(f.writes).toEqual([]);
  expect(f.layout.get(display)).toEqual(f.placement);
});

test('opens a source child again in the currently focused local space after park', async () => {
  const f = fixture(); onTestFinished(() => f.panes.dispose());
  f.setOwnerDisplay(null);
  expect((await f.panes.reservePresented('subagent', run, f.owner, independent))?.viewer).toBe('t2');
  await f.panes.park(run);
  const secondSpace = f.addSpace('second-space'); f.setFocus(secondSpace);
  const second = await f.panes.reservePresented('subagent', run, f.owner, independent);
  expect(second?.viewer).toBe('t3');
  expect(f.layout.get(second!.viewer)).toMatchObject({ space: 'second-space', tab: 'new-tab-2' });
  expect(newTabs(f).map(command => command.args.space)).toEqual(['mac-space', 'second-space']);
  expect(f.killed).toEqual(['t2']);
});

test('a full usable owner tab still opens an adjacent tab in the owner space', async () => {
  const f = fixture(200, 60, 1); onTestFinished(() => f.panes.dispose());
  const first = await f.panes.reservePresented('subagent', run, f.owner, { timeoutMs: 1000, ownerRelative: true });
  expect(f.layout.get(first!.viewer)?.tab).toBe(f.placement.tab);
  f.setFocus(f.addSpace('elsewhere'));
  const next = await f.panes.reservePresented('subagent', otherRun, f.owner, independent);
  expect(f.layout.get(next!.viewer)).toMatchObject({ space: f.placement.space, tab: 'new-tab-1' });
  expect(f.tabs(f.placement.space)?.map(tab => tab.id)).toEqual(['mac-tab', 'new-tab-1']);
  expect(f.commands.find(command => command.name === 'tab.move')?.args).toEqual({ id: 'new-tab-1', index: 2 });
  expect(f.killed).toEqual([]);
});

test('opens a source child only if the standalone proxy meets the minimum', async () => {
  const f = fixture(59, 7); onTestFinished(() => f.panes.dispose());
  expect(await f.panes.reservePresented('subagent', run, f.owner, independent)).toBeNull();
  expect(newTabs(f)).toHaveLength(1);
  expect(f.killed).toEqual(['t2']);
  expect([...f.layout]).toEqual([[display, f.placement]]);
});

test.each(['owner-ambiguous', 'app-disconnected'])('does not treat %s as an absent owner', async (error: string) => {
  const f = fixture(); onTestFinished(() => f.panes.dispose()); f.failOwnerPlacement(error);
  await expect(f.panes.reservePresented('subagent', run, f.owner, independent)).rejects.toMatchObject({ code: error });
  expect(f.created).toEqual([]); expect(newTabs(f)).toEqual([]);
});

test.each(['automatic', 'console', 'zero limit'] as const)('independent option does not enable %s', async (mode: 'automatic' | 'console' | 'zero limit') => {
  const f = fixture(200, 60, mode === 'zero limit' ? 0 : 2); onTestFinished(() => f.panes.dispose()); f.setOwnerDisplay(null);
  expect(await f.panes.reservePresented(mode === 'console' ? 'console' : 'subagent', mode === 'console' ? consoleId : run, f.owner, { ...independent, automatic: mode === 'automatic' })).toBeNull();
  expect(f.created).toEqual([]); expect(newTabs(f)).toEqual([]);
});

test('reservation acknowledges Mac placeholder before view launch', async () => {
  const f = fixture();
  try {
    const result = await f.panes.reservePresented('subagent', run, f.owner, { timeoutMs: 1000, ownerRelative: true });
    expect(result).toMatchObject({ id: run, kind: 'subagent', owner: f.owner, viewer: 't2', pane: 'pane-t2' });
    expect(f.layout.get(result!.viewer)).toEqual({ ...f.placement, pane: 'pane-t2' });
    expect(f.sourceLaunches).toEqual([]);
    expect(f.created).toHaveLength(1);
    expect(f.created[0]).not.toHaveProperty('on');
    expect(f.created[0].parent).toBeNull();
  } finally { await f.panes.dispose(); }
});

test('remote owner never needs box app placement', async () => {
  const f = fixture();
  try {
    const reservation = await f.panes.reservePresented('console', consoleId, f.owner, { timeoutMs: 1000 });
    expect(reservation?.owner).toBe(f.owner);
    expect(reservation?.kind).toBe('console');
    expect(f.layout.get(reservation!.viewer)?.tab).toBe('mac-tab');
    expect(f.lookups).not.toContain('box-1.invalid/t7');
    expect(f.sourceLaunches).toEqual([]);
  } finally { await f.panes.dispose(); }
});

test.each([[59, 8], [60, 7]])('reservation refuses undersized owner %i by %i before launch', async (cols: number, rows: number) => {
  const f = fixture(cols, rows);
  try {
    expect(await f.panes.reservePresented('subagent', run, f.owner, { timeoutMs: 1000 })).toBeNull();
    expect(f.created).toEqual([]);
    expect(f.layout.size).toBe(1);
  } finally { await f.panes.dispose(); }
});

test('reservation retains 60 by 8 minimum and viewer priority', async () => {
  const f = fixture(60, 8, 2);
  try {
    const low = await f.panes.reservePresented('console', consoleId, f.owner, { timeoutMs: 1000, userInitiated: false });
    const first = await f.panes.reservePresented('subagent', run, f.owner, { timeoutMs: 1000, userInitiated: false });
    const next = await f.panes.reservePresented('subagent', otherRun, f.owner, { timeoutMs: 1000, userInitiated: false });
    expect(f.layout.has(low!.viewer)).toBe(false);
    expect(f.layout.has(first!.viewer)).toBe(true);
    expect(f.layout.has(next!.viewer)).toBe(true);
    expect(await f.hc.get(next!.viewer)).toMatchObject({ cols: 60, rows: 8 });
    expect(f.killed).toContain(low!.viewer);
    expect(f.killed).not.toContain(first!.viewer);
    expect(f.sourceLaunches).toEqual([]);
  } finally { await f.panes.dispose(); }
});

test.each(['missing owner', 'no capacity'])('reservation refuses %s before waiting display launch', async (reason: string) => {
  const f = fixture(200, 60, reason === 'no capacity' ? 0 : 2);
  if (reason === 'missing owner') f.setOwnerDisplay(null);
  try {
    expect(await f.panes.reservePresented('console', consoleId, f.owner, { timeoutMs: 1000 })).toBeNull();
    expect(f.created).toEqual([]);
    expect(f.sourceLaunches).toEqual([]);
  } finally { await f.panes.dispose(); }
});

test('an owner display absent from the core refuses before launch', async () => {
  const f = fixture(); f.terminals.delete(display);
  try {
    expect(await f.panes.reservePresented('subagent', run, f.owner, { timeoutMs: 1000 })).toBeNull();
    expect(f.created).toEqual([]);
    expect(f.sourceLaunches).toEqual([]);
  } finally { await f.panes.dispose(); }
});

test('concurrent reservation requests acknowledge one local display', async () => {
  const f = fixture();
  try {
    const [first, second] = await Promise.all([1, 2].map(() => f.panes.reservePresented('subagent', run, f.owner, { timeoutMs: 1000 })));
    expect(second).toBe(first);
    expect(f.created).toHaveLength(1);
    expect(f.layout.size).toBe(2);
  } finally { await f.panes.dispose(); }
});

test.each(['ownerPresentation', 'waitingPresentation'] as const)('missing %s port never launches a source view', async (port: 'ownerPresentation' | 'waitingPresentation') => {
  const f = fixture(); delete f.options[port];
  try {
    expect(await f.panes.reservePresented('subagent', run, f.owner, { timeoutMs: 1000 })).toBeNull();
    expect(f.created).toEqual([]);
    expect(f.sourceLaunches).toEqual([]);
  } finally { await f.panes.dispose(); }
});

test('lost waiting-display reply stays uncertain without another launch', async () => {
  const f = fixture(), launch = f.options.waitingPresentation!;
  delete f.options.recoverWaitingPresentation;
  f.options.waitingPresentation = async (...args: Parameters<NonNullable<AuxiliaryPaneOptions['waitingPresentation']>>) => { await launch(...args); throw new HerdrError('lost-reply', 'Waiting display reply was lost'); };
  try {
    await expect(f.panes.reservePresented('subagent', run, f.owner, { timeoutMs: 1000 })).rejects.toMatchObject({ code: 'lost-reply' });
    await expect(f.panes.reservePresented('subagent', run, f.owner, { timeoutMs: 1000 })).rejects.toMatchObject({ code: 'presentation-uncertain' });
    expect(f.created).toHaveLength(1);
    expect(f.sourceLaunches).toEqual([]);
  } finally { await f.panes.dispose(); }
});

test('a nonlocal waiting handle cannot acknowledge a Mac reservation', async () => {
  const f = fixture();
  f.options.waitingPresentation = async () => ({ address: 'box-1.invalid/t8' as TerminalAddress, coreId: 'box-core' as CoreId });
  try {
    await expect(f.panes.reservePresented('console', consoleId, f.owner, { timeoutMs: 1000 })).rejects.toMatchObject({ code: 'pane-not-owned' });
    expect(f.layout.size).toBe(1);
    expect(f.killed).toEqual([]);
  } finally { await f.panes.dispose(); }
});

test('an ended waiting display is removed after native pane removal', async () => {
  const f = fixture();
  try {
    const reservation = await f.panes.reservePresented('subagent', run, f.owner, { timeoutMs: 1000 });
    f.finish(reservation!.viewer);
    await expect.poll(() => f.terminals.has(reservation!.viewer)).toBe(false);
    expect(f.killed).not.toContain(display);
    expect(f.sourceLaunches).toEqual([]);
  } finally { await f.panes.dispose(); }
});

test('a proved absent failed waiting launch can be retried in the same owner generation', async () => {
  const f = fixture(), launch = f.options.waitingPresentation!; let fail = true;
  f.options.waitingPresentation = async (...args: Parameters<NonNullable<AuxiliaryPaneOptions['waitingPresentation']>>) => { if (fail) { fail = false; throw new HerdrError('launch-failed', 'No display created'); } return launch(...args); };
  Object.assign(f.options, { recoverWaitingPresentation: async () => 'absent' });
  try {
    await expect(f.panes.reservePresented('subagent', run, f.owner, { timeoutMs: 1000 })).rejects.toMatchObject({ code: 'launch-failed' });
    const result = await f.panes.reservePresented('subagent', run, f.owner, { timeoutMs: 1000 });
    expect(result).toMatchObject({ viewer: 't2', kind: 'subagent' }); expect(f.created).toHaveLength(1);
  } finally { await f.panes.dispose(); }
});
test('removing a waiting display also releases its persistent claim', async () => {
  const f = fixture(); const forgotten: string[] = [];
  const releaseClaim = f.options.releaseWaitingPresentation!;
  f.options.releaseWaitingPresentation = async (...args: Parameters<typeof releaseClaim>) => { forgotten.push(args[3]); await releaseClaim(...args); };
  try {
    const first = await f.panes.reservePresented('subagent', run, f.owner, { timeoutMs: 1000 });
    await f.panes.release(first!); expect(forgotten).toEqual(['t2']);
    const second = await f.panes.reservePresented('subagent', run, f.owner, { timeoutMs: 1000 });
    expect(second?.viewer).toBe('t3'); expect(f.layout.size).toBe(2);
  } finally { await f.panes.dispose(); }
});
test('an existing presented viewer remains the owner-relative anchor for another actor', async () => {
  const f = fixture(), other = createAuxiliaryPanes(f.options);
  try {
    const first = await f.panes.reservePresented('subagent', run, f.owner, { timeoutMs: 1000, ownerRelative: true });
    const second = await other.reservePresented('subagent', otherRun, f.owner, { timeoutMs: 1000, ownerRelative: true });
    expect(f.layout.get(first!.viewer)?.tab).toBe('mac-tab');
    expect(f.layout.get(second!.viewer)?.tab).toBe('mac-tab');
    expect(f.commands.filter(command => command.name === 'terminal.keep').map(command => command.args.place)).toEqual(['down', 'right']);
    expect(f.lookups).not.toContain(f.owner.terminal.address);
  } finally { await other.dispose(); await f.panes.dispose(); }
});

test('an earlier owner generation is not used as the current viewer anchor', async () => {
  const f = fixture(), other = createAuxiliaryPanes(f.options);
  try {
    const first = await f.panes.reservePresented('subagent', run, f.owner, { timeoutMs: 1000, ownerRelative: true });
    f.owner.generation = 'next-generation' as Owner['generation'];
    const second = await other.reservePresented('subagent', otherRun, f.owner, { timeoutMs: 1000, ownerRelative: true });
    expect(first).not.toBeNull(); expect(second).not.toBeNull();
    expect(f.commands.filter(command => command.name === 'terminal.keep').map(command => command.args.place)).toEqual(['down', 'down']);
    expect((await f.hc.get(first!.viewer)).labels['spider.owner-generation']).toBe('generation');
    expect((await f.hc.get(second!.viewer)).labels['spider.owner-generation']).toBe('next-generation');
  } finally { await other.dispose(); await f.panes.dispose(); }
});

test('reconciliation keeps leased source views and still reaps unplaced legacy viewers', async () => {
  const f = fixture();
  const addViewer = (address: TerminalAddress, lease: boolean) => {
    const value: TerminalSummary = { ...f.terminals.get(display)!, address, parent: f.owner.terminal.address,
      labels: { 'spider.kind': 'subagent-viewer', 'spider.session': f.owner.sessionId, 'spider.run': run,
        'spider.owner-core': f.owner.terminal.coreId, 'spider.owner-terminal': f.owner.terminal.terminalId,
        ...(lease ? { 'spider.display-lease': '/home/example/lease' } : {}) } };
    f.terminals.set(address, value); f.emit({ type: 'created', seq: 1, terminal: address, data: value });
  };
  try {
    addViewer('leased-view' as TerminalAddress, true);
    await f.panes.reconcile(f.owner);
    expect(f.terminals.has('leased-view' as TerminalAddress)).toBe(true);
    expect(f.killed).not.toContain('leased-view');
    addViewer('legacy-view' as TerminalAddress, false);
    await f.panes.reconcile(f.owner);
    expect(f.terminals.has('legacy-view' as TerminalAddress)).toBe(false);
    expect(f.killed).toContain('legacy-view');
    expect(f.terminals.has('leased-view' as TerminalAddress)).toBe(true);
  } finally { await f.panes.dispose(); }
});

test('a presented reservation clears repairs for the Mac core, not the source core', async () => {
  const f = fixture(), files = await createClientFixture();
  f.options.placementRoot = files.root; f.options.appIdentity = 'mac-app'; f.options.automaticSubagentPanes = true;
  try {
    await writePlacementRepair(files.root, { viewer: 't2' as TerminalAddress, coreId: macCore, anchor: f.placement, app: 'mac-app', error: 'park-failed' });
    expect(await f.panes.reservePresented('subagent', run, f.owner, { timeoutMs: 1000, automatic: true })).not.toBeNull();
    expect(await readPlacementRepairs(files.root)).toEqual([]);
  } finally { await f.panes.dispose(); await files.close(); }
});

test('release retires only the reserved display and keeps its source owner', async () => {
  const f = fixture();
  try {
    const reservation = await f.panes.reservePresented('subagent', run, f.owner, { timeoutMs: 1000 });
    await f.panes.release(reservation!);
    expect(f.killed).toEqual(['t2']);
    expect(f.layout.has(display)).toBe(true);
    expect(f.lookups).not.toContain(f.owner.terminal.address);
    expect(f.sourceLaunches).toEqual([]);
  } finally { await f.panes.dispose(); }
});
