// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { paths } from '@spider/db-core';
import { afterEach, expect, test, vi } from 'vitest';
import type { HcClient } from '../contracts.js';
import {
  encodePaneServiceReply, encodePaneServiceRequest, parseMachineChoice, parsePaneAgentRow, parsePanePresentation,
  parsePaneServiceRequest, parsePaneServiceWireReply, parsePaneSlot, PANE_REPLY_LIMIT,
} from '../panes/codec.js';
import { createPaneService, type PaneService, type PaneServicePorts } from '../panes/service.js';
import type { PaneRoamOutcome, PaneRoamRequest, PaneRoamSessionRow, PaneServiceRequest, PlacementState } from '../panes/types.js';

const sessionId = 'session-1', boxId = 'build-box', operationId = 'stop-session-1';
const action = { version: 1, op: 'roam-session-action', operationId, sessionId, action: 'stop', machineId: boxId, homeEpoch: 7 } as const;
const binding = { presentationId: 'p1', expectedRevision: 3 };
const boundAction = { ...action, ...binding };
const statusRead = { version: 1, op: 'roam-session-status', operationId: 'read-session-1', sessionId } as const;
const snapshotRequest = { version: 1, op: 'snapshot', operationId: 'display' } as const;
const emptySnapshot = { version: 1, kind: 'snapshot', complete: true, omittedRows: 0, revision: 1, machines: [], presentations: [], rows: [], targetFacts: {} } as const;
const stoppedRow: PaneRoamSessionRow = {
  sessionId, name: 'Example', machineId: boxId, homeEpoch: 8, homeState: 'stopped', status: 'stopped', reason: null, observedAt: 1_798_500_000_123,
};
function hubOutcome(request: PaneRoamRequest): PaneRoamOutcome {
  return {
    version: 1, kind: 'roam-session-outcome', operationId: request.operationId, sessionId: request.sessionId,
    machineId: boxId, homeEpoch: 8, homeState: 'stopped', outcome: 'complete', status: 'stop-pending',
    reason: 'box-unreachable', observedAt: null,
  };
}
function send(service: PaneService, input: PaneServiceRequest) {
  const request = parsePaneServiceRequest(JSON.parse(encodePaneServiceRequest(input)));
  return service.request(request).then(reply => parsePaneServiceWireReply(JSON.parse(encodePaneServiceReply(reply))));
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const close of cleanup.splice(0).reverse()) await close();
});
async function fixture(withPresentation = false) {
  const base = join(paths.scratch('worktree', process.cwd()), 'pane-roam');
  await mkdir(base, { recursive: true });
  const root = await mkdtemp(join(base, 'p-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const presentation = parsePanePresentation({
    id: 'p1', revision: 3, mode: 'proxy', role: 'agent', proxy: 'core-local/t8', slot: null,
    visibility: 'visible', launch: 'acknowledged', closeOperationId: null, conversion: null,
    target: { coreId: 'core-box', terminalId: 't7', address: 'core-box/t7', createdMs: 17, identityLabels: {},
      alias: 'build-box', machineId: boxId, kind: 'session', sessionId, generation: 'gen-1', homeEpoch: 7,
      runId: null, consoleId: null, name: 'Example', cwd: '/home/example/work' },
  });
  let state: PlacementState = { version: 2, revision: 1, presentations: withPresentation ? [presentation] : [], slots: [], attempts: [], choices: [], launches: [] };
  const terminal = vi.fn(async () => { throw new Error('No terminal feed'); });
  const dispatch = vi.fn(async () => ({ status: 'complete' as const, reason: 'applied', presentation }));
  const roamSessionAction = vi.fn(async (request: PaneRoamRequest) => hubOutcome(request));
  const inventory = vi.fn<PaneServicePorts['inventory']>(async () => ({ version: 1, rows: [], next: null, complete: true }));
  const ports: PaneServicePorts = {
    root, app: null, clock: Date.now,
    store: { read: async () => state, update: async change => (state = { ...change(state), revision: state.revision + 1 }) },
    hc: { identity: async () => ({ coreId: 'core-local', socket: '/unused', sessionNamespace: 'test' }), get: terminal } as unknown as HcClient,
    coreAvailable: async () => true, validateTarget: terminal, closeSession: terminal,
    machines: async () => [], inventory, targetFacts: async () => ({}), renewLeases: async () => {},
    appCapabilities: async () => ({ backgroundTabCreation: false, explicitTargetSwap: false, noFocusConversion: false, commandDigest: 'a'.repeat(64) }),
    subscribe: () => () => {}, schedule: () => () => {}, dispatch, roamSessionAction,
  };
  function start() {
    const service = createPaneService(ports);
    cleanup.push(() => service.stop());
    return service;
  }
  return { ports, start, inventory, terminal, dispatch, roamSessionAction };
}

