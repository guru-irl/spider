// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { fixtureApproval, type FixtureDecision } from './roam-deploy-approval.js';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, readFile, readdir, rename, symlink, writeFile } from 'node:fs/promises';
import { createServer, type Socket } from 'node:net';
import { dirname, join } from 'node:path';
import { openDbReadOnly } from '@spider/db-core';
import type { Peer } from '@spider/roam/contracts';
import { launchctlBinary, systemctlBinary } from '../../../roam/src/service-manager.js';
import { fixtureProcessDomain } from '../../../host/src/herdr/fixture-process-domain.js';
import { listIdLockOwners } from '../../src/sessions/id-lock.js';
import { assertSocketPath, checkoutRoot } from '../harness/environment.js';
import { runHc } from '../harness/hc.js';
import { readObserved } from '../harness/pi.js';
import { spawnOwned, type OwnedProcess } from '../harness/processes.js';
import { identityAlive, identityOf, type ProcessIdentity } from '../harness/resources.js';
import type { Suite } from '../harness/suite.js';
import { deadline, waitFor } from '../harness/wait.js';
import { configureMachine, extraCore, previousIntercomBuild, stageMachine, viaRoute, type V0FixtureMachine } from './roam-relays.js';

interface Site extends V0FixtureMachine {
  home: string; ports: string; launchctl: string; systemctl: string; serviceNode: string; hc: string;
}
interface Job {
  machine: string; label: string; loaded: boolean; enabled: boolean; masked: boolean; active: boolean; identity?: ProcessIdentity;
}
interface Owner { machine: string; session: string; pid: number; startIdentity: string; bootId: string }
export interface Snapshot {
  run: string | null; phase: string; reason: string; actionCounts: Record<string, number>; pauses: number;
  machineIds: string[]; databaseIds: string[]; dbVersions: number[]; owners: Owner[]; liveIds: string[];
  fileHashes: string[]; buildStamps: string[]; jobs: Job[]; elapsedMs: number; setupMs: number;
}
export interface DeployFixture {
  readonly sites: readonly Site[]; readonly candidateStamp: string;
  invoke(args: readonly string[], decision?: FixtureDecision): Promise<number>;
  approvalEcho(value: string): Promise<string>;
  interrupt(phase: string): Promise<void>;
  fault(kind: 'lost-reply' | 'failed-install' | 'hold' | 'preflight'): Promise<void>;
  inspect(): Promise<Snapshot>;
  close(): Promise<void>;
}

const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const readJson = async (file: string) => JSON.parse(await readFile(file, 'utf8'));
const privateFile = { flag: 'wx', mode: 0o600 } as const;
async function publish(file: string, value: unknown) {
  const next = `${file}.${randomUUID()}`;
  await writeFile(next, JSON.stringify(value), privateFile);
  await rename(next, file);
}
function stamp(bytes: Buffer) {
  const marker = /SPIDER_BUILD_ID=\S+ v\S+/.exec(bytes.subarray(0, 4096).toString())?.[0];
  if (!marker) throw new Error('missing installed build identity');
  return marker;
}

