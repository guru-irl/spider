// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { expect, it } from 'vitest';
import { carryPlacement, selectPlacementLabels } from '../sessions/launcher.js';

const session = (labels: Record<string, string>, createdMs?: number) =>
  ({ labels: { 'spider.kind': 'session', 'spider.session': 'session-1', ...labels }, createdMs });
const placed = (space: string, tab: string, close?: string) =>
  ({ 'herdr.space': space, 'herdr.tab': tab, ...(close ? { 'herdr.close': close } : {}) });

it('returns the space, tab and close policy of the newest placed terminal of the session', () => {
  expect(selectPlacementLabels('session-1', [
    session(placed('sp-old', 'tb-old', 'kill'), 10), session(placed('sp-new', 'tb-new', 'park'), 20), session({}, 30),
  ])).toEqual({ 'herdr.space': 'sp-new', 'herdr.tab': 'tb-new', 'herdr.close': 'park' });
});

it('needs both a space and a tab', () => {
  expect(selectPlacementLabels('session-1', [session({ 'herdr.space': 'sp-1' }, 1), session({ 'herdr.tab': 'tb-1' }, 2)])).toEqual({});
});

it('ignores other sessions and terminals that are not session terminals', () => {
  expect(selectPlacementLabels('session-1', [
    { labels: { 'spider.kind': 'session', 'spider.session': 'session-2', ...placed('sp-other', 'tb-other') }, createdMs: 50 },
    { labels: { 'spider.kind': 'view', 'spider.session': 'session-1', ...placed('sp-view', 'tb-view') }, createdMs: 60 },
    { labels: { 'spider.session': 'session-1', ...placed('sp-bare', 'tb-bare') }, createdMs: 70 },
    session(placed('sp-own', 'tb-own'), 5),
  ])).toEqual({ 'herdr.space': 'sp-own', 'herdr.tab': 'tb-own' });
});

it.each([
  ['a space with a space in it', { 'herdr.space': 'sp 1', 'herdr.tab': 'tb-1' }],
  ['a tab that is empty', { 'herdr.space': 'sp-1', 'herdr.tab': '' }],
  ['an identifier that starts with a dash', { 'herdr.space': '-sp', 'herdr.tab': 'tb-1' }],
  ['an identifier over 128 characters', { 'herdr.space': 'a'.repeat(129), 'herdr.tab': 'tb-1' }],
  ['a newline', { 'herdr.space': 'sp-1\nspider.session=x', 'herdr.tab': 'tb-1' }],
])('drops a placement with %s', (_name, labels) => {
  expect(selectPlacementLabels('session-1', [session(labels, 1)])).toEqual({});
});

it('keeps the placement but not an unknown close policy', () => {
  expect(selectPlacementLabels('session-1', [session(placed('sp-1', 'tb-1', 'explode'), 1)]))
    .toEqual({ 'herdr.space': 'sp-1', 'herdr.tab': 'tb-1' });
});

it('never carries app-written or roam labels', () => {
  const found = selectPlacementLabels('session-1', [session({ ...placed('sp-1', 'tb-1', 'park'),
    'herdr.seen': '0', where: 'teams / 1', 'spider.roam.epoch': '9', 'spider.roam.operation': 'op-1' }, 1)]);
  expect(Object.keys(found).sort()).toEqual(['herdr.close', 'herdr.space', 'herdr.tab']);
});

it('prefers a known creation time over an unknown one, and the first of equal times', () => {
  expect(selectPlacementLabels('session-1', [session(placed('sp-unknown', 'tb-unknown')), session(placed('sp-known', 'tb-known'), 1)]))
    .toEqual({ 'herdr.space': 'sp-known', 'herdr.tab': 'tb-known' });
  expect(selectPlacementLabels('session-1', [session(placed('sp-first', 'tb-first'), 3), session(placed('sp-second', 'tb-second'), 3)]))
    .toEqual({ 'herdr.space': 'sp-first', 'herdr.tab': 'tb-first' });
});

it.each([[[]], [[{ labels: null }, { labels: 'text' }, { labels: undefined }]]])('returns nothing without usable terminals: %j', sources => {
  expect(selectPlacementLabels('session-1', sources)).toEqual({});
});

it('carryPlacement keeps only the placement labels a lookup returns', async () => {
  expect(await carryPlacement(async () => ({ 'herdr.space': 'sp-1', 'herdr.tab': 'tb-1', 'herdr.close': 'kill', 'spider.session': 'other', where: 'teams / 1' }), 'session-1'))
    .toEqual({ 'herdr.space': 'sp-1', 'herdr.tab': 'tb-1', 'herdr.close': 'kill' });
});

it.each([
  ['throws', async () => { throw new Error('hc unavailable'); }],
  ['never answers', () => new Promise<Record<string, string>>(() => undefined)],
  ['returns unsafe ids', async () => ({ 'herdr.space': 'sp 1', 'herdr.tab': 'tb-1' })],
  ['returns nothing usable', async () => null as unknown as Record<string, string>],
  ['is missing', undefined],
])('carryPlacement gives no labels when the lookup %s', async (_name, lookup) => {
  expect(await carryPlacement(lookup, 'session-1', 10)).toEqual({});
});

it('carryPlacement aborts a lookup that outlives its time', async () => {
  let aborted = false;
  await carryPlacement((_sessionId, { signal }) => new Promise<Record<string, string>>(() => { signal.addEventListener('abort', () => { aborted = true; }); }), 'session-1', 10);
  expect(aborted).toBe(true);
});
