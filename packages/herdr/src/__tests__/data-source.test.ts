// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import {
  installLedgerSchema,
  openDb,
  openDbAt,
  openDbReadOnly,
  setGlobalDbPathForTests,
  bindSession,
  bus,
  appendRunEvent,
  type Db,
  installLedgerReviewSchema,
  installLedgerPublicationSchema,
  registerProject,
} from '@spider/db-core';
import { emitEscalation, emitStatus } from '../../../subagents/src/run-events.js';
import { registerChild, unregisterChild } from '../../../subagents/src/coordinators.js';
import { RunStore } from '../../../subagents/src/run-store.js';
import { commitChange, commitReviewedAdd } from '@spider/ledger';
import { parseCurrentFeed } from '../../assets/shared/feed.js';
import { stageWrite } from '../../../memory/src/staging.js';
import { storeNotification } from '../../../host/src/notifications/store.js';
import { SessionScheduler } from '../../../host/src/loop/index.js';
import { createHerdrDataSource, sameFeedContent, type HostDataSourceOptions } from '../../../host/src/herdr/data-source.js';
import { openSessionHistoryDb, openSessionRunDb } from '../../../host/src/session-run-db.js';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { atomicPrivateWrite } from '../feed/publisher.js';
import type { Owner, SessionFeed } from '../contracts.js';
const root = resolve('.spider/scratch/h/ds');
let dir: string;
let owner: Owner;
const parent = { project: 'worktree:fixture:main', sessionId: 'session-a', home: 'native' } as const;
const add = (goal: string) => ({ op: 'add' as const, operationId: goal, goal, next: 'Check results', doneWhen: 'Verified' });
let ownedId: string;
let db: Db; let globalDb: Db; let repoDb: Db; let scheduler: SessionScheduler; let options: HostDataSourceOptions; let ownedRunId: string; let globalApprovalId: string;
const now = Date.UTC(2026, 0, 15);
const nextAt = now + 60_000;
const ctx = { mode: 'tui', isIdle: () => false, sessionManager: { getSessionId: () => owner.sessionId, getEntries: () => [] }, ui: { notify() {} } } as unknown as ExtensionContext;
beforeEach(async () => {
  mkdirSync(dirname(root), { recursive: true });
  dir = mkdtempSync(root);
  owner = { sessionId: 'session-a' as Owner['sessionId'], generation: 'generation-a' as Owner['generation'], terminal: { coreId: 'core-a' as Owner['terminal']['coreId'], terminalId: 't1' as Owner['terminal']['terminalId'], address: 't1' as Owner['terminal']['address'], socket: join(dir, 'core.sock'), sessionNamespace: 'fixture' }, cwd: dir, sessionFile: null, name: null };
  vi.stubEnv('PI_SUBAGENT_CHILD', ''); vi.stubEnv('SPIDER_GLOBAL_ROOT', join(dir, 'global')); vi.useFakeTimers(); vi.setSystemTime(now);
  const dbPath = join(dir, 'runs.db'), globalPath = join(dir, 'global.db'), repoPath = join(dir, 'repo.db');
  db = openDbAt(dbPath, 'worktree'); globalDb = openDbAt(globalPath, 'global'); repoDb = openDbAt(repoPath, 'repo'); setGlobalDbPathForTests(globalPath);
  const project = { projectKey: 'bound-fixture', realPath: dir, cwd: dir, worktreeRoot: dir,
    dbPath, repoDbPath: repoPath, stateRoot: dir, storage: 'native' as const };
  registerProject(project);
  const store = new RunStore(db); ownedRunId = store.create({ sessionId: owner.sessionId, agent: 'worker', name: 'owned' }).id; store.start(ownedRunId); store.setLaunch(ownedRunId, { childMode: 'rpc' });
  const foreign = store.create({ sessionId: 'foreign-session', agent: 'worker', name: 'foreign' }).id; store.start(foreign);
  installLedgerSchema(db);
  installLedgerReviewSchema(db);
  installLedgerPublicationSchema(db);
  db.prepare('UPDATE roam_meta SET store_key=?').run(parent.project);
  for (const id of [owner.sessionId, 'foreign-session', 'empty-session']) {
    db.prepare('INSERT INTO sessions(id, started_at, origin_machine) SELECT ?, ?, machine_id FROM roam_meta').run(id, now);
  }
  ownedId = commitChange(db, parent, add('Owned work')).id;
  commitChange(db, { ...parent, sessionId: 'foreign-session' }, add('Foreign work'));
  globalApprovalId = stageWrite(globalDb, 'global', { category: 'convention', content: 'Use generic fixtures', source: 'user' }, { autoStage: true }).uuid!;
  stageWrite(repoDb, 'repo', { category: 'convention', content: 'Repository pending note', source: 'user' }, { autoStage: true });
  const pi = { appendEntry() {}, sendUserMessage() {} } as unknown as ExtensionAPI;
  scheduler = new SessionScheduler(pi, { resolveTimeZone: tz => tz ?? 'UTC', parseAt: value => Date.parse(value), formatInZone: at => new Date(at).toISOString(), parseCron: () => ({}), nextCronAt: () => nextAt });
  await scheduler.loop({ name: 'morning', prompt: 'check external result', cron: '0 8 * * *', tz: 'UTC' }, ctx);
  options = {
    resolveRunDb: o => ({ ...openSessionRunDb(o.cwd, o.sessionId, project, "existing"), ledgerOwner: o.sessionId === parent.sessionId ? parent : null }),
    openApprovalDbs: () => ({ global: openDb(globalPath), repo: { db: openDb(repoPath), repoKey: 'fixture-repository' } }),
    runEvents: bus, scheduler,
    readUsage: async () => ({ snapshots: [{ ts: now, creditsUsed: 80, resetDate: '2026-02-01', accountLogin: 'fixture', raw: {} }], budget: 100, correctedMonth: null, correctedWindow: null, updatedAt: now }),
    readConfig: () => ({ limits: { auxiliaryPanes: 2, completedRows: 50, completedHours: 24 } }), clock: () => Date.now(),
  };
});
afterEach(async () => { scheduler?.shutdown(); db?.close(); globalDb?.close(); repoDb?.close(); setGlobalDbPathForTests(null); vi.useRealTimers(); vi.unstubAllEnvs(); await rm(dir, { recursive: true, force: true }); });
it('switches an empty native history feed to the first real store without a reload', async () => {
  const fresh = join(dir, 'fresh'); await mkdir(fresh); execFileSync('git', ['init', '-q', fresh]);
  const freshOwner = { ...owner, cwd: fresh };
  options.resolveRunDb = o => openSessionHistoryDb(o.cwd, o.sessionId);
  const source = createHerdrDataSource(options);
  try {
    expect((await source.snapshot(freshOwner)).runs.rows).toEqual([]);
    expect(existsSync(join(fresh, '.spider', 'project.db'))).toBe(false);
    const opened = openSessionRunDb(fresh, owner.sessionId, undefined, 'write');
    const id = new RunStore(opened.db).create({ sessionId: owner.sessionId, agent: 'worker', name: 'first run' }).id;
    opened.db.close();
    expect((await source.snapshot(freshOwner)).runs.rows.map(row => row.id)).toContain(id);
  } finally { source.dispose(); }
});

