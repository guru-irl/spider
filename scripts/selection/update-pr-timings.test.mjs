// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { timingCalibration } from './update-pr-timings.mjs';

const run = files => ({ selected: Object.keys(files).length, groups: {
  1: { phases: { ordinary: { expected: Object.keys(files).length, files } } },
} });
const file = ms => ({ ms });

test('takes the median untraced file time and retains its map reference', () => {
  const observed = { one: run({ a: file(10), b: file(null) }), two: run({ a: file(30), b: file(80) }) };
  assert.deepEqual(timingCalibration(observed, { tests: { a: { ms: 50 } } }), { a: [20, 50], b: [80, 0] });
});

test('refuses incomplete or duplicate group records', () => {
  const incomplete = run({ a: file(10) });
  incomplete.selected = 2;
  assert.throws(() => timingCalibration({ one: incomplete }, { tests: {} }), /incomplete/i);
  const duplicate = run({ a: file(10) });
  duplicate.groups[2] = { phases: { serial: { expected: 1, files: { a: file(10) } } } };
  duplicate.selected = 2;
  assert.throws(() => timingCalibration({ one: duplicate }, { tests: {} }), /duplicate/i);
});
