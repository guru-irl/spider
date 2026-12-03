// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { onTestFinished } from 'vitest';

export function fixtureRoot(): string {
  const base = resolve('.spider/scratch');
  mkdirSync(base, { recursive: true });
  const path = mkdtempSync(join(base, 'pane-install-'));
  onTestFinished(() => rm(path, { recursive: true, force: true }));
  return realpathSync(path);
}

export async function syntheticRelease(root: string, label: string, fail = false): Promise<{ modules: string; smoke: string }> {
  const modules = join(root, 'spider-releases', label.repeat(64), 'node_modules');
  const smoke = join(root, 'native-smoke');
  for (const [name, source] of [
    ['better-sqlite3', `const mark = s => require('node:fs').appendFileSync(${JSON.stringify(smoke)}, s + '\\n');
      module.exports = class {
        constructor(db) { if (db !== ':memory:') throw Error('expected memory'); mark('open'); }
        loadExtension(path) { if (path !== 'fixture-extension') throw Error('expected extension'); mark('load'); ${fail ? "throw Error('load failed');" : ''} }
        close() { mark('close'); }
      };`],
    ['sqlite-vec', "exports.getLoadablePath = () => 'fixture-extension';"],
  ]) {
    const pkg = join(modules, name);
    await mkdir(pkg, { recursive: true, mode: 0o700 });
    await writeFile(join(pkg, 'index.js'), source);
  }
  return { modules, smoke };
}
