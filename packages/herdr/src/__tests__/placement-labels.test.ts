// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { expect, it, onTestFinished, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claimIdLock, type IdLockHandle } from '../sessions/id-lock.js';
import { readLaunchHandoff, removeLaunchHandoff } from '../sessions/launch-handoff.js';
import { createSessionLeases, type ProcessIdentity, type ProcessInventoryPorts, type ProcessProbe } from '../sessions/lease.js';
import { createProcessPresence } from '../sessions/presence.js';
import { carryPlacement, launchExactSession, selectPlacementLabels, type ExactSessionLaunchPorts, type PiSpawnRequest } from '../sessions/launcher.js';

// The lock fixture has no foreign contenders; its own process identity is fixed.
vi.mock('../../../subagents/src/process-identity.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../../subagents/src/process-identity.js')>(),
  processStartTime: (pid: number) => pid === process.pid ? 'fixture-start' : null,
}));

const session = (labels: Record<string, string>, createdMs?: number) =>
  ({ labels: { 'spider.kind': 'session', 'spider.session': 'session-1', ...labels }, createdMs });
const placed = (space: string, tab: string, close?: string) =>
  ({ 'herdr.space': space, 'herdr.tab': tab, ...(close ? { 'herdr.close': close } : {}) });

it('returns the space, tab and close policy of the newest placed terminal of the session', () => {
  expect(selectPlacementLabels('session-1', [
    session(placed('sp-old', 'tb-old', 'kill'), 10), session(placed('sp-new', 'tb-new', 'park'), 20), session({}, 30),
  ])).toEqual({ 'herdr.space': 'sp-new', 'herdr.tab': 'tb-new', 'herdr.close': 'park' });
});

it('needs both a space and a tab', () => {
  expect(selectPlacementLabels('session-1', [session({ 'herdr.space': 'sp-1' }, 1), session({ 'herdr.tab': 'tb-1' }, 2)])).toEqual({});
});

it('ignores other sessions and terminals that are not session terminals', () => {
  expect(selectPlacementLabels('session-1', [
    { labels: { 'spider.kind': 'session', 'spider.session': 'session-2', ...placed('sp-other', 'tb-other') }, createdMs: 50 },
    { labels: { 'spider.kind': 'view', 'spider.session': 'session-1', ...placed('sp-view', 'tb-view') }, createdMs: 60 },
    { labels: { 'spider.session': 'session-1', ...placed('sp-bare', 'tb-bare') }, createdMs: 70 },
    session(placed('sp-own', 'tb-own'), 5),
  ])).toEqual({ 'herdr.space': 'sp-own', 'herdr.tab': 'tb-own' });
});

it.each([
  ['a space with a space in it', { 'herdr.space': 'sp 1', 'herdr.tab': 'tb-1' }],
  ['a tab that is empty', { 'herdr.space': 'sp-1', 'herdr.tab': '' }],
  ['an identifier that starts with a dash', { 'herdr.space': '-sp', 'herdr.tab': 'tb-1' }],
  ['an identifier over 128 characters', { 'herdr.space': 'a'.repeat(129), 'herdr.tab': 'tb-1' }],
  ['a newline', { 'herdr.space': 'sp-1\nspider.session=x', 'herdr.tab': 'tb-1' }],
])('drops a placement with %s', (_name, labels) => {
  expect(selectPlacementLabels('session-1', [session(labels, 1)])).toEqual({});
});

it('keeps the placement but not an unknown close policy', () => {
  expect(selectPlacementLabels('session-1', [session(placed('sp-1', 'tb-1', 'explode'), 1)]))
    .toEqual({ 'herdr.space': 'sp-1', 'herdr.tab': 'tb-1' });
});

it('never carries app-written or roam labels', () => {
  const found = selectPlacementLabels('session-1', [session({ ...placed('sp-1', 'tb-1', 'park'),
    'herdr.seen': '0', where: 'teams / 1', 'spider.roam.epoch': '9', 'spider.roam.operation': 'op-1' }, 1)]);
  expect(Object.keys(found).sort()).toEqual(['herdr.close', 'herdr.space', 'herdr.tab']);
});

