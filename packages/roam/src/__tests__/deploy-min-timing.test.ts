import { expect, it, onTestFinished, vi } from 'vitest';
import childProcess from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';
import timers from 'node:timers/promises';
import * as argvClient from '@spider/herdr/client/argv-client';
import * as config from '../config';
import * as local from '../relocate/local';
import * as service from '../relocate/service';
import * as control from '../relocate/control-socket';
import * as names from '../deploy-min-names';
import * as serviceManager from '../service-manager';
import * as siteModule from '../deploy-min-site';
import { agents } from '../deploy-min-agents';
import { createDeployTimes, type Step } from '../deploy-min';
import { launchMinimal, ownMinimal } from '../deploy-min-owner';

it('reports wall seconds per step, including both quiet phases and a conservative pause', () => {
  expect(typeof createDeployTimes).toBe('function');
  let now = 0;
  const times = createDeployTimes(0, () => now);
  const stage = times.start('stage'); now = 5_000; stage();
  now = 8_000; const quietA = times.start('quiet');
  now = 9_000; const quietB = times.start('quiet');
  now = 10_000; quietA(); now = 11_000; quietB();
  now = 12_000; const stopA = times.start('stop');
  now = 14_000; const stopB = times.start('stop');
  now = 18_000; stopA(); now = 20_000; stopB();
  now = 21_000; const sync = times.start('sync'); now = 30_000; sync();
  const quietC = times.start('quiet'); now = 32_000; quietC();
  now = 40_000; const restart = times.start('restart'); now = 50_000; restart();
  const controller = times.start('controller'); now = 52_000; controller();
  const line = times.report(true);
  expect(line).toContain('stage=5.0s');
  expect(line).toContain('quiet=5.0s');
  expect(line).toContain('stop=8.0s');
  expect(line).toContain('sync=9.0s');
  expect(line).toContain('restart=10.0s');
  expect(line).toContain('controller=2.0s');
  expect(line).toContain('pause<=40.0s');
  expect(line).toContain('total=52.0s');
  expect(line).toContain('target=met');
  expect(line.split('\n')).toHaveLength(1);
});

it('logs the timing line after an owner preparation failure', async () => {
  const dir = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, 'timing-'));
  const exec = vi.spyOn(childProcess, 'execFileSync').mockReturnValue(Buffer.alloc(0));
  syncBuiltinESMExports();
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  onTestFinished(() => { exec.mockRestore(); syncBuiltinESMExports(); log.mockRestore(); error.mockRestore(); rmSync(dir, { recursive: true, force: true }); });
  await expect(ownMinimal({ root: dir, dir, machine: 'hub.fixture.invalid', alias: 'hub.fixture.invalid', agentDir: dir,
    pkg: dir, trial: true, controller: '', run: 'fixture' })).rejects.toThrow();
  expect(error).toHaveBeenCalled();
  expect(log.mock.calls.at(-1)?.[0]).toMatch(/^Deploy timing .*pause=unconfirmed total=.* target=incomplete$/);
  expect(log.mock.calls.filter(call => String(call[0]).startsWith('Deploy timing '))).toHaveLength(1);
});

