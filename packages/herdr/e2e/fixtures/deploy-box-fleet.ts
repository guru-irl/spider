// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { lstatSync, readFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { copyFile, cp, lstat, mkdir, readFile, readlink, realpath, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, vi } from 'vitest';
import { openDbReadOnly } from '@spider/db-core';
import { HELPER_EXCHANGE_FEATURE } from '@spider/intercom/protocol';
import { listIdLockOwners, localBootId } from '../../src/sessions/id-lock.js';
import { readSessionHeader } from '../../src/sessions/launcher.js';
import { createProcessPresence } from '../../src/sessions/presence.js';
import { checkNativePolicy } from '../../../roam/src/deploy-native-policy.js';
import { legacyBrokerHash } from '../../../roam/src/deploy-mac.js';
import { collectSnapshotFacts } from '../../../roam/src/deploy-snapshot-facts.js';
import { draftInstallation, observeApprovedRoots, observeInstalled, observeShimMode, pinnedNodeVersionRunner } from '../../../roam/src/deploy-site-producers.js';
import { snapshotBirth } from '../../../roam/src/deploy-snapshot.js';
import { observeProcesses } from '../../../roam/src/deploy-processes.js';
import { ledgerPlatform } from '../../../roam/src/deploy-ledger-descriptors.js';
import { formerWritersIndependent, parseWriterTable } from '../../../roam/src/deploy-ledger-writers.js';
import { privateBytes } from '../../../roam/src/fleet-observe.js';
import { sessionDigest } from '../../../roam/src/deploy-session-digest.js';
import { processArguments } from '../../../roam/src/deploy-trial-children.js';
import { readSelection } from '../../../roam/src/deploy-roster.js';
import { captureWriters, checkWriterSnapshot } from '../../../roam/src/deploy-writer-enrollment.js';
import { canonicalJson, parseSession, type Site } from '../../../roam/src/deploy-wire.js';
import { observeBrokerFeatures } from '../../../roam/src/intercom-helper.js';
import { loadHerdrConfig } from '../../../roam/src/host-config.js';
import { runHc, selectedHcBinary } from '../harness/hc.js';
import { readObserved } from '../harness/pi.js';
import type { OwnedProcess } from '../harness/processes.js';
import { identityAlive } from '../harness/resources.js';
import type { Suite } from '../harness/suite.js';
import { deadline, waitFor } from '../harness/wait.js';
import type { BoxPackages } from './deploy-box-package.js';
import { startResident } from './roam-deploy.js';
import { configureMachine, stageMachine, startFixtureBroker, type V0FixtureMachine } from './roam-relays.js';

const sha = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
const json = async (file: string) => JSON.parse(await readFile(file, 'utf8'));
const create = { flag: 'wx', mode: 0o600 } as const;

interface Box {
  machine: V0FixtureMachine; site: Site; pkg: string; loader: string; loaderSha256: string;
  terminal: string; broker: OwnedProcess;
}

