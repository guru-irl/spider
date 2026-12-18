import { installLedgerDb } from "./fixtures/ledger-db";
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Component } from '@earendil-works/pi-tui';
import {
  bus,
  GLOBAL_SCHEMA,
  installLedgerSchema,
  openDb,
  openDbAt,
  paths,
  resolveProjectReadOnlyIn,
  setGlobalDbPathForTests,
  type Db,
  installLedgerPublicationSchema,
  installLedgerReviewSchema,
  installLedgerSnapshotSchema,
} from '@spider/db-core';
import { addRoamSchema } from '@spider/db-core/roam/schema';
import * as admission from '../roam/admission.js';
import * as sessions from '../decisions/session.js';
import * as screens from '../decisions/screens.js';
import { openDecisionStore } from '../decisions/store.js';
import * as runHistory from '../session-run-db.js';
import { previous, previousRow, publishReport, unresolved, requestReport, leaseSnapshot, submitDraft } from '@spider/ledger';
import { reportNotices } from '../ledger/notices.js';
import { afterEach, expect, it, vi } from 'vitest';
import { projectSpaceNotifications } from '../../../herdr/assets/mods/spider/data.js';
import { parseFeed } from '../../../herdr/assets/shared/feed.js';
import type { Owner } from '../../../herdr/src/contracts.js';
import { coalesceFeedWrites, publishSessionFeed } from '../../../herdr/src/feed/publisher.js';
import spiderExtension from '../extension.js';
import { createHerdrDataSource } from '../herdr/data-source.js';
import * as mountModule from '../herdr/mount.js';
import { accentFixtureTheme } from './fixtures/accent-theme.js';
import { createHostSessionFixture, hostUnitPorts } from './fixtures/pi-events.js';

const post = { action: 'ask', op: 'post', title: 'Cache strategy', waiting: true,
  why: 'The cache choice changes the write path and what clients see.', question: 'Which strategy?',
  options: [{ label: 'Write-through', effect: 'Update the cache on each write.' }, { label: 'No cache', effect: 'Read the current value on every request.' }] };
const project = 'worktree:fixture:owner';
const empty = { openDecisions: 0, waiting: false };
const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  try { for (const stop of cleanups.splice(0).reverse()) await stop(); }
  finally { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllEnvs(); setGlobalDbPathForTests(null); }
});

