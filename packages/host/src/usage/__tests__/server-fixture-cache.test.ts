// SPDX-License-Identifier: MIT
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { cleanupLocalTestBundles } from '../../../../../scripts/test-bundle-fixtures.mjs';
import { expect, test, vi } from 'vitest';

const build = vi.hoisted(() => vi.fn<typeof import('vite').build>());
vi.mock('vite', async importOriginal => {
  const actual = await importOriginal<typeof import('vite')>();
  return { ...actual, build: build.mockImplementation(async options => {
    const outDir = options?.build?.outDir;
    if (typeof outDir !== 'string') throw new Error('Missing fixture output directory');
    const { writeFile } = await import('node:fs/promises');
    const { join } = await import('node:path');
    await writeFile(join(outDir, 'bundle.mjs'), `export const build = ${JSON.stringify(options?.define?.__SPIDER_BUILD__)};`);
    return { output: [] } as Awaited<ReturnType<typeof actual.build>>;
  }) };
});

test('usage process fixtures share one SSR build but own separate copies', async () => {
  vi.stubEnv('GITHUB_RUN_ID', '');
  vi.stubEnv('SPIDER_HERDR_TEST_RUN_ID', randomUUID());
  vi.stubEnv('SPIDER_TEST_BUNDLE_SCOPE', 'verification');
  try {
    const h = await import(/* @vite-ignore */ new URL('./fixtures/dashboard-process.mjs', import.meta.url).href);
    const first = await h.processFixtures();
    try {
      const second = await h.processFixtures();
      try {
        expect(first.built).not.toBe(second.built);
        expect(await readFile(first.built)).toEqual(await readFile(second.built));
        expect(build).toHaveBeenCalledTimes(1);
      } finally { await second.dispose(); }
    } finally { await first.dispose(); }
  } finally {
    try { await cleanupLocalTestBundles(); }
    finally { vi.unstubAllEnvs(); }
  }
});
