// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { afterEach, expect, test, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { openDb, paths } from '@spider/db-core';
import { buildViteFixture } from '../../../../scripts/test-fixture-build.js';
import { claimFeedWriter, observeFeedWriter } from '../../../herdr/src/feed/writer.js';
import { readPaneBinding } from '../../../herdr/src/panes/store.js';
import { parseFeed } from '../../../herdr/assets/shared/feed.js';
import { createProductionRoamPresentationPorts, type RoamPresentationPorts } from '../herdr/roam-presentations.js';
import * as paneSocket from '../../../herdr/src/panes/socket.js';
import { createPaneRuntime, type PaneRuntime } from '../herdr/pane-runtime.js';
import { handleRemotePaneRequest } from '../herdr/pane-endpoint.js';
import { capturePaneHandoff } from '../herdr/pane-handoff.js';
import { HerdrError } from '../../../herdr/src/client/parse.js';
import { parseHerdrConfig } from '../../../herdr/src/config.js';
import { parsePanePresentation, parsePaneServiceReply, parsePaneTarget } from '../../../herdr/src/panes/codec.js';
import { hash, readPrivateJson, writePrivateJson } from '../../../herdr/src/sessions/registry.js';
import { processStartTime } from '../../../subagents/src/process-identity.js';
import type { HerdrConfig, HcClient, SessionFeed, TerminalSummary } from '../../../herdr/src/contracts.js';
import type { PresentedAuxiliaryOptions, PresentedAuxiliaryPanes } from '../../../herdr/src/panes/auxiliary.js';
import type { PaneAgentRow, PanePresentation, PaneTerminalFacts } from '../../../herdr/src/panes/types.js';
import { createRoamPlacement, createRoamPresentationOperations, rememberRoamSlot } from '../../../herdr/src/roam-placement.js';
import { serveV0Control } from '../../../roam/src/relocate/service.js';
import type { RelocateId } from '../../../roam/src/relocate/types.js';
import { requestMovePresentation, type ConfirmedMoveArrival } from '../../../roam/src/relocate/move-presentation-client.js';
import * as movePresentationClient from '../../../roam/src/relocate/move-presentation-client.js';
import * as moveProgressClient from '../../../roam/src/relocate/move-progress-client.js';
import { requestV0Read } from '../../../roam/src/relocate/control-socket.js';
import type { MoveProgress } from '../../../herdr/assets/shared/feed.js';
import { readMovePresentationReceipt } from '../herdr/pane-move-receipts.js';
const boundary = vi.hoisted(() => ({ client: null as HcClient | null, title: 'Example', facts: vi.fn(), app: {} as Record<string, unknown>, rows: [] as PaneAgentRow[], localComplete: true, remote: vi.fn(), auxiliary: null as PresentedAuxiliaryOptions | null, auxiliaryActor: null as PresentedAuxiliaryPanes | null, terminals: new Map<string, TerminalSummary>(), layout: () => ({ spaces: [] } as unknown) }));
vi.mock('../../../herdr/src/client/hc.js', () => ({ createHcClient: () => boundary.client, invokeCli: vi.fn(async (_binary, args) => {
  if (args[0] === 'machine') return { machines: [{ name: 'box-1.invalid', aliases: [], id: 'core-remote', machine_id: 'machine-1', state: 'connected' }, { name: 'box-2.invalid', aliases: [], id: 'core-second', machine_id: 'machine-2', state: 'connected' }] };
  if (args[0] === 'read') return { text: 'Ready', how: 'screen', complete: true };
  if (args[0] === 'get') {
    const address = String(args[1]), terminal = boundary.terminals.get(address.split('/').at(-1)!);
    const target = boundary.rows.find(row => row.target?.address === address)?.target;
    return { address, parent: terminal?.parent ?? null, state: terminal?.state ?? 'live', labels: terminal?.labels ?? target?.identityLabels ?? {}, status: null, exit_code: null, reason: null, signal: null, finished_ms: null, created_ms: 17, title: boundary.title, cols: 80, rows: 24 };
  }
  throw new Error('Unexpected CLI call');
}) }));
vi.mock('../../../herdr/src/client/argv-client.js', () => ({ createArgvClient: () => ({ exec: async () => { throw new Error('Unexpected process execution'); } }) }));
vi.mock('../../../herdr/src/client/app.js', () => ({ createAppClient: () => boundary.app }));
vi.mock('../../../herdr/src/client/cli-transport.js', () => ({ invokeCli: vi.fn(async (_binary, args) => args[0] === 'commands' ? [] : boundary.layout()) }));
vi.mock('../../../herdr/src/panes/hc.js', () => ({ readPaneTerminal: (...args: unknown[]) => boundary.facts(...args) }));
vi.mock('../../../herdr/src/client/liveness.js', () => ({ isCoreAvailable: async () => true }));
vi.mock('../herdr/bin/pane-endpoint.js', () => ({ createProductionPaneEndpointPorts: () => ({}) }));
vi.mock('../herdr/pane-endpoint.js', () => ({ handleRemotePaneRequest: vi.fn(async () => ({ version: 1, op: 'list', page: { version: 1, rows: boundary.rows.filter(row => row.target?.coreId === 'core-local'), complete: boundary.localComplete, next: null } })) }));
vi.mock('../herdr/pane-transport.js', () => ({ createPaneRemoteRequest: () => boundary.remote }));
vi.mock('../../../herdr/src/panes/auxiliary.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../../herdr/src/panes/auxiliary.js')>();
  return { ...actual, createPresentedAuxiliaryPanes: (options: PresentedAuxiliaryOptions) => { boundary.auxiliary = options; return boundary.auxiliaryActor = actual.createPresentedAuxiliaryPanes(options); } };
});
const productionPorts: RoamPresentationPorts[] = [];
const resources: { root: string; runtime: PaneRuntime }[] = [];
const hubSockets: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of hubSockets.splice(0)) await close(); for (const ports of productionPorts.splice(0)) await ports.dispose(); for (const { root, runtime } of resources.splice(0)) { await runtime.dispose(); await rm(root, { recursive: true, force: true }); } vi.restoreAllMocks(); vi.clearAllMocks(); });
async function fixture(spaces: HerdrConfig['spaces'] = []) {
  const base = join(paths.scratch('worktree', process.cwd()), 'pane-runtime-state'); await mkdir(base, { recursive: true }); const root = await mkdtemp(join(base, 'f-'));
  boundary.title = 'Example'; boundary.rows = []; boundary.localComplete = true; boundary.terminals.clear(); boundary.app = {}; boundary.layout = () => ({ spaces: [] }); boundary.remote.mockImplementation(async (_machine, request) => {
    if (request.op !== 'list') throw new Error('Unexpected remote effect');
    return { version: 1, op: 'list', page: { version: 1, rows: boundary.rows.filter(row => row.target?.coreId === _machine.coreId), complete: true, next: null } };
  });
  const config = parseHerdrConfig({ mode: 'full', app: { binary: '/owned/app', home: join(root, 'app') }, core: { binary: '/owned/hc', config: join(root, 'core.toml') }, globalRoot: root, agentDirectory: join(root, 'agent'), shellRc: join(root, 'shellrc'),
    machines: ['box-1.invalid', 'box-2.invalid'].map(name => ({ name, paneSource: true, nodePath: '/usr/bin/node', runtime: { directory: '/home/example/runtime', commands: {} } })), spaces });
  const hc = { identity: async () => ({ coreId: 'core-local', socket: '/owned/core.sock', sessionNamespace: 'fixture' }),
    machines: async () => [{ id: 'core-remote', name: 'box-1.invalid', aliases: ['build-box.invalid'], state: 'connected' }],
    get: vi.fn(async address => boundary.terminals.get(String(address).split('/').at(-1)!) ?? { address, state: 'live' }),
    run: vi.fn(async request => { const address = 'proxy-1'; boundary.terminals.set(address, { address: address as never, state: 'live', labels: request.labels, parent: null, status: null, exitCode: null, reason: null, signal: null, finishedAt: null, cols: 80, rows: 24 }); return { address, coreId: 'core-local' }; }),
    events: () => ({ ready: Promise.resolve(), subscribe: (listener: Parameters<ReturnType<HcClient['events']>['subscribe']>[0]) => { listener({ type: 'snapshot', seq: 1, terminals: [...boundary.terminals.values()] }); return () => {}; }, dispose() {} }),
    kill: vi.fn(async address => { const terminal = boundary.terminals.get(String(address)); if (terminal) terminal.state = 'finished'; }),
    rm: vi.fn(async address => { boundary.terminals.delete(String(address)); }), dispose: async () => {}, setLabels: vi.fn(async (address, labels) => {
      const key = String(address).split('/').at(-1)!;
      if (!boundary.terminals.has(key)) throw new HerdrError('not_found', 'Terminal is missing');
      updateTerminalLabels(key, labels);
    }) } as unknown as HcClient;
  boundary.client = hc;
  boundary.facts.mockImplementation(async target => facts({ target, id: target.terminalId } as PanePresentation));
  const input = { config, hc, env: {}, packageRoot: process.cwd(), endpointBytes: Buffer.from('synthetic endpoint') };
  const runtime = createPaneRuntime(input), resource = { root, runtime };
  resources.push(resource); return { root, runtime, hc, config, restart: async () => { await resource.runtime.dispose(); resource.runtime = createPaneRuntime(input); return resource.runtime; } };
}
function presentation(id: string, visibility: PanePresentation['visibility'] = 'visible'): PanePresentation {
  return parsePanePresentation({ id, revision: 1, mode: 'proxy', role: 'shell', target: { coreId: 'core-remote', terminalId: id, address: `core-remote/${id}`, createdMs: 17, identityLabels: { 'spider.pane-operation': id }, alias: 'box-1.invalid', machineId: 'machine-1', kind: 'terminal', sessionId: null, generation: null, homeEpoch: null, runId: null, consoleId: null, name: id, cwd: '/home/example' }, proxy: null, slot: null, visibility, launch: 'none', closeOperationId: null, conversion: null });
}
function facts(p: { id: string; target: PanePresentation['target'] }): PaneTerminalFacts {
  return { terminal: { address: p.target.address, state: 'live', labels: p.target.identityLabels, parent: null, status: null, exitCode: null, reason: null, signal: null, finishedAt: null, cols: 80, rows: 24 }, createdMs: 17, identityLabels: p.target.identityLabels, currentCwd: '/home/example', title: p.id, app: null, status: null };
}
function updateTerminalLabels(address: string, labels: Readonly<Record<string, string | null>>) {
  const terminal = boundary.terminals.get(address); if (!terminal) return;
  const next = { ...terminal.labels };
  for (const [key, value] of Object.entries(labels)) { if (value === null) delete next[key]; else next[key] = value; }
  terminal.labels = next;
}
function installPlacementApp(options: { missingTab?: boolean; startsInDestination?: boolean; onListing?: () => void } = {}) {
  const remembered = { space: 'work', tab: 'remembered' } as const;
  const originalFocus = options.startsInDestination ? { ...remembered, pane: 'work-anchor' } : { space: 'local', tab: 'current', pane: 'local-anchor' };
  let focused = { ...originalFocus };
  const spaces = [{ id: 'work', name: 'Work', machine: null, tabs: options.missingTab ? [] : [{ id: 'remembered', name: 'Remembered' }] },
    { id: 'local', name: 'Local', machine: null, tabs: [{ id: 'current', name: 'Current' }] }];
  const placements = new Map<string, { space: string; tab: string; pane: string }>([['local-shell', { space: 'local', tab: 'current', pane: 'local-anchor' }]]);
  if (!options.missingTab) placements.set('work-shell', { ...remembered, pane: 'work-anchor' });
  const mods = new Map<string, { space: string; tab: string; pane: string }>();
  const adopted: { space: string; tab: string; pane: string }[] = [];
  const pending: (() => void)[] = [];
  let next = 0, allowAdoption = true;
  let onBlocked: () => void = () => {};
  // Herdr App v0.1.18 src/window.rs:2417-2520, :4252-4287, :5577-5588.
  // The first listing starts adoption. A later turn applies it after checking the Core labels again.
  const ls = () => {
    options.onListing?.();
    for (const apply of pending.splice(0)) apply();
    for (const [address, row] of boundary.terminals) {
      const spaceId = row.labels['herdr.space'], tabId = row.labels['herdr.tab'];
      if (address.includes('/') || row.state !== 'live' || !spaceId || placements.has(address)) continue;
      if (!allowAdoption) { onBlocked(); continue; }
      pending.push(() => {
        const current = boundary.terminals.get(address);
        if (placements.has(address) || current?.state !== 'live' || current.labels['herdr.space'] !== spaceId || current.labels['herdr.tab'] !== tabId) return;
        let space = spaces.find(space => tabId && space.tabs.some(tab => tab.id === tabId)) ?? spaces.find(space => space.id === spaceId);
        if (!space) { space = { id: spaceId, name: '', machine: null, tabs: [] }; spaces.push(space); }
        const id = tabId || `adopted-tab-${++next}`;
        if (!space.tabs.some(tab => tab.id === id)) space.tabs.push({ id, name: '' });
        const placement = { space: space.id, tab: id, pane: `pane-${address}` };
        placements.set(address, placement); adopted.push(placement);
      });
    }
    return { spaces: spaces.map(space => ({ ...space, active: space.id === focused.space, tabs: space.tabs.map(tab => ({ ...tab, active: tab.id === focused.tab,
      settled: false, terminals: [...placements].filter(([, p]) => p.space === space.id && p.tab === tab.id).map(([terminal, p]) =>
        ({ terminal, pane: p.pane, status: 'idle', app: null, name: null, sub_agents: [] })),
    })) })), recent: [] };
  };
  const command = vi.fn(async (name: string, args: { pane?: string; space?: string; terminal?: string; mod?: string }) => {
    // Real mod allocations remain invisible as panes in ls. Keep the legacy commands
    // here so a reintroduction fails on the layout/command assertions, not a missing fake.
    if (name === 'pane.split' || name === 'tab.new') {
      const anchor = [...placements.values()].find(p => p.pane === args.pane);
      const space = spaces.find(space => space.id === (args.space ?? anchor?.space));
      if (!space || !args.mod) throw new Error('Unrecognized mod allocation');
      const tab = anchor?.tab ?? `waiting-tab-${++next}`;
      if (!anchor) space.tabs.push({ id: tab, name: 'Waiting' });
      const pane = `waiting-pane-${++next}`;
      focused = { space: space.id, tab, pane }; mods.set(pane, focused); return focused;
    }
    if (name === 'pane.focus') {
      const found = [...placements.values(), ...mods.values()].find(p => p.pane === args.pane);
      if (!found) throw new Error('Unrecognized pane focus');
      focused = found;
    } else if (name === 'terminal.keep') {
      // window.rs:2863-2888, :2931-2968. Return pending before changing the layout or focus.
      const placement = { ...focused, pane: `pane-${args.terminal}` };
      pending.push(() => { placements.set(args.terminal!, placement); focused = placement; });
      return { pending: true, terminal: args.terminal, tab: placement.tab, pane: placement.pane };
    } else if (name === 'pane.close') {
      const closed = mods.get(args.pane!);
      if (!closed) throw new Error('Unrecognized mod pane');
      mods.delete(closed.pane);
      const space = spaces.find(space => space.id === closed.space)!;
      if (![...placements.values(), ...mods.values()].some(p => p.tab === closed.tab)) {
        space.tabs = space.tabs.filter(tab => tab.id !== closed.tab);
      }
    } else throw new Error(`Unexpected app command ${name}`);
    return {};
  });
  boundary.layout = ls;
  Object.assign(boundary.app, {
    listSpaces: async () => ls().spaces, focusedPane: async () => focused,
    selectedSpace: async () => focused.space,
    ownerPlacement: async (terminal: string) => {
      const placement = ls().spaces.flatMap(space => space.tabs.flatMap(tab => tab.terminals.filter(row => row.terminal === terminal).map(row => ({ space: space.id, tab: tab.id, pane: row.pane }))));
      if (placement.length !== 1) throw new HerdrError('owner-unplaced', 'Not placed');
      return placement[0];
    }, command,
  });
  return { command, remembered, originalFocus, adopted, ls,
    focusedPane: () => focused, observedDisplay: (address: string) => placements.get(address) ?? null,
    waitingTab: () => [...mods.values()][0]?.tab ?? null,
    closeView: (address: string) => { placements.delete(address); updateTerminalLabels(address, { 'herdr.space': null, 'herdr.tab': null }); },
    setAdoption: (allowed: boolean, blocked: () => void = () => {}) => { allowAdoption = allowed; onBlocked = blocked; },
  };
}
function sessionRow(generation = 'gen-1'): Extract<PaneAgentRow, { unavailableReason: null }> {
  const target = { ...presentation('execution').target, kind: 'session' as const, sessionId: 'session-1' as never, generation: generation as never, homeEpoch: 0, name: 'Builder' };
  return { sessionId: 'session-1' as never, generation: generation as never, target, name: 'Builder', status: 'working', updatedAt: 1, machineKey: 'core-remote', unavailableReason: null, children: [], consoles: [],
    owner: { sessionId: 'session-1' as never, generation: generation as never, terminal: { coreId: 'core-remote' as never, terminalId: 'execution' as never, address: 'core-remote/execution' as never, socket: '/owned/remote.sock', sessionNamespace: 'fixture' }, cwd: '/home/example', sessionFile: null, name: 'Builder' } };
}
function nativeAgent() {
  const target = parsePaneTarget({ ...sessionRow().target, coreId: 'core-local', address: 'core-local/execution', alias: null, machineId: null });
  return parsePanePresentation({ ...presentation('native-agent'), mode: 'native', role: 'agent', target, launch: 'acknowledged' });
}
async function recordExitedWriter(root: string, target: PanePresentation['target']) {
  // Use a real process that has already exited, not a mock liveness response.
  const pid = Number(execFileSync(process.execPath, ['-p', 'process.pid'], { encoding: 'utf8' }));
  await writePrivateJson(join(root, 'herdr', 'feed-writers', `${target.sessionId}.json`), { pid, startIdentity: 'exited-writer', generation: target.generation });
}