async function fixture(admitted = false) {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  vi.stubEnv('PI_SUBAGENT_CHILD', '');
  const root = mkdtempSync(join(paths.globalRoot, 'needs-'));
  cleanups.push(() => rmSync(root, { force: true, recursive: true }));
  execFileSync('git', ['init', '-q', root]);
  mkdirSync(join(root, '.spider'));
  writeFileSync(join(root, '.spider', 'config.json'), JSON.stringify({ 'organism.enabled': false, 'reload.auto': false }));
  const globalDbPath = join(root, 'global.db'), runDbPath = join(root, 'run-history.db');
  setGlobalDbPathForTests(globalDbPath);
  const feedRoot = join(root, 'herdr');
  const owner = { sessionId: 'owner-session', generation: 'generation', cwd: root, sessionFile: null, name: 'Owner',
    terminal: { terminalId: 'terminal', address: 'terminal', coreId: 'core', socket: join(root, 'socket'), sessionNamespace: 'fixture' } } as Owner;
  const fakeMount = vi.spyOn(mountModule, 'mountHerdr').mockReturnValue({
    enabled: () => false, owner: () => null, queueNotification: () => false, execution: () => ({ environmentPolicy: env => env }),
    guard: async () => undefined, dispose: async () => {}, findKillJobs: async () => [], killJob: async () => { throw new Error('Unexpected kill'); },
  });
  const { pi, ctx: base, hooks } = createHostSessionFixture({ cwd: root, sessionId: owner.sessionId });
  let overlay: Component | undefined;
  const ctx = { ...base, model: undefined, getContextUsage: () => undefined,
    sessionManager: { ...base.sessionManager, getCwd: () => root },
    ui: { ...base.ui, theme: accentFixtureTheme(), setTheme: () => ({ success: true }), setWidget() {}, setFooter() {}, getEditorText: () => '',
      custom: (factory: (tui: { requestRender(): void; terminal: { rows: number } }, theme: ReturnType<typeof accentFixtureTheme>, keys: undefined, done: () => void) => Component) => new Promise<void>(resolve => {
        overlay = factory({ requestRender() {}, terminal: { rows: 35 } }, accentFixtureTheme(), undefined, () => { overlay = undefined; resolve(); });
      }),
    },
  };
  let tool!: { execute(id: string, args: Record<string, unknown>, signal: undefined, update: undefined, context: unknown): Promise<{ details: unknown; isError: boolean }> };
  let openDecisions!: () => Promise<void>;
  pi.registerTool = ((definition: typeof tool & { name: string }) => { if (definition.name === 'spider') tool = definition; }) as typeof pi.registerTool;
  pi.registerCommand = ((name: string, command: { handler(args: string, context: unknown): Promise<void> }) => {
    if (name === 'decisions') openDecisions = () => command.handler('', ctx);
  }) as typeof pi.registerCommand;
  const db = openDbAt(admitted ? join(root, 'decisions.db') : join(root, '.spider', 'project.db'), 'worktree');
  cleanups.push(() => db.close());
  const catalogPath = join(root, 'catalog.db');
  const machine = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  function registerProject() {
    const catalog = openDb(catalogPath);
    try {
      catalog.exec(GLOBAL_SCHEMA);
      addRoamSchema(catalog, 'global', machine);
      return resolveProjectReadOnlyIn(catalog, root, owner.sessionId);
    } finally { catalog.close(); }
  }
  const selected = admitted ? registerProject() : undefined;
  const history = selected ? openDb(selected.dbPath) : openDbAt(runDbPath, 'worktree');
  cleanups.push(() => history.close());
  if (selected) {
    installLedgerDb(history, machine);
  } else {
    installLedgerSchema(history);
    installLedgerReviewSchema(history);
    installLedgerSnapshotSchema(history);
    installLedgerPublicationSchema(history);
    history.prepare('UPDATE roam_meta SET store_key=?').run(project);
  }
  for (const id of [owner.sessionId, 'another-session']) {
    history.prepare('INSERT INTO sessions(id, started_at, origin_machine) SELECT ?, 1, machine_id FROM roam_meta').run(id);
  }
  const ledgerOwner = { project: selected?.projectKey ?? project, sessionId: owner.sessionId, home: 'native' } as const;
  // The pre-switch layout needs only admission, Ledger and the two decision registrations.
  const extra = new Map<string, NonNullable<ReturnType<typeof hooks.get>>>();
  function capture<T>(register: () => T) {
    const sizes = new Map(Array.from(hooks, ([name, list]) => [name, list.length] as const));
    const value = register();
    for (const [name, list] of hooks) extra.set(name, [...extra.get(name) ?? [], ...list.slice(sizes.get(name) ?? 0)]);
    return value;
  }
  if (selected) {
    const gate: admission.Admission = { kind: 'ordinary', home: null, blockers: [] };
    vi.spyOn(admission, 'registerAdmission').mockImplementation((pi, ports) => {
      pi.on('session_start', (_, ctx) => ports.setContext?.(ctx));
      pi.on('session_shutdown', () => ports.setContext?.(undefined));
      return { inspect: () => gate, whenSettled: async () => gate, refreshInitialHome: async () => gate,
        close: async () => {}, freeze: async () => {}, unfreeze: async () => {} };
    });
    const register = sessions.registerDecisionSessions, install = screens.registerDecisionScreens;
    vi.spyOn(sessions, 'registerDecisionSessions').mockImplementation((...args) => capture(() => register(...args)));
    vi.spyOn(screens, 'registerDecisionScreens').mockImplementation((...args) => capture(() => install(...args)));
    vi.spyOn(runHistory, 'openSessionHistoryDb').mockImplementation(() => ({ db: openDb(selected.dbPath), dbPath: selected.dbPath }));
  }
  spiderExtension(pi as never, { ...hostUnitPorts,
    ledger: selected && { open: () => ({ db: openDb(selected.dbPath), project: selected, globalDb: openDb(catalogPath) }), schedule() {} },
    decisions: { canPost: () => true, openStore: selected && (() => ({ store: openDecisionStore(db, owner.sessionId), close() {} })) } });
  const emit = async (type: string, reason: string) => {
    const handlers = hooks.get(type) ?? [];
    for (const handler of selected ? [handlers[0], handlers[2], ...extra.get(type) ?? []] : handlers) await handler({ type, reason }, ctx);
  };
  cleanups.push(() => emit('session_shutdown', 'quit'));
  await emit('session_start', 'startup');

  // Keep the extension's data source inputs and real writer. No Herdr process or socket is needed.
  const ports = fakeMount.mock.calls[0][1].dataSource!;
  const source = createHerdrDataSource({ ...ports,
    resolveRunDb: selected ? ports.resolveRunDb : () => ({ db: openDb(runDbPath), dbPath: runDbPath, ledgerOwner }),
    openApprovalDbs: () => ({ global: openDbAt(globalDbPath, 'global'), repo: null }),
    runEvents: bus, scheduler: { listTriggers: () => [], subscribe: () => () => {} },
    readUsage: async () => ({ snapshots: [], budget: undefined, correctedMonth: null, correctedWindow: null, updatedAt: null }),
    readConfig: () => ({ limits: { auxiliaryPanes: 2, completedRows: 10, completedHours: 24 } }), clock: Date.now,
  });
  const queue = coalesceFeedWrites(async () => { await publishSessionFeed(feedRoot, await source.snapshot(owner)); });
  let pending = queue();
  source.subscribe(() => { pending = queue(); });
  cleanups.push(async () => { source.dispose(); await pending; });
  await pending;
  const readRaw = () => readFile(join(feedRoot, 'sessions', owner.sessionId, 'session.json'), 'utf8');
  const read = async (): Promise<{ needs?: unknown }> => JSON.parse(await readRaw());
  return {
    db, history, owner, ledgerOwner, read, readRaw, directNeeds: () => ports.needs!.read(owner.sessionId),
    snapshot: () => source.snapshot(owner), closeFeed: () => source.snapshot(owner, 'closed'), refresh: queue, flush: () => pending,
    notificationScreens: fakeMount.mock.calls[0]?.[1].notificationScreens,
    overlay: () => overlay,
    async publish() {
      const request = requestReport(history, ledgerOwner, { eventId: 'planning', ready: true });
      const snapshot = leaseSnapshot(history, ledgerOwner, request, 'reporter', { previous, previousRow, unresolved, isCurrentRun: () => true });
      submitDraft(snapshot, { kind: 'overview', text: 'Cache planning', unresolvedReviewCount: 0 });
      const report = publishReport(history, ledgerOwner, { snapshot });
      const notices = reportNotices(history, ledgerOwner, () => true, { historyDbPath: history.raw.name });
      expect(await notices.deliverNotice(report.publicationId)).toBe('acknowledged');
      return report;
    },
    async run(args: Record<string, unknown>) {
      const result = await tool.execute('needs-feed-test', args, undefined, undefined, ctx);
      expect(result.isError).toBe(false);
      return result.details;
    },
    async answer() {
      await openDecisions();
      expect(overlay).toBeDefined();
      overlay!.handleInput?.('1');
      overlay!.handleInput?.('\r');
      expect(db.prepare('SELECT state FROM decisions WHERE session_id = ? AND number = 1').pluck().get(owner.sessionId)).toBe('answered');
    },
  };
}

