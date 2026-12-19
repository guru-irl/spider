// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { afterEach, expect, it } from 'vitest';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { ledgerFeed, publishSessionFeed } from '../feed/publisher.js';
import { cleanDisplayName, parseFeed } from '../../assets/shared/feed.js';
import { parsePaneTarget } from '../panes/codec.js';
import type { Owner, SessionFeed, PanelNotification } from '../contracts.js';
let root: string | undefined;
afterEach(async () => { if (root) await rm(root, { recursive: true, force: true }); root = undefined; });
async function fixture(): Promise<SessionFeed> {
  const scratch = resolve('.spider/scratch'); await mkdir(scratch, { recursive: true }); root = await mkdtemp(join(scratch, 'feed-bounds-'));
  const owner: Owner = { sessionId: 'planner' as Owner['sessionId'], generation: 'g' as Owner['generation'], terminal: { coreId: 'fixture' as Owner['terminal']['coreId'], terminalId: 't1' as Owner['terminal']['terminalId'], address: 't1' as Owner['terminal']['address'], socket: join(root, 'core.sock'), sessionNamespace: 'fixture' }, cwd: root, sessionFile: null, name: null };
  return { version: 2, sessionId: owner.sessionId, generation: owner.generation, revision: 1, updatedAt: 1000, owner, placement: null, lifecycle: 'live', status: { native: null, effective: null, message: null }, runs: { rows: [], total: 0, truncated: false }, ledger: { ready: true, active: 0, paused: 0, ended: 0, due: 0, review: 0, total: 0, staleReport: false, rows: [], truncated: false }, triggers: [], pace: { scope: 'shared', used: null, budget: null, projected: null, remaining: null, periodStart: null, periodEnd: null, updatedAt: null, unavailableReason: 'fixture' }, approvals: [], notifications: [], ipc: null, errors: [] };
}
const notice = (feed: SessionFeed, i: number): Extract<PanelNotification, { kind: 'subagent-result' | 'escalation' | 'job-result' }> => ({ id: `job-result:job-${i}`, kind: 'job-result', createdAt: i, scope: 'session', sessionId: feed.sessionId, ownerAddress: feed.owner.terminal.address, title: `Job ${i}`, body: 'Synthetic output', action: { kind: 'focus-owner', sessionId: feed.sessionId, address: feed.owner.terminal.address } });
const intentional = (feed: SessionFeed, i: number): Extract<PanelNotification, { kind: 'intentional' }> => ({
  id: `notice-${i}`, kind: 'intentional', createdAt: i, scope: 'session', sessionId: feed.sessionId, ownerAddress: feed.owner.terminal.address,
  title: 'Owner', body: 'Choose a fix', urgency: 'attention', runId: null,
  action: { kind: 'focus-owner', sessionId: feed.sessionId, address: feed.owner.terminal.address },
});
async function published(feed: SessionFeed): Promise<SessionFeed> {
  await publishSessionFeed(root!, feed);
  const parsed = parseFeed(await readFile(join(root!, 'sessions', feed.sessionId, 'session.json'), 'utf8'));
  expect(parsed).not.toBeNull(); return parsed!;
}
it('cleans the same display names in feed and pane decoders', async () => {
  const feed = await fixture();
  const target = { coreId: 'core-remote', terminalId: 't7', address: 'core-remote/t7', createdMs: 17,
    identityLabels: { 'spider.session': 'session-1' }, alias: 'box.invalid', machineId: 'machine-1',
    kind: 'session', sessionId: 'session-1', generation: 'gen-1', homeEpoch: 2, runId: null, consoleId: null, cwd: '/fixture' };
  const scotland = '\u{1f3f4}\u{e0067}\u{e0062}\u{e0073}\u{e0063}\u{e0074}\u{e007f}';
  const family = '👩\u200d👩\u200d👦';
  const cases = [
    ['bidi controls', '\u202a\u202bplan\u202c\u202dner\u202e\u2066\u2067\u2068\u2069', 'planner'],
    ['invisible format characters', 'p\u200bl\u2060an\ufeffn\u00ader', 'planner'],
    ['default ignorables', '\u034f\u115fplanner\u3164', 'planner'],
    ['stray tag', 'planner\u{e0041}', 'planner'],
    ['Scotland flag', scotland, scotland],
    ['unclosed flag', '\u{1f3f4}\u{e0067}', '\u{1f3f4}'],
    ['stray cancel tag', 'planner\u{e007f}', 'planner'],
    ['family emoji', family, family],
    ['emoji selector and joiner', '❤️\u200d🔥', '❤️\u200d🔥'],
    ['emoji modifier and joiner', '👩🏽\u200d💻', '👩🏽\u200d💻'],
    ['Latin ZWJ', 'plan\u200dner', 'planner'],
    ['Persian ZWNJ', 'می\u200cروم', 'می\u200cروم'],
    ['Latin ZWNJ', 'plan\u200cner', 'planner'],
    ['ZWNJ beside a removed mark', 'م\u200c\u034f', 'م'],
    ['emoji selector', '✈\ufe0f', '✈\ufe0f'],
    ['repeated selectors', 'a\ufe00\ufe01\ufe02', 'a\ufe00'],
    ['supplementary selector', '禰\u{e0100}\u{e0101}', '禰\u{e0100}'],
    ['line and paragraph separators', ' plan\u2028ner\u2029 ', ' plan ner  '],
    ['line break', 'a\nb', 'a b'],
    ['run of line breaks and tabs', 'plan\r\n\tner', 'plan ner'],
    ['bell', 'plan\u0007ner', 'planner'],
    ['selector after a line break', 'a\n\ufe0fb', 'a b'],
  ];
  for (const [label, input, expected] of cases) {
    feed.owner.name = input;
    expect.soft(parseFeed(JSON.stringify(feed))?.owner.name, `feed: ${label}`).toBe(expected);
    expect.soft(parsePaneTarget({ ...target, name: input }).name, `pane: ${label}`).toBe(expected);
  }
});