function ordinaryInventory(f: Awaited<ReturnType<typeof fixture>>) {
  const row = parsePaneAgentRow({
    sessionId: 'ordinary-session', name: 'Ordinary', status: 'ready', updatedAt: 12, machineKey: 'core-local',
    generation: null, owner: null, target: null, unavailableReason: 'not-in-hc', children: [], consoles: [],
  });
  f.ports.machines = async () => [parseMachineChoice({ key: 'core-local', label: 'Local', alias: null, state: 'connected', coreId: 'core-local', machineId: null })];
  f.inventory.mockResolvedValue({ version: 1, rows: [row], next: null, complete: true });
  return row;
}

test('rejects half of a presentation binding', () => {
  expect(() => parsePaneServiceRequest({ ...action, presentationId: binding.presentationId })).toThrow();
  expect(() => parsePaneServiceRequest({ ...action, expectedRevision: binding.expectedRevision })).toThrow();
  expect(parsePaneServiceRequest(boundAction)).toEqual(boundAction);
  expect(parsePaneServiceRequest(action)).toEqual(action);
});

test('accepts only known roaming actions and positive safe home epochs', () => {
  for (const variant of ['stop', 'kill-now', 'start'] as const) {
    const request = { ...action, action: variant };
    expect(parsePaneServiceRequest(JSON.parse(encodePaneServiceRequest(request)))).toEqual(request);
  }
  for (const epoch of [0, -1, 7.5, Number.MAX_SAFE_INTEGER + 1, '7', null]) {
    expect(() => parsePaneServiceRequest({ ...action, homeEpoch: epoch })).toThrow();
  }
  expect(() => parsePaneServiceRequest({ ...action, action: 'close' })).toThrow();
  expect(() => parsePaneServiceRequest({ ...statusRead, expectedRevision: 3 })).toThrow();
});

test('validates roaming outcome and row tags, epochs, and observation times', () => {
  const reply = { ...hubOutcome(statusRead), observedAt: 0 };
  expect(parsePaneServiceWireReply(JSON.parse(encodePaneServiceReply(reply)))).toEqual(reply);
  for (const invalid of [
    { outcome: 'saved' }, { status: 'finished' }, { homeState: 'finished' }, { homeEpoch: 0 },
    { observedAt: -1 }, { observedAt: 1.1 }, { observedAt: Number.MAX_SAFE_INTEGER + 1 }, { observedAt: '1000' }, { pid: 123 },
  ]) expect(() => parsePaneServiceWireReply({ ...reply, ...invalid })).toThrow();
  for (const invalid of [
    { status: 'finished' }, { homeState: null }, { homeEpoch: 0 }, { observedAt: Number.MAX_SAFE_INTEGER + 1 }, { cwd: '/private' },
  ]) expect(() => parsePaneServiceWireReply({ ...emptySnapshot, roamSessions: [{ ...stoppedRow, ...invalid }] })).toThrow();
  expect(() => parsePaneServiceWireReply({ ...emptySnapshot, roamSessions: Array(129).fill(stoppedRow) })).toThrow();
});