function insertDecision(db: Db, sessionId: string, number: number | bigint, title: string, at: number | bigint, waiting = false) {
  db.prepare(`INSERT INTO decisions (session_id, number, title, why, question, options_json, created_at, updated_at, waiting)
    VALUES (?, ?, ?, '', '', '[]', ?, ?, ?)`).run(sessionId, number, title, at, at, Number(waiting));
}
function historicalStatus(db: Db, sessionId: string, version: number, headline: string, at: number | bigint) {
  db.prepare('INSERT INTO status_reports (session_id, version, report_json, created_at) VALUES (?, ?, ?, ?)')
    .run(sessionId, version, JSON.stringify({ headline, done: [], now: [], next: [] }), at);
}

// Boundary rows exercise timestamps and text the normal publisher never emits.
function insertPublication(db: Db, sessionId: string, version: number, headline: string, at: number | string, key = project) {
  db.prepare(`INSERT OR IGNORE INTO ledger_owners(project, session_id, revision, next_number) VALUES (?, ?, 1, 1)`).run(key, sessionId);
  db.prepare(`INSERT INTO ledger_publications(publication_id, project, session_id, version, group_id, covered_revision,
    published_at, headline, unresolved, paused_count) VALUES (?, ?, ?, ?, ?, 1, ?, ?, 0, 0)`)
    .run(`${sessionId}:${version}`, key, sessionId, version, `group:${version}`, typeof at === 'number' ? new Date(at).toISOString() : at, headline);
}

