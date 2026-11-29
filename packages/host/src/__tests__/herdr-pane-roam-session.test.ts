// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { testTmpDir } from '@spider/intercom/test-support';
import { parseHerdrConfig } from '../../../herdr/src/config.js';
import type { HcClient } from '../../../herdr/src/contracts.js';
import type { PaneRoamRequest } from '../../../herdr/src/panes/types.js';
import { createPaneRuntime } from '../herdr/pane-runtime.js';

vi.mock('../../../herdr/src/client/liveness.js', () => ({ isCoreAvailable: async () => true }));
vi.mock('../../../herdr/src/client/hc.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../../herdr/src/client/hc.js')>(),
  invokeCli: vi.fn(async (_binary, args) => {
    if (args.join(' ') !== 'machine ls --json') throw new Error('Unexpected terminal command');
    return { machines: [] };
  }),
}));

const sessionId = 'builder-session';
const machineId = '11111111-1111-4111-8111-111111111111';
const exitCheckAt = 1_795_949_000_123;
const stopped = { sessionId, machineId, homeEpoch: 8, homeState: 'stopped', status: 'stopped', reason: null, observedAt: exitCheckAt } as const;
const stoppedRow = { ...stopped, name: 'Builder' };
const stop = { version: 1, op: 'roam-session-action', action: 'stop', operationId: 'original-stop', sessionId, machineId, homeEpoch: 7 } as const satisfies PaneRoamRequest;
const hard = { ...stop, action: 'kill-now', operationId: 'original-hard', homeEpoch: 8 } as const satisfies PaneRoamRequest;
const start = { ...stop, action: 'start', operationId: 'original-start', homeEpoch: 8 } as const satisfies PaneRoamRequest;
const status = { version: 1, op: 'roam-session-status', operationId: 'read-status', sessionId } as const satisfies PaneRoamRequest;
const baseReply = { version: 1, kind: 'roam-session-outcome', sessionId } as const;
const unknownHome = { machineId: null, homeEpoch: null, homeState: null, status: null, observedAt: null };

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  try { for (const close of cleanup.splice(0).reverse()) await close(); }
  finally { vi.unstubAllEnvs(); }
});

async function listen(path: string, receive: (request: unknown) => unknown) {
  const server = createServer(socket => {
    socket.on('error', () => {});
    let body = '';
    socket.setEncoding('utf8');
    socket.on('data', chunk => {
      body += chunk;
      if (!body.includes('\n')) return;
      const reply = receive(JSON.parse(body));
      if (reply === undefined) socket.destroy();
      else socket.end(JSON.stringify(reply) + '\n');
    });
  });
  await new Promise<void>((done, reject) => {
    server.once('error', reject);
    server.listen(path, done);
  });
  cleanup.push(() => new Promise<void>((done, reject) => server.close(error => error ? reject(error) : done())));
  await chmod(path, 0o600);
}

async function fixture(respond?: (request: unknown) => unknown, configured: 'enabled' | 'disabled' | 'absent' = 'enabled') {
  const root = await mkdtemp(join(testTmpDir(), 'p16-'));
  cleanup.push(() => rm(root, { force: true, recursive: true }));
  const socket = join(root, 'hc.sock');
  vi.stubEnv('HC_SOCKET', socket);
  vi.stubEnv('HC_SESSION', 'pane-roam-fixture');
  const roam = join(root, 'roam');
  await mkdir(roam, { mode: 0o700 });
  if (configured !== 'absent') {
    await writeFile(join(roam, 'config.json'), JSON.stringify({ enabled: configured === 'enabled', role: 'hub', machineId, hubMachineId: machineId, coreUnit: 'fixture' }), { mode: 0o600 });
    await writeFile(join(roam, 'machine.json'), JSON.stringify({ machineId }), { mode: 0o600 });
  }
  const hubRequests: unknown[] = [], legacyCalls: unknown[] = [];
  await listen(join(roam, 'hub.sock'), request => { legacyCalls.push(request); return { error: 'legacy-decoy' }; });
  if (respond) await listen(join(roam, 'relocate.sock'), request => { hubRequests.push(request); return respond(request); });
  const config = parseHerdrConfig({ mode: 'core-only', core: { binary: '/owned/hc', config: join(root, 'core.toml') }, globalRoot: root,
    agentDirectory: join(root, 'agent'), shellRc: join(root, 'shellrc'), paneSource: false, machines: [], spaces: [] });
  const noTerminalCall = vi.fn(async () => { throw new Error('Unexpected terminal effect'); });
  const identity = vi.fn(async () => ({ coreId: 'core-local', socket, sessionNamespace: 'pane-roam-fixture' }));
  const hc = { identity, events: () => ({ subscribe: () => () => {} }), get: noTerminalCall, kill: noTerminalCall, rm: noTerminalCall, run: noTerminalCall } as unknown as HcClient;
  const env = { HC_SOCKET: socket, HC_SESSION: 'pane-roam-fixture' };
  const runtime = createPaneRuntime({ config, hc, env, packageRoot: process.cwd(), endpointBytes: Buffer.from('synthetic endpoint') });
  cleanup.push(() => runtime.dispose());
  return { service: runtime.createService(), hubRequests, legacyCalls, identity, noTerminalCall };
}