it('closes the last snapshot with its next revision and no further live reads', async () => {
  const source = createHerdrDataSource(options);
  try {
    const live = await source.snapshot(owner);
    options.resolveRunDb = () => { throw new Error('No reads during closure'); };
    options.readOwnerFacts = async () => { throw new Error('No layout calls during closure'); };
    await vi.advanceTimersByTimeAsync(2000);
    const closed = await source.snapshot(owner, 'closed');
    expect(closed).toMatchObject({ lifecycle: 'closed', ipc: null, sessionId: owner.sessionId, generation: owner.generation, revision: live.revision + 1, updatedAt: now + 2000 });
    expect(closed.ledger).toBe(live.ledger); expect(closed.runs).toEqual(live.runs); expect(closed.errors).toEqual(live.errors);
  } finally { source.dispose(); }
});

it('does not attribute global approvals or account budget to a session', async () => {
  const source = createHerdrDataSource(options);
  try {
    const feed = await source.snapshot(owner);
    expect(feed.approvals.find(a => a.uuid === globalApprovalId)).toMatchObject({ scope: 'global', ownerSessionId: null });
    expect(feed.pace).toMatchObject({ scope: 'shared', used: 80, budget: 100, updatedAt: now });
    expect(feed.runs.rows.map(r => r.id)).toEqual([ownedRunId]);
    expect(feed.version).toBe(2);
    expect(feed).not.toHaveProperty('todos');
    expect(feed.ledger).toMatchObject({ ready: true, total: 1, active: 1, truncated: false,
      rows: [{ sessionId: owner.sessionId, id: ownedId, goal: 'Owned work', state: 'Next', next: 'Check results' }] });
    expect(parseCurrentFeed(JSON.stringify(feed))?.ledger).toEqual(feed.ledger);
    expect(feed.triggers[0]).toMatchObject({ name: 'morning', nextAt, tz: 'UTC' });
  } finally { source.dispose(); }
});
it('bounds the authorized active page without losing totals or the latest change', async () => {
  for (let i = 0; i < 24; i++) commitChange(db, parent, add(`Work ${i}`));
  const ended = commitChange(db, parent, add('Old work'));
  commitChange(db, parent, { op: 'abandon', operationId: 'end', id: ended.id, expectedRevision: 1, reason: 'Not needed' });
  vi.setSystemTime(now + 1);
  const blocked = commitReviewedAdd(db, parent, add('Waiting'), { kind: 'add', warning: 'Duplicate review skipped' });
  commitChange(db, parent, { op: 'record', operationId: 'start', id: blocked.id, expectedRevision: 1, checkpoint: 'Started' });
  commitChange(db, parent, { op: 'block', operationId: 'block', id: blocked.id, expectedRevision: 2,
    reason: 'Missing approval', waitingFor: 'Decision', next: 'Check approval' });
  vi.setSystemTime(now + 2);
  const active = commitChange(db, parent, add('Installing'));
  commitChange(db, parent, { op: 'record', operationId: 'stage', id: active.id, expectedRevision: 1, checkpoint: 'Staged' });
  const dbPath = db.raw.name;
  options.resolveRunDb = () => ({ db: openDbReadOnly(dbPath)!, dbPath, ledgerOwner: parent });
  const source = createHerdrDataSource(options);
  try {
    const { ledger } = await source.snapshot(owner);
    expect(ledger).toMatchObject({ ready: true, active: 27, total: 28, ended: 1, paused: 0, truncated: true });
    if (!ledger.ready) throw new Error('Ledger unavailable');
    expect(ledger.rows).toHaveLength(5);
    expect(ledger.rows[0]).toMatchObject({ id: active.id, state: 'Ongoing', latest: 'Staged' });
    expect(ledger.rows[1]).toMatchObject({ id: blocked.id, state: 'Blocked', latest: 'Missing approval', skippedReview: true });
  } finally { source.dispose(); }
});