it('uses the Pi screen openers for Herdr and leaves the current screen open on repeat', async () => {
  const f = await fixture(true);
  insertDecision(f.db, f.owner.sessionId, 1, 'Cache strategy', 100);
  await f.publish();
  historicalStatus(f.db, f.owner.sessionId, 1, 'Archived planning', Date.now());
  await f.refresh();
  expect((await f.read()).needs).toMatchObject({ status: { headline: 'Cache planning' } });
  try {
    const screens = f.notificationScreens;
    expect(screens).toBeDefined();
    screens!.openStatus();
    const statusScreen = f.overlay();
    const text = statusScreen?.render(100).join('\n');
    expect(text).toContain('Cache planning');
    expect(text).not.toContain('Archived planning');
    screens!.openStatus();
    expect(f.overlay()).toBe(statusScreen);
    screens!.openDecisions();
    const decisionsScreen = f.overlay();
    expect(decisionsScreen?.render(100).join('\n')).toContain('Cache strategy');
    screens!.openDecisions();
    expect(f.overlay()).toBe(decisionsScreen);
  } finally { await f.flush(); }
});

it('shows the same bounded publication in direct and automatic needs', async () => {
  const f = await fixture(true);
  const at = '2026-01-01T12:00:00Z';
  insertPublication(f.history, f.owner.sessionId, 1, '界'.repeat(81), at, f.ledgerOwner.project);
  const expected = { ...empty, status: { at: Date.parse(at), headline: '界'.repeat(79) + '…' } };
  expect((await f.snapshot()).needs).toEqual(expected);
  expect(f.directNeeds()).toEqual(expected);
});

it('drops a publication when permission is lost during a snapshot, without hiding decisions', async () => {
  const f = await fixture(true);
  insertDecision(f.db, f.owner.sessionId, 1, 'Cache strategy', 100);
  await f.publish();
  await f.flush();
  expect((await f.snapshot()).needs?.status?.headline).toBe('Cache planning');
  const pending = f.snapshot();
  // Lose the grant without changing the run or native database.
  const catalog = openDb(join(f.owner.cwd, 'catalog.db'));
  try { catalog.exec('UPDATE roam_meta SET importing=1'); } finally { catalog.close(); }
  const closing = await f.closeFeed();
  const denied = await pending;
  expect(denied.needs).toEqual({ openDecisions: 1, waiting: false, decision: { id: 'D1', at: 100, preview: 'Cache strategy' } });
  expect(denied.ledger.ready).toBe(false);
  expect(closing.needs?.status).toBeUndefined();
  expect((await f.snapshot()).needs?.status).toBeUndefined();
});

it('publishes the empty needs object when both tables are present', async () => {
  expect((await (await fixture()).read()).needs).toEqual(empty);
});

