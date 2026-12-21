// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync } from 'node:fs';
import { copyFile, mkdir, readFile, readdir, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { expect } from 'vitest';
import { migrate, openDb } from '@spider/db-core';
import { createExportPolicy } from '@spider/db-core/roam/event-policy';
import { exportBatch } from '@spider/db-core/roam/export';
import { writeLocal } from '@spider/db-core/roam/local-state';
import { writeRoamMachineRole } from '@spider/db-core/roam/machine-role';
import { mapWorkspace } from '@spider/db-core/roam/repo-map';
import { seedSession } from '@spider/db-core/roam/seed';
import { requestV0Broker } from '@spider/intercom/broker/roam-v0-client';
import type { V0Reply } from '@spider/intercom/roam-v0';
import { DEFAULT_LIMITS } from '@spider/roam/contracts';
import { createHomeStore as currentHomeStore } from '@spider/roam/relocate/home';
import type { HomeStore, HomeStoreOptions, RelocateHome, RelocateId, RunningHome, SessionId, SessionPlacement } from '@spider/roam/relocate/types';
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

const RELAY_ID = '00000000-0000-4000-8000-000000000001';
const SENDER_ID = '00000000-0000-4000-8000-000000000002';
const TARGET_ID = '00000000-0000-4000-8000-000000000003';
const BACKUP_ID = '00000000-0000-4000-8000-000000000004';
const RELAY_ALIAS = 'relay-1.invalid';
const BACKUP_ALIAS = 'relay-2.invalid';
const SENDER_ALIAS = 'dest.invalid';
const TARGET_ALIAS = 'target.invalid';
const quote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;

export interface V0FixtureCore { side: string; namespace: string; socket: string; env: Record<string, string>; coreId: string; pid: number }
export interface V0FixtureMachine { machineId: string; alias: string; core: V0FixtureCore; root: string; agent: string; cli: string; env: Record<string, string>; legacyPlacement: boolean }
export interface RelayEndpoint { id: string; machineId: string; alias: string; pi: RpcDriver; root: string; agent: string; file: string }

export async function previousIntercomBuild(suite: Suite, directory: string = join(scratchRoot(), 'compat-intercom')): Promise<IntercomBuild> {
  const missing = () => new HarnessError('missing-prerequisite',
    'The pinned intercom package is missing or incomplete. On Linux, run `bash scripts/ci/build-legacy-intercom.sh` from the checkout root. Move an incomplete compatibility directory aside first.');
  let revision: string;
  try { revision = (await readFile(join(directory, 'revision'), 'utf8')).trim(); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw missing(); throw error; }
  if (revision !== ciStories.legacyIntercom.revision || !existsSync(join(directory, 'stores.mjs'))) throw missing();
  let packed: IntercomBuild;
  try { packed = verifyPreviousIntercomRoot(join(directory, 'package')); }
  catch (error) {
    if (error instanceof HarnessError && ['packed-root-missing', 'packed-entry-missing'].includes(error.code)) throw missing();
    throw error;
  }
  await suite.evidence('pre-link-package.json', { revision, digests: packed.digests });
  return packed;
}
interface DoctorObservation { result: InvokeResult; diagnostics: { reason: string }[] }
type RelayStart = { kind: 'up'; doctor: DoctorObservation; reason: string };
export interface RelayFixture {
  sender: RelayEndpoint;
  target: RelayEndpoint;
  controls: { routes: object; homes: readonly RunningHome[]; homeObservations: object; endpoints: object };
  senderCli: string;
  readonly relayStart: RelayStart | undefined;
  startRelay(index: 0 | 1): Promise<void>;
  stopRelay(index: 0 | 1): Promise<void>;
  waitForDown(): Promise<DoctorObservation>;
  withoutBackupTargetRoute<T>(run: () => Promise<T>): Promise<T>;
  close(): Promise<void>;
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
  packed: IntercomBuild = suite.packed, sessions: 'fixture' | 'pi' = 'fixture'): Promise<V0FixtureMachine> {
  const base = suite.ownPath(join(suite.root, name)), root = suite.ownPath(join(base, 'g'));
  await mkdir(base, { recursive: true, mode: 0o700 });
  const staged = await stageRoamDestination({ root: base, sourceAgent: suite.directories.PI_CODING_AGENT_DIR,
    box: root, home: core.env.HOME, release: packed.root, sourceRelease: suite.packed.root, checkout: checkoutRoot(), cli: packed.roamCli });
  await copyFile(join(suite.directories.PI_CODING_AGENT_DIR, 'models.json'), join(staged.agent, 'models.json'));
  await copyFile(join(suite.directories.SPIDER_GLOBAL_ROOT, 'config.json'), join(root, 'config.json'));
  if (sessions === 'fixture') await mkdir(join(staged.agent, 'sessions'), { recursive: true, mode: 0o700 });
  suite.ledger.update(ledger => { (ledger.intercomDirectories ??= []).push(join(staged.agent, 'intercom')); });
  const env = { ...suite.env, ...core.env, HC_SESSION: core.namespace, HC_SOCKET: core.socket,
    HOME: core.env.HOME, PI_CODING_AGENT_DIR: staged.agent, PI_CODING_AGENT_SESSION_DIR: join(staged.agent, 'sessions'),
    SPIDER_GLOBAL_ROOT: root, SPIDER_ROAM_PI: suite.pi.launcher };
  return { machineId, alias, core, root, agent: staged.agent, cli: staged.cli, env, legacyPlacement: packed.root !== suite.packed.root };
}

const currentStores = { migrate, createStorePort, seedSession, exportBatch, mapWorkspace, createHomeStore: currentHomeStore };
type FixtureWriters = Omit<typeof currentStores, 'createHomeStore'> & { createHomeStore(options: HomeStoreOptions): HomeStore };

// The pinned Pi cannot open a current catalog. Its importer and workspace mapper
// must also use its own schema, including for the synthetic source batch.
async function fixtureStores(machine: V0FixtureMachine): Promise<FixtureWriters> {
  if (!machine.legacyPlacement) return currentStores;
  const url = pathToFileURL(join(scratchRoot(), 'compat-intercom', 'stores.mjs'));
  const pinned = await import(/* @vite-ignore */ url.href) as FixtureWriters & { SCHEMA_VERSION: number };
  if (pinned.SCHEMA_VERSION !== 14 || typeof pinned.createHomeStore !== 'function') throw new HarnessError('missing-prerequisite', 'Expected the pinned schema 14 intercom fixture writers');
  return pinned;
}

export async function configureMachine(suite: Suite, machine: V0FixtureMachine, role: 'hub' | 'box', hubMachineId: string, writers?: { migrate: typeof import('@spider/db-core').migrate }): Promise<void> {
  for (const directory of [join(machine.root, 'roam'), join(machine.root, 'herdr')]) await mkdir(directory, { recursive: true, mode: 0o700 });
  await writeFile(join(machine.root, 'roam', 'machine.json'), JSON.stringify({ machineId: machine.machineId }), { mode: 0o600 });
  await writeFile(join(machine.root, 'roam', 'config.json'), JSON.stringify({ enabled: true, role, machineId: machine.machineId,
    hubMachineId, peers: [], discoveryRoots: [], coreUnit: 'fixture.service',
    intercom: { enabled: false, machineAlias: machine.alias } }), { mode: 0o600 });
  await writeFile(join(machine.root, 'herdr', 'config.json'), JSON.stringify({ app: { binary: join(suite.root, 'closed-app'), home: suite.directories.HERDR_APP_HOME },
    core: { binary: suite.cores!.wrapper, config: join(suite.root, 'core.toml') }, globalRoot: machine.root,
    agentDirectory: machine.agent, shellRc: join(suite.root, 'shellrc'), spaces: [], machines: [] }), { mode: 0o600 });
  const { migrate } = writers ?? await fixtureStores(machine);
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

export async function observeV0Homes(hub: V0FixtureMachine, machines: readonly V0FixtureMachine[], ids: readonly SessionId[],
  homes: readonly RunningHome[]): Promise<{ machine: string; alias: string; homes: (RelocateHome | null)[] }[]> {
  const homeObservations = [];
  for (const machine of machines) {
    const { createHomeStore } = await fixtureStores(machine);
    const db = openDb(join(machine.root, 'spider.db'), { fileMustExist: true });
    try {
      const store = createHomeStore({ db, hubMachineId: hub.machineId, localMachineId: machine.machineId });
      const observed = await Promise.all(ids.map(id => store.read(id)));
      expect(observed).toEqual(homes);
      homeObservations.push({ machine: machine.machineId, alias: machine.alias, homes: observed });
    } finally { db.close(); }
  }
  return homeObservations;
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

export async function observeV0Endpoints(endpoints: readonly RelayEndpoint[], homes: readonly RunningHome[],
  scopes: readonly (string | null)[] = []): Promise<{ machine: string; alias: string; found: V0Reply; otherScope: V0Reply }[]> {
  const live = [];
  for (const [index, endpoint] of endpoints.entries()) {
    const scopeId = scopes[index] ?? null;
    const lookup = () => requestV0Broker(endpoint.agent, { kind: 'lookup', scopeId, selector: { by: 'id', value: endpoint.id } });
    const found = await waitFor(`live v0 endpoint ${endpoint.alias}`, lookup,
      value => value.kind === 'matches' && value.targets.length === 1 && value.targets[0].address.sessionId === endpoint.id &&
        value.targets[0].address.scopeId === scopeId && value.targets[0].homeEpoch === homes[index].epoch && Boolean(value.targets[0].endpointEpoch), deadline(30_000));
    expect(found).toMatchObject({ kind: 'matches', targets: [{ address: { sessionId: endpoint.id, scopeId }, homeEpoch: homes[index].epoch, endpointEpoch: expect.any(String) }] });
    const otherScope = await requestV0Broker(endpoint.agent, { kind: 'lookup', scopeId: 'other-scope', selector: { by: 'id', value: endpoint.id } });
    expect(otherScope).toEqual({ kind: 'matches', targets: [] });
    live.push({ machine: endpoint.machineId, alias: endpoint.alias, found, otherScope });
  }
  return live;
}

/** Set up private brokers and live v0 homes without starting the old federation. */
export async function relayFixture(suite: Suite, options: { secondRelay?: boolean } = {}): Promise<RelayFixture> {
  if (!suite.cores || process.platform !== 'linux') throw new HarnessError('missing-prerequisite', 'relay story needs owned Linux cores');
  const cores = suite.cores, packed = await previousIntercomBuild(suite);
  const brokers: OwnedProcess[] = [], sessions: RpcDriver[] = [], logs: { path: string; evidence: string }[] = [];
  const services = new Map<0 | 1, OwnedProcess>();
  let relayStart: RelayStart | undefined, relayCount = 0, closed = false;
  const call = (core: V0FixtureCore, argv: readonly string[]) => runHc(cores.wrapper, argv,
    { ...core.env, HC_SESSION: core.namespace, HC_SOCKET: assertSocketPath(suite.root, core.socket) });
  const addRoute = async (core: V0FixtureCore, destination: V0FixtureCore, alias: string, via: string) => {
    checked(await call(core, ['machine', 'add', '--via', via, '--name', alias, '--session', destination.namespace, '--json']), `${core.side} route to ${alias}`);
  };
  const linkRoute = async (core: V0FixtureCore, destination: V0FixtureCore, alias: string, via: string) => {
    suite.ledger.update(ledger => { ledger.machines.push({ side: core.side, name: alias }); });
    await addRoute(core, destination, alias, via);
  };
  const close = async (): Promise<void> => {
    if (closed) return; closed = true;
    const errors: unknown[] = [];
    for (const service of [...services.values()].reverse()) try { await service.stop(); } catch (error) { errors.push(error); }
    for (const pi of sessions.splice(0).reverse()) try { await pi.close(); } catch (error) { errors.push(error); }
    for (const broker of brokers.splice(0).reverse()) try { await broker.stop(); } catch (error) { errors.push(error); }
    for (const log of logs) if (existsSync(log.path)) try { await suite.keepEvidence(log.path, log.evidence); } catch (error) { errors.push(error); }
    for (const [file, name] of [[cores.recordLog, 'R19-hc.jsonl'], [cores.viaLog, 'R19-via.jsonl']] as const)
      try { await suite.keepEvidence(file, name); } catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(errors, 'relay fixture cleanup failed');
  };
  try {
    const third = await extraCore(suite, 'b', 'relay-target');
    const fourth = options.secondRelay ? await extraCore(suite, 'c', 'relay-backup') : undefined;
    const ownedCores = [cores.local, cores.dest, third, ...(fourth ? [fourth] : [])];
    if (new Set(ownedCores.map(core => core.coreId)).size !== ownedCores.length ||
        new Set(ownedCores.map(core => core.socket)).size !== ownedCores.length) throw new HarnessError('isolation-unproved', 'relay cores are not independent');
    const targetVia = await viaRoute(suite, third, 2);
    await linkRoute(cores.local, third, TARGET_ALIAS, targetVia);
    if (fourth) {
      await linkRoute(fourth, cores.dest, SENDER_ALIAS, await viaRoute(suite, cores.dest, 3));
      await linkRoute(fourth, third, TARGET_ALIAS, targetVia);
    }
    const relayMachine = await stageMachine(suite, cores.local, RELAY_ID, RELAY_ALIAS, 'm0', packed);
    const senderMachine = await stageMachine(suite, cores.dest, SENDER_ID, SENDER_ALIAS, 'm1', packed);
    const targetMachine = await stageMachine(suite, third, TARGET_ID, TARGET_ALIAS, 'm2', packed);
    const backupMachine = fourth ? await stageMachine(suite, fourth, BACKUP_ID, BACKUP_ALIAS, 'm3', packed) : undefined;
    const carriers = [relayMachine, ...(backupMachine ? [backupMachine] : [])];
    const sessionMachines = [senderMachine, targetMachine];
    const machines = [...carriers, ...sessionMachines];
    for (const machine of machines) await configureMachine(suite, machine, machine === relayMachine ? 'hub' : 'box', RELAY_ID);

    const peer = (machine: V0FixtureMachine) => ({ machineId: machine.machineId, alias: machine.alias, node: process.execPath,
      pi: suite.pi.launcher, cli: machine.cli, core: cores.wrapper, globalRoot: machine.root, agentDir: machine.agent });
    const relays = carriers.map(machine => machine.machineId);
    const carrierConfig = { version: 2, sendTo: sessionMachines.map(peer), acceptFrom: [], relays, linkTo: [SENDER_ID, TARGET_ID] };
    const configs = [
      ...carriers.map(() => carrierConfig),
      { version: 2, sendTo: [], acceptFrom: [{ machineId: TARGET_ID, alias: TARGET_ALIAS }], relays, linkTo: [] },
      { version: 2, sendTo: [], acceptFrom: [{ machineId: SENDER_ID, alias: SENDER_ALIAS }], relays, linkTo: [] },
    ];
    for (const [index, machine] of machines.entries())
      await writeFile(join(machine.root, 'roam', 'intercom-v0.json'), JSON.stringify(configs[index]), { mode: 0o600 });

    const senderList = await call(cores.dest, ['machine', 'ls', '--json']);
    const senderRows = checked(senderList, 'sender route list').machines;
    if (!Array.isArray(senderRows)) throw new HarnessError('isolation-unproved', 'sender machine list is malformed');
    expect(senderRows.filter(row => row?.name === TARGET_ALIAS || row?.id === third.coreId)).toEqual([]);
    const relayLists = [], identityReads = [];
    for (const carrier of carriers) {
      const listing = await call(carrier.core, ['machine', 'ls', '--json']);
      const rows = checked(listing, `${carrier.alias} route list`).machines;
      expect(rows).toHaveLength(2);
      relayLists.push({ alias: carrier.alias, listing });
      for (const machine of sessionMachines) {
        expect(rows).toContainEqual(expect.objectContaining({ name: machine.alias, id: machine.core.coreId }));
        const result = await call(carrier.core, ['exec', '--on', machine.alias, '--timeout', '15', '--', 'cat', '--', join(machine.root, 'roam', 'machine.json')]);
        expect(result.exitCode, result.stderr).toBe(0);
        expect(result.json).toEqual({ machineId: machine.machineId });
        identityReads.push({ relay: carrier.alias, alias: machine.alias, result });
      }
    }
    const routes = { relays: relayLists, sender: senderList, identityReads, configs };
    await suite.evidence('R19-routes.json', routes);

    const { ids, homes, files, cwds, placements, stores } = await stageV0Homes(suite, 'relay', relayMachine, machines, sessionMachines);
    await suite.evidence('R19-homes.json', { homes, placements });

    const endpoints: RelayEndpoint[] = [];
    for (const [index, machine] of sessionMachines.entries()) {
      const brokerLabel = `R19-broker-${index}`;
      logs.push({ path: join(suite.root, `${brokerLabel}.log`), evidence: `${brokerLabel}.log` });
      await startFixtureBroker(suite, machine.env, machine.agent, brokerLabel, brokers, packed.intercomBroker);
      const pi = await launchFixturePi(suite, machine.env, cwds[index], files[index], index === 0 ? 'relay-sender' : 'relay-target',
        ids[index], `R19-pi-${index}`, sessions, stores[index]);
      endpoints.push({ id: ids[index], machineId: machine.machineId, alias: machine.alias, pi, root: machine.root, agent: machine.agent, file: files[index] });
    }
    const live = await observeV0Endpoints(endpoints, homes);
    await suite.evidence('R19-live-endpoints.json', live);
    const homeObservations = await observeV0Homes(relayMachine, machines, ids, homes);
    await suite.evidence('R19-home-controls.json', { homes, homeObservations, placements });

    const doctor = async (): Promise<DoctorObservation> => {
      const result = await suite.invoke(process.execPath, [senderMachine.cli, 'roam', 'doctor', '--json'], senderMachine.env);
      let report: { value?: { diagnostics?: { reason: string }[] } };
      try { report = JSON.parse(result.stdout); } catch { throw new Error(`sender doctor did not return JSON: ${result.stdout} ${result.stderr}`); }
      if (!Array.isArray(report.value?.diagnostics)) throw new Error('sender doctor did not return value.diagnostics');
      return { result, diagnostics: report.value.diagnostics };
    };
    const startRelay: RelayFixture['startRelay'] = async index => {
      const carrier = carriers[index];
      if (!carrier || services.has(index)) throw new Error('only a configured, stopped relay can be started');
      const number = ++relayCount, log = join(suite.root, `R19-relay-${number}.log`);
      logs.push({ path: log, evidence: `R19-relay-${number}.log` });
      const relayProcess = spawnOwned(suite.ledger, { label: `R19-relay-${number}`, command: process.execPath,
        args: [carrier.cli, 'roam', 'agent', '--v0', 'relay'], env: carrier.env, cwd: suite.root, stdio: { log } });
      services.set(index, relayProcess);
      relayStart = await waitFor(`${carrier.alias} link is up`, async (): Promise<RelayStart | null> => {
        if (relayProcess.child.exitCode !== null || relayProcess.child.signalCode !== null) {
          const exit = await relayProcess.exited, text = await readFile(log, 'utf8');
          throw new Error(`relay exited before the link was up: ${JSON.stringify(exit)} ${text}`);
        }
        const observation = await doctor();
        const row = observation.diagnostics.find(item => typeof item.reason === 'string' && item.reason.startsWith(`intercom-link: ${carrier.alias} up;`));
        return row ? { kind: 'up', doctor: observation, reason: row.reason } : null;
      }, value => value !== null, deadline(30_000), { reconcileMs: 500 }) ?? undefined;
      await suite.evidence(`R19-relay-start-${number}.json`, relayStart!);
    };
    const stopRelay: RelayFixture['stopRelay'] = async index => {
      const service = services.get(index);
      if (!service) throw new Error('only a running relay can be stopped');
      await service.stop(); services.delete(index);
    };
    const waitForDown = async (): Promise<DoctorObservation> => {
      const down = await waitFor('relay link lease goes down', doctor,
        observation => observation.diagnostics.some(row => typeof row.reason === 'string' && row.reason.startsWith(`intercom-link: ${RELAY_ALIAS} down;`)),
        deadline(40_000), { reconcileMs: 1_000 });
      await suite.evidence(`R19-relay-down-${relayCount}.json`, down);
      return down;
    };
    const withoutBackupTargetRoute = async <T>(run: () => Promise<T>): Promise<T> => {
      if (!fourth) throw new Error('the backup relay is not configured');
      const status = checked(await call(fourth, ['server', 'status', '--json']), 'backup core before removing its route');
      if (status.pid !== fourth.pid || (status.core as { id?: unknown } | undefined)?.id !== fourth.coreId)
        throw new HarnessError('isolation-unproved', 'backup core identity changed');
      const removal = await call(fourth, ['machine', 'rm', TARGET_ALIAS, '--json']);
      if (removal.exitCode !== 0) throw new HarnessError('hc-failed', 'could not remove the owned backup-to-target route', removal);
      try {
        await suite.evidence('R19-backup-route-removed.json', removal);
        return await run();
      } finally {
        await addRoute(fourth, third, TARGET_ALIAS, targetVia);
      }
    };
    return { sender: endpoints[0], target: endpoints[1], senderCli: senderMachine.cli, controls: { routes, homes, homeObservations, endpoints: live },
      get relayStart() { return relayStart; }, startRelay, stopRelay, waitForDown, withoutBackupTargetRoute, close };
  } catch (error) {
    try { await close(); } catch (cleanup) { throw new AggregateError([error, cleanup], 'relay fixture setup and cleanup failed'); }
    throw error;
  }
}
