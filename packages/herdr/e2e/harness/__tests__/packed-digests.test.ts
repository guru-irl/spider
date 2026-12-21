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
  it('records the actual digest of every declared roaming output and rejects a missing output', () => {
    const root = mkdtempSync(join(scratchRoot(), 'packed-digests-'));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const roaming = (Object.keys(roamEntries) as (keyof typeof roamEntries)[]).map(name => `dist/roam/${name}.mjs` as const);
    const other = ['dist/extension.js', 'dist/herdr/cli.mjs', 'dist/herdr/viewer.mjs', 'dist/herdr/remote-runtime.mjs',
      'dist/herdr/viewer-pi.mjs', 'dist/intercom/broker.mjs', 'scripts/package-extension.ts'];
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
    rmSync(join(root, 'dist/roam/legacy-binding.mjs'));
    expect(() => verifyPackedRoot(root)).toThrow(/packed-entry-missing.*legacy-binding/);
    const previous = verifyPreviousIntercomRoot(root);
    expect(Object.keys(previous.digests).sort()).toEqual([...other, ...roaming.filter(entry => entry !== 'dist/roam/legacy-binding.mjs')].sort());
    rmSync(join(root, 'dist/roam/cli-main.mjs'));
    expect(() => verifyPreviousIntercomRoot(root)).toThrow(/packed-entry-missing.*cli-main/);
    writeFileSync(join(root, 'dist/roam/legacy-binding.mjs'), 'restored');
    expect(() => verifyPackedRoot(root)).toThrow(/packed-entry-missing.*dist\/roam\/cli-main\.mjs/);
  });
});
