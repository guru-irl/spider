// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import fs, { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join, sep } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { paths } from '@spider/db-core';
import { projectNavigation } from '../../../herdr/assets/shared/navigation.js';
import { createHerdrHarness, type FakeStep } from '../../../herdr/src/__tests__/isolated.js';
import { parseHerdrConfig } from '../../../herdr/src/config.js';
import * as appCli from '../../../herdr/src/client/cli-transport.js';
import * as argvClient from '../../../herdr/src/client/argv-client.js';
import * as hcCli from '../../../herdr/src/client/hc.js';
import * as liveness from '../../../herdr/src/client/liveness.js';
import { HerdrError } from '../../../herdr/src/client/parse.js';
import { HERDR_LABELS, HerdrLabelContract, type CoreIdentity, type HcClient, type TerminalAddress, type TerminalSummary } from '../../../herdr/src/contracts.js';
import { encodeRemotePaneRequest, paneAddress, parsePaneInventoryPage, parsePaneTerminal, parseRemotePaneRequest } from '../../../herdr/src/panes/codec.js';
import * as paneHc from '../../../herdr/src/panes/hc.js';
import { createPaneInventoryCache } from '../../../herdr/src/panes/inventory.js';
import { readPaneBinding } from '../../../herdr/src/panes/store.js';
import * as processIdentity from '../../../subagents/src/process-identity.js';
import type { PaneAgentRow, PanePresentation, PaneServiceSnapshot, RemotePaneReply, RemotePaneRequest } from '../../../herdr/src/panes/types.js';
import { handleRemotePaneRequest, type PaneEndpointPorts } from '../herdr/pane-endpoint.js';
import { createPaneRuntime, type PaneRuntime } from '../herdr/pane-runtime.js';
import { createPaneSourceEffects } from '../herdr/pane-source.js';

const endpointBytes = Buffer.from('fake pane endpoint');
const buildDigest = createHash('sha256').update(endpointBytes).digest('hex');
const machineKey = 'remote.invalid';
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  try { for (const close of cleanup.splice(0).reverse()) await close(); }
  finally { vi.restoreAllMocks(); vi.useRealTimers(); }
});