it('expires a cached pause at the due instant without resuming it', async () => {
  commitChange(db, parent, { op: 'pause', operationId: 'pause', id: ownedId, expectedRevision: 1,
    reason: 'Later', resumeWhen: new Date(now + 1001).toISOString() });
  options.fileClock = () => Date.UTC(2100, 0);
  const source = createHerdrDataSource(options);
  try {
    const first = await source.snapshot(owner);
    vi.setSystemTime(now + 1000);
    const before = await source.snapshot(owner);
    expect(before.ledger).toBe(first.ledger);
    expect(before.ledger).toMatchObject({ ready: true, active: 0, paused: 1, due: 0, rows: [] });
    vi.setSystemTime(now + 1001);
    const after = await source.snapshot(owner);
    expect(after.ledger).toMatchObject({ ready: true, active: 0, paused: 1, due: 1, rows: [] });
    expect(sameFeedContent(before, { ...before, ledger: after.ledger })).toBe(false);
  } finally { source.dispose(); }
});

it('refreshes the report indicator even when visible work does not change', async () => {
  const source = createHerdrDataSource(options);
  try {
    const initial = await source.snapshot(owner);
    expect(initial.ledger).toMatchObject({ staleReport: true, review: 0 });
    db.prepare('DELETE FROM ledger_pending WHERE project=? AND session_id=?').run(parent.project, parent.sessionId);
    expect((await source.snapshot(owner)).ledger).toMatchObject({ staleReport: true, review: 0 });
    const publish = db.prepare(`INSERT INTO ledger_publications
      (publication_id,project,session_id,version,group_id,covered_revision,published_at,headline,unresolved,paused_count)
      VALUES (?,?,?,?,?,?,'2026-01-15T00:00:00Z','Published',0,0)`);
    publish.run('foreign-1', parent.project, 'foreign-session', 1, 'foreign-1', 1);
    commitChange(db, { ...parent, sessionId: 'foreign-session' }, add('Second foreign work'));
    publish.run('foreign-2', parent.project, 'foreign-session', 2, 'foreign-2', 2);
    expect((await source.snapshot(owner)).ledger).toMatchObject({ staleReport: true, review: 0 });
    publish.run('own-1', parent.project, parent.sessionId, 1, 'own-1', 1);
    expect((await source.snapshot(owner)).ledger).toMatchObject({ staleReport: false, review: 0 });
  } finally { source.dispose(); }
});

