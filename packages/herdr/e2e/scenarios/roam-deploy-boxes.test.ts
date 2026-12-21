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
  const { startBox, observeBox, observeWriters } = await import('../fixtures/deploy-box-fleet.js');
  const packages = await boxPackages(suite);
  const { box, hub } = await startBox(suite, packages);
  const before = await observeBox(suite, packages, box);
  await suite.evidence('before-staging.json', before);
  const entry = await packages.stage(box.site.root);
  await packages.verify(box.site.root);

  // No Darwin owner exists here. A Linux hub cannot even draft the required
  // manager policy. Do not synthesize an approval, route or snapshot receipt.
  const out = join(hub.root, 'draft.json');
  const refusal = await suite.invoke(packages.node, [entry, 'roam', 'deploy-policy', 'draft', '--machine', hub.machineId, '--out', out],
    { HOME: hub.core.env.HOME, PATH: '/usr/bin:/bin', SPIDER_GLOBAL_ROOT: hub.root, PI_CODING_AGENT_DIR: hub.agent }, hub.root);
  expect(refusal.exitCode, refusal.stderr).toBe(1);
  // Node 22 writes its SQLite warning to the same diagnostic stream as the CLI.
  const sqlite = /^\(node:\d+\) ExperimentalWarning: SQLite is an experimental feature and might change at any time\n\(Use `node --trace-warnings \.\.\.` to show where the warning was created\)\n/m;
  expect(refusal.stderr.replace(sqlite, '')).toBe('snapshot-restarters\n');
  expect(refusal.stdout).toBe('');
  for (const file of [out, join(hub.root, 'roam/deploy/active.json'), join(hub.root, 'roam/deploy/approval-attempts')]) {
    await expect(lstat(file)).rejects.toMatchObject({ code: 'ENOENT' });
  }

  // Corrupt only the inactive worker. Prove the prior positive readback
  // detects a same-size change, rather than merely checking that the file exists.
  const changed = await readFile(entry);
  changed[changed.length - 1] ^= 1;
  await writeFile(entry, changed);
  await expect(packages.verify(box.site.root)).rejects.toThrow('stage-unverified');
  const after = await observeBox(suite, packages, box);
  expect(after).toEqual(before);
  await suite.evidence('after-staging.json', after);
  await observeWriters(suite, packages, box, before);
}

export const scenarios: readonly ScenarioDefinition[] = [
  { id: storyId('R26-box'), title: 'stage the packed candidate beside an isolated live Ledger v14 site', tiers: ['headless'],
    script: { scripts: { seed: [{ steps: [{ text: 'recorded' }] }] } }, run: qualify },
];
registerScenarios(scenarios);