async function fixture(paneSource: boolean, { localSource = true } = {}) {
  const h = await createHerdrHarness('fake');
  cleanup.push(() => h.close());
  await h.start();
  const config = parseHerdrConfig({ mode: 'full', app: { binary: h.appBinary, home: h.directories.app },
    core: { binary: h.hcBinary, config: join(h.root, 'core.toml') }, globalRoot: h.directories.global,
    agentDirectory: h.directories.agent, shellRc: join(h.root, 'shellrc'), automaticSubagentPanes: true, paneSource: localSource,
    machines: [{ name: machineKey, paneSource, nodePath: process.execPath, runtime: { directory: h.directories.remote, commands: {} } }], spaces: [] });
  const configPath = join(config.globalRoot, 'herdr/config.json');
  await mkdir(join(config.globalRoot, 'herdr'), { recursive: true });
  const setSource = (enabled: boolean, localEnabled = localSource) => writeFile(configPath, JSON.stringify({ ...config, paneSource: localEnabled, machines: [{ ...config.machines[0], paneSource: enabled }] }));
  await setSource(paneSource);
  const helperDir = join(h.root, 'dist', 'herdr');
  await mkdir(helperDir, { recursive: true });
  await writeFile(join(helperDir, 'cli.mjs'), 'setInterval(() => {}, 1000);');
  const input = { config, hc: h.hc, env: h.localEnv, packageRoot: h.root, endpointBytes,
    readSourceConfig: async () => parseHerdrConfig(JSON.parse(await readFile(configPath, 'utf8'))) };
  const start = () => {
    const runtime = createPaneRuntime(input);
    cleanup.push(() => runtime.dispose());
    const service = runtime.createService();
    return { runtime, service, snapshot: async (): Promise<PaneServiceSnapshot> => {
      const reply = await service.request({ version: 1, op: 'snapshot', operationId: 'snapshot' });
      if (reply.kind !== 'snapshot') throw new Error('Expected a pane snapshot');
      return reply;
    } };
  };
  const paneRoot = join(config.globalRoot, 'herdr/panes');
  const remoteCore = (await h.remoteHc.identity()).coreId;
  const run = (side: 'local' | 'remote', labels: Record<string, string> = {}) => (side === 'remote' ? h.remoteHc : h.hc).run({
    argv: [process.execPath, '-e', 'setInterval(()=>{},1000)'], cwd: h.root, labels, parent: null, outliveParent: true, background: true, noNotify: true,
  });
  const execution = await run('remote');
  const facts = parsePaneTerminal(await h.cli(['get', execution.address, '--json'], 'remote'));
  const row: Extract<PaneAgentRow, { unavailableReason: null }> = {
    sessionId: 'remote-session' as never, generation: 'remote-generation' as never, name: 'Remote session', status: 'working',
    machineKey: remoteCore, unavailableReason: null, updatedAt: 1, children: [], consoles: [],
    owner: { sessionId: 'remote-session' as never, generation: 'remote-generation' as never, name: 'Remote session', cwd: h.root, sessionFile: null,
      terminal: { ...(await h.remoteHc.identity()), terminalId: execution.address as never, address: `${remoteCore}/${execution.address}` as never } },
    target: { coreId: remoteCore, terminalId: execution.address as never, address: `${remoteCore}/${execution.address}` as never,
      createdMs: facts.createdMs, identityLabels: {}, alias: null, machineId: null, kind: 'session', sessionId: 'remote-session' as never,
      generation: 'remote-generation' as never, homeEpoch: 0, runId: null, consoleId: null, name: 'Remote session', cwd: h.root },
  };
  function reply(request: RemotePaneRequest, response: RemotePaneReply): FakeStep {
    return { argvPrefix: ['exec'], argvIncludes: [encodeRemotePaneRequest(request)], reply: response };
  }
  const listRequest = { version: 1, op: 'list', cursor: null, consoleCores: localSource ? [h.localCoreId!] : [] } as const;
  const list = (name = row.name, consoles = row.consoles) => [
    reply({ version: 1, op: 'handshake', protocol: 1, buildDigest }, { version: 1, op: 'handshake', protocol: 1, buildDigest }),
    reply(listRequest, { version: 1, op: 'list', page: { version: 1, rows: [{ ...row, name, consoles }], next: null, complete: true } }),
  ];
  await h.scenario({ steps: list() });
  const remoteCalls = async () => (await h.calls()).filter(({ argv }) => argv.some(arg => arg === remoteCore || arg === machineKey || arg.startsWith('--on=' + remoteCore) || arg.startsWith(remoteCore + '/') || arg.startsWith(machineKey + '/')));
  const panel = (paneSnapshot: PaneServiceSnapshot) => projectNavigation({ paneSnapshot, coreId: h.localCoreId!, destination: null,
    agents: [], terminals: [], panes: [], spaces: [], feeds: [], contract: HerdrLabelContract, machines: [], now: Date.now(), completedRows: 10, completedHours: 24 });
  return { h, config, setSource, start, remoteCalls, remoteCore, row, paneRoot, list, listRequest, reply, run, panel };
}

test('an opted-out remote gets no pane calls across multiple passes', async () => {
  const f = await fixture(false), { service, snapshot } = f.start();
  const before = (await f.remoteCalls()).length;
  for (let i = 0; i < 3; i++) await service.reconcile();
  expect((await f.remoteCalls()).slice(before)).toEqual([]);
  expect((await snapshot()).machines.map(machine => machine.key)).not.toContain(machineKey);
});

