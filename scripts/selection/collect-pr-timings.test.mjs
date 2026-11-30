// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseGroupLog } from './collect-pr-timings.mjs';

const log = [
  'Running ordinary phase: 2 files (maxWorkers=3)',
  '✓ packages/a/src/a.test.ts (1 test) 500ms',
  '↓ packages/a/src/b.test.ts (1 test | 1 skipped)',
  'Duration 2.00s (transform 1ms)',
  'Running serial phase: 1 files (maxWorkers=1)',
  '✓ packages/a/src/c.test.ts (1 test) 900ms',
  'Duration 1.10s (transform 1ms)',
].join('\n');

test('collects reported file times separately for each phase', () => {
  const phases = parseGroupLog(log);
  assert.equal(phases.ordinary.expected, 2);
  assert.equal(phases.ordinary.files['packages/a/src/a.test.ts'].ms, 500);
  assert.equal(phases.ordinary.files['packages/a/src/b.test.ts'].ms, null);
  assert.equal(phases.serial.files['packages/a/src/c.test.ts'].ms, 900);
  assert.equal(phases.serial.duration, 1.1);
});

test('rejects missing file lines, duplicate files, and unfinished phases', () => {
  assert.throws(() => parseGroupLog(log.replace('2 files', '3 files')), /incomplete/i);
  assert.throws(() => parseGroupLog(log.replace('packages/a/src/b.test.ts', 'packages/a/src/a.test.ts')), /duplicate/i);
  assert.throws(() => parseGroupLog(log.replace('Duration 1.10s (transform 1ms)', '')), /incomplete/i);
});
