import { installLedgerDb } from "./fixtures/ledger-db";
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { afterEach, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import {
  appendEvent,
  bus,
  openDb,
  openDbAt,
  openGlobal,
  paths,
  resolveProject,
  resolveProjectReadOnlyIn,
  setGlobalDbPathForTests,
} from '@spider/db-core';
import * as admission from '../roam/admission.js';
import * as mountModule from '../herdr/mount.js';
import { RunStore } from '../../../subagents/src/run-store.js';
import type { RunId, SessionId } from '../../../herdr/src/contracts.js';
import type { ActionCtx } from '../dispatch';
import { notifyHandler } from '../notifications/action.js';
import { readNotifications, storeNotification } from '../notifications/store.js';
import spiderExtension, { SPIDER_PARAMETERS } from '../extension.js';
import { accentFixtureTheme } from './fixtures/accent-theme';
import { withPiEvents, hostUnitPorts } from './fixtures/pi-events.js';

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks(); vi.unstubAllEnvs(); setGlobalDbPathForTests(null);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function fixture(child = false, stores?: typeof publicationStores) {
  const scratch = join(paths.scratch('worktree', process.cwd()), 'intentional-notices'); mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, 'case-')); roots.push(root); execFileSync('git', ['init', '-q', root]);
  setGlobalDbPathForTests(join(root, 'global.db'));
  vi.stubEnv('PI_SUBAGENT_CHILD', child ? '1' : '0');
  const appLaunches = vi.fn(), queue = vi.fn((_session: string): boolean => false);
  vi.spyOn(mountModule, 'mountHerdr').mockReturnValue({ enabled: () => false, owner: () => null, queueNotification: queue,
    execution: () => ({ environmentPolicy: (env: unknown) => env }), guard: async () => undefined, dispose: async () => {} } as never);
  const tools: any[] = [], hooks = new Map<string, Function[]>();
  const pi = { on(name: string, handler: Function) { hooks.set(name, [...hooks.get(name) ?? [], handler]); return () => {}; },
    registerTool: (tool: any) => tools.push(tool), registerCommand() {}, sendMessage: appLaunches, getSessionName: () => 'spiderman' };
  const ctx = { cwd: root, mode: 'rpc', hasUI: false, ui: { notify: appLaunches }, sessionManager: { getSessionId: () => 'parent-session', getHeader: () => ({ type: 'session', id: 'parent-session', timestamp: '2026-01-01T00:00:00.000Z' }), getSessionFile: () => undefined, getEntries: () => [], getBranch: () => [] } };
  const ledger = stores?.(root, ctx.sessionManager.getSessionId());
  spiderExtension(withPiEvents(pi as never), { ...hostUnitPorts, ledger, decisions: { canPost: () => true } });
  const tool = tools.find(item => item.name === 'spider')!;
  const call = (id: string, args: Record<string, unknown>, context = ctx) => tool.execute(id, { action: 'notify', ...args }, undefined, undefined, context);
  const db = () => openDbAt(join(root, '.spider', 'project.db'), 'worktree');
  const internal = async (toolCallId: string, args: Record<string, unknown>, context = ctx) => {
    if (!child) db().close();
    const details = notifyHandler({ action: 'notify', ...args },
      { cwd: context.cwd, sessionId: context.sessionManager.getSessionId(), toolCallId } as ActionCtx, queue);
    return { details };
  };
  return { root, tool, call, internal, ctx, db, hooks, appLaunches, queue, ledger };
}

const decision = {
  title: 'Cache strategy', why: 'The write path depends on which cache consistency rule we choose.',
  question: 'Which cache strategy should we use?',
  options: [{ label: 'No cache', effect: 'Read the current value on every request.' }, { label: 'Write-through', effect: 'Update the cache on each write.' }],
};

