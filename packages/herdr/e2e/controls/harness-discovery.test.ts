import { describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
// @ts-ignore Configuration-time JavaScript helper is also tested at runtime.
import { harnessIncludes, harnessPending, harnessExcludes, assertHarnessCoverage, auditHarnessFiles } from './harness-discovery.mjs';

describe('harness file coverage', () => {
  it('only shrinks the pending list: each entry is an original pending file that still exists, with a reason', () => {
    // CI couldn't run these 14 files when the list began. Entries come off as CI gains what
    // they need; parking any other harness file here would hide it from CI.
    const original = new Set([
      'fixtures/payloads/destinations.test.ts',
      'fixtures/payloads/fresh-negative.test.ts',
      'fixtures/payloads/inventory.test.ts',
      'fixtures/payloads/payload.test.ts',
      'fixtures/payloads/via-fence.test.ts',
      'harness/__tests__/app.test.ts',
      'harness/__tests__/core-env.test.ts',
      'harness/__tests__/fake-app.test.ts',
      'harness/__tests__/fake-app-version.test.ts',
      'harness/__tests__/hc.test.ts',
      'harness/__tests__/pi.test.ts',
      'harness/__tests__/processes.test.ts',
      'harness/__tests__/remote.test.ts',
      'harness/__tests__/resources.test.ts',
    ].map(file => `packages/herdr/e2e/${file}`));
    for (const [file, reason] of Object.entries(harnessPending)) {
      expect(original.has(file), file).toBe(true);
      expect(existsSync(join(process.cwd(), file)), file).toBe(true);
      expect(() => assertHarnessCoverage([file])).not.toThrow();
      expect(typeof reason === 'string' && reason.trim().length > 0 && !reason.includes('\n'), file).toBe(true);
    }
  });
  it('excludes pending files only for standalone CI runs', () => {
    expect(harnessExcludes({})).toEqual([]);
    expect(harnessExcludes({ SPIDER_HERDR_HARNESS_CI: '1' })).toEqual(Object.keys(harnessPending));
    expect(harnessExcludes({ SPIDER_HERDR_HARNESS_CI: '1', SPIDER_HERDR_E2E_RUN_ROOT: '/story' })).toEqual([]);
  });
  it('includes fixture tests at any depth alongside foundation and confidence tests', () => {
    expect(harnessIncludes).toContain('packages/herdr/e2e/fixtures/**/*.test.ts');
    expect(() => assertHarnessCoverage(['packages/herdr/e2e/fixtures/payloads/example.test.ts'])).not.toThrow();
    expect(() => assertHarnessCoverage(['packages/herdr/e2e/harness/new-test.test.ts'])).not.toThrow();
  });
  it('discovers an actual nested fixture test and diagnoses an actual uncovered file', () => {
    mkdirSync(join(process.cwd(), '.spider/scratch/e2-tests'), { recursive: true });
    const root = mkdtempSync(join(process.cwd(), '.spider/scratch/e2-tests/placement-'));
    try {
      const fixtures = join(root, 'packages/herdr/e2e/fixtures/payloads');
      mkdirSync(fixtures, { recursive: true }); writeFileSync(join(fixtures, 'proof.test.ts'), '');
      expect(auditHarnessFiles(root)).toEqual(['packages/herdr/e2e/fixtures/payloads/proof.test.ts']);
      const outside = join(root, 'packages/herdr/e2e/unlisted'); mkdirSync(outside); writeFileSync(join(outside, 'omitted.test.ts'), '');
      expect(() => auditHarnessFiles(root)).toThrow(/uncovered harness test: .*omitted.test.ts/);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  it('reports a test suffix outside the include patterns rather than hiding the file', () => {
    mkdirSync(join(process.cwd(), '.spider/scratch'), { recursive: true });
    const root = mkdtempSync(join(process.cwd(), '.spider/scratch/suffix-'));
    try {
      const fixtures = join(root, 'packages/herdr/e2e/fixtures/payloads');
      mkdirSync(fixtures, { recursive: true }); writeFileSync(join(fixtures, 'omitted.spec.mjs'), '');
      expect(() => auditHarnessFiles(root)).toThrow(/uncovered harness test: .*omitted.spec.mjs/);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  it('fails with the omitted filename instead of silently ignoring a harness test', () => {
    expect(() => assertHarnessCoverage(['packages/herdr/e2e/fixtures/payloads/proof.test.ts'], harnessIncludes.filter((glob: string) => !glob.includes('fixtures')))).toThrow(/uncovered harness test/);
    expect(() => assertHarnessCoverage(['packages/herdr/e2e/unlisted/example.test.ts'])).toThrow(/uncovered harness test: packages\/herdr\/e2e\/unlisted\/example.test.ts/);
  });
});
