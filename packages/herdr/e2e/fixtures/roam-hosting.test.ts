import { spawnSync } from 'node:child_process';
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { expect, it } from 'vitest';
import manifest from '../../../../package.json';
import { assertHostedLaunches, observedHostedOwner, parseV0SupervisorUnit, stageOfflineNpm } from './roam-hosting.js';
import type { Suite } from '../harness/suite.js';

it('installs the root pi pin in the offline npm stub and reports that version', async () => {
  const root = await mkdtemp(join(process.cwd(), '.spider/scratch/offline-npm-'));
  try {
    const prefix = join(root, 'prefix'), npm = join(root, 'npm');
    const pin = manifest.devDependencies['@earendil-works/pi-coding-agent'];
    await stageOfflineNpm({ pi: { launcher: join(root, 'unused') } } as Suite, root, root, prefix, 'a'.repeat(64), 'fixture');
    const install = (version: string) => spawnSync(npm, ['install', '--global', '--prefix', prefix, '--no-audit', '--no-fund',
      `@earendil-works/pi-coding-agent@${version}`], { encoding: 'utf8' });
    const installed = install(pin);
    expect(installed.status, installed.stderr).toBe(0);
    expect(spawnSync(join(prefix, 'bin', 'pi'), ['--version'], { encoding: 'utf8' }).stdout.trim()).toBe(pin);
    expect(install('0.0.0').stderr).toContain('unexpected offline npm command');
  } finally { await rm(root, { recursive: true, force: true }); }
});

it('installs a release into its temporary or final folder and refuses any other', async () => {
  const root = await mkdtemp(join(process.cwd(), '.spider/scratch/offline-npm-'));
  try {
    const prefix = join(root, 'prefix'), npm = join(root, 'npm'), final = join(prefix, 'spider-releases', 'a'.repeat(64));
    await stageOfflineNpm({ pi: { launcher: join(root, 'unused') } } as Suite, root, root, prefix, 'a'.repeat(64), 'fixture');
    const staged = join(root, 'package'), archive = join(root, 'roam/provision/fixture-install/release-release.tgz');
    await mkdir(staged); await writeFile(join(staged, 'package.json'), '{}'); await mkdir(dirname(archive), { recursive: true });
    expect(spawnSync('/usr/bin/tar', ['-czf', archive, '-C', root, 'package']).status).toBe(0);
    const install = (target: string) => spawnSync(npm, ['install', '--prefix', target, '--no-audit', '--no-fund', archive], { encoding: 'utf8' });
    for (const target of [`${final}.tmp-11111111-1111-4111-8111-111111111111`, final]) {
      const installed = install(target);
      expect(installed.status, installed.stderr).toBe(0);
      await access(join(target, 'node_modules/@guru-irl/spider/package.json'));
      await access(join(target, 'node_modules/.package-lock.json'));
    }
    expect(install(`${final}.other`).stderr).toContain('unexpected offline npm command');
  } finally { await rm(root, { recursive: true, force: true }); }
});

it('rejects a third exact Pi launch but excludes viewers and consoles of the same session', () => {
  const file = '/fixture/project/session.jsonl', pi = '/fixture/pi';
  const record = (kind: string, command: string[], namespace = 'l') => ({
    at: 1, pid: 101, ppid: 100, namespace, socket: '/fixture/hc.sock', cwd: '/fixture/project', terminal: null,
    argv: ['run', '--json', '--label', `spider.kind=${kind}`, '--label', 'spider.session=session-1', '--', ...command],
  });
  const first = record('session', ['/usr/bin/env', 'PATH=/bin', pi, '--session', file]);
  const restored = record('session', ['/usr/bin/env', 'PATH=/bin', pi, '--session', file]);
  const viewer = record('subagent-viewer', ['/fixture/viewer.mjs', '--run', 'child', '--session', 'session-1']);
  const console = record('remote-console', ['/fixture/console.mjs', '--session', 'session-1']);
  const anotherSession = record('session', ['/usr/bin/env', 'PATH=/bin', pi, '--session', '/fixture/other.jsonl']);
  const otherProgram = record('session', ['/fixture/reader', '--session', file]);
  const nonLaunch = { ...first, argv: ['get', '--', pi, '--session', file] };
  const baseline = [first, viewer, console, anotherSession, otherProgram, nonLaunch, restored];

  expect(() => assertHostedLaunches([], pi, file)).toThrow(/expected \+?0 to be 2/);
  expect(() => assertHostedLaunches([first], pi, file)).toThrow(/expected 1 to be 2/);
  expect(assertHostedLaunches(baseline, pi, file)).toBe(2);
  const duplicate = { ...first, namespace: 'd', argv: ['run', '--', pi, '--session', file] };
  expect(() => assertHostedLaunches([...baseline, duplicate], pi, file)).toThrow(/expected 3 to be 2/);
});

it('counts each observed owner of the session even when its file is wrong', () => {
  const first = { at: 1, pid: 101, type: 'session_start', sessionId: 'session', sessionFile: '/fixture/first.jsonl',
    cwd: '/fixture/project', hcTerminal: 'terminal-a' };
  const otherFile = { ...first, pid: 102, sessionFile: '/fixture/other.jsonl', hcTerminal: 'terminal-b' };
  expect([first, otherFile].map(event => observedHostedOwner(event, 'session'))).toEqual([
    { pid: 101, sessionId: 'session', file: '/fixture/first.jsonl', cwd: '/fixture/project', terminal: 'terminal-a' },
    { pid: 102, sessionId: 'session', file: '/fixture/other.jsonl', cwd: '/fixture/project', terminal: 'terminal-b' },
  ]);
  expect(observedHostedOwner({ ...first, sessionId: 'other' }, 'session')).toBeNull();
  expect(() => observedHostedOwner({ ...first, hcTerminal: null }, 'session')).toThrow(/incomplete/);
});

it('takes the command and environment from the installed v0 unit and refuses a different entry', () => {
  const node = '/fixture/bin/node', supervisor = '/fixture/package/dist/roam/supervisor.mjs';
  const unit = `[Service]\nExecStart="${node}" "${supervisor}" --v0\nEnvironment="SPIDER_GLOBAL_ROOT=/fixture/root"\nEnvironment="HC_SESSION=owned"\n`;
  expect(parseV0SupervisorUnit(unit, node, supervisor)).toEqual({
    command: node, args: [supervisor, '--v0'], env: { SPIDER_GLOBAL_ROOT: '/fixture/root', HC_SESSION: 'owned' },
  });
  for (const changed of [unit.replace(' --v0', ''), unit.replace(supervisor, '/fixture/other.mjs'),
    unit.replace(' --v0', ' --v0 --extra'), `${unit}ExecStart="${node}" "${supervisor}" --v0\n`,
    `${unit}Environment="HC_SESSION=other"\n`, `${unit}Environment="NODE_OPTIONS=--require foreign"\n`]) {
    expect(() => parseV0SupervisorUnit(changed, node, supervisor)).toThrow();
  }
});