test.each(['live shell', 'finished terminal', 'missing terminal'] as const)('an exited agent retires its native presentation with a %s', async exit => {
  const { root, runtime, hc } = await fixture();
  const p = nativeAgent(), { target } = p;
  const live = facts(p);
  boundary.localComplete = exit === 'live shell';
  if (exit === 'live shell') {
    await recordExitedWriter(root, target);
  } else if (exit === 'finished terminal') {
    const terminal: TerminalSummary = { ...live.terminal, state: 'finished', exitCode: 0, reason: 'exited', finishedAt: 20 };
    boundary.facts.mockResolvedValue({ ...live, terminal });
    boundary.terminals.set(target.terminalId, terminal);
  } else {
    const missing = new HerdrError('not_found', 'Terminal is missing');
    boundary.facts.mockRejectedValue(missing);
    vi.mocked(hc.get).mockRejectedValue(missing);
  }
  const slot = { session: p.target.sessionId!, space: 's1' as never, tab: 'tb1' as never };
  await runtime.store.update(state => ({ ...state, presentations: [p], slots: [slot], choices: [{ ...slot, revision: 1 }] }));
  const service = runtime.createService();
  await service.reconcile();
  expect(await service.request({ version: 1, op: 'snapshot', operationId: 'after-agent-exit' })).toMatchObject({ kind: 'snapshot', presentations: [], rows: [] });
  expect(await runtime.store.read()).toMatchObject({ presentations: [], slots: [], choices: [] });
  expect(await readPrivateJson(join(root, 'herdr', 'panes', 'move-slot-holds.json'))).toBeNull();
  expect(hc.kill).not.toHaveBeenCalled();
  expect(hc.rm).not.toHaveBeenCalled();
});

