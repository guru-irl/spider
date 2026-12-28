import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, lstatSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { processStartIdentity } from '@spider/herdr/jobs/handoff';
import { privateDirectory } from '@spider/herdr/sessions/registry';
import { dirname, isAbsolute, join } from 'node:path';
import { createConnection } from 'node:net';
// @ts-expect-error The shim is an executable JavaScript build helper.
import { extensionShim } from '../../../scripts/extension-shim.mjs';
import { gzipSync, gunzipSync } from 'node:zlib';
import { agents } from './deploy-min-agents';
import { stagePi, switchPi } from './deploy-min-pi';
import { backupStores, collectStores, convertStores, restoreStores } from './deploy-min-data';
import { convertUsage, restoreUsage, stopUsageDashboard } from './deploy-min-usage';
import { once, type Step } from './deploy-min';
import type { Part } from './deploy-min-facts';
import { requestV0Services, V0ControlTimeoutError, type V0SyncOutcome } from './relocate/service';
import { assertPrivateV0Socket, v0SocketPath } from './relocate/control-socket';
import { safeControlOutcome } from './commands';
import { isPeerFailureReason, recoveryRefusalCode } from './peer-errors';
import { fixedSyncReasons, globalChanged, globalIncomplete, holderUnavailable } from './sync-reason';
import { parseSyncTiming, type PeerSyncTiming } from './sync-timing';

export type Site = { machine: string; root: string; alias: string; agentDir: string; dir: string; pkg: string;
  trial: boolean; controller: string; run: string; committed?: boolean; hubSyncSuppressed?: boolean;
  syncAfter?: number; syncPeers?: readonly string[]; startedAt?: number; pi?: { sha256: string } | { previous: string } };

async function waitForSupervisors({ dir, pkg }: Site): Promise<void> {
  const entry = join(pkg, 'dist/herdr/subagent-supervisor.mjs'), end = performance.now() + 5000;
  let warning: string, last: string[] = [];
  for (;;) {
    const result = spawnSync('/bin/ps', ['-ww', '-A', '-o', 'pid=,uid=,stat=,command='],
      { encoding: 'utf8', timeout: Math.max(1, Math.min(1000, Math.ceil(end - performance.now()))), maxBuffer: 4 * 1024 * 1024 });
    if (result.status !== 0) { warning = `Subagent supervisor process list unavailable${last.length ? `; last seen: ${last.join(', ')}` : ''}`; break; }
    const pids = result.stdout.split('\n').flatMap(line => {
      const row = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/.exec(line);
      if (!row || Number(row[2]) !== process.getuid?.() || row[3].startsWith('Z')) return [];
      const command = row[4], space = command.indexOf(' ');
      return space > 0 && /(?:^|\/)node$/.test(command.slice(0, space)) && command.slice(space + 1).startsWith(`${entry} `) ? [row[1]] : [];
    });
    if (!pids.length) return;
    last = pids;
    const left = end - performance.now();
    if (left <= 0) { warning = `Subagent supervisors still running: ${pids.join(', ')}`; break; }
    await delay(Math.min(left, 500));
  }
  console.warn(warning);
  try {
    const file = join(dir, 'stop-warnings.json'), warnings = JSON.parse(readFileSync(file, 'utf8')) as string[];
    warnings.push(warning); writeFileSync(file, JSON.stringify(warnings), { mode: 0o600 });
  } catch { console.warn('Could not save stop warnings'); }
}

