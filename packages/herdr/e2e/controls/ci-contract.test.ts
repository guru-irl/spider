import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { parse } from 'yaml';

type Step = { id?: string; name?: string; uses?: string; run?: string; if?: string; env?: Record<string, string>; with?: Record<string, string>; 'timeout-minutes'?: number | string };
type Job = { name?: string; uses?: string; with?: Record<string, string>; needs?: string[] | string; permissions?: Record<string, string>; if?: string; env?: Record<string, string>; outputs?: Record<string, string>; steps: Step[]; 'timeout-minutes'?: number | string; strategy?: { matrix: any; 'fail-fast'?: boolean } };
type Workflow = { on: Record<string, any>; permissions?: Record<string, string>; jobs: Record<string, Job> };
const source = (name: string): string => readFileSync(join(process.cwd(), '.github/workflows', `${name}.yml`), 'utf8');
const workflow = (name: string): Workflow => parse(source(name)) as Workflow;
const step = (job: Job, name: string): Step => job.steps.find(item => item.name === name)!;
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
    expect(upload?.uses).toBe('actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02');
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
    for (const [stories, revision] of [['R24,R24-latency', ''], ['R22', ''], ['R24-old-hub,R24-old-box', previous], ['', '']]) {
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

  it('prepares the live deployment build for either upgrade story', () => {
    const prepare = workflow('herdr-stories').jobs.prepare!;
    const selection = step(prepare, 'Select stories');
    const root = mkdtempSync(join(process.cwd(), '.spider/scratch/deployed-contract-'));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    for (const [stories, revision] of [['R24-upgrade-hub,R24-upgrade-box', 'aa6cb8f0da5e77ac94d7330fa4bc8d7928ae7597'], ['R24', '']]) {
      const output = join(root, 'selection');
      writeFileSync(output, '');
      const result = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', selection.run!], {
        env: { ...process.env, REQUESTED_STORIES: stories, GITHUB_OUTPUT: output }, encoding: 'utf8',
      });
      expect(result.status, result.stderr).toBe(0);
      expect(readFileSync(output, 'utf8').trimEnd().split('\n')).toContain(`deployed=${revision}`);
    }
    const checkout = step(prepare, 'Check out the deployed revision');
    expect(checkout.with).toMatchObject({ ref: '${{ steps.selection.outputs.deployed }}', 'persist-credentials': false });
    expect(step(prepare, 'Build the deployed package and its dependencies').if).toBe(checkout.if);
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
    expect(upload).toMatchObject({ if: "steps.selection.outputs.legacy != ''", uses: 'actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02' });
    expect(download).toMatchObject({ if: 'matrix.legacy', uses: 'actions/download-artifact@d3f86a106a0bac45b974a628896c90dbdf5c8093' });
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
    expect(step(prepare, 'Upload shared build').uses).toBe('actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02');
    expect(story.needs).toBe('prepare');
    expect(story.strategy?.matrix).toBe('${{ fromJSON(needs.prepare.outputs.matrix) }}');
    expect(story.strategy?.['fail-fast']).toBe(false);
    expect(story['timeout-minutes']).toBe('${{ matrix.timeout }}');
    expect(step(story, 'Download shared build').uses).toBe('actions/download-artifact@d3f86a106a0bac45b974a628896c90dbdf5c8093');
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
