// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { createHash, randomUUID } from 'node:crypto';
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect } from 'vitest';
import { openDbReadOnly } from '@spider/db-core';
import { HELPER_EXCHANGE_FEATURE } from '@spider/intercom/protocol';
import { listIdLockOwners, localBootId } from '../../src/sessions/id-lock.js';
import { createProcessPresence } from '../../src/sessions/presence.js';
import { checkNativePolicy } from '../../../roam/src/deploy-native-policy.js';
import { legacyBrokerHash } from '../../../roam/src/deploy-mac.js';
import { collectSnapshotFacts } from '../../../roam/src/deploy-snapshot-facts.js';
import { draftInstallation, observeApprovedRoots, observeInstalled, observeShimMode, pinnedNodeVersionRunner } from '../../../roam/src/deploy-site-producers.js';
import { snapshotBirth } from '../../../roam/src/deploy-snapshot.js';
import type { Site } from '../../../roam/src/deploy-wire.js';
import { observeBrokerFeatures } from '../../../roam/src/intercom-helper.js';
import { runHc } from '../harness/hc.js';
import type { OwnedProcess } from '../harness/processes.js';
import { identityAlive } from '../harness/resources.js';
import type { Suite } from '../harness/suite.js';
import { deadline, waitFor } from '../harness/wait.js';
import type { BoxPackages } from './deploy-box-package.js';
import { startResident } from './roam-deploy.js';
import { configureMachine, extraCore, stageMachine, startFixtureBroker, viaRoute, type V0FixtureCore, type V0FixtureMachine } from './roam-relays.js';

const sha = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
const json = async (file: string) => JSON.parse(await readFile(file, 'utf8'));
const create = { flag: 'wx', mode: 0o600 } as const;

async function routes(suite: Suite) {
  const cores = suite.cores!;
  const boxes: { core: V0FixtureCore; alias: string }[] = [{ core: cores.dest, alias: cores.machine }];
  for (const [index, name] of [[2, 'b'], [3, 'c'], [4, 'e'], [5, 'f'], [6, 'g'], [7, 'h']] as const) {
    const core = await extraCore(suite, name, `ledger-${name}`), alias = `box-${index}.invalid`;
    suite.ledger.update(ledger => ledger.machines.push({ side: 'local', name: alias }));
    const result = await suite.hc(['machine', 'add', '--via', await viaRoute(suite, core, index), '--name', alias, '--session', core.namespace, '--json']);
    expect(result.exitCode, result.stderr).toBe(0);
    boxes.push({ core, alias });
  }
  const result = await suite.hc(['machine', 'ls', '--json']);
  expect(result.exitCode, result.stderr).toBe(0);
  const { machines } = result.json as { machines: { name: string; id: string }[] };
  for (const { core, alias } of boxes) expect(machines.filter(row => row.name === alias).map(row => row.id)).toEqual([core.coreId]);
  expect(new Set([cores.local.coreId, ...boxes.map(row => row.core.coreId)]).size).toBe(8);
  return boxes;
}

interface Box {
  machine: V0FixtureMachine; site: Site; pkg: string; loader: string; loaderSha256: string;
  terminal: string; broker: OwnedProcess;
}

export async function startBoxes(suite: Suite, packages: BoxPackages): Promise<{ boxes: Box[]; hub: V0FixtureMachine }> {
  const { old, installed } = packages;
  // Only import these modules after verifying the pinned v14 artifact.
  const writers = await import(/* @vite-ignore */ pathToFileURL(join(old, 'stores.mjs')).href);
  expect(writers.SCHEMA_VERSION).toBe(14);
  const { extensionShim } = await import(/* @vite-ignore */ pathToFileURL(join(installed.root, 'scripts/extension-shim.mjs')).href);
  const hub = await stageMachine(suite, suite.cores!.local, randomUUID(), 'hub.invalid', 'm0', installed);
  await configureMachine(suite, hub, 'hub', hub.machineId, writers);
  const boxes: Box[] = [];
  for (const { core, alias } of await routes(suite)) {
    const tag = `m${boxes.length + 1}`;
    const machine = await stageMachine(suite, core, randomUUID(), alias, tag, installed);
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
    const site: Site = { root, agentDir: agent, machine: machineId, role: 'box', runDir: join(root, 'roam/deploy/runs') };
    await mkdir(dirname(site.runDir), { mode: 0o700 });
    const base = dirname(root);
    env.SPIDER_HERDR_E2E_PROCESS_DOMAIN = join(base, 'manifest.json');
    await writeFile(env.SPIDER_HERDR_E2E_PROCESS_DOMAIN, JSON.stringify({ version: 1, root: base }), create);
    const result = await suite.invoke(process.execPath, [join(pkg, 'dist/roam/cli.mjs'), 'roam', 'status', '--json'], env, core.env.HOME);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout).hubMachineId).toBe(hub.machineId);
    const broker = await startFixtureBroker(suite, env, agent, `${tag}-broker`, [], join(pkg, 'dist/intercom/broker.mjs'));
    const terminal = await startResident(suite, { ...machine, hc: suite.cores!.wrapper, home: core.env.HOME });
    boxes.push({ machine, site, pkg, loader, loaderSha256: sha(source), terminal, broker });
  }
  return { boxes, hub };
}

export interface BoxObservation {
  machine: string; root: string; core: string; session: string; pid: number; birth: string; broker: number;
  tree: string; shim: string; native: string; build: string; terminal: string;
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
    tree: pin.treeSha256, shim: shim.sha256, native: pin.legacy!.nativeSha256, build: live.build!.sha, terminal };
}