async function stopPaneService({ root, pkg }: Site): Promise<void> {
  const panes = join(root, 'herdr/panes'), socket = join(panes, 'service.sock');
  const suffix = ` ${join(pkg, 'dist/herdr/cli.mjs')} panes serve`, options = { encoding: 'utf8', timeout: 1000 } as const;
  let owner = '';
  const owners = () => spawnSync(existsSync('/usr/sbin/lsof') ? '/usr/sbin/lsof' : '/usr/bin/lsof', ['-nP', '-a', '-U', '-t', '+w', '--', socket], options);
  try {
    await privateDirectory(panes, false);
    const info = lstatSync(socket, { throwIfNoEntry: false }); if (!info) return;
    if (!info.isSocket() || info.uid !== process.getuid?.() || info.mode & 0o077) throw Error('unsafe socket');
    const found = owners(); owner = found.stdout?.trim() ?? '';
    if (found.status === 1 && !owner && !found.stderr) return;
    if (found.status !== 0 || !/^[1-9]\d{0,9}$/.test(owner) || Number(owner) > 0x7fffffff) throw Error('socket owner unknown');
    const pid = Number(owner), start = processStartIdentity(pid);
    if (start === null) return;
    const command = execFileSync('/bin/ps', ['-ww', '-p', owner, '-o', 'command='], options).trim(), confirmed = owners();
    if (!command.endsWith(suffix) || !/^\/\S*\/node$/.test(command.slice(0, -suffix.length)) || confirmed.status !== 0 || confirmed.stdout.trim() !== owner || processStartIdentity(pid) !== start) throw Error('socket owner changed or is not the pane service');
    process.kill(pid, 'SIGTERM');
    for (const end = performance.now() + 10_000; performance.now() < end; await delay(Math.max(0, Math.min(100, end - performance.now()))))
      if (processStartIdentity(pid) !== start) return;
  } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') return; }
  const pid = /^[1-9]\d{0,9}$/.test(owner) ? owner : 'unknown';
  console.warn(`Pane service PID ${pid} was not confirmed stopped, so it may still run the previous version. If ps -ww -p ${pid} -o command= still shows panes serve, run kill -TERM ${pid}.`);
}
// Preserve the paths already referenced by the CLI, service and extension. The
// previous package stays next to its replacement, including its native modules.
// Registered stores can live inside the package directory (the Mac's
// .spider/project.db and .git/spider/repo.db). Those directories move with
// the active package, so their data stays at the same path.
const carried = ['.spider', '.git'];
export async function switchPackage(site: Site, revert: boolean): Promise<void> {
  const { pkg, dir, run, agentDir } = site;
  const old = `${pkg}.before-${run}`, next = `${pkg}.next-${run}`;
  const shim = join(agentDir, 'extensions/spider.ts'), saved = join(dir, 'spider.ts');
  if (revert) {
    if (existsSync(old)) {
      if (existsSync(pkg)) renameSync(pkg, next);
      for (const name of carried) {
        if (existsSync(join(next, name)) && !existsSync(join(old, name))) renameSync(join(next, name), join(old, name));
      }
      renameSync(old, pkg);
      copyFileSync(saved, shim);
      if (!site.trial) await stopPaneService(site);
    }
    if (carried.some(name => existsSync(join(next, name)) && !existsSync(join(dir, 'package', name))))
      throw Error(`State directory left in ${next}; not removing it`);
    rmSync(next, { recursive: true, force: true });
    return;
  }
  copyFileSync(shim, saved);
  cpSync(join(dir, 'package'), next, { recursive: true });
  if (existsSync(join(pkg, 'node_modules'))) {
    execFileSync('/bin/cp', [process.platform === 'darwin' ? '-cR' : '-a', join(pkg, 'node_modules'), next]);
  }
  const contents = extensionShim(join(pkg, 'dist/extension.js'));
  renameSync(pkg, old);
  for (const name of carried) {
    if (existsSync(join(old, name)) && !existsSync(join(next, name))) renameSync(join(old, name), join(next, name));
  }
  renameSync(next, pkg);
  writeFileSync(shim, contents, { mode: 0o600 });
  if (!site.trial) await stopPaneService(site);
}

// Only names created in this private run directory, never paths from stores.json.
export function cleanTrial(dir: string): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const { name } = entry;
    if (name === 'roam' && entry.isDirectory()) rmSync(join(dir, name, 'backups'), { recursive: true, force: true });
    if (name === 'backup' || /^(?:\d+|catalog|journal)\.db(?:-wal|-shm|-journal)?$/.test(name)) {
      rmSync(join(dir, name), { recursive: true, force: true });
    }
  }
}

export function writeMigratedReport(dir: string, parts: Pick<Part, 'machine' | 'alreadyMigrated'>[], machines: readonly string[]): string {
  if (parts.length !== machines.length || parts.some((part, index) => part.machine !== machines[index])) {
    throw Error('Collected machine identity differs from its site');
  }
  const file = join(dir, 'already-migrated.json');
  const stores = parts.flatMap(part => part.alreadyMigrated.map(store => ({ ...store, machine: part.machine })));
  const temporary = join(dir, `.already-migrated.${process.pid}.tmp`);
  writeFileSync(temporary, JSON.stringify(stores, null, 2), { flag: 'wx', mode: 0o600 });
  renameSync(temporary, file);
  return file;
}