const frame = (kind: string, request: unknown) => ({ version: 1, kind, request });
const reply = (kind: string, result: unknown) => ({ version: 1, kind, result });

test('maps pane actions to the exact hub request', async () => {
  const confirmedStop = { ...stopped, operationId: 'original-stop', outcome: 'complete' };
  const waiting = { ...unknownHome, sessionId, operationId: 'original-hard', outcome: 'pending', reason: 'waiting-for-move' };
  const started = { ...stopped, operationId: 'original-start', outcome: 'complete', homeState: 'running', status: 'running', homeEpoch: 9 };
  const cached = { ...stopped, status: 'stop-pending', reason: 'detached-job:build' };
  const replies = [reply('stop', confirmedStop), reply('stop', waiting), reply('start', started), reply('session-status', cached),
    reply('session-status', { rows: [stoppedRow], truncated: true })];
  const f = await fixture(() => replies.shift());

  const stoppedReply = await f.service.request(stop);
  const hardReply = await f.service.request(hard);
  const startedReply = await f.service.request(start);
  const statusReply = await f.service.request(status);
  // Roaming actions and status do not need a terminal or a live box feed.
  expect(f.identity).not.toHaveBeenCalled();
  const snapshot = await f.service.request({ version: 1, op: 'snapshot', operationId: 'read-list' });

  expect(f.hubRequests).toEqual([
    frame('stop', { operationId: 'original-stop', sessionId, machineId, homeEpoch: 7, mode: 'graceful' }),
    frame('stop', { operationId: 'original-hard', sessionId, machineId, homeEpoch: 8, mode: 'hard' }),
    frame('start', { operationId: 'original-start', sessionId, machineId, homeEpoch: 8 }),
    frame('session-status', { sessionId }), frame('session-status', { limit: 128 }),
  ]);
  expect(stoppedReply).toEqual({ ...baseReply, ...confirmedStop });
  expect(hardReply).toEqual({ ...baseReply, ...waiting });
  expect(startedReply).toEqual({ ...baseReply, ...started });
  expect(statusReply).toEqual({ ...baseReply, ...cached, operationId: 'read-status', outcome: 'complete' });
  expect(snapshot).toMatchObject({ kind: 'snapshot', complete: false });
  expect(snapshot.kind === 'snapshot' && snapshot.roamSessions).toEqual([stoppedRow]);
  expect(f.legacyCalls).toEqual([]);
  expect(f.noTerminalCall).not.toHaveBeenCalled();
});

test('a reply lost after submission stays pending without a second mutation', async () => {
  const f = await fixture(() => undefined);
  expect(await f.service.request(stop)).toEqual({ ...baseReply, ...unknownHome, operationId: 'original-stop', outcome: 'pending', reason: 'outcome-unknown' });
  expect(f.hubRequests).toEqual([frame('stop', { operationId: 'original-stop', sessionId, machineId, homeEpoch: 7, mode: 'graceful' })]);
  expect(f.legacyCalls).toEqual([]);
  expect(f.noTerminalCall).not.toHaveBeenCalled();
});

test('a missing v0 hub refuses actions and status and makes the enabled list incomplete', async () => {
  const f = await fixture();
  expect(await f.service.request(stop)).toEqual({ ...baseReply, ...unknownHome, operationId: 'original-stop', outcome: 'refused', reason: 'hub-unavailable' });
  expect(await f.service.request(status)).toEqual({ ...baseReply, ...unknownHome, operationId: 'read-status', outcome: 'refused', reason: 'hub-unavailable' });
  await f.service.reconcile();
  expect(await f.service.request({ version: 1, op: 'snapshot', operationId: 'read-list' })).toMatchObject({ kind: 'snapshot', complete: false, roamSessions: [] });
  expect(f.legacyCalls).toEqual([]);
  expect(f.noTerminalCall).not.toHaveBeenCalled();
});

test.each(['absent', 'disabled'] as const)('a missing hub does not make the snapshot incomplete when roaming is %s', async configured => {
  const f = await fixture(undefined, configured);
  await f.service.reconcile();
  expect(await f.service.request({ version: 1, op: 'snapshot', operationId: 'read-list' })).toMatchObject({ kind: 'snapshot', complete: true, roamSessions: [] });
  expect(f.legacyCalls).toEqual([]);
});

test('does not expose old process evidence from a malformed status reply', async () => {
  const f = await fixture(() => reply('session-status', { ...stopped, owner: { pid: 123, startIdentity: 'old', bootId: 'boot' } }));
  const result = await f.service.request(status);
  expect(f.hubRequests).toEqual([frame('session-status', { sessionId })]);
  expect(result).toEqual({ ...baseReply, ...unknownHome, operationId: 'read-status', outcome: 'refused', reason: 'hub-unavailable' });
});
