// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { paths } from '@spider/db-core';
import { expect, test, vi } from 'vitest';
import type { AppClient, AppPaneInspection, CoreId, HcClient, HcEvent, HcRunRequest, OwnerPlacement, TerminalAddress, TerminalSummary } from '../../../herdr/src/contracts.js';
import type { PaneTarget, RemotePaneRequest, RemotePaneReply } from '../../../herdr/src/panes/types.js';
import { parseHerdrConfig } from '../../../herdr/src/config.js';
import { parsePaneTarget } from '../../../herdr/src/panes/codec.js';
import { HerdrError } from '../../../herdr/src/client/parse.js';
import { createPaneRuntime } from '../herdr/pane-runtime.js';

const boundary = vi.hoisted(() => ({
  app: null as unknown as AppClient & AppPaneInspection,
  remote: null as unknown as (request: RemotePaneRequest) => Promise<RemotePaneReply>,
  facts: null as unknown as (target: PaneTarget) => Promise<import('../../../herdr/src/panes/types.js').PaneTerminalFacts>,
}));
vi.mock('../../../herdr/src/client/app.js', () => ({ createAppClient: () => boundary.app }));
vi.mock('../../../herdr/src/client/liveness.js', () => ({ isCoreAvailable: async () => true }));
vi.mock('../../../herdr/src/client/argv-client.js', () => ({ createArgvClient: () => ({ exec: async () => { throw new Error('Unexpected argv request'); } }) }));
vi.mock('../../../herdr/src/client/hc.js', () => ({ invokeCli: async (_binary: string, args: readonly string[]) => {
  if (args[0] !== 'machine' || args[1] !== 'ls') throw new Error('Unexpected core CLI request');
  return { machines: [{ name: 'box-1.invalid', id: 'remote-core', state: 'connected' }] };
} }));
vi.mock('../../../herdr/src/panes/hc.js', () => ({ readPaneTerminal: (target: PaneTarget) => boundary.facts(target) }));
vi.mock('../herdr/pane-transport.js', () => ({ createPaneRemoteRequest: () => async (_machine: unknown, request: RemotePaneRequest) => boundary.remote(request) }));
vi.mock('../../../roam/src/relocate/move-presentation-client.js', () => ({ requestMovePresentation: async () => [] }));

