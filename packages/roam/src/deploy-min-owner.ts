import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createArgvClient } from '@spider/herdr/client/argv-client';
import { HerdrError } from '@spider/herdr/client/parse';
import { loadConfig } from './config';
import { localHerdrConnection } from './relocate/local';
import { launchctlBinary } from './service-manager';
import { CommittedRestartError, createDeployTimes, deployFleet, retryUnavailable, type Step } from './deploy-min';
import { decode, encode, runDeploySite, stepScript, writeMigratedReport, type Site } from './deploy-min-site';
import type { Part } from './deploy-min-facts';
import { warnForeignStore } from './deploy-min-data';
import { routerTimerUnits, stoppedRouterTimers } from './deploy-min-agents';
import { usageWarnings } from './deploy-min-usage';
import { keepHerdrNames } from './deploy-min-names';
export function usageReplyWarnings(output: string): string[] {
  try { const line = output.split('\n').findLast(text => text.startsWith('SPIDER_USAGE_WARNINGS '));
    const rows: unknown = JSON.parse(line?.slice('SPIDER_USAGE_WARNINGS '.length) ?? '[]');
    return Array.isArray(rows) ? rows.filter((row): row is string => typeof row === 'string') : [];
  } catch { return []; }
}
export function completeDeploy(run: string, stopped: Record<string, unknown>, warnings: Iterable<string>, succeeded = true): void {
  for (const warning of warnings) console.warn(warning);
  if (succeeded) console.log('Complete', run, 'Stopped children:', JSON.stringify(stopped));
}

const config = (root: string) => loadConfig(join(root, 'roam/config.json'));
const entry = (dir: string) => pathToFileURL(join(dir, 'package/dist/roam/cli-main.mjs')).href;
const runDirectory = (root: string, run: string) => join(root, 'roam/deploy', run);

export function committedSiteFailures(alias: string, step: Step, error: unknown,
  rows: readonly { session: string; reason: string; address?: string }[],
  options: { controller?: string; timers?: string[] } = {}): Error[] {
  const selected = rows.filter(row => !options.controller || row.address !== options.controller);
  const failures = selected.map(row => Error(`${alias}/${row.session}: ${row.reason}`));
  if (!failures.length) failures.push(Error(`${alias}/${step === 'services' ? 'service' : step}: ${error instanceof Error ? error.message : String(error)}`));
  if (step === 'services') failures.push(...stoppedRouterTimers(options.timers ?? []).map(row => Error(`${alias}/${row.session}: ${row.reason}`)));
  return failures;
}

export function launchMinimal(root: string, archive: string, trial: boolean, pi?: string): string {
  const startedAt = Date.now(), run = randomUUID(), dir = runDirectory(root, run);
  const pkg = join(homedir(), '.local/share/spider');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  copyFileSync(resolve(archive), join(dir, 'release.tgz'));
  execFileSync('/usr/bin/tar', ['-xzf', 'release.tgz'], { cwd: dir });
  if (pi && !readFileSync(join(dir, 'package/dist/roam/cli-main.mjs'), 'utf8').includes('ownMinimalWithPi')) throw Error('This release cannot switch Pi');
  symlinkSync(join(pkg, 'node_modules'), join(dir, 'node_modules'));
  let piSource: Site['pi'];
  if (pi?.startsWith('previous:')) {
    const previous = pi.slice('previous:'.length);
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(previous)) throw Error('Invalid previous Pi run');
    piSource = { previous };
  } else if (pi) {
    const copy = join(dir, 'pi.tgz'); copyFileSync(resolve(pi), copy);
    piSource = { sha256: createHash('sha256').update(readFileSync(copy)).digest('hex') };
  }
  const hub: Site = { run, dir, root, trial, pkg, alias: 'gpn-2', machine: config(root).machineId,
    agentDir: process.env.PI_CODING_AGENT_DIR || join(homedir(), '.pi/agent'), controller: process.env.SPIDER_DEPLOY_CONTROLLER ?? process.env.HC_TERMINAL_ID ?? '', startedAt,
    ...(piSource ? { pi: piSource } : {}) };
  const log = join(dir, 'deploy.log');
  const script = piSource
    ? `const mod = await import(process.argv[1]); await mod.ownMinimalWithPi(JSON.parse(process.argv[2]))`
    : `const mod = await import(process.argv[1]); await mod.ownMinimal(JSON.parse(process.argv[2]))`;
  const { env } = localHerdrConnection(root);
  const vars = ['PATH', 'HC_SOCKET', 'HC_SESSION'].map(key => `${key}=${env[key]}`);
  if (piSource) vars.push(`SPIDER_ROAM_PI=${join(dirname(process.execPath), 'pi')}`);
  // launchd, rather than a child of the controller's terminal/process group,
  // owns the runner and both log descriptors after this command returns.
  execFileSync(launchctlBinary(), ['submit', '-l', `com.spider.deploy.${run}`, '-o', log, '-e', log, '--',
    '/usr/bin/env', ...vars, `SPIDER_GLOBAL_ROOT=${root}`, `PI_CODING_AGENT_DIR=${hub.agentDir}`,
    process.execPath, '--input-type=module', '-e', script, entry(dir), JSON.stringify(hub)]);
  return log;
}

