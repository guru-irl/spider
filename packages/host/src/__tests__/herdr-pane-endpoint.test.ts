// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { expect, test, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, cp, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';
import { join, resolve } from 'node:path';
import { createReplica } from '@spider/db-core/testutil';
import { openDbReadOnly } from '@spider/db-core';
import { ensurePrivateStoreLink } from '@spider/db-core/roam/repo-map';
import { associateFolder } from '@spider/db-core/roam/store-links';
import * as nativePaths from '../../../db-core/src/native-paths';
import { createHerdrHarness } from '../../../herdr/src/__tests__/isolated.js';
import { createProcessPresence } from '../../../herdr/src/sessions/presence.js';
import { createTerminalRegistry, writePrivateJson } from '../../../herdr/src/sessions/registry.js';
import { withHcOperation } from '../../../herdr/src/client/operation.js';
import { processStartTime } from '../../../subagents/src/process-identity.js';
import type { CoreIdentity, HcClient, Owner, SessionFeed } from '../../../herdr/src/contracts.js';
import { parseHerdrConfig } from '../../../herdr/src/config.js';
import { createPaneSourceEffects } from '../herdr/pane-source.js';
import type { PaneTerminalFacts } from '../../../herdr/src/panes/types.js';
import { createSourcePaneFolderPorts, handleRemotePaneRequest, readPaneSourceInventory, resolvePaneSourceOwner, type PaneEndpointPorts, type PaneSourceInventoryPorts } from '../herdr/pane-endpoint.js';
import { PANE_ENDPOINT_BOOTSTRAP, stagePaneEndpointInstallation } from '../herdr/pane-installation.js';

const identity = { coreId: 'core-1', socket: '/home/example/core.sock', sessionNamespace: 'fixture' } as CoreIdentity;
const owner = { sessionId: 'session-1', generation: 'gen-1', terminal: { ...identity, terminalId: 't7', address: 't7' }, cwd: '/home/example/start', sessionFile: '/home/example/session.jsonl', name: 'Old name' } as Owner;
const presence = { version: 1, pid: 7, startIdentity: 'start-1', sessionId: owner.sessionId, sessionFile: owner.sessionFile, sessionName: 'Builder', kind: 'top-level', mode: 'tui', extensionArguments: [], hcAddress: 't7' as Owner['terminal']['address'] } as const;
const feed: SessionFeed = { version: 2, sessionId: owner.sessionId, generation: owner.generation, revision: 1, updatedAt: 123, owner,
  placement: null, lifecycle: 'live', status: { native: 'working', effective: 'working', message: null },
  runs: { rows: [{ id: 'run-1' as SessionFeed['runs']['rows'][number]['id'], ownerSessionId: owner.sessionId, name: 'Researcher', status: 'running', childMode: 'rpc', canSteer: false, startedAt: null, finishedAt: null, viewer: null, result: null }], total: 1, truncated: false },
  ledger: { ready: true, active: 0, paused: 0, ended: 0, due: 0, review: 0, total: 0, staleReport: false, rows: [], truncated: false },
  triggers: [], pace: { scope: 'session', used: null, budget: null, projected: null, remaining: null, periodStart: null, periodEnd: null, updatedAt: null, unavailableReason: null },
  approvals: [], notifications: [], ipc: { address: '/home/example/private.sock', capabilityFile: '/home/example/capability' }, errors: [{ source: 'feed', message: 'conversation-sentinel' }] };