export async function startBox(suite: Suite, packages: BoxPackages): Promise<{ box: Box; hub: V0FixtureMachine }> {
  const { old, installed } = packages;
  // Only import these modules after verifying the pinned v14 artifact.
  const writers = await import(/* @vite-ignore */ pathToFileURL(join(old, 'stores.mjs')).href);
  expect(writers.SCHEMA_VERSION).toBe(14);
  const { extensionShim } = await import(/* @vite-ignore */ pathToFileURL(join(installed.root, 'scripts/extension-shim.mjs')).href);
  const hub = await stageMachine(suite, suite.cores!.local, randomUUID(), 'hub.invalid', 'm0', installed);
  await configureMachine(suite, hub, 'hub', hub.machineId, writers);
  const { dest: core, machine: alias } = suite.cores!;
  const routes = await suite.hc(['machine', 'ls', '--json']);
  expect(routes.exitCode, routes.stderr).toBe(0);
  expect(routes.json).toMatchObject({ machines: expect.arrayContaining([expect.objectContaining({ name: alias, id: core.coreId })]) });
  expect(core.coreId).not.toBe(hub.core.coreId);
  const machine = await stageMachine(suite, core, randomUUID(), alias, 'm1', installed, 'pi');
  const { root, agent, env, machineId } = machine;
  const pkg = suite.ownPath(await json(join(root, 'roam/active-release.json')));
  await cp(join(old, 'node_modules'), join(pkg, 'node_modules'), { recursive: true, verbatimSymlinks: true });
  const loader = join(agent, 'extensions/spider.ts'), source = extensionShim(join(pkg, 'dist/extension.js'));
  await mkdir(dirname(loader), { mode: 0o700 });
  await writeFile(loader, source, create);
  const settings = join(agent, 'settings.json'), config = await json(settings);
  // Load Spider once from its stable shim, keeping the scripted Pi provider and observer.
  expect(config.packages).toContain(pkg);
  config.packages = config.packages.filter((value: string) => value !== pkg);
  await writeFile(settings, JSON.stringify(config));
  await configureMachine(suite, machine, 'box', hub.machineId, writers);
  // The recording wrapper would insert a Node process between Pi and hc.
  const herdrConfig = join(root, 'herdr/config.json'), herdr = await json(herdrConfig);
  herdr.core.binary = selectedHcBinary();
  await writeFile(herdrConfig, JSON.stringify(herdr));
  const site: Site = { root, agentDir: agent, machine: machineId, role: 'box', runDir: join(root, 'roam/deploy/runs') };
  await mkdir(dirname(site.runDir), { mode: 0o700 });
  const base = dirname(root);
  env.SPIDER_HERDR_E2E_PROCESS_DOMAIN = join(base, 'manifest.json');
  await writeFile(env.SPIDER_HERDR_E2E_PROCESS_DOMAIN, JSON.stringify({ version: 1, root: base }), create);
  const result = await suite.invoke(process.execPath, [join(pkg, 'dist/roam/cli.mjs'), 'roam', 'status', '--json'], env, core.env.HOME);
  expect(result.exitCode, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout).hubMachineId).toBe(hub.machineId);
  const broker = await startFixtureBroker(suite, env, agent, 'box-broker', [], join(pkg, 'dist/intercom/broker.mjs'));
  // A new, idle Pi has no persisted leaf. Resume a real offline turn so the
  // snapshot reader can verify the session header, model and thinking level.
  const cwd = await suite.projectInHome(core.env.HOME, ['project']);
  // Let Pi create the session tree under the runner's normal umask (022).
  const sessions = suite.ownPath(join(agent, 'sessions'));
  const seedEnv = { ...env };
  delete seedEnv.PI_CODING_AGENT_SESSION_DIR;
  const seed = await suite.invoke(suite.pi.launcher, ['-p', '[[e2e:seed]]'], seedEnv, cwd);
  expect(seed.exitCode, seed.stderr).toBe(0);
  expect(seed.stdout).toContain('recorded');
  const recorded = (await readObserved(suite.pi.observerDir)).find(row => row.type === 'session_start' && row.cwd === cwd);
  if (typeof recorded?.sessionFile !== 'string') throw Error('missing persisted session');
  const file = suite.ownPath(recorded.sessionFile);
  expect(dirname(dirname(file))).toBe(sessions);
  expect((await lstat(sessions)).mode & 0o777).toBe(0o755);
  expect((await lstat(dirname(file))).mode & 0o777).toBe(0o755);
  expect((await lstat(file)).mode & 0o777).toBe(0o644);
  const terminal = await startResident(suite, { ...machine, hc: suite.cores!.wrapper, home: core.env.HOME }, { cwd, file });
  return { box: { machine, site, pkg, loader, loaderSha256: sha(source), terminal, broker }, hub };
}

export interface BoxObservation {
  machine: string; root: string; core: string; session: string; pid: number; birth: string; broker: number;
  pidNamespace: string; mountNamespace: string;
  tree: string; shim: string; native: string; build: string; terminal: string;
  settingsSha256: string; activeSha256: string;
}