test('quit before the final feed retires the native agent without removing its live shell', async () => {
  const { root, runtime, hc } = await fixture();
  const native = nativeAgent();
  const sessionId = native.target.sessionId!;
  const terminal = { ...await hc.identity(), terminalId: native.target.terminalId, address: native.target.address };
  // Run the writer in another process so the real liveness probe can observe its exit.
  // Fake only the writer's Herdr Core boundary. It uses real session IPC and feed files.
  const fakeCore = '\0quit-writer-core';
  await buildViteFixture({ configFile: false, logLevel: 'silent', ssr: { noExternal: /^@spider\// },
    plugins: [{ name: 'quit-writer-core', enforce: 'pre',
      resolveId: (id, importer) => id === '@spider/herdr/client/hc' && importer && /\/host\/src\/herdr\/(?:mount|ports)\.ts$/.test(importer) ? fakeCore : undefined,
      load: id => id === fakeCore ? `
        const terminal = ${JSON.stringify(terminal)};
        export function createHcClient() { return {
          identity: async () => terminal, caller: async () => terminal, machines: async () => [],
          events: () => ({ ready: Promise.resolve(), subscribe(listener) { listener({ type: 'snapshot', seq: 1, terminals: [] }); return () => {}; }, dispose() {} }),
          onMachineAvailable: () => () => {}, dispose() {},
        }; }
        export async function invokeCli(_binary, argv) {
          if (argv.join(' ') !== 'server status --json') throw new Error('Unexpected fixture CLI call: ' + argv);
          return { pid: process.pid };
        }
      ` : undefined }],
    build: { ssr: fileURLToPath(new URL('./herdr-quit-writer-child.testutil.ts', import.meta.url)), outDir: root, emptyOutDir: false,
      rollupOptions: { output: { entryFileNames: 'quit-writer.mjs' } } },
  });
  const { stdout } = await promisify(execFile)(process.execPath, [join(root, 'quit-writer.mjs'), root, sessionId], {
    env: { ...process.env, SPIDER_GLOBAL_ROOT: root, PI_CODING_AGENT_DIR: join(root, 'agent'), HC_TERMINAL_ID: terminal.terminalId }, timeout: 15_000,
  });
  const { pid, startIdentity, generation } = JSON.parse(stdout) as { pid: number; startIdentity: string; generation: string };
  const feedRoot = join(root, 'herdr');
  const feed = parseFeed(await readFile(join(feedRoot, 'sessions', sessionId, 'session.json'), 'utf8'));
  expect(feed).toMatchObject({ lifecycle: 'live', generation });
  const p = parsePanePresentation({ ...native, target: { ...native.target, generation } });
  boundary.localComplete = false;
  boundary.terminals.set(p.target.terminalId, facts(p).terminal);
  await runtime.store.update(state => ({ ...state, presentations: [p] }));
  const service = runtime.createService();
  await service.reconcile();

  expect.soft(await observeFeedWriter(feedRoot, sessionId)).toEqual({ kind: 'dead', pid, startIdentity, generation });
  expect(await service.request({ version: 1, op: 'snapshot', operationId: 'after-interrupted-quit' })).toMatchObject({ kind: 'snapshot', presentations: [], rows: [] });
  expect(hc.kill).not.toHaveBeenCalled();
  expect(hc.rm).not.toHaveBeenCalled();
});

test.each(['live writer', 'different writer generation', 'unavailable terminal'] as const)('an inventory gap retains a native agent with a %s', async evidence => {
  const { root, runtime, hc } = await fixture();
  const p = nativeAgent();
  boundary.localComplete = false;
  if (evidence === 'unavailable terminal') {
    const unavailable = new HerdrError('unreachable', 'Source unavailable');
    boundary.facts.mockRejectedValue(unavailable);
    vi.mocked(hc.get).mockRejectedValue(unavailable);
  } else if (evidence === 'live writer') {
    await writePrivateJson(join(root, 'herdr', 'feed-writers', `${p.target.sessionId}.json`), { pid: process.pid, startIdentity: processStartTime(process.pid), generation: p.target.generation });
  } else {
    await recordExitedWriter(root, { ...p.target, generation: 'previous-generation' as never });
  }
  await runtime.store.update(state => ({ ...state, presentations: [p] }));
  await runtime.createService().reconcile();
  expect((await runtime.store.read()).presentations).toEqual([p]);
});

test.each(['replaced', 'unknown writer replaced', 'other session', 'other generation', 'other terminal', 'other core incarnation', 'handoff', 'live', 'missing', 'moving home', 'pane handoff'] as const)(
  'reconciles an old agent on a live terminal with %s evidence', async evidence => {
    const { root, runtime, hc } = await fixture();
    const app = installPlacementApp(), native = nativeAgent();
    const p = parsePanePresentation({ ...native, slot: app.originalFocus, target: { ...native.target,
      terminalId: 'local-shell', address: 'core-local/local-shell', identityLabels: { 'spider.session': 'session-1' } } });
    const other = parsePanePresentation({ ...p, id: 'other-agent', target: { ...p.target, sessionId: 'session-2', generation: 'gen-2',
      identityLabels: { 'spider.session': 'session-2' } } });
    const terminal = facts(other).terminal, beforeTerminal = structuredClone(terminal);
    boundary.terminals.set(p.target.terminalId, terminal);
    boundary.facts.mockResolvedValue(facts(other));
    boundary.localComplete = false;

    const feedRoot = join(root, 'herdr'), panesRoot = join(feedRoot, 'panes');
    const { sessionId, generation, terminalId, address } = p.target;
    const owner = { sessionId: sessionId!, generation: generation!, terminal: { ...await hc.identity(), terminalId, address },
      cwd: root, sessionFile: null, name: null };
    await claimFeedWriter(feedRoot, owner);
    if (evidence !== 'missing') {
      const feedOwner = { ...owner,
        sessionId: evidence === 'other session' ? other.target.sessionId! : owner.sessionId,
        generation: evidence === 'other generation' ? other.target.generation! : owner.generation,
        terminal: evidence === 'other terminal' ? { ...owner.terminal, terminalId: native.target.terminalId, address: native.target.address }
          : evidence === 'other core incarnation' ? { ...owner.terminal, socket: join(root, 'different.sock') } : owner.terminal };
      const feed: SessionFeed = { version: 2, sessionId: feedOwner.sessionId, generation: feedOwner.generation, owner: feedOwner, revision: 2, updatedAt: 1,
        ...(evidence === 'live' ? { lifecycle: 'live' } : { lifecycle: 'closed', closeReason: evidence === 'handoff' ? 'handoff' : 'replaced' }),
        placement: null, status: { native: null, effective: null, message: null },
        runs: { rows: [], total: 0, truncated: false }, ledger: { ready: true, active: 0, paused: 0, ended: 0, due: 0, review: 0, total: 0, staleReport: false, rows: [], truncated: false }, triggers: [],
        pace: { scope: 'shared', used: null, budget: null, projected: null, remaining: null, periodStart: null, periodEnd: null, updatedAt: null, unavailableReason: null },
        approvals: [], notifications: [], ipc: null, errors: [] };
      expect(parseFeed(JSON.stringify(feed))).not.toBeNull();
      await writePrivateJson(join(feedRoot, 'sessions', owner.sessionId, 'session.json'), feed);
    }
    if (evidence === 'moving home') {
      const db = openDb(join(root, 'spider.db'));
      try {
        db.exec('CREATE TABLE session_homes (session_id TEXT PRIMARY KEY, state TEXT)');
        db.prepare("INSERT INTO session_homes VALUES (?, 'moving')").run(owner.sessionId);
      } finally { db.close(); }
    }
    if (evidence === 'pane handoff') await capturePaneHandoff(panesRoot, p, null, false);
    const slots = [p, other].map(item => ({ session: item.target.sessionId!, space: item.slot!.space, tab: item.slot!.tab }));
    await runtime.store.update(state => ({ ...state, presentations: [p, other], slots }));
    if (evidence === 'unknown writer replaced') await rm(join(feedRoot, 'feed-writers', `${owner.sessionId}.json`));
    expect(await observeFeedWriter(feedRoot, owner.sessionId)).toMatchObject(evidence === 'unknown writer replaced' ? { kind: 'unknown' } : { kind: 'alive', generation: owner.generation });

    await runtime.createService().reconcile();

    expect(hc.kill).not.toHaveBeenCalled();
    expect(hc.rm).not.toHaveBeenCalled();
    expect(hc.run).not.toHaveBeenCalled();
    expect(hc.setLabels).not.toHaveBeenCalled();
    expect(app.command).not.toHaveBeenCalled();
    expect(vi.mocked(handleRemotePaneRequest).mock.calls.map(([request]) => request.op)).not.toContain('close-session');
    expect(app.observedDisplay(p.target.terminalId)).toEqual(app.originalFocus);
    expect(boundary.terminals.get(p.target.terminalId)).toEqual(beforeTerminal);
    expect(await readPaneBinding(panesRoot, other.id)).toEqual(other);
    const ended = evidence === 'replaced' || evidence === 'unknown writer replaced';
    expect(await runtime.store.read()).toMatchObject({ presentations: ended ? [other] : [p, other], slots: ended ? [slots[1]] : slots });
    expect(await readPaneBinding(panesRoot, p.id)).toEqual(ended ? null : p);
  });

test('a move retains the native agent until its home leaves the source', async () => {
  const { root, runtime } = await fixture();
  const p = nativeAgent();
  await recordExitedWriter(root, p.target);
  await runtime.store.update(state => ({ ...state, presentations: [p] }));
  const db = openDb(join(root, 'spider.db'));
  try {
    db.exec('CREATE TABLE session_homes (session_id TEXT PRIMARY KEY, machine_id TEXT, epoch INTEGER, state TEXT)');
    db.prepare("INSERT INTO session_homes VALUES (?, 'laptop', 1, 'moving')").run(p.target.sessionId);
    const service = runtime.createService();
    await service.reconcile();
    expect((await runtime.store.read()).presentations).toEqual([p]);
    db.prepare("UPDATE session_homes SET machine_id='build-box.invalid', epoch=2, state='running' WHERE session_id=?").run(p.target.sessionId);
    await service.reconcile();
    expect((await runtime.store.read()).presentations).toEqual([]);
  } finally { db.close(); }
});

test('a remote agent click labels and adopts one local proxy in the selected space', async () => {
  const { runtime, hc } = await fixture(); const app = installPlacementApp(); boundary.rows = [sessionRow()];
  const service = runtime.createService(); await service.reconcile();
  expect((await runtime.store.read()).presentations).toMatchObject([{ slot: null, proxy: null, launch: 'none' }]);
  const open = (id: string, generation: string) => service.request({ version: 1, op: 'open-existing', operationId: id, sessionId: 'session-1' as never, generation: generation as never, slot: null });
  expect(await open('click-session', 'gen-1')).toMatchObject({ outcome: { status: 'complete', reason: 'proxy-presented', presentation: { slot: { space: 'local', tab: 'adopted-tab-1', pane: 'pane-proxy-1' } } } });
  expect(boundary.terminals.get('proxy-1')?.labels['herdr.space']).toBe('local');
  expect(boundary.terminals.get('proxy-1')?.labels['herdr.tab']).toBeUndefined();
  expect(app.focusedPane()).toEqual({ space: 'local', tab: 'adopted-tab-1', pane: 'pane-proxy-1' });
  expect(app.waitingTab()).toBeNull();
  expect(hc.run).toHaveBeenCalledTimes(1);
  boundary.rows = [sessionRow('gen-2')]; await service.reconcile();
  expect(await open('click-reloaded', 'gen-2')).toMatchObject({ outcome: { status: 'complete', presentation: { target: { generation: 'gen-2' }, proxy: 'proxy-1' } } });
  const [current] = (await runtime.store.read()).presentations;
  expect(await service.request({ version: 1, op: 'move', operationId: 'move-reloaded', presentationId: current.id, expectedRevision: current.revision,
    slot: { space: 'local' as never, tab: 'adopted-tab-1' as never, pane: null } }))
    .toMatchObject({ outcome: { status: 'complete', presentation: { target: { generation: 'gen-2' }, proxy: 'proxy-1' } } });
  expect(app.adopted).toHaveLength(1);
  expect((await runtime.store.read()).presentations).toHaveLength(1); expect(hc.run).toHaveBeenCalledTimes(1);
});
async function unplacedLocal() {
  const f = await fixture(), app = installPlacementApp(), agent = nativeAgent();
  const source = sessionRow(), target = agent.target;
  const terminal = { ...source.owner.terminal, coreId: target.coreId, address: target.address };
  const row = { ...source, target, owner: { ...source.owner, terminal }, machineKey: target.coreId };
  boundary.rows = [row];
  boundary.terminals.set(target.terminalId, { ...facts(agent).terminal, address: target.terminalId as never });
  return { ...f, ...app, row, observedDisplay: () => app.observedDisplay(target.terminalId) };
}

function holdAdoption(f: { setAdoption(allowed: boolean, onBlocked?: () => void): void }) {
  let now = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  f.setAdoption(false, () => { now += 5_000; });
}

const click = (f: { row: Pick<ReturnType<typeof sessionRow>, 'sessionId' | 'generation'> }, operationId: string) =>
  ({ version: 1 as const, op: 'open-existing' as const, operationId, sessionId: f.row.sessionId, generation: f.row.generation, slot: null });

test('an Unplaced local agent click opens one new tab in the selected space and focuses it', async () => {
  const f = await unplacedLocal();
  const service = f.runtime.createService();
  await service.reconcile();
  expect(f.observedDisplay()).toBeNull();
  expect(await service.request(click(f, 'open-local'))).toMatchObject({ outcome: { status: 'complete' } });
  expect(f.observedDisplay()).toEqual({ space: 'local', tab: 'adopted-tab-1', pane: 'pane-execution' });
  expect(f.focusedPane()).toEqual(f.observedDisplay());
  expect(f.waitingTab()).toBeNull();
  expect(f.command.mock.calls.map(([op]) => op)).toEqual(['pane.focus']);
  expect(f.hc.run).not.toHaveBeenCalled();
});

test('a second click before adoption still opens one pane and no waiting tabs', async () => {
  const f = await unplacedLocal(); holdAdoption(f);
  const service = f.runtime.createService(); await service.reconcile();
  expect(await service.request(click(f, 'first-click'))).toMatchObject({ outcome: { status: 'pending', reason: 'awaiting-app' } });
  expect(await service.request(click(f, 'second-click'))).toMatchObject({ outcome: { status: 'pending', reason: 'awaiting-app' } });
  f.setAdoption(true);
  expect(await service.request(click(f, 'focus-adopted'))).toMatchObject({ outcome: { status: 'complete' } });
  expect(f.adopted).toEqual([{ space: 'local', tab: 'adopted-tab-1', pane: 'pane-execution' }]);
  expect(f.command.mock.calls.map(([op]) => op)).toEqual(['pane.focus']);
  expect(f.waitingTab()).toBeNull();
});

test('reconciliation remembers a late click adoption without taking focus', async () => {
  const f = await unplacedLocal(); holdAdoption(f);
  const service = f.runtime.createService();
  await service.reconcile();
  expect(await service.request(click(f, 'slow-click'))).toMatchObject({ outcome: { status: 'pending', reason: 'awaiting-app' } });
  expect((await f.runtime.store.read()).presentations[0]).toMatchObject({ adoption: { moveId: null }, slot: null });

  f.setAdoption(true);
  f.ls();
  expect(f.observedDisplay()).toBeNull();
  const slot = { space: 'local', tab: 'adopted-tab-1', pane: 'pane-execution' };
  expect(f.ls().spaces.find(space => space.id === 'local')?.tabs.at(-1)?.terminals).toMatchObject([{ terminal: 'execution', pane: slot.pane }]);
  await service.reconcile();
  expect(await f.runtime.store.read()).toMatchObject({ presentations: [{ adoption: null, slot }],
    slots: [{ session: f.row.sessionId, space: slot.space, tab: slot.tab }] });
  expect(f.focusedPane()).toEqual(f.originalFocus);
  expect(f.command).not.toHaveBeenCalled();
});

async function movedSession(options: { native?: boolean; missingTab?: boolean; startsInDestination?: boolean; staleEpoch?: boolean; superseded?: boolean; changesWhileReadingLayout?: boolean } = {}) {
  const f = await fixture();
  const row = sessionRow('moved-generation');
  const move: ConfirmedMoveArrival = { sessionId: row.sessionId as unknown as ConfirmedMoveArrival['sessionId'],
    moveId: 'v0-11111111-2222-4333-8444-555555555555' as RelocateId, machineId: '22222222-2222-4222-8222-222222222222',
    alias: options.native ? null : 'build-box.invalid', homeEpoch: 3, terminalId: row.target!.terminalId, confirmedAt: Date.now() - 20_000 };
  row.target = { ...row.target!, homeEpoch: options.staleEpoch ? 4 : 3, identityLabels: {
    'spider.kind': 'session', 'spider.session': move.sessionId, 'spider.machine': move.machineId, 'spider.roam.epoch': '3',
  } };
  const display = options.native ? row.target.terminalId : 'proxy-1';
  if (options.native) {
    const terminal = { ...row.owner.terminal, coreId: 'core-local' as never, address: 'core-local/execution' as never };
    row.target = { ...row.target, coreId: terminal.coreId, address: terminal.address, alias: null, machineId: null };
    row.owner = { ...row.owner, terminal };
    row.machineKey = terminal.coreId;
    boundary.terminals.set(display, { ...facts({ id: display, target: row.target }).terminal, address: display as never });
  }
  boundary.rows = [row];
  const noMutation = async (): Promise<never> => { throw new Error('Unexpected hub mutation'); };
  let superseded = options.superseded ?? false;
  let status: 'moving' | 'relocated' | 'failed' | 'undone' | 'expired' = 'relocated';
  let other: ConfirmedMoveArrival | null = null;
  let progressUnavailable = false;
  const progress = (): MoveProgress[] => {
    if (progressUnavailable) throw new Error('Hub progress unavailable');
    return status === 'expired' ? [] : [{
      sessionId: move.sessionId, requestId: 'move-request', moveId: move.moveId, revision: 1, updatedAt: move.confirmedAt,
      state: status === 'moving' ? 'active' : 'settled', sourceLabel: 'Laptop', destinationLabel: 'Build box', startedAt: move.confirmedAt,
      phase: status === 'moving' ? 'copying' : 'done', phaseStartedAt: move.confirmedAt, elapsedMs: 0, completedPhases: [],
      ...(status === 'moving' ? { outcome: null } : { outcome: status, finishedAt: move.confirmedAt }),
      availability: status === 'relocated' || status === 'undone' ? { state: 'running', homeEpoch: move.homeEpoch, machineLabel: 'Build box' } : { state: 'unknown' },
    }];
  };
  const hub = await serveV0Control(f.root, { relocate: noMutation, setHome: noMutation, sync: noMutation, moveProgress: progress,
    movePresentation: ({ moveId }) => [...(status === 'relocated' ? [move] : []), ...(other ? [other] : [])]
      .filter(row => moveId === undefined || !superseded && row.moveId === moveId) });
  hubSockets.push(hub.close);

  const app = installPlacementApp({ missingTab: options.missingTab, startsInDestination: options.startsInDestination });
  await rememberRoamSlot(join(f.root, 'roam', 'placement'), row.sessionId, app.remembered as never);
  if (options.changesWhileReadingLayout) {
    const list = boundary.app.listSpaces as () => Promise<unknown>;
    boundary.app.listSpaces = async () => { superseded = true; return list(); };
  }
  return { ...f, ...app, move, row, display,
    observedDisplay: () => app.observedDisplay(display), closeView: () => app.closeView(display),
    updateStatus: (value: typeof status) => { status = value; }, addArrival: (arrival: ConfirmedMoveArrival) => { other = arrival; },
    setProgressUnavailable: (value: boolean) => { progressUnavailable = value; },
    holds: () => readPrivateJson(join(f.root, 'herdr', 'panes', 'move-slot-holds.json')) };
}

test('a confirmed arrival retires older presentation rows without closing their targets', async () => {
  const f = await movedSession();
  const old = nativeAgent();
  const newer = { ...old, id: 'later-binding', target: { ...old.target, generation: 'later-gen' as never, homeEpoch: 1 } };
  await f.runtime.store.update(state => ({ ...state, presentations: [old, newer] }));
  await f.runtime.createService().reconcile();
  const state = await f.runtime.store.read();
  expect(state.presentations.filter(p => p.visibility !== 'ended')).toMatchObject([{ target: { homeEpoch: 3 } }]);
  expect(f.hc.kill).not.toHaveBeenCalled();
  expect(await receiptState(f.root, f.move)).toBe('presented');
});

test('an arrival refuses two competing presentations at the same epoch', async () => {
  const f = await movedSession();
  const old = nativeAgent();
  await f.runtime.store.update(state => ({ ...state, presentations: [old, { ...old, id: 'other-binding', target: { ...old.target, generation: 'other-gen' as never } }] }));
  await f.runtime.createService().reconcile();
  expect(f.hc.run).not.toHaveBeenCalled();
  expect((await f.runtime.store.read()).presentations.filter(p => p.visibility !== 'ended')).toHaveLength(2);
  expect(await readReceiptFile(f.root, f.move)).toBeNull();
});

test('a confirmed move adopts a local proxy in the remembered tab without a local pi owner', async () => {
  const f = await movedSession();
  const service = f.runtime.createService();
  await service.reconcile();
  expect(f.adopted).toEqual([{ space: 'work', tab: 'remembered', pane: 'pane-proxy-1' }]);
  expect(await service.request({ version: 1, op: 'snapshot', operationId: 'verify-move' })).toMatchObject({ kind: 'snapshot', presentations: [
    { target: { sessionId: f.move.sessionId, homeEpoch: 3, terminalId: 'execution' }, proxy: 'proxy-1', slot: f.adopted[0], launch: 'acknowledged' },
  ] });
  expect(f.hc.run).toHaveBeenCalledTimes(1);
});

test.each(['repeated poll', 'pane service restart'] as const)('a %s cannot reopen a pane for the same move', async kind => {
  const f = await movedSession();
  const service = f.runtime.createService();
  await service.reconcile();
  expect(f.adopted).toHaveLength(1);
  f.closeView();
  const current = kind === 'pane service restart' ? (await f.restart()).createService() : service;
  await current.reconcile();
  expect(f.adopted).toHaveLength(1);
  expect(f.hc.run).toHaveBeenCalledTimes(1);
});

const receiptState = async (...args: Parameters<typeof readMovePresentationReceipt>) =>
  (await readMovePresentationReceipt(...args))?.state ?? null;

const readReceiptFile = (root: string, move: { moveId: string }) =>
  readPrivateJson(join(root, 'herdr', 'panes', 'move-presentations', hash(move.moveId) + '.json'));

test('a native arrival stays Unplaced when its last verified tab was deleted', async () => {
  const f = await movedSession({ native: true, missingTab: true });
  await f.runtime.createService().reconcile();
  expect(f.observedDisplay()).toBeNull();
  expect(f.waitingTab()).toBeNull();
  expect(f.hc.setLabels).not.toHaveBeenCalled();
  expect(await readReceiptFile(f.root, f.move)).toMatchObject({ state: 'failed', reason: 'destination-missing' });
});

test.each(['parked', 'unslotted'] as const)('an outbound proxy stays Unplaced when a %s native pane has a deleted saved tab', async source => {
  const f = await movedSession({ missingTab: true });
  const previous = nativeAgent();
  await f.runtime.store.update(state => ({ ...state, presentations: [{ ...previous,
    visibility: source === 'parked' ? 'parked' : 'visible',
    slot: source === 'parked' ? { space: 'work' as never, tab: 'remembered' as never, pane: 'old-native' as never } : null,
  }] }));
  await f.runtime.createService().reconcile();
  expect(f.ls().spaces.find(space => space.id === 'work')?.tabs).toEqual([]);
  expect(f.observedDisplay()).toBeNull();
  expect(f.hc.run).not.toHaveBeenCalled();
  expect(await readReceiptFile(f.root, f.move)).toMatchObject({ state: 'failed', reason: 'destination-missing' });
});

test('a returned session attaches without leaving a waiting pane on the installed app', async () => {
  const f = await movedSession({ native: true });
  await f.runtime.createService().reconcile();
  expect({ display: f.observedDisplay(), waitingTab: f.waitingTab(), receipt: await receiptState(f.root, f.move) }).toEqual({
    display: { space: 'work', tab: 'remembered', pane: 'pane-execution' }, waitingTab: null, receipt: 'presented',
  });
});

test.each([false, true])('an arrival adds a right split without taking focus (destination already selected: %s)', async startsInDestination => {
  const f = await movedSession({ startsInDestination, native: true });
  await f.runtime.createService().reconcile();
  const slot = { ...f.remembered, pane: 'pane-execution' };
  expect(f.ls().spaces.find(space => space.id === 'work')?.tabs[0].terminals.map(row => row.pane)).toEqual(['work-anchor', slot.pane]);
  expect((await f.runtime.store.read()).presentations).toMatchObject([{ mode: 'native', slot }]);
  expect(f.focusedPane()).toEqual(f.originalFocus);
  expect(f.command).not.toHaveBeenCalled();
  expect(f.hc.run).not.toHaveBeenCalled();
});

test('a round trip restores the original Mac tab under its old ID without changing focus', async () => {
  const f = await movedSession({ missingTab: true });
  const old = nativeAgent();
  await f.runtime.store.update(state => ({ ...state, slots: [], presentations: [{ ...old, slot: { ...f.remembered, pane: 'old-native' } as never }] }));
  const service = f.runtime.createService();
  await service.reconcile();
  expect((await f.runtime.store.read()).presentations.filter(p => p.visibility === 'visible')).toMatchObject([
    { mode: 'proxy', proxy: 'proxy-1', slot: { ...f.remembered, pane: 'pane-proxy-1' } },
  ]);
  expect((await f.runtime.store.read()).slots).toEqual([{ session: f.row.sessionId, ...f.remembered }]);
  expect(f.focusedPane()).toEqual(f.originalFocus);

  const terminal = { ...f.row.owner.terminal, coreId: 'core-local' as never, terminalId: 'returned' as never, address: 'core-local/returned' as never };
  const generation = 'returned-gen' as never;
  const target = { ...f.row.target, coreId: terminal.coreId, terminalId: terminal.terminalId, address: terminal.address, generation, alias: null, machineId: null,
    homeEpoch: 4, identityLabels: { ...f.row.target.identityLabels, 'spider.roam.epoch': '4' } };
  boundary.rows = [{ ...f.row, generation, target, owner: { ...f.row.owner, generation, terminal }, machineKey: terminal.coreId }];
  boundary.terminals.set('returned', { ...facts({ id: 'returned', target }).terminal, address: 'returned' as never });
  const back: ConfirmedMoveArrival = { ...f.move, alias: null, terminalId: target.terminalId, homeEpoch: 4,
    confirmedAt: Date.now(), moveId: 'v0-22222222-3333-4444-8555-666666666666' as RelocateId };
  f.updateStatus('expired'); f.addArrival(back);
  await service.reconcile();
  expect((await f.runtime.store.read()).presentations.filter(p => p.visibility === 'visible')).toMatchObject([
    { mode: 'native', target: { terminalId: 'returned' }, slot: { ...f.remembered, pane: 'pane-returned' } },
  ]);
  expect((await f.runtime.store.read()).slots).toEqual([{ session: f.row.sessionId, ...f.remembered }]);
  expect(await receiptState(f.root, back)).toBe('presented');
  expect(f.focusedPane()).toEqual(f.originalFocus);
  expect(f.command).not.toHaveBeenCalled();
});

test('a slow app keeps the labels and its pending receipt completes after a restart', async () => {
  const f = await movedSession({ native: true }); holdAdoption(f);
  await f.runtime.createService().reconcile();
  expect(f.observedDisplay()).toBeNull();
  expect(await readReceiptFile(f.root, f.move)).toMatchObject({ state: 'pending', reason: 'awaiting-app' });
  expect(boundary.terminals.get('execution')?.labels).toMatchObject({ 'herdr.space': 'work', 'herdr.tab': 'remembered' });
  f.setAdoption(true);
  f.ls();
  expect(f.observedDisplay()).toBeNull();
  await (await f.restart()).createService().reconcile();
  expect(f.observedDisplay()).toEqual({ ...f.remembered, pane: 'pane-execution' });
  expect(await receiptState(f.root, f.move)).toBe('presented');
  expect(f.command).not.toHaveBeenCalled();
});

test('an unavailable app can come back and still need another listing to adopt', async () => {
  const f = await movedSession({ native: true }); holdAdoption(f);
  const listSpaces = boundary.app.listSpaces as () => Promise<unknown>;
  boundary.app.listSpaces = vi.fn(listSpaces).mockRejectedValueOnce(new HerdrError('app-disconnected', 'App is not running'));
  const service = f.runtime.createService();
  await service.reconcile();
  expect(await receiptState(f.root, f.move)).toBe('pending');
  expect(f.hc.setLabels).not.toHaveBeenCalled();
  await service.reconcile();
  expect(await receiptState(f.root, f.move)).toBe('pending');
  expect(f.observedDisplay()).toBeNull();
  f.setAdoption(true);
  f.ls();
  expect(f.observedDisplay()).toBeNull();
  await service.reconcile();
  expect(await receiptState(f.root, f.move)).toBe('presented');
  expect(f.observedDisplay()).toEqual({ ...f.remembered, pane: 'pane-execution' });
  expect(f.command).not.toHaveBeenCalled();
});

test('an overtaken adoption restores only its own labels when the home leaves the Mac', async () => {
  const f = await movedSession({ native: true }); holdAdoption(f);
  updateTerminalLabels('execution', { 'herdr.tab': 'previous-tab', 'spider.note': 'keep me' });
  await f.runtime.createService().reconcile();
  expect(await readReceiptFile(f.root, f.move)).toMatchObject({ state: 'pending', reason: 'awaiting-app' });
  updateTerminalLabels('execution', { 'herdr.space': 'changed-elsewhere', 'spider.note': 'changed too' });
  const db = openDb(join(f.root, 'spider.db'));
  try {
    db.exec('CREATE TABLE session_homes (session_id TEXT PRIMARY KEY, machine_id TEXT, epoch INTEGER, state TEXT)');
    db.prepare("INSERT INTO session_homes VALUES (?, 'away.invalid', 4, 'running')").run(f.row.sessionId);
  } finally { db.close(); }
  f.updateStatus('expired');
  await (await f.restart()).createService().reconcile();
  expect(boundary.terminals.get('execution')?.labels).toMatchObject({ 'herdr.space': 'changed-elsewhere', 'herdr.tab': 'previous-tab', 'spider.note': 'changed too' });
  expect(await readReceiptFile(f.root, f.move)).toMatchObject({ state: 'failed', reason: 'overtaken' });
  expect(f.command).not.toHaveBeenCalled();
});

test('a click to another space supersedes a pending adoption without duplicating it', async () => {
  const f = await movedSession({ native: true }); holdAdoption(f);
  await f.runtime.createService().reconcile();
  expect(await readReceiptFile(f.root, f.move)).toMatchObject({ state: 'pending', reason: 'awaiting-app' });
  f.setAdoption(false);
  // Only release the app listing after the new click has relabeled the same terminal.
  const setLabels = vi.mocked(f.hc.setLabels).getMockImplementation()!;
  vi.mocked(f.hc.setLabels).mockImplementation(async (address, labels) => {
    await setLabels(address, labels);
    if (labels['herdr.space'] === 'local') f.setAdoption(true);
  });
  const service = f.runtime.createService();
  expect(await service.request(click(f, 'override-arrival'))).toMatchObject({ outcome: { status: 'complete' } });
  await service.reconcile();
  expect(await readReceiptFile(f.root, f.move)).toMatchObject({ state: 'failed', reason: 'overtaken' });
  expect(f.adopted).toEqual([{ space: 'local', tab: 'adopted-tab-1', pane: 'pane-execution' }]);
});

test('Move to tab refuses to park or allocate for a display already on screen', async () => {
  const f = await movedSession({ native: true });
  await f.runtime.createService().reconcile();
  const service = f.runtime.createService(), p = (await f.runtime.store.read()).presentations[0];
  const before = f.observedDisplay(); f.command.mockClear();
  expect(await service.request({ version: 1, op: 'move', operationId: 'refuse-visible', presentationId: p.id, expectedRevision: p.revision,
    slot: { space: 'local' as never, tab: 'current' as never, pane: null } })).toMatchObject({ outcome: { status: 'refused', reason: expect.stringMatching(/already.*visible/i) } });
  expect(f.command).not.toHaveBeenCalled();
  expect(f.observedDisplay()).toEqual(before);
  expect(f.waitingTab()).toBeNull();
});

test('retries a 20-second-old arrival missing from one inventory', async () => {
  const f = await movedSession();
  const service = f.runtime.createService();
  boundary.rows = [];
  await service.reconcile();
  expect(await receiptState(f.root, f.move)).toBeNull();
  boundary.rows = [f.row];
  await service.reconcile();
  expect(f.adopted).toEqual([{ ...f.remembered, pane: 'pane-proxy-1' }]);
  expect(await receiptState(f.root, f.move)).toBe('presented');
});

test('an automatic arrival does not require the selected pane to be readable', async () => {
  const f = await movedSession();
  boundary.app.focusedPane = vi.fn(async () => { throw new HerdrError('app-disconnected', 'Focus read failed'); });
  await f.runtime.createService().reconcile();
  expect(f.focusedPane()).toEqual(f.originalFocus);
  expect(f.command).not.toHaveBeenCalled();
  expect(await receiptState(f.root, f.move)).toBe('presented');
});

test('records failure after two minutes even if the destination inventory is unavailable', async () => {
  let now = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  const f = await movedSession({ native: true });
  f.move.confirmedAt = now - 119_000;
  boundary.localComplete = false;
  boundary.rows = [];
  const service = f.runtime.createService();
  await service.reconcile();
  expect(await receiptState(f.root, f.move)).toBeNull();
  now += 2_000;
  await service.reconcile();
  expect(await readReceiptFile(f.root, f.move)).toMatchObject({ state: 'failed', reason: 'expired' });
  expect(f.command).not.toHaveBeenCalled();
});

test.each([{ superseded: true }, { changesWhileReadingLayout: true }])('refuses a stale move before any layout effect (%j)', async options => {
  const f = await movedSession(options);
  await f.runtime.createService().reconcile();
  expect(f.command).not.toHaveBeenCalled();
  expect(f.hc.run).not.toHaveBeenCalled();
});

test('a current destination row at a newer home epoch precludes placing the old move', async () => {
  const f = await movedSession({ staleEpoch: true });
  boundary.localComplete = false; // An unrelated source is not required for this decision.
  await f.runtime.createService().reconcile();
  expect(await readReceiptFile(f.root, f.move)).toMatchObject({ state: 'failed', reason: 'overtaken' });
  expect(f.command).not.toHaveBeenCalled();
});

async function sourceExitGap(f: Awaited<ReturnType<typeof movedSession>>) {
  f.move.confirmedAt = Date.now();
  const native = nativeAgent();
  const p = parsePanePresentation({ ...native, slot: { ...f.remembered, pane: 'old-pane' }, target: { ...native.target, homeEpoch: 1 } });
  await f.runtime.store.update(state => ({ ...state, slots: [], presentations: [p] }));
  const db = openDb(join(f.root, 'spider.db'));
  try {
    db.exec('CREATE TABLE session_homes (session_id TEXT PRIMARY KEY, machine_id TEXT, epoch INTEGER, state TEXT, move_id TEXT)');
    db.prepare("INSERT INTO session_homes VALUES (?, ?, 3, 'running', ?)").run(f.move.sessionId, f.move.machineId, f.move.moveId);
  } finally { db.close(); }
  boundary.rows = [];
  await recordExitedWriter(f.root, p.target);
  const service = f.runtime.createService();
  await service.reconcile();
  expect((await f.runtime.store.read()).presentations).toEqual([]);
  return service;
}

test.each(['failed read', 'missing progress'] as const)('keeps the saved tab through a %s during the source gap', async gap => {
  const f = await movedSession();
  const service = await sourceExitGap(f);
  const hold = { sessionId: f.move.sessionId, moveId: f.move.moveId, ...f.remembered };
  expect(await f.holds()).toMatchObject({ version: 1, holds: [hold] });
  f.setProgressUnavailable(gap === 'failed read');
  if (gap === 'missing progress') f.updateStatus('expired');
  await service.reconcile();
  expect(await f.holds()).toMatchObject({ version: 1, holds: [hold] });
  f.setProgressUnavailable(false);
  f.updateStatus('relocated');
  boundary.rows = [f.row];
  await service.reconcile();
  expect(f.adopted).toEqual([{ ...f.remembered, pane: 'pane-proxy-1' }]);
  expect(await f.holds()).toEqual({ version: 1, holds: [] });
  await service.reconcile();
  expect(await f.holds()).toEqual({ version: 1, holds: [] });
});

test('a move holds the acknowledged tab rather than an obsolete manual choice', async () => {
  const f = await movedSession();
  f.updateStatus('moving');
  await f.runtime.store.update(state => ({ ...state, choices: [{ session: f.row.sessionId,
    space: 'local' as never, tab: 'current' as never, revision: 1 }] }));
  await f.runtime.createService().reconcile();
  expect(await f.holds()).toMatchObject({ version: 1, holds: [{ sessionId: f.move.sessionId, moveId: f.move.moveId, ...f.remembered }] });
});

test('a failed progress read leaves the hold file alone even when a hold is due to expire', async () => {
  let now = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  const f = await movedSession();
  const service = await sourceExitGap(f);
  const original = await f.holds();
  now = f.move.confirmedAt + 10 * 60_000;
  f.updateStatus('expired');
  f.setProgressUnavailable(true);
  await service.reconcile();
  expect(await f.holds()).toEqual(original);
  f.setProgressUnavailable(false);
  await service.reconcile();
  expect(await f.holds()).toEqual({ version: 1, holds: [] });
});

test.each(['failed', 'undone'] as const)('releases the held tab for %s progress without a local undo arrival', async state => {
  const f = await movedSession();
  f.updateStatus('moving');
  const service = await sourceExitGap(f);
  expect(await f.holds()).toMatchObject({ version: 1, holds: [{ sessionId: f.move.sessionId, moveId: f.move.moveId, ...f.remembered }] });
  f.updateStatus(state);
  await service.reconcile();
  expect(await f.holds()).toEqual({ version: 1, holds: [] });
  expect(f.adopted).toEqual([]);
});

test('an active move still has its saved tab after ten minutes without a new progress revision', async () => {
  let now = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  const f = await movedSession();
  f.updateStatus('moving');
  const service = await sourceExitGap(f);
  now += 11 * 60_000;
  await service.reconcile();
  expect(await f.holds()).toMatchObject({ version: 1, holds: [{ moveId: f.move.moveId, ...f.remembered }] });
});

function enableUndoArrivalFixture() {
  // The roam worker owns the new protocol field and its decoder. Exercise the
  // pane consumer while still round-tripping the fixture through the hub socket.
  vi.spyOn(movePresentationClient, 'requestMovePresentation').mockImplementation(async (root, moveId) =>
    await requestV0Read(root, movePresentationClient.MOVE_PRESENTATION_KIND, moveId === undefined ? {} : { moveId }) as ConfirmedMoveArrival[]);
}

test('a local undo keeps the held tab until the restored native session is placed once', async () => {
  enableUndoArrivalFixture();
  const f = await movedSession({ native: true });
  f.updateStatus('moving');
  const service = await sourceExitGap(f);
  f.updateStatus('undone');
  const arrival = { ...f.move, outcome: 'undone' as const };
  f.addArrival(arrival);
  await service.reconcile();
  expect(await f.holds()).toMatchObject({ version: 1, holds: [{ sessionId: arrival.sessionId, moveId: arrival.moveId, ...f.remembered }] });
  boundary.rows = [f.row];
  await service.reconcile();
  expect(f.adopted).toEqual([{ ...f.remembered, pane: 'pane-execution' }]);
  expect(await receiptState(f.root, arrival)).toBe('presented');
  expect(await f.holds()).toEqual({ version: 1, holds: [] });
  f.closeView();
  await service.reconcile();
  expect(f.adopted).toHaveLength(1);
});

test('an undo arrival on another machine does not open a pane on this Mac', async () => {
  enableUndoArrivalFixture();
  const f = await movedSession();
  f.updateStatus('undone');
  const arrival = { ...f.move, outcome: 'undone' as const };
  f.addArrival(arrival);
  await f.runtime.createService().reconcile();
  expect(f.adopted).toEqual([]);
  expect(await receiptState(f.root, arrival)).toBeNull();
});

test('a failed final receipt releases the held tab without recreating it', async () => {
  const f = await movedSession({ native: true, missingTab: true });
  const service = await sourceExitGap(f);
  expect(await f.holds()).toMatchObject({ version: 1, holds: [{ moveId: f.move.moveId }] });
  boundary.rows = [f.row];
  await service.reconcile();
  expect(await receiptState(f.root, f.move)).toBe('failed');
  expect(await f.holds()).toEqual({ version: 1, holds: [] });
  await service.reconcile();
  expect(await f.holds()).toEqual({ version: 1, holds: [] });
});

test.each(['alias', 'execution target'] as const)('rechecks the %s if it changes during layout discovery', async changed => {
  const f = await movedSession();
  const spaces = boundary.app.listSpaces as () => Promise<unknown>;
  const originalMachines = f.hc.machines.bind(f.hc);
  const machineList = vi.spyOn(f.hc, 'machines');
  const listSpaces = vi.fn(spaces).mockImplementationOnce(async () => {
    if (changed === 'alias') machineList.mockImplementation(async () => (await originalMachines()).map(machine => ({ ...machine, aliases: [] })));
    else boundary.rows = [];
    return spaces();
  });
  boundary.app.listSpaces = listSpaces;
  await f.runtime.createService().reconcile();
  expect(f.command).not.toHaveBeenCalled();
  expect(f.hc.run).not.toHaveBeenCalled();
  expect(await receiptState(f.root, f.move)).toBeNull();
});

test('receipt cleanup removes day-old evidence but keeps an active move and recent evidence', async () => {
  const f = await movedSession();
  const old = { ...f.move, moveId: 'v0-22222222-3333-4444-8555-666666666666' };
  const recent = { ...f.move, moveId: 'v0-33333333-4444-4555-8666-777777777777' };
  const path = (key: { moveId: string }) => join(f.root, 'herdr', 'panes', 'move-presentations', hash(key.moveId) + '.json');
  const oldTime = new Date(Date.now() - 25 * 60 * 60_000);
  for (const key of [old, recent, f.move]) {
    await writePrivateJson(path(key), { version: 1, sessionId: key.sessionId, moveId: key.moveId, homeEpoch: key.homeEpoch, state: 'failed' });
  }
  await utimes(path(old), oldTime, oldTime);
  await utimes(path(f.move), oldTime, oldTime);
  await f.runtime.createService().reconcile();
  expect(await receiptState(f.root, old)).toBeNull();
  expect(await receiptState(f.root, recent)).toBe('failed');
  expect(await receiptState(f.root, f.move)).toBe('failed');
  expect(f.adopted).toEqual([]);
});

test.each(['progress', 'arrivals'] as const)('user pane actions run while the hub %s list is blocked', async kind => {
  const f = await movedSession();
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  if (kind === 'progress') {
    const read = moveProgressClient.requestMoveProgress;
    vi.spyOn(moveProgressClient, 'requestMoveProgress').mockImplementation(async (...args) => { entered(); await gate; return read(...args); });
  } else {
    const read = movePresentationClient.requestMovePresentation;
    vi.spyOn(movePresentationClient, 'requestMovePresentation').mockImplementation(async (root, moveId) => {
      if (moveId === undefined) { entered(); await gate; }
      return read(root, moveId);
    });
  }
  const service = f.runtime.createService(), refreshing = service.reconcile();
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  try {
    await started;
    const action = service.request({ version: 1, op: 'park', operationId: 'park-closed-pane', presentationId: 'closed-pane', expectedRevision: 1 });
    const reply = await Promise.race([action, new Promise(resolve => { watchdog = setTimeout(() => resolve('blocked'), 1000); })]);
    expect(reply).toMatchObject({ outcome: { status: 'refused', reason: 'stale-presentation' } });
  } finally { clearTimeout(watchdog); release(); await refreshing; }
});

test('a held tab belongs only to its session and move', async () => {
  const f = await movedSession();
  f.updateStatus('moving');
  const service = await sourceExitGap(f);
  const other = { ...f.move, moveId: 'v0-22222222-3333-4444-8555-666666666666' as RelocateId, sessionId: 'other-session' as ConfirmedMoveArrival['sessionId'] };
  const sessionId = other.sessionId as unknown as typeof f.row.sessionId;
  f.addArrival(other);
  boundary.rows = [{ ...f.row, sessionId, owner: { ...f.row.owner, sessionId }, target: { ...f.row.target, sessionId,
    identityLabels: { ...f.row.target.identityLabels, 'spider.session': sessionId } } }];
  await service.reconcile();
  expect(f.adopted).toEqual([]);
  expect(await readReceiptFile(f.root, other)).toMatchObject({ state: 'failed', reason: 'destination-missing' });
  expect(await f.holds()).toMatchObject({ version: 1, holds: [{ sessionId: f.move.sessionId, moveId: f.move.moveId, ...f.remembered }] });
});

test('a damaged once-per-move receipt does not permit a second placement', async () => {
  const f = await movedSession();
  const service = f.runtime.createService();
  await service.reconcile();
  expect(f.adopted).toHaveLength(1);
  f.closeView();
  await writePrivateJson(join(f.root, 'herdr', 'panes', 'move-presentations', hash(f.move.moveId) + '.json'), null);
  await (await f.restart()).createService().reconcile();
  expect(f.adopted).toHaveLength(1);
});

test('a claim left by an interrupted presentation does not run the layout effect', async () => {
  const f = await movedSession();
  const { sessionId, moveId, homeEpoch } = f.move;
  await writePrivateJson(join(f.root, 'herdr', 'panes', 'move-presentations', hash(moveId) + '.json'),
    { version: 1, sessionId, moveId, homeEpoch, state: 'claimed' });
  await f.runtime.createService().reconcile();
  expect(f.command).not.toHaveBeenCalled();
  expect(await receiptState(f.root, f.move)).toEqual('failed');
});

test('a terminal that exits after validation gets a not-live receipt without labels', async () => {
  const f = await movedSession({ native: true });
  boundary.terminals.get('execution')!.state = 'finished';
  await f.runtime.createService().reconcile();
  expect(await readReceiptFile(f.root, f.move)).toMatchObject({ state: 'failed', reason: 'not-live' });
  expect(f.hc.setLabels).not.toHaveBeenCalled();
  expect(f.adopted).toHaveLength(0);
});

test('completed handoff replays after restart but a different operation cannot capture it', async () => {
  const { runtime, hc, restart } = await fixture();
  Object.assign(boundary.app, { focusedPane: async () => null });
  const source = sessionRow(), destination = sessionRow('gen-2');
  destination.target = { ...destination.target, terminalId: 'moved' as never, address: 'core-remote/moved' as never, homeEpoch: 1 };
  boundary.rows = [source];
  const p = { ...presentation('handoff'), role: 'agent' as const, target: source.target, visibility: 'parked' as const, slot: { space: 's1' as never, tab: 'tb1' as never, pane: 'old-pane' as never } };
  await runtime.store.update(state => ({ ...state, presentations: [p] }));
  const service = runtime.createService();
  expect(await service.request({ version: 1, op: 'prepare-handoff', operationId: 'capture-1', presentationId: p.id, expectedRevision: 1, sessionId: source.sessionId, generation: source.generation, homeEpoch: 0 })).toMatchObject({ outcome: { status: 'complete' } });
  boundary.rows = [destination];
  const request = { version: 1 as const, op: 'present-ready' as const, operationId: 'ready-1', presentationId: p.id, expectedRevision: 1, target: destination.target };
  const completed = await service.request(request);
  expect(completed).toMatchObject({ outcome: { status: 'complete', presentation: { visibility: 'parked', target: destination.target } } });
  const restarted = await restart(), next = restarted.createService();
  expect(await next.request(request)).toEqual(completed);
  const current = (await restarted.store.read()).presentations[0];
  expect(await next.request({ ...request, operationId: 'different-ready', expectedRevision: current.revision })).toMatchObject({ outcome: { status: 'refused' } });
  expect((await restarted.store.read()).presentations[0]).toEqual(current);
  expect(hc.run).not.toHaveBeenCalled();
});

test('app absence captures durable handoff intent and a screen retry resumes the same proxy', async () => {
  const { runtime, hc } = await fixture();
  let absent = true;
  const slot = { space: 's1' as never, tab: 'tb1' as never, pane: 'old-pane' as never };
  const commands = vi.fn(async () => ({}));
  Object.assign(boundary.app, { ownerPlacement: async () => { if (absent) throw new HerdrError('app-disconnected', 'App is absent'); return slot; },
    focusedPane: async () => { if (absent) throw new HerdrError('app-disconnected', 'App is absent'); return null; }, command: commands });
  const source = sessionRow(), destination = sessionRow('gen-2');
  destination.target = { ...destination.target, terminalId: 'moved' as never, address: 'core-remote/moved' as never, homeEpoch: 1 };
  boundary.rows = [source];
  const p = { ...presentation('handoff'), role: 'agent' as const, target: source.target, visibility: 'visible' as const, slot, proxy: 'proxy-1' as never, launch: 'acknowledged' as const };
  boundary.terminals.set('proxy-1', { ...facts(p).terminal, address: 'proxy-1' as never, labels: { 'spider.kind': 'pane-proxy', 'spider.pane-id': p.id, 'spider.pane-operation': p.id, 'spider.target-core': source.target.coreId, 'spider.target-terminal': source.target.terminalId } });
  const service = runtime.createService();
  await runtime.store.update(state => ({ ...state, presentations: [{ ...p, slot: null }] }));
  expect(await service.request({ version: 1, op: 'prepare-handoff', operationId: 'capture-no-slot', presentationId: p.id, expectedRevision: 1, sessionId: source.sessionId, generation: source.generation, homeEpoch: 0 })).toMatchObject({ outcome: { status: 'pending', reason: 'source-view-unavailable', presentation: { slot: null } } });
  await runtime.store.update(state => ({ ...state, presentations: [p] }));
  expect(await service.request({ version: 1, op: 'prepare-handoff', operationId: 'capture-absent', presentationId: p.id, expectedRevision: 1, sessionId: source.sessionId, generation: source.generation, homeEpoch: 0 })).toMatchObject({ outcome: { status: 'pending', presentation: { slot } } });
  boundary.rows = [destination];
  const ready = { version: 1 as const, op: 'present-ready' as const, operationId: 'ready-absent', presentationId: p.id, expectedRevision: 1, target: destination.target };
  expect(await service.request(ready)).toMatchObject({ outcome: { status: 'pending', presentation: { target: destination.target, conversion: { state: 'waiting-readiness' } } } });
  const waiting = (await runtime.store.read()).presentations[0];
  absent = false;
  expect(await service.request({ ...ready, operationId: 'ready-screen', expectedRevision: waiting.revision })).toMatchObject({ outcome: { status: 'complete', presentation: { target: destination.target, proxy: 'proxy-1', slot, conversion: null } } });
  expect(hc.run).not.toHaveBeenCalled();
  expect(commands).not.toHaveBeenCalled();
});

test.each(['restored home', 'parked restored home', 'hosting restart', 'box start', 'unplaced session', 'closing presentation', 'stale generation', 'stale epoch'] as const)('production readiness without a handoff handles %s', async scenario => {
  const { root, runtime, hc } = await fixture();
  const slot = { space: 's1' as never, tab: 'tb1' as never, pane: 'old-pane' as never };
  const placements = new Map<string, typeof slot>([['old-proxy', slot]]);
  let focused = slot;
  const commands = vi.fn(async (name: string, args: Record<string, string>) => {
    if (name === 'terminal.keep') { focused = { ...slot, pane: 'replacement' as never }; placements.set(args.terminal, focused); }
    if (name === 'terminal.park') placements.delete(args.terminal);
    return {};
  });
  Object.assign(boundary.app, { focusedPane: async () => focused,
    ownerPlacement: async (address: string) => { const p = placements.get(address); if (!p) throw new HerdrError('owner-unplaced', 'Not placed'); return p; },
    tabTerminals: async () => [...placements.keys()], command: commands });
  const source = sessionRow(), destination = sessionRow('gen-2');
  const restored = scenario.includes('restored');
  destination.target = { ...destination.target, terminalId: 'ready' as never, address: `${restored ? 'core-local' : 'core-remote'}/ready` as never,
    coreId: (restored ? 'core-local' : 'core-remote') as never, alias: restored ? null : 'box-1.invalid', machineId: restored ? null : 'machine-1', homeEpoch: restored ? 1 : 0 };
  destination.machineKey = destination.target.coreId;
  destination.owner = { ...destination.owner, terminal: { ...destination.owner.terminal, coreId: destination.target.coreId, terminalId: destination.target.terminalId, address: destination.target.address } };
  boundary.rows = [destination];
  const p = { ...presentation('existing'), target: source.target, role: 'agent' as const, proxy: 'old-proxy' as never, slot,
    visibility: scenario === 'parked restored home' ? 'parked' as const : scenario === 'closing presentation' ? 'closing' as const : 'visible' as const, closeOperationId: scenario === 'closing presentation' ? 'close-1' : null, launch: 'acknowledged' as const };
  boundary.terminals.set('old-proxy', { ...facts(p).terminal, address: 'old-proxy' as never, labels: { 'spider.kind': 'pane-proxy', 'spider.pane-id': p.id, 'spider.pane-operation': p.id, 'spider.target-core': source.target.coreId, 'spider.target-terminal': source.target.terminalId } });
  if (scenario !== 'unplaced session') await runtime.store.update(state => ({ ...state, presentations: [p] }));
  const service = runtime.createService();
  const operations = createRoamPresentationOperations({ stateRoot: join(root, 'roam', 'placement'), hc, app: boundary.app as never, request: request => service.request(request) });
  const readyTarget = { ...destination.target, ...(scenario === 'stale generation' ? { generation: 'gen-stale' as never } : {}), ...(scenario === 'stale epoch' ? { homeEpoch: 99 } : {}) };
  let outcome = await operations.presentReadyTarget(readyTarget);
  while (outcome.status === 'pending' && outcome.reason === 'operation-in-progress') outcome = await operations.presentReadyTarget(readyTarget);
  if (scenario === 'closing presentation' || scenario.startsWith('stale ')) {
    expect(outcome).toMatchObject({ status: scenario === 'closing presentation' ? 'refused' : 'pending', reason: scenario === 'closing presentation' ? 'Session changed. Close again.' : 'readiness-unavailable' });
    expect((await runtime.store.read()).presentations[0]).toEqual(p);
    expect(commands).not.toHaveBeenCalled();
  } else if (scenario === 'unplaced session') {
    expect(outcome).toMatchObject({ status: 'complete', reason: 'nothing-to-present', presentation: null });
    expect((await runtime.store.read()).presentations).toEqual([]);
    expect(commands).not.toHaveBeenCalled();
  } else {
    expect(outcome).toMatchObject({ status: 'complete', presentation: { id: 'existing', target: destination.target, mode: restored ? 'native' : 'proxy',
      proxy: restored ? null : 'old-proxy', slot: { space: 's1', tab: 'tb1' }, visibility: scenario === 'parked restored home' ? 'parked' : 'visible' } });
    expect((await runtime.store.read()).presentations).toHaveLength(1);
    expect(commands.mock.calls.map(([name]) => name)).toEqual(scenario === 'restored home' ? ['terminal.keep', 'terminal.park'] : []);
  }
  expect(hc.run).not.toHaveBeenCalled();
  expect(hc.kill).toHaveBeenCalledTimes(scenario === 'restored home' ? 1 : 0);
});

test('a remote retarget label failure retains its binding until retry', async () => {
  const { root, runtime, hc } = await fixture();
  const source = sessionRow(), destination = sessionRow('gen-2');
  destination.target = { ...destination.target, terminalId: 'next' as never, address: 'core-remote/next' as never, homeEpoch: 1 };
  boundary.rows = [destination];
  const p: PanePresentation = { ...presentation('label-failure'), target: source.target, role: 'agent', proxy: 'old-proxy' as never,
    slot: { space: 's1' as never, tab: 'tb1' as never, pane: 'proxy-pane' as never }, visibility: 'parked', launch: 'acknowledged' };
  const labels = { 'spider.kind': 'pane-proxy', 'spider.pane-id': p.id, 'spider.pane-operation': p.id,
    'spider.target-core': source.target.coreId, 'spider.target-terminal': source.target.terminalId };
  boundary.terminals.set('old-proxy', { ...facts(p).terminal, address: 'old-proxy' as never, labels });
  await runtime.store.update(state => ({ ...state, presentations: [p] }));
  const service = runtime.createService();
  const operations = createRoamPresentationOperations({ stateRoot: join(root, 'roam', 'placement'), hc, app: boundary.app as never, request: request => service.request(request) });
  vi.mocked(hc.setLabels).mockRejectedValueOnce(new Error('Label write failed'));
  expect(await operations.presentReadyTarget(destination.target)).toMatchObject({ status: 'pending', reason: 'proxy-reconcile-pending' });
  expect((await runtime.store.read()).presentations[0]).toEqual(p);
  expect(boundary.terminals.get('old-proxy')?.labels).toEqual(labels);
  expect(hc.setLabels).toHaveBeenCalledTimes(1);
  expect(await operations.presentReadyTarget(destination.target)).toMatchObject({ status: 'complete', presentation: { target: destination.target, proxy: 'old-proxy' } });
  expect(boundary.terminals.get('old-proxy')?.labels).toMatchObject({ 'spider.target-core': destination.target.coreId, 'spider.target-terminal': destination.target.terminalId });
  expect(hc.run).not.toHaveBeenCalled();
});

test.each(['moved proxy', 'closed moved proxy', 'new native terminal'])('the production slot store places the next terminal after a %s', async previous => {
  const { root, runtime, hc } = await fixture();
  const app = installPlacementApp({ startsInDestination: true });
  // The legacy view is observed in the Work tab, independent of where a later click opens.
  const view = previous === 'new native terminal' ? 'native-2' : 'legacy-proxy';
  const nativePlacement = boundary.app.ownerPlacement as (address: string) => Promise<unknown>;
  let legacyShown = true;
  boundary.app.ownerPlacement = async (address: string) => address === view && legacyShown ? app.originalFocus : nativePlacement(address);
  const owner = { ...sessionRow().owner, terminal: { ...sessionRow().owner.terminal, coreId: 'core-local' as never, terminalId: 'native-2' as never, address: 'native-2' as never } };
  const legacy = { address: 'legacy-proxy' as never, state: 'live' as const, labels: { 'spider.kind': 'roam-proxy', 'spider.session': 'session-1', 'spider.owner-core': 'core-remote', 'spider.owner-terminal': 'box-1.invalid/old' }, parent: null, status: null, exitCode: null, reason: null, signal: null, finishedAt: null };
  boundary.terminals.set(previous === 'new native terminal' ? 'native-2' : 'legacy-proxy', previous === 'new native terminal' ? { ...legacy, address: 'native-2' as never, labels: {} } : legacy);
  await runtime.store.update(state => ({ ...state, slots: [{ session: 'session-1', space: 's1', tab: 'tb1' }], attempts: previous === 'new native terminal' ? [] : [{ session: 'session-1', remote: 'box-1.invalid/old', core: 'core-remote', proxy: 'legacy-proxy', closed: false, localOwners: [] }] }));
  const service = runtime.createService(), stateRoot = join(root, 'roam', 'placement');
  const operations = createRoamPresentationOperations({ stateRoot, hc, app: boundary.app as never, request: request => service.request(request) });
  const row = sessionRow('gen-2'); row.target = { ...row.target, terminalId: 'next' as never, address: 'core-remote/next' as never };
  boundary.rows = [row];
  const placement = createRoamPlacement({ stateRoot, hc, hcBinary: '/owned/hc', app: boundary.app as never,
    registry: { list: async () => previous === 'new native terminal' ? [{ owner, recordedAt: 1 }] : [] } as never,
    presentation: { resolveTarget: async () => row.target, presentReadyTarget: target => operations.presentReadyTarget(target) } });
  await placement.reconcile([]);
  expect((await runtime.store.read()).slots).toEqual([{ session: 'session-1', space: 'work', tab: 'remembered' }]);
  if (previous === 'closed moved proxy') { boundary.terminals.set('legacy-proxy', { ...legacy, state: 'finished' }); legacyShown = false; }
  await placement.reconcile([]);
  await service.reconcile();
  expect(await service.request({ version: 1, op: 'open-existing', operationId: 'open-next', sessionId: row.sessionId, generation: row.generation, slot: null }))
    .toMatchObject({ outcome: { status: 'complete', presentation: { slot: { space: 'work', tab: 'adopted-tab-1' }, target: { terminalId: 'next' } } } });
  expect(hc.run).toHaveBeenCalledTimes(1);
  expect((await runtime.store.read()).presentations).toHaveLength(1);
});

test('production waiting claims are removed on release and do not block the same view from reopening', async () => {
  const { root, runtime, hc } = await fixture(); const owner = sessionRow().owner; runtime.createService();
  const first = await boundary.auxiliary!.waitingPresentation!('subagent', 'run-1' as never, owner);
  await hc.kill(first.address); await hc.rm(first.address);
  await boundary.auxiliary!.releaseWaitingPresentation?.('subagent', 'run-1' as never, owner, first.address);
  expect(await readdir(join(root, 'herdr/panes/waiting'))).toEqual([]);
  const second = await boundary.auxiliary!.waitingPresentation!('subagent', 'run-1' as never, owner);
  expect(second).toMatchObject({ address: 'proxy-1', coreId: 'core-local' }); expect(hc.run).toHaveBeenCalledTimes(2);
});
test.each(['claim', 'label', 'both', 'presentation'] as const)('production replaces a legacy waiting display with missing %s and preserves its slot', async missing => {
  const { root, runtime, hc } = await fixture(), owner = sessionRow().owner;
  runtime.createService();
  const launch = vi.mocked(hc.run).getMockImplementation()!;
  vi.mocked(hc.run).mockImplementationOnce(async input => {
    await launch(input);
    const terminal = boundary.terminals.get('proxy-1')!;
    boundary.terminals.delete('proxy-1');
    boundary.terminals.set('legacy-display', { ...terminal, address: 'legacy-display' as never });
    return { address: 'legacy-display' as never, coreId: 'core-local' as never };
  });
  const old = await boundary.auxiliary!.waitingPresentation!('subagent', 'run-1' as never, owner);
  const directory = join(root, 'herdr/panes/waiting'), file = join(directory, (await readdir(directory))[0]);
  const claim = JSON.parse(await readFile(file, 'utf8')), launchOperation = claim.proxyOperationId;
  if (missing === 'claim' || missing === 'both') delete claim.proxyOperationId;
  await writeFile(file, JSON.stringify(claim), { mode: 0o600 });
  const display = boundary.terminals.get('legacy-display')!;
  if (missing === 'label' || missing === 'both') {
    const labels = { ...display.labels }; delete labels['spider.owner-generation']; delete labels['spider.pane-operation']; display.labels = labels;
  }
  const slot = { space: 's1' as never, tab: 'tb1' as never, pane: 'kept-pane' as never };
  const bound: PanePresentation = { ...presentation(display.labels['spider.pane-id']), ...(missing === 'both' || missing === 'presentation' ? {} : { proxyOperationId: launchOperation }), role: 'subagent', target: sessionRow().target, proxy: old.address, slot, launch: 'acknowledged' };
  await runtime.store.update(state => ({ ...state, presentations: [bound] }));
  boundary.terminals.set('real-child', { ...display, address: 'real-child' as never, labels: { ...display.labels, 'spider.kind': 'subagent' } });
  expect(await boundary.auxiliary!.recoverWaitingPresentation!('subagent', 'run-1' as never, owner)).toBe('absent');
  expect((await runtime.store.read()).presentations[0]).toMatchObject({ slot });
  const fresh = await boundary.auxiliary!.waitingPresentation!('subagent', 'run-1' as never, owner);
  expect(fresh).toMatchObject({ address: 'proxy-1', coreId: 'core-local' });
  expect([...boundary.terminals.keys()].sort()).toEqual(['proxy-1', 'real-child']);
  expect(hc.kill).toHaveBeenCalledExactlyOnceWith('legacy-display');
  expect(hc.rm).toHaveBeenCalledExactlyOnceWith('legacy-display');
  const target = { ...sessionRow().target, kind: 'subagent' as const, runId: 'run-1' as never, identityLabels: { 'spider.view-generation': owner.generation } };
  Object.assign(boundary.app, { ownerPlacement: async () => slot });
  await boundary.auxiliary!.bindTarget({ kind: 'subagent', id: 'run-1', owner, viewer: fresh.address, pane: slot.pane } as never, target, { observe: false });
  expect((await runtime.store.read()).presentations[0]).toMatchObject({ slot, proxy: 'proxy-1', proxyOperationId: boundary.terminals.get('proxy-1')!.labels['spider.pane-operation'] });
  expect(hc.run).toHaveBeenCalledTimes(2);
});
test('production cannot bind a live waiting display whose persisted launch claim is legacy', async () => {
  const { root, runtime, hc } = await fixture(), owner = sessionRow().owner;
  runtime.createService();
  const display = await boundary.auxiliary!.waitingPresentation!('subagent', 'run-1' as never, owner);
  const directory = join(root, 'herdr/panes/waiting'), file = join(directory, (await readdir(directory))[0]);
  const claim = JSON.parse(await readFile(file, 'utf8')); delete claim.proxyOperationId;
  await writeFile(file, JSON.stringify(claim), { mode: 0o600 });
  Object.assign(boundary.app, { ownerPlacement: async () => ({ space: 's1', tab: 'tb1', pane: 'view-pane' }) });
  const target = { ...sessionRow().target, kind: 'subagent' as const, runId: 'run-1' as never, identityLabels: { 'spider.view-generation': owner.generation } };
  await expect(boundary.auxiliary!.bindTarget({ kind: 'subagent', id: 'run-1', owner, viewer: display.address, pane: 'view-pane' } as never, target, { observe: false })).rejects.toMatchObject({ code: 'pane-view-identity' });
  expect((await runtime.store.read()).presentations).toEqual([]);
  expect(hc.setLabels).not.toHaveBeenCalled(); expect(hc.kill).not.toHaveBeenCalled(); expect(hc.rm).not.toHaveBeenCalled();
});
test('production recovers a dead waiting claim even after helper state was lost', async () => {
  const { runtime, hc, restart } = await fixture(); const owner = sessionRow().owner; runtime.createService();
  const first = await boundary.auxiliary!.waitingPresentation!('console', 'console-1' as never, owner);
  await hc.kill(first.address); await hc.rm(first.address);
  (await restart()).createService();
  expect(await boundary.auxiliary!.waitingPresentation!('console', 'console-1' as never, owner)).toMatchObject({ address: 'proxy-1' });
  expect(hc.run).toHaveBeenCalledTimes(2);
});
test('production waiting launch failure releases the claim and lost replies reuse the labelled display', async () => {
  const { root, runtime, hc } = await fixture(); const owner = sessionRow().owner; runtime.createService();
  const launch = vi.mocked(hc.run).getMockImplementation()!;
  vi.mocked(hc.run).mockRejectedValueOnce(new Error('launch failed'));
  await expect(boundary.auxiliary!.waitingPresentation!('subagent', 'run-1' as never, owner)).rejects.toThrow('launch failed');
  expect(await readdir(join(root, 'herdr/panes/waiting'))).toEqual([]);
  vi.mocked(hc.run).mockImplementationOnce(async input => { await launch(input); throw new Error('reply lost'); });
  expect(await boundary.auxiliary!.waitingPresentation!('subagent', 'run-1' as never, owner)).toMatchObject({ address: 'proxy-1' });
  expect(hc.run).toHaveBeenCalledTimes(2);
});
test('only the agent presentation can anchor auxiliary panes', async () => {
  const { runtime } = await fixture(); const row = sessionRow(); runtime.createService();
  const agent = { ...presentation('agent'), role: 'agent' as const, target: row.target, proxy: 'agent-proxy' as never };
  const console = { ...agent, id: 'console', role: 'console' as const, proxy: 'console-proxy' as never, target: { ...row.target, kind: 'console' as const, consoleId: ('console-' + 'a'.repeat(64)) as never } };
  await runtime.store.update(s => ({ ...s, presentations: [console, agent] }));
  expect(await boundary.auxiliary!.ownerPresentation(row.owner)).toBe('agent-proxy');
});
test('an ambiguous live proxy inventory never permits another proxy launch', async () => {
  const { runtime, hc } = await fixture(); const row = sessionRow(); installPlacementApp(); boundary.rows = [row];
  const p = { ...presentation('ambiguous'), role: 'agent' as const, target: row.target, launch: 'uncertain' as const, slot: { space: 's1' as never, tab: 'tb1' as never, pane: null } };
  await runtime.store.update(s => ({ ...s, presentations: [p] }));
  for (const address of ['duplicate-1', 'duplicate-2']) boundary.terminals.set(address, { ...facts(p).terminal, address: address as never, labels: { 'spider.kind': 'pane-proxy', 'spider.pane-id': p.id, 'spider.target-core': row.target.coreId, 'spider.target-terminal': row.target.terminalId } });
  const service = runtime.createService(); await service.reconcile();
  expect(await service.request({ version: 1, op: 'open-existing', operationId: 'ambiguous-click', sessionId: row.sessionId, generation: row.generation, slot: null }))
    .toMatchObject({ outcome: { status: 'pending', reason: 'proxy-launch-uncertain' } });
  expect(hc.run).not.toHaveBeenCalled();
});
test('production facts cancel the whole pass within the existing endpoint budget', async () => {
  const f = await fixture(); const service = f.runtime.createService(); let started!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; }), signals: AbortSignal[] = [];
  const presentations = Array.from({ length: 17 }, (_, index) => presentation(`live-${index}`));
  await f.runtime.store.update(state => ({ ...state, presentations }));
  boundary.facts.mockImplementation(async (_target, options) => {
    signals.push(options.signal); if (signals.length === 4) started();
    return new Promise((_resolve, reject) => options.signal.addEventListener('abort', () => reject(new HerdrError('aborted', 'Cancelled')), { once: true }));
  });
  vi.useFakeTimers();
  const running = service.reconcile();
  try {
    await ready; await vi.advanceTimersByTimeAsync(5000); const probesAtDeadline = signals.length;
    await service.stop(); await running;
    expect(probesAtDeadline).toBe(4); expect(signals.every(signal => signal.aborted)).toBe(true);
  } finally { await service.stop(); vi.useRealTimers(); await f.runtime.dispose(); }
});
test('production facts skip ended history and read live presentations with bounded concurrency', async () => {
  const { runtime } = await fixture(); const live = Array.from({ length: 8 }, (_, i) => presentation(`live-${i}`));
  await runtime.store.update(s => ({ ...s, presentations: [...live, presentation('ended', 'ended')] }));
  let active = 0, maximum = 0; const releases: (() => void)[] = [], read: string[] = [];
  let firstReadStarted!: () => void;
  const firstRead = new Promise<void>(resolve => { firstReadStarted = resolve; });
  boundary.facts.mockImplementation(async target => {
    read.push(target.terminalId); active++; maximum = Math.max(maximum, active); firstReadStarted();
    await new Promise<void>(resolve => releases.push(resolve)); active--;
    return facts(live.find(p => p.target.terminalId === target.terminalId)!);
  });
  let inventoryStarted!: () => void, releaseInventory!: () => void;
  const inventoryReady = new Promise<void>(resolve => { inventoryStarted = resolve; });
  const inventoryGate = new Promise<void>(resolve => { releaseInventory = resolve; });
  const remote = boundary.remote.getMockImplementation()!;
  boundary.remote.mockImplementation(async (...args) => { inventoryStarted(); await inventoryGate; return remote(...args); });
  const service = runtime.createService(), running = service.reconcile();
  await inventoryReady;
  expect(read).toEqual([]);
  releaseInventory();
  await firstRead;
  const firstBatch = read.length;
  while (read.length < 8 || active) {
    releases.splice(0).forEach(release => release());
    await new Promise(resolve => setImmediate(resolve));
  }
  await running;
  expect(firstBatch).toBeGreaterThan(1); expect(maximum).toBeLessThanOrEqual(4);
  expect(read.sort()).toEqual(live.map(p => p.id).sort());
  boundary.facts.mockImplementation(async target => facts(live.find(p => p.target.terminalId === target.terminalId)!));
  expect(await service.request({ version: 1, op: 'snapshot', operationId: 'facts' })).toMatchObject({ targetFacts: { 'core-remote/live-0': { title: 'live-0' }, 'core-remote/live-7': { title: 'live-7' } } });
});


