import { configDefaults, defineConfig, type ViteUserConfig } from 'vitest/config';
// @ts-ignore Configuration-time JavaScript helper is exercised by focused tests.
import { harnessIncludes, harnessExcludes, auditHarnessFiles } from './controls/harness-discovery.mjs';

auditHarnessFiles(process.cwd());
const invocation = Boolean(process.env.SPIDER_HERDR_E2E_RUN_ROOT);
const options = JSON.parse(process.env.SPIDER_HERDR_E2E_OPTIONS ?? '{}') as { harness?: boolean; tier?: string };
const pending: string[] = harnessExcludes(process.env);
const config: ViteUserConfig = defineConfig({
  test: {
    setupFiles: ['./packages/herdr/e2e/setup.ts'],
    include: invocation
      ? ['packages/herdr/e2e/scenarios/runner-stories.test.ts', ...(options.harness ? harnessIncludes : [])]
      : [...harnessIncludes, ...(process.env.SPIDER_HERDR_E2E_DIRECT_SCENARIOS === '1' ? ['packages/herdr/e2e/scenarios/*.test.ts'] : [])],
    // An exclude list replaces Vitest's defaults, so keep them.
    ...(pending.length ? { exclude: [...configDefaults.exclude, ...pending] } : {}),
    pool: 'forks',
    maxWorkers: 2,
    fileParallelism: options.tier !== 'app',
    testTimeout: 120_000,
    hookTimeout: 120_000,
    teardownTimeout: 15_000,
    retry: 0,
  },
});
export default config;
