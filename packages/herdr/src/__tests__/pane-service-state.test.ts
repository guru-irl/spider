// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { afterEach, expect, it, vi } from 'vitest';
import { FEED_DISCONNECT_MS, FEED_REFRESH_MS, requestPaneService } from '../../assets/shared/feed.js';
import { indexPaneNavigation } from '../../assets/shared/navigation.js';
import * as paneServiceState from '../../assets/shared/pane-service-state.js';
import { createPaneServiceState, disableUnavailableRemoteActions } from '../../assets/shared/pane-service-state.js';

afterEach(() => vi.restoreAllMocks());
const snapshot = () => ({ version: 1, kind: 'snapshot', complete: true, omittedRows: 0, presentations: [], rows: [] });
function fixture(configured = true) {
  const timers = new Set<{ fire: () => void }>();
  const timer = { every(_ms: number, fire: () => void) { const item = { fire }; timers.add(item); return { cancel() { timers.delete(item); } }; } };
  const request = vi.fn(async (_config: unknown, _exec: unknown, _body: unknown): Promise<any> => snapshot());
  const changed = vi.fn(), exec = vi.fn(async () => ({ code: 0, stdout: '' }));
  const state = createPaneServiceState({ paneServiceConfigured: configured, nodePath: '/fixture/node', cliPath: '/fixture/cli' }, { exec, timer, request, index: indexPaneNavigation, refreshMs: FEED_REFRESH_MS, staleMs: FEED_DISCONNECT_MS, changed });
  return { state, request, changed, timers };
}

const home = { machine: 'box-1.invalid', coreId: 'core-box' };
const homes = { 'session:one': home };

it('asks for session homes on the sidebar snapshot request', async () => {
  const h = fixture();
  await h.state.refresh();
  expect(h.request.mock.calls.map(([, , request]) => request)).toEqual([
    { op: 'snapshot', withSessionHomes: true },
  ]);
});

it('accepts homes and redraws when only the home machine changes', async () => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(100000), h = fixture();
  h.request.mockResolvedValueOnce({ ...snapshot(), sessionHomes: homes });
  await h.state.refresh();
  const first = h.state.state();
  expect(first).toMatchObject({ unavailable: false, snapshot: { sessionHomes: homes }, index: { snapshot: { sessionHomes: homes } } });

  const moved = { 'session:one': { machine: 'box-2.invalid', coreId: 'core-box-2' } };
  clock.mockReturnValue(105000);
  h.request.mockResolvedValueOnce({ ...snapshot(), sessionHomes: moved });
  await h.state.refresh();
  const second = h.state.state();
  expect(second.index?.snapshot).toMatchObject({ sessionHomes: moved });
  expect(second.index?.key).not.toBe(first.index?.key);
});

it('accepts a snapshot without homes and redraws instead of keeping the prior homes', async () => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(100000), h = fixture();
  h.request.mockResolvedValueOnce({ ...snapshot(), sessionHomes: homes });
  await h.state.refresh();
  const first = h.state.state();

  clock.mockReturnValue(105000);
  await h.state.refresh();
  const second = h.state.state();
  expect(second.snapshot).toStrictEqual(snapshot());
  expect(second.index?.snapshot).not.toHaveProperty('sessionHomes');
  expect(second.unavailable).toBe(false);
  expect(second.index?.key).not.toBe(first.index?.key);
});

it.each([
  ['a string', 'invalid'],
  ['an array', [home]],
  ['a non-plain object', new Map()],
  ['129 entries', Object.fromEntries(Array.from({ length: 129 }, (_, i) => [`session-${i}`, home]))],
  ['an invalid session ID', { ...homes, 'bad/id': home }],
  ['an unexpected value key', { ...homes, other: { ...home, extra: true } }],
  ['an empty machine name', { ...homes, other: { ...home, machine: '' } }],
  ['a machine name with a control character', { ...homes, other: { ...home, machine: 'bad\u0085name.invalid' } }],
  ['an oversized UTF-8 machine name', { ...homes, other: { ...home, machine: 'é'.repeat(8193) } }],
  ['a non-string core ID', { ...homes, other: { ...home, coreId: 1 } }],
  ['an invalid core ID', { ...homes, other: { ...home, coreId: 'c'.repeat(257) } }],
] as const)('drops all homes without rejecting the snapshot for %s', async (_label, sessionHomes) => {
  const h = fixture(), rest = { ...snapshot(), revision: 42, machines: [], targetFacts: {} };
  h.request.mockResolvedValueOnce({ ...rest, sessionHomes });
  await h.state.refresh();
  const current = h.state.state();
  expect(current.unavailable).toBe(false);
  expect(current.snapshot).toStrictEqual(rest);
  expect(current.index?.snapshot).toStrictEqual(rest);
});