test('the local source does not probe retained consoles on an opted-out destination', async () => {
  const f = await fixture(false);
  const owner = f.h.owner!;
  await writeFile(join(f.h.root, 'dist', 'herdr', 'remote-runtime.mjs'), 'synthetic runtime');
  const effects = createPaneSourceEffects({ config: f.config, source: { readFeed: async () => null }, hc: f.h.hc,
    resolveOwner: async () => owner, packageRoot: f.h.root, env: f.h.localEnv });
  const before = (await f.remoteCalls()).length;
  expect(await effects.readConsoles(owner)).toEqual([]);
  expect((await f.remoteCalls()).slice(before).map(({ argv }) => argv.slice(0, 4))).toEqual([]);
});

test('a remote source honors the caller’s console core selection before probing', async () => {
  const f = await fixture(true), owner = f.h.owner!;
  await writeFile(join(f.h.root, 'dist', 'herdr', 'remote-runtime.mjs'), 'synthetic runtime');
  const effects = createPaneSourceEffects({ config: f.config, source: { readFeed: async () => null }, hc: f.h.hc,
    resolveOwner: async () => owner, packageRoot: f.h.root, env: f.h.localEnv });
  const before = (await f.remoteCalls()).length;
  expect(await effects.readConsoles(owner, [])).toEqual([]);
  expect((await f.remoteCalls()).slice(before).map(({ argv }) => argv.slice(0, 4))).toEqual([]);
});

test('the first opt-out pass drops cached inventory and the panel row, then opt-in reads fresh inventory', async () => {
  const f = await fixture(true), { service, snapshot } = f.start();
  const cache = createPaneInventoryCache(f.paneRoot);
  await service.reconcile();
  const before = await snapshot();
  expect(before.rows).toMatchObject([{ machineKey, name: 'Remote session' }]);
  expect(f.panel(before)).toMatchObject([{ name: 'Remote session', status: 'working' }]);
  expect(await cache.readCache(machineKey)).not.toBeNull();

  await f.setSource(false);
  await service.reconcile();
  const after = await snapshot();
  expect.soft(after.rows).toEqual([]);
  expect.soft(f.panel(after)).toEqual([]);
  expect.soft(await cache.readCache(machineKey)).toBeNull();

  await f.h.scenario({ steps: f.list('Fresh session') });
  const calls = (await f.remoteCalls()).length;
  await f.setSource(true);
  await service.reconcile();
  expect((await f.remoteCalls()).slice(calls).some(({ argv }) => argv.includes(encodeRemotePaneRequest(f.listRequest)))).toBe(true);
  expect((await snapshot()).rows).toMatchObject([{ name: 'Fresh session' }]);
});

test('local opt-out hides cached consoles from a still-enabled source whose refresh fails', async () => {
  const f = await fixture(true), { service, snapshot } = f.start();
  const coreId = f.h.localCoreId!, terminalId = f.h.owner!.terminal.terminalId;
  const consoleId = ('console-' + 'a'.repeat(64)) as never;
  const console = { machineKey: coreId, consoleId, name: 'Local console', target: { ...f.row.target, coreId, terminalId,
    address: `${coreId}/${terminalId}` as never, kind: 'console' as const, consoleId } };
  await f.h.scenario({ steps: f.list(f.row.name, [console]) });
  await service.reconcile();
  expect((await snapshot()).rows[0].consoles).toMatchObject([{ consoleId }]);
  const cache = createPaneInventoryCache(f.paneRoot);
  expect(await cache.readCache(coreId)).not.toBeNull();

  await f.setSource(true, false);
  await f.h.scenario({ steps: [{ argvPrefix: ['exec'], exitCode: 1, stderr: 'fixture endpoint unavailable' }] });
  await service.reconcile();
  const after = await snapshot();
  expect(after.rows).toMatchObject([{ machineKey, status: 'unreachable', consoles: [] }]);
  expect(f.panel(after).some(target => target.kind === 'console')).toBe(false);
  expect(await cache.readCache(coreId)).toBeNull();
  expect(after.machines.map(machine => machine.key)).toEqual([machineKey]);
});