export function retryBoxStep(call: () => Promise<Buffer>, pause?: (ms: number) => Promise<unknown>): Promise<Buffer> {
  return retryUnavailable(() => call().catch(error => {
    if (error instanceof HerdrError && error.code === 'cli-exit') {
      const details = error.details as { exitCode?: number; stderr?: string } | undefined;
      if (details?.exitCode === 124 && /(?:^|\n)\[hc\] timed out after /.test(details.stderr ?? ''))
        throw new HerdrError('cli-timeout', 'hc exec timed out', details);
    }
    throw error;
  }), undefined, pause);
}

function box(hub: Site, peer: ReturnType<typeof config>['peers'][number]) {
  const { alias, node, globalRoot: root } = peer, dir = runDirectory(root, hub.run);
  const client = createArgvClient(localHerdrConnection(hub.root));
  const site: Site = { ...hub, dir, alias, root, machine: peer.machineId, pkg: resolve(dirname(peer.cli), '../..'),
    agentDir: peer.agentDir ?? join(dirname(root), 'agent') };
  const chunk = 4 * 1024 * 1024;
  const call = (argv: string[], stdin?: Buffer) => client.exec(alias, argv, { stdin, timeoutMs: 600_000, maxBytes: chunk });
  const exec = (argv: string[], stdin?: Buffer) => retryUnavailable(() => call(argv, stdin));
  async function put(name: string, bytes: Buffer) {
    for (let at = 0; at < bytes.length; at += chunk) {
      await exec(['/bin/dd', `of=${join(dir, name)}`, 'bs=4M', `seek=${at / chunk}`, 'status=none'], bytes.subarray(at, at + chunk));
    }
  }
  async function get(name: string, retry = true) {
    const blocks: Buffer[] = [];
    for (;;) {
      const block = await (retry ? exec : call)(['/bin/dd', `if=${join(dir, name)}`, 'bs=4M', `skip=${blocks.length}`, 'count=1', 'status=none']);
      blocks.push(block);
      if (block.length < chunk) return Buffer.concat(blocks);
    }
  }
  async function stage(archive: Buffer) {
    await exec(['/bin/mkdir', '-p', '-m', '700', dir]);
    await put('release.tgz', archive);
    await exec(['/bin/tar', '-xzf', join(dir, 'release.tgz'), '-C', dir]);
    await exec(['/bin/ln', '-sfn', resolve(site.pkg, '../..'), join(dir, 'node_modules')]);
  }
  async function run(step: Step, committed: boolean) {
    const argv = ['/usr/bin/env', `SPIDER_GLOBAL_ROOT=${root}`, `PI_CODING_AGENT_DIR=${site.agentDir}`, `SPIDER_ROAM_PI=${peer.pi}`,
      node, '--input-type=module', '-e', stepScript, entry(dir), JSON.stringify({ ...site, committed }), step, randomUUID()];
    const output = await retryBoxStep(() => call(argv));
    if (output.length) process.stdout.write(output);
    return usageReplyWarnings(output.toString());
  }
  return { alias, machine: peer.machineId, put, get, stage, run };
}

export async function ownMinimal(hub: Site): Promise<void> {
  process.umask(0o077);
  // launchctl submit jobs can be rerun by launchd. Run once, then remove the job.
  const label = `com.spider.deploy.${hub.run}`, unload = () => { try { execFileSync(launchctlBinary(), ['remove', label]); } catch {} };
  try { writeFileSync(join(hub.dir, 'started'), new Date().toISOString(), { flag: 'wx' }); }
  catch { unload(); return; }
  // Removing the job terminates this process, so print the error and timing first.
  const times = createDeployTimes(hub.startedAt ?? Date.now());
  let succeeded = false;
  try { await ownOnce(hub, times); succeeded = true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'hub-not-running') {
      console.error(new Date().toISOString(), 'Deploy stopped:', (error as Error).message);
      process.exitCode = 1;
      return;
    }
    if (error instanceof CommittedRestartError) console.error(new Date().toISOString(), error.message);
    else console.error(new Date().toISOString(), 'Deploy stopped:', error);
    throw error;
  }
  finally { console.log(times.report(succeeded)); unload(); }
}

