// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { expect, test, vi } from 'vitest';
import Database from 'better-sqlite3';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { openDbReadOnly } from '@spider/db-core';
import { parseFeed } from '../../../herdr/assets/shared/feed.js';
import { createProcessPresence } from '../../../herdr/src/sessions/presence.js';
import { createTerminalRegistry } from '../../../herdr/src/sessions/registry.js';
import type { CoreIdentity, HerdrConfig, Owner, RunId } from '../../../herdr/src/contracts.js';
import type { PaneSourceInventoryPorts } from '../herdr/pane-endpoint.js';
import type { PaneViewPorts } from '../herdr/pane-views.js';
import type { ViewerRunInfo } from '../../../herdr/src/viewers/register.js';
import { readPaneSourceInventory } from '../herdr/pane-endpoint.js';
import { createProductionPaneEndpointPorts } from '../herdr/bin/pane-endpoint.js';
import { createPaneSourceEffects } from '../herdr/pane-source.js';

const state = vi.hoisted(() => ({ dbPath: '', socket: '', runInfo: undefined as unknown }));
vi.mock('../../../herdr/src/client/hc.js', async (original: () => Promise<typeof import('../../../herdr/src/client/hc.js')>) => ({
  ...await original(),
  observeCoreIdentity: async () => ({ coreId: 'fixture-core', socket: state.socket, sessionNamespace: 'fixture-namespace' }),
  invokeCli: async () => ({ address: 'fixture-core/fixture-terminal', parent: null, labels: {}, state: 'live', status: { state: 'working' }, exit_code: null, reason: null, signal: null, finished_ms: null, created_ms: 42, title: 'pi', app: 'pi', foreground: { cwd: '/__synthetic__/project' } }),
  createHcClient: () => ({ dispose: async () => {} }),
}));
vi.mock('../herdr/pane-endpoint.js', async (original: () => Promise<typeof import('../herdr/pane-endpoint.js')>) => ({
  ...await original(),
  probePaneProcesses: async (pids: readonly number[]) => new Map(pids.map((pid: number) => [pid, { kind: 'live' as const, startIdentity: 'fixture-start' }])),
}));
vi.mock('../../../subagents/src/process-identity.js', async (original: () => Promise<typeof import('../../../subagents/src/process-identity.js')>) => ({ ...await original(), processStartTime: () => 'fixture-start' }));
vi.mock('../session-run-db.js', async () => ({
  openSessionHistoryDb: () => {
    const db = openDbReadOnly(state.dbPath);
    if (!db) throw new Error('Fixture database missing');
    return { db, dbPath: state.dbPath };
  },
}));
// Replace placement only: both source authorization and runInfo stay real.
vi.mock('../herdr/pane-views.js', async (original: () => Promise<typeof import('../herdr/pane-views.js')>) => ({
  ...await original(),
  launchPaneViewer: async (request: { sessionId: Owner['sessionId']; generation: Owner['generation']; runId: RunId }, ports: PaneViewPorts) => {
    const owner = await ports.readOwner(request.sessionId, request.generation);
    if (!owner || !await ports.ownsRun(owner, request.runId)) throw new Error('run-not-owned');
    return ports.viewerLauncher(owner, '/__synthetic__/lease')(request.runId, owner);
  },
}));
vi.mock('../../../herdr/src/viewers/register.js', async (original: () => Promise<typeof import('../../../herdr/src/viewers/register.js')>) => ({
  ...await original(),
  createViewerLauncher: (ports: { runInfo(id: RunId, owner: Owner): Promise<ViewerRunInfo> }) => async (id: RunId, owner: Owner) => {
    state.runInfo = await ports.runInfo(id, owner);
    return 'fixture-terminal';
  },
}));

const fixtureDir = resolve('packages/herdr/src/__tests__/fixtures/pane-release-n');
const fixture = (name: string) => readFile(join(fixtureDir, name), 'utf8');
const identity = (root: string) => ({ coreId: 'fixture-core', socket: join(root, 'core.sock'), sessionNamespace: 'fixture-namespace' }) as CoreIdentity;
const config = (root: string) => ({ globalRoot: root, core: { binary: '/__synthetic__/hc' }, machines: [] }) as unknown as HerdrConfig;
async function populate(root: string, feedName: string) {
  const herdr = join(root, 'herdr');
  for (const [dir, name] of [['processes', 'presence-top-level.json'], ['terminals', 'terminal-owner.json'], ['sessions/fixture-owner', feedName]] as const) {
    const dest = join(herdr, dir); await mkdir(dest, { recursive: true });
    const record = JSON.parse(await fixture(name)) as { owner?: { terminal: { socket: string } } };
    // The N fixture's relative placeholder is not a valid pane socket path.
    // Substitute an absolute, never-opened path; retain every other N field.
    if (record.owner) record.owner.terminal.socket = join(root, 'core.sock');
    await writeFile(join(dest, dir.startsWith('sessions') ? 'session.json' : 'fixture.json'), JSON.stringify(record), { mode: 0o600 });
  }
  return herdr;
}
async function inventory(root: string) {
  const herdr = join(root, 'herdr');
  const ports: PaneSourceInventoryPorts = {
    identity: async () => identity(root),
    listPresence: () => createProcessPresence(herdr).list(),
    listMappings: () => createTerminalRegistry(herdr).list(),
    probe: async (_pid: number) => ({ kind: 'live', startIdentity: 'fixture-start' }),
    readFeed: async (_sessionId: Owner['sessionId']) => parseFeed(await readFile(join(herdr, 'sessions/fixture-owner/session.json'), 'utf8')),
    readTerminal: async (_owner: Owner) => ({ terminal: { address: 'fixture-terminal', state: 'live' }, currentCwd: '/__synthetic__/project', createdMs: 42, title: 'pi', app: 'pi', status: 'working', identityLabels: {} }) as unknown as Awaited<ReturnType<PaneSourceInventoryPorts['readTerminal']>>,
    readConsoles: async () => [], clock: () => 1500,
  };
  return readPaneSourceInventory(null, ports);
}
async function scratch(onTestFinished: (cleanup: () => Promise<void>) => void) {
  const base = resolve('.spider/scratch/release-n-tests'); await mkdir(base, { recursive: true });
  const root = await mkdtemp(join(base, 'case-')); onTestFinished(() => rm(root, { recursive: true, force: true })); return root;
}
async function database(root: string, name: string) {
  const path = join(root, name === 'global-n.sql' ? 'spider.db' : 'project.db');
  const db = new Database(path);
  try { db.pragma('journal_mode = DELETE'); db.exec(await fixture(name)); } finally { db.close(); }
  return path;
}