test.each(['app closed', 'unfocused pane', 'hosting restart'] as const)('a pending %s conversion does not prevent the next move capture', async scenario => {
  const { root, runtime, hc } = await fixture();
  const slot = { space: 's1' as never, tab: 'tb1' as never, pane: 'old-pane' as never };
  let absent = scenario !== 'unfocused pane', focused = scenario !== 'unfocused pane';
  const placements = new Map<string, typeof slot>([['execution', slot], ['old-proxy', slot]]);
  let focusSlot = slot;
  const commands = vi.fn(async (name: string, args: Record<string, string>) => {
    if (name === 'terminal.keep') { focusSlot = { ...slot, pane: 'replacement' as never }; placements.set(args.terminal, focusSlot); }
    if (name === 'terminal.park') placements.delete(args.terminal);
    return {};
  });
  Object.assign(boundary.app, {
    focusedPane: async () => { if (absent) throw new HerdrError('app-disconnected', 'App is absent'); return focused ? focusSlot : { ...slot, pane: 'other-pane' }; },
    ownerPlacement: async (address: string) => { if (absent) throw new HerdrError('app-disconnected', 'App is absent'); const found = placements.get(address); if (!found) throw new HerdrError('owner-unplaced', 'Not placed'); return found; },
    tabTerminals: async () => [...placements.keys()], command: commands,
  });
  const original = sessionRow(), first = sessionRow('gen-2'), second = sessionRow('gen-3');
  original.target = { ...original.target, homeEpoch: 1, ...(scenario === 'hosting restart' ? {} : { coreId: 'core-local' as never, address: 'core-local/execution' as never, alias: null, machineId: null }) };
  first.target = { ...first.target, terminalId: 'first' as never, address: 'core-remote/first' as never, homeEpoch: scenario === 'hosting restart' ? 1 : 2 };
  second.target = { ...second.target, coreId: 'core-second' as never, terminalId: 'second' as never, address: 'core-second/second' as never, alias: 'box-2.invalid', machineId: 'machine-2', homeEpoch: first.target.homeEpoch! + 1 };
  for (const row of [original, first, second]) { row.machineKey = row.target.coreId; row.owner = { ...row.owner, terminal: { ...row.owner.terminal, coreId: row.target.coreId, terminalId: row.target.terminalId, address: row.target.address } }; }
  const p: PanePresentation = { ...presentation('pending-conversion'), target: original.target, mode: scenario === 'hosting restart' ? 'proxy' : 'native', role: 'agent', proxy: scenario === 'hosting restart' ? 'old-proxy' as never : null, slot, launch: 'acknowledged' };
  await runtime.store.update(state => ({ ...state, presentations: [p] }));
  boundary.terminals.set('execution', { ...facts(p).terminal, address: 'execution' as never });
  if (p.proxy) boundary.terminals.set(p.proxy, { ...facts(p).terminal, address: p.proxy, labels: { 'spider.kind': 'pane-proxy', 'spider.pane-id': p.id, 'spider.pane-operation': p.id, 'spider.target-core': original.target.coreId, 'spider.target-terminal': original.target.terminalId } });
  boundary.rows = [original];
  const service = runtime.createService();
  const operations = () => createRoamPresentationOperations({ stateRoot: join(root, 'roam', 'placement'), hc, app: boundary.app as never, request: request => service.request(request) });
  if (scenario !== 'hosting restart') expect((await operations().prepareHandoff(original.sessionId, original.target)).status).not.toBe('refused');
  boundary.rows = [first];
  expect((await operations().presentReadyTarget(first.target)).status).toBe('pending');
  // The pane service remains running while the execution source has advanced.
  const before = (await runtime.store.read()).presentations[0];
  expect(before.target).toEqual(original.target);
  expect(await operations().prepareHandoff(first.sessionId, first.target)).toMatchObject({ status: 'pending', reason: 'presentation-conversion-pending', presentation: before });
  expect((await runtime.store.read()).slots).toEqual([{ session: 'session-1', space: 's1', tab: 'tb1' }]);
  absent = false; focused = true; boundary.rows = [second];
  const outcome = await operations().presentReadyTarget(second.target);
  expect(outcome).toMatchObject({ status: 'complete', presentation: { target: second.target, mode: 'proxy', slot: { space: 's1', tab: 'tb1' }, conversion: null } });
  expect((await runtime.store.read()).presentations).toHaveLength(1);
  expect(hc.run).toHaveBeenCalledTimes(scenario === 'hosting restart' ? 0 : 1);
  expect(commands.mock.calls.filter(([name]) => name === 'pane.focus')).toEqual([]);
});