const facts = { terminal: { address: 't7', parent: null, labels: {}, state: 'live', status: { state: 'working' }, exitCode: null, reason: null, signal: null, finishedAt: null }, currentCwd: '/home/example/work', createdMs: 42, title: 'pi', app: 'pi', status: 'working', identityLabels: {} } as unknown as PaneTerminalFacts;
function source(): PaneSourceInventoryPorts {
  return { identity: async () => identity, listPresence: async () => [presence], listMappings: async () => [{ version: 1, owner, recordedAt: 1, coreStartedAt: 1, environment: { agentDirectory: '/home/example', extensionArguments: [] } }], probe: async () => ({ kind: 'live', startIdentity: 'start-1' }), readFeed: async () => feed, readTerminal: async () => facts, readConsoles: async () => [], clock: () => 200 };
}
const digest = 'a'.repeat(64);
function endpoint(): PaneEndpointPorts {
  return { protocol: 1, buildDigest: digest, resolveOwner: vi.fn(async () => owner), listRows: vi.fn(async cursor => readPaneSourceInventory(cursor, source())), locateFolder: vi.fn(), resolveFolder: vi.fn(), launchViewer: vi.fn(), renewViewers: vi.fn(), stopViewer: vi.fn(), openConsole: vi.fn(), closeSession: vi.fn() };
}
test('hand started box agent is discovered by actual session name', async () => {
  const page = await readPaneSourceInventory(null, source());
  expect(page.rows[0]).toMatchObject({ name: 'Builder', machineKey: 'core-1', target: { address: 'core-1/t7', cwd: '/home/example/work' } });
  expect(page.rows[0].children).toEqual([{ runId: 'run-1', name: 'Researcher', status: 'running' }]);
  expect(page.complete).toBe(true);
  expect(JSON.stringify(page)).not.toMatch(/capabilityFile|private\.sock|conversation-sentinel/);
});
test('a session with no source status is not reported as working', async () => {
  const p = source(); p.readFeed = async () => ({ ...feed, status: { native: null, effective: null, message: null } });
  const page = await readPaneSourceInventory(null, p);
  expect(page.rows[0].status).toBe('unknown');
});
test('bound source console discovery is included without granting a different owner authority', async () => {
  const console = { coreId: 'core-2', terminalId: 't8', address: 'core-2/t8', createdMs: 43, identityLabels: {}, alias: 'box-2.invalid', machineId: 'machine-2', kind: 'console', sessionId: owner.sessionId, generation: owner.generation, homeEpoch: null, runId: null, consoleId: 'console-' + '1'.repeat(64), name: 'Console', cwd: null } as unknown as import('../../../herdr/src/panes/types.js').PaneTarget;
  const p = source(); p.readConsoles = async () => [{ consoleId: console.consoleId!, machineKey: 'box-2.invalid', name: console.name, target: console }];
  const page = await readPaneSourceInventory(null, p);
  expect(page.complete).toBe(true); expect(page.rows[0].consoles).toEqual([{ consoleId: console.consoleId, machineKey: 'box-2.invalid', name: console.name, target: console }]);
  p.readConsoles = async () => [{ consoleId: console.consoleId!, machineKey: 'box-2.invalid', name: console.name, target: { ...console, sessionId: 'other' as Owner['sessionId'] } }];
  const bad = await readPaneSourceInventory(null, p);
  expect(bad.complete).toBe(false); expect(bad.rows).toEqual([]);
});
test('unavailable console discovery keeps the inventory incomplete', async () => {
  const p = { ...source(), readConsoles: async () => null };
  const page = await readPaneSourceInventory(null, p);
  expect(page.rows[0].name).toBe('Builder'); expect(page.complete).toBe(false);
});
test('plain SSH session is listed but cannot move without hc terminal', async () => {
  const p = source(); p.listPresence = async () => [{ ...presence, hcAddress: null }];
  const page = await readPaneSourceInventory(null, p);
  expect(page.rows[0]).toMatchObject({ name: 'Builder', machineKey: 'core-1', generation: null, owner: null, target: null, status: 'unknown', unavailableReason: 'not-in-hc', children: [], consoles: [] });
});
test('remote list excludes stale owner and proxy duplicates', async () => {
  const p = source(); p.listMappings = async () => [{ version: 1, owner: { ...owner, generation: 'old' as Owner['generation'] }, recordedAt: 1, coreStartedAt: 1, environment: { agentDirectory: '/home/example', extensionArguments: [] } }];
  const page = await readPaneSourceInventory(null, p);
  expect(page.rows).toEqual([]); expect(page.complete).toBe(false);
});
test('two presence generations for the same PID share a probe and only the live generation is shown', async () => {
  const p = source();
  const current = { ...presence, pid: process.pid };
  p.listPresence = async () => [{ ...current, startIdentity: 'older-start' }, current];
  // The runner stays alive for the case. Exercise the real PID check without
  // starting a process simply to supply its fixed start identity.
  p.probe = vi.fn(async pid => { process.kill(pid, 0); return { kind: 'live' as const, startIdentity: current.startIdentity }; });
  expect(await readPaneSourceInventory(null, p)).toMatchObject({ complete: true, rows: [{ name: 'Builder' }] });
  expect(p.probe).toHaveBeenCalledTimes(2);
});
test('bulk discovery rechecks the surviving processes after reading their feeds', async () => {
  let afterFeed = false;
  const probeMany: NonNullable<PaneSourceInventoryPorts['probeMany']> = async pids => new Map(pids.map(pid => [pid,
    afterFeed ? { kind: 'absent' as const } : { kind: 'live' as const, startIdentity: presence.startIdentity }]));
  const p = { ...source(), probeMany, async readFeed() { afterFeed = true; return feed; } };
  expect(await readPaneSourceInventory(null, p)).toMatchObject({ complete: false, rows: [] });
});
// Wire the real source effects to the inventory, as the production endpoint does.
function consoleInventory(options: { changedFinal?: boolean; staleValidation?: boolean; configured?: boolean; failDiscovery?: boolean } = {}) {
  const owners = Array.from({ length: 7 }, (_, i) => ({
    ...owner, sessionId: `session-${i + 1}` as Owner['sessionId'], sessionFile: `/home/example/session-${i + 1}.jsonl`,
    terminal: { ...owner.terminal, terminalId: `t${i + 1}` as Owner['terminal']['terminalId'], address: `t${i + 1}` as Owner['terminal']['address'] },
  }));
  const records = owners.map((item, i) => ({ ...presence, pid: i + 1, sessionId: item.sessionId, sessionFile: item.sessionFile, hcAddress: item.terminal.address }));
  const mappings = owners.map(item => ({ version: 1 as const, owner: item, recordedAt: 1, coreStartedAt: 1, environment: { agentDirectory: '/home/example', extensionArguments: [] } }));
  const feedReads = new Map<string, number>();
  const readFeed = vi.fn(async (id: Owner['sessionId']) => {
    const item = owners.find(value => value.sessionId === id)!;
    const count = (feedReads.get(id) ?? 0) + 1; feedReads.set(id, count);
    if (options.failDiscovery && count === 4) throw new Error('console feed unavailable');
    return { ...feed, sessionId: id, owner: item, generation: options.staleValidation && count === 3 ? 'changed-generation' as Owner['generation'] : item.generation, runs: { ...feed.runs, rows: [] } };
  });
  const readTerminal = vi.fn(async (item: Owner) => ({ ...facts, terminal: { ...facts.terminal, address: item.terminal.address } }));
  const probe = vi.fn(async () => ({ kind: 'live' as const, startIdentity: presence.startIdentity }));
  let batches = 0;
  const probeMany: NonNullable<PaneSourceInventoryPorts['probeMany']> = vi.fn(async (pids: readonly number[]) => {
    batches++;
    return new Map(pids.map(pid => [pid, { kind: 'live' as const, startIdentity: options.changedFinal && batches > 1 ? 'reused-pid' : presence.startIdentity }]));
  });
  const p: PaneSourceInventoryPorts = { ...source(), listPresence: async () => records, listMappings: async () => mappings, readFeed, readTerminal, probe, probeMany };
  const config = parseHerdrConfig({ mode: 'core-only', core: { binary: '/owned/hc', config: '/owned/core.toml' }, globalRoot: '/owned', agentDirectory: '/owned/agent', shellRc: '/owned/shellrc', machines: options.configured ? [{ name: 'machine-x.invalid', paneSource: true, runtime: { directory: '/owned/runtime', commands: {} } }] : [] });
  const machines = vi.fn(async () => []);
  const hc = { machines } as unknown as HcClient;
  const effects = createPaneSourceEffects({ config, hc, source: p, resolveOwner: (id, generation) => resolvePaneSourceOwner(id, generation, p), packageRoot: '/owned', env: { HC_SOCKET: resolve('.spider/scratch/unused.sock'), HC_SESSION: 'fixture' } });
  p.readConsoles = effects.readConsoles;
  const list = (cores?: readonly string[]) => withHcOperation(() => readPaneSourceInventory(null, p, true, cores));
  return { list, probe, probeMany, readFeed, readTerminal, machines, effects };
}

