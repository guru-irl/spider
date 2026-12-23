import { readFileSync, readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { parse } from 'yaml';
import { prerequisiteDiagnostics } from '../../../roam/src/inventory';
import { healthyInventory } from '../../../roam/src/__tests__/bootstrap-fixture';

it('pins each GitHub Actions Node install to a version Roam has tested', () => {
  const dir = '.github/workflows';
  const seen: string[] = [];
  for (const file of readdirSync(dir).filter(name => /\.ya?ml$/.test(name))) {
    const workflow = parse(readFileSync(join(dir, file), 'utf8')) as {
      jobs: Record<string, { steps?: { uses?: string; with?: Record<string, unknown> }[] }>;
    };
    for (const [job, config] of Object.entries(workflow.jobs)) {
      for (const step of config.steps ?? []) {
        if (!step.uses?.startsWith('actions/setup-node@')) continue;
        const nodeVersion = step.with?.['node-version'];
        const label = `${file}:${job}`;
        expect(typeof nodeVersion, label).toBe('string');
        expect(prerequisiteDiagnostics({ ...healthyInventory(), nodeVersion: String(nodeVersion) }), label).toEqual([]);
        seen.push(file);
      }
    }
  }
  expect(seen).toContain('ci.yml');
});

it('runs every CI job for pull requests and pushes, including docs changes', () => {
  const ci = parse(readFileSync('.github/workflows/ci.yml', 'utf8'));
  expect(ci.on).toHaveProperty('pull_request');
  expect(ci.on).toHaveProperty('push');
  expect(ci.jobs.changes).toBeUndefined();
  for (const name of ['compile', 'test', 'herdr-acceptance', 'chrome', 'stories']) {
    const job = ci.jobs[name];
    expect(job.needs).toBeUndefined();
    expect([undefined, '${{ !inputs.package_only }}']).toContain(job.if);
    for (const step of job.steps ?? []) expect(step.if ?? '').not.toContain('docs_only');
  }
});

it('adds local executables to PATH before direct Vitest runs', () => {
  const ci = parse(readFileSync('.github/workflows/ci.yml', 'utf8'));
  for (const [job, name] of [['test', 'Test shard'], ['herdr-acceptance', 'Herdr harness tests (pinned core, no app or SSH)']]) {
    const script = ci.jobs[job].steps.find((step: { name?: string }) => step.name === name).run;
    expect(script.indexOf('export PATH="$PWD/node_modules/.bin:$PATH"')).toBeGreaterThanOrEqual(0);
    expect(script.indexOf('export PATH=')).toBeLessThan(script.indexOf('node node_modules/vitest/vitest.mjs'));
  }
});

it('requires every intended CI job to complete successfully', () => {
  const ci = parse(readFileSync('.github/workflows/ci.yml', 'utf8'));
  const checks = ci.jobs.checks;
  expect(checks.name).toBe('typecheck · test · build');
  expect(checks.needs.slice().sort()).toEqual(Object.keys(ci.jobs).filter(name => name !== 'checks').sort());
  const script = checks.steps[0].run;
  const names = ['compile', 'test', 'herdr-acceptance', 'chrome', 'stories'];
  const run = (needs: Record<string, { result: string }>) => spawnSync('bash', ['-e', '-o', 'pipefail', '-c', script], {
    env: { ...process.env, NEEDS_JSON: JSON.stringify(needs) }, encoding: 'utf8',
  }).status;
  const successful = Object.fromEntries(names.map(name => [name, { result: 'success' }]));
  expect(run(successful)).toBe(0);
  for (const name of names) {
    for (const result of ['failure', 'cancelled', 'skipped']) {
      expect(run({ ...successful, [name]: { result } }), `${name}: ${result}`).not.toBe(0);
    }
    const missing = { ...successful }; delete missing[name];
    expect(run(missing), `${name}: missing`).not.toBe(0);
  }
});