// Keep manager processes in the same ledger as the cores. A bootstrap cannot
// reply until spawnOwned has recorded both the detached PID and its birth.
async function manager(suite: Suite, site: Site, target: Site, sites: readonly Site[]) {
  const socket = assertSocketPath(suite.root, join(site.ports, 'm.s'));
  const domain = `gui/${process.getuid!()}`;
  const children = new Map<string, OwnedProcess>();
  const units = new Map<string, Job>();
  const connections = new Set<Socket>();
  const holds = new Set<Socket>();
  const release = () => { for (const client of holds) client.end(); };
  const jobs = () => [...units.values()].map(job => ({ ...job, active: job.identity ? identityAlive(job.identity) : job.active }));
  const launch = async (file: string) => {
    const xml = await readFile(suite.ownPath(file), 'utf8');
    const decode = (s: string) => s.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&quot;', '"').replaceAll('&apos;', "'").replaceAll('&amp;', '&');
    const label = /<key>Label<\/key>\s*<string>([^<]+)<\/string>/.exec(xml)?.[1];
    const cwd = /<key>WorkingDirectory<\/key>\s*<string>([^<]+)<\/string>/.exec(xml)?.[1];
    const array = /<key>ProgramArguments<\/key>\s*<array>([^]*?)<\/array>/.exec(xml)?.[1] ?? '';
    const [command, entry, ...args] = [...array.matchAll(/<string>([^<]*)<\/string>/g)].map(m => decode(m[1]));
    if (!label || !/^com\.spider\.deploy\.[a-f0-9-]{36}$/.test(label) || units.has(label) || !cwd || command !== process.execPath || !entry)
      throw new Error('unexpected fixture job');
    const vars = /<key>EnvironmentVariables<\/key>\s*<dict>([^]*?)<\/dict>/.exec(xml)?.[1] ?? '';
    const env: Record<string, string> = { HOME: site.home, PATH: site.env.PATH, LANG: 'C' };
    for (const [, key, value] of vars.matchAll(/<key>([^<]+)<\/key>\s*<string>([^<]*)<\/string>/g)) {
      if (!['HOME', 'PATH', 'LANG', 'SPIDER_TEST_FIXTURE_CHECKOUT', 'SPIDER_TEST_ROAM_LAUNCHCTL', 'SPIDER_TEST_ROAM_SYSTEMCTL'].includes(key))
        throw new Error('unexpected job environment');
      env[key] = decode(value);
    }
    if (env.HOME !== site.home) throw new Error('foreign job home');
    const child = spawnOwned(suite.ledger, { label, command, args: [suite.ownPath(entry), ...args], env,
      cwd: suite.ownPath(decode(cwd)), stdio: { log: suite.ownPath(join(site.ports, `${label}.log`)) } });
    children.set(label, child);
    units.set(label, { label, machine: site.machineId, loaded: true, enabled: true, active: true, masked: false, identity: child.identity });
  };
  const dispatch = async (kind: string, args: string[]) => {
    const [op, name, file] = args;
    if (kind === 'launchctl') {
      if (op === 'bootstrap' && name === domain && file) { await launch(file); return ''; }
      if (op === 'print-disabled' && name === domain) return 'disabled services = {}\n';
      if (!name?.startsWith(`${domain}/`)) throw new Error('wrong domain');
      const label = name.slice(domain.length + 1), child = children.get(label);
      if (!child) throw new Error('not loaded');
      if (op === 'print') return `${name} = {\n${identityAlive(child.identity) ? ` state = running\n pid = ${child.identity.pid}\n` : ' state = exited\n'}}\n`;
      if (op === 'bootout') { await child.stop(); children.delete(label); units.delete(label); return ''; }
    }
    if (kind === 'systemctl' && op === '--user') {
      if (name === 'daemon-reload') {
        const failure = join(site.ports, 'fail-reload');
        if (existsSync(failure)) {
          await rename(failure, `${failure}.consumed`);
          throw new Error('fixture refused the new definition');
        }
        return '';
      }
      const label = args.find(arg => /^fixture-[\w.-]+\.(timer|service)$/.test(arg));
      const job = label && units.get(label);
      if (!job) throw new Error('missing fixture unit');
      switch (name) {
        case 'show': return `LoadState=${job.masked ? 'masked' : 'loaded'}\nUnitFileState=${job.masked ? 'masked' : job.enabled ? 'enabled' : 'disabled'}\nActiveState=${job.active ? 'active' : 'inactive'}\n`;
        case 'enable': case 'disable': job.enabled = name === 'enable'; break;
        case 'mask': case 'unmask': job.masked = name === 'mask'; break;
        case 'start': case 'stop': if (name === 'start' && job.masked) throw new Error('masked'); job.active = name === 'start'; break;
        default: throw new Error('unsupported unit command');
      }
      if (args.includes('--now')) job.active = job.enabled && !job.masked;
      return '';
    }
    throw new Error('unsupported fixture command');
  };
  if (site.core.side !== 'local') {
    const label = `fixture-${site.machineId}.timer`;
    units.set(label, { machine: site.machineId, label, active: false, loaded: true, enabled: false, masked: false });
  }
  const program = await readFile(new URL('./roam-deploy-manager.mjs', import.meta.url), 'utf8');
  for (const file of [site.launchctl, site.systemctl, site.hc])
    await writeFile(file, `#!${process.execPath}\n${program}`, { mode: 0o700, flag: 'wx' });
  await publish(join(site.ports, 'ports.json'), { socket, core: suite.cores!.wrapper, target: target.alias,
    targetPorts: target.ports, roots: Object.fromEntries(sites.map(s => [s.alias, s.root])), route: { HC_SESSION: site.core.namespace, HC_SOCKET: site.core.socket,
      XDG_STATE_HOME: site.env.XDG_STATE_HOME, XDG_CONFIG_HOME: site.env.XDG_CONFIG_HOME, HOME: site.home, TMPDIR: site.env.TMPDIR } });
  const server = createServer(client => {
    connections.add(client);
    client.on('close', () => { connections.delete(client); holds.delete(client); });
    client.on('error', () => client.destroy());
    let text = '';
    client.setEncoding('utf8').on('data', chunk => {
      text += chunk;
      if (text.length > 65536) return client.destroy();
      if (!text.includes('\n')) return;
      client.pause();
      const refuse = () => client.end('{"code":1,"stdout":""}');
      try {
        const { kind, args } = JSON.parse(text);
        if (!Array.isArray(args) || !args.every(item => typeof item === 'string')) return refuse();
        if (kind === 'hold') { holds.add(client); return; }
        void dispatch(kind, args).then(stdout => client.end(JSON.stringify({ code: 0, stdout })), refuse);
      } catch { refuse(); }
    });
  });
  server.listen(socket);
  await once(server, 'listening');
  return { jobs, release, children, async close() {
    release();
    for (const client of connections) client.destroy();
    const closed = once(server, 'close'); server.close(); await closed;
    await Promise.all([...children.values()].map(child => child.stop()));
  } };
}

