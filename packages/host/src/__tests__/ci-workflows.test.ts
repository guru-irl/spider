import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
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

it('runs tests except on docs-only pull requests', () => {
  const ci = parse(readFileSync('.github/workflows/ci.yml', 'utf8'));
  const script = ci.jobs.changes.steps.find((step: { name?: string }) => step.name === 'Classify changes').run;
  const root = mkdtempSync(join(process.cwd(), '.spider/scratch/ci-changes-'));
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=CI Test', '-c', 'user.email=ci@example.invalid', ...args], { cwd: root, stdio: 'pipe' });
  const output = join(root, 'output');
  const run = (event: string) => {
    writeFileSync(output, '');
    const result = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', script], { cwd: root, env: { ...process.env, EVENT_NAME: event, GITHUB_OUTPUT: output }, encoding: 'utf8' });
    expect(result.status, result.stderr).toBe(0);
    return readFileSync(output, 'utf8').trim();
  };
  try {
    git('init', '-q');
    mkdirSync(join(root, 'docs'));
    writeFileSync(join(root, 'docs/readme.md'), 'before');
    writeFileSync(join(root, 'code.ts'), 'before');
    git('add', '.'); git('commit', '-qm', 'base');
    writeFileSync(join(root, 'docs/readme.md'), 'after');
    git('add', '.'); git('commit', '-qm', 'docs');
    expect(run('pull_request')).toBe('docs_only=true');
    expect(run('push')).toBe('docs_only=false');
    expect(run('workflow_dispatch')).toBe('docs_only=false');
    writeFileSync(join(root, 'code.ts'), 'after');
    git('add', '.'); git('commit', '-qm', 'code');
    expect(run('pull_request')).toBe('docs_only=false');
    git('mv', 'docs/readme.md', 'moved.ts'); git('commit', '-qm', 'rename');
    expect(run('pull_request')).toBe('docs_only=false');
    git('commit', '--allow-empty', '-qm', 'empty');
    expect(run('pull_request')).toBe('docs_only=false');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it('requires every intended CI job to complete successfully', () => {
  const ci = parse(readFileSync('.github/workflows/ci.yml', 'utf8'));
  const checks = ci.jobs.checks;
  expect(checks.name).toBe('typecheck · test · build');
  const script = checks.steps[0].run;
  const statuses = ['success', 'failure', 'cancelled', 'skipped'];
  const run = (docsOnly: string, changes: string, compile: string, test: string, acceptance: string, chrome: string, stories: string) => {
    const result = (value: string) => ({ result: value });
    const needs = { changes: { result: changes, outputs: { docs_only: docsOnly } }, compile: result(compile), test: result(test), 'herdr-acceptance': result(acceptance), chrome: result(chrome), stories: result(stories) };
    return spawnSync('bash', ['-e', '-o', 'pipefail', '-c', script], { env: { ...process.env, NEEDS_JSON: JSON.stringify(needs) }, encoding: 'utf8' }).status;
  };
  expect(run('false', 'success', 'success', 'success', 'success', 'success', 'success')).toBe(0);
  expect(run('true', 'success', 'success', 'skipped', 'skipped', 'skipped', 'skipped')).toBe(0);
  for (const bad of statuses.slice(1)) {
    for (let i = 1; i < 7; i++) {
      const args = ['false', 'success', 'success', 'success', 'success', 'success', 'success'];
      args[i] = bad;
      expect(run(...args as [string, string, string, string, string, string, string]), `${i}: ${bad}`).not.toBe(0);
    }
  }
  expect(run('', 'success', 'success', 'skipped', 'skipped', 'skipped', 'skipped')).not.toBe(0);
  expect(run('true', 'success', 'success', 'success', 'skipped', 'skipped', 'skipped')).not.toBe(0);
});