test('reads the release N live feed and its child runs through the inventory', async ({ onTestFinished }) => {
  const root = await scratch(onTestFinished); await populate(root, 'live-feed.json');
  const page = await inventory(root);
  expect(page).toMatchObject({ complete: true, next: null, rows: [{ sessionId: 'fixture-owner', name: 'Fixture owner', status: 'working', target: { address: 'fixture-core/fixture-terminal' }, children: [
    { runId: 'fixture-run-a', name: 'Fixture alpha', status: 'running' },
    { runId: 'fixture-run-b', name: 'Fixture beta', status: 'running' },
    { runId: 'fixture-run-c', name: 'Fixture gamma', status: 'done' },
  ] }] });
  expect(page.rows).toHaveLength(1);
});
test('reads the release N retained feed', async ({ onTestFinished }) => {
  const root = await scratch(onTestFinished); await populate(root, 'retained-feed.json');
  const page = await inventory(root);
  expect(page).toMatchObject({ complete: true, next: null, rows: [{ sessionId: 'fixture-owner', status: 'done', children: [
    { runId: 'fixture-run-a', name: 'Fixture alpha', status: 'done' },
    { runId: 'fixture-run-b', name: 'Fixture beta', status: 'done' },
    { runId: 'fixture-run-c', name: 'Fixture gamma', status: 'done' },
  ] }] });
  expect(page.rows).toHaveLength(1);
});
test('reads the release N session home epoch', async ({ onTestFinished }) => {
  const root = await scratch(onTestFinished); await populate(root, 'live-feed.json'); await database(root, 'global-n.sql');
  state.socket = join(root, 'core.sock');
  onTestFinished(() => { state.socket = ''; });
  const clock = vi.spyOn(Date, 'now').mockReturnValue(1500);
  const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
  onTestFinished(() => { clock.mockRestore(); kill.mockRestore(); });
  const ports = createProductionPaneEndpointPorts('a'.repeat(64), { SPIDER_GLOBAL_ROOT: root }, root, async () => config(root));
  onTestFinished(async () => { await ports.dispose?.(); });
  const page = await ports.listRows(null);
  expect(page).toMatchObject({ complete: true, rows: [{ sessionId: 'fixture-owner', target: { homeEpoch: 17 } }] });
  expect(page.rows).toHaveLength(1);
});
test('authorizes a run launch against the release N runs table', async ({ onTestFinished }) => {
  const root = await scratch(onTestFinished); state.dbPath = await database(root, 'project-n.sql');
  onTestFinished(() => { state.dbPath = ''; state.runInfo = undefined; });
  const feed = parseFeed(await fixture('live-feed.json'))!; const owner = feed.owner;
  const effects = createPaneSourceEffects({ config: config(root), hc: {} as never, source: { readFeed: async () => feed }, resolveOwner: async () => owner, packageRoot: root, env: {} });
  const request = { version: 1, op: 'launch-viewer', sessionId: owner.sessionId, generation: owner.generation, runId: 'fixture-run-a' as RunId, leaseId: 'fixture-lease' } as const;
  await effects.launchViewer(owner, request);
  expect(state.runInfo).toMatchObject({ name: 'Fixture alpha', status: 'running', steer: 'rpc', dbPath: state.dbPath });
  await expect(effects.launchViewer(owner, { ...request, runId: 'fixture-foreign' as RunId })).rejects.toThrow('run-not-owned');
  const db = openDbReadOnly(state.dbPath)!;
  try {
    expect(db.prepare('SELECT name, status, child_mode FROM runs WHERE id = ? AND session_id = ?').get('fixture-run-a', 'fixture-owner'))
      .toEqual({ name: 'Fixture alpha', status: 'running', child_mode: 'rpc' });
  } finally { db.close(); }
});
