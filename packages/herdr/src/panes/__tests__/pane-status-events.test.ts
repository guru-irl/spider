// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { join } from 'node:path';
import { expect, onTestFinished, test, vi } from 'vitest';
import { createHcClient } from '../../client/hc.js';
import type { HcClient, HcEventStream } from '../../contracts.js';
import { createClientFixture } from '../../__tests__/testutil.js';
import { parsePanePresentation } from '../codec.js';
import { createPaneService, type PaneServicePorts } from '../service.js';
import type { PlacementState } from '../types.js';

async function emit(h: Awaited<ReturnType<typeof createClientFixture>>, stream: HcEventStream, event: { type: 'status' | 'removed'; seq: number; terminal: string; data?: unknown }) {
  const received = new Promise<void>(resolve => {
    const off = stream.subscribe(value => { if (value.type === event.type && value.seq === event.seq) { off(); resolve(); } });
  });
  await h.emitCore(event);
  await received;
}

async function fixture() {
  const h = await createClientFixture();
  onTestFinished(() => h.close());
  const client = createHcClient({ binary: h.hcBinary, env: h.localEnv });
  onTestFinished(() => client.dispose());
  const stream = client.events();
  await stream.ready;
  const presentation = parsePanePresentation({ id: 'p1', revision: 1, mode: 'native', role: 'agent',
    target: { coreId: 'core', terminalId: 't1', address: 'core/t1', createdMs: 1, identityLabels: {}, alias: null, machineId: null,
      kind: 'terminal', sessionId: null, generation: null, homeEpoch: null, runId: null, consoleId: null, name: null, cwd: null },
    proxy: null, slot: null, visibility: 'visible', launch: 'acknowledged', closeOperationId: null, conversion: null });
  const state: PlacementState = { version: 2, revision: 0, slots: [], attempts: [], presentations: [presentation], choices: [], launches: [] };
  let cwd = '/before';
  let notify = () => {};
  const clock = { now: 10_000 }, ticks: (() => void)[] = [];
  const coreAvailable = vi.fn(async () => true);
  const ports: PaneServicePorts = {
    root: join(h.root, 'panes'), store: { read: async () => state, update: async () => state },
    hc: { identity: async () => ({ coreId: 'core' }) } as unknown as HcClient, app: null,
    coreAvailable, clock: () => clock.now, machines: async () => [],
    inventory: async () => ({ version: 1, rows: [], next: null, complete: true }),
    targetFacts: async () => { notify(); return { 'core/t1': {
      terminal: { address: 'core/t1' as never, parent: null, labels: {}, state: 'live', status: null, exitCode: null, reason: null, signal: null, finishedAt: null },
      currentCwd: cwd, createdMs: 1, title: 'Terminal', app: null, status: null, identityLabels: {},
    } }; },
    renewLeases: async () => {}, validateTarget: async target => target, closeSession: async () => 'ended',
    appCapabilities: async () => ({ backgroundTabCreation: false, explicitTargetSwap: false, noFocusConversion: false, commandDigest: 'a'.repeat(64) }),
    subscribe: listener => stream.subscribe(listener), schedule: tick => { ticks.push(tick); return () => {}; },
    dispatch: async () => { throw new Error('unexpected dispatch'); },
  };
  const service = createPaneService(ports);
  onTestFinished(() => service.stop());
  await Promise.resolve();
  await service.reconcile();
  coreAvailable.mockClear();
  return { h, stream, service, clock, ticks, coreAvailable,
    setCwd(value: string) { cwd = value; }, nextRefresh() { return new Promise<void>(resolve => { notify = resolve; }); } };
}

const status = (seq: number, value: unknown, terminal = 't1') => ({ type: 'status' as const, seq, terminal, data: { status: value } });

test('eleven repeated statuses in one second cause at most one refresh and update pane facts', async () => {
  const f = await fixture();
  f.setCwd('/after');
  const changed = f.nextRefresh();
  for (let seq = 1; seq <= 10; seq++) {
    f.clock.now = 10_000 + (seq - 1) * 100;
    await emit(f.h, f.stream, status(seq, null));
    expect(f.coreAvailable).not.toHaveBeenCalled();
  }
  f.clock.now = 11_000;
  await emit(f.h, f.stream, status(11, null));
  expect(f.coreAvailable).toHaveBeenCalledTimes(1);
  await changed;
  await f.service.reconcile();
  expect(await f.service.request({ version: 1, op: 'snapshot', operationId: 'changed' })).toMatchObject({ targetFacts: { 'core/t1': { currentCwd: '/after' } } });
});

test('changed statuses, removal, and an unknown terminal refresh immediately', async () => {
  const f = await fixture();
  f.clock.now++;
  let refreshed = f.nextRefresh();
  await emit(f.h, f.stream, status(1, { state: 'working' }));
  expect(f.coreAvailable).toHaveBeenCalledTimes(1);
  await refreshed; await f.service.reconcile(); f.coreAvailable.mockClear();
  f.clock.now++;
  await emit(f.h, f.stream, status(2, { state: 'working' }));
  expect(f.coreAvailable).not.toHaveBeenCalled();
  f.clock.now++;
  refreshed = f.nextRefresh();
  await emit(f.h, f.stream, status(3, { state: 'working', msg: 'new message' }));
  expect(f.coreAvailable).toHaveBeenCalledTimes(1);
  await refreshed; await f.service.reconcile(); f.coreAvailable.mockClear();
  f.clock.now++;
  refreshed = f.nextRefresh();
  await emit(f.h, f.stream, { type: 'removed', seq: 4, terminal: 't1' });
  expect(f.coreAvailable).toHaveBeenCalledTimes(1);
  await refreshed; await f.service.reconcile(); f.coreAvailable.mockClear();
  f.clock.now++;
  refreshed = f.nextRefresh();
  await emit(f.h, f.stream, status(5, null, 'unknown'));
  expect(f.coreAvailable).toHaveBeenCalledTimes(1);
  await refreshed;
});

test('a final repeated event before the cutoff falls back to the existing timer', async () => {
  const f = await fixture();
  f.setCwd('/after');
  f.clock.now = 10_999;
  await emit(f.h, f.stream, status(1, null));
  expect(f.coreAvailable).not.toHaveBeenCalled();
  f.clock.now = 15_000;
  const refreshed = f.nextRefresh();
  f.ticks[0]();
  expect(f.coreAvailable).toHaveBeenCalledTimes(1);
  await refreshed; await f.service.reconcile();
  expect(await f.service.request({ version: 1, op: 'snapshot', operationId: 'fallback' })).toMatchObject({ targetFacts: { 'core/t1': { currentCwd: '/after' } } });
});
