import { installLedgerDb } from "./fixtures/ledger-db";
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { afterEach, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { basename, join } from 'node:path';
import {
  appendEvent,
  bus,
  openDb,
  openDbAt,
  paths,
  resolveProjectReadOnlyIn,
  setGlobalDbPathForTests,
} from '@spider/db-core';
import * as admission from '../roam/admission.js';
import * as mountModule from '../herdr/mount.js';
import type { RunId, SessionId } from '../../../herdr/src/contracts.js';
import { cleanNotificationText } from '../notifications/action.js';
import { notificationAuthor, statusNoticeTitle } from '../notifications/presentation.js';
import { readNotifications, storeNotification } from '../notifications/store.js';
import spiderExtension, { SPIDER_PARAMETERS } from '../extension.js';
import { accentFixtureTheme } from './fixtures/accent-theme';
import { withPiEvents, hostUnitPorts } from './fixtures/pi-events.js';

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks(); vi.unstubAllEnvs(); setGlobalDbPathForTests(null);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function fixture(child = false, stores?: typeof publicationStores, sessionName: string | null = 'Juniper Vale') {
  const scratch = join(paths.scratch('worktree', process.cwd()), 'intentional-notices'); mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, 'case-')); roots.push(root); execFileSync('git', ['init', '-q', root]);
  setGlobalDbPathForTests(join(root, 'global.db'));
  vi.stubEnv('PI_SUBAGENT_CHILD', child ? '1' : '0');
  const appLaunches = vi.fn(), queue = vi.fn((_session: string): boolean => false);
  vi.spyOn(mountModule, 'mountHerdr').mockReturnValue({ enabled: () => false, owner: () => null, queueNotification: queue,
    execution: () => ({ environmentPolicy: (env: unknown) => env }), guard: async () => undefined, dispose: async () => {} } as never);
  const tools: any[] = [], hooks = new Map<string, Function[]>();
  const pi = { on(name: string, handler: Function) { hooks.set(name, [...hooks.get(name) ?? [], handler]); return () => {}; },
    registerTool: (tool: any) => tools.push(tool), registerCommand() {}, sendMessage: appLaunches, getSessionName: () => sessionName ?? undefined };
  const ctx = { cwd: root, mode: 'rpc', hasUI: false, ui: { notify: appLaunches }, sessionManager: { getSessionId: () => 'parent-session', getHeader: () => ({ type: 'session', id: 'parent-session', timestamp: '2026-01-01T00:00:00.000Z' }), getSessionFile: () => undefined, getEntries: () => [], getBranch: () => [] } };
  const ledger = stores?.(root, ctx.sessionManager.getSessionId());
  spiderExtension(withPiEvents(pi as never), { ...hostUnitPorts, ledger, decisions: { canPost: () => true } });
  const tool = tools.find(item => item.name === 'spider')!;
  const call = (id: string, args: Record<string, unknown>, context = ctx) => tool.execute(id, { action: 'notify', ...args }, undefined, undefined, context);
  const db = () => openDbAt(join(root, '.spider', 'project.db'), 'worktree');
  return { root, tool, call, ctx, db, hooks, appLaunches, queue, ledger };
}

const decision = {
  title: 'Cache strategy', why: 'The write path depends on which cache consistency rule we choose.',
  question: 'Which cache strategy should we use?',
  options: [{ label: 'No cache', effect: 'Read the current value on every request.' }, { label: 'Write-through', effect: 'Update the cache on each write.' }],
};

it.each(['Juniper Vale', null])('coalesces decision notices and names the author %s', async sessionName => {
  const f = fixture(false, undefined, sessionName);
  const name = sessionName ?? basename(f.root);
  const ctx = { ...f.ctx, mode: 'tui', hasUI: true, model: undefined, getContextUsage: () => undefined,
    ui: { ...f.ctx.ui, custom: async () => undefined, theme: accentFixtureTheme(), setTheme: () => ({ success: true }),
      setWidget() {}, setFooter() {}, getEditorText: () => '', setStatus() {} } };
  for (const hook of f.hooks.get('session_start') ?? []) await hook({ type: 'session_start', reason: 'startup' }, ctx);
  try {
    await f.call('ask-1', { action: 'ask', op: 'post', ...decision }, ctx);
    expect(f.queue.mock.calls).toEqual([['parent-session']]);
    const db = f.db();
    try {
      const notices = () => readNotifications(db, 'parent-session' as SessionId, Date.now());
      expect(notices()).toMatchObject([{ source: 'decision', title: `${name} is waiting on 1 decision`, message: '', urgency: 'attention' }]);
      await f.call('ask-2', { action: 'ask', op: 'post', ...decision, title: 'Release timing' }, ctx);
      expect(f.queue.mock.calls).toEqual([['parent-session'], ['parent-session']]);
      expect(notices()).toMatchObject([{ source: 'decision', title: `${name} is waiting on 2 decisions`, message: '', urgency: 'attention' }]);
      expect(db.prepare("SELECT id FROM events WHERE tool='notify'").all()).toHaveLength(2);
      await f.call('ask-list', { action: 'ask', op: 'list' }, ctx);
      await f.call('invalid', { action: 'ask', op: 'post', ...decision, why: 'Not enough context' }, ctx);
      expect(f.queue).toHaveBeenCalledTimes(2);
      expect(notices()).toHaveLength(1);
    } finally { db.close(); }
  } finally {
    for (const hook of f.hooks.get('session_shutdown') ?? []) await hook({ type: 'session_shutdown', reason: 'quit' }, ctx);
  }
});

