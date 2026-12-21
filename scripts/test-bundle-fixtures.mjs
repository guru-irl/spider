// SPDX-License-Identifier: MIT
import { createHash } from 'node:crypto';
import { appendFile, cp, realpath, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cachedBuild, privateCacheBase, runFingerprint, stampedBuild, workspaceFingerprint, writeBuildStamp } from './test-bundle-cache.mjs';

const sourcePaths = ['packages', 'scripts', 'package.json', 'package-lock.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', '.gitignore', 'tsconfig.json', 'tsconfig.base.json',
  'vitest.config.ts', 'vitest.setup.ts', 'vitest.herdr-global-setup.ts', 'vite.config.mjs', 'vite.dashboard.config.mjs',
  'vite.herdr.config.mjs', 'vite.intercom.config.mjs', 'vite.roam.config.mjs'];
const fingerprintMemo = new Map();
const digest = value => createHash('sha256').update(value).digest('hex');

export async function testBundleOptions(kind, variant = '', env = process.env) {
  const root = await realpath(fileURLToPath(new URL('..', import.meta.url)));
  const run = env.GITHUB_RUN_ID
    ? [env.GITHUB_RUN_ID, env.GITHUB_RUN_ATTEMPT, env.GITHUB_JOB].join(':')
    : env.SPIDER_HERDR_TEST_RUN_ID ?? `process:${process.pid}`;
  const temp = env.GITHUB_RUN_ID && env.RUNNER_TEMP ? env.RUNNER_TEMP : tmpdir();
  const cacheRoot = join(await privateCacheBase(temp), digest(root), digest(run));
  const variables = Object.fromEntries(Object.entries(env).filter(([key]) => key.startsWith('VITE_')).sort(([a], [b]) => a.localeCompare(b)));
  // The recorder test builds these kinds in pnpm and Vitest environments and
  // rejects the change if their bytes ever diverge across these variables.
  const environment = kind === 'roam' || kind === 'intercom' || kind === 'runtime' ? {} : {
    nodeEnv: env.NODE_ENV ?? '', test: env.TEST ?? '', vitest: env.VITEST ?? '' };
  const extra = JSON.stringify({ platform: process.platform, arch: process.arch, ...environment,
    nodeOptions: env.NODE_OPTIONS ?? '', variables, maps: env.SPIDER_SELECTION_DIR ?? '',
    sourcemap: env.SPIDER_BUILD_SOURCEMAP ?? '', mapArchive: env.SPIDER_SELECTION_MAPS ?? '' });
  return { root, paths: sourcePaths, cacheRoot, run, extra, kind, variant,
    watch: env.SPIDER_TEST_BUNDLE_WATCH === '1', stamp: join(cacheRoot, 'stamps', `${kind}.json`) };
}

async function fixtureKey({ root, paths, cacheRoot, run, extra, kind, variant = '', watch = false }) {
  let fingerprint;
  if (watch) {
    // Watch workers may survive reruns, so neither the disk nor process memo is fresh.
    fingerprint = await workspaceFingerprint(root, paths, extra);
  } else {
    const identity = JSON.stringify([root, paths, cacheRoot, run, extra]);
    let pending = fingerprintMemo.get(identity);
    if (!pending) {
      pending = runFingerprint({ root, paths, cacheRoot, run, extra }).catch(error => { fingerprintMemo.delete(identity); throw error; });
      fingerprintMemo.set(identity, pending);
    }
    fingerprint = await pending;
  }
  return digest(JSON.stringify(['fixture-v1', kind, fingerprint, run, extra, variant]));
}

export async function primeTestBundleFingerprint() {
  const env = { ...process.env, NODE_ENV: process.env.NODE_ENV || 'test', TEST: 'true', VITEST: 'true' };
  await runFingerprint(await testBundleOptions('usage-ssr', '', env));
}

export async function stampFixture(options) {
  await writeBuildStamp(options.stamp, options.prebuilt, await fixtureKey(options));
}

export async function cacheFixture(options) {
  const key = await fixtureKey(options);
  return cachedBuild({ cacheRoot: options.cacheRoot, key, build: async out => {
    const source = options.prebuilt && options.stamp && await stampedBuild(options.stamp, options.prebuilt, key);
    if (process.env.SPIDER_TEST_BUNDLE_LOG) {
      const scope = process.env.SPIDER_TEST_BUNDLE_SCOPE === 'verification' ? 'verification' : 'behavior';
      await appendFile(process.env.SPIDER_TEST_BUNDLE_LOG, JSON.stringify({ kind: options.kind, key, action: source ? 'prebuilt' : 'build', scope }) + '\n', { mode: 0o600 });
    }
    if (!source) return options.build(out);
    const info = await stat(source);
    await cp(source, info.isDirectory() ? out : join(out, basename(source)), { recursive: true });
  } });
}

export async function cleanupLocalTestBundles() {
  if (process.env.GITHUB_RUN_ID || !process.env.SPIDER_HERDR_TEST_RUN_ID) return;
  const options = await testBundleOptions('cleanup');
  await rm(options.cacheRoot, { recursive: true, force: true });
}

export async function buildRoamFixture(outDir) {
  const options = await testBundleOptions('roam');
  const built = await cacheFixture({ ...options, prebuilt: join(options.root, 'dist/roam'), build: async out => {
    const { buildRoamEntries } = await import('./build-roam.mjs');
    await buildRoamEntries(out);
  } });
  await cp(built, outDir, { recursive: true });
}

export async function buildIntercomFixture(outDir) {
  const options = await testBundleOptions('intercom');
  const built = await cacheFixture({ ...options, prebuilt: join(options.root, 'dist/intercom'), build: async out => {
    const { buildIntercom } = await import('./build-intercom.mjs');
    await buildIntercom(out);
  } });
  await cp(built, outDir, { recursive: true });
}
