import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { createServer } from 'vite';
import * as usage from './usage.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

test('usage fixture has a coherent month of daily model usage and two balances', async () => {
  assert.equal(typeof usage.buildUsageFixture, 'function');
  const vite = await createServer({ root, configFile: false, cacheDir: join(root, '.spider/scratch/readme-test-vite'),
    server: { middlewareMode: true, hmr: false }, appType: 'custom' });
  try {
    const fixtures = await vite.ssrLoadModule('/packages/host/src/usage/__tests__/fixtures/redesign-contract.ts');
    const { overview } = usage.buildUsageFixture(fixtures);
    assert.equal(overview.range.range, 'month');
    assert.equal(overview.buckets.length, 15);
    assert.equal(overview.models.length, 4);
    assert.equal(new Set(overview.models.map(model => model.id)).size, 4);
    const modelTotals = new Map(overview.models.map(model => [model.id, 0]));
    let total = 0;
    overview.buckets.forEach((bucket, index) => {
      assert.equal(bucket.key, Date.UTC(2030, 3, 1 + index));
      assert.ok(bucket.total.credits >= 40 && bucket.total.credits <= 300);
      assert.equal(bucket.models.length, 4);
      assert.equal(bucket.models.reduce((sum, item) => sum + item.value.credits, 0), bucket.total.credits);
      for (const item of bucket.models) modelTotals.set(item.model, modelTotals.get(item.model) + item.value.credits);
      total += bucket.total.credits;
    });
    assert.equal(overview.total.credits, total);
    for (const model of overview.models) assert.equal(model.value.credits, modelTotals.get(model.id));
    assert.ok(Math.abs(overview.models.reduce((sum, model) => sum + model.share, 0) - 1) < 1e-9);
    assert.equal(overview.flow.edges.find(edge => edge.model === 'gpt-6.3-astra').role, 'other-runs');
    const roles = overview.sessions.rows[0].roles;
    assert.equal(new Set(roles.map(role => role.role)).size, roles.length);
    assert.equal(roles.reduce((sum, role) => sum + role.value.credits, 0), total);
    assert.deepEqual(overview.balances.rows.map(row => row.label), ['Work', 'Personal']);
    assert.ok(overview.balances.rows.every(row => row.used > 0 && row.allowance > row.used));
    assert.equal(overview.balances.total, overview.balances.rows.reduce((sum, row) => sum + row.used, 0));
  } finally { await vite.close(); }
});

test('usage picture is a landscape 2x capture', async () => {
  const png = await readFile(join(root, 'docs/assets/readme/usage.png'));
  assert.equal(png.readUInt32BE(16), 2160);
  assert.ok(png.readUInt32BE(20) >= 1250 && png.readUInt32BE(20) <= 1450, 'height should be near 1350 pixels');
});