export function encode(value: unknown): Buffer { return gzipSync(JSON.stringify(value), { level: 1 }); }
export function decode<T>(bytes: Buffer): T { return JSON.parse(gunzipSync(bytes).toString()); }

// Allow the 13.5-minute stop budget (drain, service, identity and exit) plus a margin.
const RECOVERY_WAIT_MS = 15 * 60_000;

export async function runDeploySite(site: Site, step: Step, token?: string): Promise<void> {
  process.umask(0o077);
  if (!token) return runStep(site, step);
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const pause = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
  const detached = process.env.SPIDER_DEPLOY_DETACHED;
  const files = { done: join(site.dir, `step-${token}.done`), busy: join(site.dir, `step-${token}.pid`),
    failed: join(site.dir, `step-${token}.failed`) };
  // A step whose caller gave up may still be writing. Leave its files alone.
  if (step === 'cleanup' && earlierStepRunning(site.dir, token, alive))
    throw Error('An earlier step is still running; not cleaning up');
  // Herdr kills an exec's processes when its connection drops, so box steps run
  // in their own user unit and outlive it. Cleanup removes the step's markers.
  if (process.platform === 'linux' && step !== 'cleanup' && !detached) {
    const keys = ['SPIDER_GLOBAL_ROOT', 'PI_CODING_AGENT_DIR', 'SPIDER_ROAM_PI', 'HC_SOCKET', 'HC_SESSION', 'SPIDER_ROAM_HC',
      'PI_INTERCOM_SCOPE_ID', 'HOME', 'PATH', 'XDG_RUNTIME_DIR', 'XDG_CONFIG_HOME', 'XDG_STATE_HOME'];
    const env = keys.flatMap(key => process.env[key] === undefined ? [] : [`${key}=${process.env[key]}`]);
    return waitDetached(files, () => {
      const run = spawnSync('systemd-run', ['--user', '--quiet', '--collect', `--unit=spider-deploy-${token}`, '--',
        '/usr/bin/env', 'SPIDER_DEPLOY_DETACHED=1', ...env, process.execPath, '--input-type=module', '-e', stepScript,
        process.argv[1]!, JSON.stringify(site), step, token], { encoding: 'utf8' });
      if (run.status !== 0 && !/already loaded|already exists/.test(run.stderr)) throw Error(`systemd-run failed: ${run.stderr.trim()}`);
    }, { exists: existsSync, read: path => readFileSync(path, 'utf8'), alive, pause, now: Date.now },
    () => { spawnSync('systemctl', ['--user', 'stop', `spider-deploy-${token}.service`], { encoding: 'utf8' }); });
  }
  try {
    await once(files.done, files.busy, async () => {
      if (detached && (step === 'revert' || step === 'services' || step === 'restart' || step === 'restore')) {
        const deadline = performance.now() + RECOVERY_WAIT_MS;
        while (earlierStepRunning(site.dir, token, alive)) {
          if (performance.now() >= deadline) throw Error(`An earlier step is still running after 15 minutes; not running ${step}`);
          await pause(1000);
        }
      }
      await runStep(site, step);
    }, {
      exists: existsSync, read: path => readFileSync(path, 'utf8'), write: (path, text) => writeFileSync(path, text),
      claim: (path, text) => { try { writeFileSync(path, text, { flag: 'wx' }); return true; } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false; throw error; } },
      alive, pause, pid: process.pid });
  } catch (error) {
    if (detached) writeFileSync(files.failed, String((error as Error)?.stack ?? error));
    throw error;
  }
}

export function earlierStepRunning(dir: string, token: string, alive: (pid: number) => boolean): boolean {
  for (const name of readdirSync(dir)) {
    const other = /^step-(.+)\.pid$/.exec(name)?.[1];
    if (!other || other === token || existsSync(join(dir, `step-${other}.done`)) || existsSync(join(dir, `step-${other}.failed`))) continue;
    const pid = Number(readFileSync(join(dir, name), 'utf8'));
    if (pid > 0 && alive(pid)) return true;
  }
  return false;
}

