// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { expect, it } from 'vitest';
// @ts-ignore Runtime-tested JavaScript workflow boundary.
import { storyMatrix } from './ci-matrix.mjs';
// @ts-ignore The JavaScript runner boundary is exercised at runtime.
import { parseOptions, profileIds, storyWorkers } from '../../../../scripts/herdr-e2e.mjs';

it('selects R20 as a one-worker opt-in', () => {
  expect(storyMatrix('R20').include).toEqual([{ stories: 'R20', timeout: 5, legacy: false, name: 'R20' }]);
  const defaults: { stories: string }[] = storyMatrix('').include;
  const defaultIds = defaults.flatMap(group => group.stories.split(','));
  expect(defaultIds).not.toContain('R20');
  expect(profileIds.headless).not.toContain('R20');
  const roamTaskIds = parseOptions(['--tier', 'headless', '--task', 'roam'], {}).ids;
  expect(roamTaskIds).not.toContain('R20');
  const explicitR20 = parseOptions(['--tier', 'headless', '--story', 'R20'], {});
  expect(storyWorkers(explicitR20)).toBe(1);
});