export async function startResident(suite: Suite, site: V0FixtureMachine & Pick<Site, 'home' | 'hc'>,
  resume?: { cwd: string; file: string }): Promise<string> {
  const cwd = resume?.cwd ?? await suite.projectInHome(site.home, ['project']);
  const launch = await runHc(site.hc, ['run', '--bg', '--no-notify', '--outlive-parent', '--keep', '--json', '--cwd', cwd, '--',
    '/usr/bin/env', '-u', 'PI_CODING_AGENT_SESSION_DIR', `PI_CODING_AGENT_DIR=${site.agent}`, `SPIDER_GLOBAL_ROOT=${site.root}`,
    `SPIDER_HERDR_E2E_PROCESS_DOMAIN=${site.env.SPIDER_HERDR_E2E_PROCESS_DOMAIN}`, suite.pi.launcher, ...(resume ? ['--session', resume.file] : [])], site.env);
  const address = (launch.json as { address?: string } | null)?.address;
  if (launch.exitCode !== 0 || !address) throw new Error('fixture Pi did not start');
  suite.ledger.update(value => { value.terminals.push({ side: site.core.side, address }); });
  const events = await waitFor('scripted Pi session', () => readObserved(suite.pi.observerDir),
    rows => rows.some(row => row.type === 'session_start' && row.hcTerminal === address && row.cwd === cwd), deadline(30000));
  const started = events.find(row => row.type === 'session_start' && row.hcTerminal === address && row.cwd === cwd)!;
  const native = await runHc(site.hc, ['get', address, '--json'], site.env);
  if (native.exitCode || (native.json as { pid: number }).pid !== started.pid) throw new Error('wrong native Pi owner');
  const identity = identityOf(started.pid);
  suite.ledger.update(value => { value.processes.push({ ...identity, label: 'deploy-pi', group: false }); });
  await waitFor('resident lock', () => listIdLockOwners(join(site.root, 'herdr')),
    rows => rows.some(row => row.sessionId === started.sessionId && row.identity.pid === started.pid), deadline(30000));
  return address;
}

