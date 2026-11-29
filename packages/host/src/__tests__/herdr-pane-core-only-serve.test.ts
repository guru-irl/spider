// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { access, chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Socket } from 'node:net';
import { join, resolve } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { openDb } from '@spider/db-core';
import { addRoamSchema } from '@spider/db-core/roam/schema';
import { parseHerdrConfig } from '../../../herdr/src/config.js';
import type { CoreIdentity, HcClient } from '../../../herdr/src/contracts.js';
import { parsePanePresentation } from '../../../herdr/src/panes/codec.js';
import type { PanePresentation, PaneServiceRequest } from '../../../herdr/src/panes/types.js';
import { createPaneRuntime } from '../herdr/pane-runtime.js';

vi.mock('../../../herdr/src/client/hc.js', async original => ({
  ...await original<typeof import('../../../herdr/src/client/hc.js')>(),
  invokeCli: vi.fn(async (_binary, args) => {
    if (args.join(' ') !== 'machine ls --json') throw new Error('No terminal feed');
    return { machines: [] };
  }),
}));

const machineId = '11111111-1111-4111-8111-111111111111';
const managedId = 'managed-session';
const stopped = { sessionId: managedId, machineId, homeEpoch: 8, homeState: 'stopped', status: 'stopped', observedAt: 12345, reason: null };
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

async function listen(path: string, receive: (socket: Socket) => void) {
  const server = createServer(socket => { socket.on('error', () => {}); receive(socket); });
  await new Promise<void>((ready, reject) => server.once('error', reject).listen(path, ready));
  cleanup.push(() => new Promise<void>(ready => server.close(() => ready())));
  await chmod(path, 0o600);
}

