// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, realpath, rename, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect } from 'vitest';
import { openDbReadOnly } from '@spider/db-core';
import type { main as roamMain } from '../../../roam/src/cli.js';
import type { MovePolicyV1 } from '../../../roam/src/relocate/move-policy.js';
import type { V0ServiceOptions } from '../../../roam/src/production-controls.js';
import { processStartIdentity } from '../../src/jobs/handoff.js';
import { spawnOwned, type OwnedProcess } from '../harness/processes.js';
import type { Suite } from '../harness/suite.js';
import type { Side } from '../harness/hc.js';
import type { V0FixtureCore } from './roam-relays.js';
import { deadline, waitFor } from '../harness/wait.js';
import { enterHostingEnvironment, packOfflineRelease, parseV0SupervisorUnit, stageOfflineNode, stageOfflineNpm } from './roam-hosting.js';

export interface FixtureCommand { side: Side; node: string; cli: string; env: Record<string, string> }
export interface RoamingFixtureMachine extends FixtureCommand { id: string; root: string; agent: string }
export interface RoamSetupInputs {
  hub: FixtureCommand; hubCore: string; alias: string; release: string; operationId: string;
  box: { node: string; core: string; coreUnit: string; root: string; prefix: string; agent: string; env: Record<string, string> };
}
interface CommandResult { code: number; reason: string; value: unknown; message?: string }
interface CommandPorts<HubObservation> {
  run(host: FixtureCommand, argv: readonly string[]): Promise<CommandResult>;
  beforeProvision(hubId: string): Promise<HubObservation>;
  afterProvision(hubId: string, box: FixtureCommand, before: HubObservation): Promise<string>;
}
const machineId = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value);
const field = (value: unknown, key: string): unknown => value && typeof value === 'object' && Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined;

export type RoamBoxInput = RoamSetupInputs['box'] & {
  alias: string;
  operationId: string;
};
export interface RoamRosterInputs extends Pick<RoamSetupInputs, 'hub' | 'hubCore' | 'release'> {
  boxes: readonly RoamBoxInput[];
}
export interface RosterCommandPorts<HubObservation = unknown> {
  run: CommandPorts<HubObservation>['run'];
  beforeProvision: CommandPorts<HubObservation>['beforeProvision'];
  afterProvision(hubId: string, box: FixtureCommand, before: HubObservation, input: RoamBoxInput): Promise<string>;
}

function checkedRoamCommand(run: RosterCommandPorts['run']) {
  return async (target: FixtureCommand, argv: readonly string[], reasons: readonly string[]): Promise<unknown> => {
    const result = await run(target, ['roam', ...argv, '--json']);
    if (result.code !== 0 || !reasons.includes(result.reason)) {
      const message = result.message?.slice(0, 2000);
      throw new Error(`roam ${argv[0]} failed: ${result.reason}${message ? `: ${message}` : ''}`);
    }
    return result.value;
  };
}

/** Enroll one box against a running hub. */
export async function enrollRoamBox<T>(input: Pick<RoamRosterInputs, 'hub' | 'release'>, box: RoamBoxInput,
  hubId: string, before: T, ports: RosterCommandPorts<T>, existingIds: ReadonlySet<string>): Promise<RoamingFixtureMachine> {
  const run = checkedRoamCommand(ports.run);
  const { hub, release } = input;
  const provision = await run(hub, ['provision', box.alias, '--enroll', '--node', box.node, '--hc', box.core,
    '--box-root', box.root, '--npm-prefix', box.prefix, '--agent-dir', box.agent, '--core-unit', box.coreUnit,
    '--release', release, '--operation-id', box.operationId, '--use-destination-auth', '--yes'], ['installed', 'installed-hosting-disabled']);
  const installedCli = field(provision, 'installedCli');
  if (typeof installedCli !== 'string' || installedCli.length > 4096 || !isAbsolute(installedCli) || resolve(installedCli) !== installedCli ||
      !installedCli.startsWith(`${box.prefix}/`) || basename(installedCli) !== 'cli.mjs') throw new Error('provision did not return an installed CLI');
  const installed: FixtureCommand = { side: 'dest', node: box.node, cli: installedCli, env: box.env };
  const id = await ports.afterProvision(hubId, installed, before, box);
  if (!machineId(id) || id === hubId || existingIds.has(id)) throw new Error('provision did not publish a distinct box identity');
  await run(installed, ['enable'], ['roaming-enabled']);
  return { ...installed, id, root: box.root, agent: box.agent };
}