test('no configured console machine validates no owner a second time', async () => {
  const oldOrder = consoleInventory({ configured: true });
  const expected = await oldOrder.list(['core-x']);
  expect(expected.complete).toBe(true); expect(expected.rows).toHaveLength(7);
  expect(oldOrder.probe).toHaveBeenCalledTimes(7);
  const f = consoleInventory();
  const page = await f.list();
  expect(page.rows).toEqual(expected.rows); expect(page.complete).toBe(true);
  expect(f.probe).toHaveBeenCalledTimes(0); expect(f.probeMany).toHaveBeenCalledTimes(2);
});
test('a non-empty console scope validates no owner when no console machine is configured', async () => {
  const oldOrder = consoleInventory({ configured: true });
  const expected = await oldOrder.list(['core-x']);
  expect(expected.complete).toBe(true); expect(expected.rows).toHaveLength(7);
  expect(oldOrder.probe).toHaveBeenCalledTimes(7);
  const f = consoleInventory();
  const page = await f.list(['core-x']);
  expect(page.rows).toEqual(expected.rows); expect(page.complete).toBe(true);
  expect(f.probe).toHaveBeenCalledTimes(0); expect(f.probeMany).toHaveBeenCalledTimes(2);
});
test('a configured console machine still validates the owner first', async () => {
  const f = consoleInventory({ configured: true });
  const page = await f.list(['core-x']);
  expect(page.complete).toBe(true); expect(page.rows).toHaveLength(7);
  expect(f.probe).toHaveBeenCalledTimes(7); expect(f.probeMany).toHaveBeenCalledTimes(4);
  expect(f.machines).toHaveBeenCalledTimes(7);
  expect(f.probe.mock.invocationCallOrder[0]).toBeLessThan(f.machines.mock.invocationCallOrder[0]);
});
test('findConsole still refuses when no console machine is configured', async () => {
  const f = consoleInventory();
  const request = { version: 1, op: 'open-console', sessionId: owner.sessionId, generation: owner.generation, machineKey: 'core-x', consoleId: ('console-' + '1'.repeat(64)) as import('../../../herdr/src/contracts.js').ConsoleId, leaseId: 'lease-1' } as const;
  await expect(withHcOperation(() => f.effects.openConsole(owner, request))).rejects.toMatchObject({ code: 'console-identity-mismatch' });
});
test('an owner that exits during the read still cannot grant a target when no console machine is configured', async () => {
  const f = consoleInventory({ changedFinal: true });
  const page = await f.list(['core-x']);
  expect(page.complete).toBe(false); expect(page.rows).toEqual([]);
});