it('does no service work when the capability is not configured', async () => {
  const h = fixture(false);
  expect(h.state.state()).toMatchObject({ configured: false, unavailable: false, snapshot: null, index: null });
  await h.state.refresh();
  expect(h.request).not.toHaveBeenCalled(); expect(h.timers.size).toBe(0);
});

it('retains the last valid snapshot through failure, then disables remote actions after bounded staleness', async () => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(100000), h = fixture();
  expect(h.state.state().unavailable).toBe(true);
  await h.state.refresh(); const valid = h.state.state().snapshot;
  expect(valid).not.toBeNull(); expect(h.state.state().unavailable).toBe(false);
  clock.mockReturnValue(105000); h.request.mockResolvedValueOnce({ ...snapshot(), rows: [{ children: null }] });
  await h.state.refresh();
  expect(h.state.state()).toMatchObject({ snapshot: valid, unavailable: false });
  clock.mockReturnValue(100000 + FEED_DISCONNECT_MS);
  expect(h.state.state()).toMatchObject({ snapshot: valid, unavailable: false });
  clock.mockReturnValue(100001 + FEED_DISCONNECT_MS);
  expect(h.state.state()).toMatchObject({ snapshot: valid, unavailable: true });
  const rows = [
    { id: 'remote', terminal: 'box-1.invalid/a', machine: 'box-1.invalid', action: { kind: 'pane' } },
    { id: 'child', ownerId: 'remote', terminal: 'local-viewer', machine: null, action: { kind: 'focus' } },
    { id: 'local', terminal: 'core/a', machine: null, action: { kind: 'focus' } },
  ];
  expect(disableUnavailableRemoteActions(rows, true, 'core')).toEqual([
    expect.objectContaining({ id: 'remote', action: null }), expect.objectContaining({ id: 'child', action: null }), rows[2],
  ]);
  expect(disableUnavailableRemoteActions(rows, false, 'core')).toBe(rows);
});

it('does not replace a good snapshot with an unprojectable target', async () => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(100000), h = fixture();
  await h.state.refresh(); const valid = h.state.state().snapshot;
  clock.mockReturnValue(105000);
  h.request.mockResolvedValueOnce({ ...snapshot(), rows: [{ sessionId: 's', generation: 'g', owner: { terminal: { address: 'box-1.invalid/a' } }, target: { coreId: 'remote', terminalId: 'a', address: 'box-1.invalid/a' }, name: 'Owner', status: 'working', machineKey: 'box-1.invalid', children: [], consoles: [], unavailableReason: null }] });
  await h.state.refresh();
  expect(h.state.state().snapshot).toBe(valid);
});

it('bounds a hung request, coalesces callers, backs off, and ignores its late result', async () => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(100000), h = fixture();
  let release!: (value: any) => void;
  h.request.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  const first = h.state.refresh(), second = h.state.refresh();
  expect(first).toBe(second); expect(h.request).toHaveBeenCalledTimes(1); expect(h.timers.size).toBe(1);
  clock.mockReturnValue(105000); [...h.timers][0].fire(); await first;
  expect(h.state.state()).toMatchObject({ snapshot: null, unavailable: true });
  release(snapshot()); await Promise.resolve();
  expect(h.state.state().snapshot).toBeNull();
  await h.state.refresh(); expect(h.request).toHaveBeenCalledTimes(1);
  clock.mockReturnValue(110000); await h.state.refresh();
  expect(h.request).toHaveBeenCalledTimes(2); expect(h.state.state().unavailable).toBe(false);
  expect(h.timers.size).toBe(0);
});

it('backs off repeated failures and does not publish an in-flight reply after close', async () => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(100000), h = fixture();
  h.request.mockRejectedValueOnce(new Error('down')).mockRejectedValueOnce(new Error('down'));
  await h.state.refresh(); clock.mockReturnValue(105000); await h.state.refresh();
  clock.mockReturnValue(114999); await h.state.refresh(); expect(h.request).toHaveBeenCalledTimes(2);
  let release!: (value: any) => void;
  h.request.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  clock.mockReturnValue(115000); const pending = h.state.refresh();
  const notifications = h.changed.mock.calls.length; h.state.close(); release(snapshot()); await pending;
  expect(h.changed).toHaveBeenCalledTimes(notifications); expect(h.state.state().snapshot).toBeNull();
  await h.state.refresh(); expect(h.request).toHaveBeenCalledTimes(3); expect(h.timers.size).toBe(0);
});