/** Ports observe the product files between commands. This driver never writes them. */
export async function runRoamEnrollmentCommands<T>(input: RoamRosterInputs, ports: RosterCommandPorts<T>):
  Promise<{ hubId: string; boxes: ReadonlyMap<string, RoamingFixtureMachine> }> {
  const { hub, hubCore } = input;
  if (input.boxes.length === 0 || new Set(input.boxes.map(box => box.alias.toLowerCase())).size !== input.boxes.length ||
      new Set(input.boxes.map(box => box.operationId)).size !== input.boxes.length) throw new Error('expected distinct roster aliases and operation IDs');
  const run = checkedRoamCommand(ports.run);
  const hubId = field(await run(hub, ['setup', '--hc', hubCore], ['setup-complete']), 'machineId');
  if (!machineId(hubId)) throw new Error('setup did not return a machine ID');
  await run(hub, ['enable'], ['roaming-enabled']);
  const before = await ports.beforeProvision(hubId);
  const boxes = new Map<string, RoamingFixtureMachine>(), ids = new Set<string>();
  for (const box of input.boxes) {
    const installed = await enrollRoamBox(input, box, hubId, before, ports, ids);
    boxes.set(box.alias, installed);
    ids.add(installed.id);
  }
  return { hubId, boxes };
}

export async function runRoamSetupCommands<T>(input: RoamSetupInputs, ports: CommandPorts<T>): Promise<{ hubId: string; boxId: string; box: FixtureCommand }> {
  const { alias, operationId } = input;
  const { hubId, boxes } = await runRoamEnrollmentCommands({ ...input, boxes: [{ ...input.box, alias, operationId }] }, {
    ...ports, afterProvision: (id, host, before) => ports.afterProvision(id, host, before),
  });
  const { id: boxId, side, node, cli, env } = boxes.get(alias)!;
  return { hubId, boxId, box: { side, node, cli, env } };
}

const INSTALL = 'setup-provision';
const CORE_UNIT = 'herdr-core.service';
const V0_UNIT = 'spider-roam-supervisor-v0.service';
const readJson = async (file: string): Promise<unknown> => JSON.parse(await readFile(file, 'utf8'));
/** Set the local alias that arrival notes name, replacing the config whole. Intercom stays as configured. */
async function setLocalAlias(file: string, machineAlias: string): Promise<void> {
  const config = await readJson(file);
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('roaming config is not an object');
  const intercom = field(config, 'intercom');
  const next = { ...config, intercom: { ...(intercom && typeof intercom === 'object' ? intercom : {}), machineAlias } };
  const temp = `${file}.${process.pid}.alias`;
  await writeFile(temp, JSON.stringify(next), { mode: 0o600, flag: 'wx' });
  await rename(temp, file);
}

