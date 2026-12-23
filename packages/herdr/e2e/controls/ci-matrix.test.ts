// SPDX-License-Identifier: MIT
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
// @ts-ignore Runtime-tested JavaScript workflow boundary.
import { storyMatrix } from './ci-matrix.mjs';
// @ts-ignore Runtime-tested JavaScript runner boundary.
import { parseOptions, storyWorkers } from '../../../../scripts/herdr-e2e.mjs';

type Group = { stories: string; timeout: number; legacy: boolean };
const matrixFor = (input: string): Group[] => storyMatrix(input).include;
const config = JSON.parse(readFileSync('packages/herdr/e2e/controls/ci-stories.json', 'utf8')) as {
  stories: string[]; legacyIntercom: { stories: string[] };
};

it.each([
  ['', config.stories],
  [' R04, S01, R14 ', ['R04', 'S01', 'R14']],
  ['R10,R11,R14,R18,R19,R22,H-relay-poll', ['R10', 'R11', 'R14', 'R18', 'R19', 'R22', 'H-relay-poll']],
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
    { stories: 'R18,R18-return,R10', timeout: 12, legacy: false },
    { stories: 'R11,R19,R24', timeout: 10, legacy: true },
  ]);
  for (const id of groups.flatMap(group => group.stories.split(','))) {
    const options = parseOptions(['--built', '--tier', 'headless', '--story', id], {});
    expect(options.ids).toEqual([id]);
    expect(storyWorkers(options)).toBe(1);
  }
});

it.each([
  ['R24', 3, false], ['R19', 3, true], ['R22', 5, true], ['H-relay-poll', 5, true],
  ['R23', 5, false], ['R14', 2, false], ['R10', 5, false],
] as const)('keeps the single-story job for %s', (stories, timeout, legacy) => {
  expect(matrixFor(stories)).toEqual([{ stories, timeout, legacy }]);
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

it.each(['R03', 'R05', 'R99', 'R10;echo'])('refuses unknown story %s', id => {
  expect(() => matrixFor(id)).toThrow(`unknown story: ${id}`);
});

it('refuses empty list entries and repeated IDs after trimming', () => {
  expect(() => matrixFor('R10,,R14')).toThrow('Story IDs cannot be empty');
  expect(() => matrixFor('R10, R10')).toThrow('Story IDs must be unique');
});
