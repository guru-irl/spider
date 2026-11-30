// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { existsSync } from 'node:fs';
import { mkdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect } from 'vitest';
import { openDbReadOnly } from '@spider/db-core';
import type { main as roamMain } from '../../../roam/src/cli.js';
import type { Peer } from '../../../roam/src/contracts.js';
import type { V0ServiceOptions } from '../../../roam/src/production-controls.js';
import { requestV0Services } from '../../../roam/src/relocate/service.js';
import type { SessionId } from '../../../roam/src/relocate/types.js';
import { processStartIdentity } from '../../src/jobs/handoff.js';
import { inspectIdLock } from '../../src/sessions/id-lock.js';
import { createSessionLeases } from '../../src/sessions/lease.js';
import { assertSocketPath } from '../harness/environment.js';
import { runHc } from '../harness/hc.js';
import { readObserved } from '../harness/pi.js';
import { spawnOwned, type OwnedProcess } from '../harness/processes.js';
import { identityOf } from '../harness/resources.js';
import type { Suite } from '../harness/suite.js';
import { deadline, waitFor } from '../harness/wait.js';
import { mark } from './child-scripts.js';
import { packOfflineRelease, parseV0SupervisorUnit } from './roam-hosting.js';
import { extraCore, viaRoute, type V0FixtureCore } from './roam-relays.js';
import { commandResult, enrollRoamBox, invokeFixtureEnable, managedPlist, runRoamEnrollmentCommands, stageRoamBox,
  type FixtureCommand, type RoamingFixtureMachine, type RosterCommandPorts, type RoamBoxInput } from './roam-setup.js';

const ALIAS_B = 'box-b';
const REPO = 'fixture-roam-repo';
const UNIT = 'spider-roam-supervisor-v0.service';
const readJson = async <T>(file: string): Promise<T> => JSON.parse(await readFile(file, 'utf8')) as T;
type Machine = RoamingFixtureMachine;
type Box = Awaited<ReturnType<typeof stageRoamBox>>;
type Generation = { pid: number; start: string; device: bigint; inode: bigint };

function usingDb<T>(file: string, read: (db: NonNullable<ReturnType<typeof openDbReadOnly>>) => T): T {
  const db = openDbReadOnly(file);
  if (!db) throw new Error(`expected a readable fixture database: ${file}`);
  try { return read(db); } finally { db.close(); }
}

export interface MultiBoxFixture {
  retire(): Promise<void>;
  enrollReplacement(): Promise<Machine>;
  assertRoundTrip(box: Machine): Promise<void>;
  close(): Promise<void>;
}

