// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import roamEntries from '../../../../../scripts/roam-entries.json' with { type: 'json' };
import { scratchRoot } from '../environment.js';
import { verifyPackedRoot, verifyPreviousIntercomRoot } from '../pack.js';

describe('packed roaming output evidence', () => {
  it('accepts a current package without the old soak but still requires it in the pinned package', () => {
    const root = mkdtempSync(join(scratchRoot(), 'packed-current-'));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const entries = ['dist/extension.js', 'dist/herdr/cli.mjs', 'dist/herdr/viewer.mjs', 'dist/herdr/remote-runtime.mjs',
      'dist/herdr/viewer-pi.mjs', 'dist/intercom/broker.mjs', 'packages/herdr/assets/mods/spider-panel/main.js', 'scripts/package-extension.ts',
      ...Object.keys(roamEntries).filter(name => name !== 'relay-soak').map(name => `dist/roam/${name}.mjs`)];
    for (const entry of entries) {
      mkdirSync(dirname(join(root, entry)), { recursive: true });
      writeFileSync(join(root, entry), `bytes of ${entry}`);
    }
    writeFileSync(join(root, 'package.json'), JSON.stringify({ files: [], pi: { extensions: ['./scripts/package-extension.ts'] } }));
    expect(() => verifyPackedRoot(root)).not.toThrow();
    expect(() => verifyPreviousIntercomRoot(root)).toThrow(/packed-entry-missing.*relay-soak/);
    writeFileSync(join(root, 'dist/roam/relay-soak.mjs'), 'old soak');
    expect(verifyPreviousIntercomRoot(root).digests['dist/roam/relay-soak.mjs']).toBe(createHash('sha256').update('old soak').digest('hex'));
  });

  it('records the actual digest of every declared roaming output and rejects a missing output', () => {
    const root = mkdtempSync(join(scratchRoot(), 'packed-digests-'));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const roaming = (Object.keys(roamEntries) as (keyof typeof roamEntries)[]).map(name => `dist/roam/${name}.mjs` as const);
    const other = ['dist/extension.js', 'dist/herdr/cli.mjs', 'dist/herdr/viewer.mjs', 'dist/herdr/remote-runtime.mjs',
      'dist/herdr/viewer-pi.mjs', 'dist/intercom/broker.mjs', 'packages/herdr/assets/mods/spider-panel/main.js', 'scripts/package-extension.ts'];
    for (const entry of [...other, ...roaming]) {
      mkdirSync(dirname(join(root, entry)), { recursive: true });
      writeFileSync(join(root, entry), `bytes of ${entry}`);
    }
    writeFileSync(join(root, 'package.json'), JSON.stringify({ files: [], pi: { extensions: ['./scripts/package-extension.ts'] } }));
    const packed = verifyPackedRoot(root);
    for (const entry of roaming) {
      const digest = createHash('sha256').update(`bytes of ${entry}`).digest('hex');
      expect(packed.digests[entry]).toBe(digest);
    }
    writeFileSync(join(root, 'dist/roam/relay-soak.mjs'), 'old soak');
    const previous = verifyPreviousIntercomRoot(root);
    expect(Object.keys(previous.digests).sort()).toEqual([...other.filter(entry => !entry.startsWith('packages/')), ...roaming, 'dist/roam/relay-soak.mjs'].sort());
    rmSync(join(root, 'dist/roam/cli-main.mjs'));
    expect(() => verifyPreviousIntercomRoot(root)).toThrow(/packed-entry-missing.*cli-main/);
    expect(() => verifyPackedRoot(root)).toThrow(/packed-entry-missing.*dist\/roam\/cli-main\.mjs/);
  });
});