it('keeps joiners immediately after a virama and still drops stray ZWJs', () => {
  const chillu = '\u0d28\u0d4d\u200d';
  const eyelashRa = '\u0930\u094d\u200d';
  const yansaya = '\u0d9a\u0dca\u200d\u0dba';
  const cases = [
    ['Malayalam chillu at the end', chillu, chillu],
    ['Malayalam chillu before a space', `${chillu} Name`, `${chillu} Name`],
    ['Devanagari eyelash RA', `${eyelashRa}\u092f`, `${eyelashRa}\u092f`],
    ['Sinhala yansaya', yansaya, yansaya],
    ['ZWNJ after a Devanagari virama', '\u0930\u094d\u200c', '\u0930\u094d\u200c'],
    ['lone ZWJ', '\u200d', ''],
    ['leading ZWJ', '\u200dName', 'Name'],
    ['ZWJ after ASCII', 'a\u200d', 'a'],
    ['ZWJ after an acute accent', 'a\u0301\u200d', 'a\u0301'],
    ['second ZWJ after a kept ZWJ', `${chillu}\u200d`, chillu],
    ['ZWJ separated from a virama by a removed character', '\u0d28\u0d4d\u200b\u200d', '\u0d28\u0d4d'],
  ];
  for (const [label, input, expected] of cases) expect.soft(cleanDisplayName(input), label).toBe(expected);
});

it('publishes intentional occurrences within the shared row and byte caps', async () => {
  const feed = await fixture();
  feed.notifications = Array.from({ length: 65 }, (_, i) => ({ ...intentional(feed, i), body: '界'.repeat(500) }));
  const result = await published(feed);
  expect(result.notifications[0]).toMatchObject({ kind: 'intentional', id: 'notice-64', urgency: 'attention' });
  expect(result.notifications.length).toBeLessThanOrEqual(64);
  expect(result.notifications.length).toBeLessThan(64);
  expect(Buffer.byteLength(JSON.stringify(result.notifications))).toBeLessThanOrEqual(64 * 1024);
  expect(feed.notifications).toHaveLength(65);
});

