import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join, matchesGlob, relative, resolve } from 'node:path';
import ts from 'typescript';
import { describe, expect, it, onTestFinished } from 'vitest';
import { parseCLI } from 'vitest/node';
import { parse } from 'yaml';
import { prWorkers } from '../../../../scripts/selection/manifest.mjs';
import { PACKED_ENTRIES, verifyPackedRoot } from '../harness/pack.js';

type Step = { id?: string; name?: string; uses?: string; run?: string; if?: string; env?: Record<string, string>; with?: Record<string, string>; 'timeout-minutes'?: number | string };
type Job = { 'runs-on'?: string; name?: string; uses?: string; with?: Record<string, string>; needs?: string[] | string; permissions?: Record<string, string>; if?: string; env?: Record<string, string>; outputs?: Record<string, string>; steps: Step[]; 'timeout-minutes'?: number | string; strategy?: { matrix: any; 'fail-fast'?: boolean } };
type Workflow = { on: Record<string, unknown>; permissions?: Record<string, string>; env?: Record<string, string>; jobs: Record<string, Job>; concurrency?: unknown };
const source = (name: string): string => readFileSync(join(process.cwd(), '.github/workflows', `${name}.yml`), 'utf8');
const workflow = (name: string): Workflow => parse(source(name)) as Workflow;
const step = (job: Job, name: string): Step => job.steps.find(item => item.name === name)!;
const harnessStep = 'Herdr harness tests (pinned core, no app or SSH)';
const coreAssignment = 'SPIDER_HERDR_E2E_HC="$PWD/.spider/scratch/herdr-ci/hc"';
const expectCoreInstallBefore = (job: Job, run: Step): void => {
  const install = step(job, 'Install the pinned Linux core');
  expect(install?.run).toBe('bash scripts/ci/install-herdr-core.sh');
  expect(job.steps.indexOf(install)).toBeLessThan(job.steps.indexOf(run));
};
// The Herdr harness command in a workflow step, without its log redirection.
const harnessCommand = (run: string): string => {
  const match = /env -u [^\n|]*?node node_modules\/vitest\/vitest\.mjs run[^\n|]*?(?=\s+2>&1|\s*\||\s*$)/m.exec(run);
  expect(match, run).not.toBeNull();
  return match![0];
};
// CI harness runs cover the whole config: the CI flag, a clean environment and no file list.
const expectWholeHarnessRun = (command: string): void => {
  expect(command).toContain('SPIDER_HERDR_HARNESS_CI=1');
  expect(command).toContain(` ${coreAssignment} node `);
  for (const key of ['PI_SUBAGENT_CHILD', 'PI_SUBAGENT_RUN_ID', 'PI_SPIDER_DB_PATH', 'PI_SPIDER_SESSION_ID', 'SPIDER_HERDR_E2E', 'SPIDER_HERDR_APP_TESTS', 'SPIDER_HERDR_E2E_RUN_ROOT', 'SPIDER_HERDR_E2E_OPTIONS', 'XDG_RUNTIME_DIR']) expect(command).toContain(`-u ${key} `);
  const args = command.split('vitest.mjs ')[1]!.trim().split(/\s+/);
  const { filter, options } = parseCLI(['vitest', ...args]);
  expect(filter).toEqual([]);
  expect(options).toMatchObject({ run: true, config: 'packages/herdr/e2e/vitest.config.ts', maxWorkers: 3 });
  // A filter or extra flag could override the suite, pool, or failure policy.
  const flags = args.filter(arg => arg.startsWith('-')).map(arg => arg.split('=', 1)[0]).sort();
  expect(flags).toEqual(['--config', '--maxWorkers']);
};
const gitAt = (cwd: string, ...args: string[]): string => execFileSync('git', [
  '-c', 'user.name=Workflow Fixture', '-c', 'user.email=workflow@example.invalid', '-c', 'commit.gpgsign=false', ...args,
], { cwd, encoding: 'utf8' }).trim();

describe('package installation contract', () => {
  it('skips the unbundled GPU runtime download for checkout installs with lifecycle scripts', () => {
    // onnxruntime-node downloads its CUDA provider from NuGet during npm ci on
    // Linux x64. CI never uses it, and that download times out intermittently.
    const names = readdirSync(join(process.cwd(), '.github/workflows')).filter(file => file.endsWith('.yml')).map(file => file.slice(0, -4));
    const installing = names.filter(name => Object.values(workflow(name).jobs).some(job =>
      job.steps?.some(step => step.run?.split('\n').some(line =>
        !line.trimStart().startsWith('#') && /\bnpm ci\b/.test(line) && !line.includes('--ignore-scripts')))));
    expect(installing).toEqual(expect.arrayContaining(['ci', 'herdr-stories', 'test-files']));
    for (const name of installing) {
      const env = workflow(name).env;
      expect(env?.ONNXRUNTIME_NODE_INSTALL, name).toBe('skip');
      expect(env?.NPM_CONFIG_AUDIT, name).toBe('false');
      expect(env?.NPM_CONFIG_FUND, name).toBe('false');
    }
  });
});

describe('schema 14 compatibility test setup', () => {
  it.each([
    { workflowName: 'ci', jobName: 'test', testStep: 'Test shard' },
    { workflowName: 'pr', jobName: 'tests', testStep: 'Test selected group' },
    { workflowName: 'publish', jobName: 'prepare', testStep: 'Test' },
    { workflowName: 'selection-map', jobName: 'record', testStep: 'Test recorder and list the full Vitest inventory' },
    { workflowName: 'test-files', jobName: 'root', testStep: 'Run test files' },
  ])('prepares the pinned sources before $workflowName/$jobName', ({ workflowName, jobName, testStep }) => {
    const job = workflow(workflowName).jobs[jobName]!;
    const checkout = job.steps.find(item => item.uses?.startsWith('actions/checkout@'))!;
    const prepare = step(job, 'Prepare schema 14 compatibility source');
    expect(prepare).toBeDefined();
    expect(job.steps.indexOf(checkout)).toBeLessThan(job.steps.indexOf(prepare));
    expect(job.steps.indexOf(prepare)).toBeLessThan(job.steps.indexOf(step(job, testStep)));
    expect(prepare.run).toBe('bash scripts/ci/roam-v14-source.sh');
    expect(job.env?.ROAM_V14_REQUIRED).toBe('1');
    if (workflowName === 'test-files') expect(prepare.if).toBe(step(job, testStep).if);
  });

  it('sets pipefail and exports the required source variables', () => {
    const script = readFileSync(join(process.cwd(), 'scripts/ci/roam-v14-source.sh'), 'utf8');
    expect(script).toMatch(/\bset -euo pipefail\b/);
    expect(script).toContain('ROAM_V14_SOURCE=');
    expect(script).toContain('LEDGER_V14_SOURCE=');
    expect(script).toContain('ROAM_V14_REQUIRED=1');
  });
});

