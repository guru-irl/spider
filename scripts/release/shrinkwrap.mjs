import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertSameReleaseResolution, readJson, readLock, releaseShrinkwrap, resolutionManifest } from './runtime-lock.mjs';

if (process.env.GITHUB_ACTIONS !== 'true') throw new Error('Generate the release shrinkwrap in GitHub Actions');

const packedManifest = readJson('package.json');
const seed = releaseShrinkwrap(packedManifest, readLock());
const directory = mkdtempSync(join(tmpdir(), 'spider-shrinkwrap-'));
try {
  const shrinkwrap = join(directory, 'package-lock.json');
  writeFileSync(join(directory, 'package.json'), JSON.stringify(resolutionManifest(seed)));
  execFileSync('npm', [
    'install', '--package-lock-only', '--omit=dev', '--ignore-scripts', '--legacy-peer-deps',
    '--registry=https://registry.npmjs.org', '--no-audit', '--no-fund',
  ], { cwd: directory, stdio: 'inherit' });
  const result = readJson(shrinkwrap);
  assertSameReleaseResolution(seed, result);
  result.packages[''] = seed.packages[''];
  writeFileSync('npm-shrinkwrap.json', `${JSON.stringify(result, null, 2)}\n`);
  // Ordinary build and test packs do not generate or require a shrinkwrap.
  if (!packedManifest.files.includes('npm-shrinkwrap.json')) {
    packedManifest.files.push('npm-shrinkwrap.json');
    writeFileSync('package.json', `${JSON.stringify(packedManifest, null, 2)}\n`);
  }
} finally {
  rmSync(directory, { recursive: true, force: true });
}