test.each(['no Mac view', 'app closed', 'service down', 'core-only'] as const)('real production presentation ports preserve capture with %s', async scenario => {
  const { root, runtime, hc, config } = await fixture();
  execFileSync('git', ['init', '-q', root]); vi.spyOn(process, 'cwd').mockReturnValue(root);
  await mkdir(join(root, 'herdr'), { recursive: true });
  await mkdir(join(root, 'dist', 'herdr'), { recursive: true });
  await writeFile(join(root, 'dist', 'herdr', 'pane-endpoint.mjs'), 'export {};');
  await writeFile(join(root, 'herdr', 'installation.json'), JSON.stringify({ version: 1, packageRoot: root }), { mode: 0o600 });
  await writeFile(join(root, 'herdr', 'config.json'), JSON.stringify({ ...config, mode: scenario === 'core-only' ? 'core-only' : 'full' }), { mode: 0o600 });
  const row = sessionRow();
  row.target = { ...row.target, homeEpoch: 1, ...(scenario === 'no Mac view' ? {} : { coreId: 'core-local' as never, address: 'core-local/execution' as never, alias: null, machineId: null }) };
  row.machineKey = row.target.coreId;
  row.owner = { ...row.owner, terminal: { ...row.owner.terminal, coreId: row.target.coreId, address: row.target.address } };
  boundary.rows = [row];
  const slot = { space: 's1' as never, tab: 'tb1' as never, pane: 'old-pane' as never };
  const commands = vi.fn(async () => ({}));
  Object.assign(boundary.app, { ownerPlacement: async () => { throw new HerdrError('app-disconnected', 'App is absent'); }, focusedPane: async () => { throw new HerdrError('app-disconnected', 'App is absent'); }, command: commands });
  if (scenario === 'app closed' || scenario === 'service down') await runtime.store.update(state => ({ ...state, presentations: [{ ...presentation('captured'), target: row.target, role: 'agent', mode: 'native', slot, launch: 'acknowledged' }] }));
  const service = runtime.createService();
  // Only the socket boundary is replaced. Both the client and service use their real composition.
  const connect = vi.spyOn(paneSocket, 'connectPaneService').mockImplementation(async () => {
    if (scenario === 'service down') throw new HerdrError('service-unavailable', 'Service is absent');
    return { request: request => service.request(request), reconcile: () => service.reconcile(), stop: async () => {} };
  });
  const ports = createProductionRoamPresentationPorts(root); productionPorts.push(ports);
  const outcome = await ports.prepareHandoff(row.sessionId, row.target);
  expect(outcome).toMatchObject({ status: 'pending', reason: scenario === 'app closed' ? 'app-unavailable' : scenario === 'no Mac view' ? 'source-view-unavailable' : 'presentation-unavailable' });
  const state = await runtime.store.read();
  expect(state.slots).toEqual(['app closed', 'service down'].includes(scenario) ? [{ session: 'session-1', space: 's1', tab: 'tb1' }] : []);
  expect(state.presentations).toHaveLength(['app closed', 'service down'].includes(scenario) ? 1 : 0);
  if (scenario === 'core-only') { expect(await ports.resolveTarget({ sessionId: row.sessionId, machineId: 'machine-1', homeEpoch: 1, local: true })).toBeNull(); expect(connect).not.toHaveBeenCalled(); }
  if (scenario === 'app closed') {
    const { readPaneHandoff } = await import('../herdr/pane-handoff.js');
    expect(await readPaneHandoff(join(root, 'herdr', 'panes'), state.presentations[0])).toEqual({ source: slot, sourceFocused: false });
  }
  expect(hc.run).not.toHaveBeenCalled();
  expect(commands).not.toHaveBeenCalled();
});

