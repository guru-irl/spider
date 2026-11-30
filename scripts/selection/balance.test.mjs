// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { calibratedDurations, partitionPrFiles } from './balance.mjs';

test('balances three workers and the serial tail without changing the selected files', () => {
  const ordinary = [4, 30, 8, 10, 8, 5, 18, 26, 1, 26].map((ms, i) => [`o${i}`, ms]);
  const serial = [20, 21, 18].map((ms, i) => [`s${i}`, ms]);
  const weights = Object.fromEntries([...ordinary, ...serial]);
  const files = Object.keys(weights);
  const oldPath = new Set(serial.map(([file]) => file));
  const coverageFiles = [...files, 'unknown-ordinary', 'unknown-serial'];
  const coverageGroups = partitionPrFiles(coverageFiles, weights, 2, new Set([...oldPath, 'unknown-serial']), 3);
  assert.deepEqual(coverageGroups.flat().sort(), coverageFiles.sort());
  const groups = partitionPrFiles(files, weights, 2, oldPath, 3);
  assert.deepEqual(groups.flat().sort(), files.sort());
  const finish = group => {
    const workers = [0, 0, 0];
    let tail = 0;
    for (const file of group) {
      if (oldPath.has(file)) { tail += weights[file]; continue; }
      const slot = workers.indexOf(Math.min(...workers));
      workers[slot] += weights[file];
    }
    return Math.max(...workers) + tail;
  };
  assert.ok(Math.max(...groups.map(finish)) <= 56, 'the slowest group must finish within 56 time units');
});

test('uses the median weight for files without recorded durations', () => {
  const groups = partitionPrFiles(['a', 'b', 'c', 'unknown1', 'unknown2'], { a: 10, b: 6, c: 2 }, 2, new Set(), 1);
  assert.deepEqual(groups, [['a', 'unknown2'], ['b', 'unknown1', 'c']]);
});

test('keeps groups deterministic for tied weights and unknown files regardless of input order', () => {
  const files = ['a', 'b', 'c', 'd', 'e', 'f', 'unknown1', 'unknown2', 'unknown3', 'unknown4'];
  const weights = { a: 10, b: 10, c: 10, d: 10, e: 10, f: 10 };
  const serial = new Set(['a', 'b', 'c', 'unknown1', 'unknown2', 'unknown3']);
  const expected = partitionPrFiles(files, weights, 3, serial, 3);
  for (let i = 0; i < files.length; i++) {
    const rotated = [...files.slice(i), ...files.slice(0, i)];
    assert.deepEqual(partitionPrFiles(rotated, weights, 3, serial, 3), expected);
    assert.deepEqual(partitionPrFiles(rotated.reverse(), weights, 3, serial, 3), expected);
  }
});

test('adjusts observed PR times when newer map timings change', () => {
  const map = { a: 200, b: 300, c: 500, d: 0 };
  const calibration = { a: [100, 100], b: [20, 0], d: [7, 0], e: [80, 100] };
  assert.deepEqual(calibratedDurations(map, calibration, true), { a: 189.2, b: 20, c: 365, d: 7, e: 80 });
});

test('retains a bounded historical contribution when case spans collapse or grow', () => {
  const durations = { a: 0, b: 1000 };
  const calibration = { a: [100, 100], b: [100, 100] };
  assert.deepEqual(calibratedDurations(durations, calibration, true), { a: 40, b: 306 });
});

test('uses observed PR times and unscaled fallback weights when no map exists', () => {
  assert.deepEqual(calibratedDurations({ a: 11, b: 12 }, { a: [20, 40] }, false), { a: 20, b: 12 });
});

test('rejects invalid group and worker counts', () => {
  assert.throws(() => partitionPrFiles([], {}, 0, new Set(), 3), /count/);
  assert.throws(() => partitionPrFiles([], {}, 5, new Set(), 0), /workers/);
});