it('publishes only the owning session with the newest decision and latest report', async () => {
  const f = await fixture(), id = f.owner.sessionId;
  insertDecision(f.db, id, 1, 'Blocking decision', 100, true);
  insertDecision(f.db, id, 2, 'Same-millisecond older decision', 200);
  insertDecision(f.db, id, 3, 'Newest decision', 200);
  insertDecision(f.db, 'another-session', 1, 'Do not publish this decision', 300, true);
  historicalStatus(f.db, id, 900, 'Historical report', 999);
  insertPublication(f.history, id, 1, 'Old report', 99);
  insertPublication(f.history, id, 2, 'Latest report', 91);
  insertPublication(f.history, 'another-session', 3, 'Do not publish this report', 400);
  insertDecision(f.history, id, 1, 'History replica must not supply decisions', 999, true);
  historicalStatus(f.history, id, 500, 'History replica must not supply status', 999);
  await f.refresh();
  expect((await f.read()).needs).toEqual({ openDecisions: 3, waiting: true,
    decision: { id: 'D3', at: 200, preview: 'Newest decision' }, status: { at: 91, headline: 'Latest report' } });
});

it('does not reuse a cached headline after losing Ledger authority', async () => {
  const f = await fixture();
  await f.publish();
  await f.flush();
  expect((await f.snapshot()).needs?.status?.headline).toBe('Cache planning');
  f.history.exec('UPDATE roam_meta SET importing=1');
  const denied = await f.snapshot();
  expect(denied.ledger.ready).toBe(false);
  expect(denied.needs).toEqual(empty);
});

it('projects the published decision count and status in Notifications', async () => {
  const f = await fixture();
  await f.run(post);
  await f.run({ ...post, title: 'Retry policy' });
  await f.publish();
  await f.flush();
  const feed = parseFeed(await f.readRaw());
  expect(feed).not.toBeNull();
  const space = { id: 'work', name: 'Work', tabs: [{ id: 'tab' }] };
  const address = f.owner.terminal.address;
  const model = projectSpaceNotifications({ feeds: [feed!], space, now: Date.now(), read: 'ready', errors: [],
    scope: { spaces: [space], panes: [{ terminal: address, tab: 'tab' }], terminals: [{ address, state: 'live' }],
      liveOwners: new Set([f.owner.sessionId]) } });
  expect(model.health).toBe('ready');
  expect(model.counts).toEqual({ all: 2, decisions: 2, status: 1 });
  expect(model.rows).toEqual(expect.arrayContaining([
    expect.objectContaining({ kind: 'decisions', name: 'Owner', action: 'is waiting on 2 decisions', detail: 'Retry policy' }),
    expect.objectContaining({ kind: 'status', name: 'Owner', action: 'posted a status update', detail: 'Cache planning' }),
  ]));
});

it('writes a feed that passes the strict reader contract at the byte and count limits', async () => {
  const f = await fixture(), id = f.owner.sessionId;
  f.db.prepare(`WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 10001)
    INSERT INTO decisions (session_id, number, title, why, question, options_json, created_at, updated_at)
    SELECT ?, n, 'Decision', '', '', '[]', 1, 1 FROM seq`).run(id);
  const symbol = '𐐷'; // Four UTF-8 bytes and two UTF-16 code units.
  const limit = Number.MAX_SAFE_INTEGER;
  const lastInstant = 8_640_000_000_000_000; // Largest representable UTC date.
  insertDecision(f.db, id, limit, `a${symbol.repeat(80)}`, limit);
  insertPublication(f.history, id, 1, `b${symbol.repeat(60)}`, lastInstant);
  await f.refresh();
  const needs = parseFeed(await f.readRaw())?.needs;
  expect(needs).toEqual({ openDecisions: 9999, waiting: false,
    decision: { id: 'D9007199254740991', at: limit, preview: `a${symbol.repeat(79)}…` },
    status: { at: lastInstant, headline: `b${symbol.repeat(59)}…` } });
  insertDecision(f.db, id, 10002, symbol.repeat(80), limit);
  f.db.prepare('DELETE FROM decisions WHERE session_id = ? AND number = ?').run(id, limit);
  insertPublication(f.history, id, 2, symbol.repeat(60), 0);
  await f.refresh();
  expect((await f.read()).needs).toMatchObject({ decision: { preview: symbol.repeat(80) }, status: { at: 0, headline: symbol.repeat(60) } });
});