test('registered remote parent stays unopened until its own click', async ({ onTestFinished }) => {
  const base = join(paths.scratch('worktree', process.cwd()), 'runtime-local');
  await mkdir(base, { recursive: true });
  const root = await mkdtemp(join(base, 'case-'));
  let cleanup: (() => Promise<void>) | undefined;
  onTestFinished(async () => { await cleanup?.(); await rm(root, { recursive: true, force: true }); });
  const localCore = 'local-core' as CoreId;
  const source = parsePaneTarget({ coreId: 'remote-core', terminalId: 'parent', address: 'remote-core/parent', createdMs: 42, identityLabels: { 'spider.session': 'session-1' }, alias: 'box-1.invalid', machineId: null, kind: 'session', sessionId: 'session-1', generation: 'gen-1', homeEpoch: 1, runId: null, consoleId: null, name: 'Parent', cwd: '/home/example' });
  const viewer = parsePaneTarget({ ...source, terminalId: 'viewer', address: 'remote-core/viewer', createdMs: 43, identityLabels: { 'spider.view-generation': 'gen-1' }, kind: 'subagent', homeEpoch: null, runId: 'run-1', name: 'Researcher' });
  const owner = { sessionId: 'session-1', generation: 'gen-1', terminal: { coreId: 'remote-core', terminalId: 'parent', address: 'remote-core/parent', socket: '/fixture/core.sock', sessionNamespace: 'fixture' }, cwd: '/home/example', sessionFile: null, name: 'Parent' };
  const row = { sessionId: 'session-1', generation: 'gen-1', target: source, owner, name: 'Parent', status: 'working', updatedAt: 1, machineKey: 'remote-core', unavailableReason: null, children: [{ runId: 'run-1', name: 'Researcher', status: 'running' }], consoles: [] };
  const initial = { space: 'space-1', tab: 'tab-original', pane: 'pane-original' } as OwnerPlacement;
  const spaces = [{ id: initial.space, name: 'Work', machine: null, tabs: [{ id: initial.tab, name: 'Original' }] }];
  const placement = new Map<TerminalAddress, OwnerPlacement>();
  const terminal = (address: TerminalAddress, labels: Readonly<Record<string, string>> = {}): TerminalSummary => ({ address, parent: null, labels, state: 'live', status: null, exitCode: null, reason: null, signal: null, finishedAt: null, cols: 120, rows: 40 });
  const terminals = new Map<TerminalAddress, TerminalSummary>();
  const original = 'original-terminal' as TerminalAddress;
  terminals.set(original, terminal(original)); placement.set(original, initial);
  let focused = initial, serial = 0;
  const commands: { name: string; args: Readonly<Record<string, unknown>> }[] = [];
  boundary.app = {
    async listSpaces() { return structuredClone(spaces); },
    async focusedPane() { return focused; },
    async selectedSpace() { return initial.space; },
    async ownerPlacement(address: TerminalAddress) { const result = placement.get(address); if (!result) throw new HerdrError('owner-unplaced', 'No pane'); return result; },
    async tabPanes(target: Pick<OwnerPlacement, 'space' | 'tab'>) { return [...placement].filter(([, p]) => p.space === target.space && p.tab === target.tab).map(([address, p]) => ({ terminal: address, pane: p.pane })); },
    async tabTerminals(target: Pick<OwnerPlacement, 'space' | 'tab'>) { return (await this.tabPanes(target)).map(p => p.terminal); },
    async tabIndex(target: Pick<OwnerPlacement, 'space' | 'tab'>) { return spaces[0].tabs.findIndex(tab => tab.id === target.tab) + 1; },
    async awaitPane(address: TerminalAddress, target: OwnerPlacement) {
      const labels = terminals.get(address)?.labels;
      if (labels?.['herdr.space'] !== target.space || labels['herdr.tab'] !== target.tab) throw new Error('Placement labels missing');
      const next = { ...target, pane: `pane-${address}` as OwnerPlacement['pane'] }; placement.set(address, next); return next.pane;
    },
    async command(name: string, args: Readonly<Record<string, unknown>>) {
      commands.push({ name, args });
      if (name === 'tab.new') {
        const tab = `tab-new-${spaces[0].tabs.length}` as OwnerPlacement['tab'], pane = `placeholder-${tab}` as OwnerPlacement['pane'];
        spaces[0].tabs.push({ id: tab, name: String(args.name) }); focused = { space: initial.space, tab, pane }; return focused;
      }
      if (name === 'pane.focus') { focused = args.terminal ? placement.get(args.terminal as TerminalAddress)! : [...placement.values()].find(p => p.pane === args.pane)!; return {}; }
      if (name === 'terminal.park') { placement.delete(args.terminal as TerminalAddress); return {}; }
      if (name === 'pane.close') return {};
      throw new Error(`Unexpected app command ${name}`);
    },
  };
  const hc = {
    identity: async () => ({ coreId: localCore, socket: '/fixture/local.sock', sessionNamespace: 'fixture' }),
    run: async (request: HcRunRequest) => { const address = `proxy-${++serial}` as TerminalAddress; terminals.set(address, terminal(address, request.labels)); return { address, coreId: localCore }; },
    get: async (address: TerminalAddress) => { const result = terminals.get(address); if (!result) throw new HerdrError('not_found', 'No terminal'); return result; },
    setLabels: async (address: TerminalAddress, labels: Readonly<Record<string, string | null>>) => {
      const current = terminals.get(address); if (!current) throw new Error('Missing terminal');
      const next = { ...current.labels }; for (const [key, value] of Object.entries(labels)) { if (value === null) delete next[key]; else next[key] = value; }
      terminals.set(address, { ...current, labels: next });
      if (labels['herdr.space'] && labels['herdr.tab'] === null) {
        const tab = 'parent-tab' as OwnerPlacement['tab']; spaces[0].tabs.push({ id: tab, name: 'Parent' });
        placement.set(address, { space: initial.space, tab, pane: `pane-${address}` as OwnerPlacement['pane'] });
      }
    },
    kill: async (address: TerminalAddress) => { terminals.delete(address); placement.delete(address); },
    rm: async (address: TerminalAddress) => { terminals.delete(address); placement.delete(address); },
    events: () => ({ ready: Promise.resolve(), lookup: async (address: TerminalAddress) => terminals.get(address) ?? null,
      subscribe: (listener: (event: HcEvent) => void) => { queueMicrotask(() => listener({ type: 'snapshot', seq: 1, terminals: [...terminals.values()] })); return () => {}; }, dispose: async () => {} }),
  } as unknown as HcClient;
  boundary.facts = async (target: PaneTarget) => {
    const expected = target.terminalId === source.terminalId ? source : viewer;
    if (target.address !== expected.address || target.createdMs !== expected.createdMs) throw new Error('Unexpected target');
    return { terminal: terminal(target.address, expected.identityLabels), createdMs: expected.createdMs, currentCwd: expected.cwd, title: expected.name ?? '', app: null, status: null, identityLabels: expected.identityLabels };
  };
  boundary.remote = async (request: RemotePaneRequest) => {
    if (request.op === 'list') return { version: 1, op: 'list', page: { version: 1, rows: [row] as never, next: null, complete: true } };
    if (request.op === 'launch-viewer') return { version: 1, op: 'launch-viewer', target: viewer };
    if (request.op === 'stop-viewer') return { version: 1, op: 'stop-viewer', outcome: { status: 'complete', reason: 'stopped', presentation: null } };
    throw new Error(`Unexpected source operation ${request.op}`);
  };
  const config = parseHerdrConfig({ mode: 'full', app: { binary: '/fixture/app', home: join(root, 'app') }, core: { binary: '/fixture/hc', config: join(root, 'core.toml') }, globalRoot: root, agentDirectory: join(root, 'agent'), shellRc: join(root, 'shellrc'), paneSource: false, machines: [{ name: 'box-1.invalid', paneSource: true, nodePath: '/fixture/node', runtime: { directory: '/fixture', commands: {} } }], spaces: [] });
  const runtime = createPaneRuntime({ config, hc, packageRoot: root, env: {}, endpointBytes: Buffer.from('fixture') });
  cleanup = () => runtime.dispose();
  const service = runtime.createService();
  cleanup = async () => { await service.stop(); await runtime.dispose(); };
  await service.reconcile();
  expect((await runtime.store.read()).presentations).toMatchObject([{ role: 'agent', proxy: null, slot: null, launch: 'none' }]);
  const child = await service.request({ version: 1, op: 'open-auxiliary', operationId: 'open-child', sessionId: 'session-1' as never, generation: 'gen-1' as never, view: { kind: 'subagent', runId: 'run-1' as never } });
  expect(child).toMatchObject({ outcome: { status: 'complete', presentation: { role: 'subagent', slot: { space: 'space-1', tab: 'tab-new-1' } } } });
  expect(commands.filter(command => command.name === 'tab.new')).toEqual([{ name: 'tab.new', args: { space: 'space-1', mod: 'pane', name: 'Researcher' } }]);
  expect(placement.get(original)).toEqual(initial);
  expect((await runtime.store.read()).presentations.find(p => p.role === 'agent')).toMatchObject({ proxy: null, slot: null, launch: 'none' });
  const parent = await service.request({ version: 1, op: 'open-existing', operationId: 'open-parent', sessionId: 'session-1' as never, generation: 'gen-1' as never, slot: null });
  expect(parent).toMatchObject({ outcome: { status: 'complete', presentation: { role: 'agent', slot: { space: 'space-1', tab: 'parent-tab' } } } });
  expect(placement.get(original)).toEqual(initial);
});