test('binds an action without a new feed', async () => {
  const f = await fixture(true), service = f.start();
  const wrong = await send(service, { ...boundAction, operationId: 'wrong', sessionId: 'wrong-session' });
  const stale = await send(service, { ...boundAction, operationId: 'stale', expectedRevision: 2 });
  const absent = await send(service, { ...boundAction, operationId: 'absent', presentationId: 'missing' });
  expect(wrong).toMatchObject({ kind: 'roam-session-outcome', outcome: 'refused', sessionId: 'wrong-session' });
  expect(stale).toMatchObject({ kind: 'roam-session-outcome', outcome: 'refused', operationId: 'stale' });
  expect(absent).toMatchObject({ kind: 'roam-session-outcome', outcome: 'refused', operationId: 'absent' });
  expect(f.roamSessionAction).not.toHaveBeenCalled();

  const moving = { ...hubOutcome(action), outcome: 'pending', homeState: 'moving', status: 'moving', reason: 'waiting-for-move' } as const;
  f.roamSessionAction.mockResolvedValueOnce(moving);
  expect(await send(service, boundAction)).toEqual(moving);
  expect(f.roamSessionAction).toHaveBeenNthCalledWith(1, boundAction);
  const rowAction = { ...action, operationId: 'start-from-row', action: 'start', sessionId: 'without-pane', homeEpoch: 11 } as const;
  expect(await send(service, rowAction)).toMatchObject({ kind: 'roam-session-outcome', operationId: 'start-from-row', sessionId: 'without-pane' });
  expect(f.roamSessionAction).toHaveBeenNthCalledWith(2, rowAction);
  expect(await send(service, statusRead)).toMatchObject({ kind: 'roam-session-outcome', outcome: 'complete', status: 'stop-pending', reason: 'box-unreachable' });
  expect(f.roamSessionAction).toHaveBeenNthCalledWith(3, statusRead);
  expect(f.terminal).not.toHaveBeenCalled();
  expect(f.inventory).not.toHaveBeenCalled();
  expect(f.dispatch).not.toHaveBeenCalled();
});

test('replays the same request and refuses a reused ID with different inputs', async () => {
  const f = await fixture(), service = f.start();
  const [first, replay] = await Promise.all([send(service, action), send(service, action)]);
  expect(first).toMatchObject({ kind: 'roam-session-outcome', outcome: 'complete', operationId });
  expect(replay).toEqual(first);
  for (const changed of [{ ...action, homeEpoch: 8 }, { ...statusRead, operationId }]) {
    expect(await send(service, changed)).toMatchObject({ kind: 'roam-session-outcome', outcome: 'refused', reason: 'operation-reused', operationId });
  }
  expect(f.roamSessionAction).toHaveBeenCalledTimes(1);
});

test('a slow action returns pending at four seconds without holding the mutation queue', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const f = await fixture(true), service = f.start();
  const entered = deferred<void>(), finish = deferred<PaneRoamOutcome>();
  f.roamSessionAction.mockImplementationOnce(() => { entered.resolve(); return finish.promise; });
  try {
    let answered = false;
    const slow = send(service, boundAction).then(reply => { answered = true; return reply; });
    await entered.promise;
    const slot = parsePaneSlot({ space: 'space-1', tab: 'tab-1', pane: null });
    const ordinary = send(service, { version: 1, op: 'move', operationId: 'rearrange', ...binding, slot });
    await vi.advanceTimersByTimeAsync(3999);
    expect(answered).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await slow).toEqual({
      version: 1, kind: 'roam-session-outcome', operationId, sessionId, outcome: 'pending',
      machineId: null, homeEpoch: null, homeState: null, status: null, reason: 'operation-in-progress', observedAt: null,
    });
    expect(await ordinary).toMatchObject({ kind: 'outcome', outcome: { status: 'complete' } });
    finish.resolve(hubOutcome(action));
    expect(await send(service, boundAction)).toMatchObject({ kind: 'roam-session-outcome', outcome: 'complete', operationId });
    expect(f.roamSessionAction).toHaveBeenCalledExactlyOnceWith(boundAction);
  } finally { finish.resolve(hubOutcome(action)); }
});