async function observe(suite: Suite, site: Site) {
  const { machineId } = await readJson(join(site.root, 'roam/machine.json'));
  if (typeof machineId !== 'string') throw new Error('missing machine identity');
  const db = openDbReadOnly(join(site.root, 'spider.db'));
  if (!db) throw new Error('missing site store');
  let databaseId: string, version: number;
  try {
    db.loadVec();
    const row = db.prepare('SELECT machine_id, vec_version() AS vec FROM roam_meta WHERE id=1').get() as { machine_id: string; vec: string };
    if (!row.vec || !row.machine_id) throw new Error('missing native store probe');
    databaseId = row.machine_id; version = Number(db.pragma('user_version'));
  } finally { db.close(); }
  const release = suite.ownPath(await readJson(join(site.root, 'roam/active-release.json')));
  const bytes = await readFile(suite.ownPath(join(release, 'dist/extension.js')));
  const owners: Owner[] = [];
  const domain = fixtureProcessDomain(site.root, site.env);
  if (!domain) throw new Error('missing fixture process domain');
  const live = await domain.processes();
  for (const { sessionId, identity, bootId } of await listIdLockOwners(join(site.root, 'herdr'))) {
    if (live.some(proc => proc.pid === identity.pid && proc.startIdentity === identity.startIdentity))
      owners.push({ machine: machineId, session: sessionId, bootId, ...identity });
  }
  return { machineId, databaseId, version, owners, hash: digest(bytes), stamp: stamp(bytes) };
}

// The selectors read process.env synchronously. Restore both variables before
// yielding, including when a selector refuses an unsafe fixture path.
function validateManagers(site: Site) {
  const keys = ['SPIDER_TEST_ROAM_LAUNCHCTL', 'SPIDER_TEST_ROAM_SYSTEMCTL'];
  const saved = keys.map(key => process.env[key]);
  try {
    for (const key of keys) process.env[key] = site.env[key];
    if (launchctlBinary() !== site.launchctl || systemctlBinary() !== site.systemctl) throw new Error('unfenced manager');
  } finally {
    keys.forEach((key, i) => { if (saved[i] === undefined) delete process.env[key]; else process.env[key] = saved[i]; });
  }
}

async function stageSites(suite: Suite, boxes: number, legacy: boolean) {
  const cores = suite.cores!;
  const targets: { core: V0FixtureMachine['core']; alias: string }[] = [{ core: cores.local, alias: 'hub.invalid' }, { core: cores.dest, alias: cores.machine }];
  for (const index of [2, 3] as const) {
    if (index > boxes) break;
    const core = index === 2 ? await extraCore(suite, 'b', 'box-b') : await extraCore(suite, 'c', 'box-next');
    const alias = `box-${index}.invalid`;
    suite.ledger.update(value => { value.machines.push({ side: 'local', name: alias }); });
    const result = await suite.hc(['machine', 'add', '--via', await viaRoute(suite, core, index), '--name', alias, '--session', core.namespace, '--json']);
    if (result.exitCode !== 0) throw new Error('core enrollment failed');
    targets.push({ core, alias });
  }
  const listing = await suite.hc(['machine', 'ls', '--json']);
  const routes = (listing.json as { machines: { name: string; id: string }[] }).machines;
  if (new Set(targets.map(t => t.core.coreId)).size !== targets.length || targets.slice(1).some(t =>
    routes.filter(r => r.name === t.alias && r.id === t.core.coreId).length !== 1)) throw new Error('wrong fixture core');

  const packed = legacy ? await previousIntercomBuild(suite) : suite.packed;
  // Produce a second real same-commit build, including its embedded runtime
  // identity. Do not edit the banner or write into the shared packed tree.
  const out = suite.ownPath(join(suite.root, 'installed'));
  if (!legacy) {
    const result = await suite.invoke(process.execPath, [join(checkoutRoot(), 'node_modules/vite/bin/vite.js'), 'build', checkoutRoot(),
      '--configLoader', 'runner', '--outDir', out]);
    if (result.exitCode !== 0) throw new Error('fixture extension build failed');
  }
  const sites: Site[] = [];
  for (const [index, { core, alias }] of targets.entries()) {
    const machine = await stageMachine(suite, core, randomUUID(), alias, `m${index}`, packed);
    const base = dirname(machine.root), home = core.env.HOME, ports = suite.ownPath(join(base, 'bin'));
    const release = suite.ownPath(await readJson(join(machine.root, 'roam/active-release.json')));
    if (!legacy) {
      const bundle = suite.ownPath(join(release, 'dist/extension.js'));
      await copyFile(join(out, 'extension.js'), bundle);
      // The Linux package shim checks the ready stamp before activating Spider.
      const ready = suite.ownPath(`${bundle}.ready`);
      await writeFile(`${ready}.new`, `${stamp(await readFile(bundle))}\n`, privateFile);
      await rename(`${ready}.new`, ready);
    }
    const site: Site = { ...machine, home, ports, cli: suite.ownPath(join(release, 'dist/roam/cli.mjs')),
      launchctl: join(ports, 'launchctl.mjs'), systemctl: join(ports, 'systemctl.mjs'), hc: join(ports, 'hc.mjs'), serviceNode: join(ports, 'node') };
    await mkdir(ports, { mode: 0o700 });
    await symlink(process.execPath, site.serviceNode);
    const manifest = suite.ownPath(join(base, 'manifest.json'));
    await publish(manifest, { version: 1, root: base });
    Object.assign(site.env, { SPIDER_TEST_ROAM_LAUNCHCTL: site.launchctl, SPIDER_TEST_ROAM_SYSTEMCTL: site.systemctl,
      SPIDER_HERDR_E2E_PROCESS_DOMAIN: manifest, SPIDER_ROAM_HC: site.hc, PATH: ports });
    await configureMachine(suite, site, index === 0 ? 'hub' : 'box', sites[0]?.machineId ?? site.machineId);
    sites.push(site);
  }
  const [hub, ...peers] = sites;
  const configFile = join(hub.root, 'roam/config.json');
  const enrolled: Peer[] = peers.map(site => ({ machineId: site.machineId, alias: site.alias, globalRoot: site.root,
    agentDir: site.agent, node: process.execPath, cli: site.cli, pi: suite.pi.launcher, core: site.hc }));
  await publish(configFile, { ...await readJson(configFile), peers: enrolled });
  for (const site of sites) {
    const config = join(site.root, 'herdr/config.json'), current = await readJson(config);
    await publish(config, { ...current, core: { ...current.core, binary: site.hc } });
  }
  return sites;
}

