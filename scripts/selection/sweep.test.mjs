// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { git, selectTests } from './select.mjs';
import * as sweep from './sweep.mjs';

test('reuses package rule matches without sharing them across inventories', { timeout: 5000 }, async () => {
  const testPatternCache = new WeakMap();
  const [first, second] = ['a', 'b'].map(id => `packages/example/src/${id}.test.ts`);
  const record = { result: 'passed', reads: [], unresolved: [], ms: 1 };
  const select = (inventory, file, cache) => selectTests({
    head: 'head', inventory, changes: [{ file, status: 'M' }], testPatternCache: cache,
    map: { files: [], tests: Object.fromEntries(inventory.map(test => [test, record])) },
  });
  const [pathA, pathB] = ['guide-a', 'guide-b'].map(name => `packages/example/skills/${name}.md`);
  const inventory = [first];
  await select(inventory, pathA, testPatternCache);
  const matches = testPatternCache.get(inventory);
  const entry = [...matches.values()].find(tests => tests.includes(first));
  assert.ok(entry, 'the resolved package rule is cached');
  const cached = await select(inventory, pathB, testPatternCache);
  assert.deepEqual(cached, await select(inventory, pathB));
  assert.ok([...matches.values()].includes(entry), 'the second input reused the cached matches');
  const other = [second];
  const otherResult = await select(other, pathB, testPatternCache);
  assert.ok(otherResult.selected[second]?.some(reason => reason.startsWith('skills:')));
  assert.deepEqual(otherResult, await select(other, pathB));
});

test('reports a tracked input when its quoting test was not selected', { timeout: 5000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'named-input-sweep-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const testFile = 'packages/example/src/probe.test.ts';
  mkdirSync(join(root, 'packages/example/src'), { recursive: true });
  writeFileSync(join(root, testFile), "const input = 'unique-sweep-input.json';\n");
  writeFileSync(join(root, 'unique-sweep-input.json'), '{}');
  git(root, 'init', '--quiet');
  git(root, 'add', '--', testFile, 'unique-sweep-input.json');
  git(root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', 'commit', '--quiet', '-m', 'fixture');

  const result = await sweep.sweepNamedInputs(root, { namedBy: () => [] });
  assert.deepEqual(result, {
    pathCount: 1, testCount: 1, misses: [`unique-sweep-input.json -> ${testFile}`],
  });
});