test('an empty console scope validates no owner a second time', async () => {
  const oldOrder = consoleInventory({ configured: true });
  const expected = await oldOrder.list(['core-x']);
  expect(expected.complete).toBe(true);
  expect(expected.rows).toHaveLength(7);
  expect(oldOrder.probe).toHaveBeenCalledTimes(7);
  const fast = consoleInventory();
  const page = await fast.list([]);
  expect(page).toEqual(expected);
  expect(fast.probe).toHaveBeenCalledTimes(0);
  expect(fast.probeMany).toHaveBeenCalledTimes(2);
  expect(fast.readFeed).toHaveBeenCalledTimes(7);
  expect(fast.readTerminal).toHaveBeenCalledTimes(7);
});
test('an unknown console scope still validates the owner', async () => {
  const f = consoleInventory({ configured: true, failDiscovery: true });
  const page = await f.list();
  expect(page.complete).toBe(false); expect(page.rows).toHaveLength(7);
  expect(f.probe).toHaveBeenCalledTimes(7); expect(f.probeMany).toHaveBeenCalledTimes(4);
  expect(f.readFeed).toHaveBeenCalledTimes(28); expect(f.readTerminal).toHaveBeenCalledTimes(7);
});
test('a non-empty console scope still validates the owner', async () => {
  const f = consoleInventory({ configured: true });
  const page = await f.list(['core-x']);
  expect(page.complete).toBe(true); expect(page.rows).toHaveLength(7);
  expect(f.probe).toHaveBeenCalledTimes(7); expect(f.probeMany).toHaveBeenCalledTimes(4);
  expect(f.readFeed).toHaveBeenCalledTimes(21); expect(f.readTerminal).toHaveBeenCalledTimes(7);
});
test('an owner that exits during the read still cannot grant a target with an empty console scope', async () => {
  const f = consoleInventory({ changedFinal: true });
  const page = await f.list([]);
  expect(page.complete).toBe(false); expect(page.rows).toEqual([]);
});
test('a stale owner between the outer check and the console read does not make the page incomplete when the scope is empty', async () => {
  const oldOrder = consoleInventory({ staleValidation: true, configured: true });
  expect((await oldOrder.list(['core-x'])).complete).toBe(false);
  const f = consoleInventory({ staleValidation: true });
  const page = await f.list([]);
  expect(page.complete).toBe(true); expect(page.rows).toHaveLength(7);
  expect(f.probe).not.toHaveBeenCalled(); expect(f.probeMany).toHaveBeenCalledTimes(2);
});
test('a process that exits during discovery grants no target authority', async () => {
  const p = source(); p.probe = vi.fn().mockResolvedValueOnce({ kind: 'live', startIdentity: 'start-1' }).mockResolvedValue({ kind: 'absent' });
  const page = await readPaneSourceInventory(null, p);
  expect(page.complete).toBe(false); expect(page.rows).toEqual([]);
});
test('a source core that changes during discovery invalidates the page', async () => {
  const p = source(); p.identity = vi.fn().mockResolvedValueOnce(identity).mockResolvedValue({ ...identity, coreId: 'core-new' });
  await expect(readPaneSourceInventory(null, p)).rejects.toThrow();
});
test('malformed presence identity never reaches a source feed lookup', async () => {
  const p = source(); p.listPresence = async () => [{ ...presence, sessionId: '../outside' as Owner['sessionId'] }];
  p.listMappings = async () => [{ version: 1, owner: { ...owner, sessionId: '../outside' as Owner['sessionId'] }, recordedAt: 1, coreStartedAt: 1, environment: { agentDirectory: '/home/example', extensionArguments: [] } }];
  p.readFeed = vi.fn(async () => feed);
  const page = await readPaneSourceInventory(null, p);
  expect(page.complete).toBe(false); expect(page.rows).toEqual([]); expect(p.readFeed).not.toHaveBeenCalled();
});
test('duplicate live session identities cannot grant authority', async () => {
  const p = source(); p.listPresence = async () => [presence, { ...presence, pid: 8 }];
  const page = await readPaneSourceInventory(null, p);
  expect(page.rows).toEqual([]); expect(page.complete).toBe(false);
});
test('inventory is paged and body free', async () => {
  const p = source(); p.listPresence = async () => Array.from({ length: 270 }, (_, i) => ({ ...presence, pid: i + 1, sessionId: `session-${String(i).padStart(3, '0')}` as Owner['sessionId'], hcAddress: null }));
  const first = await readPaneSourceInventory(null, p);
  expect(first.rows.length).toBeLessThanOrEqual(256); expect(first.next).not.toBeNull();
  expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThanOrEqual(1024 * 1024);
  const second = await readPaneSourceInventory(first.next, p);
  expect(first.rows.length + second.rows.length).toBe(270); expect(second.next).toBeNull();
  await expect(readPaneSourceInventory('broken', p)).rejects.toThrow();
});
test('endpoint handshake rejects incompatible build', async () => {
  const p = endpoint();
  await expect(handleRemotePaneRequest({ version: 1, op: 'handshake', protocol: 1, buildDigest: 'b'.repeat(64) }, p)).rejects.toThrow();
  expect(p.listRows).not.toHaveBeenCalled();
  expect(await handleRemotePaneRequest({ version: 1, op: 'handshake', protocol: 1, buildDigest: digest }, p)).toEqual({ version: 1, op: 'handshake', protocol: 1, buildDigest: digest });
});
test('the relocated endpoint resolves package assets and native dependencies from the admitted package', async ({ onTestFinished }) => {
  const scratch = resolve('.spider/scratch/pane-endpoint-tests');
  await mkdir(scratch, { recursive: true });
  const root = await mkdtemp(join(scratch, 'endpoint-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  {
    const packageRoot = join(root, 'package'), globalRoot = join(root, 'global');
    const dependency = join(packageRoot, 'node_modules/better-sqlite3');
    const decoy = join(globalRoot, 'node_modules/better-sqlite3');
    await mkdir(dependency, { recursive: true });
    await mkdir(decoy, { recursive: true });
    await writeFile(join(dependency, 'package.json'), JSON.stringify({ version: '1.2.3' }));
    await writeFile(join(decoy, 'package.json'), JSON.stringify({ version: '9.9.9' }));
    await writeFile(join(dependency, 'index.js'), 'module.exports = "package dependency";');
    await writeFile(join(packageRoot, 'asset'), 'package asset');
    await mkdir(join(packageRoot, 'dist/herdr'), { recursive: true });
    const code = `
      import { createRequire } from 'node:module';
      import { readFileSync } from 'node:fs';
      import { join } from 'node:path';
      const require = createRequire(import.meta.url);
      export const createProductionPaneEndpointPorts = (digest, env, root) => ({ protocol: 1, buildDigest: digest, root });
      export const runPaneEndpointCli = async (args, create) => {
        const { protocol, buildDigest, root } = await create();
        if (JSON.parse(args[1]).op === 'handshake') return JSON.stringify({ version: 1, op: 'handshake', protocol, buildDigest });
        const pkg = JSON.parse(readFileSync(require.resolve('better-sqlite3/package.json'), 'utf8'));
        return JSON.stringify({ asset: readFileSync(join(root, 'asset'), 'utf8'), dependency: require('better-sqlite3'), version: pkg.version });
      };`;
    await writeFile(join(packageRoot, 'dist/herdr/pane-endpoint.mjs'), code);
    await stagePaneEndpointInstallation(globalRoot, packageRoot);
    const buildDigest = createHash('sha256').update(code).digest('hex');
    const result = spawnSync(process.execPath, ['-e', PANE_ENDPOINT_BOOTSTRAP, buildDigest, '1', JSON.stringify({ version: 1, op: 'list', cursor: null })], { env: { ...process.env, SPIDER_GLOBAL_ROOT: globalRoot }, encoding: 'utf8', timeout: 5000 });
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ asset: 'package asset', dependency: 'package dependency', version: '1.2.3' });
  }
});

