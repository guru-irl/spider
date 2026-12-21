// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { lstat, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect } from 'vitest';
import { registerScenarios, storyId, type ScenarioDefinition } from '../harness/scenario.js';
import type { Suite } from '../harness/suite.js';

async function qualify(suite: Suite): Promise<void> {
  // Discovery imports every story. Keep deploy and its native dependencies out of unrelated tiers.
  const { boxPackages } = await import('../fixtures/deploy-box-package.js');
  const { startBoxes, observeBox } = await import('../fixtures/deploy-box-fleet.js');
  const packages = await boxPackages(suite);
  const { boxes, hub } = await startBoxes(suite, packages);
  const observe = async () => {
    const observations = [];
    for (const box of boxes) observations.push(await observeBox(suite, packages, box));
    return observations;
  };
  const before = await observe();
  expect(before).toHaveLength(7);
  for (const field of ['machine', 'root', 'core', 'session', 'pid', 'broker'] as const) {
    expect(new Set(before.map(row => row[field])).size, field).toBe(7);
  }
  await suite.evidence('before-staging.json', before);
  const entries = [];
  for (const { site } of boxes) {
    entries.push(await packages.stage(site.root));
    await packages.verify(site.root);
  }
  expect(new Set(entries).size).toBe(7);

  // No Darwin owner exists here. A Linux hub cannot even draft the required
  // manager policy. Do not synthesize an approval, route or snapshot receipt.
  const out = join(hub.root, 'draft.json');
  const refusal = await suite.invoke(packages.node, [entries[0], 'roam', 'deploy-policy', 'draft', '--machine', hub.machineId, '--out', out],
    { HOME: hub.core.env.HOME, PATH: '/usr/bin:/bin', SPIDER_GLOBAL_ROOT: hub.root, PI_CODING_AGENT_DIR: hub.agent }, hub.root);
  expect(refusal.exitCode, refusal.stderr).toBe(1);
  // Node 22 writes its SQLite warning to the same diagnostic stream as the CLI.
  const sqlite = /^\(node:\d+\) ExperimentalWarning: SQLite is an experimental feature and might change at any time\n\(Use `node --trace-warnings \.\.\.` to show where the warning was created\)\n/m;
  expect(refusal.stderr.replace(sqlite, '')).toBe('snapshot-restarters\n');
  expect(refusal.stdout).toBe('');
  for (const file of [out, join(hub.root, 'roam/deploy/active.json'), join(hub.root, 'roam/deploy/approval-attempts')]) {
    await expect(lstat(file)).rejects.toMatchObject({ code: 'ENOENT' });
  }

  // Corrupt only the last inactive worker. Prove the prior positive readback
  // detects a same-size change, rather than merely checking that the file exists.
  const last = entries[6], changed = await readFile(last);
  changed[changed.length - 1] ^= 1;
  await writeFile(last, changed);
  await expect(packages.verify(boxes[6].site.root)).rejects.toThrow('stage-unverified');
  await packages.verify(boxes[0].site.root);
  const after = await observe();
  expect(after).toEqual(before);
  await suite.evidence('after-staging.json', after);
  console.log(`R26-box: 7 verified Linux stages, changed worker refused, 7 unchanged v14 owners and brokers. No fleet trial.`);
}

export const scenarios: readonly ScenarioDefinition[] = [
  { id: storyId('R26-box'), title: 'stage the packed Linux candidate beside seven live Ledger v14 sites', tiers: ['headless'], run: qualify },
];
registerScenarios(scenarios);