async function ownerFixture(mode: 'warnings' | 'stop-fails' | 'missing' | 'bad-hash' | 'missing-previous' | 'trace' | 'legacy' | 'restore-fails' | 'sync-warning') {
  const root = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, 'owner-'));
  const peers = Array.from({ length: 7 }, (_, index) => ({ alias: `box${index}`, machineId: `box${index}.fixture.invalid`,
    node: '/fixture/node', pi: '/fixture/pi', cli: '/fixture/dist/cli', core: '/fixture/core', globalRoot: join(root, `box${index}`) }));
  const records: string[] = [], output: string[] = [], removed: string[] = [], chunks: number[] = [];
  const oldExit = process.exitCode, oldUmask = process.umask();
  let present = mode !== 'missing', now = 0;
  const module = join(root, 'noop.mjs');
  writeFileSync(module, 'export async function runDeploySite() {}\n');
  vi.spyOn(config, 'loadConfig').mockReturnValue({ role: 'hub', peers } as never);
  vi.spyOn(local, 'localHerdrConnection').mockReturnValue({ binary: '/fixture/hc', env: {} } as never);
  vi.spyOn(names, 'keepHerdrNames').mockReturnValue(async () => {});
  const realRunSite = siteModule.runDeploySite;
  vi.spyOn(siteModule, 'runDeploySite').mockImplementation(async (site, step) => {
    records.push(`hub:${step}`);
    if (step === 'stage-pi') writeFileSync(join(site.dir, 'pi.json'), JSON.stringify({ original: { version: '1.0.0' }, replacement: { version: '2.0.0' } }));
    if (step === 'warm-sync') { output.push('warm-sync'); return realRunSite(site, step); }
    if (step === 'stop') {
      const message = 'hub: saved pane unavailable';
      console.warn(message);
      writeFileSync(join(site.dir, 'stop-warnings.json'), JSON.stringify([message]));
      writeFileSync(join(site.dir, 'stopped-children.json'), '[]');
    }
    if (step === 'sync' && mode === 'sync-warning') site.syncWarnings?.push('Sync still moved changes on the third completed round; remaining changes will sync later.');
    if (step === 'sync' && mode !== 'trace' && mode !== 'restore-fails' && mode !== 'sync-warning') throw Error('fixture sync stops the test after stop');
    if (mode === 'restore-fails' && step === 'repos') throw Error('repos interrupted');
    if (mode === 'restore-fails' && step === 'restore') throw Error('database restore failed');
    if ((mode === 'trace' || mode === 'restore-fails' || mode === 'sync-warning') && step === 'collect') writeFileSync(join(site.dir, 'part.gz'), siteModule.encode({ machine: site.machine, alreadyMigrated: [], skippedForeign: [] }));
    if ((mode === 'trace' || mode === 'restore-fails' || mode === 'sync-warning') && step === 'convert') writeFileSync(join(site.dir, 'homes.gz'), siteModule.encode([]));
    if (step === 'restart' && mode !== 'trace' && mode !== 'restore-fails' && mode !== 'sync-warning') await agents(site.root, site.dir, site.alias, '', site.machine).restart(false);
  });
  vi.spyOn(service, 'requestV0Services').mockReturnValue({ sync: async () => {
    if (!present) throw Error('missing');
    return { code: 0, reason: 'ok', value: null, operationId: '', home: null, epoch: null, repairCommand: null };
  } } as never);
  vi.spyOn(control, 'assertPrivateV0Socket').mockImplementation(() => {
    throw Object.assign(Error(present ? 'uncertain' : 'missing'), { code: present ? 'EACCES' : 'ENOENT' });
  });
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  vi.spyOn(timers, 'setTimeout').mockImplementation(async ms => { now += Number(ms); });
  vi.spyOn(serviceManager, 'launchctlBinary').mockReturnValue('/fixture/launchctl');
  const execFile = vi.spyOn(childProcess, 'execFileSync').mockImplementation((_bin, args, options) => {
    if (Array.isArray(args) && args[0] === 'remove') removed.push(String(args[1]));
    if (Array.isArray(args) && args[0] === '-xzf') {
      const dir = join(String((options as { cwd: string }).cwd), 'package/dist/roam');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'cli-main.mjs'), mode === 'legacy' ? 'export function ownMinimal() {}' : 'export function ownMinimalWithPi() {}');
    }
    return Buffer.alloc(0) as never;
  });
  syncBuiltinESMExports();
  vi.spyOn(console, 'log').mockImplementation((...args) => { output.push(args.join(' ')); });
  vi.spyOn(console, 'warn').mockImplementation((...args) => { output.push(args.join(' ')); });
  vi.spyOn(console, 'error').mockImplementation((...args) => { output.push(args.join(' ')); });
  vi.spyOn(process.stdout, 'write').mockImplementation(((text: string | Uint8Array) => { output.push(String(text)); return true; }) as typeof process.stdout.write);
  const signals = vi.spyOn(process, 'kill').mockImplementation(() => { throw Error('unexpected signal'); });
  vi.spyOn(argvClient, 'createArgvClient').mockReturnValue({ exec: async (alias: string, argv: string[], options: { stdin?: Buffer }) => {
    if (argv[0] === '/bin/dd') {
      if (argv.some(arg => arg.endsWith('/pi.tgz') && arg.startsWith('of='))) chunks.push(options.stdin?.length ?? 0);
      const input = argv.find(arg => arg.startsWith('if='));
      if (input?.endsWith('/stop-warnings.json')) records.push(`${alias}:read-stop-warnings`);
      return input ? readFileSync(input.slice(3)) : Buffer.alloc(0);
    }
    const pos = argv.indexOf('-e');
    if (pos < 0) return Buffer.alloc(0);
    const site = JSON.parse(argv[pos + 3]) as siteModule.Site, step = argv[pos + 4] as Step;
    records.push(`${alias}:${step}`);
    if (step === 'stage-pi' && alias === 'box0' && (mode === 'bad-hash' || mode === 'missing-previous')) throw Error(mode);
    if (step === 'stage-pi') writeFileSync(join(site.dir, 'pi.json'), JSON.stringify({ original: { version: '1.0.0' }, replacement: { version: '2.0.0' } }));
    if (step === 'stop') {
      const warnings = alias === 'box0' ? ['box0: PID 43 not registered, not updated; restart it yourself'] : [];
      writeFileSync(join(site.dir, 'stop-warnings.json'), JSON.stringify(warnings));
      writeFileSync(join(site.dir, 'stopped-children.json'), '[]');
      if (mode === 'stop-fails' && alias === 'box0') throw Error('fixture stop failure');
      if (alias !== 'box0' || mode === 'missing') return Buffer.alloc(0);
      const result = childProcess.spawnSync(process.execPath, ['--input-type=module', '-e', argv[pos + 1], pathToFileURL(module).href,
        JSON.stringify(site), step, 'fixture'], { encoding: 'utf8' });
      if (result.status !== 0) throw Error(result.stderr);
      return Buffer.from(result.stdout);
    }
    if ((mode === 'trace' || mode === 'restore-fails' || mode === 'sync-warning') && step === 'collect') writeFileSync(join(site.dir, 'part.gz'), siteModule.encode({ machine: site.machine, alreadyMigrated: [], skippedForeign: [] }));
    if ((mode === 'trace' || mode === 'restore-fails' || mode === 'sync-warning') && step === 'convert') writeFileSync(join(site.dir, 'homes.gz'), siteModule.encode([]));
    if (step === 'restart' && mode === 'trace' && alias === 'box0') {
      writeFileSync(join(site.dir, 'restart-warnings.json'), JSON.stringify([
        'router: Steamer autostart timer active; Steamer returns on its own. Return not verified.',
      ]));
    }
    if (step === 'restart' && mode !== 'trace' && mode !== 'restore-fails' && mode !== 'sync-warning') await agents(site.root, site.dir, alias, '', site.machine).restart(false);
    return Buffer.alloc(0);
  } } as never);
  onTestFinished(() => {
    vi.restoreAllMocks(); execFile.mockRestore(); syncBuiltinESMExports(); process.exitCode = oldExit; process.umask(oldUmask);
    rmSync(root, { recursive: true, force: true });
  });
  function site(run: string): siteModule.Site {
    const dir = join(root, 'hub', 'roam', 'deploy', run); mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'release.tgz'), 'fixture');
    for (const peer of peers) mkdirSync(join(peer.globalRoot, 'roam', 'deploy', run), { recursive: true });
    return { root: join(root, 'hub'), dir, machine: 'hub.fixture.invalid', alias: 'hub', agentDir: root,
      pkg: root, trial: false, controller: '', run };
  }
  return { root, peers, records, output, removed, signals, chunks, site, makePresent: () => { present = true; } };
}