test('a non-roaming embedder refuses the new action and keeps the old snapshot shape', async () => {
  const f = await fixture();
  delete f.ports.roamSessionAction;
  const service = f.start();
  expect(await send(service, action)).toMatchObject({ kind: 'roam-session-outcome', outcome: 'refused' });
  expect(await send(service, snapshotRequest)).not.toHaveProperty('roamSessions');
  expect(parsePaneServiceWireReply(emptySnapshot)).toEqual(emptySnapshot);
  expect(f.dispatch).not.toHaveBeenCalled();
});

test.each(['upstream', 'local'])('retains a stopped session without a pane when the %s limit truncates the list', async source => {
  const f = await fixture(); ordinaryInventory(f);
  const rows = Array.from({ length: source === 'local' ? 130 : 128 }, (_, i) => i === 0 ? stoppedRow : { ...stoppedRow, sessionId: `stopped-${i}` });
  const list = vi.fn(async () => ({ rows, truncated: source === 'upstream' }));
  f.ports.roamSessions = list;
  const service = f.start(); await service.reconcile();
  const reply = await send(service, snapshotRequest);
  expect(reply).toMatchObject({ kind: 'snapshot', complete: false, presentations: [], roamSessions: rows.slice(0, 128) });
  expect(list).toHaveBeenCalledExactlyOnceWith(128);
});

test('a complete cached list and complete local inventory give a complete snapshot', async () => {
  const f = await fixture(), row = ordinaryInventory(f);
  f.ports.roamSessions = async () => ({ rows: [stoppedRow], truncated: false });
  const service = f.start(); await service.reconcile();
  expect(await send(service, snapshotRequest)).toMatchObject({
    kind: 'snapshot', complete: true, rows: [row], presentations: [], roamSessions: [stoppedRow],
  });
});

test('fits roaming rows in the snapshot byte budget without displacing ordinary rows', async () => {
  const f = await fixture(), row = ordinaryInventory(f);
  const rows = Array.from({ length: 72 }, (_, i) => ({ ...stoppedRow, sessionId: `stopped-${i}`, reason: 'x'.repeat(16384) }));
  f.ports.roamSessions = async () => ({ rows, truncated: false });
  const service = f.start(); await service.reconcile();
  const snapshot = await service.request(snapshotRequest);
  expect(snapshot).toMatchObject({ kind: 'snapshot', complete: false, rows: [row] });
  if (snapshot.kind !== 'snapshot') throw new Error('Expected a snapshot');
  expect(snapshot.roamSessions).toContainEqual(rows[0]);
  expect(snapshot.roamSessions?.length).toBeLessThan(rows.length);
  const encoded = encodePaneServiceReply(snapshot);
  expect(Buffer.byteLength(encoded + '\n')).toBeLessThanOrEqual(PANE_REPLY_LIMIT);
  expect(parsePaneServiceWireReply(JSON.parse(encoded))).toEqual(snapshot);
});

test.each(['missing', 'slow'])('a %s hub list cannot hide ordinary rows', async condition => {
  const f = await fixture(), row = ordinaryInventory(f), started = deferred<void>();
  const list = vi.fn<NonNullable<PaneServicePorts['roamSessions']>>(async () => {
    started.resolve();
    if (condition === 'missing') throw new Error('No hub socket');
    return new Promise(() => {});
  });
  f.ports.roamSessions = list;
  const service = f.start(); await service.reconcile();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const incomplete = { kind: 'snapshot', complete: false, rows: [row], roamSessions: [] };
  const snapshot = send(service, snapshotRequest);
  await vi.advanceTimersByTimeAsync(3999);
  expect(await snapshot).toMatchObject(incomplete);
  await started.promise;
  if (condition === 'slow') {
    const next = send(service, { ...snapshotRequest, operationId: 'next-display' });
    await vi.advanceTimersByTimeAsync(3999);
    expect(await next).toMatchObject(incomplete);
    expect(list).toHaveBeenCalledTimes(1);
  }
});