// script(1) supplies a controlling terminal as well as TTY file descriptors.
// Pass arguments individually, including quotes and shell metacharacters.
async function terminal(suite: Suite, hub: Site, args: readonly string[], input: string) {
  const env = Object.fromEntries(Object.entries(hub.env).filter(([key]) =>
    ['HOME', 'PATH', 'LANG', 'TMPDIR', 'SPIDER_GLOBAL_ROOT', 'SPIDER_TEST_FIXTURE_CHECKOUT', 'SPIDER_TEST_ROAM_LAUNCHCTL', 'SPIDER_TEST_ROAM_SYSTEMCTL'].includes(key)));
  const command = [process.execPath, ...args].map(arg => `'${arg.replaceAll("'", "'\\''")}'`).join(' ');
  const proc = spawnOwned(suite.ledger, { command: '/usr/bin/script', args: ['-qefc', `exec ${command}`, '/dev/null'],
    env: { ...env, SHELL: '/bin/sh' }, cwd: hub.home, label: 'approval-tty', stdio: 'pipe' });
  const chunks: Buffer[] = [];
  const closed = once(proc.child, 'close');
  proc.child.stdout!.on('data', chunk => chunks.push(chunk));
  proc.child.stderr!.resume();
  proc.child.stdin!.end(input + '\n');
  await closed;
  return { code: (await proc.exited).code ?? 128, output: Buffer.concat(chunks).toString().replaceAll('\r', '') };
}

