import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readJson, releaseShrinkwrap } from './runtime-lock.mjs';

if (process.env.GITHUB_ACTIONS !== 'true') throw new Error('Generate the release shrinkwrap in GitHub Actions');

const packedManifest = readJson('package.json');
const seed = releaseShrinkwrap(packedManifest, readJson('package-lock.json'));
const { name, version, dependencies, optionalDependencies } = seed.packages[''];
const resolutionManifest = { name, version, dependencies, optionalDependencies, overrides: packedManifest.overrides };
const packageIdentities = ({ packages }) => Object.fromEntries(Object.entries(packages).map(
  ([path, { version, resolved, integrity }]) => [path, { version, resolved, integrity }],
));
const directory = mkdtempSync(join(tmpdir(), 'spider-shrinkwrap-'));
try {
  const shrinkwrap = join(directory, 'npm-shrinkwrap.json');
  writeFileSync(join(directory, 'package.json'), JSON.stringify(resolutionManifest));
  // Seed the resolution so a newer registry version cannot slip past the tests.
  // npm updates this shrinkwrap, never the checkout's package-lock.json.
  writeFileSync(shrinkwrap, JSON.stringify(seed));
  execFileSync('npm', [
    'install', '--package-lock-only', '--omit=dev', '--ignore-scripts', '--legacy-peer-deps',
    '--registry=https://registry.npmjs.org', '--no-audit', '--no-fund',
  ], { cwd: directory, stdio: 'inherit' });
  const result = readJson(shrinkwrap);
  assert.deepEqual(packageIdentities(result), packageIdentities(seed), 'Release dependency resolution differs from CI');
  copyFileSync(shrinkwrap, 'npm-shrinkwrap.json');
  // Ordinary build and test packs do not generate or require a shrinkwrap.
  if (!packedManifest.files.includes('npm-shrinkwrap.json')) {
    packedManifest.files.push('npm-shrinkwrap.json');
    writeFileSync('package.json', `${JSON.stringify(packedManifest, null, 2)}\n`);
  }
} finally {
  rmSync(directory, { recursive: true, force: true });
}