it('rejects invalid needs shapes at the reader boundary', async () => {
  const f = await fixture(), published = JSON.parse(await f.readRaw());
  const parse = (needs: unknown) => parseFeed(JSON.stringify({ ...published, needs }));
  expect(parse(undefined)).not.toBeNull();
  expect(parse({ ...empty, decision: { id: 'é'.repeat(64), at: 0, preview: 'x' } })).not.toBeNull();
  for (const invalid of [null, { ...empty, waiting: 1 }, { ...empty, openDecisions: -1 }, { ...empty, openDecisions: 10000 },
    { ...empty, openDecisions: 0.5 }, { ...empty, extra: true }, { ...empty, decision: null }, { ...empty, status: null },
    { ...empty, decision: { id: 'é'.repeat(64) + 'x', at: 0, preview: 'x' } },
    { ...empty, decision: { id: 'D1', at: 0, preview: '𐐷'.repeat(81) } },
    { ...empty, decision: { id: 'D1', at: 0, preview: 'x', extra: true } },
    { ...empty, status: { at: Number.MAX_SAFE_INTEGER + 1, headline: 'x' } },
    { ...empty, status: { at: 0, headline: '𐐷'.repeat(61) } },
    { ...empty, status: { at: 0, headline: 'x', extra: true } }]) expect(parse(invalid), JSON.stringify(invalid)).toBeNull();
});

it('replaces controls and separators and collapses whitespace at the feed boundary', async () => {
  const f = await fixture(), id = f.owner.sessionId;
  const text = '\r first\t\n\x01 \x1b second\x7f\x85\x9f third\u2028\u2029 fourth\u00a0  last \r';
  insertDecision(f.db, id, 1, text, 0, true);
  insertPublication(f.history, id, 1, text, 0);
  await f.refresh();
  const needs = parseFeed(await f.readRaw())?.needs;
  expect(needs).toEqual({ openDecisions: 1, waiting: true,
    decision: { id: 'D1', at: 0, preview: 'first second third fourth last' },
    status: { at: 0, headline: 'first second third fourth last' } });
});

it.each([
  { title: '\t\x7f\u2029', headline: '\u2028  \x9f', decisionAt: 123, statusAt: 456 },
  { title: 'Decision', headline: 'Report', decisionAt: -1, statusAt: '9007199254740992' },
  { title: 'Decision', headline: 'Report', decisionAt: 1.5, statusAt: -1 },
])('omits a decision or status whose fields cannot be published (%#)', async ({ title, headline, decisionAt, statusAt }) => {
  const f = await fixture(), id = f.owner.sessionId;
  insertDecision(f.db, id, 1, title, decisionAt, true);
  insertPublication(f.history, id, 1, headline, statusAt);
  await f.refresh();
  expect((await f.read()).needs).toEqual({ openDecisions: 1, waiting: true });
});

it('keeps the count but omits an unsafe decision ID and an unreadable status payload', async () => {
  const f = await fixture(), id = f.owner.sessionId;
  insertDecision(f.db, id, 9007199254740992n, 'Unsafe decision number', 1);
  insertPublication(f.history, id, 1, 'Previous publication', 1);
  insertPublication(f.history, id, 2, 'Unreadable', 'invalid');
  f.db.prepare('INSERT INTO status_reports (session_id, version, report_json, created_at) VALUES (?, 1, ?, 1)').run(id, '{');
  await f.refresh();
  expect((await f.read()).needs).toEqual({ openDecisions: 1, waiting: false });
});

it('redacts known credential patterns before writing decision and status text', async () => {
  const f = await fixture(), id = f.owner.sessionId;
  const credential = ['ghp_', 'fixture123456789012345678901234567890'].join('');
  insertDecision(f.db, id, 1, `Inspect ${credential}`, 1);
  insertPublication(f.history, id, 1, `Rotated ${credential}`, 2);
  await f.refresh();
  expect((await f.read()).needs).toEqual({ openDecisions: 1, waiting: false,
    decision: { id: 'D1', at: 1, preview: 'Inspect [REDACTED:github_personal_token]' },
    status: { at: 2, headline: 'Rotated [REDACTED:github_personal_token]' } });
});

