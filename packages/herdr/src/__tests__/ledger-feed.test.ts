// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import childProcess from 'node:child_process';
import http from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { beforeEach, expect, it, vi } from 'vitest';
import type { LedgerRow, Owner, RunId, SessionFeed } from '../contracts.js';
import { atomicPrivateWrite, ledgerFeed, publishSessionFeed, publishSessionHeartbeat, publishUnchangedSessionFeed } from '../feed/publisher.js';
import { createSnapshots } from '../feed/reader.js';
import { HERDR_SHORTCUTS } from '../shortcuts/register.js';
import { applyFeedHeartbeat, createFeedReader, parseFeed, parseSessionIpcRequest } from '../../assets/shared/feed.js';
import { ledgerOpenRequest, projectSessionFacts, projectSessionView } from '../../assets/mods/spider-panel/data.js';

// Keep real file locks, but give their sole writer a stable identity without probing the machine.
vi.mock('../../../subagents/src/process-identity.js', () => ({ processStartTime: () => 'feed-writer' }));
vi.mock('@earendil-works/pi-tui', () => ({ matchesKey: () => false }));
beforeEach(({ onTestFinished }) => {
  const unexpected = () => { throw new Error('Unexpected process or network operation'); };
  const guards = [
    vi.spyOn(process, 'kill').mockImplementation((pid, signal) => pid === process.pid && signal === 0 ? true : unexpected()),
    vi.spyOn(childProcess, 'spawn').mockImplementation(unexpected),
    vi.spyOn(childProcess, 'execFileSync').mockImplementation(unexpected),
    vi.spyOn(http, 'createServer').mockImplementation(unexpected),
    vi.spyOn(net, 'connect').mockImplementation(unexpected),
    vi.spyOn(globalThis, 'fetch').mockImplementation(unexpected),
  ];
  syncBuiltinESMExports();
  onTestFinished(() => {
    for (const guard of guards) guard.mockRestore();
    syncBuiltinESMExports();
  });
});

const sessionId = 'planner' as Owner['sessionId'];
const counts = { active: 27, paused: 3, ended: 8, due: 1, review: 4 };
const work: LedgerRow = { sessionId, id: 'work-a', state: 'Blocked', goal: 'Publish results', next: 'Check evidence', latest: 'Waiting for review', skippedReview: true };
const page = { staleReport: true, rows: Array.from({ length: 6 }, (_, i) => ({ ...work, id: `work-${i}`, archivePath: '/private/archive' })) };
const summary = { ready: true, ...counts, total: 38, staleReport: true, truncated: true, rows: [work] } as const;
function fixture(): SessionFeed {
  const generation = 'g' as Owner['generation'];
  const terminal = { coreId: 'fixture', terminalId: 't1', address: 't1', socket: '/fixture/socket', sessionNamespace: 'fixture' } as Owner['terminal'];
  return { version: 2, sessionId, generation, revision: 1, updatedAt: 1000, placement: null, lifecycle: 'live',
    owner: { sessionId, generation, terminal, cwd: '/fixture', sessionFile: null, name: 'Planner' },
    status: { native: null, effective: null, message: null }, runs: { rows: [], total: 0, truncated: false },
    ledger: { ...summary, rows: [work] }, triggers: [], approvals: [], notifications: [], ipc: null, errors: [],
    pace: { scope: 'shared', used: null, budget: null, projected: null, remaining: null, periodStart: null, periodEnd: null, updatedAt: null, unavailableReason: null } };
}
function retained() {
  const { ledger: _, ...base } = fixture();
  return { ...base, version: 1, todos: { total: 50, truncated: true, rows: [{ sessionId, seq: 1, done: false, text: 'Old private task' }] } };
}
async function scratch() {
  return mkdtemp(join(process.env.SPIDER_GLOBAL_ROOT!, 'ledger-feed-'));
}