test('startup with an opt-out drops the previous helper’s cache and owner binding', async () => {
  const f = await fixture(true), first = f.start();
  await first.service.reconcile();
  const [registered] = (await first.runtime.store.read()).presentations;
  expect(registered?.target.sessionId).toBe(f.row.sessionId);
  await first.runtime.dispose();

  await f.setSource(false);
  const restarted = f.start();
  const calls = (await f.remoteCalls()).length;
  const initial = await restarted.snapshot();
  expect.soft(f.panel(initial)).toEqual([]);
  expect.soft(initial.presentations).toEqual([]);
  await restarted.service.reconcile();
  expect.soft((await restarted.snapshot()).rows).toEqual([]);
  expect.soft(await createPaneInventoryCache(f.paneRoot).readCache(machineKey)).toBeNull();
  expect.soft(await readPaneBinding(f.paneRoot, registered.id)).toBeNull();
  expect.soft((await f.remoteCalls()).slice(calls)).toEqual([]);
});

async function displayFixture() {
  const base = paths.scratch('global');
  await mkdir(base, { recursive: true });
  const root = mkdtempSync(join(base, 'pane-optout-'));
  let runtime: PaneRuntime | undefined, disposal: Promise<void> | undefined;
  const dispose = () => disposal ??= runtime?.dispose() ?? Promise.resolve();
  // Keep the writes, locks and atomic renames. No case tests crash durability.
  const openFile = fs.open;
  const openSpy = vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
    const handle = await openFile(...args);
    if (typeof args[0] === 'string' && args[0].startsWith(root + sep)) handle.sync = async () => {};
    return handle;
  });
  cleanup.push(async () => {
    try { await dispose(); }
    finally {
      openSpy.mockRestore();
      syncBuiltinESMExports();
      await rm(root, { recursive: true, force: true });
    }
  });
  syncBuiltinESMExports();

  const local: CoreIdentity = { coreId: 'core-local' as CoreIdentity['coreId'], socket: join(root, 'local.sock'), sessionNamespace: 'local' };
  const remote: CoreIdentity = { coreId: 'core-remote' as CoreIdentity['coreId'], socket: join(root, 'remote.sock'), sessionNamespace: 'remote' };
  const env = { HC_SOCKET: local.socket, HC_SESSION: local.sessionNamespace };
  const config = parseHerdrConfig({ mode: 'full', app: { binary: join(root, 'app'), home: join(root, 'app-home') },
    core: { binary: join(root, 'hc'), config: join(root, 'core.toml') }, globalRoot: root, agentDirectory: join(root, 'agent'),
    shellRc: join(root, 'shellrc'), automaticSubagentPanes: true, paneSource: false, spaces: [], machines: [
      { name: machineKey, paneSource: true, nodePath: join(root, 'node'), runtime: { directory: root, commands: {} } },
    ] });
  let sourceEnabled = true;
  const readSourceConfig = async () => ({ ...config, machines: [{ ...config.machines[0], paneSource: sourceEnabled }] });

  const ownerProxy = paneAddress('t1'), waiter = paneAddress('t2');
  const slot = { space: 's1', tab: 'tb1', pane: 'p1' } as NonNullable<PanePresentation['slot']>;
  const sessionId = 'remote-session', generation = 'remote-generation', runId = 'viewer-1';
  const terminal = (address: TerminalAddress, labels: TerminalSummary['labels'] = {}): TerminalSummary => ({
    address, labels, state: 'live', cols: 80, rows: 24, parent: null, status: null, exitCode: null, reason: null, signal: null, finishedAt: null,
  });
  const execution = terminal(paneAddress(`${remote.coreId}/agent`));
  const viewer = terminal(paneAddress(`${remote.coreId}/viewer`), { 'spider.view-generation': generation });
  const target = { coreId: remote.coreId, createdMs: 1, alias: null, machineId: null, homeEpoch: 0,
    consoleId: null, sessionId, generation, name: 'Remote session', cwd: root };
  const page = parsePaneInventoryPage({ version: 1, next: null, complete: true, rows: [{
    sessionId, generation, name: target.name, status: 'working', machineKey: remote.coreId, unavailableReason: null, updatedAt: 1, children: [], consoles: [],
    owner: { sessionId, generation, name: target.name, cwd: root, sessionFile: null,
      terminal: { ...remote, terminalId: 'agent', address: execution.address } },
    target: { ...target, kind: 'session', runId: null, terminalId: 'agent', address: execution.address, identityLabels: execution.labels },
  }] });
  const row = page.rows[0];
  if (!row.owner || !row.target) throw new Error('Fixture session must be available');
  const owner = row.owner;
  const viewerTarget = { ...row.target, kind: 'subagent' as const, runId: runId as NonNullable<typeof row.target.runId>, terminalId: 'viewer' as typeof row.target.terminalId,
    address: viewer.address, identityLabels: viewer.labels };
  const calls: (RemotePaneRequest | { op: 'get' | 'kill' | 'rm'; address: TerminalAddress })[] = [];
  const terminals = new Map([[ownerProxy, terminal(ownerProxy)], [execution.address, execution]]);
  const get = (address: TerminalAddress) => {
    const found = terminals.get(address);
    if (!found) throw new HerdrError('not_found', `No fixture terminal ${address}`);
    return found;
  };
  const ready = { status: 'complete' as const, reason: 'complete', presentation: null };
  const unexpected = () => { throw new Error('Unexpected fixture operation'); };
  let leaseId: string | null = null;
  const endpoint: PaneEndpointPorts = {
    protocol: 1, buildDigest, resolveOwner: async () => owner,
    async listRows(cursor, consoleCores) {
      expect(cursor).toBeNull();
      expect(consoleCores).toEqual([]);
      return page;
    },
    async launchViewer(_owner, request) {
      expect(request.runId).toBe(runId);
      if (leaseId !== null && request.leaseId !== leaseId) throw new Error('Fixture viewer already has a lease');
      leaseId = request.leaseId;
      terminals.set(viewer.address, viewer);
      return viewerTarget;
    },
    async renewViewers(leases) {
      expect(leases).toEqual([{ leaseId, generation }]);
      return ready;
    },
    async stopViewer(id) {
      expect(id).toBe(leaseId);
      leaseId = null;
      terminals.set(viewer.address, { ...viewer, state: 'finished' });
      return ready;
    },
    locateFolder: unexpected, resolveFolder: unexpected, openConsole: unexpected, closeSession: unexpected,
  };
  vi.spyOn(argvClient, 'createArgvClient').mockReturnValue({ run: unexpected, async exec(on, argv) {
    expect(on).toBe(remote.coreId);
    // Every call carries the Mac build digest, which the source bootstrap pins.
    expect(argv[3]).toBe(buildDigest);
    const request = parseRemotePaneRequest(JSON.parse(argv.at(-1)!));
    calls.push(request);
    return Buffer.from(JSON.stringify(await handleRemotePaneRequest(request, endpoint)));
  } });
  vi.spyOn(liveness, 'isCoreAvailable').mockResolvedValue(true);
  vi.spyOn(processIdentity, 'processStartTime').mockImplementation(pid => pid === process.pid ? 'fixture-process' : null);
  vi.spyOn(hcCli, 'invokeCli').mockImplementation(async (_binary, args) => {
    if (args[0] === 'machine' && args[1] === 'ls') return { machines: [{ id: remote.coreId, name: machineKey, state: 'connected' }] };
    if (args[0] === 'server' && args[1] === 'status') return { core: { id: local.coreId }, version: '0.1.16' };
    if (args[0] !== 'get') return unexpected();
    const address = paneAddress(args[1]);
    calls.push({ op: 'get', address });
    const row = get(address);
    return { ...row, exit_code: row.exitCode, finished_ms: row.finishedAt, created_ms: 1 };
  });

  // Model the app's acknowledgement of placement labels and parking. Keep the
  // real app client, so placement still has to read and match its layout.
  const placed = new Map([[ownerProxy, slot.pane]]);
  vi.spyOn(appCli, 'invokeCli').mockImplementation(async (_binary, args) => {
    if (args[0] === 'ls') return { spaces: [{ id: slot.space, tabs: [{ id: slot.tab,
      terminals: [...placed].map(([terminal, pane]) => ({ terminal, pane })),
    }] }] };
    if (args[0] === 'do' && args[1] === 'terminal.park' && args[2] === '--terminal') {
      expect(args[3]).toBe(waiter);
      placed.delete(waiter);
      return {};
    }
    return unexpected();
  });
  const hc: HcClient = {
    identity: async () => local, caller: unexpected, machines: unexpected, read: unexpected, fileRead: unexpected, fileWrite: unexpected,
    async run({ labels, on }) {
      expect(on).toBeUndefined();
      if (terminals.has(waiter)) throw new Error('Fixture waiter already exists');
      terminals.set(waiter, terminal(waiter, labels));
      return { coreId: local.coreId, address: waiter };
    },
    async get(address) { if (address.includes('/')) calls.push({ op: 'get', address }); return get(address); },
    async kill(address) {
      if (address.includes('/')) calls.push({ op: 'kill', address });
      terminals.set(address, { ...get(address), state: 'finished' });
    },
    async rm(address) {
      if (address.includes('/')) calls.push({ op: 'rm', address });
      terminals.delete(address);
    },
    async setLabels(address, labels) {
      const current = get(address), next = { ...current.labels };
      for (const [key, value] of Object.entries(labels)) {
        if (value === null) delete next[key]; else next[key] = value;
      }
      terminals.set(address, { ...current, labels: next });
      if (address === waiter && next[HERDR_LABELS.space] === slot.space && next[HERDR_LABELS.tab] === slot.tab) {
        placed.set(waiter, 'p2' as typeof slot.pane);
      }
    },
    events() {
      // Observers get the state at subscription. These cases drive explicit
      // command acknowledgements, not the independent removal event stream.
      let disposed = false;
      return {
        ready: Promise.resolve(), lookup: async address => terminals.get(address) ?? null,
        subscribe(listener) {
          let subscribed = true;
          queueMicrotask(() => { if (subscribed && !disposed) listener({ type: 'snapshot', seq: 0, terminals: [...terminals.values()] }); });
          return () => { subscribed = false; };
        },
        dispose() { disposed = true; },
      };
    },
  };
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
  runtime = createPaneRuntime({ config, hc, env, packageRoot: root, endpointBytes, readSourceConfig });
  const service = runtime.createService();
  await service.reconcile();
  const [registration] = (await runtime.store.read()).presentations;
  expect(registration?.target.sessionId).toBe(sessionId);
  await runtime.store.update(state => ({ ...state, presentations: [{ ...registration, proxy: ownerProxy, slot, launch: 'acknowledged' }] }));
  const request = { version: 1, op: 'open-auxiliary', operationId: 'open-viewer', sessionId: owner.sessionId,
    generation: owner.generation, view: { kind: 'subagent', runId: viewerTarget.runId }, mode: 'automatic' } as const;
  return { runtime, service, dispose, calls, viewer, waiter, get, paneRoot: join(root, 'herdr/panes'),
    open: () => service.request(request), disableSource: () => { sourceEnabled = false; },
    nextLeaseTick: () => vi.setSystemTime(Date.now() + 6000), waiterExists: () => terminals.has(waiter), waiterPlaced: () => placed.has(waiter),
  };
}