test('a finished execution terminal cannot become a presentation destination', async () => {
  const { root, runtime, hc } = await fixture();
  const source = sessionRow(), destination = sessionRow('gen-2');
  destination.target = { ...destination.target, terminalId: 'finished' as never, address: 'core-remote/finished' as never, homeEpoch: 1 };
  boundary.rows = [destination];
  const p: PanePresentation = { ...presentation('not-finished'), target: source.target, role: 'agent', visibility: 'parked' };
  await runtime.store.update(state => ({ ...state, presentations: [p] }));
  boundary.facts.mockImplementation(async target => ({ ...facts({ target, id: target.terminalId } as PanePresentation), terminal: { ...facts(p).terminal, address: target.address, state: 'finished' } }));
  const service = runtime.createService();
  const operations = createRoamPresentationOperations({ stateRoot: join(root, 'roam', 'placement'), hc, app: boundary.app as never, request: request => service.request(request) });
  expect(await operations.presentReadyTarget(destination.target)).toMatchObject({ status: 'pending', reason: 'readiness-unavailable' });
  expect((await runtime.store.read()).presentations[0]).toEqual(p);
  expect(hc.run).not.toHaveBeenCalled();
});


test('a never-placed remote session advances its binding without waiting for a Mac view', async () => {
  const { root, runtime, hc } = await fixture();
  const row = sessionRow('gen-2'); row.target = { ...row.target, terminalId: 'moved' as never, address: 'core-remote/moved' as never, homeEpoch: 1 };
  boundary.rows = [row];
  const p: PanePresentation = { ...presentation('unplaced'), target: sessionRow().target, role: 'agent', slot: null, proxy: null, launch: 'none' };
  await runtime.store.update(state => ({ ...state, presentations: [p] }));
  const service = runtime.createService();
  const operations = createRoamPresentationOperations({ stateRoot: join(root, 'roam', 'placement'), hc, app: boundary.app as never, request: request => service.request(request) });
  expect(await operations.presentReadyTarget(row.target)).toMatchObject({ status: 'complete', presentation: { target: row.target, slot: null, proxy: null } });
  expect((await runtime.store.read()).presentations).toMatchObject([{ target: row.target, slot: null, proxy: null }]);
  expect(hc.run).not.toHaveBeenCalled();
});