test('reads the home epoch through the relocated SQLite binding', async ({ onTestFinished }) => {
  const scratch = resolve('.spider/scratch');
  await mkdir(scratch, { recursive: true });
  const root = await realpath(await mkdtemp(join(scratch, 'pane-db-')));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const packageRoot = join(root, 'package'), globalRoot = join(root, 'global'), herdr = join(globalRoot, 'herdr');
  const packageModules = join(packageRoot, 'node_modules');
  const offlineModules = new URL('../../../../node_modules/', import.meta.url);
  for (const name of ['bindings', 'file-uri-to-path']) {
    await cp(new URL(name, offlineModules), join(packageModules, name), { recursive: true, dereference: true });
  }
  const sqlite = join(packageModules, 'better-sqlite3');
  const addon = 'build/Release/better_sqlite3.node';
  await mkdir(join(sqlite, 'build/Release'), { recursive: true });
  await copyFile(new URL(`better-sqlite3/${addon}`, offlineModules), join(sqlite, addon));
  await copyFile(new URL('better-sqlite3/package.json', offlineModules), join(sqlite, 'package.json'));
  await cp(new URL('better-sqlite3/lib', offlineModules), join(sqlite, 'lib'), { recursive: true });
  for (const name of ['better-sqlite3', 'bindings']) {
    const decoy = join(globalRoot, 'node_modules', name);
    await mkdir(decoy, { recursive: true });
    await writeFile(join(decoy, 'package.json'), '{"main":"index.js"}');
    await writeFile(join(decoy, 'index.js'), 'throw new Error("Not an admitted SQLite dependency");');
  }

  const built = await readFile(new URL('../../../../dist/herdr/pane-endpoint.mjs', import.meta.url));
  await mkdir(join(packageRoot, 'dist/herdr'), { recursive: true });
  await writeFile(join(packageRoot, 'dist/herdr/pane-endpoint.mjs'), built);
  await stagePaneEndpointInstallation(globalRoot, packageRoot);
  const buildDigest = createHash('sha256').update(built).digest('hex');
  const db = new Database(join(globalRoot, 'spider.db'));
  try {
    db.exec('CREATE TABLE session_homes(session_id TEXT PRIMARY KEY, epoch INTEGER NOT NULL)');
    db.prepare('INSERT INTO session_homes VALUES (?, ?)').run(owner.sessionId, 17);
  } finally { db.close(); }

  const socket = join(root, 'core.sock'), binary = join(root, 'fixture-cli');
  const sessionOwner: Owner = { ...owner, cwd: root, sessionFile: null, terminal: { ...owner.terminal, socket } };
  const address = `${sessionOwner.terminal.coreId}/${sessionOwner.terminal.terminalId}`;
  await writeFile(join(herdr, 'config.json'), JSON.stringify({ mode: 'core-only', globalRoot,
    core: { binary, config: join(root, 'core.toml') }, agentDirectory: root, shellRc: join(root, 'shellrc'), machines: [] }));
  await createProcessPresence(herdr).record({ ...presence, pid: process.pid, startIdentity: processStartTime(process.pid)!, sessionFile: null });
  await createTerminalRegistry(herdr).record({ owner: sessionOwner, recordedAt: 1, coreStartedAt: 1, environment: { agentDirectory: root, extensionArguments: [] } });
  await writePrivateJson(join(herdr, 'sessions', sessionOwner.sessionId, 'session.json'), {
    ...feed, owner: sessionOwner, updatedAt: Date.now(), placement: null, ipc: null, errors: [],
    runs: { rows: [], total: 0, truncated: false }, ledger: { ready: true, active: 0, paused: 0, ended: 0, due: 0, review: 0, total: 0, staleReport: false, rows: [], truncated: false },
    triggers: [], approvals: [], notifications: [],
    pace: { scope: 'session', used: null, budget: null, projected: null, remaining: null, periodStart: null, periodEnd: null, updatedAt: null, unavailableReason: 'fixture' },
  } satisfies SessionFeed);

  // Only the endpoint runs in a fresh process. Core transport returns fixed replies in that process.
  const replies = {
    [JSON.stringify(['server', 'status', '--json'])]: { version: '0.1.16', core: { id: identity.coreId } },
    [JSON.stringify(['get', address, '--json'])]: { address, parent: null, labels: {}, state: 'live', status: { state: 'working' },
      exit_code: null, reason: null, signal: null, finished_ms: null, created_ms: 42, title: 'pi', app: 'pi', foreground: { cwd: root } },
  };
  const preload = join(root, 'core-replies.mjs');
  await writeFile(preload, `import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { createServer } from 'node:net';
import { PassThrough } from 'node:stream';
const replies = ${JSON.stringify(replies)}, spawn = childProcess.spawn;
childProcess.spawn = function (file, args, options) {
  if (file !== ${JSON.stringify(binary)}) return spawn(file, args, options);
  const reply = replies[JSON.stringify(args)];
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
  queueMicrotask(() => {
    if (reply) child.stdout.end(JSON.stringify(reply));
    else child.stderr.write('Unexpected fixture core request: ' + JSON.stringify(args));
    child.stderr.end();
    child.emit('close', reply ? 0 : 1, null);
  });
  return child;
};
syncBuiltinESMExports();
const server = createServer(socket => socket.end());
await new Promise((resolve, reject) => server.once('error', reject).listen(${JSON.stringify(socket)}, resolve));
server.unref();
`);
  const result = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, '-e', PANE_ENDPOINT_BOOTSTRAP, buildDigest, '1',
    JSON.stringify({ version: 1, op: 'list', cursor: null, consoleCores: [] })],
  { env: { ...process.env, SPIDER_GLOBAL_ROOT: globalRoot, HC_SOCKET: socket, HC_SESSION: identity.sessionNamespace }, encoding: 'utf8', timeout: 5000 });
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({ version: 1, op: 'list', page: {
    complete: true, rows: [{ sessionId: owner.sessionId, target: { homeEpoch: 17 } }],
  } });
});

