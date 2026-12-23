// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync } from 'node:fs';
import { copyFile, mkdir, readFile, readdir, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { expect } from 'vitest';
import { migrate, openDb } from '@spider/db-core';
import { createExportPolicy } from '@spider/db-core/roam/event-policy';
import { exportBatch } from '@spider/db-core/roam/export';
import { writeLocal } from '@spider/db-core/roam/local-state';
import { writeRoamMachineRole } from '@spider/db-core/roam/machine-role';
import { mapWorkspace } from '@spider/db-core/roam/repo-map';
import { seedSession } from '@spider/db-core/roam/seed';
import { DEFAULT_LIMITS } from '@spider/roam/contracts';
import { createHomeStore as currentHomeStore } from '@spider/roam/relocate/home';
import type { HomeStore, HomeStoreOptions, RelocateId, RunningHome, SessionId, SessionPlacement } from '@spider/roam/relocate/types';
import { readLocalIdentity } from '@spider/roam/runtime';
import { createStorePort } from '@spider/roam/stores';
import { mark, text, tool } from './child-scripts.js';
import { associateNativeFixtureFolder, associatePrivateFixtureFolder, stageRoamDestination, type FixtureStores } from './roam-destination.js';
import ciStories from '../controls/ci-stories.json' with { type: 'json' };
import { assertSocketPath, checkoutRoot, HarnessError, scratchRoot } from '../harness/environment.js';
import { verifyPreviousIntercomRoot, type IntercomBuild } from '../harness/pack.js';
import { realHcBinary, runHc, type HcResult } from '../harness/hc.js';
import { writeScript, type RpcDriver } from '../harness/pi.js';
import { spawnOwned, type OwnedProcess } from '../harness/processes.js';
import { identityOf } from '../harness/resources.js';
import type { InvokeResult, Suite } from '../harness/suite.js';
import { deadline, waitFor } from '../harness/wait.js';

const quote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;

export interface V0FixtureCore { side: string; namespace: string; socket: string; env: Record<string, string>; coreId: string; pid: number }
export interface V0FixtureMachine { machineId: string; alias: string; core: V0FixtureCore; root: string; agent: string; cli: string; env: Record<string, string>; legacyPlacement: boolean; fixtureRoot?: string }
export interface RelayEndpoint { id: string; machineId: string; alias: string; pi: RpcDriver; root: string; agent: string; file: string }

export async function previousIntercomBuild(suite: Suite, directory: string = join(scratchRoot(), 'compat-intercom'),
  expectedRevision: string = ciStories.legacyIntercom.revision): Promise<IntercomBuild> {
  const missing = () => new HarnessError('missing-prerequisite',
    'The pinned intercom package is missing or incomplete. On Linux, run `bash scripts/ci/build-legacy-intercom.sh` from the checkout root. Move an incomplete compatibility directory aside first.');
  let revision: string;
  try { revision = (await readFile(join(directory, 'revision'), 'utf8')).trim(); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw missing(); throw error; }
  if (revision !== expectedRevision || !existsSync(join(directory, 'stores.mjs'))) throw missing();
  let packed: IntercomBuild;
  try { packed = verifyPreviousIntercomRoot(join(directory, 'package')); }
  catch (error) {
    if (error instanceof HarnessError && ['packed-root-missing', 'packed-entry-missing'].includes(error.code)) throw missing();
    throw error;
  }
  await suite.evidence(expectedRevision === ciStories.legacyIntercom.revision ? 'pre-link-package.json' : 'deployed-package.json', { revision, digests: packed.digests });
  return packed;
}
function checked(result: HcResult, what: string): Record<string, unknown> {
  if (result.exitCode !== 0 || !result.json || typeof result.json !== 'object' || Array.isArray(result.json)) {
    throw new HarnessError('hc-failed', `${what}: exit ${result.exitCode} ${result.stderr}`, result);
  }
  return result.json as Record<string, unknown>;
}

export async function extraCore(suite: Suite, namespace: 'b' | 'c', side: 'relay-target' | 'relay-backup' | 'direct-target' | 'box-b' | 'box-next'): Promise<V0FixtureCore> {
  const cores = suite.cores!;
  const env: Record<string, string> = { ...cores.dest.env, HC_SESSION: namespace, HOME: suite.ownPath(join(suite.root, `h${namespace}`)),
    TMPDIR: suite.ownPath(join(suite.root, `t${namespace}`)), XDG_CONFIG_HOME: suite.ownPath(join(suite.root, `c${namespace}`)) };
  for (const key of ['HC_SOCKET', 'HC_TERMINAL_ID', 'HC_TERMINAL_SOCKET', 'HC_SCOPE', 'XDG_RUNTIME_DIR']) delete env[key];
  for (const dir of [env.HOME, env.TMPDIR, join(env.XDG_CONFIG_HOME, 'herdr-core')]) await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFile(join(env.XDG_CONFIG_HOME, 'herdr-core', 'config.toml'), 'notes = false\n', { mode: 0o600 });
  const socket = assertSocketPath(suite.root, join(env.XDG_STATE_HOME, 'herdr-core', namespace, `${namespace}.sock`));
  suite.ledger.update(ledger => { ledger.cores.push({ side, namespace, socket, hcBinary: realHcBinary(), env }); });
  const call = (args: readonly string[]) => runHc(cores.wrapper, args, env);
  checked(await call(['server', 'start', '--json']), `${side} core start`);
  const status = checked(await call(['server', 'status', '--json']), `${side} core status`);
  const core = status.core as { id?: unknown } | undefined;
  if (status.version !== '0.1.16' || typeof status.pid !== 'number' || typeof core?.id !== 'string' || !lstatSync(socket).isSocket()) {
    throw new HarnessError('isolation-unproved', `${side} is not an owned hc 0.1.16 core`, status);
  }
  const identity = identityOf(status.pid);
  suite.ledger.update(ledger => {
    const entry = ledger.cores.find(item => item.side === side)!;
    entry.coreId = core.id as string; entry.pid = identity.pid; entry.start = identity.start;
  });
  return { side, namespace, socket, env, coreId: core.id, pid: status.pid };
}

export async function viaRoute(suite: Suite, destination: V0FixtureCore, index: 2 | 3): Promise<string> {
  const descriptor = suite.ownPath(join(suite.root, `via-i${index}.json`));
  const via = suite.ownPath(join(suite.root, 'bin', `via-i${index}`));
  await writeFile(descriptor, JSON.stringify({ root: suite.root, env: destination.env, log: suite.cores!.viaLog,
    ledgerPath: suite.ledger.path, socket: destination.socket, viaDirectory: join(suite.root, 'via-processes') }), { mode: 0o600 });
  const program = fileURLToPath(new URL('./via.mjs', import.meta.url));
  await writeFile(via, `#!/bin/sh\nexec 9<"$0"\nexec ${quote(process.execPath)} ${quote(program)} ${quote(descriptor)} "$@"\n`, { mode: 0o700 });
  return via;
}

export async function stageMachine(suite: Suite, core: V0FixtureCore, machineId: string, alias: string, name: string,
  packed: IntercomBuild = suite.packed): Promise<V0FixtureMachine> {
  const base = suite.ownPath(join(suite.root, name)), root = suite.ownPath(join(base, 'g'));
  await mkdir(base, { recursive: true, mode: 0o700 });
  const staged = await stageRoamDestination({ root: base, sourceAgent: suite.directories.PI_CODING_AGENT_DIR,
    box: root, home: core.env.HOME, release: packed.root, sourceRelease: suite.packed.root, checkout: checkoutRoot(), cli: packed.roamCli });
  await copyFile(join(suite.directories.PI_CODING_AGENT_DIR, 'models.json'), join(staged.agent, 'models.json'));
  await copyFile(join(suite.directories.SPIDER_GLOBAL_ROOT, 'config.json'), join(root, 'config.json'));
  await mkdir(join(staged.agent, 'sessions'), { recursive: true, mode: 0o700 });
  suite.ledger.update(ledger => { (ledger.intercomDirectories ??= []).push(join(staged.agent, 'intercom')); });
  const env = { ...suite.env, ...core.env, HC_SESSION: core.namespace, HC_SOCKET: core.socket,
    HOME: core.env.HOME, PI_CODING_AGENT_DIR: staged.agent, PI_CODING_AGENT_SESSION_DIR: join(staged.agent, 'sessions'),
    SPIDER_GLOBAL_ROOT: root, SPIDER_ROAM_PI: suite.pi.launcher };
  const fixtureRoot = packed.root === suite.packed.root ? undefined : dirname(packed.root);
  const revision = fixtureRoot ? (await readFile(join(fixtureRoot, 'revision'), 'utf8')).trim() : undefined;
  return { machineId, alias, core, root, agent: staged.agent, cli: staged.cli, env,
    legacyPlacement: revision === ciStories.legacyIntercom.revision, fixtureRoot };
}

const currentStores = { migrate, createStorePort, seedSession, exportBatch, mapWorkspace, createHomeStore: currentHomeStore };
type FixtureWriters = Omit<typeof currentStores, 'createHomeStore'> & { createHomeStore(options: HomeStoreOptions): HomeStore };

// The pinned Pi cannot open a current catalog. Its importer and workspace mapper
// must also use its own schema, including for the synthetic source batch.
async function fixtureStores(machine: V0FixtureMachine): Promise<FixtureWriters> {
  if (!machine.fixtureRoot) return currentStores;
  const url = pathToFileURL(join(machine.fixtureRoot, 'stores.mjs'));
  const pinned = await import(/* @vite-ignore */ url.href) as FixtureWriters & { SCHEMA_VERSION: number };
  const expectedSchema = machine.legacyPlacement ? 14 : 15;
  if (pinned.SCHEMA_VERSION !== expectedSchema || typeof pinned.createHomeStore !== 'function')
    throw new HarnessError('missing-prerequisite', `Expected pinned schema ${expectedSchema} intercom fixture writers`);
  return pinned;
}

export async function configureMachine(suite: Suite, machine: V0FixtureMachine, role: 'hub' | 'box', hubMachineId: string): Promise<void> {
  for (const directory of [join(machine.root, 'roam'), join(machine.root, 'herdr')]) await mkdir(directory, { recursive: true, mode: 0o700 });
  await writeFile(join(machine.root, 'roam', 'machine.json'), JSON.stringify({ machineId: machine.machineId }), { mode: 0o600 });
  await writeFile(join(machine.root, 'roam', 'config.json'), JSON.stringify({ enabled: true, role, machineId: machine.machineId,
    hubMachineId, peers: [], discoveryRoots: [], coreUnit: 'fixture.service',
    intercom: { enabled: false, machineAlias: machine.alias } }), { mode: 0o600 });
  await writeFile(join(machine.root, 'herdr', 'config.json'), JSON.stringify({ app: { binary: join(suite.root, 'closed-app'), home: suite.directories.HERDR_APP_HOME },
    core: { binary: suite.cores!.wrapper, config: join(suite.root, 'core.toml') }, globalRoot: machine.root,
    agentDirectory: machine.agent, shellRc: join(suite.root, 'shellrc'), spaces: [], machines: [] }), { mode: 0o600 });
  const { migrate } = await fixtureStores(machine);
  const db = openDb(join(machine.root, 'spider.db'));
  try {
    migrate(db, 'global', { machineId: machine.machineId, globalRoot: machine.root });
    db.prepare("UPDATE roam_meta SET store_key='global' WHERE id=1").run();
    writeRoamMachineRole(db, { version: 1, role, machineId: machine.machineId, hubMachineId });
  } finally { db.close(); }
}

export async function stageV0Homes(suite: Suite, label: string, hub: V0FixtureMachine,
  machines: readonly V0FixtureMachine[], sessionMachines: readonly V0FixtureMachine[]): Promise<{
    ids: SessionId[]; homes: RunningHome[]; files: string[]; cwds: string[]; placements: SessionPlacement[]; stores: (FixtureStores | undefined)[];
  }> {
  const ids = sessionMachines.map(() => randomUUID() as SessionId);
  const homes: RunningHome[] = [];
  const { createHomeStore } = await fixtureStores(hub);
  const hubDb = openDb(join(hub.root, 'spider.db'));
  try {
    const store = createHomeStore({ db: hubDb, hubMachineId: hub.machineId, localMachineId: hub.machineId });
    for (const [index, machine] of sessionMachines.entries()) {
      const initial = await store.initialize(ids[index], hub.machineId);
      if (machine === hub) { homes.push(initial); continue; }
      const moving = { ...initial, state: 'moving', destination: machine.machineId, moveId: `v0-${randomUUID()}` as RelocateId, epoch: initial.epoch + 1 } as const;
      const running: RunningHome = { ...moving, state: 'running', machineId: machine.machineId, destination: null, epoch: moving.epoch + 1 };
      expect(await store.compareAndSwap(initial, moving)).toMatchObject({ kind: 'applied' });
      expect(await store.compareAndSwap(moving, running)).toEqual({ kind: 'applied', home: running });
      homes.push(running);
    }
  } finally { hubDb.close(); }
  for (const machine of machines.filter(machine => machine !== hub)) {
    const db = openDb(join(machine.root, 'spider.db'));
    try {
      const insert = db.prepare('INSERT INTO session_homes(session_id,machine_id,epoch,move_id,updated_at,state,destination) VALUES (?,?,?,?,?,?,?)');
      for (const home of homes) insert.run(home.sessionId, home.machineId, home.epoch, home.moveId, home.updatedAt, home.state, home.destination);
    } finally { db.close(); }
  }
  const files: string[] = [], cwds: string[] = [], placements: SessionPlacement[] = [], stores: (FixtureStores | undefined)[] = [];
  for (const [index, machine] of sessionMachines.entries()) {
    const logicalPath = [`${label}-${index}`] as const;
    // The pinned compatibility package predates linked placements and store locators.
    const cwd = machine.legacyPlacement ? await suite.project(logicalPath[0]) : suite.ownPath(join(machine.env.HOME, ...logicalPath));
    const file = suite.ownPath(join(machine.agent, 'sessions', `${ids[index]}.jsonl`));
    if (!machine.legacyPlacement) await mkdir(cwd, { mode: 0o700 });
    await writeFile(file, [
      { type: 'session', version: 3, id: ids[index], cwd, timestamp: '2026-01-01T00:00:00Z' },
      { type: 'message', id: 'seed', parentId: null, timestamp: '2026-01-01T00:00:00Z', message: { role: 'user', content: 'fixture history', timestamp: 1 } },
    ].map(row => JSON.stringify(row)).join('\n') + '\n', { mode: 0o600 });
    const repoKey = randomUUID(), workspaceId = randomUUID();
    const worktree = `worktree:${repoKey}:${workspaceId}` as const;
    const { dev, ino } = lstatSync(cwd, { bigint: true });
    const endpoint = { sessionId: ids[index], machineId: machine.machineId, historyMachine: hub.machineId, cwd, file };
    const placement: SessionPlacement = machine.legacyPlacement
      ? { ...endpoint, repoKey, workspaceId, repository: cwd, stores: ['global', worktree] }
      : { ...endpoint, version: 1, logicalPath, stores: [worktree, `repo:${repoKey}`],
          nativeOrigin: machine === hub ? { machineId: hub.machineId, folder: { path: cwd, dev: String(dev), ino: String(ino) }, file } : null };
    const db = openDb(join(machine.root, 'spider.db'));
    try {
      // Seed the hub history and import it into each box before Pi claims its home.
      stores.push(placement.version !== 1 ? undefined : machine === hub
        ? await associateNativeFixtureFolder(db, machine.machineId, cwd, placement.stores)
        : associatePrivateFixtureFolder(db, machine.machineId, cwd, placement.stores));
      const { migrate, createStorePort, seedSession, exportBatch, mapWorkspace } = await fixtureStores(machine);
      const incoming = createStorePort(readLocalIdentity(machine.root), db,
        placement.version !== 1 ? { unmappedWorktree: worktree } : {});
      try {
        if (machine === hub) {
          const { db: source } = incoming.openStore(worktree);
          source.prepare('INSERT INTO sessions(id,started_at) VALUES (?,1)').run(ids[index]);
          seedSession(source, ids[index], homes[index].epoch, worktree, DEFAULT_LIMITS.hardBatchBytes);
        } else {
          const source = openDb(suite.ownPath(join(suite.root, `origin-${label}-${index}.db`)));
          try {
            migrate(source, 'worktree', { machineId: hub.machineId, globalRoot: hub.root });
            // Stand in for the source Pi's startup row (packages/host/src/hooks.ts:155).
            source.prepare('INSERT INTO sessions(id,started_at) VALUES (?,1)').run(ids[index]);
            seedSession(source, ids[index], 1, worktree, DEFAULT_LIMITS.hardBatchBytes);
            const batch = await exportBatch(source, { after: 0, targetBytes: DEFAULT_LIMITS.targetBatchBytes, batchId: randomUUID() },
              createExportPolicy((_file, machineId) => ({ machineId, reference: 'unavailable' })));
            try {
              await incoming.accept(worktree, batch);
            } finally { await unlink(batch.file); }
          } finally { source.close(); }
        }
      } finally { incoming.close(); }
      if (placement.version !== 1) await mapWorkspace(db, { repoKey, workspaceId, path: cwd });
      writeLocal(db, 'relocate-managed', ids[index], placement);
    } finally { db.close(); }
    files.push(file); cwds.push(cwd); placements.push(placement);
  }
  return { ids, homes, files, cwds, placements, stores };
}

export async function startFixtureBroker(suite: Suite, env: Record<string, string>, agent: string, label: string, brokers: OwnedProcess[],
  entry: string = suite.packed.intercomBroker, nodeOptions: readonly string[] = []): Promise<OwnedProcess> {
  const log = suite.ownPath(join(suite.root, `${label}.log`));
  const broker = spawnOwned(suite.ledger, { label, command: process.execPath, args: [...nodeOptions, entry], env,
    cwd: suite.root, stdio: { log } });
  brokers.push(broker);
  await waitFor('owned private intercom broker', () => {
    if (broker.child.exitCode !== null || broker.child.signalCode !== null) throw new Error(`broker exited: ${log}`);
    try { return lstatSync(join(agent, 'intercom', 'broker.sock')).isSocket(); } catch { return false; }
  }, Boolean, deadline(30_000));
  return broker;
}

export async function launchFixturePi(suite: Suite, env: Record<string, string>, cwd: string, file: string,
  name: string, id: string, label: string, sessions: RpcDriver[], stores?: FixtureStores): Promise<RpcDriver> {
  const launchEnv = { ...env, GIT_CEILING_DIRECTORIES: suite.root };
  const driver = await suite.launchPi({ mode: 'rpc', cwd, args: ['--session', file, '--name', name], extraEnv: launchEnv, label });
  if (driver.mode !== 'rpc') throw new Error('RPC driver required');
  sessions.push(driver);
  const started = await driver.waitEvent('session_start', () => true, deadline(30_000));
  expect(started.sessionId).toBe(id);
  expect(started.sessionFile).toBe(file);
  if (!stores) return driver;
  const marker = 'linked-store-probe';
  const work = `Project proof for ${id}`, memory = `Repo proof for ${id}`;
  await writeScript(suite.pi.scriptPath, { story: suite.story, scripts: { [marker]: [
    tool('linked-project', { action: 'ledger', op: 'add', goal: work, doneWhen: 'The linked project store is verified', next: 'Inspect the linked store' }),
    tool('linked-repo', { action: 'remember', scope: 'repo', category: 'convention', content: memory,
      justification: 'Keep this example convention with the fixture repo for its future agents.' }),
    text('Linked store probe complete'),
  ] } });
  const settled = await driver.prompt(mark(marker));
  const events = await driver.events();
  await suite.evidence(`${label}-stores.json`, { cwd, stores, settled, events });
  expect(settled.type, `linked store probe for ${label}`).toBe('agent_settled');
  for (const callId of ['linked-project', 'linked-repo']) {
    expect(events).toContainEqual(expect.objectContaining({ type: 'tool_execution_end', toolCallId: callId, isError: false }));
  }
  const catalog = openDb(join(env.SPIDER_GLOBAL_ROOT, 'spider.db'), { fileMustExist: true });
  try {
    expect(catalog.prepare('SELECT db_path FROM projects WHERE real_path=?').pluck().all(cwd),
      'the packaged Pi registered the exact linked project DB').toEqual([stores.project]);
  } finally { catalog.close(); }
  const project = openDb(stores.project, { fileMustExist: true }), repo = openDb(stores.repo, { fileMustExist: true });
  try {
    expect(project.prepare('SELECT goal FROM ledger_work WHERE session_id=? AND goal=?').pluck().get(id, work)).toBe(work);
    expect(repo.prepare('SELECT content FROM memory WHERE content=?').pluck().get(memory)).toBe(memory);
  } finally { project.close(); repo.close(); }
  const hub = readLocalIdentity(env.SPIDER_GLOBAL_ROOT).role === 'hub';
  if (hub) expect(stores).toEqual({ project: join(cwd, '.spider', 'project.db'), repo: join(cwd, '.spider', 'repo.db') });
  expect(await readdir(cwd)).toEqual(hub ? ['.spider'] : []);
  return driver;
}
