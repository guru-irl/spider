// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import { createPresentationApp, presentationAppCommand, presentationRows, requirePaneHeadless, stableTerminal, paneHeaderFunctions, paneActionFunctions, paneNavigation, type PaneFixture, type PresentationDocument } from './pane-presentations.js';

describe('cross-machine presentation fixtures', () => {
  it('reserves an explicit mod slot without launching an execution terminal', async () => {
    const calls: readonly string[][] = [];
    const app = createPresentationApp(async args => { (calls as string[][]).push([...args]); return args[0] === 'ls' ? { terminals: [] } : { address: 't1' }; });
    const space = await app('space.new', { name: 'Work', folder: '/home/example', argv: ['/bin/cat'] });
    const slot = await app('tab.new', { space: space.space, mod: 'spider-pane-waiting', props: { operationId: 'open-1' } });
    const world = await app('ls', {});
    expect(world.spaces[0].tabs[1]).toMatchObject({ id: slot.tab });
    expect(world.spaces[0].tabs[1]).not.toHaveProperty('panes');
    expect(world.spaces[0].tabs[1].terminals).toEqual([]);
    expect(calls.filter(args => args[0] === 'run')).toHaveLength(1);
  });
  it('adopts one local proxy beside the captured anchor and refuses a remote app pane', async () => {
    const app = createPresentationApp(async args => args[0] === 'run' ? { address: 't1' } : args[0] === 'ls' ? { terminals: [] } : { state: 'live', address: args[1] });
    const created = await app('space.new', { name: 'Work', argv: ['/bin/cat'] });
    const split = await app('pane.split', { pane: created.pane, direction: 'down', mod: 'spider-pane-waiting', props: { operationId: 'split-1' } });
    await app('pane.focus', { pane: split.pane });
    expect(await app('terminal.keep', { terminal: 'proxy-1', place: 'right' })).toMatchObject({ pending: true });
    expect((await app('status', {})).focused_pane).toBe(split.pane);
    expect(presentationRows(await app('ls', {}) as PresentationDocument).filter(row => row.terminal === 'proxy-1')).toHaveLength(1);
    await app('terminal.keep', { terminal: 'proxy-1', place: 'right' });
    expect(presentationRows(await app('ls', {}) as PresentationDocument).filter(row => row.terminal === 'proxy-1')).toHaveLength(1);
    expect((await app('status', {})).tab).toBe(created.tab);
    await expect(app('terminal.keep', { terminal: 'box-1.invalid/t1', place: 'right' })).rejects.toThrow('local');
  });
  it('navigates only between owned adjacent panes and reconnects neighbors after removal', async () => {
    const app = createPresentationApp(async args => args[0] === 'run' ? { address: 't1' } : args[0] === 'ls' ? { terminals: [] } : { state: 'live', address: args[1] });
    const owner = await app('space.new', { argv: ['/bin/cat'] });
    const waiting = await app('pane.split', { pane: owner.pane, direction: 'down', mod: 'spider-pane-waiting' });
    const viewer = await app('terminal.keep', { terminal: 'viewer-1', place: 'down' });
    await app('ls', {});
    await app('pane.focus', { pane: owner.pane });
    await app('pane.go', { direction: 'down' });
    expect((await app('status', {})).focused_pane).toBe(waiting.pane);
    await app('pane.go', { direction: 'down' });
    expect((await app('status', {})).focused_pane).toBe(viewer.pane);
    await app('pane.close', { pane: waiting.pane });
    await app('pane.go', { direction: 'up' });
    expect((await app('status', {})).focused_pane).toBe(owner.pane);
    await app('pane.go', { direction: 'left' });
    expect((await app('status', {})).focused_pane).toBe(owner.pane);
  });
  it('adopts only verified live labels, without moving shown terminals or taking focus', async () => {
    let records: Record<string, any>[] = [];
    const app = createPresentationApp(async args => args[0] === 'run' ? { address: 't1' } : args[0] === 'ls' ? { terminals: records }
      : args[0] === 'get' ? { ...records.find(row => row.address === args[1]), ...(args[1] === 't4' ? { state: 'finished' } : {}) } : {});
    const owner = await app('space.new', { argv: ['/bin/cat'] });
    const labels = { 'herdr.space': owner.space, 'herdr.tab': owner.tab };
    records = [
      { address: 't1', state: 'live', labels: { 'herdr.space': 'ignore-while-shown' } },
      { address: 't2', state: 'live', labels },
      { address: 't3', state: 'live', labels: { 'herdr.space': owner.space } },
      { address: 't4', state: 'live', labels }, // Dies between the listing and the exact get.
      { address: 't5', state: 'live', labels: { ...labels, 'herdr.tab': 'deleted-tab' } },
      { address: 't6', state: 'live', labels: { 'herdr.space': 'missing-space', 'herdr.tab': 'missing-tab' } },
    ];
    const rows = presentationRows(await app('ls', {}) as PresentationDocument);
    expect(rows.map(row => row.terminal).sort()).toEqual(['t1', 't2', 't3', 't5', 't6']);
    expect(rows.filter(row => row.tab === owner.tab).map(row => row.terminal)).toEqual(['t1', 't2']);
    expect(rows.find(row => row.terminal === 't3')).toMatchObject({ space: owner.space, tab: expect.not.stringMatching(`^${owner.tab}$`) });
    expect(rows.find(row => row.terminal === 't5')).toMatchObject({ space: owner.space, tab: 'deleted-tab' });
    expect(rows.find(row => row.terminal === 't6')).toMatchObject({ space: 'missing-space', tab: 'missing-tab' });
    expect((await app('status', {})).focused_pane).toBe(owner.pane);
    expect(presentationRows(await app('ls', {}) as PresentationDocument)).toEqual(rows);
    await app('pane.go', { direction: 'right' });
    expect((await app('status', {})).focused_pane).toBe(rows.find(row => row.terminal === 't2')?.pane);
  });
  it.each([true, false])('removes only a proved exited proxy, with finished inventory rows=%s', async includesFinished => {
    let state = 'live', reason: string | null = null; const calls: string[][] = [];
    const app = createPresentationApp(async args => { calls.push([...args]); return args[0] === 'run' ? { address: 't1' } : args[0] === 'ls' ? { terminals: [{ address: 't1', state: 'live' }, ...(includesFinished || state === 'live' ? [{ address: 't2', state }] : [])] } : { address: args[1], state, reason, labels: { 'spider.kind': 'pane-proxy' } }; });
    const owner = await app('space.new', { argv: ['/bin/cat'] });
    const shown = await app('terminal.keep', { terminal: 't2', place: 'down' });
    expect(presentationRows(await app('ls', {}) as PresentationDocument).some(row => row.pane === shown.pane)).toBe(true);
    state = 'finished'; reason = 'exited';
    expect(presentationRows(await app('ls', {}) as PresentationDocument)).toEqual([{ space: owner.space, tab: owner.tab, pane: owner.pane, terminal: 't1' }]);
    await expect(app('pane.focus', { pane: shown.pane })).rejects.toThrow('unknown owned pane');
    expect(calls.some(args => args[0] === 'kill' || args[0] === 'rm')).toBe(false);
  });
  it('decodes the external tab movement index as a number', () => {
    expect(presentationAppCommand(['do', 'tab.move', '--id', 'tab-1', '--index', '2'])).toEqual({ name: 'tab.move', args: { id: 'tab-1', index: 2 } });
  });
  it('moves an owned fallback tab by its one-based index while retaining pane focus', async () => {
    const app = createPresentationApp(async args => args[0] === 'ls' ? { terminals: [] } : { address: 't1' });
    const owner = await app('space.new', { argv: ['/bin/cat'] });
    const middle = await app('tab.new', { space: owner.space, mod: 'spider-pane-waiting' });
    const target = await app('tab.new', { space: owner.space, mod: 'spider-pane-waiting' });
    await app('tab.move', { id: target.tab, index: 2 });
    expect((await app('ls', {})).spaces[0].tabs.map((tab: { id: string }) => tab.id)).toEqual([owner.tab, target.tab, middle.tab]);
    expect((await app('status', {})).focused_pane).toBe(target.pane);
  });
  it('Send back removes a display without killing its execution program', async () => {
    const calls: string[][] = [];
    const app = createPresentationApp(async args => { calls.push([...args]); return args[0] === 'ls' ? { terminals: [] } : { address: 't1', state: 'live' }; });
    await app('space.new', { name: 'Work', argv: ['/bin/cat'] });
    await app('terminal.park', { terminal: 't1' });
    expect(presentationRows(await app('ls', {}) as PresentationDocument)).toEqual([]);
    expect(calls.some(args => args[0] === 'kill')).toBe(false);
  });
  it('closes only the requested owned space and its display terminals', async () => {
    const calls: string[][] = []; let next = 0;
    const app = createPresentationApp(async args => { calls.push([...args]); return args[0] === 'run' ? { address: `t${++next}` } : args[0] === 'ls' ? { terminals: [] } : { state: 'live', address: args[1] }; });
    const first = await app('space.new', { name: 'Keep', argv: ['/bin/cat'] });
    const second = await app('space.new', { name: 'Close', argv: ['/bin/cat'] });
    await app('space.close', { id: second.space, confirmed: true });
    expect((await app('ls', {})).spaces.map((space: { id: string }) => space.id)).toEqual([first.space]);
    expect(calls.filter(args => args[0] === 'kill')).toEqual([['kill', second.terminal, '--json']]);
    expect(presentationRows(await app('ls', {}) as PresentationDocument)).toEqual([{ space: first.space, tab: first.tab, pane: first.pane, terminal: first.terminal }]);
  });
  it('rejects unknown app operations instead of inventing a successful result', async () => {
    const app = createPresentationApp(async () => ({}));
    await expect(app('pane.swap', {})).rejects.toThrow('unsupported');
    const commands = await app('commands', {});
    expect(commands.commands.find((row: { name: string }) => row.name === 'pane.swap')).toBeUndefined();
  });
  it('compares terminal incarnation and process identity without transient status fields', () => {
    const before = { address: 't7', state: 'live', created_ms: 10, pid: 70, labels: { name: 'unrelated' }, foreground: { pid: 70, cwd: '/home/example' }, status: null, cols: 80, rows: 24 };
    expect(stableTerminal({ ...before, status: { state: 'working' } })).toEqual(stableTerminal(before));
    expect(stableTerminal({ ...before, created_ms: 11 })).not.toEqual(stableTerminal(before));
    expect(stableTerminal({ ...before, pid: 71 })).not.toEqual(stableTerminal(before));
    expect(stableTerminal({ ...before, state: 'finished' })).not.toEqual(stableTerminal(before));
  });
  it('loads the installed pane rules without substituting native rendering', async () => {
    const root = fileURLToPath(new URL('../../../../', import.meta.url));
    const headers = await paneHeaderFunctions(root), actions = await paneActionFunctions(root);
    expect(headers.paneMachineFact({ address: 't1', programIsAgent: true, labels: {} }, [], 'desk-fixture')).toEqual({ label: 'desk-fixture', known: true });
    expect(headers.paneMachineFact({ address: 't1', programIsAgent: false, labels: {} }, [])).toBeNull();
    expect(headers.paneMachineFact({ address: 'proxy-1', programIsAgent: true, labels: { 'spider.kind': 'pane-proxy' } }, [])).toEqual({ label: 'Machine unavailable', known: false });
    const effects: string[] = [];
    await actions.handlePaneCommand('close', { pane: { pane: 'p1' }, header: { labels: {} }, presentation: null }, { nativeClose: () => { effects.push('native-close'); }, notify: () => { throw new Error('native close was refused'); } });
    expect(effects).toEqual(['native-close']);
  });
  it('projects a disabled non-terminal owner with the installed navigation rules', async () => {
    const app = createPresentationApp(async args => args[0] === 'ls' ? { terminals: [] } : { address: 't1', state: 'live' });
    const anchor = await app('space.new', { name: 'Work', argv: ['/bin/cat'] });
    const fixture = { packageRoot: fileURLToPath(new URL('../../../../', import.meta.url)), app, anchor, suite: { cores: { local: { coreId: 'core-local' } } }, snapshot: async () => ({ version: 1, kind: 'snapshot', complete: true, omittedRows: 0, revision: 1, machines: [], targetFacts: {}, presentations: [], rows: [{ sessionId: 'unhosted', generation: null, name: 'Unhosted', owner: null, target: null, status: 'unknown', updatedAt: Date.now(), machineKey: 'box-1.invalid', unavailableReason: 'not-in-hc', children: [], consoles: [] }] }) } as unknown as PaneFixture;
    const rows = await paneNavigation(fixture);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ name: 'Unhosted', action: null, disabledReason: 'Not in an hc terminal' });
  });
  it('blocks native interaction before launching or focusing an app', () => {
    expect(() => requirePaneHeadless('app')).toThrow('missing-prerequisite');
    expect(() => requirePaneHeadless('headless')).not.toThrow();
  });
});
