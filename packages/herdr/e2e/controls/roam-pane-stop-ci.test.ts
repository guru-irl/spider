// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { spawnSync } from 'node:child_process';
import { expect, it } from 'vitest';
// @ts-ignore The CLI runner is JavaScript and is checked through its runtime contract.
import { parseOptions, profileIds, storyWorkers } from '../../../../scripts/herdr-e2e.mjs';

function matrixFor(input: string): { story: string; timeout: number }[] {
  const result = spawnSync(process.execPath, ['packages/herdr/e2e/controls/ci-matrix.mjs', input], { cwd: process.cwd(), encoding: 'utf8' });
  expect(result.status, result.stderr).toBe(0);
  return JSON.parse(result.stdout).include;
}

it('selects R21 without changing defaults', () => {
  expect(matrixFor('R21')).toEqual([{ story: 'R21', timeout: 5 }]);
  expect(matrixFor('').map(({ story }) => story)).toEqual(['R18', 'R10', 'R11', 'R19']);
  expect(profileIds.headless).not.toContain('R21');
  expect(parseOptions(['--tier', 'headless', '--task', 'roam'], {}).ids).not.toContain('R21');
  const explicitR21 = parseOptions(['--tier', 'headless', '--story', 'R21'], {});
  expect(storyWorkers(explicitR21)).toBe(1);
});