export function commandResult(suite: Suite, name: string, code: number, stdout: string, stderr: string, diagnostic?: string): Promise<CommandResult> {
  return suite.evidence(`roam-setup-${name}.json`, { code, stdout, stderr, diagnostic }).then(() => {
    const value: unknown = JSON.parse(stdout);
    const reported = field(value, 'code'), reason = field(value, 'reason');
    if (reported !== code || typeof reason !== 'string') throw new Error(`invalid ${name} command result`);
    const message = field(value, 'message');
    return { code, reason, value: field(value, 'value'), message: diagnostic || (typeof message === 'string' ? message : stderr.trim()) };
  });
}
export async function invokeFixtureEnable(main: typeof roamMain, host: FixtureCommand, argv: readonly string[], lifecycle: Partial<V0ServiceOptions>):
  Promise<{ code: number; out: string; err: string; diagnostic?: string }> {
  const restore = enterHostingEnvironment(host.env);
  let out = '', err = '', diagnostic: string | undefined, code: number;
  try {
    code = await main(argv, { out: line => { out += line; }, err: line => { err += line; },
      diagnostic: message => { diagnostic = message.slice(0, 2000); } }, {
      bundleUrl: pathToFileURL(join(dirname(host.cli), '..', 'extension.js')), v0: { lifecycle },
    });
  } finally { restore(); }
  return { code, out, err, diagnostic };
}