it.each(['warnings', 'stop-fails'] as const)('logs hub and box stop warnings once, including when a stop fails (%s)', async mode => {
  const fixture = await ownerFixture(mode);
  await expect(ownMinimal(fixture.site('warning-run'))).rejects.toThrow();
  const output = fixture.output.join('\n');
  expect(output.split('hub: saved pane unavailable').length - 1).toBe(1);
  expect(output.split('box0: PID 43 not registered').length - 1).toBe(1);
  expect(fixture.records.filter(record => record.endsWith(':read-stop-warnings')).sort())
    .toEqual(Array.from({ length: 7 }, (_, index) => `box${index}:read-stop-warnings`));
});

it('ends a missing-hub deploy cleanly before stops and permits a fresh submission', async () => {
  const fixture = await ownerFixture('missing'), first = fixture.site('missing-run');
  await expect(ownMinimal(first)).resolves.toBeUndefined();
  const line = `The hub isn't answering. Nobody was stopped. Check the hub (log: ${join(first.root, 'roam/logs/hub-v0.err.log')}) and submit the deploy again.`;
  expect(fixture.output.filter(row => row.includes(line))).toHaveLength(1);
  expect(fixture.output.join('\n')).toMatch(/Deploy timing .*target=incomplete/);
  expect(fixture.output.join('\n')).not.toContain('Complete missing-run');
  expect(process.exitCode).toBe(1);
  expect(fixture.records).toEqual(['hub:warm-sync']);
  expect(fixture.signals).not.toHaveBeenCalled();
  expect(fixture.removed).toEqual(['com.spider.deploy.missing-run']);
  for (const dir of [first.dir, ...fixture.peers.map(peer => join(peer.globalRoot, 'roam', 'deploy', first.run))])
    expect(readdirSync(dir).filter(name => /^step-/.test(name))).toEqual([]);
  expect(existsSync(join(first.dir, 'started'))).toBe(true);
  process.exitCode = 0;
  fixture.makePresent();
  await expect(ownMinimal(fixture.site('next-run'))).rejects.toThrow('fixture sync stops the test after stop');
  expect(fixture.records).toContain('hub:stop');
  expect(fixture.removed).toContain('com.spider.deploy.next-run');
});

