import { expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { globSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { configDefaults } from 'vitest/config';
import { loadConfigFromFile } from 'vite';
import { parse } from 'yaml';
import { planRootShards } from '../../../../scripts/selection/run-root-shard.mjs';
import { prWorkers } from '../../../../scripts/selection/manifest.mjs';
it('declares the intercom workspace dependency consistently', () => {
  const host = JSON.parse(readFileSync(resolve('packages/host/package.json'), 'utf8'));
  const lock = JSON.parse(readFileSync(resolve('package-lock.json'), 'utf8'));
  expect(host.dependencies['@spider/intercom']).toBe('0.0.0');
  expect(lock.packages['packages/host'].dependencies['@spider/intercom']).toBe('0.0.0');
  expect(lock.packages['node_modules/@spider/intercom']).toEqual({ resolved: 'packages/intercom', link: true });
  // npm ci links a workspace only when its version satisfies the declared range; otherwise it fetches from the registry.
  for (const [name, range] of Object.entries(host.dependencies as Record<string, string>)) {
    if (!name.startsWith('@spider/')) continue;
    const dir = lock.packages[`node_modules/${name}`]?.resolved as string;
    const pkg = JSON.parse(readFileSync(resolve(dir, 'package.json'), 'utf8'));
    expect({ name, version: pkg.version }).toEqual({ name, version: range });
    expect(lock.packages[dir].version).toBe(range);
  }
});
it('keeps native stories in full CI instead of extra PR workflows', () => {
  const workflow = parse(readFileSync('.github/workflows/herdr-stories.yml', 'utf8'));
  expect(workflow.on).not.toHaveProperty('pull_request');
  expect(workflow.on).toHaveProperty('workflow_call');
  expect(workflow.on).toHaveProperty('workflow_dispatch');
  const ci = parse(readFileSync('.github/workflows/ci.yml', 'utf8'));
  expect(ci.jobs.stories.uses).toBe('./.github/workflows/herdr-stories.yml');
  expect(ci.on.workflow_call.inputs.package_only.default).toBe(false);
  expect(ci.jobs.stories.if).toBe('${{ !inputs.package_only }}');
  expect(ci.on).not.toHaveProperty('pull_request');
  expect(ci.jobs.checks.needs).toContain('stories');
  const prWorkflows = readdirSync('.github/workflows').filter(name => name.endsWith('.yml')).filter(name => {
    const events = parse(readFileSync(`.github/workflows/${name}`, 'utf8')).on;
    return 'pull_request' in events || 'pull_request_target' in events;
  });
  expect(prWorkflows).toEqual(['pr.yml']);
  const pr = parse(readFileSync('.github/workflows/pr.yml', 'utf8'));
  const callers = Object.entries(pr.jobs as Record<string, { uses?: string }>).filter(([, job]) =>
    job.uses === './.github/workflows/herdr-stories.yml');
  expect(callers.map(([id]) => id)).toEqual(['roam-story']);
  expect(pr.jobs['roam-story']).toMatchObject({ name: 'roam story R24', needs: 'select',
    if: "needs.select.outputs.roam_story == 'true'", with: { stories: 'R24' } });
});
const upstream = ['broker/client-liveness.test.ts', 'broker/client.test.ts', 'broker/extension.test.ts',
  'broker/framing.test.ts', 'broker/paths.test.ts', 'broker/runtime-claim.test.ts', 'broker/spawn.test.ts',
  'config.test.ts', 'cwd.test.ts', 'format-context.test.ts', 'project-agent.test.ts', 'reply-tracker.test.ts',
  'intercom.integration.test.ts', 'test/inline-message.test.ts', 'test/overlay-width.test.ts'];
it('all fifteen upstream tests are present and selected by the CI Vitest configuration', async () => {
  const root = resolve(import.meta.dirname, '../../../..');
  const expected = upstream.map(name => `packages/intercom/src/${name}`);
  expect(expected).toHaveLength(15);
  expect(expected.filter(name => { try { const file = lstatSync(resolve(root, name)); return !file.isFile() || file.size === 0; } catch { return true; } })).toEqual([]);
  const loaded = await loadConfigFromFile({ command: 'serve', mode: 'test' }, resolve(root, 'vitest.config.ts'));
  const configuration = loaded?.config as { test?: { include?: string[]; exclude?: string[] } };
  expect(configuration?.test).toBeDefined();
  const selected = new Set(globSync(configuration.test?.include ?? configDefaults.include,
    { cwd: root, exclude: configuration.test?.exclude ?? configDefaults.exclude }));
  expect(expected.filter(name => !selected.has(name))).toEqual([]);
  const full = parse(readFileSync(resolve(root, '.github/workflows/ci.yml'), 'utf8')).jobs.test;
  expect(full.if).toBe('${{ !inputs.package_only }}');
  const shardIds: number[] = full.strategy.matrix.shard;
  const testShard = full.steps.find((step: { name?: string }) => step.name === 'Test shard');
  expect(testShard?.run).toContain('run-root-shard.mjs "${{ matrix.shard }}/' + shardIds.length + '"');
  // Planning also guards stale old-path entries when this test runs in PR CI.
  const workerArg = Number(/run-root-shard\.mjs\s+"[^"]+"\s+[^\n]+?\s+(\d+)(?:\s|$)/.exec(testShard.run)![1]);
  const { shards, maxWorkers } = planRootShards(root, shardIds.length, workerArg);
  expect(shards).toHaveLength(shardIds.length);
  expect(maxWorkers).toBe(workerArg);
  expect(maxWorkers).toBe(prWorkers);
  const tracked = new Set(execFileSync('git', ['ls-files', '-z', '--', 'packages'], { cwd: root, encoding: 'utf8' }).split('\0'));
  expect(shards.flat().sort()).toEqual([...selected].filter(name => tracked.has(name)).sort());
  const pr = parse(readFileSync(resolve(root, '.github/workflows/pr.yml'), 'utf8')).jobs;
  const groups: number[] = pr.tests.strategy.matrix.group;
  expect(groups.length).toBeGreaterThan(0);
  expect(groups).toEqual(Array.from({ length: groups.length }, (_, index) => index + 1));
  expect(pr.checks.name).toBe('typecheck · test · build');
  expect(pr.checks.needs).toContain('tests');
}, 5000);
