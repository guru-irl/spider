import assert from 'node:assert/strict';
import { test } from 'node:test';
import { verifyRuns } from './check-determinism.mjs';

const files = ['banner.png', 'herdr.png', 'roaming.png', 'skills.png', 'subagents.png', 'transcript.png', 'ledger.png', 'ledger-links.png', 'status.png', 'decisions.png', 'routing.png', 'usage.png'];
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
  const withTable = () => ({ ...good(), 'agents-table.png': 'table' });
  assert.doesNotThrow(() => verifyRuns([withTable(), withTable(), withTable(), withTable()]));
  assert.throws(() => verifyRuns([good(), withTable(), withTable(), withTable()]), /agents-table\.png/);
  assert.throws(() => verifyRuns([withTable(), withTable(), { ...withTable(), 'agents-table.png': 'changed' }, withTable()]), /agents-table\.png/);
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