/** Independent observations, not a signed snapshot. Only the real owner can issue one. */
export async function observeBox(suite: Suite, packages: BoxPackages, box: Box): Promise<BoxObservation> {
  const { site, machine, pkg, loader, loaderSha256, terminal, broker } = box;
  const { root, agentDir } = site, herdr = join(root, 'herdr');
  const db = openDbReadOnly(join(root, 'spider.db'));
  if (!db) throw new Error('missing v14 store');
  try {
    expect(Number(db.pragma('user_version'))).toBe(14);
    expect(db.prepare('SELECT machine_id, store_key FROM roam_meta WHERE id=1').get()).toEqual({ machine_id: site.machine, store_key: 'global' });
  } finally { db.close(); }
  const owners = await listIdLockOwners(herdr);
  expect(owners).toHaveLength(1);
  const [{ sessionId: session, identity: { pid, startIdentity: birth }, bootId }] = owners;
  expect(bootId).toBe(await localBootId());
  expect(snapshotBirth(pid)).toBe(birth);
  const pane = await runHc(suite.cores!.wrapper, ['get', terminal, '--json'], machine.env);
  expect(pane.json).toMatchObject({ address: terminal, pid, state: 'live' });
  const presence = createProcessPresence(herdr);
  const rows = await waitFor('v14 Pi presence', () => presence.list(), rows => rows.some(r => r.pid === pid), deadline(10_000));
  const live = rows.find(r => r.pid === pid)!;
  expect(live).toMatchObject({ sessionId: session, startIdentity: birth, kind: 'top-level', hcAddress: terminal, build: { dirty: false } });
  expect(live.build!.sha).toMatch(/^[a-f0-9]{7,40}$/);
  expect(packages.revision.startsWith(live.build!.sha)).toBe(true);
  expect(identityAlive(broker.identity)).toBe(true);
  expect(await observeBrokerFeatures(agentDir)).toContain(HELPER_EXCHANGE_FEATURE);
  const node = join(packages.old, 'bin/node'), activeCli = join(pkg, 'dist/roam/cli.mjs');
  const { native, legacy } = await draftInstallation(site, node);
  if (!legacy) throw new Error('expected a legacy Linux installation');
  const { pin, inspection } = await observeInstalled(site, { node, nodeSha256: legacy.nodeSha256, activeCli,
    activeSha256: packages.installed.digests['dist/roam/cli.mjs'] }, pinnedNodeVersionRunner(legacy.nodeSha256));
  expect(inspection.nodeVersion).toBe(process.version);
  expect(pin.treeSha256).toBe(legacy.treeSha256);
  expect(pin.bundleSha256).toBe(packages.installed.digests['dist/extension.js']);
  expect(legacyBrokerHash('box', pkg, pin.treeSha256)).toBe(packages.installed.digests['dist/intercom/broker.mjs']);
  checkNativePolicy(native, pkg, 'linux', 'x64', site.machine);
  expect(observeApprovedRoots([root, agentDir, join(agentDir, 'sessions')])).toHaveLength(3);
  const facts = collectSnapshotFacts(site, { loader, loaderSha256 });
  const shim = await observeShimMode(site, pin, loader, { path: loader, sha256: loaderSha256 });
  expect(shim).toMatchObject({ ...facts.shim, mode: 'active', sha256: loaderSha256 });
  return { machine: site.machine, root, core: machine.core.coreId, session, pid, birth, broker: broker.identity.pid,
    pidNamespace: await readlink('/proc/self/ns/pid'), mountNamespace: await readlink('/proc/self/ns/mnt'),
    settingsSha256: sha(privateBytes(join(agentDir, 'settings.json'), 4 * 1024 * 1024)), activeSha256: inspection.entrySha256,
    tree: pin.treeSha256, shim: shim.sha256, native: pin.legacy!.nativeSha256, build: live.build!.sha, terminal };
}

// Never dump stat's command field or retry an incomplete scan.
function procState(pid: number) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const [state, parent] = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return { pid, state, parent: Number(parent), uid: lstatSync(`/proc/${pid}`, { throwIfNoEntry: false })?.uid };
  } catch (failure) { return { pid, state: (failure as NodeJS.ErrnoException).code }; }
}

function descriptorFailure(error: NodeJS.ErrnoException): never {
  const match = error.code === 'EACCES' && /^\/proc\/(\d+)\/fd(?:\/\d+)?$/.exec(error.path ?? '');
  if (match) console.log('R26-box: descriptor denial', JSON.stringify(procState(Number(match[1]))));
  throw error;
}