it('recovers if an in-flight refresh promise is orphaned without firing its timeout', async () => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(100000), h = fixture();
  await h.state.refresh();
  expect(h.state.state().unavailable).toBe(false);

  // Simulate an orphaned refresh: request never settles AND its timeout timer never fires.
  let releaseLate!: (value: any) => void;
  h.request.mockImplementationOnce(() => new Promise(resolve => { releaseLate = resolve; }));
  clock.mockReturnValue(105000);
  const orphaned = h.state.refresh();
  expect(h.request).toHaveBeenCalledTimes(2);

  // Within the in-flight window, callers still coalesce onto the pending promise.
  clock.mockReturnValue(109000);
  expect(h.state.refresh()).toBe(orphaned);
  expect(h.request).toHaveBeenCalledTimes(2);

  // Once the in-flight refresh is well past its own timeout without settling, a new refresh abandons it.
  clock.mockReturnValue(120001);
  const nextSnap = { ...snapshot(), revision: 7 };
  h.request.mockResolvedValueOnce(nextSnap);
  const recovered = h.state.refresh();
  expect(recovered).not.toBe(orphaned);
  await recovered;
  expect(h.request).toHaveBeenCalledTimes(3);
  expect(h.state.state()).toMatchObject({ snapshot: nextSnap, unavailable: false });

  // Late settlement of the orphaned promise must not overwrite the newer snapshot,
  // call changed(), or clear a newer in-flight pending refresh.
  let releaseThird!: (value: any) => void;
  clock.mockReturnValue(125001);
  h.request.mockImplementationOnce(() => new Promise(resolve => { releaseThird = resolve; }));
  const third = h.state.refresh();
  const changedBeforeLate = h.changed.mock.calls.length;
  releaseLate({ ...snapshot(), revision: 999 });
  await orphaned;
  expect(h.state.state().snapshot).toBe(nextSnap);
  expect(h.changed).toHaveBeenCalledTimes(changedBeforeLate);
  // The third refresh must still be coalesced (not cleared by the orphaned finally).
  expect(h.state.refresh()).toBe(third);
  const thirdSnap = { ...snapshot(), revision: 8 };
  releaseThird(thirdSnap);
  await third;
  expect(h.state.state().snapshot).toBe(thirdSnap);
  expect(h.timers.size).toBe(0);
});


const childKey = { sessionId: 'session-one', generation: 'gen-one', runId: 'run-one', coreId: 'core-one', terminalId: 'owner', createdMs: 42 };
function openFixture() {
  const timers = new Set<{ fire: () => void }>();
  const changed = vi.fn(), refresh = vi.fn();
  const timer = { after(_ms: number, fire: () => void) { const item = { fire }; timers.add(item); return { cancel() { timers.delete(item); } }; } };
  const create = (paneServiceState as any).createSubagentOpenState;
  expect(create).toBeTypeOf('function');
  const state = create({ timer, changed, refresh });
  return { state, timers, changed, refresh };
}

it('drops a late opening result for a replaced owner', async ({ onTestFinished }) => {
  const h = openFixture();
  onTestFinished(() => h.state.close());
  let release!: (value: unknown) => void;
  let calls = 0;
  const pending = h.state.open(childKey, () => { calls++; return new Promise((resolve: (value: unknown) => void) => { release = resolve; }); });
  expect(h.state.state({ ...childKey })).toEqual({ kind: 'opening' });
  h.state.reconcile((_key: typeof childKey) => 'replaced');
  const successor = { ...childKey, createdMs: 43 };
  const next = h.state.open(successor, async () => { calls++; return { status: 'pending', reason: 'operation-in-progress' }; });
  release({ status: 'pending', reason: 'destination-missing' });
  await Promise.all([pending, next]);
  expect(h.state.state(childKey)).toBeNull();
  expect(h.state.state(successor)).toEqual({ kind: 'opening' });
  expect(calls).toBe(2);
  let afterClose!: (value: unknown) => void;
  const other = h.state.open({ ...childKey, runId: 'other-run' }, () => new Promise((resolve: (value: unknown) => void) => { afterClose = resolve; }));
  const callbacks = [...h.timers];
  h.state.close();
  const notices = h.changed.mock.calls.length;
  callbacks.forEach(item => item.fire());
  afterClose({ status: 'complete', reason: 'presented', presentation: null });
  await other;
  expect(h.timers.size).toBe(0);
  expect(h.changed).toHaveBeenCalledTimes(notices);
  expect(h.refresh).toHaveBeenCalledTimes(1);
});

