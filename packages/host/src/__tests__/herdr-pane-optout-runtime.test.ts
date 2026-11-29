// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { projectNavigation } from '../../../herdr/assets/shared/navigation.js';
import { createHerdrHarness, type FakeStep } from '../../../herdr/src/__tests__/isolated.js';
import { parseHerdrConfig } from '../../../herdr/src/config.js';
import { HerdrLabelContract } from '../../../herdr/src/contracts.js';
import { encodeRemotePaneRequest, parsePaneTerminal } from '../../../herdr/src/panes/codec.js';
import * as paneHc from '../../../herdr/src/panes/hc.js';
import { createPaneInventoryCache } from '../../../herdr/src/panes/inventory.js';
import { readPaneBinding } from '../../../herdr/src/panes/store.js';
import type { PaneAgentRow, PanePresentation, PaneServiceSnapshot, RemotePaneReply, RemotePaneRequest } from '../../../herdr/src/panes/types.js';
import { createPaneRuntime } from '../herdr/pane-runtime.js';
import { createPaneSourceEffects } from '../herdr/pane-source.js';

const endpointBytes = Buffer.from('fake pane endpoint');
const buildDigest = createHash('sha256').update(endpointBytes).digest('hex');
const machineKey = 'remote.invalid';
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  try { for (const close of cleanup.splice(0).reverse()) await close(); }
  finally { vi.useRealTimers(); }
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

test('opt-out releases a live display’s local owner and lease without remote cleanup or renewal', async () => {
  const now = Date.now.bind(Date);
  let advance = 0;
  vi.spyOn(Date, 'now').mockImplementation(() => now() + advance);
  const f = await fixture(true, { localSource: false });
  // Drive renewal through reconcile. The only source's inventory settles
  // before its lease tick, so no unrelated list can cross the call snapshot.
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const { service, runtime } = f.start();
  await service.reconcile();
  const [registration] = (await runtime.store.read()).presentations;
  const ownerProxy = f.h.owner!.terminal.address;
  const waiter = 't2'; // The fixture starts with a single local terminal, t1.
  const slot = { space: 's1', tab: 'tb1', pane: 'p1' } as NonNullable<PanePresentation['slot']>;
  await runtime.store.update(state => ({ ...state, presentations: [{ ...registration, proxy: ownerProxy, slot, launch: 'acknowledged' }] }));
  await writeFile(join(f.h.directories.local, 'app.json'), JSON.stringify({ spaces: [{ id: 's1', name: 'Fixture', tabs: [{ id: 'tb1', name: 'Owner',
    terminals: [{ terminal: ownerProxy, pane: 'p1' }, { terminal: waiter, pane: 'p2' }] }] }] }));
  const runId = 'viewer-1' as never;
  const viewer = await f.run('remote', { 'spider.view-generation': f.row.generation });
  const facts = parsePaneTerminal(await f.h.cli(['get', viewer.address, '--json'], 'remote'));
  const target = { ...f.row.target, kind: 'subagent' as const, terminalId: viewer.address as never,
    address: `${f.remoteCore}/${viewer.address}` as never, createdMs: facts.createdMs, identityLabels: facts.identityLabels, runId };
  const ready = { status: 'complete' as const, reason: 'complete', presentation: null };
  await f.h.scenario({ steps: [
    ...f.list(),
    // Lease IDs are opaque and generated by the service; the fake supplies endpoint replies.
    { argvPrefix: ['exec'], reply: { version: 1, op: 'launch-viewer', target }, once: true },
    { argvPrefix: ['exec'], reply: { version: 1, op: 'renew-viewers', outcome: ready } },
  ] });
  const open = await service.request({ version: 1, op: 'open-auxiliary', operationId: 'open-viewer', sessionId: f.row.sessionId,
    generation: f.row.generation, view: { kind: 'subagent', runId }, mode: 'automatic' });
  expect(open, JSON.stringify(open)).toMatchObject({ outcome: { status: 'complete', presentation: { proxy: waiter, target: { terminalId: viewer.address } } } });
  const auxiliary = (await runtime.store.read()).presentations.find(item => item.role === 'subagent')!;
  const launch = (await f.remoteCalls()).find(({ argv }) => argv.at(-1)?.includes('"op":"launch-viewer"'))!;
  const { leaseId } = JSON.parse(launch.argv.at(-1)!);
  await f.h.scenario({ steps: [
    ...f.list(),
    f.reply({ version: 1, op: 'renew-viewers', leases: [{ leaseId, generation: f.row.generation }] }, { version: 1, op: 'renew-viewers', outcome: ready }),
    f.reply({ version: 1, op: 'stop-viewer', leaseId }, { version: 1, op: 'stop-viewer', outcome: ready }),
  ] });
  advance += 6000;
  await service.reconcile();
  advance += 6000;
  await service.reconcile();
  const remoteOps = (await f.remoteCalls()).map(({ argv }) => argv[0] === 'exec' ? JSON.parse(argv.at(-1)!).op : argv[0]);
  expect(remoteOps).toContain('renew-viewers');

  let markProbeStarted!: () => void, finishProbe!: () => void;
  const probeStarted = new Promise<void>(resolve => { markProbeStarted = resolve; });
  const probeReleased = new Promise<void>(resolve => { finishProbe = resolve; });
  const readTerminal = paneHc.readPaneTerminal;
  let held = false;
  vi.spyOn(paneHc, 'readPaneTerminal').mockImplementation(async (route, ports) => {
    if (!held && route.address === target.address) {
      held = true;
      markProbeStarted();
      await probeReleased;
    }
    return readTerminal(route, ports);
  });
  advance += 6000;
  const renewal = service.reconcile();
  let calls: number;
  try {
    // The viewer probe already resolved its destination while the source was enabled.
    await Promise.race([probeStarted, renewal.then(() => {
      if (!held) throw new Error('Expected the enabled viewer to be probed');
    })]);
    await f.setSource(false);
    calls = (await f.remoteCalls()).length;
  } finally {
    finishProbe();
    await renewal;
  }
  advance += 6000;
  await service.reconcile();
  advance += 6000;
  await service.reconcile();
  await runtime.dispose();
  expect.soft((await f.remoteCalls()).slice(calls)).toEqual([]);
  expect.soft((await runtime.store.read()).presentations).toEqual([]);
  expect.soft(await readPaneBinding(f.paneRoot, auxiliary.id)).toBeNull();
  expect.soft(await readdir(join(f.paneRoot, 'waiting'))).toEqual([]);
  expect.soft(await f.h.remoteHc.get(viewer.address)).toMatchObject({ state: 'live' });
});