// Only admission and Ledger run against this isolated, pre-switch layout.
function publicationStores(cwd: string, sessionId: string) {
  const machine = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const catalog = join(cwd, 'catalog.db');
  const globalDb = openDb(catalog);
  try {
    installLedgerDb(globalDb, machine, 'global');
    const project = resolveProjectReadOnlyIn(globalDb, cwd, sessionId);
    const db = openDb(project.dbPath);
    try {
      installLedgerDb(db, machine);
      db.prepare('INSERT INTO sessions(id,started_at,origin_machine) VALUES (?,1,?)').run(sessionId, machine);
    } finally { db.close(); }
    const gate: admission.Admission = { kind: 'ordinary', home: null, blockers: [] };
    vi.spyOn(admission, 'registerAdmission').mockImplementation((pi, ports) => {
      pi.on('session_start', (_, ctx) => ports.setContext?.(ctx));
      pi.on('session_shutdown', () => ports.setContext?.(undefined));
      return { inspect: () => gate, whenSettled: async () => gate, refreshInitialHome: async () => gate,
        close: async () => {}, freeze: async () => {}, unfreeze: async () => {} };
    });
    return {
      dbPath: project.dbPath,
      open(root: string, id: string) {
        if (root !== cwd || id !== sessionId) throw Error('Unexpected project');
        return { db: openDb(project.dbPath), project, globalDb: openDb(catalog) };
      },
      schedule() {},
    };
  } finally { globalDb.close(); }
}

it.each(['Juniper Vale', null])('names the author %s in the one notification for a published overview', async sessionName => {
  const f = fixture(false, publicationStores, sessionName);
  const sessionId = f.ctx.sessionManager.getSessionId() as SessionId;
  const lifecycle = async (type: string, reason: string) => {
    // Admission, compaction delivery, then Ledger. Other producers use different stores.
    for (const hook of f.hooks.get(type)!.slice(0, 3)) await hook({ type, reason }, f.ctx);
  };
  const observed: string[] = [];
  const off = bus.on(event => { if (event.tool === 'notify') observed.push(event.sessionId); });
  const db = openDb(f.ledger!.dbPath);
  try {
    await lifecycle('session_start', 'startup');
    await f.call('work', { action: 'ledger', op: 'add', goal: 'Cache writes', doneWhen: 'Verified', next: 'Review results' });
    const id = db.prepare('SELECT id FROM ledger_work').pluck().get();
    expect(id).toEqual(expect.any(String));
    const draft = { action: 'status', op: 'set', ownerRevision: 1, parts: [
      { kind: 'overview', text: 'Cache writes are ready', unresolvedReviewCount: 0 },
      { kind: 'section', id, sourceRevision: 1, text: 'Check private results', referenceIds: [] },
    ] };
    expect(await f.call('legacy-status', { action: 'status', op: 'set', headline: 'Not published', done: [], now: ['Check'], next: ['Review'] }))
      .toMatchObject({ isError: true });
    expect(await f.call('invalid-status', { ...draft, parts: [] })).toMatchObject({ isError: true });
    expect(readNotifications(db, sessionId, Date.now())).toEqual([]);
    expect(await f.call('status-set', draft)).toMatchObject({ details: { requested: true } });
    const view = await f.call('status-view', { action: 'status', op: 'view' });
    expect(view.content[0].text).toContain('Check private results');
    expect(await f.call('status-set', draft)).toMatchObject({ details: { requested: false } });
    const publication = db.prepare('SELECT publication_id FROM ledger_publications').pluck().get();
    expect(readNotifications(db, sessionId, Date.now())).toMatchObject([
      { id: `status:${publication}`, source: 'status', title: `${sessionName ?? basename(f.root)} posted a status update`, message: 'Cache writes are ready', urgency: 'low' },
    ]);
    expect(observed).toEqual([sessionId]);
    expect(f.queue).not.toHaveBeenCalled();
    expect(f.appLaunches).not.toHaveBeenCalled();
  } finally {
    off(); db.close();
    await lifecycle('session_shutdown', 'quit');
  }
});

