// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { git } from './select.mjs';
import * as sweep from './sweep.mjs';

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
