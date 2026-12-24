import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import * as processIdentity from '@spider/herdr/jobs/handoff';
import { deployFleet } from '../deploy-min';
import { runDeploySite, type Site } from '../deploy-min-site';

// Exercise the real package swap and fleet order without starting any roaming services or Pis.
vi.mock('../deploy-min-agents', () => ({ agents: () => ({}) }));

const childScript = `
import { chmodSync, readFileSync, appendFileSync } from 'node:fs';
import { createServer } from 'node:net';
const [socket, marker, signals, mode] = JSON.parse(process.env.PANE_FIXTURE);
const server = createServer();
process.on('SIGTERM', () => {
  appendFileSync(signals, readFileSync(marker, 'utf8') + '\\n');
  if (mode !== 'ignore') server.close(() => setTimeout(() => process.exit(0), 200));
});
server.listen(socket, () => { chmodSync(socket, 0o600); process.send('ready'); });
`;

function fixture(trial = false) {
  const root = mkdtempSync(join(process.env.SPIDER_TEST_FIXTURE_CHECKOUT!, '.spider/scratch/pn-'));
  const site: Site = { root, dir: join(root, 'run'), pkg: join(root, 'active package'), agentDir: join(root, 'agent'),
    trial, run: 'test', alias: 'site', controller: '', machine: 'fixture.invalid' };
  const panes = join(root, 'herdr/panes'), socket = join(panes, 'service.sock');
  const marker = join(site.pkg, 'version'), signals = join(root, 'signals');
  const entry = join(site.pkg, 'dist/herdr/cli.mjs');
  let child: ChildProcess | undefined;
  const kill = process.kill.bind(process);
  const sent: { signal: Parameters<typeof process.kill>[1]; at: number }[] = [];
  const signalSpy = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
    if (signal === 0) return kill(pid, signal);
    if (pid !== child?.pid) throw new Error('Tests may only signal their own pane fixture');
    sent.push({ signal, at: performance.now() });
    return kill(pid, signal);
  });
  const warnings = vi.spyOn(console, 'warn').mockImplementation(() => {});
  onTestFinished(async () => {
    signalSpy.mockRestore();
    warnings.mockRestore();
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill('SIGKILL'); // Only test teardown; the deploy must never escalate.
      await exited;
    }
    rmSync(root, { recursive: true, force: true });
  });
  for (const dir of [panes, join(site.agentDir, 'extensions'), join(site.dir, 'package/dist/herdr'), join(site.pkg, 'dist/herdr')]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  writeFileSync(join(site.agentDir, 'extensions/spider.ts'), 'old shim');
  writeFileSync(marker, 'old');
  writeFileSync(join(site.dir, 'package/version'), 'new');
  writeFileSync(entry, childScript);
  copyFileSync(entry, join(site.dir, 'package/dist/herdr/cli.mjs'));
  writeFileSync(signals, '');
  async function start(mode: 'normal' | 'ignore' | 'unrelated' = 'normal') {
    const script = mode === 'unrelated' ? join(root, 'other.mjs') : entry;
    if (script !== entry) copyFileSync(entry, script);
    // Use the same CLI argv as the real service. Fixture arguments go in the environment.
    child = spawn(process.execPath, [script, 'panes', 'serve'], {
      env: { ...process.env, PANE_FIXTURE: JSON.stringify([socket, marker, signals, mode]) },
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    });
    await new Promise<void>((resolve, reject) => {
      child!.once('message', () => resolve());
      child!.once('error', reject);
      child!.once('exit', code => reject(new Error(`Pane fixture exited before readiness: ${code}`)));
    });
    return child.pid!;
  }
  const launches: { version: string; alive: boolean }[] = [];
  const observation = () => ({ version: readFileSync(marker, 'utf8'), alive: !!child && processIdentity.processStartIdentity(child.pid!) !== null });
  const failure = new Error('Later migration step failed');
  const deploy = (rollback = false) => deployFleet([site], trial, async (target, step) => {
    if (step === 'install' || step === 'revert') await runDeploySite(target, step);
    if (step === 'services' || step === 'restart' || step === 'controller') launches.push(observation());
    if (step === 'repos' && rollback) {
      await start(); // A request started the candidate after installation.
      throw failure;
    }
  });
  return { start, deploy, failure, launches, sent, warnings, observation, signals: () => readFileSync(signals, 'utf8') };
}

it('sends one SIGTERM after install and waits for process exit before service and agent startup', async () => {
  const f = fixture();
  await f.start();
  await f.deploy();
  expect(f.sent.map(row => row.signal)).toEqual(['SIGTERM']);
  expect(f.signals()).toBe('new\n');
  expect(f.launches).toEqual(Array(3).fill({ version: 'new', alive: false }));
});

it('does not warn or signal if there is no pane service', async () => {
  const f = fixture();
  await f.deploy();
  expect(f.sent).toEqual([]);
  expect(f.warnings).not.toHaveBeenCalled();
  expect(f.launches).toHaveLength(3);
});

it('leaves a socket owner with the wrong command alone and names its PID', async () => {
  const f = fixture();
  const pid = await f.start('unrelated');
  await f.deploy();
  expect(f.sent).toEqual([]);
  expect(f.signals()).toBe('');
  expect(f.launches).toEqual(Array(3).fill({ version: 'new', alive: true }));
  expect(f.warnings.mock.calls.flat().join(' ')).toContain(`PID ${pid}`);
});

it('does not signal a PID whose process identity changed during discovery', async () => {
  const f = fixture();
  const pid = await f.start();
  const readIdentity = processIdentity.processStartIdentity;
  let sampled = false;
  const identity = vi.spyOn(processIdentity, 'processStartIdentity').mockImplementation(candidate => {
    const actual = readIdentity(candidate);
    if (candidate !== pid) return actual;
    if (sampled) return 'replacement-process';
    sampled = true;
    return actual;
  });
  onTestFinished(() => identity.mockRestore());
  await f.deploy();
  expect(f.sent).toEqual([]);
  expect(f.signals()).toBe('');
  expect(f.warnings.mock.calls.flat().join(' ')).toContain(`PID ${pid}`);
});

it('warns and completes after a service ignores one SIGTERM', async () => {
  const f = fixture();
  const pid = await f.start('ignore');
  await f.deploy();
  const finished = performance.now();
  expect(f.sent.map(row => row.signal)).toEqual(['SIGTERM']);
  expect(f.signals()).toBe('new\n');
  expect(f.launches).toEqual(Array(3).fill({ version: 'new', alive: true }));
  expect(finished - f.sent[0].at).toBeGreaterThanOrEqual(9_900);
  expect(finished - f.sent[0].at).toBeLessThan(12_000);
  const warning = f.warnings.mock.calls.flat().join(' ');
  expect(warning).toContain(`PID ${pid}`);
  expect(warning).toContain(`kill -TERM ${pid}`);
});

it('stops the service again after rollback restores the old package', async () => {
  const f = fixture();
  await expect(f.deploy(true)).rejects.toBe(f.failure);
  expect(f.sent.map(row => row.signal)).toEqual(['SIGTERM']);
  expect(f.signals()).toBe('old\n');
  expect(f.launches).toEqual(Array(3).fill({ version: 'old', alive: false }));
});

it('leaves the pane service alone during a trial', async () => {
  const f = fixture(true);
  await f.start();
  await f.deploy();
  expect(f.sent).toEqual([]);
  expect(f.signals()).toBe('');
  expect(f.warnings).not.toHaveBeenCalled();
  expect(f.launches).toEqual(Array(3).fill({ version: 'old', alive: true }));
});