export const stepScript = `const mod = await import(process.argv[1]); const site = JSON.parse(process.argv[2]); await mod.runDeploySite(site,process.argv[3],process.argv[4]); const fs = await import('node:fs'); const path = await import('node:path'); if (process.argv[3] === 'convert' && fs.existsSync(path.join(site.dir,'usage-upgraded'))) console.log(site.alias + ': usage upgraded'); try { console.log('SPIDER_USAGE_WARNINGS ' + fs.readFileSync(path.join(site.dir,'usage-warnings.json'),'utf8')); } catch {}`;
/** Start the step once, then wait for its done or failed marker. A retry after
 * a dropped connection finds the step running and only waits. */
export async function waitDetached(files: { done: string; busy: string; failed: string }, launch: () => void, io: {
  exists(path: string): boolean; read(path: string): string; alive(pid: number): boolean; pause(ms: number): Promise<void>; now(): number },
  abandon: () => void = () => {}): Promise<void> {
  const finished = () => {
    if (io.exists(files.done)) return true;
    if (io.exists(files.failed)) throw Error(`Step failed: ${io.read(files.failed).slice(0, 4000)}`);
    return false;
  };
  if (finished()) return;
  if (!io.exists(files.busy)) launch();
  const started = io.now();
  for (;;) {
    if (finished()) return;
    if (io.exists(files.busy)) {
      const pid = Number(io.read(files.busy));
      if (pid > 0 && !io.alive(pid)) {
        if (finished()) return;
        throw Error('An earlier attempt of this step stopped before finishing');
      }
    } else if (io.now() - started > 60_000) {
      // Stop a late start so it can never run under a restore.
      abandon();
      if (finished()) return;
      throw Error('The step did not start');
    }
    await io.pause(1000);
  }
}

const iso = (ms: number) => new Date(ms).toISOString();
const phase = (timing: PeerSyncTiming['queue']) => timing ? `${iso(timing.start)}/${iso(timing.end)}/${Math.round(timing.ms)}ms` : '-';

// A dropped link fails one round, but its transfers stay pending and the next
// round finishes them. Count rounds, not minutes: a round over a slow relay can
// take ten minutes, and rolling back near the end stops every agent again.
const LINK_RETRIES = 20, LINK_PAUSE_MS = 30_000, ROUND_TIMEOUT_MS = 30 * 60_000;
const linkFailure = /^Peer command failed \((?:unavailable|unreachable|connection-closed|connection-refused)\)/;
/** The hub adds the store name to a failure that stopped one planned store. */
const withoutStore = (reason: string): string => isPeerFailureReason(reason) ? reason : String(reason).replace(/ \([^()]*\)$/, '');
function linkDropped(result: V0SyncOutcome): boolean {
  if (result.code === 3) return true;
  const failed = result.value?.outcomes.filter(row => row.code !== 0) ?? [];
  // One dropped link also holds back the stores and the global copy that need it.
  const heldBack: string[] = [holderUnavailable, globalIncomplete, globalChanged];
  return failed.some(row => linkFailure.test(row.reason)) &&
    failed.every(row => linkFailure.test(row.reason) || heldBack.includes(withoutStore(row.reason)));
}

