// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { expect, it } from 'vitest';
import { SPACE_ICON_CATALOG, SPACE_ICON_IDS } from '../../assets/space-icons/catalog.js';
import { applySpaceIconSelection, filterSpaceIcons, moveGridIndex, pruneSpaceIcons } from '../../assets/space-icons/model.js';

it('ranks exact IDs, ID prefixes, ID substrings, tag prefixes, then tag substrings', () => {
  const catalog = [
    { id: 'container', tags: ['toolbox'] }, { id: 'package', tags: ['boxes'] },
    { id: 'file-box', tags: [] }, { id: 'boxes', tags: [] }, { id: 'box', tags: [] },
  ];
  expect(filterSpaceIcons(catalog, '  BOX  ').map(({ id }: { id: string }) => id))
    .toEqual(['box', 'boxes', 'file-box', 'package', 'container']);
});

it('matches every search word across the ID and tags and preserves curated order for a blank query', () => {
  expect(filterSpaceIcons(SPACE_ICON_CATALOG, '  ')).toEqual(SPACE_ICON_CATALOG);
  expect(filterSpaceIcons(SPACE_ICON_CATALOG, 'launch ROCK').map(({ id }: { id: string }) => id)).toEqual(['rocket']);
  expect(filterSpaceIcons(SPACE_ICON_CATALOG, 'rocket not-a-tag')).toEqual([]);
});

it('clamps arrows at the first icon and the last icon in a partial row', () => {
  expect(moveGridIndex(0, 'up', 10)).toBe(0);
  expect(moveGridIndex(0, 'left', 10)).toBe(0);
  expect(moveGridIndex(0, 'down', 10)).toBe(8);
  expect(moveGridIndex(8, 'right', 10)).toBe(9);
  expect(moveGridIndex(6, 'down', 10)).toBe(9);
  expect(moveGridIndex(9, 'right', 10)).toBe(9);
  expect(moveGridIndex(9, 'up', 10)).toBe(1);
  expect(moveGridIndex(-1, 'down', 10)).toBe(0);
  expect(moveGridIndex(4, 'down', 0)).toBe(-1);
});

const spaces = [{ id: 's1' }, { id: 'ready.invalid/s2' }, { id: 'bad' }];
const machines = [{ name: null, layout: 'ready' }, { name: 'ready.invalid', layout: 'ready' }, { name: 'busy.invalid', layout: 'loading' }];
const current = { s1: 'rocket', removed: 'file-code', 'ready.invalid/s2': 'database', 'ready.invalid/removed': 'box', 'busy.invalid/s3': 'cpu', 'offline.invalid/s4': 'globe', bad: 'unlisted' };
const retained = { s1: 'rocket', 'ready.invalid/s2': 'database', 'busy.invalid/s3': 'cpu', 'offline.invalid/s4': 'globe' };

it('prunes deleted local and ready-remote spaces without forgetting loading or offline remotes', () => {
  expect(pruneSpaceIcons(current, spaces, machines, SPACE_ICON_IDS)).toEqual(retained);
  expect(current.removed).toBe('file-code');
});

it('recovers from malformed persisted icon state', () => {
  for (const invalid of [undefined, null, 42, 'rocket', ['rocket'], { s1: false }, { s1: '../chrome/x' }]) {
    expect(pruneSpaceIcons(invalid, spaces, machines, SPACE_ICON_IDS)).toEqual({});
  }
});

it('applies an override or resets only the target, without reviving pruned entries', () => {
  expect(applySpaceIconSelection(current, 's1', 'terminal', spaces, machines, SPACE_ICON_IDS)).toEqual({ ...retained, s1: 'terminal' });
  expect(applySpaceIconSelection(current, 's1', 'unlisted', spaces, machines, SPACE_ICON_IDS)).toEqual(retained);
  expect(applySpaceIconSelection(current, 's1', null, spaces, machines, SPACE_ICON_IDS)).toEqual({ 'ready.invalid/s2': 'database', 'busy.invalid/s3': 'cpu', 'offline.invalid/s4': 'globe' });
  expect(current.s1).toBe('rocket');
});