it('prefers a known creation time over an unknown one, and the first of equal times', () => {
  expect(selectPlacementLabels('session-1', [session(placed('sp-unknown', 'tb-unknown')), session(placed('sp-known', 'tb-known'), 1)]))
    .toEqual({ 'herdr.space': 'sp-known', 'herdr.tab': 'tb-known' });
  expect(selectPlacementLabels('session-1', [session(placed('sp-first', 'tb-first'), 3), session(placed('sp-second', 'tb-second'), 3)]))
    .toEqual({ 'herdr.space': 'sp-first', 'herdr.tab': 'tb-first' });
});

it.each([[[]], [[{ labels: null }, { labels: 'text' }, { labels: undefined }]]])('returns nothing without usable terminals: %j', sources => {
  expect(selectPlacementLabels('session-1', sources)).toEqual({});
});

it.each([
  ['the five-second ceiling', 9000, 5000],
  ['the remaining allowance', 300, 300],
])('aborts an uncooperative lookup at %s and continues only once', async (_name, allowance, deadline) => {
  vi.useFakeTimers();
  const abort = vi.spyOn(AbortController.prototype, 'abort');
  onTestFinished(() => { abort.mockRestore(); vi.useRealTimers(); });
  let signal: AbortSignal | undefined;
  let answer!: (labels: Record<string, string>) => void;
  const launches: Record<string, string>[] = [];
  const pending = carryPlacement((_session, options) => {
    signal = options.signal;
    return new Promise(resolve => { answer = resolve; }); // Deliberately ignores abort.
  }, 'session-1', allowance).then(labels => { launches.push(labels); });
  await vi.advanceTimersByTimeAsync(deadline - 1);
  expect(signal?.aborted).toBe(false);
  expect(launches).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  expect(signal?.aborted).toBe(true);
  expect(abort.mock.contexts.filter(controller => (controller as AbortController).signal === signal)).toHaveLength(1);
  expect(launches).toEqual([{}]);
  answer(placed('late-space', 'late-tab', 'park'));
  await pending;
  await Promise.resolve();
  expect(launches).toEqual([{}]);
});

it('ignores a placement returned synchronously when the deadline aborts the lookup', async () => {
  vi.useFakeTimers();
  onTestFinished(() => { vi.useRealTimers(); });
  const pending = carryPlacement((_session, { signal }) => new Promise(resolve => {
    signal.addEventListener('abort', () => resolve(placed('late-space', 'late-tab', 'park')));
  }), 'session-1', 300);
  await vi.advanceTimersByTimeAsync(300);
  await expect(pending).resolves.toEqual({});
});

it('carries safe labels but discards untrusted extras and unsafe policies', async () => {
  let signal: AbortSignal | undefined;
  const labels = await carryPlacement(async (_session, options) => {
    signal = options.signal;
    return { ...placed('sp-1', 'tb-1', 'park'), 'spider.session': 'other', 'spider.roam.epoch': '99', 'herdr.seen': '0' };
  }, 'session-1');
  expect(labels).toEqual({ 'herdr.space': 'sp-1', 'herdr.tab': 'tb-1', 'herdr.close': 'park' });
  expect(signal?.aborted).toBe(false);
  expect(await carryPlacement(async () => placed('sp-1', 'tb-1', 'unsafe'), 'session-1'))
    .toEqual({ 'herdr.space': 'sp-1', 'herdr.tab': 'tb-1' });
  expect(await carryPlacement(async () => placed('sp 1', 'tb-1', 'kill'), 'session-1')).toEqual({});
});