it.each([false, true])('refuses arbitrary notifications and points to ask/status (child: %s)', async child => {
  const f = fixture(child);
  const note = await f.call('retired', { action: 'notify', message: 'Choose a fix', urgency: 'attention', cwd: '/nonexistent/unsafe-cwd' });
  expect(note).toMatchObject({ isError: true, content: [{ type: 'text', text: expect.stringMatching(/retired.*ask post.*status set/i) }] });
  expect(f.queue).not.toHaveBeenCalled();
});

it('does not expose a secret from the session name in a status title', () => {
  const secret = ['ghp_', 'fixture123456789012345678901234567890'].join('');
  const title = statusNoticeTitle(notificationAuthor(`Agent ${secret}`, '/project'));
  expect(title).not.toContain(secret);
  expect(title).toContain('[REDACTED:');
  expect(title).toContain('posted a status update');
});

it('cleans control characters and secrets from decision and status text', () => {
  const secret = ['ghp_', 'fixture123456789012345678901234567890'].join('');
  const cleaned = cleanNotificationText(`start\u202e${secret}\u2029end`);
  expect(cleaned).not.toContain(secret);
  expect(cleaned).toContain('[REDACTED:');
  expect(cleaned).not.toMatch(/[\u202e\u2029]/);
});

it('keeps at most 64 qualifying occurrences and sorts equal timestamps by ID', () => {
  const f = fixture(), db = f.db(), sessionId = 'parent-session' as SessionId, now = Date.now();
  try {
    const caller = { sessionId, runId: null }, input = { message: 'Choose a fix', urgency: 'attention' as const };
    const notes = Array.from({ length: 65 }, (_, i) => storeNotification(db, caller, `call-${i}`, input, now));
    const listed = readNotifications(db, sessionId, now);
    expect(listed).toHaveLength(64);
    expect(listed.map(note => note.id)).toEqual(notes.map(note => note.id).sort().slice(0, 64));
    const child = storeNotification(db, { sessionId, runId: 'run-a' as RunId }, 'call-0', input, now);
    expect(child.id).not.toBe(notes[0].id);
  } finally { db.close(); }
});

it('includes the seven-day boundary, excludes expired and generic events', () => {
  const f = fixture(), db = f.db(), sessionId = 'parent-session' as SessionId, now = Date.now(), age = 7 * 86400000;
  try {
    const caller = { sessionId, runId: null }, input = { message: 'Choose a fix', urgency: 'attention' as const };
    const old = storeNotification(db, caller, 'old', input, now - age - 1);
    const boundary = storeNotification(db, caller, 'boundary', input, now - age);
    const current = storeNotification(db, caller, 'current', input, now);
    appendEvent(db, { sessionId, ts: now, phase: 'after', tool: 'exec', payload: { version: 1, kind: 'agent-notification', id: 'fake' } });
    appendEvent(db, { sessionId, ts: now, phase: 'after', tool: 'notify', payload: { version: 1, kind: 'tool-result', id: 'generic' } });
    db.prepare("INSERT INTO events (session_id, ts, phase, tool, payload) VALUES (?, ?, 'after', 'notify', ?)").run(sessionId, now, '{');
    expect(readNotifications(db, sessionId, now).map(note => note.id)).toEqual([current.id, boundary.id]);
    expect(readNotifications(db, sessionId, now).some(note => note.id === old.id)).toBe(false);
  } finally { db.close(); }
});

it('does not publish an occurrence when its surrounding transaction rolls back', () => {
  const f = fixture(), db = f.db(), observed: string[] = [], off = bus.on(event => { if (event.tool === 'notify') observed.push(event.sessionId); });
  try {
    expect(() => db.transaction(() => {
      storeNotification(db, { sessionId: 'parent-session' as SessionId, runId: null }, 'rolled-back', { message: 'Choose a fix', urgency: 'attention' }, Date.now());
      throw new Error('rollback');
    })()).toThrow('rollback');
    expect(observed).toEqual([]); expect(db.prepare("SELECT id FROM events WHERE tool='notify'").all()).toEqual([]);
  } finally { off(); db.close(); }
});

it('keeps the notify compatibility refusal without advertising it as a tool', () => {
  const f = fixture();
  expect(SPIDER_PARAMETERS.properties.action.enum).toContain('notify');
  expect(SPIDER_PARAMETERS.properties.action.description).toMatch(/notify verb is retired/i);
  expect(SPIDER_PARAMETERS.properties).not.toHaveProperty('urgency');
  expect(f.tool.description).toMatch(/ask post.*status set.*automatically/);
});