it('reports a peer timer-owned session as unverified in the deploy output', async () => {
  const f = await ownerFixture('trace');
  await ownMinimal(f.site('timer-warning'));
  expect(f.output.filter(line => line.includes('Steamer autostart timer active'))).toEqual([
    'box0/router: Steamer autostart timer active; Steamer returns on its own. Return not verified.',
  ]);
  expect(f.output.some(line => line.startsWith('Complete timer-warning'))).toBe(true);
});

it('prints the sync warning once alongside a successful deploy result', async () => {
  const f = await ownerFixture('sync-warning');
  await ownMinimal(f.site('sync-warning'));
  expect(f.output.filter(line => line.includes('Sync still moved changes'))).toEqual([
    'Sync still moved changes on the third completed round; remaining changes will sync later.',
  ]);
  expect(f.output.some(line => line.startsWith('Complete sync-warning'))).toBe(true);
});

it('refuses an older release before submitting a Pi job but permits ordinary deploys', async () => {
  const f = await ownerFixture('legacy'), site = f.site('legacy');
  const submits = () => vi.mocked(childProcess.execFileSync).mock.calls.filter(call => Array.isArray(call[1]) && call[1][0] === 'submit');
  expect(() => launchMinimal(site.root, join(site.dir, 'release.tgz'), false, 'previous:11111111-1111-4111-8111-111111111111'))
    .toThrow('This release cannot switch Pi');
  expect(submits()).toHaveLength(0);
  launchMinimal(site.root, join(site.dir, 'release.tgz'), false);
  expect(submits()).toHaveLength(1);
});