/** Only Herdr routes, sign-in files, offline dependencies and service-manager replies are supplied. */
export async function prepareMultiBoxFixture(suite: Suite): Promise<MultiBoxFixture> {
  const cores = suite.cores;
  if (!cores || process.platform !== 'linux') throw new Error('R23 needs owned Linux cores');
  const hubRoot = suite.directories.SPIDER_GLOBAL_ROOT, hubAgent = suite.directories.PI_CODING_AGENT_DIR;
  const configPath = join(hubRoot, 'roam', 'config.json'), routePath = join(hubRoot, 'roam', 'intercom-v0.json');
  const journal = join(hubRoot, 'roam', 'journal.db'), control = assertSocketPath(suite.root, join(hubRoot, 'roam', 'relocate.sock'));
  const plistDir = suite.ownPath(join(cores.local.env.HOME, 'Library/LaunchAgents'));
  const hub: FixtureCommand = { side: 'local', node: process.execPath, cli: suite.packed.roamCli,
    env: { ...suite.env, ...cores.local.env, HC_SESSION: cores.local.namespace, HC_SOCKET: cores.local.socket, SPIDER_GLOBAL_ROOT: hubRoot,
      PI_CODING_AGENT_DIR: hubAgent, PI_CODING_AGENT_SESSION_DIR: join(hubAgent, 'sessions'), SPIDER_ROAM_PI: suite.pi.launcher } };
  const hc = (core: Pick<V0FixtureCore, 'env' | 'namespace' | 'socket'>, argv: readonly string[]) => runHc(cores.wrapper, argv,
    { ...core.env, HC_SESSION: core.namespace, HC_SOCKET: assertSocketPath(suite.root, core.socket) });
  const requireHc = async (core: V0FixtureCore, argv: readonly string[]) => {
    const result = await hc(core, argv);
    expect(result.exitCode, result.stderr + result.stdout).toBe(0);
    return result.json;
  };
  const verifyRoute = async (alias: string, core: V0FixtureCore) => {
    const listing = await requireHc(cores.local, ['machine', 'ls', '--json']);
    const rows = (listing as { machines: { name: string; id: string }[] }).machines.filter(row => row.name === alias);
    expect(rows).toEqual([expect.objectContaining({ name: alias, id: core.coreId })]);
    await suite.evidence(`R23-route-${core.namespace}.json`, rows);
  };
  const addRoute = async (core: V0FixtureCore, index: 2 | 3) => {
    suite.ledger.update(ledger => { ledger.machines.push({ side: 'local', name: ALIAS_B }); });
    await requireHc(cores.local, ['machine', 'add', '--via', await viaRoute(suite, core, index), '--name', ALIAS_B,
      '--session', core.namespace, '--json']);
    await verifyRoute(ALIAS_B, core);
  };
  const assertDistinctCores = (owned: readonly V0FixtureCore[]) => {
    expect(new Set(owned.map(core => core.coreId)).size).toBe(owned.length);
    expect(new Set(owned.map(core => core.socket)).size).toBe(owned.length);
    expect(new Set(owned.map(core => core.env.HOME)).size).toBe(owned.length);
  };

  const services = new Map<string, OwnedProcess>();
  const logs = new Set<string>();
  let hubService: OwnedProcess | undefined, command = 0;
  const service = (label: string, launch: { command: string; args: string[]; env: Record<string, string> }, cwd: string) => {
    const log = suite.ownPath(join(suite.root, `${label}.log`));
    logs.add(log);
    const owned = spawnOwned(suite.ledger, { ...launch, label, cwd, stdio: { log } });
    services.set(label, owned);
    return owned;
  };
  const close = async () => {
    const errors: unknown[] = [];
    for (const owned of [...services.values()].reverse()) try { await owned.stop(); } catch (error) { errors.push(error); }
    for (const file of [...logs, cores.recordLog, cores.viaLog]) {
      if (existsSync(file)) try { await suite.keepEvidence(file); } catch (error) { errors.push(error); }
    }
    if (errors.length) throw new AggregateError(errors, 'R23 service cleanup failed');
  };
  const launchd: NonNullable<V0ServiceOptions['launchd']> = {
    plistDir, serviceHome: hub.env.HOME,
    async launchctl(args) {
      const [action, domain, file] = args;
      expect(domain).toBe(`gui/${process.getuid?.()}`);
      if (args.length !== 3 || dirname(suite.ownPath(file)) !== plistDir || !/^com\.spider\.roam\.hub-v0(?:\.[a-f0-9]{16})?\.plist$/.test(basename(file)))
        throw new Error('unexpected hub service definition');
      if (action === 'bootout' && !hubService) throw Object.assign(new Error('not loaded'), { code: 'service-not-loaded' });
      if (action !== 'bootstrap' || hubService) throw new Error('unexpected hub lifecycle request');
      const plist = await readFile(file, 'utf8'), launch = managedPlist(plist);
      expect(launch).toMatchObject({ command: await realpath(hub.node), args: [await realpath(hub.cli), 'roam', 'hub-v0'], cwd: hubRoot,
        env: { SPIDER_GLOBAL_ROOT: hubRoot, SPIDER_ROAM_HC: cores.wrapper, SPIDER_ROAM_PI: await realpath(suite.pi.launcher),
          HC_SESSION: cores.local.namespace, HC_SOCKET: cores.local.socket } });
      expect(plist).toContain('<key>Umask</key><integer>63</integer>');
      await suite.evidence('R23-hub.plist', plist);
      hubService = service('R23-hub', { ...launch, env: { ...hub.env, ...launch.env } }, launch.cwd);
    },
  };
  const systemd = (entry: Box, cli: string): NonNullable<V0ServiceOptions['systemd']> => ({
    unitDir: entry.unitDir,
    async run(args) {
      const label = `R23-supervisor-${entry.box.env.HC_SESSION}`;
      const action = args.join(' '), current = services.get(label);
      if (action === '--user daemon-reload') return;
      if (action === `--user disable --now ${UNIT}` && current) {
        await current.stop();
        services.delete(label);
        return;
      }
      if (action !== `--user enable --now ${UNIT}` || current) throw new Error(`unexpected box lifecycle request: ${action}`);
      const text = await readFile(join(entry.unitDir, UNIT), 'utf8');
      const launch = parseV0SupervisorUnit(text, process.execPath, join(dirname(cli), 'supervisor.mjs'));
      expect(launch.env).toMatchObject({ SPIDER_GLOBAL_ROOT: entry.box.root, SPIDER_ROAM_HC: cores.wrapper, SPIDER_ROAM_PI: entry.pi,
        PI_CODING_AGENT_DIR: entry.box.agent, HC_SESSION: entry.box.env.HC_SESSION, HC_SOCKET: entry.box.env.HC_SOCKET });
      await suite.evidence(`${label}.service`, text);
      service(label, { ...launch, env: { ...entry.box.env, ...launch.env } }, suite.root);
    },
  });
  const staged = new Map<string, Box>();
  const run: RosterCommandPorts['run'] = async (host, argv) => {
    const name = `R23-${++command}-${host.env.HC_SESSION}-${argv[1]}`;
    if (argv[1] !== 'enable' && argv[1] !== 'disable') {
      const result = await suite.invoke(host.node, [host.cli, ...argv], host.env);
      return commandResult(suite, name, result.exitCode, result.stdout, result.stderr);
    }
    const entry = staged.get(host.env.HC_SESSION);
    if (host !== hub && !entry) throw new Error('missing owned service directory for this box');
    const { main } = await import(/* @vite-ignore */ pathToFileURL(join(dirname(host.cli), 'cli-main.mjs')).href) as { main: typeof roamMain };
    const { code, out, err, diagnostic } = await invokeFixtureEnable(main, host, argv, entry ? { systemd: systemd(entry, host.cli) } : { launchd });
    return commandResult(suite, name, code, out, err, diagnostic);
  };
  const generation = async (): Promise<Generation> => {
    if (!hubService) throw new Error('hub service did not start');
    const pid = hubService.identity.pid, start = processStartIdentity(pid), socket = await stat(control, { bigint: true });
    if (!start || !socket.isSocket()) throw new Error('hub generation is not live');
    return { pid, start, device: socket.dev, inode: socket.ino };
  };
  async function slots(alias: string) {
    const entries = async (file: string, key: 'peers' | 'sendTo') => {
      const bytes = await readFile(file);
      const parsed = JSON.parse(bytes.toString('utf8')) as Record<typeof key, Peer[]>;
      return parsed[key].filter(peer => peer.alias === alias).map(peer => {
        // The private writer emits compact JSON. Check the actual record bytes in each file.
        const statement = Buffer.from(JSON.stringify(peer));
        const start = bytes.indexOf(statement);
        expect(start).toBeGreaterThanOrEqual(0);
        return bytes.subarray(start, start + statement.length).toString('utf8');
      });
    };
    const reservations = usingDb(journal, db => db.prepare('SELECT * FROM roam_peer_reservations WHERE alias_key = ?').all(alias));
    return { peers: await entries(configPath, 'peers'), routes: await entries(routePath, 'sendTo'),
      reservations: reservations.map(row => JSON.stringify(row)) };
  }
  const revoked = (id: string) => usingDb(journal, db => db.prepare('SELECT machine_id FROM roam_machine_revocations WHERE machine_id = ?').all(id));
  const peers = new Map<string, Peer>();
  const ports: RosterCommandPorts<Generation> = {
    run,
    async beforeProvision(hubId) {
      await waitFor('original hub opens its control socket', () => {
        if (hubService && (hubService.child.exitCode !== null || hubService.child.signalCode !== null)) throw new Error('R23 hub exited before opening control');
        return existsSync(control);
      }, Boolean, deadline(20_000));
      expect(await readJson(configPath)).toMatchObject({ machineId: hubId, hubMachineId: hubId, role: 'hub', enabled: true, peers: [] });
      expect(await readJson(routePath)).toEqual({ version: 1, sendTo: [], acceptFrom: [] });
      return generation();
    },
    async afterProvision(hubId, installed, before, box) {
      const entry = staged.get(box.env.HC_SESSION)!;
      expect(await realpath(suite.ownPath(installed.cli))).toBe(join(entry.expectedRelease, 'dist/roam/cli.mjs'));
      const { machineId } = await readJson<{ machineId: string }>(join(box.root, 'roam', 'machine.json'));
      expect(await readJson(join(box.root, 'roam', 'config.json'))).toMatchObject({
        role: 'box', enabled: false, machineId, hubMachineId: hubId, coreUnit: box.coreUnit, peers: [],
      });
      expect(await readJson(join(box.root, 'roam', 'intercom-v0.json'))).toEqual({ version: 1, sendTo: [], acceptFrom: [{ machineId: hubId, alias: 'mac' }] });
      expect(await readJson(join(box.root, 'herdr', 'config.json'))).toMatchObject({ globalRoot: box.root, agentDirectory: box.agent, core: { binary: cores.wrapper } });
      const databaseVersion = usingDb(join(box.root, 'spider.db'), db => {
        expect(db.prepare('SELECT machine_id, store_key, capture_enabled FROM roam_meta WHERE id=1').get())
          .toEqual({ machine_id: machineId, store_key: null, capture_enabled: 0 });
        expect(db.prepare('SELECT state FROM session_homes').all()).toEqual([]);
        return db.pragma('user_version');
      });
      expect(databaseVersion).toBe(14);
      expect(await readFile(join(box.agent, 'auth.json'), 'utf8')).toBe(entry.auth);
      expect(existsSync(join(entry.unitDir, UNIT))).toBe(false);
      const peer: Peer = { machineId, alias: box.alias, globalRoot: box.root, agentDir: box.agent, cli: installed.cli,
        core: box.core, node: box.node, pi: entry.pi, coreUnit: box.coreUnit };
      peers.set(box.alias, peer);
      expect(await readJson(configPath)).toMatchObject({ enabled: true, role: 'hub', machineId: hubId, peers: [...peers.values()] });
      expect(await readJson(routePath)).toEqual({ version: 1, sendTo: [...peers.values()], acceptFrom: [] });
      const current = await generation();
      expect(current).toEqual(before);
      await suite.evidence(`R23-enrolled-${box.env.HC_SESSION}.json`, { peer, databaseVersion,
        hub: { ...current, device: String(current.device), inode: String(current.inode) } });
      return machineId;
    },
  };
  const ready = async (box: Machine) => {
    const supervisor = services.get(`R23-supervisor-${box.env.HC_SESSION}`);
    if (!supervisor) throw new Error('enrollment driver did not launch the supervisor');
    await waitFor('box supervisor opens its journal', () => {
      if (supervisor.child.exitCode !== null || supervisor.child.signalCode !== null) throw new Error(`${supervisor.label} exited before opening its journal`);
      return existsSync(join(box.root, 'roam', 'journal.db'));
    }, Boolean, deadline(20_000));
  };
  try {
    const source = await suite.project('roam-source');
    await writeFile(suite.ownPath(join(source, '.gitignore')), '.spider/\n');
    const added = await suite.invoke('git', ['add', '.gitignore'], suite.env, source);
    expect(added.exitCode, added.stderr).toBe(0);
    const committed = await suite.invoke('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
      'commit', '-qm', 'ignore local state'], suite.env, source);
    expect(committed.exitCode, committed.stderr).toBe(0);
    const clone = async (name: string) => {
      const destination = suite.ownPath(join(suite.root, 'p', name));
      const result = await suite.invoke('git', ['clone', '-q', source, destination]);
      expect(result.exitCode, result.stderr).toBe(0);
      return destination;
    };
    await mkdir(join(hubAgent, 'sessions'), { recursive: true, mode: 0o700 });
    const { tarball, sha256 } = await packOfflineRelease(suite);
    const stage = async (core: V0FixtureCore, alias: string, operationId: string) => {
      const entry = await stageRoamBox(suite, core, cores.wrapper, hubAgent, sha256, { alias, operationId, destination: await clone(operationId) });
      expect(existsSync(entry.box.root)).toBe(false);
      staged.set(core.namespace, entry);
      return entry.box;
    };
    const oldCore = await extraCore(suite, 'b', 'box-b');
    assertDistinctCores([cores.local, cores.dest, oldCore]);
    await verifyRoute(cores.machine, cores.dest);
    await addRoute(oldCore, 2);
    const inputs = { hub, hubCore: cores.wrapper, release: tarball, repoKey: REPO, source };
    const aInput = await stage(cores.dest, cores.machine, 'enroll-a'), bInput = await stage(oldCore, ALIAS_B, 'enroll-b');
    const { hubId, boxes } = await runRoamEnrollmentCommands({ ...inputs, boxes: [aInput, bInput] }, ports);
    const a = boxes.get(aInput.alias)!, b = boxes.get(ALIAS_B)!;
    const original = await generation();
    expect(new Set([hubId, a.id, b.id]).size).toBe(3);
    await ready(a); await ready(b);

    return {
      async retire() {
        const before = await slots(aInput.alias);
        expect(Object.values(before).map(entries => entries.length)).toEqual([1, 1, 1]);
        expect(Object.values(await slots(ALIAS_B)).map(entries => entries.length)).toEqual([1, 1, 1]);
        const stop = await run(b, ['roam', 'disable', '--json']);
        expect(stop).toMatchObject({ code: 0, reason: 'roaming-disabled' });
        expect(await readJson(join(b.root, 'roam', 'config.json'))).toMatchObject({ enabled: false, machineId: b.id });
        expect(existsSync(join(staged.get(oldCore.namespace)!.unitDir, UNIT))).toBe(false);
        await requireHc(oldCore, ['server', 'stop', '--json']);
        await waitFor('retired core releases its socket', () => !existsSync(oldCore.socket), Boolean, deadline(20_000));
        const forget = await run(hub, ['roam', 'forget', b.id, '--confirm', `destroyed ${b.id}`, '--json']);
        expect(forget).toMatchObject({ code: 0, reason: 'machine-forgotten' });
        const sync = await run(hub, ['roam', 'sync', b.id, '--json']);
        expect(sync).toMatchObject({ code: 1, reason: 'machine-revoked' });
        const removed = await run(hub, ['roam', 'remove', ALIAS_B, '--from', b.id, '--yes', '--json']);
        expect(removed).toMatchObject({ code: 0, reason: 'peer-removed', value: { alias: ALIAS_B, machineId: b.id } });
        peers.delete(ALIAS_B);
        const aAfter = await slots(aInput.alias), bAfter = await slots(ALIAS_B);
        expect(aAfter).toEqual(before);
        expect(bAfter).toEqual({ peers: [], routes: [], reservations: [] });
        expect(revoked(b.id)).toEqual([{ machine_id: b.id }]);
        expect(await generation()).toEqual(original);
        await suite.evidence('R23-removed.json', { aBefore: before, aAfter, bAfter, oldId: b.id });
        await requireHc(cores.local, ['machine', 'rm', ALIAS_B, '--json']);
      },
      async enrollReplacement() {
        const core = await extraCore(suite, 'c', 'box-next');
        assertDistinctCores([cores.local, cores.dest, oldCore, core]);
        await addRoute(core, 3);
        const next = await stage(core, ALIAS_B, 'enroll-b-next');
        for (const key of ['root', 'agent', 'prefix'] as const) expect(next[key]).not.toBe(bInput[key]);
        const box = await enrollRoamBox(inputs, next, hubId, original, ports, new Set([a.id, b.id]));
        await ready(box);
        expect(revoked(b.id)).toEqual([{ machine_id: b.id }]);
        expect(revoked(box.id)).toEqual([]);
        // The CLI's exact peer lookup cannot address a removed slot. Use the same
        // control client as the CLI to send the retired UUID to the packed hub.
        const rejected = await requestV0Services(hubRoot).sync({ machineId: b.id });
        expect(rejected).toMatchObject({ code: 1, reason: 'machine-revoked' });
        await suite.evidence('R23-revoked-sync.json', rejected);
        return box;
      },
      async assertRoundTrip(box) {
        const local = { ...hub, id: hubId, root: hubRoot, agent: hubAgent };
        await assertRoundTrip(suite, source, local, box, [a, b], b.id);
        expect(await generation()).toEqual(original);
      },
      close,
    };
  } catch (error) { await close(); throw error; }
}

