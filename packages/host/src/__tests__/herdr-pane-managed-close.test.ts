// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { openDb } from '@spider/db-core';
import { readLocal, writeLocal } from '@spider/db-core/roam/local-state';
import { addRoamSchema } from '@spider/db-core/roam/schema';
import { publishAwayHomeFence, readAwayHomeFence } from '@spider/roam/relocate/away-home';
import type { RelocateId, SessionId } from '@spider/roam/relocate/types';
import { parseHerdrConfig } from '../../../herdr/src/config.js';
import type { HcClient, Owner, SessionFeed, TerminalSummary } from '../../../herdr/src/contracts.js';
import { createSessionIpcClient } from '../../../herdr/src/feed/ipc-client.js';
import { startSessionEndpoint } from '../../../herdr/src/feed/ipc-server.js';
import { parsePanePresentation } from '../../../herdr/src/panes/codec.js';
import { createPaneService } from '../../../herdr/src/panes/service.js';
import { createPanePlacementStore } from '../../../herdr/src/panes/store.js';
import { handleRemotePaneRequest, type PaneEndpointPorts } from '../herdr/pane-endpoint.js';
import { createPaneRoamSessionPorts } from '../herdr/pane-roam-session.js';
import { createPaneSourceEffects } from '../herdr/pane-source.js';
import { persistPaneStoppedIntent, stopPaneHosting } from '../herdr/pane-stop.js';

const sessionId = 'builder-session' as SessionId;
const machineId = '11111111-1111-4111-8111-111111111111';
const otherMachine = '22222222-2222-4222-8222-222222222222';
const moveId = 'v0-33333333-3333-4333-8333-333333333333' as RelocateId;
const generation = 'generation-1' as Owner['generation'];
const when = 1_798_500_000_123;
const stopped = { sessionId, machineId, homeEpoch: 8, homeState: 'stopped', status: 'stopped', reason: null, observedAt: when } as const;
const cachedRunning = { ...stopped, homeEpoch: 7, homeState: 'running', status: null, observedAt: null } as const;
const readStatus = { version: 1, op: 'roam-session-status', operationId: 'read-status', sessionId } as const;
const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

interface HubRequest {
  version: 1; kind: 'session-status' | 'stop';
  request: { sessionId: string; operationId?: string; machineId?: string; homeEpoch?: number; mode?: string };
}
async function listen(path: string, receive: (request: HubRequest) => unknown | Promise<unknown>) {
  const server = createServer(socket => {
    socket.on('error', () => {});
    let body = '';
    socket.setEncoding('utf8');
    const read = (chunk: string) => {
      body += chunk;
      if (!body.includes('\n')) return;
      socket.off('data', read);
      void Promise.resolve(receive(JSON.parse(body))).then(reply => socket.end(JSON.stringify(reply) + '\n'), () => socket.destroy());
    };
    socket.on('data', read);
  });
  await new Promise<void>((ready, reject) => server.once('error', reject).listen(path, ready));
  cleanup.push(() => new Promise<void>(ready => server.close(() => ready())));
  await chmod(path, 0o600);
}