function holdViewerProbe(address: TerminalAddress) {
  let markStarted!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { markStarted = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  const readTerminal = paneHc.readPaneTerminal;
  const spy = vi.spyOn(paneHc, 'readPaneTerminal').mockImplementation(async (route, ports) => {
    if (route.address === address) {
      spy.mockRestore();
      markStarted();
      await held;
    }
    return readTerminal(route, ports);
  });
  cleanup.push(async () => { spy.mockRestore(); release(); });
  return { started, release };
}

test('opt-out releases a live display’s local owner and lease without remote cleanup or renewal', async () => {
  const f = await displayFixture();
  const open = await f.open();
  expect(open, JSON.stringify(open)).toMatchObject({ outcome: { status: 'complete', presentation: { proxy: f.waiter, target: { terminalId: 'viewer' } } } });
  // Open queues a refresh. Drain it before moving the clock used by store locks.
  await f.service.reconcile();
  const auxiliary = (await f.runtime.store.read()).presentations.find(item => item.role === 'subagent')!;
  f.nextLeaseTick();
  await f.service.reconcile();
  f.nextLeaseTick();
  await f.service.reconcile();
  expect(f.calls.map(({ op }) => op)).toContain('renew-viewers');

  const probe = holdViewerProbe(f.viewer.address);
  f.nextLeaseTick();
  const renewal = f.service.reconcile();
  let calls: number;
  try {
    await Promise.race([probe.started, renewal.then(() => { throw new Error('Expected the enabled viewer to be probed'); })]);
    f.disableSource();
    calls = f.calls.length;
  } finally {
    probe.release();
    await renewal;
  }
  f.nextLeaseTick();
  await f.service.reconcile();
  f.nextLeaseTick();
  await f.service.reconcile();
  await f.dispose();
  expect.soft(f.calls.slice(calls)).toEqual([]);
  expect.soft((await f.runtime.store.read()).presentations).toEqual([]);
  expect.soft(await readPaneBinding(f.paneRoot, auxiliary.id)).toBeNull();
  expect.soft(await readdir(join(f.paneRoot, 'waiting'))).toEqual([]);
  expect.soft(f.get(f.viewer.address)).toMatchObject({ state: 'live' });
});

test.each(['enabled', 'opted out'] as const)('dispose drains a pending viewer open when its source is %s', async source => {
  const f = await displayFixture();
  const probe = holdViewerProbe(f.viewer.address);
  const opening = f.open();
  let disposal: Promise<void> | undefined;
  let calls: number;
  let waitingId: string;
  let launch: Extract<RemotePaneRequest, { op: 'launch-viewer' }>;
  try {
    await Promise.race([probe.started, opening.then(reply => { throw new Error(`Open settled before viewer probe: ${JSON.stringify(reply)}`); })]);
    // The source has launched the lease but the local display is not bound yet.
    await vi.advanceTimersByTimeAsync(4000);
    expect(await opening).toMatchObject({ outcome: { status: 'pending', reason: 'operation-in-progress', presentation: null } });
    const launchCall = f.calls.find(call => call.op === 'launch-viewer');
    if (!launchCall) throw new Error('Pending open did not launch a viewer lease');
    launch = launchCall;
    expect(f.waiterPlaced()).toBe(true);
    const waiting = await readdir(join(f.paneRoot, 'waiting'));
    expect(waiting).toHaveLength(1);
    waitingId = waiting[0].replace(/\.json$/, '');
    if (source === 'opted out') f.disableSource();
    calls = f.calls.length;
    disposal = f.dispose();
    expect(f.calls.slice(calls)).toEqual([]);
  } finally {
    probe.release();
    await disposal;
  }
  const after = f.calls.slice(calls);
  if (source === 'enabled') {
    // A cached handshake may skip the second handshake; the stop must still reach the endpoint.
    expect(after.map(({ op }) => op).filter((op: string) => op !== 'handshake')).toEqual(['get', 'stop-viewer']);
    expect(after.at(-1)).toMatchObject({ op: 'stop-viewer', leaseId: launch.leaseId });
    expect(f.get(f.viewer.address)).toMatchObject({ state: 'finished' });
  } else {
    expect(after).toEqual([]);
    expect(f.get(f.viewer.address)).toMatchObject({ state: 'live' });
    expect((await f.runtime.store.read()).presentations.some(row => row.role === 'subagent')).toBe(false);
    expect(await readPaneBinding(f.paneRoot, waitingId)).toBeNull();
  }
  expect(f.waiterPlaced()).toBe(false);
  expect(f.waiterExists()).toBe(false);
  expect(await readdir(join(f.paneRoot, 'waiting'))).toEqual([]);
});