async function assertRoundTrip(suite: Suite, source: string, hub: Machine, box: Machine, others: readonly Machine[], oldId: string): Promise<void> {
  const cores = suite.cores!;
  const launch = await suite.hc(['run', '--bg', '--no-notify', '--outlive-parent', '--keep', '--json', '--cwd', source, '--',
    '/usr/bin/env', '-u', 'PI_CODING_AGENT_SESSION_DIR', `PI_CODING_AGENT_DIR=${hub.agent}`, `SPIDER_GLOBAL_ROOT=${hub.root}`, suite.pi.launcher]);
  expect(launch.exitCode, launch.stderr + launch.stdout).toBe(0);
  const terminal = (launch.json as { address?: string } | null)?.address;
  if (!terminal) throw new Error('launch did not return a terminal');
  suite.ledger.update(ledger => { ledger.terminals.push({ side: 'local', address: terminal }); });
  const started = (await waitFor('ordinary Pi starts on the hub', () => readObserved(suite.pi.observerDir),
    rows => rows.some(row => row.type === 'session_start' && row.hcTerminal === terminal && row.cwd === source), deadline(30_000)))
    .find(row => row.type === 'session_start' && row.hcTerminal === terminal)!;
  if (typeof started.sessionId !== 'string' || typeof started.sessionFile !== 'string') throw new Error('missing original session observation');
  const id = started.sessionId as SessionId;
  const originalFile = suite.ownPath(started.sessionFile);
  const home = () => usingDb(join(hub.root, 'spider.db'), db => db.prepare(
    'SELECT machine_id, epoch, state, destination FROM session_homes WHERE session_id=?').get(id));
  const owners = async (machine: Machine, address: string, file: string, step: string) => {
    const machines = [hub, box, ...others];
    const locks = await Promise.all(machines.map(({ root }) => inspectIdLock(join(root, 'herdr'), id)));
    expect(locks.filter(Boolean)).toHaveLength(1);
    const owner = locks[machines.indexOf(machine)];
    expect(owner).toMatchObject({ pendingOperationId: null });
    if (!owner) throw new Error('expected session lock is missing');
    const { pid, startIdentity } = owner.identity;
    expect(processStartIdentity(pid)).toBe(startIdentity);
    const proc = identityOf(pid);
    suite.ledger.update(ledger => {
      if (!ledger.processes.some(entry => entry.pid === pid && entry.start === proc.start)) ledger.processes.push({ ...proc, label: 'R23-pi', group: false });
    });
    const native = await runHc(cores.wrapper, ['get', address, '--json'], machine.env);
    expect(native.exitCode, native.stderr + native.stdout).toBe(0);
    expect(native.json).toMatchObject({ address, pid, state: 'live' });
    const lease = await createSessionLeases(join(machine.root, 'herdr')).get(suite.ownPath(file));
    expect(lease).toMatchObject({ pid, startIdentity });
    const rows = await waitFor('the native lock holder reports its session', () => readObserved(suite.pi.observerDir),
      events => events.some(row => row.type === 'session_start' && row.sessionId === id && row.pid === pid && row.hcTerminal === address && row.sessionFile === file), deadline(30_000));
    const pids = [...new Set(rows.filter(row => row.type === 'session_start' && row.sessionId === id).map(row => row.pid))];
    const livePids = pids.filter(candidate => processStartIdentity(candidate) !== null);
    expect(livePids).toEqual([pid]);
    await suite.evidence(`R23-owner-${step}.json`, { locks, livePids, home: home(), native: native.json });
  };
  const at = Date.now();
  const sent = await suite.hc(['send', '--force', '--json', terminal, mark('birth')]);
  expect(sent.exitCode, sent.stderr + sent.stdout).toBe(0);
  const rows = await waitFor('birth turn settles on the hub', () => readObserved(suite.pi.observerDir, started.pid),
    events => events.some(row => row.type === 'agent_settled' && row.at >= at), deadline(30_000));
  expect(rows).toContainEqual(expect.objectContaining({ type: 'message_end', role: 'assistant' }));
  expect(await readFile(originalFile, 'utf8')).toContain('roaming fixture reply');
  expect(home()).toBeUndefined();
  await owners(hub, terminal, originalFile, 'original');
  const rejected = await requestV0Services(hub.root).relocate({ sessionId: id, destinationMachine: oldId });
  expect(rejected).toMatchObject({ ok: false, step: 'check', refusal: { code: 'machine-revoked' } });
  expect(home()).toBeUndefined();
  await suite.evidence('R23-revoked-relocate.json', rejected);

  const relocate = async (target: string, machine: Machine, epoch: number) => {
    const result = await suite.invoke(hub.node, [hub.cli, 'roam', 'relocate', id, target, '--json'], hub.env);
    await suite.evidence(`R23-relocate-${epoch}.json`, result);
    expect(result.exitCode, result.stderr + result.stdout).toBe(0);
    const reply = JSON.parse(result.stdout) as { ok: boolean; value: { terminal: string; placement: { sessionId: string; file: string } } };
    expect(reply).toMatchObject({ ok: true, value: { terminal: expect.any(String), placement: { sessionId: id, file: expect.any(String) } } });
    expect(home()).toEqual({ machine_id: machine.id, epoch, state: 'running', destination: null });
    await owners(machine, reply.value.terminal, reply.value.placement.file, String(epoch));
    return reply.value.placement.file;
  };
  const away = await relocate(ALIAS_B, box, 3);
  expect(away.startsWith(`${box.agent}/`)).toBe(true);
  expect(await readFile(away, 'utf8')).toContain('roaming fixture reply');
  expect(await relocate('mac', hub, 5)).toBe(originalFile);
}