it('reads the current feed without changing the heartbeat or session shortcut bytes', () => {
  const feed = parseFeed(JSON.stringify(fixture()));
  expect(feed).toEqual(fixture());
  expect(applyFeedHeartbeat(feed!, JSON.stringify({ version: 1, sessionId, generation: 'g', updatedAt: 2000 })).updatedAt).toBe(2000);
  expect(HERDR_SHORTCUTS).toContainEqual({ key: 'ctrl+shift+o', view: 'ledger', bytes: '\u001b[111;6u' });
});

it('ignores unknown feed fields without losing agents or exposing unknown data', () => {
  const value = { ...fixture(), future: 'ignored', owner: { ...fixture().owner, newOwnerField: true },
    ledger: { ...fixture().ledger, future: 'ignored', rows: [{ ...work, future: 'ignored' }] },
    needs: { openDecisions: 1, waiting: true, future: 'ignored', decision: { id: 'd', at: 1, preview: 'A', future: 'ignored' } } };
  const parsed = parseFeed(JSON.stringify(value));
  expect(parsed?.sessionId).toBe(sessionId);
  expect(parsed).not.toHaveProperty('future');
  expect(parsed?.ledger).not.toHaveProperty('future');
  expect(parsed?.ledger?.ready && parsed.ledger.rows[0]).not.toHaveProperty('future');
  expect(parsed?.needs).not.toHaveProperty('future');
  expect(parsed?.needs?.decision).not.toHaveProperty('future');
});

it('publishes only known fields so installed readers keep seeing the agent', async ({ onTestFinished }) => {
  const root = await scratch();
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const feed = { ...fixture(), future: 'ignored', ledger: { ...summary, future: 'ignored', rows: [{ ...work, future: 'ignored' }] } };
  await publishSessionFeed(root, feed);
  const wire = JSON.parse(await readFile(join(root, 'sessions', sessionId, 'session.json'), 'utf8'));
  expect(wire.sessionId).toBe(sessionId);
  expect(wire).not.toHaveProperty('future');
  expect(wire.ledger).not.toHaveProperty('future');
  expect(wire.ledger.rows[0]).not.toHaveProperty('future');
});

it('routes the Ledger view without reviving the retired shortcut target', () => {
  const request = { op: 'openView', generation: 'g', view: 'ledger' };
  expect(parseSessionIpcRequest(JSON.stringify(request))).toEqual(request);
  expect(parseSessionIpcRequest(JSON.stringify({ ...request, view: 'todos' }))).toBeNull();
});

it('offers the Ledger link only for the same live, ready owner', () => {
  const feed = { ...fixture(), ipc: { address: '/fixture/ipc', capabilityFile: '/fixture/cap' } };
  const owners = new Set([sessionId]);
  expect(ledgerOpenRequest(feed, feed, owners, 1000)).toEqual({ op: 'openView', view: 'ledger' });
  expect(ledgerOpenRequest(feed, feed, new Set(), 1000)).toBeNull();
  expect(ledgerOpenRequest(feed, feed, owners, 30000)).toBeNull();
  expect(ledgerOpenRequest(feed, { ...feed, ledger: { ready: false } }, owners, 1000)).toBeNull();
  expect(ledgerOpenRequest(feed, { ...feed, generation: 'later' as Owner['generation'] }, owners, 1000)).toBeNull();
});

it('does not promote historical review counts to panel actions', () => {
  const ledger = ledgerFeed({ rows: [], staleReport: false }, { ...counts, active: 0 });
  const feed = parseFeed(JSON.stringify({ ...fixture(), ledger }));
  expect(feed?.ledger).toMatchObject({ total: 11, active: 0, review: 4, truncated: false });
  expect(projectSessionFacts(feed!, 1000).facts).toEqual([]);
});

it('reads retained version 1 feeds as ended without promoting their checklist', () => {
  const feed = parseFeed(JSON.stringify(retained()));
  expect(feed).toMatchObject({ version: 2, lifecycle: 'closed', ledger: { ready: false } });
  expect(feed).not.toHaveProperty('todos');
});