function logSyncResult(prefix: string, started: number, result: V0SyncOutcome | undefined, timedOut = false) {
  const end = Date.now(), timing = result?.timing;
  for (const peer of timing?.peers ?? []) {
    console.log(`${prefix} peer=${peer.machineId} start=${iso(peer.start)} end=${iso(peer.end)} ` +
      `queue=${phase(peer.queue)} transport=${phase(peer.transport)} apply=${phase(peer.apply)} ` +
      `pulledChanges=${peer.pulledChanges} pushedChanges=${peer.pushedChanges} remoteApplyMs=${Math.round(peer.remoteApplyMs)}`);
  }
  for (const peer of parseSyncTiming(timing)?.skipped ?? []) {
    console.log(`${prefix} peer=${peer.machineId} skipped=${peer.stores.map(store => `${store.key} (${store.reason})`).join(', ')}`);
  }
  const status = timedOut ? 'over-five-minutes' : !result ? 'unavailable' : result.code ? 'failed' : 'ok';
  const summary = timing ? timing.peers.reduce((sum, peer) => ({
    queueMs: sum.queueMs + (peer.queue?.ms ?? 0), transportMs: sum.transportMs + (peer.transport?.ms ?? 0),
    applyMs: sum.applyMs + (peer.apply?.ms ?? 0), remoteApplyMs: sum.remoteApplyMs + peer.remoteApplyMs,
    pulledChanges: sum.pulledChanges + peer.pulledChanges, pushedChanges: sum.pushedChanges + peer.pushedChanges,
  }), { queueMs: 0, transportMs: 0, applyMs: 0, remoteApplyMs: 0, pulledChanges: 0, pushedChanges: 0 }) : undefined;
  console.log(`${prefix} end=${iso(end)} elapsedMs=${Math.round(performance.now() - started)} status=${status} ` +
    (timing && summary ? `peers=${timing.peers.length} omitted=${timing.omitted} ` +
      Object.entries(summary).map(([key, value]) => `${key}=${Math.round(value)}`).join(' ') : 'peerTiming=unavailable'));
  if (result?.code) {
    const safe = safeControlOutcome(result);
    const value = safe.value as { outcomes?: Array<{ code: number; reason: string; operationId: string; operationKind?: string; causeCode?: string }> } | null;
    const outcomes = (value?.outcomes ?? []).filter(row => row.code !== 0);
    const refusal = result.value === null
      ? recoveryRefusalCode(safe.reason) ?? fixedSyncReasons.find(reason => reason === safe.reason) ??
        (safe.reason === 'mac-hub-required' ? safe.reason : undefined)
      : undefined;
    const failure = refusal ?? outcomes.find(row => row.code === 1 && isPeerFailureReason(row.reason))?.reason;
    const causes = [...new Set(outcomes.flatMap(row => row.causeCode ? [row.causeCode] : []))].slice(0, 16);
    // The CLI also accepts arbitrary token-shaped reasons and path-like IDs.
    const operations = [...new Set(outcomes.map(row => {
      const known = withoutStore(row.reason);
      const reason = recoveryRefusalCode(known) ?? fixedSyncReasons.find(reason => reason === known) ??
        (isPeerFailureReason(known) ? known : `code=${row.code}`);
      const id = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.test(row.operationId) ? ` (${row.operationId})` : '';
      return `${row.operationKind ? `${row.operationKind}: ` : ''}${reason}${row.causeCode ? ` [${row.causeCode}]` : ''}${id}`;
    }))].slice(0, 16);
    console.log(`${prefix} Synchronization needs attention code=${safe.code}${failure ? `. ${failure}` : ''}${causes.length ? `. Causes: ${causes.join(', ')}` : ''}${operations.length ? `. Operations: ${operations.join(', ')}` : ''}`);
  }
  return status;
}

async function warmSync(root: string): Promise<void> {
  const prefix = 'sync round=early', started = performance.now();
  console.log(`${prefix} start=${iso(Date.now())}`);
  let result: V0SyncOutcome | undefined, timedOut = false;
  // The client deadline closes its socket without cancelling the hub's round.
  try { result = await requestV0Services(root, 5 * 60_000).sync({}); }
  catch (error) { timedOut = error instanceof V0ControlTimeoutError; }
  logSyncResult(prefix, started, result, timedOut);
  if (!result && !timedOut) await checkHub(root);
}

async function checkHub(root: string): Promise<void> {
  const end = performance.now() + 10_000;
  for (;;) {
    try {
      const path = v0SocketPath(root);
      assertPrivateV0Socket(path);
      await new Promise<void>((resolve, reject) => {
        const socket = createConnection({ path });
        socket.setTimeout(1000, () => { socket.destroy(); reject(Error('timeout')); });
        socket.once('error', reject);
        socket.once('connect', () => { socket.destroy(); resolve(); });
      });
      return;
    } catch (error) {
      if (!['ENOENT', 'ECONNREFUSED'].includes((error as NodeJS.ErrnoException)?.code ?? '')) return;
    }
    if (performance.now() >= end) throw Object.assign(Error(`The hub isn't answering. Nobody was stopped. Check the hub (log: ${join(root, 'roam/logs/hub-v0.err.log')}) and submit the deploy again.`), { code: 'hub-not-running' });
    await delay(Math.min(1000, end - performance.now()));
  }
}

