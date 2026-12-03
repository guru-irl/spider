// SPDX-License-Identifier: MIT
import { readFileSync } from 'node:fs';
import { partitionFilesByPhase } from '../test-shards.ts';
import { readOldPathTests } from './old-path.mjs';
import { runPhases } from './run-phases.mjs';
import { testInventory } from './select.mjs';

export function planRootShards(root, count, maxWorkers = 2) {
  if (!Number.isSafeInteger(maxWorkers) || maxWorkers < 1) throw new Error('maxWorkers must be a positive integer');
  const inventory = testInventory(root);
  const rootFiles = new Set(inventory);
  const oldPath = readOldPathTests();
  const missing = [...oldPath].filter(file => !rootFiles.has(file));
  if (missing.length) throw new Error(`Remove deleted tests from old-path-tests.json: ${missing.join(', ')}`);
  const durations = JSON.parse(readFileSync(new URL('../test-durations.json', import.meta.url), 'utf8'));
  const shards = partitionFilesByPhase(inventory, durations, count, oldPath, maxWorkers);
  return { shards, oldPath, maxWorkers };
}

if (import.meta.main) {
  const [shard, reportFile, workersText, ...extra] = process.argv.slice(2);
  const [, indexText, countText] = /^(\d+)\/(\d+)$/.exec(shard ?? '') ?? [];
  const index = Number(indexText), count = Number(countText);
  const workers = workersText === undefined ? undefined : Number(workersText);
  if (!reportFile || extra.length || !Number.isSafeInteger(index) || !Number.isSafeInteger(count) || index < 1 || index > count
      || (workers !== undefined && (!Number.isSafeInteger(workers) || workers < 1))) {
    throw new Error('Usage: node scripts/selection/run-root-shard.mjs SHARD/COUNT REPORT [WORKERS]');
  }
  const { shards, oldPath, maxWorkers } = planRootShards(process.cwd(), count, workers);
  if (!runPhases(shards[index - 1], oldPath, { maxWorkers, reportFile })) process.exitCode = 1;
}