async function fixture(options: { managed?: boolean; configured?: boolean; terminal?: boolean } = {}) {
  const base = resolve('.spider/scratch');
  await mkdir(base, { recursive: true });
  const root = await mkdtemp(join(base, 'pc-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const db = openDb(join(root, 'spider.db'));
  cleanup.push(() => db.close());
  const setHome = (machine: string, epoch: number) => db.prepare(`INSERT OR REPLACE INTO session_homes
    (session_id, machine_id, epoch, move_id, updated_at, state, destination) VALUES (?, ?, ?, ?, ?, 'running', NULL)`)
    .run(sessionId, machine, epoch, moveId, when);
  if (options.configured ?? options.managed) {
    await mkdir(join(root, 'roam'), { mode: 0o700 });
    await writeFile(join(root, 'roam/config.json'), JSON.stringify({ enabled: true, role: 'hub', machineId, hubMachineId: machineId, coreUnit: 'fixture' }), { mode: 0o600 });
    await writeFile(join(root, 'roam/machine.json'), JSON.stringify({ machineId }), { mode: 0o600 });
    db.exec('CREATE TABLE global_memory (id TEXT PRIMARY KEY)');
    addRoamSchema(db, 'global', machineId);
    if (options.managed) setHome(machineId, 7);
  }
  const presentation = parsePanePresentation({
    id: 'pane-1', revision: 3, mode: 'proxy', role: 'agent', proxy: null, slot: null,
    visibility: 'visible', launch: 'acknowledged', closeOperationId: null, conversion: null,
    target: { coreId: 'core-1', terminalId: 't7', address: 'core-1/t7', createdMs: 17, identityLabels: { 'spider.session': sessionId },
      alias: null, machineId: options.managed ? machineId : null, kind: 'session', sessionId, generation,
      homeEpoch: options.managed ? 7 : null, runId: null, consoleId: null, name: null, cwd: root },
  });
  const store = createPanePlacementStore(join(root, 'roam', 'placement'));
  await store.update(state => ({ ...state, presentations: [presentation] }));
  const request = { version: 1, op: 'close-confirmed', operationId: 'confirmed-close', presentationId: presentation.id,
    expectedRevision: presentation.revision, target: presentation.target } as const;
  const identity = { coreId: presentation.target.coreId, socket: join(root, 'hc.sock'), sessionNamespace: 'pane-close-fixture' } as const;
  const owner: Owner = { sessionId: presentation.target.sessionId!, generation, terminal: { ...identity,
    terminalId: presentation.target.terminalId, address: presentation.target.address }, cwd: root, sessionFile: null, name: null };
  let terminal: TerminalSummary = { address: presentation.target.address, parent: null, labels: presentation.target.identityLabels,
    state: 'live', status: null, exitCode: null, reason: null, signal: null, finishedAt: null };
  const get = vi.fn(async () => { if (!options.terminal) throw new Error('No terminal feed'); return terminal; });
  const hc = { identity: async () => identity, get } as unknown as HcClient;
  const kills: string[] = [];
  const killed = deferred<void>();
  let ipc: SessionFeed['ipc'] = null;
  async function startIpc() {
    const endpoint = await startSessionEndpoint(owner, {
      currentOwner: () => owner, liveCapabilities: () => null, ownsRun: () => false, ownsJob: () => false,
      subscribeRun: () => ({ dispose() {} }), steerRun: () => { throw new Error('Unexpected steer'); },
      openView() {}, openRun: () => null, openJob: () => null,
      prepareSessionStop: async () => stopPaneHosting(root, owner, () => true),
      killSessionTerminal: () => { kills.push(generation); terminal = { ...terminal, state: 'finished' }; killed.resolve(); },
    }, join(root, 'h'));
    cleanup.push(() => endpoint.dispose());
    ipc = { address: endpoint.descriptor.address, capabilityFile: endpoint.descriptor.capabilityFile };
    return endpoint.descriptor;
  }
  const resolveOwner: PaneEndpointPorts['resolveOwner'] = async () => owner;
  const readFeed = vi.fn(async (): Promise<SessionFeed | null> => ipc && ({
    version: 1, sessionId: owner.sessionId, generation, revision: 1, updatedAt: when, owner, placement: null,
    lifecycle: 'live', status: { native: null, effective: null, message: null },
    runs: { rows: [], total: 0, truncated: false }, todos: { rows: [], total: 0, truncated: false }, triggers: [],
    pace: { scope: 'shared', used: null, budget: null, projected: null, remaining: null, periodStart: null, periodEnd: null, updatedAt: null, unavailableReason: 'unavailable' },
    approvals: [], notifications: [], ipc, errors: [],
  }));
  const config = parseHerdrConfig({ mode: 'core-only', core: { binary: '/owned/hc', config: join(root, 'core.toml') }, globalRoot: root,
    agentDirectory: join(root, 'agent'), shellRc: join(root, 'shellrc'), paneSource: false, machines: [], spaces: [] });
  const effects = createPaneSourceEffects({ config, hc, source: { readFeed, readHomeEpoch: async () => options.managed ? 7 : 0 },
    resolveOwner, packageRoot: process.cwd(), env: { HC_SOCKET: identity.socket, HC_SESSION: identity.sessionNamespace } });
  const closeAtSource = () => handleRemotePaneRequest({ version: 1, op: 'close-session', operationId: 'legacy-close', sessionId: owner.sessionId, generation,
    homeEpoch: options.managed ? 7 : 0 }, { ...effects, resolveOwner, protocol: 1, buildDigest: 'a'.repeat(64), listRows: async () => { throw new Error('Unexpected inventory'); } });
  const coreAvailable = vi.fn(async () => options.terminal === true);
  const closeSession = vi.fn(async () => { await closeAtSource(); return 'pending' as const; });
  const validateTarget = vi.fn(async () => presentation.target);
  const service = createPaneService({
    ...createPaneRoamSessionPorts(root), root, store, hc, coreAvailable, validateTarget, closeSession,
    app: null, clock: Date.now, machines: async () => [], inventory: async () => { throw new Error('Unexpected inventory'); },
    targetFacts: async () => ({}), renewLeases: async () => {}, appCapabilities: async () => ({ backgroundTabCreation: false, explicitTargetSwap: false, noFocusConversion: false, commandDigest: 'a'.repeat(64) }),
    subscribe: () => () => {}, schedule: () => () => {}, dispatch: async () => { throw new Error('Unexpected dispatch'); },
  });
  cleanup.push(() => service.stop());
  return { root, db, setHome, presentation, request, store, service, startIpc, closeAtSource, closeSession, coreAvailable, readFeed, get, kills, killed: killed.promise };
}

const reply = (kind: HubRequest['kind'], result: unknown) => ({ version: 1, kind, result });

test('new managed close stops even if the terminal is gone', async () => {
  const f = await fixture({ managed: true });
  const mutations: HubRequest['request'][] = [];
  let cached = { ...cachedRunning } as { sessionId: SessionId; machineId: string; homeEpoch: number; homeState: string; status: string | null; reason: string | null; observedAt: number | null };
  await listen(join(f.root, 'roam/relocate.sock'), ({ kind, request }) => {
    if (kind === 'session-status') return reply(kind, cached);
    mutations.push(request);
    const matches = request.machineId === cached.machineId && request.homeEpoch === cached.homeEpoch;
    if (matches) cached = { ...stopped, status: 'stop-pending', reason: 'box-unreachable', observedAt: null };
    return reply(kind, { ...cached, operationId: request.operationId, outcome: matches ? 'pending' : 'refused', reason: matches ? cached.reason : 'home-changed' });
  });

  const withoutTerminal = await f.service.request(f.request);
  expect(withoutTerminal).toMatchObject({ kind: 'outcome', outcome: { status: 'pending', reason: 'box-unreachable' } });
  expect(mutations).toEqual([{ operationId: f.request.operationId, sessionId, machineId, homeEpoch: 7, mode: 'graceful' }]);
  expect(await f.service.request(readStatus)).toMatchObject({ outcome: 'complete', status: 'stop-pending' });
  cached = stopped;
  expect(await f.service.request({ ...readStatus, operationId: 'read-proof' })).toMatchObject({ status: 'stopped', observedAt: when });

  f.setHome(otherMachine, 9);
  cached = { ...cachedRunning, machineId: otherMachine, homeEpoch: 9 };
  const changedHome = await f.service.request({ ...f.request, operationId: 'repeat-after-change', target: { ...f.request.target, machineId: otherMachine } });
  expect(changedHome).toMatchObject({ kind: 'outcome', outcome: { status: 'refused', reason: 'home-changed' } });
  expect(mutations[1]).toEqual({ operationId: 'repeat-after-change', sessionId, machineId, homeEpoch: 7, mode: 'graceful' });
  expect(f.db.prepare('SELECT epoch FROM session_homes WHERE session_id = ?').get(sessionId)).toEqual({ epoch: 9 });
  expect((await f.store.read()).presentations).toEqual([f.presentation]);
  expect(f.coreAvailable).not.toHaveBeenCalled();
  expect(f.get).not.toHaveBeenCalled();
  expect(f.closeSession).not.toHaveBeenCalled();
});

test('a Close waiting for hub proof does not block the pane queue', async () => {
  const f = await fixture({ managed: true, terminal: true });
  const entered = deferred<void>();
  const finish = deferred<unknown>();
  await listen(join(f.root, 'roam/relocate.sock'), ({ kind }) => {
    if (kind === 'session-status') return reply(kind, cachedRunning);
    entered.resolve();
    return finish.promise;
  });
  const close = f.service.request(f.request);
  try {
    await entered.promise;
    const park = await f.service.request({ version: 1, op: 'park', presentationId: f.presentation.id,
      expectedRevision: f.presentation.revision, operationId: 'park-while-stopping' });
    expect(park).toMatchObject({ kind: 'outcome', outcome: { status: 'complete', reason: 'parked' } });
  } finally { finish.resolve(reply('stop', { ...stopped, outcome: 'complete', operationId: f.request.operationId })); }
  expect(await close).toMatchObject({ kind: 'outcome', outcome: { status: 'complete', reason: 'stopped' } });
});

test('a stale revision or terminal identity is rejected before looking up the home or core', async () => {
  const f = await fixture({ managed: true });
  const seen: HubRequest[] = [];
  await listen(join(f.root, 'roam/relocate.sock'), request => { seen.push(request); return reply('session-status', cachedRunning); });
  for (const req of [{ ...f.request, expectedRevision: 2 }, { ...f.request, operationId: 'stale-target', target: { ...f.request.target, createdMs: 22 } }]) {
    expect(await f.service.request(req)).toMatchObject({ kind: 'outcome', outcome: { status: 'refused' } });
  }
  expect(seen).toEqual([]);
  expect(f.coreAvailable).not.toHaveBeenCalled();
});

test('replaying a persisted old Close never submits Stop', async () => {
  const f = await fixture({ managed: true, terminal: true });
  const mutations: HubRequest[] = [];
  await listen(join(f.root, 'roam/relocate.sock'), request => {
    if (request.kind === 'stop') mutations.push(request);
    return reply('session-status', cachedRunning);
  });
  const closing = { ...f.presentation, visibility: 'closing' as const, closeOperationId: f.request.operationId };
  await f.store.update(state => ({ ...state, presentations: [closing] }));
  await f.service.reconcile();
  await f.service.request(f.request);
  expect(mutations).toEqual([]);
  expect((await f.store.read()).presentations).toEqual([closing]);
  expect(f.db.prepare('SELECT epoch, state FROM session_homes WHERE session_id = ?').get(sessionId)).toEqual({ epoch: 7, state: 'running' });
});

test('a managed Close cannot fill an unbound presentation from the hub', async () => {
  const f = await fixture({ configured: true });
  const seen: HubRequest['kind'][] = [];
  await listen(join(f.root, 'roam/relocate.sock'), ({ kind }) => { seen.push(kind); return reply('session-status', cachedRunning); });
  expect(await f.service.request(f.request)).toMatchObject({ kind: 'outcome', outcome: { status: 'refused', reason: 'home-unverified' } });
  expect(seen).toEqual(['session-status']);
  expect(f.closeSession).not.toHaveBeenCalled();
});

test('a managed Close with no hub refuses instead of falling back', async () => {
  const f = await fixture({ managed: true, terminal: true });
  expect(await f.service.request(f.request)).toMatchObject({ kind: 'outcome', outcome: { status: 'refused', reason: 'hub-unavailable' } });
  expect(f.closeSession).not.toHaveBeenCalled();
  expect((await f.store.read()).presentations).toEqual([f.presentation]);
});

test('an away-home fence or managed marker prevents an unmanaged fallback without altering evidence', async () => {
  const f = await fixture({ configured: true });
  const fence = { machineId: otherMachine, epoch: 5, moveId };
  await publishAwayHomeFence(f.root, sessionId, fence);
  expect(await f.service.request(readStatus)).toMatchObject({ outcome: 'refused', reason: 'hub-unavailable' });
  f.setHome(machineId, 7);
  expect(await f.service.request({ ...readStatus, operationId: 'returned-home' })).toMatchObject({ outcome: 'refused', reason: 'hub-unavailable' });
  expect(await readAwayHomeFence(f.root, sessionId)).toEqual(fence);
  const marked = 'marked-session' as SessionId;
  writeLocal(f.db, 'relocate-managed', marked, { retained: true });
  expect(await f.service.request({ ...readStatus, operationId: 'read-marker', sessionId: marked })).toMatchObject({ outcome: 'refused', reason: 'hub-unavailable' });
  expect(readLocal(f.db, 'relocate-managed', marked)).toEqual({ retained: true });
  expect(await f.service.request({ ...readStatus, operationId: 'read-ordinary', sessionId: 'ordinary-session' })).toMatchObject({ reason: 'unmanaged-session' });
  await listen(join(f.root, 'roam/relocate.sock'), () => reply('session-status', {
    sessionId, machineId: null, homeEpoch: null, homeState: null, status: null, reason: 'unmanaged-session', observedAt: null,
  }));
  expect(await f.service.request({ ...readStatus, operationId: 'hub-missing-home' })).toMatchObject({ reason: 'home-unavailable' });
});

test('the legacy source endpoint refuses a managed home before the IPC boundary', async () => {
  const f = await fixture({ managed: true, terminal: true });
  const origin = { machineId, file: null, epoch: 7, stopped: false };
  writeLocal(f.db, 'participant-origin', sessionId, origin);
  await f.startIpc();
  await expect(f.closeAtSource()).rejects.toMatchObject({ code: 'managed-session-use-stop' });
  expect(f.readFeed).not.toHaveBeenCalled();
  expect(f.kills).toEqual([]);
  expect(readLocal(f.db, 'participant-origin', sessionId)).toEqual(origin);
});

test('legacy intent mutation rechecks management inside the write transaction', async () => {
  const f = await fixture({ configured: true });
  const origin = { machineId, file: null, epoch: 7, stopped: false };
  writeLocal(f.db, 'participant-origin', sessionId, origin);
  f.setHome(machineId, 7);
  expect(() => persistPaneStoppedIntent(f.db, { machineId, sessionId, sessionFile: null, current: () => true }))
    .toThrow(expect.objectContaining({ code: 'managed-session-use-stop' }));
  expect(readLocal(f.db, 'participant-origin', sessionId)).toEqual(origin);
});

test('ordinary Close without roaming still sends local Kill, and stale Kill stays refused', async () => {
  const f = await fixture({ terminal: true });
  const descriptor = await f.startIpc();
  expect(await f.service.request(f.request)).toMatchObject({ kind: 'outcome', outcome: { status: 'pending', reason: 'close-pending' } });
  expect(f.closeSession).toHaveBeenCalledTimes(1);
  await f.killed;
  expect(f.kills).toEqual([generation]);
  const client = createSessionIpcClient(descriptor);
  try {
    expect(await client.request({ op: 'killSession', generation: 'stale-gen' as Owner['generation'] })).toMatchObject({ ok: false, code: 'wrong-generation' });
  } finally { client.dispose(); }
  expect(f.kills).toEqual([generation]);
  expect((await f.store.read()).presentations[0]).toMatchObject({ visibility: 'closing', closeOperationId: f.request.operationId });
});