test.each(['cli-timeout', 'missing-hc', 'owner-unplaced', 'unexpected transport error'])('handoff app lookup failure %s leaves durable pending conversion intent', async code => {
  const { root, runtime, hc } = await fixture();
  const row = sessionRow(); row.target = { ...row.target, coreId: 'core-local' as never, address: 'core-local/execution' as never, alias: null, machineId: null, homeEpoch: 1 };
  row.machineKey = row.target.coreId; row.owner = { ...row.owner, terminal: { ...row.owner.terminal, coreId: row.target.coreId, address: row.target.address } };
  boundary.rows = [row];
  const slot = { space: 's1' as never, tab: 'tb1' as never, pane: 'old-pane' as never };
  const p: PanePresentation = { ...presentation('capture-error'), role: 'agent', mode: 'native', target: row.target, slot, launch: 'acknowledged' };
  await runtime.store.update(state => ({ ...state, presentations: [p] }));
  const error = code === 'unexpected transport error' ? new Error(code) : new HerdrError(code, 'App lookup failed');
  Object.assign(boundary.app, { ownerPlacement: async () => { throw error; }, focusedPane: async () => { throw error; } });
  const service = runtime.createService();
  const operations = createRoamPresentationOperations({ stateRoot: join(root, 'roam', 'placement'), hc, app: boundary.app as never, request: request => service.request(request) });
  expect(await operations.prepareHandoff(row.sessionId, row.target)).toMatchObject({ status: 'pending', reason: 'app-unavailable', presentation: p });
  const { readPaneHandoff } = await import('../herdr/pane-handoff.js');
  expect(await readPaneHandoff(join(root, 'herdr', 'panes'), p)).toEqual({ source: slot, sourceFocused: false });
  expect((await runtime.store.read()).slots).toEqual([{ session: 'session-1', space: 's1', tab: 'tb1' }]);
  expect(hc.run).not.toHaveBeenCalled();
  expect(hc.kill).not.toHaveBeenCalled();
});