it('omits needs when decisions are unavailable', async () => {
  const f = await fixture();
  expect((await f.read()).needs).toEqual(empty);
  f.db.exec('DROP TABLE decisions');
  await f.refresh();
  expect(await f.read()).not.toHaveProperty('needs');
});

it('keeps decisions without a historical status table and never falls back to archived reports', async () => {
  const f = await fixture();
  historicalStatus(f.db, f.owner.sessionId, 1, 'Archived', 1);
  await f.refresh();
  expect((await f.read()).needs).toEqual(empty);
  f.db.exec('DROP TABLE status_reports');
  insertDecision(f.db, f.owner.sessionId, 1, 'Decide now', 100);
  await f.refresh();
  expect((await f.read()).needs).toEqual({ openDecisions: 1, waiting: false, decision: { id: 'D1', at: 100, preview: 'Decide now' } });
});

it.each(['DROP TABLE ledger_publications', 'ALTER TABLE ledger_publications RENAME COLUMN headline TO unreadable'])(
  'omits unavailable status without losing the decision count: %s', async sql => {
    const f = await fixture();
    historicalStatus(f.db, f.owner.sessionId, 1, 'Archived', 1);
    f.history.exec(sql);
    await f.refresh();
    expect((await f.read()).needs).toEqual(empty);
  });

it('keeps the last publication while a new request is pending and emits no draft notice', async () => {
  const f = await fixture();
  const report = await f.publish();
  await f.flush();
  requestReport(f.history, { project, sessionId: f.owner.sessionId, home: 'native' }, { eventId: 'next', ready: true });
  await f.refresh();
  const feed = parseFeed(await f.readRaw());
  expect(feed?.ledger).toMatchObject({ staleReport: true });
  expect(feed?.needs?.status).toEqual({ at: Date.parse(report.publishedAt), headline: 'Cache planning' });
  expect(feed?.notifications).toHaveLength(1);
});

it.each([
  { change: 'post', act: async (f: Awaited<ReturnType<typeof fixture>>) => { await f.run(post); }, expected: { openDecisions: 1, waiting: true, decision: { id: 'D1', preview: 'Cache strategy' } } },
  { change: 'update', act: async (f: Awaited<ReturnType<typeof fixture>>) => { await f.run({ action: 'ask', op: 'update', id: 'D1', title: 'Use a cache', waiting: false }); },
    expected: { openDecisions: 1, waiting: false, decision: { id: 'D1', preview: 'Use a cache' } } },
  { change: 'answer', act: async (f: Awaited<ReturnType<typeof fixture>>) => f.answer(), expected: empty },
  { change: 'withdraw', act: async (f: Awaited<ReturnType<typeof fixture>>) => { await f.run({ action: 'ask', op: 'withdraw', id: 'D1', reason: 'No longer needed.' }); }, expected: empty },
  { change: 'set status', act: async (f: Awaited<ReturnType<typeof fixture>>) => { await f.publish(); },
    expected: { ...empty, status: { headline: 'Cache planning' } } },
])('republishes after $change without advancing the periodic timer', async ({ change, act, expected }) => {
  const f = await fixture();
  if (change !== 'post' && change !== 'set status') { await f.run(post); await f.refresh(); }
  await act(f);
  await f.flush();
  const { needs } = await f.read();
  if (expected === empty) expect(needs).toEqual(empty);
  else expect(needs).toMatchObject(expected);
});

it('picks up a removed decision on the existing periodic refresh', async () => {
  const f = await fixture();
  await f.run(post);
  await f.refresh();
  f.db.prepare('DELETE FROM decisions WHERE session_id = ?').run(f.owner.sessionId);
  await vi.advanceTimersByTimeAsync(2000);
  await f.flush();
  expect((await f.read()).needs).toEqual(empty);
});
