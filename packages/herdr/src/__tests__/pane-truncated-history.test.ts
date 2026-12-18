// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { deepStrictEqual, rejects } from 'node:assert/strict';
import { test } from 'vitest';
import { readPaneSourceInventory, resolvePaneSourceOwner, type PaneSourceInventoryPorts } from '../../../host/src/herdr/pane-endpoint.js';
import { readRemotePaneInventory, type PaneInventoryPorts } from '../panes/inventory.js';
import { projectPanePresentations } from '../../assets/shared/presentations.js';

const identity = { coreId: 'core-1', socket: '/fixture/core.sock', sessionNamespace: 'fixture' };
const machine = { key: 'core-1', coreId: 'core-1', alias: null, label: 'Local', machineId: null, state: 'connected' };

function session(name: string, pid: number, truncated = false) {
  const sessionId = `session-${name}`;
  const terminal = { ...identity, terminalId: `t${pid}`, address: `t${pid}` };
  const owner = { sessionId, generation: 'current', terminal, cwd: '/fixture/work', sessionFile: null, name };
  const presence = { version: 1, sessionId, pid, startIdentity: `start-${pid}`, sessionFile: null, sessionName: name, kind: 'top-level', mode: 'tui', extensionArguments: [], hcAddress: terminal.address };
  const status = truncated ? 'working' : 'idle';
  const active = { id: 'run-1', ownerSessionId: sessionId, name: 'Researcher', status: 'running', childMode: 'rpc', canSteer: true, startedAt: 1, finishedAt: null, viewer: null, result: null };
  const feed = { version: 2, sessionId, generation: owner.generation, revision: 1, updatedAt: 20, owner, placement: null, lifecycle: 'live',
    status: { native: status, effective: status, message: null }, runs: { rows: truncated ? [active] : [], total: truncated ? 2 : 0, truncated },
    ledger: { ready: true, active: 0, paused: 0, ended: 0, due: 0, review: 0, total: 0, staleReport: false, rows: [], truncated: false }, triggers: [], pace: { scope: 'session', used: null, budget: null, projected: null, remaining: null, periodStart: null, periodEnd: null, updatedAt: null, unavailableReason: null }, approvals: [], notifications: [], ipc: null, errors: [] };
  const target = { coreId: 'core-1', terminalId: terminal.terminalId, address: `core-1/${terminal.terminalId}`, createdMs: pid, identityLabels: {}, alias: null, machineId: null, kind: 'session', sessionId, generation: owner.generation, homeEpoch: 0, runId: null, consoleId: null, name, cwd: owner.cwd };
  const facts = { terminal: { address: terminal.address, parent: null, labels: {}, state: 'live', status: { state: status }, exitCode: null, reason: null, signal: null, finishedAt: null },
    currentCwd: owner.cwd, createdMs: pid, title: 'pi', app: 'pi', status, identityLabels: {} };
  const mapping = { version: 1, owner, recordedAt: 1, coreStartedAt: 1, environment: { agentDirectory: '/fixture', extensionArguments: [] } };
  const native = { address: terminal.address, isAgent: true, labels: {}, name, space: 'space-1', tab: 'tab-1' };
  return { owner, presence, feed, facts, mapping, target, native };
}

async function inventoryWithPreviousCache(truncated = true) {
  const previous = session('Previous', 4);
  const withHistory = session('First', 5, truncated), withoutHistory = session('Second', 6);
  let records = [previous], mappings = [previous.mapping], saved: Awaited<ReturnType<PaneInventoryPorts['readCache']>> = null, consoleFailure = false;
  const source: PaneSourceInventoryPorts = {
    identity: async () => identity as never,
    listPresence: async () => records.map(r => r.presence) as never,
    listMappings: async () => mappings as never,
    probe: async pid => { const r = records.find(r => r.presence.pid === pid); return r ? { kind: 'live', startIdentity: r.presence.startIdentity } : { kind: 'absent' }; },
    readFeed: async sid => (records.find(r => r.owner.sessionId === sid)?.feed ?? null) as never,
    readTerminal: async owner => records.find(r => r.owner.sessionId === owner.sessionId)!.facts as never,
    readConsoles: async owner => {
      if (consoleFailure) return null;
      try { await resolvePaneSourceOwner(owner.sessionId, owner.generation, source); return []; }
      catch { return null; }
    },
    clock: () => 20,
  };
  const inventory: PaneInventoryPorts = { readPage: (_machine, cursor) => readPaneSourceInventory(cursor, source), readCache: async () => saved,
    writeCache: async (_key, page, updatedAt) => { saved = { page, updatedAt }; }, clock: source.clock };
  const read = () => readRemotePaneInventory(machine as never, null, inventory);
  deepStrictEqual((await read()).rows.map(r => r.sessionId), ['session-Previous']);
  records = [withHistory, withoutHistory]; mappings = records.map(r => r.mapping);
  return { read, source, withHistory, withoutHistory, loseMapping() { mappings.pop(); }, failConsoleLookup() { consoleFailure = true; } };
}

test('bounded run history keeps both live sessions visible with their published status and children', async () => {
  const { read, withHistory, withoutHistory } = await inventoryWithPreviousCache();
  const current = await read();
  const presentations = [{ id: 'old-presentation', revision: 1, role: 'agent', mode: 'native', visibility: 'visible', launch: 'acknowledged',
    proxy: null, target: { ...withHistory.target, generation: 'previous' }, slot: { space: 'space-1', tab: 'tab-1', pane: 'pane-1' } }];
  const sidebar = projectPanePresentations({ agents: current.rows, presentations: presentations as never, native: [withHistory.native, withoutHistory.native] as never, localCoreId: 'core-1' as never, includeRetained: false });
  deepStrictEqual(sidebar.filter(r => ['First', 'Second'].includes(r.name)).map(r => ({ name: r.name, status: r.status, children: r.children.map(c => c.status) })), [
    { name: 'First', status: 'working', children: ['running'] },
    { name: 'Second', status: 'idle', children: [] },
  ]);
  deepStrictEqual(current.complete, true);
});

test('a missing owner mapping still keeps the cached inventory stale and denies owner lookup', async () => {
  const { read, source, withoutHistory, loseMapping } = await inventoryWithPreviousCache(false);
  loseMapping();
  const current = await read();
  deepStrictEqual({ complete: current.complete, stale: current.stale, rows: current.rows.map(r => [r.sessionId, r.status]) },
    { complete: false, stale: true, rows: [['session-Previous', 'unreachable']] });
  await rejects(resolvePaneSourceOwner(withoutHistory.owner.sessionId as never, withoutHistory.owner.generation as never, source), { code: 'pane-inventory-incomplete' });
});

test('an independent console lookup failure still keeps the cached inventory stale', async () => {
  const { read, failConsoleLookup } = await inventoryWithPreviousCache(false);
  failConsoleLookup();
  const current = await read();
  deepStrictEqual({ complete: current.complete, stale: current.stale, rows: current.rows.map(r => [r.sessionId, r.status]) },
    { complete: false, stale: true, rows: [['session-Previous', 'unreachable']] });
});
