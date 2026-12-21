// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { fullRunRequired } from './full-run-required.mjs';
import { selectionInfrastructurePaths } from './path-policy.mjs';

const policy = JSON.parse(readFileSync(new URL('../test-resources.json', import.meta.url), 'utf8'));
const ordinary = 'packages/host/src/extension.ts';
const cli = fileURLToPath(new URL('./full-run-required.mjs', import.meta.url));

for (const [area, paths, reason] of [
  ['CI', ['.github/workflows/pr.yml', '.github/actions/setup/action.yml', '.github/actions/.local/config.yml'], 'CI configuration changed'],
  ['Chrome tests', ['package.json', 'playwright.config.ts', 'scripts/usage-dashboard-playwright.mjs',
    'scripts/usage-dashboard-e2e-server.mjs', 'scripts/usage-dashboard-e2e-real-server.mjs', 'packages/host/src/usage/e2e/flow.e2e.ts',
    'packages/host/src/usage/e2e/.fixtures/example.json'], 'Chrome test inputs changed'],
  ['packaging and release', ['package.json', 'package-lock.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'npm-shrinkwrap.json', 'vite.dashboard.config.mjs',
    'scripts/assert-bundle.mjs', 'scripts/check-package-files.cjs', 'scripts/build-roam.mjs', 'scripts/release/stamp.mjs'],
  'Packaging, build, or release inputs changed'],
  ['Herdr harness and stories', ['packages/herdr/e2e/scenarios/runner-contract.test.ts', 'scripts/herdr-e2e.mjs',
    'scripts/ci/install-herdr-core.sh', 'scripts/ci/build-legacy-intercom.sh', 'packages/roam/src/__tests__/linked-hc-pane.test.ts',
    'packages/herdr/src/__tests__/fixtures/herdr-0.1.13/.hidden',
    'packages/herdr/src/__tests__/fixtures/herdr-0.1.16/.config/example.json',
    'packages/herdr/src/__tests__/fixtures/herdr-0.1.18/nested/.hidden'],
  'Herdr harness or story inputs changed'],
]) {
  test(`${area} changes require full CI`, () => {
    for (const path of paths) assert.ok(fullRunRequired([path]).reasons.includes(reason), path);
  });
}

test('every selection fallback path requires full CI', () => {
  for (const pattern of [...selectionInfrastructurePaths, ...policy.rules.filter(rule => rule.full).flatMap(rule => rule.inputs)]) {
    const path = pattern.replaceAll('**/', 'example/').replaceAll('**', 'example/file').replaceAll('*', 'example');
    assert.equal(fullRunRequired([path]).required, true, pattern);
  }
  for (const path of ['scripts/test-shards.ts', 'scripts/selection/.fixtures/probe.json']) {
    assert.deepEqual(fullRunRequired([path]), { required: true, reasons: ['Selection infrastructure changed'] });
  }
});

test('full-ci requires full CI even when no path is risky', () => {
  assert.deepEqual(fullRunRequired([ordinary], ['bug', 'full-ci']), { required: true, reasons: ['Label: full-ci'] });
});

test('ordinary product changes and other labels do not require full CI', () => {
  const files = [ordinary, 'packages/host/src/roam/admission.ts', 'packages/host/src/roam/relocate-admission.ts',
    'CONTRIBUTING.md', '.github-notes.md'];
  assert.deepEqual(fullRunRequired(files, ['full-ci-later']), { required: false, reasons: [] });
});

test('returns all matching reasons once', () => {
  const { required, reasons } = fullRunRequired(['.github/workflows/pr.yml', 'scripts/release/stamp.mjs', 'scripts/release/shrinkwrap.mjs'], ['full-ci']);
  assert.equal(required, true);
  assert.deepEqual(new Set(reasons), new Set(['CI configuration changed', 'Selection infrastructure changed',
    'Packaging, build, or release inputs changed', 'Label: full-ci']));
  assert.equal(reasons.length, 4);
});

test('CLI returns JSON and exits zero for both decisions', () => {
  for (const args of [['--file', ordinary], ['--file', ordinary, '--label', 'full-ci']]) {
    const result = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).required, args.includes('--label'));
  }
});

test('CLI reads PR files and labels from JSON on stdin', () => {
  const input = JSON.stringify({ files: [{ path: ordinary }], labels: [{ name: 'full-ci' }] });
  const result = spawnSync(process.execPath, [cli, '--pr-json'], { encoding: 'utf8', input });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { required: true, reasons: ['Label: full-ci'] });
});
