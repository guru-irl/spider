// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { selectTests } from './select.mjs';

const options = { head: '1'.repeat(40), inventory: [], changes: [], map: null, fallback: 'test' };

test('imports the selector without its snapshot, but reports a missing snapshot when selecting', () => {
  const root = mkdtempSync(join(tmpdir(), 'selector-calibration-'));
  try {
    cpSync(new URL('.', import.meta.url), join(root, 'selection'), { recursive: true });
    cpSync(new URL('../test-shards.ts', import.meta.url), join(root, 'test-shards.ts'));
    rmSync(join(root, 'selection', 'pr-timings.json'));
    const moduleUrl = pathToFileURL(join(root, 'selection', 'select.mjs')).href;
    const script = `import { selectTests } from ${JSON.stringify(moduleUrl)};
      console.log('import succeeded');
      try { await selectTests(${JSON.stringify(options)}); process.exitCode = 1; }
      catch (error) { if (error.code !== 'ENOENT') throw error; console.log('snapshot missing'); }`;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /import succeeded\nsnapshot missing/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('rejects malformed calibration entries and names the bad file', async () => {
  for (const value of [[1], [1, 2, 3], [1, -1], [Infinity, 2], [NaN, 2], ['1', 2], null]) {
    await assert.rejects(selectTests({ ...options, prCalibration: { 'bad.test.ts': value } }), /bad\.test\.ts/);
  }
  await assert.rejects(selectTests({ ...options, prCalibration: [] }), /calibration/i);
});

test('rejects a malformed snapshot when the selector reads its default', () => {
  const root = mkdtempSync(join(tmpdir(), 'selector-calibration-'));
  try {
    cpSync(new URL('.', import.meta.url), join(root, 'selection'), { recursive: true });
    cpSync(new URL('../test-shards.ts', import.meta.url), join(root, 'test-shards.ts'));
    writeFileSync(join(root, 'selection', 'pr-timings.json'), '{"bad.test.ts":[1,1e999]}');
    const moduleUrl = pathToFileURL(join(root, 'selection', 'select.mjs')).href;
    const script = `import { selectTests } from ${JSON.stringify(moduleUrl)};
      try { await selectTests(${JSON.stringify(options)}); process.exitCode = 1; }
      catch (error) { if (!error.message.includes('bad.test.ts')) throw error; }`;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