it('publishes only the active preview and keeps independent totals in both panel models', async ({ onTestFinished }) => {
  const root = await scratch();
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const ledger = ledgerFeed(page, counts);
  expect(ledger.active).toBe(27);
  expect(ledger.rows).toHaveLength(5);
  expect(ledger.rows[0]).toEqual({ ...work, id: 'work-0' });
  await publishSessionFeed(root, { ...fixture(), ledger });
  const wire = await readFile(join(root, 'sessions', sessionId, 'session.json'), 'utf8');
  expect(wire).not.toMatch(/private|work-5|todos/);
  const feed = parseFeed(wire)!;
  const facts = projectSessionFacts(feed, 1000);
  expect(facts.facts).toMatchObject([{ kind: 'ledger', count: 27 }]);
  for (const model of [facts, projectSessionView(feed, 1000)]) {
    expect(model.ledger).toEqual({ ...counts, total: 38, ready: true, staleReport: true, truncated: true, rows: ledger.rows });
    expect(model.moreActive).toBe(22);
  }
  const snapshot = await createSnapshots(root)({});
  expect(snapshot.version).toBe(1);
  const reader = createFeedReader({ nodePath: '/fixture/node', cliPath: '/fixture/cli', feedRoot: root }, {
    timer: { every: () => ({ cancel() {} }) },
    exec: async () => ({ code: 0, stdout: JSON.stringify({ version: 1, port: 32000, pid: 1, token: 'a'.repeat(64) }), stderr: '' }),
    fetch: async () => ({ ok: true, json: async () => structuredClone(snapshot) }),
  });
  onTestFinished(() => reader.close());
  expect((await reader.read()).feeds[0].ledger).toEqual(ledger);
  snapshot.changes[0].feed = { ...fixture(), ledger: { ...summary, rows: [work, work] } };
  await expect(reader.read()).resolves.toEqual({ feeds: [], errors: [{ source: sessionId, message: 'Unavailable: invalid feed' }] });
});

it('fits escaped multibyte previews without splitting a character or losing the ID', () => {
  const text = '界\\"'.repeat(900);
  const ledger = ledgerFeed({ ...page, rows: page.rows.map(row => ({ ...row, goal: text, next: text, latest: text })) }, counts);
  expect(Buffer.byteLength(JSON.stringify(ledger))).toBeLessThanOrEqual(8192);
  expect(ledger.rows[0].goal).toMatch(/^界.*…$/u);
  expect(ledger.rows[0].id).toBe('work-0');
  expect(parseFeed(JSON.stringify({ ...fixture(), ledger }))?.ledger).toEqual(ledger);
});

it('budgets the escaped identity and owner bytes too', () => {
  const owner = 'a'.repeat(160) as Owner['sessionId'];
  const text = 'x'.repeat(330);
  const rows = page.rows.map((row, index) => ({ ...row, sessionId: owner, id: '"'.repeat(255) + index, goal: text, next: text, latest: text }));
  const ledger = ledgerFeed({ ...page, rows }, counts);
  expect(Buffer.byteLength(JSON.stringify(ledger))).toBeLessThanOrEqual(8192);
  expect(ledger.rows[0].id).toBe(rows[0].id);
  expect(ledger.truncated).toBe(true);
});

it('rejects mixed versions, hidden lists, foreign or duplicate IDs and contradictory counts', () => {
  const invalid = [ { ...fixture(), version: 3 }, { ...retained(), ledger: summary },
    ...[{ active: 0 }, { total: 0 }, { due: 4 }, { review: -1 }, { truncated: false },
      { rows: [work, work] }, { rows: page.rows.map(({ id }) => ({ ...work, id })) }, { rows: [{ ...work, state: 'Paused' }] },
      { rows: [{ ...work, sessionId: 'other' }] },
      { rows: [{ ...work, latest: '界'.repeat(3000) }] }].map(fields => ({ ...fixture(), ledger: { ...summary, ...fields } })) ];
  for (const value of invalid) expect(parseFeed(JSON.stringify(value))).toBeNull();
});