async function fixture() {
  const base = resolve('.spider/scratch');
  await mkdir(base, { recursive: true });
  const root = await mkdtemp(join(base, 'co-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const socket = join(root, 'hc.sock'), sessionNamespace = 'core-only-pane-fixture';
  await listen(socket, s => s.end());
  await mkdir(join(root, 'roam'), { mode: 0o700 });
  await writeFile(join(root, 'roam/config.json'), JSON.stringify({ enabled: true, role: 'hub', machineId, hubMachineId: machineId, coreUnit: 'fixture' }), { mode: 0o600 });
  await writeFile(join(root, 'roam/machine.json'), JSON.stringify({ machineId }), { mode: 0o600 });
  const db = openDb(join(root, 'spider.db'));
  try {
    db.exec('CREATE TABLE global_memory (id TEXT PRIMARY KEY)');
    addRoamSchema(db, 'global', machineId);
    const home = db.prepare('INSERT INTO session_homes (session_id, machine_id, epoch, updated_at, state) VALUES (?, ?, 7, 0, ?)');
    home.run(managedId, machineId, 'running');
    home.run('unknown-session', machineId, 'damaged');
  } finally { db.close(); }
  const hubCalls: { kind: string; request: Record<string, unknown> }[] = [];
  await listen(join(root, 'roam/relocate.sock'), s => {
    s.setEncoding('utf8'); let body = '';
    s.on('data', chunk => {
      body += chunk;
      if (!body.includes('\n')) return;
      const { kind, request } = JSON.parse(body) as typeof hubCalls[number];
      hubCalls.push({ kind, request });
      // Cached status is deliberately optimistic for every ID. Core-only still
      // requires independent positive local evidence before Close can forward.
      const running = { ...stopped, sessionId: request.sessionId, homeEpoch: 7, homeState: 'running', status: null, observedAt: null };
      const result = kind === 'stop' ? { ...stopped, sessionId: request.sessionId, operationId: request.operationId, outcome: 'complete' }
        : 'limit' in request ? { rows: [{ ...stopped, name: null }], truncated: false } : running;
      s.end(JSON.stringify({ version: 1, kind, result }) + '\n');
    });
  });
  const run = vi.fn(async () => { throw new Error('No core-only helper auto-launch'); });
  const get = vi.fn(async () => { throw new Error('No terminal feed'); });
  const kill = vi.fn(async () => { throw new Error('No core-only terminal kill'); });
  const core: CoreIdentity = { coreId: 'core-local' as CoreIdentity['coreId'], socket, sessionNamespace };
  const hc = { identity: async () => core, run, get, kill, events: () => ({ subscribe: () => () => {} }) } as unknown as HcClient;
  const config = parseHerdrConfig({ mode: 'core-only', core: { binary: '/owned/hc', config: join(root, 'core.toml') }, globalRoot: root,
    agentDirectory: join(root, 'agent'), shellRc: join(root, 'shellrc'), paneSource: false, machines: [], spaces: [] });
  const runtime = createPaneRuntime({ config, hc, env: { HC_SOCKET: socket, HC_SESSION: sessionNamespace }, packageRoot: process.cwd(), endpointBytes: Buffer.from('synthetic endpoint') });
  let serving: Promise<void> | undefined;
  cleanup.push(async () => { await runtime.dispose(); await serving?.catch(() => {}); });
  const start = () => {
    serving = runtime.serve();
    return Promise.race([vi.waitFor(() => access(join(root, 'herdr/panes/service.json'))), serving.then(() => { throw new Error('Service exited before readiness'); })]);
  };
  return { runtime, start, hubCalls, kill, run };
}

function presentation(id: string, sessionId: string, closing = false): PanePresentation {
  return parsePanePresentation({ id, revision: 1, mode: 'proxy', role: 'agent', proxy: null, slot: null,
    visibility: closing ? 'closing' : 'visible', closeOperationId: closing ? 'old-close' : null, launch: 'acknowledged', conversion: null,
    target: { coreId: 'core-box', terminalId: 't7', address: 'core-box/t7', createdMs: 99, identityLabels: { 'spider.session': sessionId },
      alias: null, machineId, kind: 'session', sessionId, generation: 'generation-1', homeEpoch: 7, runId: null, consoleId: null, name: null, cwd: null },
  });
}
const read = { version: 1, op: 'roam-session-status', operationId: 'read-status', sessionId: managedId } as const;
const fixedRefusal = { version: 1, kind: 'outcome', outcome: { status: 'refused', reason: 'view-on-mac', presentation: null } };
const binding = (p: PanePresentation) => ({ presentationId: p.id, expectedRevision: p.revision });
const closeRequest = (p: PanePresentation, operationId = `close-${p.id}`) => ({
  version: 1, op: 'close-confirmed', operationId, ...binding(p), target: p.target,
} as const);

test('core-only requests never auto-launch a pane helper', async () => {
  const f = await fixture();
  await expect(f.runtime.connect()).rejects.toMatchObject({ code: 'service-unavailable' });
  expect(f.run).not.toHaveBeenCalled();
});

test('explicit core-only service permits roaming and only fresh verified managed Close', async () => {
  const f = await fixture();
  const managed = presentation('pane-managed', managedId);
  const unmanaged = presentation('pane-ordinary', 'unmanaged-session');
  const unknown = presentation('pane-unknown', 'unknown-session');
  const replay = presentation('pane-old-close', managedId, true);
  const presentations = [managed, unmanaged, unknown, replay];
  await f.runtime.store.update(state => ({ ...state, presentations }));
  await f.start();
  const client = await f.runtime.connect();
  try {
    expect(await client.request({ version: 1, op: 'snapshot', operationId: 'snapshot' })).toMatchObject({ kind: 'snapshot', roamSessions: [{ ...stopped, name: null }] });
    expect(await client.request(read)).toMatchObject({ kind: 'roam-session-outcome', outcome: 'complete', homeEpoch: 7 });
    const appRequests = [
      { version: 1, op: 'park', operationId: 'park', ...binding(managed) },
      { version: 1, op: 'present-ready', operationId: 'present-ready', ...binding(managed), target: managed.target },
      { version: 1, op: 'ready-outcome', operationId: 'ready-query', presentationId: managed.id },
      closeRequest(unmanaged), closeRequest(unknown), closeRequest(replay, 'old-close'),
    ] as const satisfies readonly PaneServiceRequest[];
    const before = f.hubCalls.length;
    for (const request of appRequests) expect(await client.request(request)).toEqual(fixedRefusal);
    expect(f.hubCalls.slice(before)).toEqual([]);
    expect(await client.request(closeRequest(managed))).toMatchObject({ kind: 'outcome', outcome: { status: 'complete', reason: 'stopped' } });
    expect(await client.request({ ...read, op: 'roam-session-action', action: 'stop', machineId, homeEpoch: 7, operationId: 'explicit-stop' }))
      .toMatchObject({ kind: 'roam-session-outcome', outcome: 'complete', status: 'stopped' });
    expect(f.hubCalls.filter(call => call.kind === 'stop').map(call => call.request)).toEqual([
      { sessionId: managedId, machineId, homeEpoch: 7, mode: 'graceful', operationId: 'close-pane-managed' },
      { sessionId: managedId, machineId, homeEpoch: 7, mode: 'graceful', operationId: 'explicit-stop' },
    ]);
    expect((await f.runtime.store.read()).presentations).toEqual(presentations);
    expect(f.run).not.toHaveBeenCalled();
    expect(f.kill).not.toHaveBeenCalled();
  } finally { await client.stop(); }
  await f.runtime.dispose();
  await expect(f.runtime.connect()).rejects.toMatchObject({ code: 'service-unavailable' });
});
