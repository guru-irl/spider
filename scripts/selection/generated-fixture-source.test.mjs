// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { canShareFixtureSource } from '../generated-fixture-source.mjs';

test('generated entries share only when their imports are independent of fixture paths', async () => {
  const root = resolve('.');
  assert.equal(await canShareFixtureSource(`import { x } from ${JSON.stringify(join(root, 'packages/herdr/src/feed/publisher.ts'))}; console.log(x)`, root), true);
  assert.equal(await canShareFixtureSource("import './dependency.js'", root), false);
  assert.equal(await canShareFixtureSource('await import(name)', root), false);
  assert.equal(await canShareFixtureSource("const x = require('./dependency.js')", root), false);
  assert.equal(await canShareFixtureSource("import 'fixture-local-package'", root), false);
  assert.equal(await canShareFixtureSource("new URL('./asset', import.meta.url)", root), false);
  assert.equal(await canShareFixtureSource("import '/outside/fixture.ts'", root), false);
});

test('generated entries do not share through a symlink outside the checkout', async () => {
  const scratch = resolve('.spider/scratch'); await mkdir(scratch, { recursive: true });
  const temp = await mkdtemp(join(scratch, 'generated-source-'));
  try {
    const root = join(temp, 'repo'); await mkdir(join(root, 'packages'), { recursive: true });
    const outside = join(temp, 'outside.ts'); await writeFile(outside, 'export const value = 1;');
    const link = join(root, 'packages/link.ts'); await symlink(outside, link);
    assert.equal(await canShareFixtureSource(`import { value } from ${JSON.stringify(link)};`, root), false);
  } finally { await rm(temp, { recursive: true, force: true }); }
});
