import assert from 'node:assert/strict';
import { test } from 'node:test';
import { verifyRuns } from './check-determinism.mjs';

const files = ['banner.png', 'herdr.png', 'roaming.png', 'skills.png', 'subagents.png', 'transcript.png', 'decisions-status.png'];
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