it('stages Pi on all sites before warm sync without changing the ordinary deploy trace', async () => {
  const f = await ownerFixture('trace'), ordinary = f.site('ordinary');
  await ownMinimal(ordinary);
  const trace = [...f.records]; f.records.length = 0;
  const withPi = { ...f.site('pi'), pi: { sha256: 'a'.repeat(64) } };
  writeFileSync(join(withPi.dir, 'pi.tgz'), Buffer.alloc(4 * 1024 * 1024 + 1));
  await ownMinimal(withPi);
  expect(f.records.filter(row => row.endsWith(':stage-pi'))).toHaveLength(8);
  expect(Math.max(...f.records.map((row, i) => row.endsWith(':stage-pi') ? i : -1)))
    .toBeLessThan(f.records.indexOf('hub:warm-sync'));
  expect(f.records.filter(row => !row.endsWith(':stage-pi'))).toEqual(trace);
  expect(f.chunks.filter(size => size === 4 * 1024 * 1024)).toHaveLength(7);
  expect(f.chunks.filter(size => size === 1)).toHaveLength(7);
  launchMinimal(ordinary.root, join(ordinary.dir, 'release.tgz'), false, 'previous:11111111-1111-4111-8111-111111111111');
  const submit = vi.mocked(childProcess.execFileSync).mock.calls.find(call => Array.isArray(call[1]) && call[1][0] === 'submit')![1] as string[];
  const script = submit[submit.lastIndexOf('-e') + 1], old = join(f.root, 'old-release.mjs');
  writeFileSync(old, "export async function ownMinimal() { console.log('STOP'); }\n");
  const run = (code: string) => childProcess.spawnSync(process.execPath,
    ['--input-type=module', '-e', code, pathToFileURL(old).href, '{}'], { encoding: 'utf8' });
  const incompatible = run(script);
  expect(incompatible.status).not.toBe(0);
  expect(incompatible.stdout).not.toContain('STOP');
  expect(run(script.replace('ownMinimalWithPi', 'ownMinimal')).stdout).toContain('STOP');
  const source = join(f.root, 'source-archive.tgz'), payload = Buffer.from('trusted archive');
  writeFileSync(source, payload);
  vi.stubEnv('SPIDER_ROAM_PI', '/fixture/other/bin/pi');
  const logPath = launchMinimal(ordinary.root, join(ordinary.dir, 'release.tgz'), false, source);
  vi.unstubAllEnvs();
  const calls = vi.mocked(childProcess.execFileSync).mock.calls.filter(call => Array.isArray(call[1]) && call[1][0] === 'submit');
  const latest = calls.at(-1)![1] as string[], submitted = JSON.parse(latest.at(-1)!);
  expect(readFileSync(join(logPath, '..', 'pi.tgz'))).toEqual(payload);
  expect(latest).toContain('SPIDER_ROAM_PI=/fixture/other/bin/pi');
  expect(submitted.pi).toEqual({ sha256: createHash('sha256').update(payload).digest('hex') });
  expect(JSON.stringify(submitted)).not.toContain(source);
});

it('reverts a site with a failed restore only when Pi was requested', async () => {
  const f = await ownerFixture('restore-fails');
  for (const withPi of [false, true]) {
    f.records.length = 0;
    const site = { ...f.site(withPi ? 'broken-pi' : 'broken-plain'),
      ...(withPi ? { pi: { previous: '11111111-1111-4111-8111-111111111111' } } : {}) };
    await expect(ownMinimal(site)).rejects.toThrow(/database restore failed/);
    expect(f.records.includes('hub:revert')).toBe(withPi);
    expect(f.records).not.toContain('hub:restart');
    expect(f.records).not.toContain('hub:controller');
  }
});

it('logs each site’s staged Pi versions in the owner log before the stop', async () => {
  const f = await ownerFixture('trace'), site = { ...f.site('pi-log'), pi: { previous: '11111111-1111-4111-8111-111111111111' } };
  await ownMinimal(site);
  for (const alias of ['hub', ...f.peers.map(peer => peer.alias)]) {
    const line = `${alias}: Pi 1.0.0 -> 2.0.0 staged`;
    expect(f.output.filter(row => row === line)).toHaveLength(1);
    expect(f.output.indexOf(line)).toBeLessThan(f.output.indexOf('warm-sync'));
  }
  expect(Math.max(...f.records.map((row, i) => row.endsWith(':stage-pi') ? i : -1)))
    .toBeLessThan(f.records.indexOf('hub:warm-sync'));
});

it.each(['bad-hash', 'missing-previous'] as const)('does not stop any site if Pi staging fails (%s)', async mode => {
  const f = await ownerFixture(mode), site = { ...f.site(mode),
    pi: mode === 'bad-hash' ? { sha256: 'a'.repeat(64) } : { previous: '11111111-1111-4111-8111-111111111111' } };
  writeFileSync(join(site.dir, 'pi.tgz'), 'fixture');
  await expect(ownMinimal(site)).rejects.toThrow(mode);
  expect(f.records.filter(row => row.endsWith(':stop'))).toEqual([]);
});

it('does not claim the pause or target for an incomplete deploy', () => {
  expect(typeof createDeployTimes).toBe('function');
  let now = 0;
  const times = createDeployTimes(0, () => now);
  const stop = times.start('stop'); now = 1000; stop();
  now = 601_000;
  const line = times.report(false);
  expect(line).toContain('pause=unconfirmed');
  expect(line).toContain('total=601.0s');
  expect(line).toContain('target=incomplete');
  expect(times.report(true)).toContain('target=missed');
});