it('refuses old, mixed and malformed feeds before creating a writer record', async ({ onTestFinished }) => {
  const root = await scratch();
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const live = { ...fixture(), ledger: { ready: false } };
  await expect(publishSessionFeed(root, { ...live, todos: retained().todos } as unknown as SessionFeed)).rejects.toMatchObject({ code: 'invalid-feed' });
  await expect(publishSessionFeed(root, retained() as unknown as SessionFeed)).rejects.toMatchObject({ code: 'invalid-feed' });
  for (const invalid of [{ ...live, version: 1 }, { ...live, ledger: undefined }, { ...live, ledger: { ready: 0 } }]) {
    expect(parseFeed(JSON.stringify(invalid))).toBeNull();
    await expect(publishSessionFeed(root, invalid as unknown as SessionFeed)).rejects.toMatchObject({ code: 'invalid-feed' });
  }
  expect(await readdir(root)).toEqual([]);
});

it('publishes runs and notices without a Ledger and closes the replaced session', async ({ onTestFinished }) => {
  const root = await scratch();
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, 'sessions', sessionId);
  const live: SessionFeed = { ...fixture(), ledger: { ready: false } };
  const address = live.owner.terminal.address;
  live.runs = { total: 1, truncated: false, rows: [{ id: 'run' as RunId, ownerSessionId: sessionId, name: 'Review',
    status: 'running', childMode: 'rpc', canSteer: true, startedAt: 500, finishedAt: null, viewer: null, result: null }] };
  live.notifications = [{ kind: 'job-result', id: 'notice', createdAt: 900, title: 'Job', body: 'Done', scope: 'session',
    sessionId, ownerAddress: address, action: { kind: 'focus-owner', sessionId, address } }];
  await publishSessionFeed(root, live);
  expect(parseFeed(await readFile(join(dir, 'session.json'), 'utf8'))).toEqual(live);
  const closed: SessionFeed = { ...live, revision: 2, updatedAt: 2000, lifecycle: 'closed', closeReason: 'replaced' };
  const receipt = vi.fn();
  await publishSessionFeed(root, closed, receipt);
  expect(receipt).toHaveBeenCalledWith(undefined);
  expect(parseFeed(await readFile(join(dir, 'session.json'), 'utf8'))).toEqual(closed);
  expect(await readdir(dir)).not.toContain('heartbeat.json');
  // Retention keeps the writer identity, not a live heartbeat.
  const writer = await readFile(join(root, 'feed-writers', `${sessionId}.json`), 'utf8');
  expect(JSON.parse(writer)).toMatchObject({ generation: live.generation, pid: process.pid });
});

it('replaces a ready page and its receipt when access ends', async ({ onTestFinished }) => {
  const root = await scratch();
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, 'sessions', sessionId);
  let previous: symbol | undefined, current: symbol | undefined;
  await publishSessionFeed(root, fixture(), value => { previous = value; });
  expect(previous).toBeTypeOf('symbol');
  const live: SessionFeed = { ...fixture(), revision: 2, updatedAt: 2000, ledger: { ready: false } };
  await publishSessionFeed(root, live, value => { current = value; });
  expect(JSON.parse(await readFile(join(dir, 'session.json'), 'utf8'))).toEqual(live);
  expect(await publishUnchangedSessionFeed(root, live, 3000, previous)).toBe(false);
  expect(await publishUnchangedSessionFeed(root, live, 3000, current)).toBe(true);
  expect(JSON.parse(await readFile(join(dir, 'heartbeat.json'), 'utf8')).updatedAt).toBe(3000);
});

it('renews only raw current snapshots, never normalized legacy history', async ({ onTestFinished }) => {
  const root = await scratch();
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, 'sessions', sessionId);
  const file = join(dir, 'session.json'), heartbeat = join(dir, 'heartbeat.json');
  const live: SessionFeed = { ...fixture(), ledger: { ready: false } };
  await atomicPrivateWrite(file, JSON.stringify(live));
  await publishSessionHeartbeat(root, live, 2000);
  const renewed = await readFile(heartbeat, 'utf8');
  expect(JSON.parse(renewed).updatedAt).toBe(2000);
  await atomicPrivateWrite(file, JSON.stringify(retained()));
  await expect(publishSessionHeartbeat(root, live, 3000)).rejects.toMatchObject({ code: 'invalid-feed' });
  expect(await readFile(heartbeat, 'utf8')).toBe(renewed);
});
