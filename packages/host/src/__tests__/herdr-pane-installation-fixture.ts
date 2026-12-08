// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { onTestFinished } from 'vitest';
import { createPaneReleaseFixture } from '../../../herdr/src/__tests__/fixtures/pane-release-layout.js';

export function fixtureRoot(): string {
  const base = resolve('.spider/scratch');
  mkdirSync(base, { recursive: true });
  const path = mkdtempSync(join(base, 'pane-install-'));
  onTestFinished(() => rm(path, { recursive: true, force: true }));
  return realpathSync(path);
}

export async function syntheticRelease(root: string, label: string, fail = false): Promise<{ modules: string; smoke: string }> {
  const { nativeModules, smokeLog } = await createPaneReleaseFixture(root, { label: label.repeat(64), failNative: fail });
  return { modules: nativeModules, smoke: smokeLog };
}