it('distinguishes an empty Ledger from lost authority and closes with the last valid page', async () => {
  const resolveRunDb = options.resolveRunDb;
  options.resolveRunDb = o => ({ ...resolveRunDb(o), ledgerOwner: o.sessionId === 'empty-session' ? { ...parent, sessionId: 'empty-session' } : parent });
  const source = createHerdrDataSource(options);
  try {
    const empty = await source.snapshot({ ...owner, sessionId: 'empty-session' as Owner['sessionId'] });
    expect(empty.ledger).toMatchObject({ ready: true, total: 0, review: 0, staleReport: false, rows: [] });
    const live = await source.snapshot(owner);
    db.prepare('UPDATE sessions SET parent_session_id=? WHERE id=?').run('foreign-session', parent.sessionId);
    const note = storeNotification(db, { sessionId: owner.sessionId, runId: null }, 'notice',
      { message: 'Check the result', urgency: 'attention' }, now);
    const unavailable = await source.snapshot(owner);
    expect(unavailable.ledger).toEqual({ ready: false });
    expect(unavailable.runs.rows.map(row => row.id)).toEqual([ownedRunId]);
    expect(unavailable.notifications.map(n => n.id)).toEqual([note.id]);
    const closed = await source.snapshot(owner, 'closed');
    expect(closed.ledger).toBe(live.ledger);
    expect(closed.notifications).toEqual(unavailable.notifications);
  } finally { source.dispose(); }
});

it('rejects a mismatched host grant even when the store has native work', async () => {
  const open = options.resolveRunDb;
  options.resolveRunDb = o => ({ ...open(o), ledgerOwner: { ...parent, sessionId: 'foreign-session' } });
  const source = createHerdrDataSource(options);
  try {
    expect((await source.snapshot(owner)).ledger).toEqual({ ready: false });
    options.resolveRunDb = o => ({ ...open(o), ledgerOwner: { ...parent, project: 'another-project' } });
    expect((await source.snapshot(owner)).ledger).toEqual({ ready: false });
    options.resolveRunDb = o => ({ ...open(o), ledgerOwner: parent });
    expect((await source.snapshot(owner)).ledger).toMatchObject({ ready: true, active: 1 });
  } finally { source.dispose(); }
});

