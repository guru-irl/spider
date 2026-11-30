// SPDX-License-Identifier: MIT
import { join } from 'node:path';
import { primeTestBundleFingerprint, stampFixture, testBundleOptions } from './test-bundle-fixtures.mjs';

// A local build may have a different installed dependency tree from the lockfile.
// Only the CI job that ran npm ci can vouch for a prepared bundle.
if (process.env.GITHUB_RUN_ID) {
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