async function syncDeploy(site: Site): Promise<void> {
  const { root, syncAfter, syncPeers } = site;
  // Use the staged deploy's client with the already-installed hub. The same
  // request works against older hubs; they just return no peer timestamps.
  const hub = requestV0Services(root, ROUND_TIMEOUT_MS);
  for (let round = 1, complete = 0, dropped = 0; complete < 3; round++) {
    const prefix = `sync round=${round}`, start = Date.now(), started = performance.now();
    console.log(`${prefix} start=${iso(start)}`);
    let result: V0SyncOutcome | undefined;
    try { result = await hub.sync({}); }
    catch { /* Do not leak socket paths, environment or raw errors into deploy.log. */ }
    const status = logSyncResult(prefix, started, result);
    if (result?.code && linkDropped(result) && dropped < LINK_RETRIES) {
      console.log(`${prefix} incomplete; retry ${++dropped} of ${LINK_RETRIES}`);
      await new Promise(done => setTimeout(done, LINK_PAUSE_MS));
      continue;
    }
    if (status !== 'ok') throw Error(status === 'failed' ? 'Synchronization needs attention' : 'The roaming hub is unavailable');
    // A joined first round counts only if every peer's hub timestamp is after
    // all stop calls completed. Missing or ambiguous evidence keeps the old rule.
    const proof = parseSyncTiming(result?.timing), expected = new Set(syncPeers);
    const postStop = syncAfter !== undefined && expected.size > 0 && proof?.omitted === 0 && !proof.skipped &&
      proof.peers.length === expected.size && new Set(proof.peers.map(peer => peer.machineId)).size === expected.size &&
      proof.peers.every(peer => expected.has(peer.machineId) && peer.start > syncAfter);
    complete++;
    if ((round > 1 || postStop) && result?.value?.outcomes.length === 0) break;
  }
}

async function runStep(site: Site, step: Step): Promise<void> {
  const { root, dir, machine, trial, run } = site;
  const launch = agents(root, dir, site.alias, site.controller, machine);
  const stores = join(dir, 'stores.json');
  const readStores = () => JSON.parse(readFileSync(stores, 'utf8')) as ReturnType<typeof backupStores>;
  const read = <T>(name: string): T => decode<T>(readFileSync(join(dir, name)));
  const output = (name: string, value: unknown) => writeFileSync(join(dir, name), encode(value));
  switch (step) {
    case 'stage-pi': stagePi(site, process.env.SPIDER_ROAM_PI || join(dirname(process.execPath), 'pi')); return;
    case 'warm-sync': return warmSync(root);
    case 'stop': if (site.pi) await launch.stop(true); else await launch.stop(); await waitForSupervisors(site); return stopUsageDashboard(site);
    case 'sync': return syncDeploy(site);
    case 'quiet': return launch.quiet();
    case 'backup': writeFileSync(stores, JSON.stringify(backupStores(root, dir, trial))); return;
    case 'install': await switchPackage(site, false); if (site.pi) switchPi(site, false); return;
    case 'collect': output('part.gz', collectStores(root, dir, machine, readStores(), trial)); return;
    case 'convert': output('homes.gz', convertStores(read('parts.gz'), machine, run, null, readStores())); convertUsage(site); return;
    case 'repos': convertStores(read('parts.gz'), machine, run, read('all-homes.gz'), readStores()); return;
    case 'services': return launch.services(site.committed);
    case 'restart': return launch.restart(false, site.committed, site.hubSyncSuppressed, trial);
    case 'controller': return launch.restart(true, site.committed, site.hubSyncSuppressed, trial);
    case 'restore': restoreStores(readStores()); return restoreUsage(site);
    case 'cleanup':
      if (trial) {
        cleanTrial(dir);
        if (site.pi && 'sha256' in site.pi) {
          try {
            const { target } = JSON.parse(readFileSync(join(dir, 'pi.json'), 'utf8')) as { target: string };
            if (!isAbsolute(target) || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(run)) throw Error('Invalid trial Pi cleanup path');
            rmSync(`${target}.stage-${run}`, { recursive: true, force: true });
          } catch (error) { console.log(`${site.alias}: Pi cleanup warning: ${error}`); }
          try { rmSync(join(dir, 'pi.tgz'), { force: true }); }
          catch (error) { console.log(`${site.alias}: Pi cleanup warning: ${error}`); }
        }
      }
      return;
    case 'revert': {
      if (!site.pi) return switchPackage(site, true);
      const errors: unknown[] = [];
      try { switchPi(site, true); } catch (error) { errors.push(error); }
      try { await switchPackage(site, true); } catch (error) { errors.push(error); }
      if (errors.length === 1) throw errors[0];
      if (errors.length) throw new AggregateError(errors, `Revert failed: ${errors.join('; ')}`);
      return;
    }
  }
}