export function managedPlist(text: string): { command: string; args: string[]; env: Record<string, string>; cwd: string } {
  const unescape = (value: string): string => value.replace(/&(amp|lt|gt|quot|apos);/g, (_, key: 'amp' | 'lt' | 'gt' | 'quot' | 'apos') =>
    ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" })[key]);
  const args = /<key>ProgramArguments<\/key><array>([^]*?)<\/array>/.exec(text)?.[1];
  const [command, ...argv] = [...(args ?? '').matchAll(/<string>(.*?)<\/string>/g)].map(entry => unescape(entry[1]));
  const rawEnv = /<key>EnvironmentVariables<\/key><dict>([^]*?)<\/dict>/.exec(text)?.[1];
  const working = /<key>WorkingDirectory<\/key><string>(.*?)<\/string>/.exec(text)?.[1];
  if (!command || argv.length !== 3 || !rawEnv || !working) throw new Error('invalid fixture launchd definition');
  const env = Object.fromEntries([...rawEnv.matchAll(/<key>(.*?)<\/key><string>(.*?)<\/string>/g)].map(entry => [entry[1], unescape(entry[2])]));
  return { command, args: argv, env, cwd: unescape(working) };
}

/** Stage sign-in and the offline installer dependencies. The box root is left for the CLI. */
export async function stageRoamBox(suite: Suite, core: V0FixtureCore, coreBinary: string, hubAgent: string, sha256: string,
  binding: Pick<RoamBoxInput, 'alias' | 'operationId'>):
  Promise<{ box: RoamBoxInput; expectedRelease: string; unitDir: string; pi: string; auth: string }> {
  const boxHome = core.env.HOME, boxRoot = suite.ownPath(join(boxHome, 'g')), boxAgent = suite.ownPath(join(boxHome, 'roam-agent'));
  const prefix = suite.ownPath(join(boxHome, '.local')), bin = suite.ownPath(join(boxHome, 'bin')), node = join(bin, 'node'), pi = join(prefix, 'bin/pi');
  const unitDir = suite.ownPath(join(boxHome, '.config/systemd/user')), coreUnit = join(unitDir, CORE_UNIT);
  const env = { ...suite.env, ...core.env, HC_SESSION: core.namespace, HC_SOCKET: core.socket, SPIDER_GLOBAL_ROOT: boxRoot,
    PATH: [bin, dirname(pi), suite.env.PATH].join(':'), PI_CODING_AGENT_DIR: boxAgent, PI_CODING_AGENT_SESSION_DIR: join(boxAgent, 'sessions'), SPIDER_ROAM_PI: pi,
    SPIDER_TEST_ROAM_SYSTEMCTL: join(bin, 'systemctl') };
  for (const dir of [join(boxAgent, 'sessions'), unitDir, bin]) await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFile(coreUnit, 'existing fixture core service\n', { mode: 0o600 });
  const auth = '{"fixture":{"type":"api_key","key":"fixture-only"}}\n';
  await writeFile(join(boxAgent, 'auth.json'), auth, { mode: 0o600 });
  await writeFile(join(boxAgent, 'models.json'), await readFile(join(hubAgent, 'models.json')), { mode: 0o600 });
  const settings = JSON.parse(await readFile(join(hubAgent, 'settings.json'), 'utf8'));
  await writeFile(join(boxAgent, 'settings.json'), JSON.stringify({ ...settings, packages: [suite.pi.providerPath, suite.pi.observerPath] }), { mode: 0o600 });
  suite.ledger.update(ledger => { (ledger.intercomDirectories ??= []).push(join(boxAgent, 'intercom')); });

  const expectedRelease = join(prefix, 'spider-releases', sha256, 'node_modules', '@guru-irl/spider');
  await stageOfflineNpm(suite, bin, boxRoot, prefix, sha256, binding.operationId);
  await stageOfflineNode(node, env, hubAgent);
  await writeFile(join(bin, 'systemctl'), `#!${process.execPath}
const args = process.argv.slice(2).join(' ');
if (args === '--user is-system-running') console.log('running');
else if (args === '--user show-environment') process.exitCode = 0;
else if (args === '--user show --property=Transient,FragmentPath,MainPID ${CORE_UNIT}')
  console.log(${JSON.stringify(`Transient=no\nFragmentPath=${coreUnit}\nMainPID=${core.pid}`)});
else if (args === '--user list-units --all --plain --no-legend --no-pager spider-pair-*.service') process.exitCode = 0;
else if (args === '--user list-unit-files --plain --no-legend --no-pager spider-pair-*.service') process.exitCode = 1;
else process.exitCode = 1;
`, { mode: 0o700 });

  return { box: { ...binding, node, core: coreBinary, coreUnit: CORE_UNIT, root: boxRoot, prefix, agent: boxAgent, env }, expectedRelease, unitDir, pi, auth };
}

/** Prepare only the external inputs. Both package commands and the installed runtimes are real. */
export async function prepareRoamingFixture(suite: Suite, input: { hubCoreWrapper?: string }): Promise<{
  hub: RoamingFixtureMachine; box: RoamingFixtureMachine; close(): Promise<void>;
}> {
  const cores = suite.cores;
  if (!cores || process.platform !== 'linux') throw new Error('roaming fixture setup requires the two owned Linux cores');
  const hubRoot = suite.directories.SPIDER_GLOBAL_ROOT, hubAgent = suite.directories.PI_CODING_AGENT_DIR;
  const plistDir = suite.ownPath(join(cores.local.env.HOME, 'Library/LaunchAgents'));
  const hubCore = input.hubCoreWrapper ? suite.ownPath(input.hubCoreWrapper) : cores.wrapper;
  const hub: FixtureCommand = { side: 'local', node: process.execPath, cli: suite.packed.roamCli,
    env: { ...suite.env, ...cores.local.env, HC_SESSION: cores.local.namespace, HC_SOCKET: cores.local.socket, SPIDER_GLOBAL_ROOT: hubRoot,
      PI_CODING_AGENT_DIR: hubAgent, PI_CODING_AGENT_SESSION_DIR: join(hubAgent, 'sessions'), SPIDER_ROAM_PI: suite.pi.launcher } };
  await mkdir(join(hubAgent, 'sessions'), { recursive: true, mode: 0o700 });
  const { tarball, sha256 } = await packOfflineRelease(suite);
  const { box, unitDir, expectedRelease, pi, auth } = await stageRoamBox(suite, cores.dest, cores.wrapper, hubAgent, sha256,
    { alias: cores.machine, operationId: INSTALL });
  const { env: boxEnv, root: boxRoot, agent: boxAgent, node } = box;

  const logs = [join(suite.root, 'v0-hub.log'), join(suite.root, 'v0-supervisor.log')];
  const managerCalls: Array<{ manager: 'launchctl' | 'systemctl'; args: readonly string[] }> = [];
  const services: OwnedProcess[] = [];
  let hubService: OwnedProcess | undefined, supervisor: OwnedProcess | undefined;
  const control = join(hubRoot, 'roam', 'relocate.sock');
  const close = async () => {
    for (const service of services.splice(0).reverse()) await service.stop();
    await suite.evidence('roam-setup-service-commands.json', managerCalls);
    for (const [i, file] of logs.entries()) if (existsSync(file)) await suite.keepEvidence(file, `v0-service-${i}.log`);
    await suite.keepEvidence(cores.recordLog, 'v0-hc.jsonl');
    await suite.keepEvidence(cores.viaLog, 'v0-via.jsonl');
  };
  const lifecycle = {
    launchd: { plistDir, serviceHome: hub.env.HOME, async launchctl(args: readonly string[]) {
      managerCalls.push({ manager: 'launchctl', args });
      const [action, domain, file] = args;
      expect(domain).toBe(`gui/${process.getuid?.()}`);
      if (args.length !== 3 || dirname(suite.ownPath(file)) !== plistDir || !/^com\.spider\.roam\.hub-v0(?:\.[a-f0-9]{16})?\.plist$/.test(basename(file)))
        throw new Error('unexpected launchctl definition');
      if (action === 'bootout' && !hubService) throw Object.assign(new Error('not loaded'), { code: 'service-not-loaded' });
      if (action !== 'bootstrap' || hubService) throw new Error('unexpected launchctl request');
      const plist = await readFile(file, 'utf8'), launch = managedPlist(plist);
      expect(launch).toMatchObject({ command: await realpath(hub.node), args: [await realpath(hub.cli), 'roam', 'hub-v0'], cwd: hubRoot,
        env: { SPIDER_GLOBAL_ROOT: hubRoot, SPIDER_ROAM_PI: await realpath(suite.pi.launcher), SPIDER_ROAM_HC: hubCore, HC_SESSION: cores.local.namespace, HC_SOCKET: cores.local.socket } });
      expect(plist).toContain('<key>Umask</key><integer>63</integer>');
      await suite.evidence('roam-setup-hub.plist', plist);
      hubService = spawnOwned(suite.ledger, { label: 'v0-hub', command: launch.command, args: launch.args,
        env: { ...hub.env, ...launch.env }, cwd: launch.cwd, stdio: { log: logs[0] } });
      services.push(hubService);
    } },
    systemd: { unitDir, async run(args: readonly string[]) {
      managerCalls.push({ manager: 'systemctl', args });
      const command = args.join(' ');
      if (command === '--user daemon-reload') return;
      if (command !== `--user enable --now ${V0_UNIT}` || supervisor) throw new Error('unexpected systemd request');
      const unit = await readFile(join(unitDir, V0_UNIT), 'utf8');
      const launch = parseV0SupervisorUnit(unit, process.execPath, join(expectedRelease, 'dist/roam/supervisor.mjs'));
      expect(launch.env).toMatchObject({ SPIDER_GLOBAL_ROOT: boxRoot, SPIDER_ROAM_PI: pi, PI_CODING_AGENT_DIR: boxAgent,
        SPIDER_ROAM_HC: cores.wrapper, HC_SESSION: cores.dest.namespace, HC_SOCKET: cores.dest.socket });
      await suite.evidence('roam-setup-supervisor.service', unit);
      supervisor = spawnOwned(suite.ledger, { label: 'v0-supervisor', command: launch.command, args: launch.args,
        env: { ...boxEnv, ...launch.env }, cwd: suite.root, stdio: { log: logs[1] } });
      services.push(supervisor);
    } },
  };
  const run = async (host: FixtureCommand, argv: readonly string[]) => {
    const name = `${host.side}-${argv[1]}`;
    if (argv[1] !== 'enable') {
      const result = await suite.invoke(host.node, [host.cli, ...argv], host.env);
      return commandResult(suite, name, result.exitCode, result.stdout, result.stderr);
    }
    const mainPath = join(dirname(host.cli), 'cli-main.mjs');
    // Both machines share one host name, so each gets its own alias before its service reads the config:
    // the hub is "mac" and the box is the core's machine name. R18 expects these names in arrival notes.
    const local = host.side === 'local';
    await setLocalAlias(join(local ? hubRoot : boxRoot, 'roam/config.json'), local ? 'mac' : cores.machine);
    const { main } = await import(/* @vite-ignore */ pathToFileURL(mainPath).href) as { main: typeof roamMain };
    const { code, out, err, diagnostic } = await invokeFixtureEnable(main, host, argv, lifecycle);
    return commandResult(suite, name, code, out, err, diagnostic);
  };
  const hubGeneration = async () => {
    if (!hubService) throw new Error('enable did not launch the hub');
    const pid = hubService.identity.pid, start = processStartIdentity(pid), socket = await stat(control, { bigint: true });
    if (!start || !socket.isSocket()) throw new Error('original hub or control socket missing');
    return { pid, start, device: String(socket.dev), inode: String(socket.ino) };
  };
  try {
    const result = await runRoamSetupCommands({ hub, hubCore, alias: cores.machine, release: tarball, operationId: INSTALL,
      box }, {
      run,
      async beforeProvision(hubId) {
        await waitFor('v0 hub control socket', async () => {
          if (hubService && (hubService.child.exitCode !== null || hubService.child.signalCode !== null)) throw new Error(await readFile(logs[0], 'utf8'));
          return existsSync(control);
        }, Boolean, deadline(20_000));
        const config = await readJson(join(hubRoot, 'roam/config.json')), routes = await readJson(join(hubRoot, 'roam/intercom-v0.json'));
        expect(config).toMatchObject({ machineId: hubId, hubMachineId: hubId, role: 'hub', enabled: true, peers: [] });
        expect(Object.hasOwn(config as object, 'syncMs')).toBe(false);
        expect(routes).toEqual({ version: 1, sendTo: [], acceptFrom: [] });
        expect(existsSync(boxRoot)).toBe(false);
        const generation = await hubGeneration();
        await suite.evidence('roam-setup-before-provision.json', { generation, config, routes });
        return generation;
      },
      async afterProvision(hubId, installed, previous) {
        expect(installed.cli).toBe(join(expectedRelease, 'dist/roam/cli.mjs'));
        expect(await realpath(suite.ownPath(installed.cli))).toBe(installed.cli);
        const identity = await readJson(join(boxRoot, 'roam/machine.json')), boxId = field(identity, 'machineId');
        if (!machineId(boxId) || boxId === hubId) throw new Error('invalid provisioned identity');
        const hubConfig = await readJson(join(hubRoot, 'roam/config.json')), boxConfig = await readJson(join(boxRoot, 'roam/config.json'));
        const hubRoutes = await readJson(join(hubRoot, 'roam/intercom-v0.json')), boxRoutes = await readJson(join(boxRoot, 'roam/intercom-v0.json'));
        const peer = { machineId: boxId, alias: cores.machine, globalRoot: boxRoot, agentDir: boxAgent, cli: installed.cli, core: cores.wrapper, node, pi, coreUnit: CORE_UNIT };
        expect(hubConfig).toMatchObject({ enabled: true, role: 'hub', machineId: hubId, peers: [peer] });
        expect(boxConfig).toMatchObject({ enabled: false, role: 'box', machineId: boxId, hubMachineId: hubId, coreUnit: CORE_UNIT, peers: [] });
        expect(boxRoutes).toEqual({ version: 1, sendTo: [], acceptFrom: [{ machineId: hubId, alias: 'mac' }] });
        expect(hubRoutes).toEqual({ version: 1, sendTo: [peer], acceptFrom: [] });
        expect(await readJson(join(boxRoot, 'herdr/config.json'))).toMatchObject({ globalRoot: boxRoot, agentDirectory: boxAgent, core: { binary: cores.wrapper } });
        expect(await readFile(join(boxAgent, 'auth.json'), 'utf8')).toBe(auth);
        expect(existsSync(join(unitDir, V0_UNIT))).toBe(false);
        const db = openDbReadOnly(join(boxRoot, 'spider.db'));
        if (!db) throw new Error('box database was not initialized');
        try {
          expect(db.pragma('user_version')).toBe(14);
          expect(db.prepare('SELECT machine_id, store_key, capture_enabled FROM roam_meta WHERE id=1').get()).toEqual({ machine_id: boxId, store_key: null, capture_enabled: 0 });
          expect(db.prepare('SELECT state FROM session_homes').all()).toEqual([]);
        } finally { db.close(); }
        const generation = await hubGeneration();
        expect(generation).toEqual(previous);
        await suite.evidence('roam-setup-after-provision.json', { generation, hubConfig, boxConfig, hubRoutes, boxRoutes, databaseVersion: 14 });
        // Ordinary Pi settings disable network consumers. Do not copy roaming or Herdr settings.
        const ordinary = JSON.parse(await readFile(join(hubRoot, 'config.json'), 'utf8'));
        const keys = ['organism.enabled', 'subagents.keepCacheWarm', 'usage.counter.poll', 'memory.reviewer.enabled',
          'skills.reviewer.enabled', 'embeddings.drain', 'subagents.extensions'];
        await writeFile(join(boxRoot, 'config.json'), JSON.stringify(Object.fromEntries(keys.map(key => [key, ordinary[key]]))), { mode: 0o600, flag: 'wx' });
        return boxId;
      },
    });
    await waitFor('v0 supervisor opens its journal', async () => {
      if (!supervisor) throw new Error('enable did not launch the supervisor');
      if (supervisor.child.exitCode !== null || supervisor.child.signalCode !== null) throw new Error(await readFile(logs[1], 'utf8'));
      return existsSync(join(boxRoot, 'roam', 'journal.db'));
    }, Boolean, deadline(20_000));
    for (const host of [hub, result.box]) {
      const doctor = await run(host, ['roam', 'doctor', '--json']);
      const diagnostics = field(doctor.value, 'diagnostics');
      expect(diagnostics).toEqual(expect.arrayContaining([expect.objectContaining({ reason: expect.stringMatching(/^legacy-upgrade-ready:/) })]));
      expect(diagnostics).not.toEqual(expect.arrayContaining([expect.objectContaining({ reason: expect.stringMatching(/^intercom-move-port-unavailable:/) })]));
    }
    return { hub: { ...hub, id: result.hubId, root: hubRoot, agent: hubAgent },
      box: { ...result.box, id: result.boxId, root: boxRoot, agent: boxAgent }, close };
  } catch (error) { await close(); throw error; }
}

/** Approve only the empty fixture's parent. Do not create the arrival leaf. */
export async function approveFixtureParent(suite: Suite, box: RoamingFixtureMachine): Promise<string> {
  const parent = suite.ownPath(join(box.env.HOME, 'src'));
  await mkdir(parent, { mode: 0o700 });
  const { dev, ino } = await stat(parent, { bigint: true });
  const policy: MovePolicyV1 = { version: 1,
    approvedParents: [{ path: parent, dev: String(dev), ino: String(ino), namePattern: '[a-z][a-z0-9-]*' }],
    protectedEntries: [], overrides: [], requireOverride: [], freeBytesFloor: 0, blockedWindows: [] };
  const bytes = JSON.stringify(policy);
  await writeFile(join(box.root, 'roam', 'move-policy.json'), bytes, { mode: 0o600, flag: 'wx' });
  await writeFile(join(box.root, 'roam', 'move-policy.sha256'), createHash('sha256').update(bytes).digest('hex') + '\n',
    { mode: 0o600, flag: 'wx' });
  return parent;
}
