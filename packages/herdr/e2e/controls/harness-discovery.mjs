import { readdirSync } from 'node:fs';
import path from 'node:path';

export const harnessIncludes = [
  'packages/herdr/e2e/harness/**/*.test.ts',
  'packages/herdr/e2e/native/**/*.test.ts',
  'packages/herdr/e2e/controls/**/*.test.ts',
  'packages/herdr/e2e/fixtures/**/*.test.ts',
  'packages/herdr/e2e/scenarios/runner-contract.test.ts',
];

// Remove entries as their prerequisites or fixtures become available in CI.
export const harnessPending = {
  'packages/herdr/e2e/fixtures/payloads/destinations.test.ts': 'needs a real Herdr core (owned hc)',
  'packages/herdr/e2e/fixtures/payloads/fresh-negative.test.ts': 'needs a real Herdr core (owned hc)',
  'packages/herdr/e2e/fixtures/payloads/inventory.test.ts': 'needs a real Herdr core (owned hc)',
  'packages/herdr/e2e/fixtures/payloads/payload.test.ts': 'needs a real Herdr core (owned hc)',
  'packages/herdr/e2e/fixtures/payloads/via-fence.test.ts': 'needs a real Herdr core (owned hc)',
  'packages/herdr/e2e/harness/__tests__/app.test.ts': 'needs a real Herdr core (owned hc)',
  'packages/herdr/e2e/harness/__tests__/core-env.test.ts': 'needs a real Herdr core (owned hc)',
  'packages/herdr/e2e/harness/__tests__/fake-app.test.ts': 'needs a real Herdr core (owned hc)',
  'packages/herdr/e2e/harness/__tests__/hc.test.ts': 'needs a real Herdr core (owned hc)',
  'packages/herdr/e2e/harness/__tests__/pi.test.ts': 'needs a real Herdr core (owned hc)',
  'packages/herdr/e2e/harness/__tests__/processes.test.ts': 'needs a real Herdr core (owned hc)',
  'packages/herdr/e2e/harness/__tests__/remote.test.ts': 'needs a real Herdr core (owned hc)',
  'packages/herdr/e2e/harness/__tests__/resources.test.ts': 'needs a real Herdr core (owned hc)',
  'packages/herdr/e2e/harness/__tests__/fake-app-version.test.ts': 'fake-app bundle prints no version',
};

export function harnessExcludes(env) {
  return env.SPIDER_HERDR_HARNESS_CI === '1' && !env.SPIDER_HERDR_E2E_RUN_ROOT ? Object.keys(harnessPending) : [];
}
function patternRegex(pattern) {
  const escape = value => value.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp('^' + pattern.split('/').map((segment, index, all) => segment === '**' ? '(?:[^/]+/)*' : segment.split('*').map(escape).join('[^/]*') + (index === all.length - 1 ? '' : '/')).join('') + '$');
}
export function assertHarnessCoverage(files, includes = harnessIncludes) {
  const patterns = includes.map(patternRegex);
  for (const file of files) {
    const normalized = file.replaceAll(path.sep, '/');
    if (patterns.some(pattern => pattern.test(normalized))) continue;
    throw new Error(`uncovered harness test: ${normalized}; add it to the dedicated configuration`);
  }
}
export function auditHarnessFiles(checkout) {
  const files = [];
  const walk = directory => {
    for (const entry of readdirSync(path.join(checkout, directory), { withFileTypes: true })) {
      const file = `${directory}/${entry.name}`;
      if (entry.isSymbolicLink()) throw new Error(`symlink e2e test path: ${file}`);
      if (entry.isDirectory()) walk(file);
      else if (entry.isFile() && /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(entry.name)) files.push(file);
    }
  };
  walk('packages/herdr/e2e');
  // Direct scenario modules are loaded centrally, not ordinary harness tests.
  const harnessFiles = files.filter(file => !/^packages\/herdr\/e2e\/scenarios\/[^/]+\.test\.ts$/.test(file) || file === harnessIncludes.at(-1));
  assertHarnessCoverage(harnessFiles);
  return harnessFiles.sort();
}
