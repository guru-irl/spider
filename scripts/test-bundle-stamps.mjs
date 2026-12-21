// SPDX-License-Identifier: MIT
import { join } from 'node:path';

// A local build may have a different installed dependency tree from the lockfile.
// Only the CI job that installed with the frozen lockfile can vouch for a prepared bundle.
if (process.env.GITHUB_RUN_ID) {
  const { primeTestBundleFingerprint, stampFixture, testBundleOptions } = await import('./test-bundle-fixtures.mjs');
  for (const [kind, path] of [
    ['roam', 'dist/roam'],
    ['intercom', 'dist/intercom'],
    ['runtime', 'dist/herdr/remote-runtime.mjs'],
  ]) {
    const options = await testBundleOptions(kind);
    await stampFixture({ ...options, prebuilt: join(options.root, path) });
  }
  await primeTestBundleFingerprint();
}