test('an exited proxy ends its finished session and a resumed session can move', async () => {
  const { root, runtime, hc } = await fixture();
  const old = sessionRow();
  const p: PanePresentation = { ...presentation('old-session'), role: 'agent', target: old.target, proxy: 'old-proxy' as never,
    slot: { space: 's1' as never, tab: 'tb1' as never, pane: 'old-pane' as never }, launch: 'acknowledged' };
  boundary.terminals.set('execution', { ...facts(p).terminal, state: 'finished' });
  boundary.terminals.set('old-proxy', { ...facts(p).terminal, address: 'old-proxy' as never, state: 'finished', labels: { 'spider.kind': 'pane-proxy', 'spider.pane-id': p.id } });
  boundary.facts.mockImplementation(async target => ({ ...facts({ target, id: target.terminalId } as PanePresentation),
    terminal: boundary.terminals.get(target.terminalId) ?? facts({ target, id: target.terminalId } as PanePresentation).terminal }));
  await runtime.store.update(state => ({ ...state, presentations: [p] }));
  const states: PanePresentation[][] = [];
  const update = runtime.store.update.bind(runtime.store);
  vi.spyOn(runtime.store, 'update').mockImplementation(async change => {
    const state = await update(change); states.push(structuredClone(state.presentations)); return state;
  });
  const service = runtime.createService();
  await service.reconcile();
  expect(states.some(items => items.some(item => item.id === p.id && item.visibility === 'ended'))).toBe(true);
  expect(states.flat().filter(item => item.id === p.id && item.visibility === 'parked')).toEqual([]);
  expect((await runtime.store.read()).presentations).toEqual([]);

  const resumed = sessionRow('gen-2');
  resumed.target = { ...resumed.target, terminalId: 'resumed' as never, address: 'core-remote/resumed' as never, homeEpoch: 1 };
  resumed.owner = { ...resumed.owner, terminal: { ...resumed.owner.terminal, terminalId: resumed.target.terminalId, address: resumed.target.address } };
  boundary.rows = [resumed];
  await service.reconcile();
  const operations = createRoamPresentationOperations({ stateRoot: join(root, 'roam', 'placement'), hc, app: boundary.app as never, request: request => service.request(request) });
  expect(await operations.prepareHandoff(resumed.sessionId, resumed.target)).toMatchObject({ status: 'pending', reason: 'source-view-unavailable' });
  expect((await runtime.store.read()).presentations).toMatchObject([{ target: { generation: 'gen-2' }, visibility: 'visible' }]);
});

test('a finished subagent target reconnects its existing view to a new target', async () => {
  const { runtime, hc } = await fixture();
  const row = sessionRow(); boundary.rows = [row];
  const ownerSlot = { space: 's1' as never, tab: 'tb1' as never, pane: 'owner-pane' as never };
  const viewSlot = { ...ownerSlot, pane: 'view-pane' as never };
  const placements = new Map<string, typeof ownerSlot>([['agent-proxy', ownerSlot]]);
  Object.assign(boundary.app, {
    ownerPlacement: async (address: string) => { const found = placements.get(address); if (!found) throw new HerdrError('owner-unplaced', 'Not placed'); return found; },
    tabTerminals: async () => [...placements.keys()],
    awaitPane: async (address: string) => { placements.set(address, viewSlot); return viewSlot.pane; },
    command: async (name: string, args: Record<string, string>) => { if (name === 'terminal.park') placements.delete(args.terminal); return {}; },
  });
  vi.mocked(hc.setLabels).mockImplementation(async (address, labels) => updateTerminalLabels(String(address), labels));
  const ownerPresentation: PanePresentation = { ...presentation('agent'), role: 'agent', target: row.target, proxy: 'agent-proxy' as never, slot: ownerSlot, launch: 'acknowledged' };
  await runtime.store.update(state => ({ ...state, presentations: [ownerPresentation] }));
  boundary.terminals.set('agent-proxy', { ...facts(ownerPresentation).terminal, address: 'agent-proxy' as never, labels: { 'spider.kind': 'pane-proxy' } });
  const view = (terminalId: string) => ({ ...row.target, kind: 'subagent' as const, terminalId: terminalId as never, address: `core-remote/${terminalId}` as never,
    runId: 'run-1' as never, identityLabels: { 'spider.view-generation': row.generation } });
  const first = view('viewer-1'), second = view('viewer-2');
  for (const target of [first, second]) boundary.terminals.set(target.terminalId, facts({ id: target.terminalId, target }).terminal);
  boundary.facts.mockImplementation(async target => ({ ...facts({ id: target.terminalId, target }),
    terminal: boundary.terminals.get(target.terminalId) ?? facts({ id: target.terminalId, target }).terminal }));
  let launches = 0;
  boundary.remote.mockImplementation(async (_machine, request) => {
    if (request.op === 'launch-viewer') return { version: 1, op: 'launch-viewer', target: launches++ === 0 ? first : second };
    if (request.op === 'stop-viewer' || request.op === 'renew-viewers') return { version: 1, op: request.op };
    if (request.op === 'list') return { version: 1, op: 'list', page: { version: 1, rows: [row], complete: true, next: null } };
    throw new Error('Unexpected remote effect');
  });
  const actor = boundary.auxiliaryActor!;
  expect(await actor.openPresented('subagent', 'run-1' as never, row.owner, { timeoutMs: 5000 })).toMatchObject({ viewer: 'proxy-1' });
  expect((await runtime.store.read()).presentations.find(item => item.role === 'subagent')?.target.terminalId).toBe('viewer-1');
  boundary.terminals.get('viewer-1')!.state = 'finished';
  await actor.tick();
  expect((await runtime.store.read()).presentations.find(item => item.role === 'subagent')).toMatchObject({ proxy: 'proxy-1', target: { terminalId: 'viewer-2' } });
  expect(launches).toBe(2);
});

test.each([
  ['recovers a claimed proxy after the destination changes', 'claimed'],
  ['recovers an uncertain proxy that appears after the destination changes', 'uncertain'],
  ['resumes recovery after a proxy label update fails', 'interrupted'],
  ['does not adopt ambiguous proxy launches', 'duplicate'],
  ['does not adopt a proxy with a different launch identity', 'foreign'],
  ['does not adopt a foreign launch with matching destination labels', 'foreign-current'],
  ['recovers the unique launch beside a foreign destination match', 'foreign-and-valid'],
] as const)('%s', async (_description, launch) => {
  const { root, runtime, hc } = await fixture();
  const slot = { space: 's1' as never, tab: 'tb1' as never, pane: 'old-pane' as never };
  let focused = slot;
  const placements = new Map<string, typeof slot>([['execution', slot]]);
  const commands: string[] = [];
  Object.assign(boundary.app, {
    focusedPane: async () => focused,
    ownerPlacement: async (address: string) => { const found = placements.get(address); if (!found) throw new HerdrError('owner-unplaced', 'Not placed'); return found; },
    tabTerminals: async () => [...placements.keys()],
    command: async (name: string, args: Record<string, string>) => {
      commands.push(name);
      if (name === 'terminal.keep') { focused = { ...slot, pane: 'replacement' as never }; placements.set(args.terminal, focused); }
      if (name === 'terminal.park') placements.delete(args.terminal);
      return {};
    },
  });
  let interrupted = launch === 'interrupted';
  vi.mocked(hc.setLabels).mockImplementation(async (address, labels) => {
    if (interrupted) { interrupted = false; throw new Error('Label update interrupted'); }
    updateTerminalLabels(String(address), labels);
  });
  const source = sessionRow(), first = sessionRow('gen-2'), second = sessionRow('gen-3');
  source.target = { ...source.target, coreId: 'core-local' as never, address: 'core-local/execution' as never, alias: null, machineId: null, homeEpoch: 1 };
  first.target = { ...first.target, terminalId: 'first' as never, address: 'core-remote/first' as never, homeEpoch: 2 };
  second.target = { ...second.target, coreId: 'core-second' as never, terminalId: 'second' as never, address: 'core-second/second' as never, alias: 'box-2.invalid', machineId: 'machine-2', homeEpoch: 3 };
  for (const row of [source, first, second]) {
    row.machineKey = row.target.coreId;
    row.owner = { ...row.owner, terminal: { ...row.owner.terminal, coreId: row.target.coreId, terminalId: row.target.terminalId, address: row.target.address } };
  }
  boundary.rows = [second];
  const p: PanePresentation = { ...presentation('old-launch'), mode: 'native', role: 'agent', target: source.target, slot, launch: launch === 'claimed' ? 'claimed' : 'uncertain',
    conversion: { state: 'waiting-focus', source: slot, sourceFocused: true, destination: first.target } };
  await runtime.store.update(state => ({ ...state, presentations: [p] }));
  boundary.terminals.set('execution', { ...facts(p).terminal, address: 'execution' as never });
  const addProxy = (address = 'old-proxy', operation = p.id) => boundary.terminals.set(address, { ...facts(p).terminal, address: address as never,
    labels: { 'spider.kind': 'pane-proxy', 'spider.pane-id': p.id, 'spider.pane-operation': operation, 'spider.target-core': first.target.coreId, 'spider.target-terminal': first.target.terminalId } });
  if (launch !== 'uncertain') addProxy('old-proxy', launch === 'foreign' || launch === 'foreign-current' ? 'other-operation' : p.id);
  if (launch === 'foreign-current') updateTerminalLabels('old-proxy', { 'spider.target-core': second.target.coreId, 'spider.target-terminal': second.target.terminalId });
  if (launch === 'foreign-and-valid') {
    addProxy('foreign-proxy', 'other-operation');
    updateTerminalLabels('foreign-proxy', { 'spider.target-core': second.target.coreId, 'spider.target-terminal': second.target.terminalId });
  }
  if (launch === 'duplicate') addProxy('another-proxy');
  const service = runtime.createService();
  const operations = createRoamPresentationOperations({ stateRoot: join(root, 'roam', 'placement'), hc, app: boundary.app as never, request: request => service.request(request) });
  if (launch === 'duplicate' || launch === 'foreign' || launch === 'foreign-current') {
    expect(await operations.presentReadyTarget(second.target)).toMatchObject({ status: 'pending' });
    expect(placements.has('execution')).toBe(true);
    expect(hc.setLabels).not.toHaveBeenCalled();
    expect(hc.run).not.toHaveBeenCalled();
    expect(commands).toEqual([]);
    return;
  }
  if (launch === 'uncertain') {
    expect(await operations.presentReadyTarget(second.target)).toMatchObject({ status: 'pending', reason: 'conversion-proxy-uncertain' });
    expect(placements.has('execution')).toBe(true);
    addProxy();
  }
  if (launch === 'interrupted') {
    expect(await operations.presentReadyTarget(second.target)).toMatchObject({ status: 'pending' });
    expect((await runtime.store.read()).presentations[0]).toMatchObject({ proxy: 'old-proxy', launch: 'acknowledged' });
    expect(placements.has('execution')).toBe(true);
  }
  expect(await operations.presentReadyTarget(second.target)).toMatchObject({ status: 'complete', presentation: { target: second.target, proxy: 'old-proxy', conversion: null } });
  expect(boundary.terminals.get('old-proxy')?.labels).toMatchObject({ 'spider.target-core': second.target.coreId, 'spider.target-terminal': second.target.terminalId });
  expect(placements.has('execution')).toBe(false);
  expect(commands).toEqual(['terminal.keep', 'terminal.park']);
  expect(hc.run).not.toHaveBeenCalled();
  if (launch === 'foreign-and-valid') expect(boundary.terminals.get('foreign-proxy')?.labels['spider.pane-operation']).toBe('other-operation');
});

test('remote program creation closes its waiting tab when ls cannot prove the mod pane', async () => {
  const { runtime, hc } = await fixture();
  const app = installPlacementApp();
  boundary.app.focusedPane = async () => null;
  const result = await runtime.createService().request({ version: 1, op: 'open', operationId: 'remote-open', machineKey: 'box-1.invalid', coreId: 'core-remote' as never, machineId: 'machine-1' as never,
    intent: { operationId: 'remote-open', space: 'work' as never, place: 'tab', anchor: null, program: { kind: 'shell' } } });
  expect(result).toMatchObject({ outcome: { status: 'pending', reason: 'target-launch-uncertain' } });
  expect(app.command).toHaveBeenCalledWith('tab.new', expect.objectContaining({ mod: 'spider-pane-waiting' }));
  expect(app.ls().spaces.find(space => space.id === 'work')?.tabs.map(tab => tab.id)).toEqual(['remembered']);
  expect(hc.run).not.toHaveBeenCalled();
});

test.each([{ title: '', name: null }, { title: '   ', name: null }, { title: 'Example', name: 'Example' }])('opening a pane with core title "$title" succeeds when the focused program has finished', async ({ title, name }) => {
  const { runtime, hc } = await fixture();
  boundary.title = title;
  const slot = { space: 's1' as never, tab: 'tb1' as never, pane: 'old-pane' as never };
  const finished: PanePresentation = { ...presentation('finished-program'), proxy: 'finished-proxy' as never, slot, launch: 'acknowledged' };
  await runtime.store.update(state => ({ ...state, presentations: [finished] }));
  boundary.facts.mockImplementation(async target => {
    const value = facts({ id: target.terminalId, target } as PanePresentation);
    return target.terminalId === finished.target.terminalId ? { ...value, currentCwd: null, terminal: { ...value.terminal, state: 'finished' } } : value;
  });
  Object.assign(boundary.app, {
    focusedPane: async () => slot,
    tabPanes: async () => [{ pane: slot.pane, terminal: finished.proxy }],
    listSpaces: async () => [{ id: 's1', name: 'Work', machine: null, tabs: [{ id: 'tb1', name: 'Work' }] }],
    ownerPlacement: async () => ({ space: 's1', tab: 'new-tab', pane: 'new-pane' }),
    command: async (name: string) => {
      if (name !== 'tab.new') throw new Error('Unexpected app command');
      boundary.terminals.set('new-terminal', { ...facts(finished).terminal, address: 'new-terminal' as never, state: 'live', labels: { 'spider.pane-operation': 'open-after-finished' } });
      return { tab: 'new-tab', pane: 'new-pane', terminal: 'new-terminal' };
    },
  });
  const result = await runtime.createService().request({ version: 1, op: 'open', operationId: 'open-after-finished', machineKey: 'core-local', coreId: 'core-local' as never, machineId: null,
    intent: { operationId: 'open-after-finished', space: 's1' as never, place: 'tab', anchor: null, program: { kind: 'shell' } } });
  expect(result).toMatchObject({ outcome: { status: 'complete', reason: 'native-presented', presentation: { target: { terminalId: 'new-terminal', name } } } });
  expect(hc.setLabels).toHaveBeenCalledWith('new-terminal', { 'spider.pane-operation': 'open-after-finished' });
});
test('the target parser still rejects an empty name and accepts an absent name', () => {
  expect(() => parsePaneTarget({ ...presentation('plain').target, name: '' })).toThrow('Invalid pane text');
  expect(parsePaneTarget({ ...presentation('plain').target, name: null }).name).toBeNull();
});
test('rejects a raw empty machine label but keeps fallbacks for cleaned-away text', () => {
  const machine = { key: 'core-local', alias: null, coreId: 'core-local', machineId: null, state: 'connected' };
  const snapshot = { version: 1, kind: 'snapshot', complete: true, omittedRows: 0, revision: 1, presentations: [], targetFacts: {}, rows: [] };
  const zeroWidth = '\u200b\u2060';
  expect.soft(() => parsePaneServiceReply({ ...snapshot, machines: [{ ...machine, label: '' }] })).toThrow('Invalid pane text');
  expect.soft(parsePaneServiceReply({ ...snapshot, machines: [{ ...machine, label: zeroWidth }] })).toMatchObject({ machines: [{ label: '(unknown machine)' }] });
  expect.soft(parsePaneTarget({ ...presentation('plain').target, name: zeroWidth }).name).toBeNull();
});