it('times out observation without replaying the open', async ({ onTestFinished }) => {
  vi.useFakeTimers();
  let release!: (value: any) => void;
  const changed = vi.fn(), refresh = vi.fn();
  const state = paneServiceState.createSubagentOpenState({
    timer: { after(ms: number, fire: () => void) { const id = setTimeout(fire, ms); return { cancel() { clearTimeout(id); } }; } },
    changed, refresh,
  });
  onTestFinished(() => { state.close(); release?.({ status: 'complete', reason: 'presented', presentation: null }); vi.useRealTimers(); });
  const request = vi.fn(() => new Promise<any>((resolve: (value: any) => void) => { release = resolve; }));
  const pending = state.open(childKey, request);
  await state.open({ ...childKey }, request);
  vi.advanceTimersByTime(29999);
  expect(state.state(childKey)).toEqual({ kind: 'opening' });
  vi.advanceTimersByTime(1);
  expect(state.state(childKey)).toEqual({ kind: 'error', reason: 'Viewer not confirmed. Try again.' });
  expect(request).toHaveBeenCalledTimes(1);
  release({ status: 'complete', reason: 'presented', presentation: null });
  await pending;
  expect(refresh).toHaveBeenCalledTimes(1);
  expect(state.state(childKey)).toEqual({ kind: 'error', reason: 'Viewer not confirmed. Try again.' });
  state.reconcile((_key: typeof childKey) => 'open');
  expect(state.state(childKey)).toBeNull();
});

for (const [reason, message] of [
  ['view-unplaced', 'No viewer pane is available.'],
  ['inventory-unavailable', 'The source is unavailable. Try again.'],
  ['transport', 'Could not open the viewer.'],
  ['constructor', 'Could not open the viewer.'],
] as const) {
  it(`shows ${reason} on the child and permits a retry`, async ({ onTestFinished }) => {
    const h = openFixture(); onTestFinished(() => h.state.close());
    await h.state.open(childKey, async () => { throw new Error(reason); });
    expect(h.state.state(childKey)).toEqual({ kind: 'error', reason: message });
    await h.state.open(childKey, async () => ({ status: 'complete', reason: 'presented' }));
    expect(h.state.state(childKey)).toEqual({ kind: 'opening' });
    expect(h.refresh).toHaveBeenCalledTimes(1);
  });
}

it('accepts a pending result only for opted-in subagent requests', async () => {
  const exec = vi.fn(async (_program: string, _args: string[], _options?: { timeout: number }) => ({ code: 0, stdout: JSON.stringify({ version: 1, kind: 'outcome', outcome: { status: 'pending', reason: 'operation-in-progress' } }) }));
  const config = { nodePath: 'node', cliPath: 'cli' };
  const request = { op: 'open-auxiliary', sessionId: 'session-one', generation: 'gen-one', view: { kind: 'subagent', runId: 'run-one' } } as const;
  await expect((requestPaneService as any)(config, exec, request, { allowInProgress: true })).resolves.toEqual({ status: 'pending', reason: 'operation-in-progress' });
  const wire = JSON.parse(exec.mock.calls[0]![1].at(-1)!);
  expect(wire).not.toHaveProperty('allowInProgress');
  await expect(requestPaneService(config, exec, request as any)).rejects.toThrow('operation-in-progress');
  await expect((requestPaneService as any)(config, exec, { ...request, view: { kind: 'console', consoleId: 'console-one' } }, { allowInProgress: true })).rejects.toThrow('operation-in-progress');
  await expect((requestPaneService as any)(config, exec, { ...request, mode: 'automatic' }, { allowInProgress: true })).rejects.toThrow('operation-in-progress');
  await expect((requestPaneService as any)(config, exec, { op: 'open-existing', sessionId: 'session-one', generation: 'gen-one', slot: null }, { allowInProgress: true })).rejects.toThrow('operation-in-progress');
  exec.mockResolvedValueOnce({ code: 0, stdout: JSON.stringify({ version: 1, kind: 'outcome', outcome: { status: 'pending', reason: 'view-unplaced' } }) });
  await expect((requestPaneService as any)(config, exec, request, { allowInProgress: true })).rejects.toThrow('view-unplaced');
});
