import assert from 'node:assert/strict';
import { test } from 'node:test';
import { verifyRuns } from './check-determinism.mjs';

const files = ['banner.png', 'herdr.png', 'roaming.png', 'skills.png', 'agents-table.png', 'run-view.png', 'transcript.png', 'ledger.png', 'status.png', 'decisions.png', 'routing-tree.png', 'routing.png', 'usage.png'];
const good = () => Object.fromEntries(files.map((file, i) => [file, `hash-${i}`]));

test('accepts four identical runs', () => {
  assert.doesNotThrow(() => verifyRuns([good(), good(), good(), good()]));
});

test('checks only the selected banner and rejects a changed or missing banner', () => {
  const banner = { 'banner.png': 'same' };
  assert.doesNotThrow(() => verifyRuns([banner, banner, banner, banner], ['banner.png']));
  assert.throws(() => verifyRuns([banner, banner, { 'banner.png': 'different' }, banner], ['banner.png']), /banner\.png/);
  assert.throws(() => verifyRuns([banner, banner, {}, banner], ['banner.png']), /banner\.png/);
});

test('checks optional PNGs present in any run, including one missing from the first render', () => {
  const withExtra = () => ({ ...good(), 'extra.png': 'extra' });
  assert.doesNotThrow(() => verifyRuns([withExtra(), withExtra(), withExtra(), withExtra()]));
  assert.throws(() => verifyRuns([good(), withExtra(), withExtra(), withExtra()]), /extra\.png/);
  assert.throws(() => verifyRuns([withExtra(), withExtra(), { ...withExtra(), 'extra.png': 'changed' }, withExtra()]), /extra\.png/);
});

test('rejects a changed or missing screenshot in any run', () => {
  for (const file of files) {
    const changed = good();
    changed[file] = 'different';
    assert.throws(() => verifyRuns([good(), good(), changed, good()]), new RegExp(file));
    const missing = good();
    delete missing[file];
    assert.throws(() => verifyRuns([missing, good(), good(), good()]), new RegExp(file));
  }
  assert.throws(() => verifyRuns([good(), good(), good()]));
});