export async function deployFixture(suite: Suite, options: { boxes: number; legacy?: boolean }): Promise<DeployFixture> {
  if (!suite.cores || process.platform !== 'linux' || ![1, 2, 3].includes(options.boxes)) throw new Error('expected one to three owned Linux boxes');
  const started = performance.now();
  const managers: Awaited<ReturnType<typeof manager>>[] = [];
  const terminals = new Map<Site, string>();
  let closing: Promise<void> | undefined;
  const close = () => closing ??= (async () => {
    const results = await Promise.allSettled([...managers.map(m => m.close()), ...[...terminals].map(async ([site, address]) => {
      await runHc(suite.cores!.wrapper, ['kill', address, '--json'], site.env);
    })]);
    const errors = results.filter(result => result.status === 'rejected');
    if (errors.length) throw new AggregateError(errors, 'fixture cleanup failed');
  })();
  try {
    const sites = await stageSites(suite, options.boxes, options.legacy ?? false);
    const [hub, target] = sites;
    for (const site of sites) {
      managers.push(await manager(suite, site, target, sites));
      validateManagers(site);
      const args = [site.cli, 'roam', 'status', '--json'];
      const result = site === hub ? await suite.invoke(process.execPath, args, site.env, site.home) :
        await suite.hc(['exec', '--on', site.alias, '--timeout', '15', '--', '/usr/bin/env', `SPIDER_GLOBAL_ROOT=${site.root}`,
          `PI_CODING_AGENT_DIR=${site.agent}`, `SPIDER_TEST_FIXTURE_CHECKOUT=${checkoutRoot()}`, `SPIDER_TEST_ROAM_SYSTEMCTL=${site.systemctl}`, `SPIDER_TEST_ROAM_LAUNCHCTL=${site.launchctl}`, process.execPath, ...args]);
      if (result.exitCode !== 0 || JSON.parse(result.stdout).hubMachineId !== hub.machineId) throw new Error('packed CLI reported the wrong hub');
      terminals.set(site, await startResident(suite, site));
    }
    const candidateStamp = stamp(await readFile(suite.packed.extension));
    const setupMs = Math.round(performance.now() - started);
    const cli = (args: readonly string[]) => suite.invoke(process.execPath, [hub.cli, 'roam', 'deploy', ...args], hub.env, hub.home);
    let run: string | null = null;
    const status = async () => {
      const pointer = join(hub.root, 'roam/deploy/active.json');
      if (existsSync(pointer)) run = (await readJson(pointer)).run;
      if (!run) return { phase: 'idle', reason: '', elapsedMs: 0 };
      const result = await cli(['--status', run]);
      const report = JSON.parse(result.stdout);
      if (report.run !== run || typeof report.phase !== 'string') throw new Error('wrong deploy status');
      return { phase: report.phase as string, reason: String(report.reason), elapsedMs: Number(report.elapsedMs) };
    };
    return {
      sites, candidateStamp, close,
      async approvalEcho(value) {
        const probe = `if (!process.stdin.isTTY || !process.stdout.isTTY || Object.keys(process.env).some(key => key.startsWith('PI_'))) process.exit(1);
          process.stdout.write('echo:' + process.argv[1] + '\\n');`;
        const result = await terminal(suite, hub, ['-e', probe, value], '');
        if (result.code !== 0) throw new Error('approval terminal failed');
        return result.output.trim().replace(/^echo:/, '');
      },
      async invoke(args, decision) {
        if (args[0] === '--approve') {
          const approval = fixtureApproval(args, decision);
          suite.ownPath(args[1]);
          return (await suite.invoke(process.execPath, [hub.cli, 'roam', 'deploy', ...approval.args],
            { ...hub.env, PI_SPIDER_TOP_SESSION_ID: approval.session }, hub.home)).exitCode ?? 128;
        }
        const result = await cli(args);
        if (result.stdout.trim()) {
          const report = JSON.parse(result.stdout);
          if (typeof report.run === 'string') run = report.run;
        }
        return result.exitCode;
      },
      async interrupt(phase) {
        await waitFor('deploy phase', status, report => report.phase === phase, deadline(30000));
        const owner = managers[0].children.get(`com.spider.deploy.${run}`);
        if (!owner || !identityAlive(owner.identity)) throw new Error('missing live deploy owner');
        owner.child.kill('SIGKILL');
        await owner.exited;
        managers[0].release();
      },
      async fault(kind) {
        if (kind === 'preflight') return rename(target.serviceNode, join(target.ports, 'node.off'));
        await publish(join(hub.ports, 'fault'), kind);
      },
      async inspect() {
        const facts = await Promise.all(sites.map(site => observe(suite, site)));
        const owners = facts.flatMap(row => row.owners);
        const actionCounts: Record<string, number> = {};
        for (const file of await readdir(hub.ports)) if (/^act-[a-f0-9-]{36}$/.test(file)) {
          const { verb } = await readJson(join(hub.ports, file));
          actionCounts[verb] = (actionCounts[verb] ?? 0) + 1;
        }
        const report = await status();
        return { run, ...report, setupMs, actionCounts, pauses: actionCounts.pause ?? 0, owners, liveIds: owners.map(o => o.session),
          machineIds: facts.map(row => row.machineId), databaseIds: facts.map(row => row.databaseId), dbVersions: facts.map(row => row.version),
          fileHashes: facts.map(row => row.hash), buildStamps: facts.map(row => row.stamp), jobs: managers.flatMap(m => m.jobs()) };
      },
    };
  } catch (error) { await close(); throw error; }
}