describe('release installation contract', () => {
  it('uses literal names for jobs that a release dry run can skip', () => {
    for (const name of ['release-cadence', 'release', 'ci', 'herdr-stories']) {
      for (const [id, job] of Object.entries(workflow(name).jobs)) {
        if (job.if) expect(job.name ?? id, `${name}/${id}`).not.toContain('${{');
      }
    }
  });

  it('keeps tag pushes and cadence on the same release path, but never writes in a dry run', () => {
    const ci = workflow('ci');
    const release = workflow('release');
    const cadence = workflow('release-cadence');
    expect(ci.on).toHaveProperty('workflow_call');
    expect(release.on.push).toEqual({ tags: ['v*'] });
    expect(release.on).toHaveProperty('workflow_call');
    expect(cadence.jobs.release!.uses).toBe('./.github/workflows/release.yml');
    expect(cadence.jobs.tag!.if).toContain('!inputs.dry_run');
    expect(release.jobs.verify!.uses).toBe('./.github/workflows/ci.yml');
    expect(release.permissions).toEqual({ contents: 'read' });
    expect(release.jobs.release!.needs).toBe('verify');
    expect(release.jobs.release!.permissions).toEqual({ contents: 'read', 'pull-requests': 'read' });
    expect(release.jobs.publish!.needs).toBe('release');
    expect(release.jobs.publish!.if).toContain('!inputs.dry_run');
    expect(release.jobs.publish!.permissions).toEqual({ contents: 'write' });
  });

  it('uploads the checked tarball from CI and downloads that same artifact for release', () => {
    const checks = workflow('ci').jobs.compile!;
    const upload = step(checks, 'Save release package');
    expect(upload?.uses).toBe('actions/upload-artifact@v4');
    expect(upload.if).toBe('inputs.release_tag != \'\'');
    expect(upload.with).toMatchObject({ name: 'release-package', path: '.spider/scratch/packaging/*.tgz', 'if-no-files-found': 'error', 'include-hidden-files': true });
    const verify = step(checks, 'Verify package contents');
    expect(verify.run).toContain("require('./scripts/check-package-files.cjs')");
    expect(verify.run).toContain('scripts/assert-bundle.mjs --package');
    expect(checks.steps.indexOf(upload)).toBeGreaterThan(checks.steps.indexOf(verify));
    const download = step(workflow('release').jobs.release!, 'Download release package');
    expect(download.uses).toBe('actions/download-artifact@v4');
    expect(download.with).toEqual({ name: 'release-package', path: '.spider/scratch/packaging' });
  });

  it('rejects a tag that differs from the packed version', () => {
    const verify = step(workflow('release').jobs.release!, 'Verify and checksum release assets');
    const parent = join(process.cwd(), '.spider/scratch');
    mkdirSync(parent, { recursive: true });
    const directory = mkdtempSync(join(parent, 'release-contract-'));
    try {
      const artifact = join(directory, '.spider/scratch/packaging');
      const manifest = join(directory, 'package');
      mkdirSync(artifact, { recursive: true });
      mkdirSync(manifest);
      const tarball = 'guru-irl-spider-0.2.0.tgz';
      const pack = (version: string) => {
        writeFileSync(join(manifest, 'package.json'), JSON.stringify({ name: '@guru-irl/spider', version }));
        execFileSync('tar', ['-czf', join(artifact, tarball), 'package/package.json'], { cwd: directory });
      };
      const run = () => spawnSync('bash', ['-e', '-o', 'pipefail', '-c', verify.run!], {
        cwd: directory, env: { ...process.env, RELEASE_VERSION: '0.2.0' }, encoding: 'utf8',
      });
      pack('0.1.0');
      expect(run().status).not.toBe(0);
      pack('0.2.0');
      const result = run();
      expect(result.status, result.stderr).toBe(0);
      const payload = readFileSync(join(artifact, tarball));
      expect(readFileSync(join(artifact, 'guru-irl-spider.tgz'))).toEqual(payload);
      const digest = createHash('sha256').update(payload).digest('hex');
      expect(readFileSync(join(artifact, 'SHA256SUMS'), 'utf8')).toBe(`${digest}  ${tarball}\n${digest}  guru-irl-spider.tgz\n`);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('stages both packages and checksums in a draft for release note review', () => {
    const publish = step(workflow('release').jobs.publish!, 'Create draft GitHub release');
    const parent = join(process.cwd(), '.spider/scratch');
    mkdirSync(parent, { recursive: true });
    const directory = mkdtempSync(join(parent, 'release-contract-'));
    try {
      mkdirSync(join(directory, 'bin'));
      mkdirSync(join(directory, '.spider/scratch/packaging'), { recursive: true });
      writeFileSync(join(directory, 'bin/gh'), `#!/usr/bin/env node
const fs = process.getBuiltinModule('node:fs');
fs.writeFileSync('release.json', JSON.stringify(process.argv.slice(2)));
`);
      chmodSync(join(directory, 'bin/gh'), 0o755);
      const result = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', publish.run!], {
        cwd: directory, env: { ...process.env, PATH: `${join(directory, 'bin')}:${process.env.PATH}`, RELEASE_TAG: 'v0.2.0' }, encoding: 'utf8',
      });
      expect(result.status, result.stderr).toBe(0);
      const args = JSON.parse(readFileSync(join(directory, '.spider/scratch/packaging/release.json'), 'utf8'));
      expect(args.slice(0, 3)).toEqual(['release', 'create', 'v0.2.0']);
      expect(args).toEqual(expect.arrayContaining(['--notes-file', 'notes.md', '--verify-tag',
        'guru-irl-spider-0.2.0.tgz', 'guru-irl-spider.tgz', 'SHA256SUMS', '--draft']));
      expect(args).not.toContain('evidence.md');
      expect(args).not.toContain('--generate-notes');
      expect(args).not.toContain('release-notes.md');
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('never starts npm publishing from a release event', () => {
    expect(workflow('publish').on).toEqual({ workflow_dispatch: { inputs: { tag: { description: 'Tag to publish (e.g. v0.1.0)', required: true } } } });
    expect(source('publish')).not.toContain('github.event.release');
    expect(source('release')).not.toContain('NPM_TOKEN');
    const releaseCommands = Object.values(workflow('release').jobs).flatMap(job => job.steps ?? []).map(item => item.run).join('\n');
    expect(releaseCommands).not.toContain('npm publish');
    expect(source('release')).not.toContain('secrets.');
  });
});

describe('headless story matrix', () => {
  it('prepares the pinned package only when the selected stories use it', () => {
    const prepare = workflow('herdr-stories').jobs.prepare!;
    const selection = step(prepare, 'Select stories');
    const previous = 'a5d68483b1953210f5d91ebeb51e9dd273511b2d';
    const root = mkdtempSync(join(process.cwd(), '.spider/scratch/pre-link-contract-'));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    for (const [stories, revision] of [['R24,R24-latency', ''], ['R24-old-hub,R24-old-box,R22,H-relay-poll,R19', previous], ['', previous]]) {
      const output = join(root, 'selection');
      writeFileSync(output, '');
      const result = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', selection.run!], {
        env: { ...process.env, REQUESTED_STORIES: stories, GITHUB_OUTPUT: output }, encoding: 'utf8',
      });
      expect(result.status, result.stderr).toBe(0);
      expect(readFileSync(output, 'utf8').trimEnd().split('\n').at(-1)).toBe(`legacy=${revision}`);
    }
    const checkout = step(prepare, 'Check out the pre-link revision');
    expect(checkout.with).toMatchObject({ ref: '${{ steps.selection.outputs.legacy }}', 'persist-credentials': false });
    expect(checkout.if).toBe("steps.selection.outputs.legacy != ''");
    expect(step(prepare, 'Build the pre-link package and its dependencies').if).toBe(checkout.if);
  });

  it('builds a reusable compatibility package without overwriting an existing one', () => {
    const root = mkdtempSync(join(process.cwd(), '.spider/scratch/compat script-'));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const source = join(root, 'source'), target = join(root, 'output/compat'), bin = join(root, 'bin');
    mkdirSync(join(source, 'package'), { recursive: true });
    mkdirSync(bin);
    writeFileSync(join(source, 'package/package.json'), '{}');
    writeFileSync(join(bin, 'git'), `#!/bin/sh
case "$*" in
  'rev-parse --show-toplevel') printf '%s\\n' "$CHECKOUT" ;;
  *'rev-parse HEAD') printf '%s\\n' "$PINNED" ;;
  *'status --porcelain --untracked-files=no') : ;;
  *) printf 'unexpected git invocation: %s\\n' "$*" >&2; exit 1 ;;
esac
`, { mode: 0o700 });
    writeFileSync(join(bin, 'npm'), `#!/bin/sh
set -eu
printf '%s\\n' "$*" >> "$CALLS"
case "$1" in
  ci) mkdir -p node_modules/sample; printf 'legacy dependency' > node_modules/sample/index.js ;;
  prune) test "$*" = 'prune --omit=dev --ignore-scripts' ;;
  pack) shift; while [ "$#" -gt 0 ]; do
    if [ "$1" = --pack-destination ]; then dest=$2; shift 2; else shift; fi
  done; tar -czf "$dest/synthetic.tgz" -C "$PWD" package ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
    const calls = join(root, 'calls');
    const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, CHECKOUT: process.cwd(),
      PINNED: 'a5d68483b1953210f5d91ebeb51e9dd273511b2d', CALLS: calls };
    const build = () => spawnSync('bash', ['scripts/ci/build-legacy-intercom.sh', source, target], { cwd: process.cwd(), env, encoding: 'utf8' });
    const result = build();
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(calls, 'utf8').trim().split('\n').slice(0, 2)).toEqual(['ci', 'prune --omit=dev --ignore-scripts']);
    expect(readFileSync(join(target, 'revision'), 'utf8')).toBe(`${env.PINNED}\n`);
    const copied = join(root, 'installed-package');
    cpSync(join(target, 'package'), copied, { recursive: true, verbatimSymlinks: true });
    expect(readFileSync(join(copied, 'node_modules/sample/index.js'), 'utf8')).toBe('legacy dependency');
    expect(build().status).not.toBe(0);
  });

  it('preserves npm logs after a failed story install', () => {
    const job = workflow('herdr-stories').jobs.prepare!;
    const install = step(job, 'Install and build');
    const log = step(job, 'Show npm log after a failed install');
    expect(install.id).toBe('install');
    expect(typeof job['timeout-minutes']).toBe('number');
    expect(typeof install['timeout-minutes']).toBe('number');
    expect(install['timeout-minutes'] as number).toBeLessThanOrEqual((job['timeout-minutes'] as number) - 2);
    expect(job.steps.indexOf(log)).toBe(job.steps.indexOf(install) + 1);
    expect(log.if).toBe("${{ always() && steps.install.outcome != 'success' && steps.install.outcome != 'skipped' }}");

    const root = mkdtempSync(join(process.cwd(), '.spider/scratch/npm-log-'));
    try {
      const bin = join(root, 'bin'), cache = join(root, 'cache with spaces'), logs = join(cache, '_logs');
      mkdirSync(bin); mkdirSync(logs, { recursive: true });
      writeFileSync(join(bin, 'npm'), '#!/bin/sh\nprintf "%s\\n" "$CACHE"\n', { mode: 0o700 });
      const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^npm_config_/i.test(key)));
      const userconfig = join(root, 'npmrc');
      writeFileSync(userconfig, '');
      env.npm_config_userconfig = userconfig;
      const run = () => spawnSync('bash', ['-e', '-o', 'pipefail', '-c', log.run!], {
        env: { ...env, PATH: `${bin}:${process.env.PATH}`, CACHE: cache }, encoding: 'utf8',
      });
      const empty = run();
      expect(empty.status, empty.stderr).toBe(0);
      expect(empty.stdout).toMatch(/no .*log/i);
      const older = join(logs, 'z-debug-0.log'), newer = join(logs, 'a-debug-0.log');
      writeFileSync(older, 'old log\n');
      writeFileSync(newer, Array.from({ length: 105 }, (_, index) => `line ${index + 1}`).join('\n') + '\n');
      utimesSync(older, 1000, 1000); utimesSync(newer, 2000, 2000);
      const result = run();
      expect(result.status, result.stderr).toBe(0);
      const expected = Array.from({ length: 100 }, (_, index) => `line ${index + 6}`).join('\n') + '\n';
      expect(result.stdout).toBe(expected);
      const realNpm = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', log.run!], {
        env: { ...env, RUNNER_TEMP: root, NPM_CONFIG_CACHE: cache }, encoding: 'utf8',
      });
      expect(realNpm.status, realNpm.stderr).toBe(0);
      expect(realNpm.stdout).toBe(expected);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('transfers only Linux x64 ONNX binaries and rejects a corrupt shared archive', () => {
    const prepare = workflow('herdr-stories').jobs.prepare!, story = workflow('herdr-stories').jobs.stories!;
    const root = mkdtempSync(join(process.cwd(), '.spider/scratch/shared-build-'));
    const workspace = join(root, 'workspace'), restored = join(root, 'restored'), temp = join(root, 'temp');
    const hc = '.spider/scratch/herdr-ci/hc', binary = 'synthetic core';
    try {
      for (const dir of [workspace, restored, temp, join(root, 'bin')]) mkdirSync(dir, { recursive: true });
      mkdirSync(join(temp, 'compat-intercom'), { recursive: true });
      writeFileSync(join(temp, 'compat-intercom', 'revision'), 'legacy');
      writeFileSync(join(root, 'bin/sha256sum'), `#!/usr/bin/env node
import * as fs from 'node:fs';
import * as crypto from 'node:crypto';
if (process.argv[2] !== '--check') {
  const file = process.argv[2];
  console.log(crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') + '  ' + file);
  process.exit(0);
}
const lines = fs.readFileSync(process.argv[3] || 0, 'utf8').trim().split('\\n');
for (const line of lines) {
  const match = /^([a-f0-9]{64})  (.+)$/.exec(line);
  if (!match || crypto.createHash('sha256').update(fs.readFileSync(match[2])).digest('hex') !== match[1]) { console.error('checksum FAILED'); process.exit(1); }
}
`, { mode: 0o700 });
      for (const file of [hc, '.spider/scratch/herdr-ci/herdr-core', 'dist/index.js',
        'node_modules/onnxruntime-node/bin/napi-v6/linux/x64/onnxruntime_binding.node',
        'node_modules/onnxruntime-node/bin/napi-v6/linux/arm64/onnxruntime_binding.node',
        'node_modules/onnxruntime-node/bin/napi-v6/darwin/arm64/onnxruntime_binding.node',
        'node_modules/onnxruntime-node/bin/napi-v6/win32/x64/onnxruntime_binding.node']) {
        mkdirSync(join(workspace, file, '..'), { recursive: true });
        writeFileSync(join(workspace, file), file.startsWith('.spider/') ? binary : file);
      }
      const config = join(restored, 'packages/herdr/e2e/controls/ci-stories.json');
      mkdirSync(join(config, '..'), { recursive: true });
      writeFileSync(config, JSON.stringify({ binarySha256: createHash('sha256').update(binary).digest('hex') }));
      const env = { ...process.env, PATH: `${join(root, 'bin')}:${process.env.PATH}`, RUNNER_TEMP: temp, GITHUB_WORKSPACE: workspace, SPIDER_HERDR_E2E_HC: join(workspace, hc), GITHUB_OUTPUT: join(root, 'output') };
      const shell = (script: string, cwd: string, extra = {}) => spawnSync('bash', ['-e', '-o', 'pipefail', '-c', script], { cwd, env: { ...env, ...extra }, encoding: 'utf8' });
      const bundle = shell(step(prepare, 'Bundle shared build').run!, workspace);
      expect(bundle.status, bundle.stderr).toBe(0);
      const restore = () => shell(step(story, 'Restore shared build').run!, restored, { GITHUB_WORKSPACE: restored, HC_RELATIVE_PATH: hc, GITHUB_ENV: join(root, 'env') });
      const result = restore();
      expect(result.status, result.stderr).toBe(0);
      const listing = spawnSync('tar', ['-tzf', join(temp, 'herdr-build.tar.gz')], { encoding: 'utf8' }).stdout;
      expect(listing).toContain('node_modules/onnxruntime-node/bin/napi-v6/linux/x64/onnxruntime_binding.node');
      expect(listing).not.toContain('node_modules/onnxruntime-node/bin/napi-v6/linux/arm64/');
      expect(listing).not.toContain('node_modules/onnxruntime-node/bin/napi-v6/darwin/');
      expect(listing).not.toContain('node_modules/onnxruntime-node/bin/napi-v6/win32/');
      expect(listing).not.toContain('compat-intercom/');
      expect(step(prepare, 'Upload shared build').with?.path).toContain('herdr-build.sha256');
      writeFileSync(join(temp, 'herdr-build.tar.gz'), 'corrupt');
      const rejected = restore();
      expect(rejected.status).not.toBe(0);
      expect(rejected.stdout + rejected.stderr).toMatch(/FAILED|checksum/i);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('transfers the compatibility package only to stories that need it', () => {
    const prepare = workflow('herdr-stories').jobs.prepare!, story = workflow('herdr-stories').jobs.stories!;
    const bundle = step(prepare, 'Bundle compatibility build');
    const upload = step(prepare, 'Upload compatibility build');
    const download = step(story, 'Download compatibility build');
    const restore = step(story, 'Restore compatibility build');
    expect(bundle).toBeDefined();
    expect(upload).toMatchObject({ if: "steps.selection.outputs.legacy != ''", uses: 'actions/upload-artifact@v4' });
    expect(download).toMatchObject({ if: 'matrix.legacy', uses: 'actions/download-artifact@v4' });
    expect(restore.if).toBe('matrix.legacy');
    expect(upload.with?.name).toBe('herdr-compat-intercom');
    expect(download.with?.name).toBe(upload.with?.name);
    const root = mkdtempSync(join(process.cwd(), '.spider/scratch/compat-build-'));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const temp = join(root, 'temp'), workspace = join(root, 'workspace');
    const compat = join(temp, 'compat-intercom');
    mkdirSync(join(compat, 'package'), { recursive: true });
    mkdirSync(join(compat, 'node_modules', 'sample'), { recursive: true });
    mkdirSync(workspace);
    writeFileSync(join(compat, 'package', 'package.json'), '{}');
    symlinkSync(join(root, 'build-machine-node-modules'), join(compat, 'package', 'node_modules'));
    writeFileSync(join(compat, 'node_modules', 'sample', 'index.js'), 'legacy dependency');
    writeFileSync(join(compat, 'revision'), 'pinned revision\n');
    const env = { ...process.env, RUNNER_TEMP: temp, GITHUB_WORKSPACE: workspace };
    const shell = (script: string) => spawnSync('bash', ['-e', '-o', 'pipefail', '-c', script], { cwd: workspace, env, encoding: 'utf8' });
    const packed = shell(bundle.run!);
    expect(packed.status, packed.stderr).toBe(0);
    const unpacked = shell(restore.run!);
    expect(unpacked.status, unpacked.stderr).toBe(0);
    const staged = join(workspace, '.spider/scratch/compat-intercom');
    expect(readFileSync(join(staged, 'revision'), 'utf8')).toBe('pinned revision\n');
    expect(readFileSync(join(staged, 'package/node_modules/sample/index.js'), 'utf8')).toBe('legacy dependency');
    const copied = join(workspace, 'installed-package');
    cpSync(join(staged, 'package'), copied, { recursive: true, verbatimSymlinks: true });
    expect(readFileSync(join(copied, 'node_modules/sample/index.js'), 'utf8')).toBe('legacy dependency');
    writeFileSync(join(temp, 'compat-intercom.tar.gz'), 'corrupt');
    const rejected = shell(restore.run!);
    expect(rejected.status).not.toBe(0);
    expect(rejected.stdout + rejected.stderr).toMatch(/FAILED|checksum/i);
  });

  it('uses the story job ID when the matrix is not available', () => {
    expect(workflow('herdr-stories').jobs.stories!.name).toBeUndefined();
  });

  it('shares one build and bounds each matrix group', () => {
    const definition = workflow('herdr-stories'), prepare = definition.jobs.prepare!, story = definition.jobs.stories!;
    expect(definition.on).not.toHaveProperty('pull_request');
    expect(definition.on).toHaveProperty('workflow_call');
    expect(definition.on.workflow_call).toMatchObject({ inputs: { stories: { type: 'string', required: false, default: '' } } });
    expect(definition.on).toHaveProperty('workflow_dispatch');
    expect(prepare.outputs?.matrix).toBe('${{ steps.selection.outputs.matrix }}');
    expect(step(prepare, 'Select stories').run).toContain('ci-matrix.mjs');
    expect(step(prepare, 'Install and build').run).toContain('npm ci');
    expect(step(prepare, 'Install the pinned Linux core').run).toContain('sha256sum --check');
    expect(step(prepare, 'Upload shared build').uses).toBe('actions/upload-artifact@v4');
    expect(story.needs).toBe('prepare');
    expect(story.strategy?.matrix).toBe('${{ fromJSON(needs.prepare.outputs.matrix) }}');
    expect(story.strategy?.['fail-fast']).toBe(false);
    expect(story['timeout-minutes']).toBe('${{ matrix.timeout }}');
    expect(step(story, 'Download shared build').uses).toBe('actions/download-artifact@v4');
    expect(story.steps.some(item => item.run?.includes('npm ci'))).toBe(false);
    const run = step(story, 'Run headless stories');
    expect(run.env?.STORIES).toBe('${{ matrix.stories }}');
    expect(run['timeout-minutes']).toBe('${{ matrix.timeout }}');
    expect(run.run).toBe('node packages/herdr/e2e/controls/ci-story-group.mjs');
    const clock = step(story, 'Record story job start');
    expect(story.steps.indexOf(clock)).toBe(0);
    expect(clock.run).toContain('JOB_STARTED_AT');
    const summary = step(story, 'Summarize headless stories');
    expect(summary.if).toBe('${{ !cancelled() }}');
    expect(summary.run).toContain('ci-story-uploads.mjs --summary');
    expect(summary.run).not.toContain('${{');
    const plan = step(story, 'Plan per-story artifact uploads');
    const publish = step(story, 'Upload headless story artifacts');
    expect(story.steps.indexOf(plan)).toBeGreaterThan(story.steps.indexOf(run));
    expect(story.steps.indexOf(publish)).toBeGreaterThan(story.steps.indexOf(plan));
    expect(plan.if).toBe("${{ !cancelled() && steps.checkout.outcome == 'success' }}");
    expect(plan.env).toEqual({ STORIES: '${{ matrix.stories }}', STORY_OUTCOME: '${{ steps.headless_story.outcome }}', JOB_STATUS: '${{ job.status }}' });
    expect(publish.if).toBe("${{ !cancelled() && steps.story_uploads.outputs.ready == 'true' }}");
    expect(publish.uses).toBe('./.spider/scratch/herdr-ci/uploads');
  });
});

describe('PR roaming story gate', () => {
  // preparePi loads the packaged extension, provider, observer and launcher in the intercom stories.
  // The closure includes both current and compatibility stories so the trigger stays unchanged.
  // It does not follow packed.root: that would put nearly every PR in scope. General extension
  // breakage is caught by the unit tests and main's default stories. The non-import inputs below
  // cover the packaged roaming build, story runner and gate itself.
  const starts = [
    'packages/herdr/e2e/scenarios/roam-relays.test.ts',
    'packages/herdr/e2e/scenarios/roam-v0-intercom.test.ts',
    'packages/herdr/e2e/scenarios/roam-intercom-link.test.ts',
    'packages/herdr/e2e/fixtures/roam-intercom-poll-hook.mjs',
    'packages/herdr/e2e/fixtures/roam-intercom-timing.mjs',
    'packages/herdr/e2e/fixtures/roam-v0-ack.mjs',
    'packages/herdr/e2e/fixtures/scripted-provider.ts',
    'packages/herdr/e2e/fixtures/pi-observer.ts',
    'packages/herdr/e2e/fixtures/pi-launch.mjs',
  ];
  // Inputs the stories depend on without importing them. Every other gate pattern must match a file in the
  // runtime import closure, so a pattern can't outlive the code it covered.
  const nonImportInputs = [
    'packages/host/src/roam/**',
    'scripts/roam-entries.json',
    'scripts/build-roam.mjs',
    'scripts/check-package-files.cjs',
    'scripts/check-roam-bundle.mjs',
    'scripts/herdr-e2e.mjs',
    'packages/herdr/e2e/scenarios/runner-contract.test.ts',
    'packages/herdr/e2e/controls/ci-contract.test.ts',
    'packages/herdr/e2e/controls/ci-matrix.mjs',
    'scripts/roam-story-gate.mjs',
    'packages/herdr/e2e/controls/roam-story-gate.json',
    '.github/workflows/herdr-stories.yml',
  ];
  const gatePatterns = (): string[] => JSON.parse(readFileSync(join(process.cwd(), 'packages/herdr/e2e/controls/roam-story-gate.json'), 'utf8')) as string[];

  /** Files the roaming stories run: imports, re-exports, and literal dynamic imports, minus erased type-only edges. */
  function runtimeClosure(): string[] {
    const root = process.cwd();
    const configPath = join(root, 'packages/herdr/e2e/tsconfig.json');
    const config = ts.readConfigFile(configPath, ts.sys.readFile);
    if (config.error) throw new Error(ts.flattenDiagnosticMessageText(config.error.messageText, '\n'));
    const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, join(root, 'packages/herdr/e2e'));
    if (parsed.errors.length) throw new Error(ts.formatDiagnostics(parsed.errors, {
      getCurrentDirectory: () => root, getCanonicalFileName: file => file, getNewLine: () => '\n',
    }));
    const pending = starts.map(file => resolve(root, file));
    const reached = new Set<string>(), rawFiles = new Set<string>();
    while (pending.length) {
      const file = pending.pop()!;
      if (reached.has(file)) continue;
      if (!existsSync(file)) throw new Error(`Roaming story closure file not found: ${relative(root, file)}`);
      reached.add(file);
      const sourceFile = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
      const visit = (node: ts.Node): void => {
        let specifier: string | undefined;
        if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
          // `import type` and `export type` are erased. Imports with type-only elements
          // (`{ type A, B }` or `{ type A }`) count as runtime: the safe over-approximation.
          const typeOnly = ts.isImportDeclaration(node) ? Boolean(node.importClause?.isTypeOnly) : node.isTypeOnly;
          if (!typeOnly) specifier = node.moduleSpecifier.text;
        } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword && node.arguments.length > 0 && ts.isStringLiteral(node.arguments[0]!)) {
          specifier = node.arguments[0]!.text;
        }
        // `import("x").T` type nodes are erased too, so ImportTypeNode adds no edge.
        if (specifier?.startsWith('.') || specifier?.startsWith('@spider/')) {
          // Vite includes the raw file contents without running its imports.
          if (specifier.startsWith('.') && specifier.endsWith('?raw')) {
            const raw = resolve(file, '..', specifier.slice(0, -4));
            if (!existsSync(raw)) throw new Error(`Missing raw file ${specifier} in ${relative(root, file)}`);
            rawFiles.add(raw);
            return;
          }
          const direct = specifier.startsWith('.') ? resolve(file, '..', specifier) : undefined;
          const resolved = direct && ts.sys.fileExists(direct) ? direct : ts.resolveModuleName(specifier, file, parsed.options, ts.sys).resolvedModule?.resolvedFileName;
          if (!resolved) throw new Error(`Cannot resolve ${specifier} imported by ${relative(root, file)}`);
          // TypeScript prefers declarations, while Vitest loads the adjacent JavaScript source.
          const runtime = resolved.replace(/\.d\.(ts|mts|cts)$/, (_, ext: string) => `.${ext === 'ts' ? 'js' : ext === 'mts' ? 'mjs' : 'cjs'}`);
          if (runtime !== resolved && !ts.sys.fileExists(runtime)) {
            throw new Error(`Cannot resolve runtime source for ${specifier} imported by ${relative(root, file)}`);
          }
          pending.push(resolve(runtime));
        }
        ts.forEachChild(node, visit);
      };
      visit(sourceFile);
    }
    return [...new Set([...reached, ...rawFiles])].map(file => relative(root, file)).sort();
  }

  it('covers the roaming story runtime import closure', () => {
    const reached = runtimeClosure(), patterns = gatePatterns();
    const uncovered = reached.filter(file => !patterns.some(pattern => matchesGlob(file, pattern)));
    expect(uncovered, `Roaming story files missing from the gate (${reached.length} reached)`).toEqual([]);
  });

  it('lists only closure patterns and declared non-import inputs', () => {
    const reached = runtimeClosure(), patterns = gatePatterns();
    expect(nonImportInputs.filter(pattern => !patterns.includes(pattern)), 'declared inputs missing from the gate').toEqual([]);
    const stale = patterns.filter(pattern => !nonImportInputs.includes(pattern) && !reached.some(file => matchesGlob(file, pattern)));
    expect(stale, 'gate patterns that match no roaming story runtime file').toEqual([]);
  });

  // Literal paths are their own examples. Globs need real files as examples.
  const exampleFiles = new Map<string, string[]>([
    ['packages/roam/**', ['packages/roam/src/intercom-delivery.ts']],
    ['packages/intercom/**', ['packages/intercom/src/project-agent.ts']],
    ['packages/host/src/roam/**', ['packages/host/src/roam/move-runtime.ts']],
    ['packages/db-core/src/**', ['packages/db-core/src/schema.ts']],
    ['packages/herdr/src/client/**', ['packages/herdr/src/client/cli-transport.ts']],
    ['packages/herdr/src/jobs/**', ['packages/herdr/src/jobs/identity.ts']],
    ['packages/herdr/src/sessions/**', ['packages/herdr/src/sessions/lease.ts']],
    ['packages/herdr/e2e/harness/**', ['packages/herdr/e2e/harness/native-run.ts']],
  ]);
  const examplesFor = (pattern: string): string[] => exampleFiles.get(pattern)
    ?? (existsSync(join(process.cwd(), pattern)) ? [pattern] : []);

  it('has real, matching examples for every gate pattern and no stale examples', () => {
    const patterns = gatePatterns();
    for (const pattern of patterns) {
      const files = examplesFor(pattern);
      expect(files.length, `Missing example for ${pattern}: add an existing matching file to the exampleFiles map in ci-contract.test.ts`).toBeGreaterThan(0);
      for (const file of files) {
        expect(existsSync(join(process.cwd(), file)), `Example file does not exist for ${pattern}: ${file}`).toBe(true);
        expect(statSync(join(process.cwd(), file)).isFile(), `Example is not a file for ${pattern}: ${file}`).toBe(true);
        expect(matchesGlob(file, pattern), `Example file does not match ${pattern}: ${file}`).toBe(true);
      }
    }
    for (const pattern of exampleFiles.keys()) {
      expect(patterns, `Stale example in the exampleFiles map for ${pattern}`).toContain(pattern);
    }
  });

  // Exercise top-level and nested synthetic paths for every recursive glob.
  const syntheticExamples = (patterns: string[]): string[] => patterns
    .filter(pattern => pattern.endsWith('/**'))
    .flatMap(pattern => ['top.ts', 'src/relay/index.ts', 'src/broker/client.ts', 'nested/control.ts', 'nested/transport.ts']
      .map(suffix => `${pattern.slice(0, -2)}${suffix}`));
  const gate = join(process.cwd(), 'scripts/roam-story-gate.mjs');
  const scratch = tmpdir();

  it('selects every listed path and rejects unrelated changes', () => {
    const root = mkdtempSync(join(scratch, 'roam-gate-paths-'));
    try {
      gitAt(root, 'init', '-qb', 'main');
      writeFileSync(join(root, 'initial.txt'), 'initial');
      gitAt(root, 'add', '--', 'initial.txt');
      gitAt(root, 'commit', '-qm', 'Initial');
      const base = gitAt(root, 'rev-parse', 'HEAD');
      const changed = (...files: string[]): ReturnType<typeof spawnSync> => {
        gitAt(root, 'checkout', '-q', '--detach', base);
        for (const file of files) {
          mkdirSync(join(root, file, '..'), { recursive: true });
          writeFileSync(join(root, file), 'changed');
        }
        gitAt(root, 'add', '--', ...files);
        gitAt(root, 'commit', '-qm', 'Topic change');
        const topic = gitAt(root, 'rev-parse', 'HEAD');
        const merge = gitAt(root, 'commit-tree', `${topic}^{tree}`, '-p', base, '-p', topic, '-m', 'Tested merge');
        gitAt(root, 'checkout', '-q', '--detach', merge);
        return spawnSync(process.execPath, [gate], { cwd: root, encoding: 'utf8' });
      };
      const patterns = gatePatterns();
      for (const file of [...patterns.flatMap(examplesFor), ...syntheticExamples(patterns)]) {
        const result = changed(file);
        expect(result.status, `${file}: ${result.stderr}`).toBe(0);
        expect(result.stdout, file).toBe('true\n');
      }
      for (const file of ['docs/guide.md', 'packages/todo/src/index.ts', 'packages/roamish/src/index.ts',
        'packages/host/src/roamer/control.ts', 'packages/herdr/e2e/controls/unrelated.test.ts',
        // Reached only through erased type imports or through packed.root, which the gate doesn't follow.
        'packages/ui/src/components/card.ts', 'packages/memory/src/store.ts', 'packages/context/src/index.ts',
        'packages/models/src/index.ts', 'packages/herdr/src/index.ts']) {
        const result = changed(file);
        expect(result.status, `${file}: ${result.stderr}`).toBe(0);
        expect(result.stdout, file).toBe('false\n');
      }
      for (const files of [['docs/guide.md', 'packages/roam/src/mixed.ts'], ['packages/roam/src/mixed.ts', 'zz/notes.md']]) {
        const result = changed(...files);
        expect(result.status, String(result.stderr)).toBe(0);
        expect(result.stdout).toBe('true\n');
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('compares the tested merge with its first parent and includes deletions', () => {
    const root = mkdtempSync(join(scratch, 'roam-gate-base-'));
    const put = (file: string): void => {
      mkdirSync(join(root, file, '..'), { recursive: true });
      writeFileSync(join(root, file), file);
      gitAt(root, 'add', '--', file);
    };
    const commit = (): string => { gitAt(root, 'commit', '-qm', 'Fixture change'); return gitAt(root, 'rev-parse', 'HEAD'); };
    const run = () => spawnSync(process.execPath, [gate], { cwd: root, encoding: 'utf8' });
    try {
      gitAt(root, 'init', '-qb', 'main');
      put('initial.txt'); put('packages/roam/src/deleted.ts');
      const opened = commit();
      gitAt(root, 'checkout', '-qb', 'topic');
      put('docs/topic.md'); commit();
      gitAt(root, 'checkout', '-q', 'main');
      put('packages/roam/src/base-only.ts');
      const firstParent = commit();
      gitAt(root, 'checkout', '-qb', 'tested');
      gitAt(root, 'merge', '--no-ff', '-qm', 'Tested merge', 'topic');
      gitAt(root, 'checkout', '-q', 'main');
      put('packages/roam/src/later-base-only.ts');
      const laterBase = commit();
      gitAt(root, 'update-ref', 'refs/remotes/origin/main', laterBase);
      gitAt(root, 'checkout', '-q', 'tested');
      const unchanged = run();
      expect(unchanged.status, unchanged.stderr).toBe(0);
      expect(unchanged.stdout).toBe('false\n');

      gitAt(root, 'checkout', '-qb', 'deletion', firstParent);
      gitAt(root, 'rm', '-q', '--', 'packages/roam/src/deleted.ts');
      commit();
      gitAt(root, 'checkout', '-q', 'tested');
      gitAt(root, 'merge', '--no-ff', '-qm', 'Tested deletion', 'deletion');
      const deleted = run();
      expect(deleted.status, deleted.stderr).toBe(0);
      expect(deleted.stdout).toBe('true\n');

      gitAt(root, 'checkout', '-q', '--detach', opened);
      const missingParent = run();
      expect(missingParent.status).not.toBe(0);
      expect(missingParent.stdout).not.toBe('false\n');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('runs only R24 when selected and exposes the gate result', () => {
    const pr = workflow('pr'), select = pr.jobs.select!, story = pr.jobs['roam-story']!;
    expect(select.outputs?.roam_story).toBe('${{ steps.roam-story.outputs.needed }}');
    const gateStep = step(select, 'Select roam story');
    expect(gateStep.id).toBe('roam-story');
    expect(story).toMatchObject({ name: 'roam story R24', needs: 'select',
      if: "needs.select.outputs.roam_story == 'true'", uses: './.github/workflows/herdr-stories.yml', with: { stories: 'R24' } });
    expect(story.name).not.toContain('${{');

    const root = mkdtempSync(join(scratch, 'roam-gate-step-'));
    try {
      mkdirSync(join(root, 'bin'));
      writeFileSync(join(root, 'bin/node'), '#!/bin/sh\nprintf "%s\\n" "$*" > "$CAPTURE"\n[ "$NODE_EXIT" = 0 ] || exit "$NODE_EXIT"\nprintf "%s\\n" "$GATE_VALUE"\n', { mode: 0o700 });
      const output = join(root, 'output'), capture = join(root, 'capture');
      const run = (value: string, exit = '0') => {
        writeFileSync(output, '');
        return spawnSync('bash', ['-e', '-o', 'pipefail', '-c', gateStep.run!], { cwd: root, encoding: 'utf8',
          env: { ...process.env, PATH: `${join(root, 'bin')}:${process.env.PATH}`, GITHUB_OUTPUT: output, CAPTURE: capture, GATE_VALUE: value, NODE_EXIT: exit } });
      };
      for (const value of ['true', 'false']) {
        const result = run(value);
        expect(result.status, result.stderr).toBe(0);
        expect(readFileSync(capture, 'utf8')).toBe('scripts/roam-story-gate.mjs\n');
        expect(readFileSync(output, 'utf8')).toBe(`needed=${value}\n`);
      }
      expect(run('', '17').status).toBe(17);
      expect(readFileSync(output, 'utf8')).toBe('');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('requires the story to pass when selected and to be skipped otherwise', () => {
    const checks = workflow('pr').jobs.checks!;
    const script = checks.steps[0]!.run!;
    const run = (value: string, storyResult: string, override?: string, result = 'success') => {
      const needs: Record<string, { result: string; outputs?: Record<string, string> }> = {
        compile: { result: 'success' }, select: { result: 'success', outputs: { roam_story: value } },
        tests: { result: 'success' }, 'roam-story': { result: storyResult }, 'deploy-manager': { result: 'success' },
      };
      if (override) needs[override]!.result = result;
      return spawnSync('bash', ['-e', '-o', 'pipefail', '-c', script],
        { env: { ...process.env, NEEDS_JSON: JSON.stringify(needs) }, encoding: 'utf8' }).status;
    };
    for (const flag of ['true', 'false']) for (const result of ['success', 'failure', 'cancelled', 'skipped']) {
      const expected = flag === 'true' ? result === 'success' : result === 'skipped';
      expect(run(flag, result), `${flag}/${result}`).toBe(expected ? 0 : 1);
    }
    for (const job of ['compile', 'select', 'tests', 'deploy-manager']) for (const result of ['failure', 'cancelled', 'skipped']) {
      expect(run('true', 'success', job, result), `${job}/${result}`).not.toBe(0);
    }
    for (const invalid of ['', 'other']) expect(run(invalid, 'skipped')).not.toBe(0);
  });
});

describe('CI acceptance contract', () => {
  it('builds before the Herdr harness, runs the packed subset next and keeps failure artifacts in the same job', () => {
    for (const name of ['ci', 'release']) {
      const selected = workflow(name);
      if (name === 'release') expect(selected.jobs.verify!.uses).toBe('./.github/workflows/ci.yml');
      const jobs = name === 'release' ? workflow('ci').jobs : selected.jobs;
      const job = jobs['herdr-acceptance']!;
      const install = job.steps.findIndex(item => item.name === 'Install');
      const utilities = job.steps.findIndex(item => item.name === harnessStep);
      const subset = job.steps.findIndex(item => item.name === 'Herdr packed acceptance (no hc, app or SSH)');
      const artifacts = job.steps.findIndex(item => item.name === 'Herdr acceptance failure artifacts');
      expect(install).toBeGreaterThan(-1); expect(utilities).toBeGreaterThan(install); expect(subset).toBeGreaterThan(utilities); expect(artifacts).toBeGreaterThan(subset);
      expect(step(job, 'Install').run).toBe('npm ci'); // prepare builds the checkout.
      const checks = jobs.compile!;
      const typecheck = step(checks, 'Herdr acceptance typecheck');
      expect(typecheck.run).toContain('npm run typecheck:herdr:e2e');
      expect(checks.steps.findIndex(item => item.name === 'Install')).toBeLessThan(checks.steps.indexOf(typecheck));
      const command = harnessCommand(job.steps[utilities]!.run!);
      expectWholeHarnessRun(command);
      expectCoreInstallBefore(job, job.steps[utilities]!);
      expect(job.steps.indexOf(step(job, 'Remove runner runtime directory'))).toBeLessThan(utilities);
      expect(job.steps[subset]!.run).toContain('npm run test:herdr:e2e:ci -- --built');
      expect(job.steps[subset]!.run).not.toContain('SPIDER_HERDR_E2E_HC');
      expect(job.steps[artifacts]!.if).toBe('failure()');
      expect(job.steps[artifacts]!.uses).toBe('actions/upload-artifact@v4');
    }
  });

  it.each([['ci', 'herdr-acceptance'], ['pr', 'compile'], ['test-files', 'root'], ['test-files', 'herdr']])(
    'keeps the core out of GITHUB_ENV in %s/%s', (name, id) => {
      for (const item of workflow(name).jobs[id]!.steps) {
        const run = item.run ?? '';
        expect(run.includes('GITHUB_ENV') && run.includes('SPIDER_HERDR_E2E_HC'), item.name).toBe(false);
      }
    },
  );

  it('keeps the installer out of GITHUB_ENV', () => {
    expect(readFileSync(join(process.cwd(), 'scripts/ci/install-herdr-core.sh'), 'utf8')).not.toContain('GITHUB_ENV');
  });

  it('requires every full CI job except the audit to pass', () => {
    const ci = workflow('ci'), checks = ci.jobs.checks!;
    const required = ['chrome', 'compile', 'deploy-manager', 'herdr-acceptance', 'stories', 'test'];
    expect(checks.name).toBe('typecheck · test · build');
    expect([...(checks.needs as string[])].sort()).toEqual(required);
    expect(checks.if).toBe('${{ always() && !inputs.package_only }}');
    const gate = step(checks, 'Require full CI jobs to pass');
    const run = (needs: unknown) => spawnSync('bash', ['-c', gate.run!], { env: { ...process.env, NEEDS_JSON: JSON.stringify(needs) } }).status;
    const main = Object.fromEntries(required.map(id => [id, { result: 'success' }]));
    expect(run(main)).toBe(0);
    for (const id of required) for (const result of ['failure', 'cancelled', 'skipped']) {
      expect(run({ ...main, [id]: { result } })).not.toBe(0);
    }
  });

  it('keeps full pushes, dispatches and reusable calls on the same path', () => {
    const ci = workflow('ci');
    expect(Object.keys(ci.on).sort()).toEqual(['push', 'workflow_call', 'workflow_dispatch']);
    expect(ci.on.workflow_dispatch).toEqual({ inputs: { force_full: {
      description: 'Run full CI on this ref; the force_full value is ignored',
      type: 'string',
      required: false,
      default: 'true',
    } } });
    expect(ci.on.push).toEqual({ branches: ['main'] });
    expect(ci.jobs.chrome!.strategy!.matrix.include).toHaveLength(2);
    expect(ci.jobs.stories!.uses).toBe('./.github/workflows/herdr-stories.yml');
    expect(ci.jobs.audit!.name).toBe('selection audit');
    expect(ci.jobs.audit!.needs).toEqual(['test']);
    for (const [id, job] of Object.entries(ci.jobs)) {
      if (id === 'compile') expect(job.if, id).toBeUndefined();
      else expect(job.if, id).toContain('!inputs.package_only');
      const checkout = (job.steps ?? []).find(item => item.uses === 'actions/checkout@v4');
      expect(checkout?.with?.ref).toBeUndefined(); // Dispatch checkout must keep the requested ref.
    }
  });

  it('runs five PR test groups from a shared selection and requires the selected jobs to pass', () => {
    const pr = workflow('pr');
    expect(pr.on).toEqual({ pull_request: { branches: ['main'] } });
    expect(Object.keys(pr.jobs).sort()).toEqual(['checks', 'compile', 'deploy-manager', 'roam-story', 'select', 'tests']);
    expect(pr.jobs.compile!.name).toBe('compile');
    const oldPath = step(pr.jobs.compile!, 'Check old-path test inventory');
    expect(oldPath?.run ?? '').toContain('scripts/selection/run-root-shard.mjs');
    expect(oldPath.if).toBeUndefined();
    expect(pr.jobs.compile!.if).toBeUndefined();
    expect(step(pr.jobs.compile!, 'Herdr acceptance typecheck')?.run ?? '').toContain('npm run typecheck:herdr:e2e');
    const compile = pr.jobs.compile!;
    const confidence = step(compile, harnessStep);
    const removal = step(compile, 'Remove runner runtime directory');
    expect(compile.steps.indexOf(confidence)).toBeGreaterThan(compile.steps.findIndex(item => item.name === 'Install'));
    expect(removal.run).toContain('"/run/user/$(id -u)"');
    expect(compile.steps.indexOf(removal)).toBeLessThan(compile.steps.indexOf(confidence));
    expectWholeHarnessRun(harnessCommand(confidence.run!));
    expectCoreInstallBefore(compile, confidence);
    // Pull requests run exactly what main's push run runs.
    expect(harnessCommand(confidence.run!)).toBe(harnessCommand(step(workflow('ci').jobs['herdr-acceptance']!, harnessStep).run!));
    expect(pr.jobs.tests!.strategy!.matrix.group).toEqual([1, 2, 3, 4, 5]);
    expect(pr.jobs.tests!.name).toBeUndefined();
    expect(pr.jobs.tests!.if).toBeUndefined();
    expect(pr.jobs.tests!.needs).toEqual(['select']);
    expect(pr.jobs.checks!.name).toBe('typecheck · test · build');
    expect(pr.jobs.checks!.needs).toEqual(['compile', 'select', 'tests', 'roam-story', 'deploy-manager']);
    expect(pr.jobs.checks!.if).toBe('always()');
    expect(pr.jobs.checks!.steps).toHaveLength(1);
    expect(pr.jobs.checks!.steps[0]!.uses).toBeUndefined();
    for (const job of Object.values(pr.jobs)) for (const item of job.steps ?? []) {
      expect(item.run ?? '').not.toMatch(/npm run (?:-s )?(?:test:e2e|test:herdr:e2e:ci)/);
      if (item.name !== harnessStep) expect(item.run ?? '').not.toContain('--config packages/herdr/e2e/vitest.config.ts');
    }
  });

  it('runs named files on their CI runners and gives only Herdr the pinned core', () => {
    const jobs = workflow('test-files').jobs;
    const root = jobs.root!, herdr = jobs.herdr!;
    const rootRun = step(root, 'Run test files'), herdrRun = step(herdr, 'Run test files');
    expect(root['runs-on']).toBe(workflow('ci').jobs.test!['runs-on']);
    expect(herdr['runs-on']).toBe(workflow('ci').jobs['herdr-acceptance']!['runs-on']);
    expect(herdr.if).toBe("contains(inputs.files, 'packages/herdr/e2e/')");
    expectCoreInstallBefore(herdr, herdrRun);
    expect(root.steps.some(item => item.name === 'Install the pinned Linux core')).toBe(false);
    expect(rootRun.run).not.toContain('SPIDER_HERDR_E2E_HC=');
    expect(rootRun.run).toContain('-u SPIDER_HERDR_E2E_HC');
    expect(herdrRun.run).toContain(` ${coreAssignment} node `);
    expect(rootRun.run).toContain("workers=$(node --input-type=module -e \"import { prWorkers } from './scripts/selection/manifest.mjs'; console.log(prWorkers)\")");
    expect(rootRun.run).toContain('--maxWorkers="$workers"');
    for (const job of [root, herdr]) {
      expect(step(job, 'Check inputs').run).toBe('bash scripts/ci/test-files-inputs.sh');
      expect(step(job, 'Install SQLite CLI').run).toMatch(/^command -v sqlite3 \|\|/);
    }
    const afterCheck = root.steps.slice(root.steps.indexOf(step(root, 'Check inputs')) + 1);
    const legacy = step(root, 'Set up Node 22.23.4 for the shipped bootstrap');
    expect(legacy.if).toBe("steps.inputs.outputs.root == 'true' && contains(inputs.files, 'packages/roam/src/__tests__/provision-legacy-inventory.test.ts')");
    for (const item of afterCheck.filter(item => item !== legacy)) expect(item.if).toBe("steps.inputs.outputs.root == 'true'");
  });

  it('validates all named files before choosing either runner', () => {
    const scratch = join(process.cwd(), '.spider/scratch');
    mkdirSync(scratch, { recursive: true });
    const dir = mkdtempSync(join(scratch, 'test-files-inputs-'));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    for (const file of ['packages/example/a.test.ts', 'packages/herdr/e2e/a.test.ts']) {
      mkdirSync(join(dir, file, '..'), { recursive: true });
      writeFileSync(join(dir, file), '');
    }
    const output = join(dir, 'output');
    const check = (files: string, repeat = '1') => {
      writeFileSync(output, '');
      const result = spawnSync('bash', [resolve('scripts/ci/test-files-inputs.sh')], {
        cwd: dir, env: { ...process.env, FILES: files, REPEAT: repeat, GITHUB_OUTPUT: output }, encoding: 'utf8',
      });
      return { result, output: readFileSync(output, 'utf8') };
    };
    const root = 'packages/example/a.test.ts', herdr = 'packages/herdr/e2e/a.test.ts';
    for (const [files, outputValue] of [[root, 'true'], [herdr, 'false'], [`${root} ${herdr}`, 'true']]) {
      const actual = check(files!);
      expect(actual.result.status, actual.result.stderr).toBe(0);
      expect(actual.output).toBe(`root=${outputValue}\n`);
    }
    for (const [files, repeat] of [['', '1'], [root, '6'], ['packages/example/a.ts', '1'],
      ['packages/example/../a.test.ts', '1'], ['packages/example/missing.test.ts', '1'], [`${herdr} missing`, '1']]) {
      expect(check(files!, repeat).result.status, `${files} ${repeat}`).not.toBe(0);
    }
  });

  it('runs the named-input sweep on main pushes and for PR selection or policy changes', () => {
    const main = step(workflow('ci').jobs.compile!, 'Check named test inputs');
    expect(main?.run).toBe('node scripts/selection/sweep.mjs');
    expect(main.if).toBe("github.event_name == 'push' && github.ref == 'refs/heads/main'");
    const compile = workflow('pr').jobs.compile!;
    const pr = step(compile, 'Check named test inputs');
    expect(compile.steps.find(item => item.uses === 'actions/checkout@v4')?.with).toMatchObject({
      ref: '${{ github.sha }}', 'fetch-depth': 0, 'persist-credentials': false,
    });

    const scratch = join(process.cwd(), '.spider/scratch');
    mkdirSync(scratch, { recursive: true });
    const root = mkdtempSync(join(scratch, 'sweep-contract-'));
    try {
      mkdirSync(join(root, 'scripts/selection'), { recursive: true });
      writeFileSync(join(root, 'scripts/selection/sweep.mjs'), 'console.log("ran named-input sweep"); process.exitCode = Number(process.env.SWEEP_EXIT);');
      gitAt(root, 'init', '-q');
      const commit = (): string => {
        gitAt(root, 'add', '--', '.');
        gitAt(root, 'commit', '-qm', 'Fixture change');
        return gitAt(root, 'rev-parse', 'HEAD');
      };
      const run = (base: string, exit = '0') => {
        const head = gitAt(root, 'rev-parse', 'HEAD');
        const merge = gitAt(root, 'commit-tree', `${head}^{tree}`, '-p', base, '-p', head, '-m', 'Tested merge');
        gitAt(root, 'checkout', '-q', '--detach', merge);
        try {
          return spawnSync('bash', ['-e', '-o', 'pipefail', '-c', pr.run!], {
            cwd: root, env: { ...process.env, BASE_SHA: base, SWEEP_EXIT: exit }, encoding: 'utf8',
          });
        } finally { gitAt(root, 'checkout', '-q', '--detach', head); }
      };
      const initial = commit();
      writeFileSync(join(root, 'unrelated.txt'), 'unrelated');
      const product = commit();
      const unneeded = run(initial);
      expect(unneeded.status, unneeded.stderr).toBe(0);
      expect(unneeded.stdout).not.toContain('ran named-input sweep');
      writeFileSync(join(root, 'scripts/test-resources.json'), '{}');
      const policy = commit();
      expect(run(product).stdout).toContain('ran named-input sweep');
      expect(run(product, '17').status).toBe(17);
      writeFileSync(join(root, 'scripts/selection/select.mjs'), 'export {};');
      commit();
      const selection = run(policy);
      expect(selection.status, selection.stderr).toBe(0);
      expect(selection.stdout).toContain('ran named-input sweep');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('selects and tests the event merge commit without using the stale event base SHA', () => {
    const pr = workflow('pr');
    for (const job of [pr.jobs.select!, pr.jobs.tests!]) {
      const checkout = job.steps.find(item => item.uses === 'actions/checkout@v4');
      expect(checkout?.with).toMatchObject({ ref: '${{ github.sha }}', 'fetch-depth': 0, 'persist-credentials': false });
    }
    expect(source('pr')).not.toContain('github.event.pull_request.base.sha');
  });

  it('loads the selector from the tested merge first parent or runs the full inventory when it is absent', () => {
    const select = step(workflow('pr').jobs.select!, 'Select affected tests');

    const scratch = join(process.cwd(), '.spider/scratch');
    mkdirSync(scratch, { recursive: true });
    const directory = mkdtempSync(join(scratch, 'base-selector-contract-'));
    const root = join(directory, 'head'), temp = join(directory, 'runner');
    mkdirSync(temp, { recursive: true });
    const output = join(root, '.spider/scratch/test-results/test-selection.json');
    const firstTest = 'packages/example/src/a.test.ts', newTest = 'packages/example/src/b.test.ts';
    const write = (file: string, text: string): void => {
      mkdirSync(join(root, file, '..'), { recursive: true });
      writeFileSync(join(root, file), text);
    };
    try {
      write('scripts/test-shards.ts', readFileSync(join(process.cwd(), 'scripts/test-shards.ts'), 'utf8'));
      write('scripts/test-durations.json', JSON.stringify({ [firstTest]: 120 }));
      write(firstTest, 'export {};');
      gitAt(root, 'init', '-q');
      const commit = (): string => {
        gitAt(root, 'add', '--', 'scripts', 'packages');
        gitAt(root, 'commit', '-qm', 'Fixture change');
        return gitAt(root, 'rev-parse', 'HEAD');
      };
      const legacy = commit();
      gitAt(root, 'checkout', '-qb', 'base');
      write('packages/example/only-in-base.txt', 'Changed on the base branch');
      write('scripts/test-resources.json', '{"label":"base policy"}');
      write('scripts/roam-entries.json', '{"label":"base entries"}');
      write('scripts/selection/sidecar.mjs', 'export const marker = "base selector";');
      write('scripts/selection/select.mjs', `
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { marker } from './sidecar.mjs';
const [base, output] = process.argv.slice(2);
const read = file => JSON.parse(readFileSync(new URL('../' + file, import.meta.url), 'utf8')).label;
const head = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
const changes = execFileSync('git', ['diff', '--name-only', base, head], { encoding: 'utf8' }).trim().split('\\n');
writeFileSync(output, JSON.stringify({ marker, base, head, changes, policy: read('test-resources.json'), entries: read('roam-entries.json') }));
`);
      const base = commit();
      gitAt(root, 'checkout', '-qb', 'topic');
      write('scripts/selection/select.mjs', `import { writeFileSync } from 'node:fs'; writeFileSync(process.argv[3], '{"marker":"head selector"}');`);
      write('scripts/test-resources.json', '{"label":"head policy"}');
      write('scripts/roam-entries.json', '{"label":"head entries"}');
      write('scripts/test-shards.ts', 'throw new Error("Used head partitioner");');
      write(newTest, 'export {};');
      write('packages/example/skip.test.ts', 'export {};');
      const topic = commit();
      gitAt(root, 'checkout', '-q', 'base');
      write('packages/example/after-merge.txt', 'Changed after the tested merge was made');
      gitAt(root, 'update-ref', 'refs/remotes/origin/main', commit());
      mkdirSync(join(root, 'node_modules'));
      mkdirSync(join(root, '.spider/scratch/test-results'), { recursive: true });
      const run = (firstParent: string): [string, Record<string, unknown>] => {
        const merge = gitAt(root, 'commit-tree', `${topic}^{tree}`, '-p', firstParent, '-p', topic, '-m', 'Tested merge');
        gitAt(root, 'checkout', '-q', '--detach', merge);
        const result = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', select.run!], { cwd: root,
          env: { ...process.env, RUNNER_TEMP: temp, BASE_SHA: legacy, GITHUB_OUTPUT: join(directory, 'output'), GITHUB_STEP_SUMMARY: join(directory, 'summary') }, encoding: 'utf8' });
        expect(result.status, result.stderr).toBe(0);
        return [merge, JSON.parse(readFileSync(output, 'utf8')) as Record<string, unknown>];
      };
      const [head, selected] = run(base);
      expect(selected).toMatchObject({ marker: 'base selector', base, head, policy: 'base policy', entries: 'base entries',
        changes: expect.arrayContaining([newTest, 'scripts/selection/select.mjs']) });
      expect(selected.changes).not.toContain('packages/example/only-in-base.txt');
      expect(selected.changes).not.toContain('packages/example/after-merge.txt');
      const [legacyMerge, { selectionHash, ...manifest }] = run(legacy);
      expect(manifest).toMatchObject({ version: 1, head: legacyMerge, mode: 'full', mapRunId: null, mapCommit: null,
        fallback: 'base commit has no selector', groups: [[firstTest], [newTest], [], [], []] });
      expect(Object.keys(manifest.selected as object)).toEqual([firstTest, newTest]);
      expect(selectionHash).toBe(createHash('sha256').update(JSON.stringify(manifest)).digest('hex'));
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });

  it('sets explicit timeouts for every runner job', () => {
    for (const name of ['ci', 'pr', 'release', 'publish']) for (const job of Object.values(workflow(name).jobs)) {
      if (!job.uses) expect(job['timeout-minutes']).toBeGreaterThan(0);
    }
    const expected = { ci: { checks: 2, compile: 10, test: 25, 'herdr-acceptance': 15, chrome: 10, audit: 5 },
      pr: { compile: 11, select: 10, tests: 30, checks: 5 } };
    for (const [name, jobs] of Object.entries(expected)) for (const [id, timeout] of Object.entries(jobs)) {
      expect(workflow(name).jobs[id]!['timeout-minutes'], `${name}:${id}`).toBe(timeout);
    }
    for (const [name, id, stepName] of [
      ['ci', 'test', 'Test shard'],
      ['pr', 'tests', 'Test selected group'],
    ]) {
      const job = workflow(name!).jobs[id!]!;
      const timeout = step(job, stepName!)?.['timeout-minutes'];
      expect(typeof timeout, `${name}:${id}:${stepName}`).toBe('number');
      expect(timeout as number).toBeGreaterThan(0);
      expect(timeout as number).toBeLessThanOrEqual((job['timeout-minutes'] as number) - 5);
    }
  });

  it('uses the npm cache in installing jobs and names the required check once per workflow', () => {
    for (const name of ['ci', 'pr']) {
      expect(source(name).split('typecheck · test · build')).toHaveLength(2);
      for (const [id, job] of Object.entries(workflow(name).jobs)) {
        if (!job.steps?.some(item => /\bnpm ci\b/.test(item.run ?? ''))) continue;
        const node = job.steps.find(item => item.uses === 'actions/setup-node@v4');
        expect(node?.with?.cache, `${name}:${id}`).toBe('npm');
      }
    }
  });

  it('matches the shard matrix to the command and saves JSON timing reports from every shard', () => {
    const job = workflow('ci').jobs.test!;
    const matrix = job.strategy!.matrix;
    expect(matrix.shard.length).toBeGreaterThan(0);
    expect(matrix.shard).toEqual(Array.from({ length: matrix.shard.length }, (_, index) => index + 1));
    expect(job['runs-on']).toBe(workflow('pr').jobs.tests!['runs-on']);
    const test = step(job, 'Test shard');
    const command = /run-root-shard\.mjs "\$\{\{ matrix\.shard \}\}\/(\d+)" [^\n]+? (\d+)(?:\s|$)/.exec(test.run!);
    expect(command).not.toBeNull();
    expect(Number(command![1])).toBe(matrix.shard.length);
    expect(Number(command![2])).toBe(prWorkers);
    expect(test.run).toContain('.spider/scratch/test-results/shard-${{ matrix.shard }}.json');
    for (const key of ['PI_SUBAGENT_CHILD', 'PI_SUBAGENT_RUN_ID', 'PI_SPIDER_DB_PATH', 'PI_SPIDER_SESSION_ID', 'SPIDER_HERDR_E2E', 'SPIDER_HERDR_APP_TESTS', 'SPIDER_HERDR_APP_E2E', 'XDG_RUNTIME_DIR']) expect(test.run).toContain(`-u ${key}`);
    const removal = step(job, 'Remove runner runtime directory');
    expect(removal.run).toContain('"/run/user/$(id -u)"');
    expect(job.steps.indexOf(removal)).toBeLessThan(job.steps.indexOf(test));
    const artifact = step(job, 'Shard timing report');
    expect(artifact.if).toBe('always()');
    expect(artifact.uses).toBe('actions/upload-artifact@v4');
    expect(artifact.with!.name).toBe('test-results-${{ matrix.shard }}');
    expect(artifact.with!.path).toContain('.spider/scratch/test-results/shard-${{ matrix.shard }}.json');
    expect(artifact.with!.path).toContain('.spider/scratch/test-results/shard-${{ matrix.shard }}.count');
    expect(artifact.with!.path).toContain('.spider/scratch/test-results/ordinary-shard-${{ matrix.shard }}.json');
    expect(artifact.with!.path).toContain('.spider/scratch/test-results/serial-shard-${{ matrix.shard }}.json');
    expect(step(job, 'Prepare isolated scratch').run).toContain('${{ strategy.job-total }}');
  });

  it('requires an executed real-systemd stop test in the manager report', () => {
    const root = mkdtempSync(join(process.cwd(), '.spider/scratch/manager-report-'));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const report = join(root, 'report.json');
    const guard = resolve('scripts/ci/assert-deploy-manager.mjs');
    const title = 'explicit stop leaves a Restart=always user service inactive for three seconds';
    const run = (value: unknown) => {
      writeFileSync(report, JSON.stringify(value));
      return spawnSync(process.execPath, [guard, report], { encoding: 'utf8' });
    };
    const result = (status: string) => ({ success: true, testResults: [{
      name: '/checkout/packages/roam/src/__tests__/deploy-inhibit.test.ts',
      assertionResults: [{ title, fullName: title, status }],
    }] });
    expect(run(result('passed')).status).toBe(0);
    expect(run(result('pending')).status).not.toBe(0);
    expect(run(result('skipped')).status).not.toBe(0);
    expect(run(result('failed')).status).not.toBe(0);
    expect(run({ success: true, testResults: [] }).status).not.toBe(0);
    expect(run({ success: false, testResults: result('passed').testResults }).status).not.toBe(0);
    expect(run({ success: true, testResults: [...result('passed').testResults, ...result('passed').testResults] }).status).not.toBe(0);
    expect(run({ success: true, testResults: [{ name: '/other.test.ts', assertionResults: result('passed').testResults[0]!.assertionResults }] }).status).not.toBe(0);
  });

  it('accepts the shipped switchover helper but rejects workspace source', () => {
    const root = mkdtempSync(join(process.cwd(), '.spider/scratch/packed-runtime-'));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const helper = 'packages/roam/src/switchover-files.mjs';
    writeFileSync(join(root, 'package.json'), JSON.stringify({ files: [helper], pi: { extensions: ['./scripts/package-extension.ts'] } }));
    for (const file of [...PACKED_ENTRIES, helper]) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), 'packed fixture');
    }
    expect(() => verifyPackedRoot(root)).not.toThrow();
    const extra = join(root, 'packages/roam/src/other.ts');
    writeFileSync(extra, 'workspace source');
    expect(() => verifyPackedRoot(root)).toThrow(/packed-source-link/);
    rmSync(extra);
    const other = join(root, 'packages/other/src');
    mkdirSync(other, { recursive: true });
    writeFileSync(join(other, 'source.ts'), 'workspace source');
    expect(() => verifyPackedRoot(root)).toThrow(/packed-source-link/);
    rmSync(join(root, 'packages/other'), { recursive: true });
    rmSync(join(root, helper));
    symlinkSync(join(root, 'dist/extension.js'), join(root, helper));
    expect(() => verifyPackedRoot(root)).toThrow();
  });

  it('prepares the release shrinkwrap before the selected packed deploy cases', () => {
    const job = workflow('test-files').jobs.herdr!;
    const prepare = step(job, 'Prepare the deploy release shrinkwrap');
    const run = step(job, 'Run test files');
    expect(prepare.if).toBe("contains(inputs.files, 'packages/herdr/e2e/scenarios/roam-deploy-packed.test.ts')");
    expect(prepare.run).toBe('node scripts/release/shrinkwrap.mjs');
    expect(job.steps.indexOf(prepare)).toBeGreaterThan(job.steps.indexOf(step(job, 'Install')));
    expect(job.steps.indexOf(prepare)).toBeLessThan(job.steps.indexOf(run));
  });

  it('selects each packed refusal scenario separately without claiming qualification', () => {
    const ids = ['R25-pack', 'R26-trial-refusal', 'R26-fault-refusal', 'R26-apply-refusal', 'R26-resume-refusal'];
    const config = JSON.parse(readFileSync(resolve('packages/herdr/e2e/controls/ci-stories.json'), 'utf8'));
    for (const id of ids) {
      expect(config.stories).not.toContain(id);
      expect(config.isolated).toContain(id);
      expect(config.timeouts[id]).toBe(5);
    }
    const expression = `import { storyMatrix } from './packages/herdr/e2e/controls/ci-matrix.mjs'; process.stdout.write(JSON.stringify(storyMatrix(${JSON.stringify(ids.join(','))})));`;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', expression], { cwd: process.cwd(), encoding: 'utf8' });
    expect(result.status, result.stderr).toBe(0);
    const rows = JSON.parse(result.stdout).include as { stories: string; timeout: number }[];
    expect(rows.map(row => row.stories).sort()).toEqual([...ids].sort());
    expect(rows.every(row => row.timeout === 5)).toBe(true);
    const run = step(workflow('test-files').jobs.herdr!, 'Run test files').run!;
    for (const id of ids) expect(run).toContain(id);
  });

  it('requires the real user manager job in full, PR and selected-file CI', () => {
    const call = './.github/workflows/deploy-manager.yml';
    for (const name of ['ci', 'pr', 'test-files']) expect(workflow(name).jobs['deploy-manager']?.uses).toBe(call);
    expect(workflow('ci').jobs.checks!.needs).toContain('deploy-manager');
    expect(workflow('pr').jobs.checks!.needs).toContain('deploy-manager');
    expect(workflow('test-files').jobs['deploy-manager']!.with?.repeat).toBe('${{ inputs.repeat }}');
    const manager = workflow('deploy-manager').jobs.manager!;
    expect(manager['runs-on']).toBe('ubuntu-latest');
    const setup = step(manager, 'Start the user manager');
    expect(setup.run).toContain('loginctl enable-linger');
    expect(setup.run).toContain('XDG_RUNTIME_DIR=/run/user/$(id -u)');
    expect(setup.run).toContain('DBUS_SESSION_BUS_ADDRESS=unix:path=$XDG_RUNTIME_DIR/bus');
    const test = step(manager, 'Run the real manager test');
    expect(test.run).toContain('packages/roam/src/__tests__/deploy-inhibit.test.ts');
    expect(test.run).toContain('assert-deploy-manager.mjs');
    expect(step(manager, 'Restore linger').if).toBe('always()');
  });

  it('keeps the dashboard and acceptance typecheck entry points unchanged', () => {
    const pkg = JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf8'));
    expect(pkg.scripts['test:e2e']).toBe('node scripts/usage-dashboard-playwright.mjs');
    expect(pkg.scripts['typecheck:herdr:e2e']).toBe('tsgo --noEmit -p packages/herdr/e2e/tsconfig.json');
    const config = JSON.parse(readFileSync(join(process.cwd(), 'packages/herdr/e2e/tsconfig.json'), 'utf8'));
    expect(config.compilerOptions.isolatedDeclarations).toBe(true);
    expect(config.include).toEqual(['**/*.ts']);
  });
});