it('publishes one session-level decision notice per post and coalesces the feed', async () => {
  const f = fixture();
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
      expect(notices()).toMatchObject([{ source: 'decision', title: 'spiderman is waiting on 1 decision', message: '', urgency: 'attention' }]);
      await f.call('ask-2', { action: 'ask', op: 'post', ...decision, title: 'Release timing' }, ctx);
      expect(f.queue.mock.calls).toEqual([['parent-session'], ['parent-session']]);
      expect(notices()).toMatchObject([{ source: 'decision', title: 'spiderman is waiting on 2 decisions', message: '', urgency: 'attention' }]);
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

it('notifies once for the published overview, never for a section, replay, rejection or read', async () => {
  const f = fixture(false, publicationStores);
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
      { id: `status:${publication}`, source: 'status', title: 'Spider posted a status update', message: 'Cache writes are ready', urgency: 'low' },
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

it('prepares an existing unregistered history before storing a notification', () => {
  const f = fixture();
  f.db().close();
  const project = resolveProject(f.root, { mode: 'read-only' });
  expect(existsSync(project.repoDbPath)).toBe(false);
  expect(notifyHandler({ action: 'notify', message: 'A notice' },
    { cwd: f.root, sessionId: 'parent-session', toolCallId: 'notice-1' } as ActionCtx, f.queue)).toMatchObject({ ok: true });
  expect(existsSync(project.repoDbPath)).toBe(true);
  expect(openGlobal().prepare('SELECT db_path FROM projects WHERE project_key=?').pluck().get(project.projectKey)).toBe(project.dbPath);
});

it('stores with no app and no Herdr activation', async () => {
  const f = fixture();
  const result = await f.internal('call-1', { message: 'Choose a fix' });
  expect(result.details).toMatchObject({ ok: true, presentation: 'stored' });
  expect(f.appLaunches).not.toHaveBeenCalled();
  const db = f.db();
  try { expect(db.prepare("SELECT phase, tool FROM events WHERE session_id=?").all('parent-session')).toEqual([{ phase: 'after', tool: 'notify' }]); }
  finally { db.close(); }
});

it('stores a distinct occurrence for each call even when the provider reuses its ID', async () => {
  const f = fixture();
  const first = await f.internal('call-1', { message: 'Choose a fix' });
  const again = await f.internal('call-1', { message: 'Choose a fix' });
  const second = await f.internal('call-1', { message: 'Choose another fix' });
  expect(again.details.id).not.toBe(first.details.id); expect(second.details.id).not.toBe(again.details.id);
  const db = f.db();
  try { expect(db.prepare("SELECT id FROM events WHERE session_id=? AND tool='notify'").all('parent-session')).toHaveLength(3); }
  finally { db.close(); }
});

it('removes bidirectional and line separator controls from stored text', async () => {
  const f = fixture();
  await f.internal('bidi', { message: 'start\u200e\u200f\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069\u2028\u2029end' });
  const db = f.db();
  try {
    const rows = readNotifications(db, 'parent-session' as SessionId, Date.now());
    expect(rows[0].message).toMatch(/^start\s+end$/);
    expect(rows[0].message).not.toMatch(/[\u200e\u200f\u202a-\u202e\u2066-\u2069\u2028\u2029]/);
  } finally { db.close(); }
});

it('explains why nested and inaccessible remote subagents cannot notify', async () => {
  const f = fixture(true);
  vi.stubEnv('PI_SPIDER_SESSION_ID', 'child-session'); vi.stubEnv('PI_SPIDER_TOP_SESSION_ID', 'parent-session');
  vi.stubEnv('PI_SUBAGENT_RUN_ID', 'nested'); vi.stubEnv('PI_SPIDER_DB_PATH', join(f.root, 'missing.db'));
  await expect(f.internal('nested', { message: 'Choose a fix' })).rejects.toThrow(/nested or remote subagents/i);
  vi.stubEnv('PI_SPIDER_SESSION_ID', 'parent-session');
  await expect(f.internal('remote', { message: 'Choose a fix' })).rejects.toThrow(/nested or remote subagents/i);
  vi.stubEnv('PI_SPIDER_DB_PATH', '');
  await expect(f.internal('missing-remote', { message: 'Choose a fix' })).rejects.toThrow(/nested or remote subagents/i);
});

it('explains when a recorded subagent run belongs to another machine', async () => {
  const f = fixture(true), db = f.db(), store = new RunStore(db);
  const run = store.create({ sessionId: 'parent-session', agent: 'worker' });
  store.start(run.id); store.setPid(run.id, process.pid, process.pid);
  db.prepare('UPDATE roam_meta SET machine_id=? WHERE id=1').run('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'); db.close();
  vi.stubEnv('PI_SPIDER_DB_PATH', join(f.root, '.spider', 'project.db')); vi.stubEnv('PI_SPIDER_SESSION_ID', 'parent-session');
  vi.stubEnv('PI_SPIDER_TOP_SESSION_ID', 'parent-session'); vi.stubEnv('PI_SUBAGENT_RUN_ID', run.id);
  await expect(f.internal('remote-run', { message: 'Choose a fix' })).rejects.toThrow(/nested or remote subagents/i);
});

it('validates input before resolving caller-supplied storage or focus parameters', async () => {
  const f = fixture();
  for (const extra of [{ cwd: '/nonexistent/unsafe-cwd' }, { on: 'elsewhere.invalid' }, { toolCallId: 'spoofed' }, { sessionId: 'other' }, { focus: true }]) {
    await expect(f.internal('invalid', { message: 'Choose a fix', ...extra })).rejects.toThrow(/unsupported.*parameter/i);
  }
  const secretOnly = ['ghp_', 'fixture123456789012345678901234567890'].join('');
  for (const args of [{}, { message: '  ' }, { message: secretOnly }, { message: 'x', urgency: 'loud' }, { message: '🚀'.repeat(501) }, { message: 42 }]) {
    await expect(f.internal('invalid', args)).rejects.toThrow();
  }
  await expect(f.internal('', { message: 'Choose a fix' })).rejects.toThrow(/tool call ID/i);
  expect(f.queue).not.toHaveBeenCalled(); expect(f.appLaunches).not.toHaveBeenCalled();
});

it('accepts all urgencies and counts Unicode code points after scrubbing', async () => {
  const f = fixture();
  for (const urgency of ['low', 'attention', 'urgent']) {
    const result = await f.internal(urgency, { message: '  Choose a fix  ', urgency });
    expect(result.details).toMatchObject({ ok: true, presentation: 'stored' });
  }
  const max = await f.internal('max', { message: '🚀'.repeat(500) }); expect(max.details.ok).toBe(true);
  const secret = ['ghp_', 'fixture123456789012345678901234567890'].join('');
  await f.internal('secret', { message: `Review credential ${secret}` });
  const db = f.db();
  try {
    const rows = db.prepare("SELECT payload FROM events WHERE tool='notify' ORDER BY id").all() as { payload: string }[];
    const payloads = rows.map(row => JSON.parse(row.payload));
    expect(payloads.slice(0, 3).map(row => row.urgency)).toEqual(['low', 'attention', 'urgent']);
    expect(payloads[3]).toMatchObject({ urgency: 'attention', message: '🚀'.repeat(500) });
    expect(payloads[4].message).toContain('[REDACTED:'); expect(payloads[4].message).not.toContain(secret);
  } finally { db.close(); }
});

it('attributes a child notice to its verified parent despite a different cwd', async () => {
  const f = fixture(true), db = f.db(); const childCwd = join(f.root, 'elsewhere'); mkdirSync(childCwd); execFileSync('git', ['init', '-q', childCwd]);
  const store = new RunStore(db), run = store.create({ sessionId: 'parent-session', agent: 'worker' });
  store.start(run.id); store.setPid(run.id, process.pid, process.pid); db.close();
  vi.stubEnv('PI_SPIDER_DB_PATH', join(f.root, '.spider', 'project.db'));
  vi.stubEnv('PI_SPIDER_SESSION_ID', 'parent-session'); vi.stubEnv('PI_SPIDER_TOP_SESSION_ID', 'parent-session'); vi.stubEnv('PI_SUBAGENT_RUN_ID', run.id);
  const ctx = { ...f.ctx, cwd: childCwd, sessionManager: { ...f.ctx.sessionManager, getSessionId: () => 'child-session' } };
  const result = await f.internal('child-call', { message: 'Choose a fix' }, ctx);
  expect(result.details).toMatchObject({ ok: true, presentation: 'stored' });
  const check = f.db();
  try {
    const row = check.prepare("SELECT session_id, phase, tool, payload FROM events WHERE tool='notify'").get() as any;
    expect(row).toMatchObject({ session_id: 'parent-session', phase: 'after', tool: 'notify' });
    expect(JSON.parse(row.payload)).toMatchObject({ version: 1, kind: 'agent-notification', runId: run.id });
  } finally { check.close(); }
  expect(f.queue).not.toHaveBeenCalled(); expect(f.appLaunches).not.toHaveBeenCalled();
  expect(existsSync(join(childCwd, '.spider', 'project.db'))).toBe(false);
});

it('refuses missing or mismatched inherited child ownership', async () => {
  const f = fixture(true), db = f.db(), run = new RunStore(db).create({ sessionId: 'another-owner', agent: 'worker' });
  new RunStore(db).setPid(run.id, process.pid, process.pid); db.close();
  vi.stubEnv('PI_SPIDER_DB_PATH', ''); vi.stubEnv('PI_SPIDER_SESSION_ID', ''); vi.stubEnv('PI_SUBAGENT_RUN_ID', '');
  await expect(f.internal('missing', { message: 'Choose a fix' })).rejects.toThrow(/owner|ownership/i);
  vi.stubEnv('PI_SPIDER_DB_PATH', join(f.root, '.spider', 'project.db')); vi.stubEnv('PI_SPIDER_SESSION_ID', 'parent-session'); vi.stubEnv('PI_SPIDER_TOP_SESSION_ID', 'parent-session'); vi.stubEnv('PI_SUBAGENT_RUN_ID', run.id);
  await expect(f.internal('mismatch', { message: 'Choose a fix' })).rejects.toThrow(/owner|ownership/i);
  const check = f.db();
  try {
    const foreign = new RunStore(check).create({ sessionId: 'parent-session', agent: 'worker' });
    new RunStore(check).setPid(foreign.id, process.pid + 10000, process.pid);
    vi.stubEnv('PI_SUBAGENT_RUN_ID', foreign.id);
    await expect(f.internal('foreign-pid', { message: 'Choose a fix' })).rejects.toThrow(/owner|ownership/i);
    expect(check.prepare("SELECT id FROM events WHERE tool='notify'").all()).toEqual([]);
  } finally { check.close(); }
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

it('returns panel-feed only after commit and never queues a failed write', async () => {
  const f = fixture();
  f.queue.mockImplementation(() => { const db = f.db(); try { expect(db.prepare("SELECT id FROM events WHERE tool='notify'").all()).toHaveLength(1); } finally { db.close(); } return true; });
  const result = await f.internal('queued', { message: 'Choose a fix' }); expect(result.details.presentation).toBe('panel-feed');
  const db = f.db(); db.exec("CREATE TRIGGER reject_notice BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT, 'fixture commit failure'); END"); db.close();
  await expect(f.internal('failed', { message: 'Choose another fix' })).rejects.toThrow(/fixture commit failure/i);
  expect(f.queue).toHaveBeenCalledTimes(1); expect(f.appLaunches).not.toHaveBeenCalled();
});

it('does not queue or announce a notification when SQLite rejects commit', async () => {
  const f = fixture(), db = f.db(), observed: string[] = [], off = bus.on(event => { if (event.tool === 'notify') observed.push(event.sessionId); });
  db.exec(`CREATE TABLE parent_key (id INTEGER PRIMARY KEY);
    CREATE TABLE deferred_ref (parent INTEGER REFERENCES parent_key(id) DEFERRABLE INITIALLY DEFERRED);
    CREATE TRIGGER reject_notice_on_commit AFTER INSERT ON events BEGIN INSERT INTO deferred_ref(parent) VALUES (999); END`); db.close();
  try {
    await expect(f.internal('commit-failure', { message: 'Choose a fix' })).rejects.toThrow(/foreign key constraint/i);
    expect(f.queue).not.toHaveBeenCalled(); expect(observed).toEqual([]);
    const check = f.db(); try { expect(check.prepare("SELECT id FROM events WHERE tool='notify'").all()).toEqual([]); } finally { check.close(); }
  } finally { off(); }
});

it('keeps the notify compatibility refusal without advertising it as a tool', () => {
  const f = fixture();
  expect(SPIDER_PARAMETERS.properties.action.enum).toContain('notify');
  expect(SPIDER_PARAMETERS.properties.action.description).toMatch(/notify verb is retired/i);
  expect(SPIDER_PARAMETERS.properties).not.toHaveProperty('urgency');
  expect(f.tool.description).toMatch(/ask post.*status set.*automatically/);
});