async function ownOnce(hub: Site, times: ReturnType<typeof createDeployTimes>): Promise<void> {
  const { peers, role } = config(hub.root);
  if (role !== 'hub' || peers.length !== 7) throw Error('Deploy needs the hub and seven peers');
  const remote = peers.map(peer => box(hub, peer));
  const archive = readFileSync(join(hub.dir, 'release.tgz'));
  console.log(hub.trial ? 'Trial' : 'Apply', hub.run);
  const stageDone = times.start('stage');
  try { await Promise.all(remote.map(site => site.stage(archive))); } finally { stageDone(); }
  const sites = [{ alias: hub.alias, machine: hub.machine,
    run: async (step: Step, committed: boolean, hubSyncSuppressed?: boolean) => {
      await runDeploySite({ ...hub, committed, hubSyncSuppressed,
        ...(step === 'sync' ? { syncAfter: Date.now(), syncPeers: peers.map(peer => peer.machineId) } : {}) }, step);
      return usageWarnings(hub);
    },
    get: async (name: string, _retry?: boolean) => readFileSync(join(hub.dir, name)),
    put: async (name: string, bytes: Buffer) => writeFileSync(join(hub.dir, name), bytes) }, ...remote];
  if (hub.pi) {
    const done = times.start('stage');
    try {
      const bytes = 'sha256' in hub.pi ? readFileSync(join(hub.dir, 'pi.tgz')) : undefined;
      if ('sha256' in hub.pi) console.log(`Pi archive SHA-256 ${hub.pi.sha256}`);
      await Promise.all(sites.map(async (site, index) => {
        if (index && bytes) await site.put('pi.tgz', bytes);
        await site.run('stage-pi', false);
        const { original, replacement } = JSON.parse((await site.get('pi.json')).toString()) as { original: { version: string }; replacement: { version: string } };
        console.log(`${site.alias}: Pi ${original.version} -> ${replacement.version} staged`);
      }));
    } finally { done(); }
  }
  async function gather(name: string, flatten: boolean) {
    const values = await Promise.all(sites.map(async s => decode(await s.get(name))));
    return encode(flatten ? values.flat() : values);
  }
  async function gatherParts() {
    const values = await Promise.all(sites.map(async site => decode<Part>(await site.get('part.gz'))));
    const report = writeMigratedReport(hub.dir, values, sites.map(site => site.machine));
    // The hub printed its own warnings during collection; Linux peers ran detached.
    for (const part of values.slice(1)) for (const { path } of part.skippedForeign) warnForeignStore(path);
    console.log(`Already migrated per-store counts: ${report}`);
    return encode(values);
  }
  let parts: Promise<Buffer> | undefined, homes: Promise<Buffer> | undefined;
  const stopped: Record<string, unknown> = {}, usage = new Set<string>();
  let succeeded = false;
  try { await deployFleet(sites, hub.trial, async (site, step, committed, hubSyncSuppressed) => {
    const stepDone = times.start(step);
    console.log(new Date().toISOString(), site.alias, step);
    let stopFailed = false;
    try {
      if (step === 'convert') await site.put('parts.gz', await (parts ??= gatherParts()));
      if (step === 'repos') await site.put('all-homes.gz', await (homes ??= gather('homes.gz', true)));
      for (const warning of await site.run(step, committed, hubSyncSuppressed)) usage.add(warning);
      if (step === 'stop') {
        stopped[`${site.alias}:${step}`] = JSON.parse((await site.get('stopped-children.json')).toString());
        writeFileSync(join(hub.dir, 'children.json'), JSON.stringify(stopped));
      }
    } catch (error) {
      stopFailed = step === 'stop';
      if (step === 'warm-sync') throw error;
      console.error(site.alias, step, error);
      if (!committed) throw error;
      let rows: { session: string; reason: string; address?: string }[] = [], timers: string[] = [];
      try {
        if (step === 'restart' || step === 'controller') {
          rows = JSON.parse((await site.get(`${step}-failures.json`)).toString());
        } else if (step === 'services') {
          const saved = JSON.parse((await site.get('agents.json')).toString()) as { session?: string; address: string }[];
          const reason = `Roaming service could not start: ${error instanceof Error ? error.message : String(error)}`;
          rows = saved.map(agent => ({ session: agent.session ?? agent.address, address: agent.address, reason }));
        }
      } catch { /* The site may be unreachable, so retain the site-level error. */ }
      if (step === 'services') {
        try { const saved: unknown = JSON.parse((await site.get('timers.json')).toString()); if (Array.isArray(saved)) timers = [...routerTimerUnits]; }
        catch { /* A site without saved timers has nothing to restore. */ }
      }
      throw new AggregateError(committedSiteFailures(site.alias, step, error, Array.isArray(rows) ? rows : [],
        { controller: step === 'services' && site === sites[0] ? hub.controller : '', timers }));
    } finally {
      if (step === 'restart' || step === 'controller' || step === 'stop' && site !== sites[0]) {
        try {
          const warnings = JSON.parse((await site.get(`${step}-warnings.json`, !stopFailed)).toString()) as string[];
          for (const warning of warnings) console.warn(`${site.alias}/${warning}`);
        } catch { /* A missing warning file cannot mask the step result. */ }
      }
      stepDone();
    }
  }, site => site.alias, keepHerdrNames(hub.dir, () => localHerdrConnection(hub.root), join(homedir(), '.local/bin/herdr-app')), !!hub.pi); succeeded = true;
  } finally { completeDeploy(hub.run, stopped, usage, succeeded); }
}
