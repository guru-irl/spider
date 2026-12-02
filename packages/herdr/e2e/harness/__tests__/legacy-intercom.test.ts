// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { previousIntercomBuild } from '../../fixtures/roam-relays.js';
import { scratchRoot } from '../environment.js';
import type { Suite } from '../suite.js';

describe('previous intercom package prerequisite', () => {
  it('explains how to build a missing or incomplete package', async () => {
    const directory = mkdtempSync(join(scratchRoot(), 'legacy-prerequisite-'));
    onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
    const suite = {} as Suite;
    const missing = () => previousIntercomBuild(suite, directory);
    const expected = { name: 'HarnessError', code: 'missing-prerequisite',
      message: expect.stringContaining('bash scripts/ci/build-legacy-intercom.sh') };
    await expect(missing()).rejects.toMatchObject(expected);
    writeFileSync(join(directory, 'revision'), 'a5d68483b1953210f5d91ebeb51e9dd273511b2d\n');
    await expect(missing()).rejects.toMatchObject(expected);
  });
});
