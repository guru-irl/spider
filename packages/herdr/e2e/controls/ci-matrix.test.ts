// SPDX-License-Identifier: MIT
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
// @ts-ignore Runtime-tested JavaScript workflow boundary.
import { storyMatrix } from './ci-matrix.mjs';
// @ts-ignore Runtime-tested JavaScript runner boundary.
import { parseOptions, storyWorkers } from '../../../../scripts/herdr-e2e.mjs';

type Group = { stories: string; timeout: number; legacy: boolean; deployed?: boolean };
const matrixFor = (input: string): Group[] => storyMatrix(input).include;
const config = JSON.parse(readFileSync('packages/herdr/e2e/controls/ci-stories.json', 'utf8')) as {
  stories: string[]; legacyIntercom: { stories: string[] };
};

it.each([
  ['', config.stories],
  [' R04, S01, R14 ', ['R04', 'S01', 'R14']],
  ['R10,R11,R14,R18,R24-route,R22', ['R10', 'R11', 'R14', 'R18', 'R24-route', 'R22']],
  ['R24,R24-old-hub,R24-old-box', ['R24', 'R24-old-hub', 'R24-old-box']],
] as const)('packs %j into two deterministic jobs without dropping stories', (input, requested) => {
  const groups = matrixFor(input);
  expect(groups).toHaveLength(2);
  expect(groups).toEqual(matrixFor(input));
  expect(groups.flatMap(group => group.stories.split(',')).sort()).toEqual([...requested].sort());
  for (const { stories, legacy } of groups) {
    const ids = stories.split(',');
    expect(legacy).toBe(ids.some(id => config.legacyIntercom.stories.includes(id)));
  }
});

it('balances the default set and budgets for cleanup and upload in both jobs', () => {
  const groups = matrixFor('');
  expect(groups).toEqual([
    { stories: 'R10,R11,R24', timeout: 12, legacy: false },
    { stories: 'R18,R18-return,R24-route', timeout: 10, legacy: false },
  ]);
  for (const id of groups.flatMap(group => group.stories.split(','))) {
    const options = parseOptions(['--built', '--tier', 'headless', '--story', id], {});
    expect(options.ids).toEqual([id]);
    expect(storyWorkers(options)).toBe(1);
  }
});

it.each([
  ['R24', 3, false], ['R24-route', 3, false], ['R22', 5, false],
  ['R23', 5, false], ['R14', 2, false], ['R10', 5, false],
] as const)('keeps the single-story job for %s', (stories, timeout, legacy) => {
  expect(matrixFor(stories)).toEqual([{ stories, timeout, legacy }]);
});

it('prepares the live-version package for either mixed-build orientation', () => {
  const groups = matrixFor('R24-upgrade-hub,R24-upgrade-box');
  expect(groups.flatMap(group => group.stories.split(',')).sort()).toEqual(['R24-upgrade-box', 'R24-upgrade-hub']);
  expect(groups.every(group => group.deployed === true && !group.legacy)).toBe(true);
  expect(matrixFor('R24')[0].deployed).not.toBe(true);
});

it('gives R24-latency a dedicated job in an explicit mixed request', () => {
  const groups = matrixFor('R24,R24-latency,R24-old-hub,R24-old-box');
  expect(groups).toEqual([
    { stories: 'R24,R24-old-hub,R24-old-box', timeout: 10, legacy: true },
    { stories: 'R24-latency', timeout: 5, legacy: false },
  ]);
});

it.each(['R02', 'R06', 'R07', 'R08', 'R12', 'R13'].flatMap(id => [id, `R18,${id}`, `${id},R18`].map(input => ({ input, id }))))(
  'rejects retired selection $input', ({ input, id }) => {
    expect(() => matrixFor(input)).toThrow(`unknown story: ${id}`);
  },
);

it.each(['R03', 'R05', 'R19', 'R99', 'R10;echo'])('refuses unknown story %s', id => {
  expect(() => matrixFor(id)).toThrow(`unknown story: ${id}`);
});

it('refuses empty list entries and repeated IDs after trimming', () => {
  expect(() => matrixFor('R10,,R14')).toThrow('Story IDs cannot be empty');
  expect(() => matrixFor('R10, R10')).toThrow('Story IDs must be unique');
});