// Forward the complete table and probe unchanged. Only report a failed probe,
// including the original parent even when /proc has already lost the child.
function writerReads(boot: string, binary: string) {
  const platform = ledgerPlatform(process.platform);
  let table: ReturnType<typeof parseWriterTable>;
  return {
    argv: processArguments, former: formerWritersIndependent,
    async table() {
      const text = await platform.table();
      table = parseWriterTable(text);
      return text;
    },
    async probe(pid: number) {
      const row = table.get(pid), before = procState(pid);
      const live = await platform.probe(pid);
      if (!live?.path || live.boot !== boot || live.uid !== row?.uid) {
        console.log('R26-box: writer probe failed', JSON.stringify({ pid, parent: row?.parent, uid: row?.uid,
          events: row?.command.includes(`${binary} events --json`), before, after: procState(pid), missing: !live }));
      }
      return live;
    },
  };
}

/** Observe the live v14 session and capture physical pins, not a writer grant. */
export async function observeWriters(suite: Suite, packages: BoxPackages, box: Box, before: BoxObservation): Promise<void> {
  const { site, pkg, machine } = box;
  // The fixture guard requires a private executable. Use the native client,
  // not the manager simulator used by other stories. Only show is requested.
  const ctl = suite.ownPath(join(suite.root, 'systemctl'));
  await copyFile('/usr/bin/systemctl', ctl);
  // A manager outside the PID namespace has no local PID for systemctl's
  // peer check. Relay the user manager socket without parsing either stream.
  const runtime = suite.ownPath(join(suite.root, 'runtime'));
  await mkdir(join(runtime, 'systemd'), { recursive: true, mode: 0o700 });
  const relay = createServer(client => {
    const manager = connect(join(dirname(suite.root), 'manager/systemd/private'));
    client.on('error', () => manager.destroy());
    manager.on('error', () => client.destroy());
    client.pipe(manager).pipe(client);
  });
  relay.listen(join(runtime, 'systemd/private'));
  await once(relay, 'listening');
  try {
    const probe = await suite.invoke(ctl, ['--user', 'show', 'spider-roam-supervisor-v0.service', '--property=LoadState'],
      { HOME: machine.env.HOME, PATH: '/usr/bin:/bin', XDG_RUNTIME_DIR: runtime });
    expect(probe.exitCode, probe.stderr).toBe(0);
    expect(probe.stdout.trim()).toBe('LoadState=not-found');
    vi.stubEnv('SPIDER_TEST_ROAM_SYSTEMCTL', ctl);
    vi.stubEnv('XDG_RUNTIME_DIR', runtime);
    vi.stubEnv('XDG_CONFIG_HOME', machine.env.XDG_CONFIG_HOME);
    const sample = await observeProcesses(site).catch(descriptorFailure);
    const { boot, uid, rows, jobs, unknown, unknownWriters, rosterProblems } = sample;
    console.log('R26-box: raw observer', JSON.stringify({ owners: rows.length, unknown, unknownWriters, rosterProblems }));
    expect(boot).toBe(await localBootId());
    expect(uid).toBe(process.getuid!());
    expect(rosterProblems).toEqual([]);
    expect(rows).toHaveLength(1);
    const [{ presence, process: owner, terminal, home }] = rows;
    expect(owner).toMatchObject({ kind: 'live', pi: true, pid: before.pid, birth: before.birth });
    expect(home).toMatchObject({ sessionId: before.session, machine: before.machine, owner: { pid: before.pid, birth: before.birth } });
    expect(terminal).toMatchObject({ address: before.terminal, core: before.core, pid: before.pid });
    const file = presence.sessionFile;
    if (!file || !terminal || !home) throw Error('missing live session');
    const { cwd, id } = await readSessionHeader(file);
    expect([cwd, id]).toEqual([terminal.cwd, before.session]);
    const session = parseSession({ home, boot, uid, file, cwd, kind: home.epoch === null ? 'resident' : 'managed', launcher: 'herdr-pane',
      terminal: terminal.id, core: terminal.core, placement: terminal.placement, createdAt: terminal.createdAt,
      ...readSelection(file, presence.selection as Parameters<typeof readSelection>[1]) });
    const herdr = { binary: loadHerdrConfig(site.root).core.binary, node: { path: packages.node, sha256: packages.nodeSha256 } };
    const input = { sessions: [session], jobs, packageDir: pkg, herdr }, roots = [site.root, site.agentDir, cwd];
    const former = await formerWritersIndependent(site, roots);
    expect(former.transcripts).toContain(file);
    expect(former.stores).toContain(join(site.root, 'spider.db'));
    const rosterSha256 = sessionDigest(input.sessions);
    const binary = await realpath(selectedHcBinary());
    const table = parseWriterTable(await ledgerPlatform(process.platform).table());
    const children = [...table.values()].filter(row => row.parent === before.pid);
    const listeners = [];
    for (const { pid } of children) {
      if (await readlink(`/proc/${pid}/exe`) !== binary) continue;
      const argv = await processArguments(pid);
      expect(argv).toEqual([selectedHcBinary(), 'events', '--json']);
      listeners.push({ pid, birth: snapshotBirth(pid), argv });
    }
    expect(listeners).toHaveLength(1);
    console.log('R26-box: native listener', JSON.stringify({ owner: before.pid, binary, ...listeners[0] }));
    await suite.evidence('snapshot-inputs.json', { session, rosterSha256, former, listeners });

    // A second real Pi has no Spider extension, owner lock or roster entry.
    // Its removal must restore the same raw diagnostics and allow capture.
    const other = await suite.launchPi({ mode: 'rpc', cwd, args: ['--no-extensions', '--no-session'] });
    try {
      if (other.mode !== 'rpc') throw Error('expected RPC Pi');
      await other.rpc({ type: 'get_state' });
      const extra = { kind: 'pi', pid: other.pid, birth: snapshotBirth(other.pid) };
      console.log('R26-box: RPC Pi', JSON.stringify({ pid: other.pid, uid }));
      const held = await observeProcesses(site, input.sessions).catch(descriptorFailure);
      expect(held.rows).toHaveLength(1);
      expect(held.unknown).toBe(unknown + 1);
      expect(held.unknownWriters).toContainEqual(extra);
      console.log('R26-box: unowned Pi observed', JSON.stringify(extra));
      await expect(captureWriters(site, input, roots, boot)).rejects.toThrow(/^snapshot-writer$/);
    } finally { await other.close(); }
    const restored = await observeProcesses(site, input.sessions).catch(descriptorFailure);
    expect(restored.unknownWriters).toEqual(unknownWriters);
    expect(restored.unknown).toBe(unknown);
    const writers = await captureWriters(site, input, roots, boot, writerReads(boot, binary));
    checkWriterSnapshot(writers, input, boot, uid);
    expect(writers.formerWritersSha256).toBe(sha(canonicalJson(former)));
    const [listener] = listeners;
    expect(writers.pins.find(p => p.pid === listener.pid)).toMatchObject({ role: 'child', birth: listener.birth, path: binary,
      child: { kind: 'herdr-events', session: before.session, argv0: binary, argvPrefix: ['events', '--json'], clientSha256: sha(await readFile(binary)) } });
    expect(writers.pins.filter(p => p.role === 'owner').map(p => p.pid)).toEqual([before.pid]);
    expect(writers.pins.filter(p => p.role === 'broker').map(p => p.pid)).toEqual([before.broker]);
    // This is the raw view. Only journal-bound reconciliation may clear it.
    const broker = writers.pins.find(p => p.role === 'broker')!;
    expect(unknown).toBe(3);
    expect(unknownWriters).toEqual([{ kind: 'inventory-incomplete' },
      { kind: 'feed', session: before.session, pid: before.pid, birth: before.birth },
      { kind: 'broker', pid: broker.pid, birth: broker.birth }]);
    await suite.evidence('writer-observations.json', { unknown, unknownWriters, rosterProblems, writers });
    console.log('R26-box: writer capture verified', JSON.stringify({ machine: site.machine, rosterSha256, pins: writers.pins.length }));
  } finally {
    vi.unstubAllEnvs();
    relay.close();
  }
}