it.each([
  ['safe', { ...placed('sp-1', 'tb-1', 'park'), 'spider.session': 'other', 'herdr.seen': '0' },
    { 'herdr.space': 'sp-1', 'herdr.tab': 'tb-1', 'herdr.close': 'park' }],
  ['unsafe', { ...placed('sp 1', 'tb-1', 'kill'), 'herdr.seen': '0' }, {}],
])('sends only checked %s placement in the relaunch request', async (_name, labels, expected) => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'placement-labels-'));
  let child: IdLockHandle | undefined;
  onTestFinished(async () => { try { await child?.release(); } finally { await rm(root, { recursive: true, force: true }); } });
  const globalRoot = join(root, 'global'), stateRoot = join(globalRoot, 'herdr');
  const cwd = join(root, 'workspace'), agent = join(root, 'agent'), file = join(root, 'session.jsonl');
  await Promise.all([globalRoot, cwd, agent].map(directory => mkdir(directory, { mode: 0o700 })));
  const contents = JSON.stringify({ type: 'session', version: 3, id: 'session-1', cwd }) + '\n';
  await writeFile(file, contents, { mode: 0o600 });
  const launcher: ProcessIdentity = { pid: 101, startIdentity: 'launcher' };
  const owner: ProcessIdentity = { pid: 102, startIdentity: 'owner' };
  const probe = async (pid: number): Promise<ProcessProbe> => pid === launcher.pid ? { kind: 'live', startIdentity: launcher.startIdentity } :
    pid === owner.pid ? { kind: 'live', startIdentity: owner.startIdentity } : { kind: 'absent' };
  const leases = createSessionLeases(stateRoot);
  const inventory: ProcessInventoryPorts = { leases, presence: createProcessPresence(stateRoot), processes: async () => [], probe };
  const spawned: PiSpawnRequest[] = [];
  let wake!: () => void;
  const changed = new Promise<void>(resolveChange => { wake = resolveChange; });
  let now = 0;
  const bootId = async () => 'boot-fixture';
  const ports: ExactSessionLaunchPorts = {
    leases, processInventory: inventory, processIdentity: launcher,
    env: { SPIDER_GLOBAL_ROOT: globalRoot, PI_CODING_AGENT_DIR: agent }, bootId,
    limits: async () => ({ soft: 1024, hard: 100_000 }), shell: '/bin/sh', machineId: 'machine-1.invalid',
    core: { session: 'core', socket: join(root, 'core.sock'), coreId: 'core-1' },
    launchMs: 1000, now: () => now, wait: async ms => { await changed; now += ms; },
    reconcileLaunch: async () => ({ receipt: 'unknown', terminal: 'unknown' }),
    placementLabels: async () => labels,
    spawnPi: async request => {
      spawned.push(request);
      try {
        const operationId = request.terminal!.labels['spider.roam.operation'];
        const data = await readLaunchHandoff(stateRoot, join(stateRoot, 'handoffs', `${operationId}.json`), request.sessionId, request.sessionFile);
        child = await claimIdLock(stateRoot, 'session-1', owner, probe, { bootId, handoff: { operationId, nonce: data.nonce, file } });
        await leases.adopt(file, data.leaseToken, owner);
        await removeLaunchHandoff(stateRoot, operationId);
      } finally { wake(); }
    },
  };
  const result = await launchExactSession({ sessionId: 'session-1', file, cwd, sha256: createHash('sha256').update(contents).digest('hex'),
    epoch: 2, moveId: 'move-1', pi: join(root, 'pi') }, ports);
  expect(spawned).toHaveLength(1);
  expect(spawned[0].terminal!.labels).toEqual({ ...expected, 'spider.kind': 'session', 'spider.session': 'session-1',
    'spider.machine': 'machine-1.invalid', 'spider.roam.epoch': '2', 'spider.roam.move': 'move-1', 'spider.roam.operation': result.operationId });
});

it('does not start a lookup after the remaining allowance is exhausted', async () => {
  let calls = 0;
  const result = await carryPlacement(async () => { calls++; return placed('sp-1', 'tb-1'); }, 'session-1', 0);
  expect(result).toEqual({});
  expect(calls).toBe(0);
});

it('aborts a rejected lookup once before its follow-up work runs', async () => {
  vi.useFakeTimers();
  const abort = vi.spyOn(AbortController.prototype, 'abort');
  onTestFinished(() => { abort.mockRestore(); vi.clearAllTimers(); vi.useRealTimers(); });
  let received: AbortSignal | undefined, followUps = 0;
  const result = await carryPlacement(async (_session, { signal }) => {
    received = signal;
    const timer = setTimeout(() => { followUps++; }, 1);
    signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
    throw new Error('unavailable');
  }, 'session-1');
  expect(result).toEqual({});
  expect(received?.aborted).toBe(true);
  expect(abort.mock.contexts.filter(controller => (controller as AbortController).signal === received)).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(followUps).toBe(0);
});

it('continues without placement when the lookup fails or is absent', async () => {
  expect(await carryPlacement(async () => { throw new Error('unavailable'); }, 'session-1')).toEqual({});
  expect(await carryPlacement(undefined, 'session-1')).toEqual({});
});