it('accepts matching parent and run actions but rejects foreign or mismatched intentional actions', async () => {
  const feed = await fixture(), parent = intentional(feed, 1);
  const run = { ...parent, id: 'run-note', runId: 'run-1', action: { kind: 'open-run', sessionId: feed.sessionId, runId: 'run-1' } };
  feed.notifications = [parent, run as PanelNotification];
  expect(parseFeed(JSON.stringify(feed))?.notifications).toHaveLength(2);
  const invalid = [
    { ...parent, sessionId: 'other', action: { kind: 'focus-owner', sessionId: 'other', address: parent.ownerAddress } },
    { ...parent, ownerAddress: 'other', action: { kind: 'focus-owner', sessionId: feed.sessionId, address: 'other' } },
    { ...parent, action: { kind: 'open-run', sessionId: feed.sessionId, runId: 'run-1' } },
    { ...run, action: { kind: 'open-run', sessionId: feed.sessionId, runId: 'other' } },
    { ...parent, urgency: 'loud' },
  ];
  for (const notice of invalid) expect(parseFeed(JSON.stringify({ ...feed, notifications: [notice] }))).toBeNull();
});

it('cleans session and run names without changing feed identifiers', async () => {
  const feed = await fixture();
  const sessionId = 'plan\u200bner' as SessionFeed['sessionId'];
  const runs = { total: 1, truncated: false, rows: [{ id: 'run-1', ownerSessionId: sessionId, name: '\u202e\u200b',
    status: 'running', childMode: 'rpc', canSteer: true, startedAt: 1, finishedAt: null, viewer: null, result: null }] };
  const name = '\u202ePlan\u200bner\u0085 👩\u200d💻 \u200c\u{e0067}\u{e007f}';
  const decoded = parseFeed(JSON.stringify({ ...feed, sessionId, owner: { ...feed.owner, sessionId, name }, runs }));
  expect(decoded).toMatchObject({ sessionId, owner: { sessionId, name: 'Planner 👩\u200d💻 ' },
    runs: { rows: [{ id: 'run-1', ownerSessionId: sessionId, name: '' }] } });
});

it('accepts absent close reasons and known reasons only on closed feeds', async () => {
  const feed = await fixture();
  expect(parseFeed(JSON.stringify(feed))).not.toHaveProperty('closeReason');
  expect(parseFeed(JSON.stringify({ ...feed, lifecycle: 'closed' }))).not.toHaveProperty('closeReason');
  for (const closeReason of ['quit', 'handoff', 'replaced']) {
    expect(parseFeed(JSON.stringify({ ...feed, lifecycle: 'closed', closeReason }))?.closeReason).toBe(closeReason);
    expect(parseFeed(JSON.stringify({ ...feed, closeReason }))).toBeNull();
  }
  for (const closeReason of ['other', '', null, 1, {}]) {
    expect(parseFeed(JSON.stringify({ ...feed, lifecycle: 'closed', closeReason }))).toBeNull();
  }
});

it('accepts legacy feeds without needs and the bounded phase 4 payload', async () => {
  const feed = await fixture();
  const { ledger, ...fields } = feed;
  const retained = { ...fields, version: 1, todos: { rows: [{ seq: 1, sessionId: feed.sessionId, text: 'Earlier work', done: false }], total: 1, truncated: false } };
  const history = parseFeed(JSON.stringify(retained));
  expect(history).toMatchObject({ version: 2, ledger: { ready: false } });
  expect(history).not.toHaveProperty('todos');
  expect(history).not.toHaveProperty('needs');
  expect(parseFeed(JSON.stringify({ ...retained, ledger }))).toBeNull();
  expect(parseFeed(JSON.stringify(feed))).not.toHaveProperty('needs');
  for (const needs of [
    { openDecisions: 0, waiting: false },
    { openDecisions: 9999, waiting: true, decision: { id: 'd'.repeat(128), at: 1000, preview: '界'.repeat(106) + 'ab' }, status: { at: 2000, headline: '界'.repeat(80) } },
  ]) {
    expect(parseFeed(JSON.stringify({ ...retained, needs }))?.needs).toEqual(needs);
    expect(parseFeed(JSON.stringify({ ...feed, needs }))?.needs).toEqual(needs);
  }
});

it('rejects oversized or malformed needs data rather than reporting a fresh zero', async () => {
  const feed = await fixture(), base = { openDecisions: 2, waiting: true };
  for (const needs of [null, [], {}, { ...base, openDecisions: 10000 }, { ...base, openDecisions: -1 }, { ...base, openDecisions: 1.5 },
    { ...base, waiting: 'true' }, { ...base, unexpected: [] }, { ...base, decision: { id: 'd'.repeat(129), at: 1, preview: 'Preview' } },
    { ...base, decision: { id: 'd', at: 1, preview: '界'.repeat(107) } }, { ...base, decision: { id: 'd', at: 1, preview: 'line\nbreak' } },
    { ...base, decision: { id: '', at: 1, preview: 'Preview' } }, { ...base, decision: { id: 'd', at: 'now', preview: 'Preview' } },
    { ...base, status: { at: 1, headline: '界'.repeat(81) } }, { ...base, status: { at: -1, headline: 'Headline' } }, { ...base, status: null },
  ]) expect(parseFeed(JSON.stringify({ ...feed, needs })), JSON.stringify(needs)).toBeNull();
});

