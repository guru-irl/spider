// SPDX-License-Identifier: MIT
import { expect, it } from 'vitest';
import { orderSpaceAgents } from '../../assets/shared/navigation.js';

type Origin = readonly [left: number, top: number, height?: number];
const grid: Record<string, Origin> = { A: [0, 0], B: [0, 0.5], C: [0.5, 0], D: [0.5, 0.5] };
const lShape: Record<string, Origin> = { A: [0, 0], B: [0, 0.5], C: [0.5, 0, 1] };
const rect = ([left, top, height = 0.5]: Origin) => ({ left, top, width: 0.5, height });
const pane = (id: string, origin?: Origin | null, tab = 'grid') => ({
  pane: `pane-${id}`, tab, ...(origin === undefined ? {} : { rect: origin === null ? null : rect(origin) }),
});
const agent = (address: string, tab = 'grid', tab_index = 1) => ({
  address, space: 'work', tab, tab_index, pane: `pane-${address}`,
});
const work = { id: 'work', tabs: [{ id: 'grid', index: 1 }] };
const ids = (rows: readonly { address: string }[]) => rows.map(row => row.address).join('');

it.each([
  ['a column-first grid', 'ABCD', grid, 'ACBD'],
  ['a row-first grid', 'ACBD', grid, 'ACBD'],
  ['an L-shaped split', 'ABC', lShape, 'ACB'],
] as const)('reads %s left to right, then top to bottom', (_name, tree, origins, want) => {
  const agents = [...tree].map(id => agent(id));
  const panes = [...tree].map(id => pane(id, origins[id]));
  expect(ids(orderSpaceAgents(agents, { agents, panes, spaces: [work] }))).toBe(want);
  expect(ids(agents)).toBe(tree);
});

it('groups nearly aligned tops without letting a row drift downward', () => {
  const agents = [...'ABC'].map(id => agent(id));
  const panes = [pane('A', [0, 0.04]), pane('B', [0.25, 0.02]), pane('C', [0.5, 0])];
  expect(ids(orderSpaceAgents(agents, { agents, panes, spaces: [work] }))).toBe('BCA');
});

it('preserves incoming order for agents tied at the same row and left edge', () => {
  const agents = [...'BA'].map(id => agent(id));
  const panes = [pane('A', [0, 0.4]), pane('B', [0, 0.41])];
  expect(ids(orderSpaceAgents(agents, { agents, panes, spaces: [work] }))).toBe('BA');
});

it.each([
  ['no rectangles', [pane('A'), pane('B'), pane('C'), pane('D')]],
  ['a missing rectangle', [pane('A', grid.A), pane('B', grid.B), pane('C', null), pane('D', grid.D)]],
] as const)('uses pane tree order instead of registration order with %s', (_name, panes) => {
  const agents = [...'DCBA'].map((id, seq) => ({ ...agent(id), seq }));
  expect(ids(orderSpaceAgents(agents, { agents, panes, spaces: [work] }))).toBe('ABCD');
});

it('falls back if a pinned agent pane in the tab lacks geometry', () => {
  const members = [...'ABC'].map(id => agent(id));
  const agents = [...members, { ...agent('P'), pinned: true }];
  const panes = [pane('A', lShape.A), pane('B', lShape.B), pane('C', lShape.C), pane('P')];
  expect(ids(orderSpaceAgents(members, { agents, panes, spaces: [work] }))).toBe('ABC');
});

it('uses tab strip indices before pane order, independently for each tab', () => {
  const agents = [agent('D', 'later', 1), agent('E', 'later', 1), ...[...'ABC'].map(id => agent(id, 'grid', 2))];
  const panes = [pane('D', null, 'later'), pane('E', null, 'later'), pane('A', lShape.A), pane('B', lShape.B), pane('C', lShape.C)];
  const spaces = [{ ...work, tabs: [{ id: 'later', index: 2 }, ...work.tabs] }];
  expect(ids(orderSpaceAgents(agents, { agents, panes, spaces }))).toBe('ACBDE');
  expect(ids(orderSpaceAgents(agents, { agents, panes, spaces: [] }))).toBe('DEACB');
});

it('leaves unplaced agents after the panes in their current relative order', () => {
  const agents = [{ ...agent('R'), pane: null }, agent('B'), agent('S'), agent('A'), agent('F')];
  const panes = [pane('A'), pane('B'), pane('F', null, 'another-space')];
  expect(ids(orderSpaceAgents(agents, { agents, panes, spaces: [work] }))).toBe('ABRSF');
});