test('source owner checks reuse one inventory but recheck the live feed and process', async () => {
  const p = source(); p.readTerminal = vi.fn(p.readTerminal); p.listPresence = vi.fn(p.listPresence);
  let current = feed;
  p.readFeed = async () => current;
  await withHcOperation(async () => {
    expect((await readPaneSourceInventory(null, p)).rows).toHaveLength(1);
    expect(await resolvePaneSourceOwner(owner.sessionId, owner.generation, p)).toEqual(owner);
    expect(await resolvePaneSourceOwner(owner.sessionId, owner.generation, p)).toEqual(owner);
    expect(p.readTerminal).toHaveBeenCalledTimes(1);
    expect(p.listPresence).toHaveBeenCalledTimes(1);
    current = { ...feed, generation: 'changed-generation' as Owner['generation'] };
    await expect(resolvePaneSourceOwner(owner.sessionId, owner.generation, p)).rejects.toThrow();
    current = feed; p.probe = async () => ({ kind: 'absent' });
    await expect(resolvePaneSourceOwner(owner.sessionId, owner.generation, p)).rejects.toThrow();
  });
});
test('production source reads verified private presence mapping and feed without app calls', async () => {
  const h = await createHerdrHarness('fake');
  try {
    await h.start(); const root = h.directories.global, sessionOwner = { ...h.owner!, name: 'Old name' };
    await mkdir(join(root, 'herdr'), { recursive: true });
    await writeFile(join(root, 'herdr/config.json'), JSON.stringify({ mode: 'core-only', core: { binary: h.hcBinary, config: join(h.root, 'core.toml') }, globalRoot: root, agentDirectory: h.directories.agent, shellRc: join(h.root, 'shellrc'), machines: [] }));
    const sourceRoot = join(root, 'herdr'), startIdentity = processStartTime(process.pid)!;
    await createProcessPresence(sourceRoot).record({ pid: process.pid, startIdentity, sessionId: sessionOwner.sessionId, sessionFile: null, sessionName: 'Builder', kind: 'top-level', hcAddress: sessionOwner.terminal.address });
    await createTerminalRegistry(sourceRoot).record({ owner: sessionOwner, recordedAt: 1, coreStartedAt: 1, environment: { agentDirectory: h.directories.agent, extensionArguments: [] } });
    const fullFeed: SessionFeed = { version: 2, sessionId: sessionOwner.sessionId, generation: sessionOwner.generation, revision: 1, updatedAt: Date.now(), owner: sessionOwner, placement: null, lifecycle: 'live', status: { native: 'working', effective: 'working', message: null }, runs: { rows: [], total: 0, truncated: false }, ledger: { ready: true, active: 0, paused: 0, ended: 0, due: 0, review: 0, total: 0, staleReport: false, rows: [], truncated: false }, triggers: [], pace: { scope: 'session', used: null, budget: null, projected: null, remaining: null, periodStart: null, periodEnd: null, updatedAt: null, unavailableReason: null }, approvals: [], notifications: [], ipc: null, errors: [] };
    const feedPath = join(sourceRoot, 'sessions', sessionOwner.sessionId, 'session.json');
    await writePrivateJson(feedPath, fullFeed);
    const address = `${sessionOwner.terminal.coreId}/${sessionOwner.terminal.terminalId}`;
    await h.scenario({ steps: [{ argvPrefix: ['get', address], reply: { address, parent: null, labels: {}, state: 'live', status: { state: 'working' }, exit_code: null, reason: null, signal: null, finished_ms: null, created_ms: 42, title: 'pi', app: 'pi', foreground: { cwd: '/home/example/work' } } }] });
    const { createProductionPaneEndpointPorts } = await import('../herdr/bin/pane-endpoint.js');
    const ports = createProductionPaneEndpointPorts(digest, { ...h.localEnv, SPIDER_GLOBAL_ROOT: root });
    const before = h.mutations().length;
    const page = await ports.listRows(null);
    expect(page.rows[0]).toMatchObject({ name: 'Builder', target: { address, cwd: '/home/example/work' } });
    expect(page.complete).toBe(true); expect(h.mutations()).toHaveLength(before);
    await writeFile(feedPath, '{');
    const truncated = await ports.listRows(null);
    expect(truncated.complete).toBe(false); expect(truncated.rows).toEqual([]);
  } finally { await h.close(); }
});
test('JSON entry rejects malformed input before source effects', async () => {
  const { runPaneEndpointCli } = await import('../herdr/bin/pane-endpoint.js');
  const factory = vi.fn(async () => endpoint());
  await expect(runPaneEndpointCli(['--json', '{'], factory)).rejects.toThrow();
  await expect(runPaneEndpointCli(['--json', JSON.stringify({ version: 1, op: 'list', cursor: null, extra: true })], factory)).rejects.toThrow();
  expect(factory).not.toHaveBeenCalled();
  const output = await runPaneEndpointCli(['--json', JSON.stringify({ version: 1, op: 'handshake', protocol: 1, buildDigest: digest })], factory);
  expect(JSON.parse(output)).toEqual({ version: 1, op: 'handshake', protocol: 1, buildDigest: digest });
});
test('folder endpoint distinguishes absent missing mapped and unavailable', async () => {
  const p = endpoint();
  vi.mocked(p.locateFolder).mockResolvedValueOnce({ repoKey: 'repo-1', workspaceId: 'workspace-1', relativeCwd: 'src' }).mockResolvedValueOnce(null).mockRejectedValueOnce(new Error('offline'));
  const locate = { version: 1, op: 'locate-folder', cwd: '/home/example/work/src' } as const;
  expect(await handleRemotePaneRequest(locate, p)).toEqual({ version: 1, op: 'locate-folder', folder: { repoKey: 'repo-1', workspaceId: 'workspace-1', relativeCwd: 'src' }, unavailable: false });
  expect(await handleRemotePaneRequest(locate, p)).toEqual({ version: 1, op: 'locate-folder', folder: null, unavailable: false });
  expect(await handleRemotePaneRequest(locate, p)).toEqual({ version: 1, op: 'locate-folder', folder: null, unavailable: true });
  const resolve = { version: 1, op: 'resolve-folder', repoKey: 'repo-1', workspaceId: 'workspace-1', relativeCwd: 'src' } as const;
  vi.mocked(p.resolveFolder).mockResolvedValueOnce({ cwd: null, exists: null }).mockResolvedValueOnce({ cwd: '/home/example/src', exists: false }).mockResolvedValueOnce({ cwd: '/home/example/src', exists: true }).mockRejectedValueOnce(new Error('offline'));
  for (const result of [{ status: 'no-mapping', cwd: null, exists: null }, { status: 'missing', cwd: '/home/example/src', exists: false }, { status: 'mapped', cwd: '/home/example/src', exists: true }, { status: 'unavailable', cwd: null, exists: null }]) expect(await handleRemotePaneRequest(resolve, p)).toEqual({ version: 1, op: 'resolve-folder', result });
});
test('endpoint reads a linked folder through injected ports', async ({ onTestFinished }) => {
  const discovery = vi.spyOn(nativePaths, 'discoverGit').mockImplementation(root => ({ root, checkedAt: 0, fingerprint: 'fixture' }));
  onTestFinished(() => { discovery.mockRestore(); });
  const fixture = createReplica('global', '11111111-1111-4111-8111-111111111111');
  try {
    const root = join(fixture.root, 'checkout'), cwd = join(root, 'src'); await mkdir(cwd, { recursive: true });
    const worktreeKey = 'worktree:repo-1:workspace-1', repoKey = 'repo:repo-1';
    ensurePrivateStoreLink(fixture.db, worktreeKey, fixture.machineId);
    ensurePrivateStoreLink(fixture.db, repoKey, fixture.machineId);
    const { dev, ino } = await stat(root, { bigint: true });
    associateFolder(fixture.db, { path: root, dev: String(dev), ino: String(ino), worktreeKey, repoKey });
    const folders = createSourcePaneFolderPorts(() => openDbReadOnly(fixture.db.raw.name));
    const ports: PaneEndpointPorts = { ...endpoint(), ...folders };
    expect(await handleRemotePaneRequest({ version: 1, op: 'locate-folder', cwd }, ports)).toEqual({ version: 1, op: 'locate-folder', folder: { repoKey: 'repo-1', workspaceId: 'workspace-1', relativeCwd: 'src' }, unavailable: false });
    expect(await handleRemotePaneRequest({ version: 1, op: 'resolve-folder', repoKey: 'repo-1', workspaceId: 'workspace-1', relativeCwd: 'src' }, ports)).toEqual({ version: 1, op: 'resolve-folder', result: { status: 'mapped', cwd, exists: true } });
  } finally { fixture.close(); }
});
test('endpoint resolves capabilities only on its source', async () => {
  const p = endpoint(); vi.mocked(p.launchViewer).mockResolvedValue(null);
  const request = { version: 1, op: 'launch-viewer', sessionId: owner.sessionId, generation: owner.generation, runId: 'run-1' as never, leaseId: 'lease-1' } as const;
  expect(await handleRemotePaneRequest(request, p)).toEqual({ version: 1, op: 'launch-viewer', target: null });
  expect(p.resolveOwner).toHaveBeenCalledWith(owner.sessionId, owner.generation);
  expect(p.launchViewer).toHaveBeenCalledWith(owner, request);
  vi.mocked(p.resolveOwner).mockResolvedValueOnce({ ...owner, generation: 'stale' as Owner['generation'] });
  await expect(handleRemotePaneRequest(request, p)).rejects.toThrow();
  expect(p.launchViewer).toHaveBeenCalledTimes(1);
});