it('publishes the latest 64 job notices, not retired notices, without changing its input', async () => {
  const feed = await fixture();
  feed.notifications = Array.from({ length: 200 }, (_, i) => notice(feed, i));
  feed.notifications.push({ ...notice(feed, 999), id: 'subagent-result:old', kind: 'subagent-result' });
  feed.notifications.push({ ...notice(feed, 1000), id: 'escalation:old', kind: 'escalation' });
  const result = await published(feed);
  expect(result.notifications).toHaveLength(64);
  expect(result.notifications[0].id).toBe('job-result:job-199');
  expect(result.notifications.at(-1)?.id).toBe('job-result:job-136');
  expect(result.notifications.every(n => n.kind === 'job-result')).toBe(true);
  expect(feed.notifications).toHaveLength(202);
});
it('bounds notice bytes including multibyte text and keeps smaller recent notices', async () => {
  const feed = await fixture();
  feed.notifications = Array.from({ length: 20 }, (_, i) => ({ ...notice(feed, i), body: '界'.repeat(2000) }));
  feed.notifications.push({ ...notice(feed, 30), body: '界'.repeat(30000) });
  feed.notifications.push(notice(feed, 31));
  const result = await published(feed);
  expect(Buffer.byteLength(JSON.stringify(result.notifications))).toBeLessThanOrEqual(64 * 1024);
  expect(result.notifications[0].id).toBe('job-result:job-31');
  expect(result.notifications.some(n => n.id === 'job-result:job-30')).toBe(false);
  expect(result.notifications.some(n => n.id === 'job-result:job-19')).toBe(true);
  expect(feed.notifications[20].body.length).toBe(30000);
});
it('bounds every row list and reports truncation instead of inventing smaller totals', async () => {
  const feed = await fixture();
  const rows = Array.from({ length: 6 }, (_, i) => ({ sessionId: feed.sessionId, id: `work-${i}`, state: 'Next' as const,
    goal: `Deliver change ${i}`, next: 'Check the result', latest: 'Review finished' }));
  feed.ledger = ledgerFeed({ rows, staleReport: false }, { active: 600, paused: 0, ended: 0, due: 0, review: 0 });
  feed.runs = { rows: Array.from({ length: 600 }, (_, i) => ({ id: `run-${i}` as SessionFeed['runs']['rows'][number]['id'], ownerSessionId: feed.sessionId, name: null, status: 'running', childMode: 'print', canSteer: false, startedAt: null, finishedAt: null, viewer: null, result: null })), total: 600, truncated: false };
  feed.approvals = Array.from({ length: 600 }, (_, i) => ({ uuid: `memory-${i}`, scope: 'global', repoKey: null, ownerSessionId: null, category: 'convention', preview: `Note ${i}` }));
  feed.triggers = Array.from({ length: 600 }, (_, i) => ({ name: `wake-${i}`, kind: 'loop', nextAt: null, tz: null, state: 'idle', prompt: 'Check the result' }));
  feed.errors = Array.from({ length: 600 }, (_, i) => ({ source: `source-${i}`, message: 'Unavailable' }));
  const result = await published(feed);
  expect(result.runs).toMatchObject({ total: 600, truncated: true });
  expect(result.runs.rows).toHaveLength(512);
  expect(result.ledger).toMatchObject({ ready: true, active: 600, total: 600, truncated: true, rows: rows.slice(0, 5) });
  expect(rows).toHaveLength(6);
  expect(result.approvals).toHaveLength(512);
  expect(result.triggers).toHaveLength(512);
  expect(result.errors.length).toBeLessThanOrEqual(32);
  expect(result.errors.map(e => e.source)).toEqual(expect.arrayContaining(['approvals', 'triggers', 'errors']));
  expect(feed.runs.rows).toHaveLength(600);
  expect(feed.errors).toHaveLength(600);
});
