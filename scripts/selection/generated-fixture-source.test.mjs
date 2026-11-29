// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { canShareFixtureSource } from '../generated-fixture-source.mjs';

test('generated entries share only when their imports are independent of fixture paths', async () => {
  const root = resolve('.');
  assert.equal(await canShareFixtureSource(`import { x } from ${JSON.stringify(join(root, 'packages/herdr/src/example.ts'))}; console.log(x)`, root), true);
  assert.equal(await canShareFixtureSource("import './dependency.js'", root), false);
  assert.equal(await canShareFixtureSource('await import(name)', root), false);
  assert.equal(await canShareFixtureSource("const x = require('./dependency.js')", root), false);
  assert.equal(await canShareFixtureSource("import 'fixture-local-package'", root), false);
  assert.equal(await canShareFixtureSource("new URL('./asset', import.meta.url)", root), false);
  assert.equal(await canShareFixtureSource("import '/outside/fixture.ts'", root), false);
});