it('ignores foreign run events but not owned runs or shared memory changes', async () => {
  const source = createHerdrDataSource(options); const changed = vi.fn(); source.subscribe(changed);
  try {
    await source.snapshot(owner);
    const foreign = new RunStore(db).listActive('foreign-session')[0];
    emitStatus(db, { runId: foreign.id, sessionId: 'foreign-session', status: 'running' });
    expect(changed).not.toHaveBeenCalled();
    emitStatus(db, { runId: ownedRunId, sessionId: owner.sessionId, status: 'running' });
    expect(changed).toHaveBeenCalledTimes(1);
    appendRunEvent(db, { sessionId: 'foreign-session', ts: now, type: 'memory-staged', tool: 'memory' });
    expect(changed).toHaveBeenCalledTimes(2);
  } finally { source.dispose(); }
});
it('reconciles runs and the Ledger every two seconds while usage reads are at most once per thirty seconds', async () => {
  const readUsage = vi.fn(options.readUsage); options.readUsage = readUsage;
  const source = createHerdrDataSource(options); const changed = vi.fn(); const remove = source.subscribe(changed);
  try {
    const first = await source.snapshot(owner); await source.snapshot(owner); expect(readUsage).toHaveBeenCalledTimes(1);
    commitChange(db, parent, add('Reconciled work'));
    await vi.advanceTimersByTimeAsync(2000);
    expect(changed).toHaveBeenCalled(); const second = await source.snapshot(owner);
    expect(second.ledger.ready && second.ledger.rows.map(row => row.goal).sort()).toEqual(['Owned work', 'Reconciled work']);
    expect(second.revision).toBeGreaterThan(first.revision); expect(readUsage).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(28000); await source.snapshot(owner); expect(readUsage).toHaveBeenCalledTimes(2);
    remove(); source.dispose(); const calls = changed.mock.calls.length;
    await vi.advanceTimersByTimeAsync(4000); expect(changed).toHaveBeenCalledTimes(calls);
  } finally { source.dispose(); }
});
it('retains finished children separately and derives steering only from a live owned RPC handle', async () => {
  const source = createHerdrDataSource(options);
  const row = new RunStore(db);
  row.setLaunch(ownedRunId, { childMode: 'rpc' });
  registerChild(owner.sessionId, ownedRunId, { wait: async () => ({ exitCode: 0 }), kill() {}, detach() {}, steer: async () => ({ accepted: true, delivered: true }) });
  try {
    expect((await source.snapshot(owner)).runs.rows[0].canSteer).toBe(true);
    unregisterChild(owner.sessionId, ownedRunId);
    expect((await source.snapshot(owner)).runs.rows[0].canSteer).toBe(false);
    row.finish(ownedRunId, { status: 'done', result: 'final result' }); emitStatus(db, { runId: ownedRunId, sessionId: owner.sessionId, status: 'done' });
    const feed = await source.snapshot(owner);
    expect(feed.runs.rows).toMatchObject([{ id: ownedRunId, status: 'done', canSteer: false, result: 'final result' }]);
  } finally { unregisterChild(owner.sessionId, ownedRunId); source.dispose(); }
});
it('keeps missing usage and null budgets unavailable rather than guessing zero', async () => {
  options.readUsage = async () => ({ snapshots: [], correctedMonth: null, correctedWindow: null, budget: undefined, updatedAt: null });
  const source = createHerdrDataSource(options);
  try { expect((await source.snapshot(owner)).pace).toMatchObject({ scope: 'shared', used: null, budget: null, projected: null, remaining: null, updatedAt: null, unavailableReason: 'usage-counter-unavailable' }); }
  finally { source.dispose(); }
});
it('publishes result and pace facts without duplicate notices', async () => {
  const store = new RunStore(db);
  emitEscalation(db, { runId: ownedRunId, sessionId: owner.sessionId, severity: 'warning', summary: 'Need a smaller case' });
  emitEscalation(db, { runId: ownedRunId, sessionId: owner.sessionId, severity: 'warning', summary: 'Need a smaller case' });
  store.finish(ownedRunId, { status: 'done', result: 'finished output' });
  emitStatus(db, { runId: ownedRunId, sessionId: owner.sessionId, status: 'done' });
  emitStatus(db, { runId: ownedRunId, sessionId: owner.sessionId, status: 'done' });
  const journal = join(dir, 'jobs.json');
  const job = { version: 1, id: 'job-a', owner, machine: 'fixture-machine.invalid', kind: 'exec', phase: { kind: 'finished', address: 'remote.invalid/t1', result: { exitCode: 23, reason: 'exited', signal: null, finishedAt: now } }, viewer: null, remoteDirectory: '/fixture/job', localDirectory: dir, detached: true, noticeMode: 'async', notice: 'pending' };
  await atomicPrivateWrite(journal, JSON.stringify([job, { ...job, id: 'foreign-job', owner: { ...owner, sessionId: 'foreign-session' } }]));
  const source = createHerdrDataSource(options);
  try {
    const feed = await source.snapshot(owner);
    expect(feed.notifications.filter(n => n.kind === 'escalation')).toEqual([]);
    expect(feed.notifications.filter(n => n.kind === 'subagent-result')).toEqual([]);
    expect(feed.runs.rows.find(row => row.id === ownedRunId)?.result).toBe('finished output');
    expect(feed.notifications.find(n => n.kind === 'job-result')).toBeUndefined();
    expect(feed.notifications.some(n => n.id.includes('foreign-job'))).toBe(false);
    expect(feed.notifications.filter(n => n.kind === 'budget')).toEqual([]);
    expect((await source.snapshot({ ...owner, sessionId: 'second-session' as Owner['sessionId'] })).notifications).toEqual([]);
    expect((await source.snapshot(owner)).notifications.map(n => n.id)).toEqual(feed.notifications.map(n => n.id));
  } finally { source.dispose(); }
});
it('keeps thresholds in pace data without publishing budget notices', async () => {
  for (const [used, budget, resetDate] of [[80, 100, '2026-02-01'], [100, 100, '2026-02-01'], [120, undefined, '2026-02-01'], [null, 100, '2026-02-01'], [80, 100, '2026-03-01']] as const) {
    vi.setSystemTime(resetDate === '2026-03-01' ? Date.UTC(2026, 1, 15) : now);
    options.readUsage = async () => ({ snapshots: used === null ? [] : [{ ts: Date.now(), creditsUsed: used, resetDate, accountLogin: 'fixture', raw: {} }], budget, correctedMonth: null, correctedWindow: null, updatedAt: Date.now() });
    const source = createHerdrDataSource(options);
    try {
      const feed = await source.snapshot(owner);
      expect(feed.notifications.filter(n => n.kind === 'budget')).toEqual([]);
      expect(feed.pace.used).toBe(used);
      expect(feed.pace.budget).toBe(budget ?? null);
      expect(feed.pace.scope).toBe('shared');
      expect(feed.pace.periodEnd).toBeGreaterThan(now);
    } finally { source.dispose(); }
  }
});
it('keeps the live feed available without reading job notices when the layout source fails', async () => {
  options.readOwnerFacts = async () => { throw new Error('layout unavailable'); };
  const source = createHerdrDataSource(options);
  try { const feed = await source.snapshot(owner); expect(feed.runs.rows[0].id).toBe(ownedRunId); expect(feed.placement).toBeNull(); expect(feed.errors.map(error => error.source)).toEqual(['placement']); }
  finally { source.dispose(); }
});
it('only publishes committed owned events and refreshes observed placement without changing terminal identity', async () => {
  let placement: SessionFeed['placement'] = { spaceId: 'space-a' as NonNullable<SessionFeed['placement']>['spaceId'], spaceName: 'Observed A', spaceOrder: 2, tabId: null };
  options.readOwnerFacts = async () => ({ placement, status: { native: 'done', effective: 'working', message: 'pending children' }, ipc: null });
  const source = createHerdrDataSource(options); const changed = vi.fn(); source.subscribe(changed);
  try {
    const first = await source.snapshot(owner);
    expect(() => db.transaction(() => { emitEscalation(db, { runId: ownedRunId, sessionId: owner.sessionId, severity: 'warning', summary: 'rolled back' }); throw new Error('rollback'); })()).toThrow('rollback');
    expect(changed).not.toHaveBeenCalled();
    db.transaction(() => { emitEscalation(db, { runId: ownedRunId, sessionId: owner.sessionId, severity: 'warning', summary: 'committed' }); })(); expect(changed).toHaveBeenCalledTimes(1);
    placement = { spaceId: 'space-b' as NonNullable<SessionFeed['placement']>['spaceId'], spaceName: null, spaceOrder: null, tabId: null };
    const second = await source.snapshot(owner);
    expect(second.owner.terminal).toEqual(first.owner.terminal); expect(second.placement).toEqual(placement);
    expect(second.notifications.filter(n => n.kind === 'escalation')).toEqual([]);
  } finally { source.dispose(); }
});
it('keeps a truthful total when retained completion rows exceed the configured display limit', async () => {
  const store = new RunStore(db);
  for (let i = 0; i < 4; i++) { const id = store.create({ sessionId: owner.sessionId, agent: 'worker' }).id; store.finish(id, { status: 'done' }); }
  options.readConfig = () => ({ limits: { auxiliaryPanes: 2, completedRows: 2, completedHours: 24 } });
  const source = createHerdrDataSource(options);
  try { const feed = await source.snapshot(owner); expect(feed.runs).toMatchObject({ total: 5, truncated: true }); expect(feed.runs.rows).toHaveLength(3); expect(feed.runs.rows.filter(row => row.status === 'running')).toHaveLength(1); }
  finally { source.dispose(); }
});
it('reads the exact session-bound run database rather than the caller cwd database', async () => {
  const bound = join(dir, 'bound'); await mkdir(bound); execFileSync('git', ['init', '-q', bound], { env: { ...process.env, TMPDIR: dir } });
  bindSession(globalDb, owner.sessionId, bound);
  const resolved = openSessionRunDb(owner.cwd, owner.sessionId, undefined, "write");
  expect(resolved.dbPath).toBe(join(bound, '.spider', 'project.db'));
  const id = new RunStore(resolved.db).create({ sessionId: owner.sessionId, agent: 'worker', name: 'bound only' }).id;
  new RunStore(resolved.db).start(id); resolved.db.close();
  options.resolveRunDb = o => openSessionRunDb(o.cwd, o.sessionId, undefined, "existing");
  const source = createHerdrDataSource(options);
  try { const feed = await source.snapshot(owner); expect(feed.ledger).toEqual({ ready: false }); expect(feed.runs.rows.map(row => row.name)).toEqual(['bound only']); expect(feed.runs.rows.some(row => row.id === ownedRunId)).toBe(false); }
  finally { source.dispose(); }
});
it('lists copied scheduler state and notifies replacements without changing delivery', async () => {
  const listener = vi.fn(); const remove = scheduler.subscribe(listener);
  expect(scheduler.listTriggers()).toMatchObject([{ name: 'morning', nextAt, tz: 'UTC' }]);
  const listing = scheduler.listTriggers(); listing[0].prompt = 'do not mutate the scheduler';
  expect(scheduler.listTriggers()[0].prompt).toBe('check external result');
  await scheduler.schedule({ name: 'morning', prompt: 'replacement', delaySeconds: 120 }, ctx);
  expect(listener).toHaveBeenCalledTimes(1);
  expect(scheduler.listTriggers()).toMatchObject([{ name: 'morning', kind: 'once', nextAt: now + 120_000 }]);
  remove(); scheduler.shutdown(); expect(listener).toHaveBeenCalledTimes(1);
});
