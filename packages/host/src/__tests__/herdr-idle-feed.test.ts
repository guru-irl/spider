// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import nodeFs, { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync, type BigIntStats, type Stats } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { execFileSync } from 'node:child_process';
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { expect, it, vi } from 'vitest';
import { bus, openDbAt, openDbReadOnly, paths, setGlobalDbPathForTests, type Db } from '@spider/db-core';
import { openLinkedStore, type StoreLink } from '@spider/db-core/roam/store-links';
import { seedFeedLedger } from './herdr-wiring-fixture.js';
import { commitChange } from '@spider/ledger';
import { parseFeed } from '../../../herdr/assets/shared/feed.js';
import * as publisher from '../../../herdr/src/feed/publisher.js';
import { coalesceFeedWrites, publishSessionFeed, publishUnchangedSessionFeed } from '../../../herdr/src/feed/publisher.js';
import type { Owner, SessionFeed } from '../../../herdr/src/contracts.js';
import * as coordinators from '../../../subagents/src/coordinators.js';
import { registerChild, unregisterChild } from '../../../subagents/src/coordinators.js';
import { openDecisionStore } from '../decisions/store.js';
import { DecisionSession } from '../decisions/session.js';
import { herdrDecisionNeeds } from '../extension.js';
import { openApprovalSnapshot } from '../herdr/memory-review.js';
import { createHerdrDataSource, type HostDataSourceOptions } from '../herdr/data-source.js';
import { readLedgerFeed } from '../herdr/ledger-feed.js';
import * as hostMount from '../herdr/mount.js';
import { SessionScheduler } from '../loop/index.js';

// Count the real scanner and origin lookup, without replacing their behavior.
const work = vi.hoisted(() => ({ previews: 0, origins: 0 }));
const parsing = vi.hoisted(() => ({ feeds: 0 }));
// Writer ownership is not under test; keep this process's identity stable in-process.
vi.mock('../../../subagents/src/process-identity.js', async original => {
  const actual = await original<typeof import('../../../subagents/src/process-identity.js')>();
  return { ...actual, processStartTime: (pid: number) => pid === process.pid ? 'fixture-process' : actual.processStartTime(pid) };
});
vi.mock('../../../herdr/assets/shared/feed.js', async original => {
  const actual = await original<typeof import('../../../herdr/assets/shared/feed.js')>();
  return { ...actual,
    parseFeed: (text: string) => { parsing.feeds++; return actual.parseFeed(text); },
  };
});
vi.mock('@spider/memory', async original => {
  const actual = await original<typeof import('@spider/memory')>();
  return { ...actual,
    scrubSecrets: (...args: Parameters<typeof actual.scrubSecrets>) => { work.previews++; return actual.scrubSecrets(...args); },
    memoryOrigin: (...args: Parameters<typeof actual.memoryOrigin>) => { work.origins++; return actual.memoryOrigin(...args); },
  };
});

const realNow = Date.now;
const start = Date.UTC(2026, 11, 4, 12);
const secret = ['ghp', '_', 'fixture12345678901234567890'].join('');
type Cleanup = (fn: () => void | Promise<void>) => void;
async function trackedPublication(root: string, feed: SessionFeed): Promise<symbol | undefined> {
  let receipt: symbol | undefined;
  await publisher.publishSessionFeed(root, feed, value => { receipt = value; });
  return receipt;
}

function goals(feed: SessionFeed) {
  if (!feed.ledger.ready) throw new Error('Expected a ready Ledger');
  return feed.ledger.rows.map(row => row.goal);
}

function addWork(db: Db, owner: ReturnType<typeof seedFeedLedger>, goal: string) {
  return commitChange(db, owner, { op: 'add', operationId: goal, goal, next: 'Check results', doneWhen: 'Verified' });
}

function seedFinalRunStore(file: string, goal: string) {
  if (existsSync(file)) rmSync(file);
  const db = openDbAt(file, 'worktree');
  try { addWork(db, seedFeedLedger(db, 'owner'), goal); }
  finally { db.close(); }
}

function fixture(onTestFinished: Cleanup, withNeeds = false, missingRepo = false, makeScheduler?: () => HostDataSourceOptions['scheduler']) {
  const parent = join(paths.scratch('worktree', process.cwd()), 'herdr-idle-feed'); mkdirSync(parent, { recursive: true });
  const root = mkdtempSync(join(parent, 'case-'));
  onTestFinished(() => { vi.useRealTimers(); rmSync(root, { recursive: true, force: true }); });
  vi.useFakeTimers(); vi.setSystemTime(start); work.previews = 0; work.origins = 0;
  // These cases inspect published files, not crash recovery. Keep real writes
  // and renames but skip fsync only for handles opened under this case's root.
  const open = fsPromises.open;
  const noFlush = vi.spyOn(fsPromises, 'open').mockImplementation(async (...args) => {
    const handle = await Reflect.apply(open, fsPromises, args) as Awaited<ReturnType<typeof open>>;
    if (typeof args[0] === 'string' && args[0].startsWith(root + sep)) handle.sync = async () => {};
    return handle;
  });
  onTestFinished(() => { noFlush.mockRestore(); syncBuiltinESMExports(); });
  syncBuiltinESMExports();
  const closeAtFinish = (db: Db) => { onTestFinished(() => { if (db.raw.open) db.close(); }); db.raw.pragma('synchronous = OFF'); return db; };
  const runFile = join(root, 'runs.db'), globalFile = join(root, 'global.db'), repoFile = join(root, 'repo.db');
  const runDb = closeAtFinish(openDbAt(runFile, 'worktree')), globalDb = closeAtFinish(openDbAt(globalFile, 'global'));
  const repoDb = missingRepo ? undefined : closeAtFinish(openDbAt(repoFile, 'repo'));
  const needsFile = join(root, 'needs.db'), needsDb = withNeeds ? closeAtFinish(openDbAt(needsFile, 'worktree')) : undefined;
  const needsStore = needsDb ? openDecisionStore(needsDb, 'owner') : undefined;
  let needsReads = 0;
  if (needsStore) {
    const read = needsStore.readNeeds.bind(needsStore);
    needsStore.readNeeds = () => { needsReads++; return read(); };
  }
  const decisionSession = needsStore ? new DecisionSession('owner', { mode: 'tui', sessionManager: { getSessionId: () => 'owner' } } as never,
    { store: needsStore, close() {} }, () => true, () => {}) : undefined;
  if (decisionSession) onTestFinished(() => decisionSession.close());
  const needs = decisionSession ? herdrDecisionNeeds({ active: () => decisionSession }) : undefined;
  let source: ReturnType<typeof createHerdrDataSource> | undefined;
  let pending: Promise<void> = Promise.resolve();
  onTestFinished(async () => { source?.dispose(); await pending.catch(() => {}); });
  runDb.prepare("INSERT INTO runs (id, session_id, agent, name, status, started_at, ended_at, result) VALUES (?, 'owner', 'worker', ?, 'done', ?, ?, ?)")
    .run('run-1', 'Run one', start - 100, start - 10, 'First result');
  runDb.prepare("INSERT INTO runs (id, session_id, agent, name, status, started_at, ended_at, result) VALUES (?, 'owner', 'worker', ?, 'done', ?, ?, ?)")
    .run('run-2', 'Run two', start - 100, start - 20, 'Second result');
  const ledgerOwner = seedFeedLedger(runDb, 'owner', 'other-owner');
  // The active page sorts newest first, with opaque IDs breaking ties.
  vi.setSystemTime(start - 1);
  addWork(runDb, ledgerOwner, `Inspect ${secret}`);
  vi.setSystemTime(start);
  let first = addWork(runDb, ledgerOwner, 'Initial work');
  const updateGoal = (goal: string) => {
    first = commitChange(runDb, ledgerOwner, { op: 'update', operationId: `edit-${first.revision}`, id: first.id,
      expectedRevision: first.revision, goal, reason: 'Clarified scope' });
  };
  // Keep the latest change preview constant so only the goal needs rescanning.
  updateGoal('First work');
  const global = globalDb.prepare("INSERT INTO global_memory (uuid, category, content, status, source, created_at, updated_at) VALUES (?, 'convention', ?, 'staged', 'user', ?, ?)");
  global.run('global-1', 'Global first', start, start); global.run('global-2', 'Global second', start - 1, start - 1);
  repoDb?.prepare("INSERT INTO memory (uuid, category, content, status, source, created_at, updated_at) VALUES (?, 'convention', ?, 'staged', 'user', ?, ?)")
    .run('repo-1', 'Repo first', start, start);
  globalDb.prepare(`INSERT INTO roam_versions (entity, row_key, change_id, hlc_ms, hlc_count, origin_machine, origin_stream, deleted)
    VALUES ('global_memory', 'global-1', 'origin-1', 1, 0, 'box-a.invalid', 'stream', 0)`).run();
  const owner: Owner = { sessionId: 'owner' as Owner['sessionId'], generation: 'generation' as Owner['generation'], cwd: root, sessionFile: null, name: 'Owner',
    terminal: { coreId: 'core' as never, terminalId: 'terminal' as never, address: 'terminal' as never, socket: join(root, 'socket'), sessionNamespace: 'fixture' } };
  const counts = { runOpens: 0, approvalOpens: 0, runRows: 0, approvalRows: 0 };
  const handles: Db[] = [];
  const countedOpen = (file: string): Db => {
    const db = openDbReadOnly(file);
    if (!db) throw new Error(`Fixture DB missing: ${file}`);
    handles.push(db);
    const prepare = db.prepare.bind(db);
    db.prepare = sql => {
      const statement = prepare(sql);
      const runRows = /\bFROM\s+(?:runs|ledger_\w+|events)\b/i.test(sql), approvalRows = /\bFROM\s+(?:global_memory|memory)\b/i.test(sql);
      if (runRows || approvalRows) for (const method of ['get', 'all', 'iterate', 'run'] as const) {
        const execute = Reflect.get(statement, method) as (...args: unknown[]) => unknown;
        Object.defineProperty(statement, method, { configurable: true, value: (...args: unknown[]) => {
          if (runRows) counts.runRows++; if (approvalRows) counts.approvalRows++;
          return execute.apply(statement, args);
        } });
      }
      return statement;
    };
    return db;
  };
  let selectedRunFile = runFile, validateRun = () => {}, afterRunOpen = () => {}, clock = () => Date.now();
  let fileClock = () => realNow() + 10_000, repoRegistered = true;
  let afterApprovalOpen: (repo: Db | undefined) => void = () => {};
  let live: Pick<SessionFeed, 'placement' | 'status' | 'ipc'> = { placement: null, status: { native: null, effective: null, message: null }, ipc: null };
  source = createHerdrDataSource({
    resolveRunDb: () => { counts.runOpens++; validateRun(); const db = countedOpen(selectedRunFile); afterRunOpen(); return { db, dbPath: selectedRunFile, ledgerOwner }; },
    openApprovalDbs: () => {
      counts.approvalOpens++;
      const global = countedOpen(globalFile), repo = repoRegistered && existsSync(repoFile) ? { db: countedOpen(repoFile), repoKey: 'fixture-repo' } : null;
      afterApprovalOpen(repo?.db);
      return { global, repo, repoPath: repoFile };
    },
    runEvents: bus, scheduler: makeScheduler?.() ?? { listTriggers: () => [], subscribe: () => () => {} },
    ...(needs ? { needs } : {}),
    readUsage: async () => ({ snapshots: [], budget: undefined, correctedMonth: null, correctedWindow: null, updatedAt: null }),
    readConfig: () => ({ globalRoot: root, limits: { auxiliaryPanes: 2, completedRows: 50, completedHours: 24 } }),
    readOwnerFacts: async () => live, clock: () => clock(), fileClock: () => fileClock(),
  });
  const feedRoot = join(root, 'herdr'), feedPath = join(feedRoot, 'sessions', owner.sessionId, 'session.json');
  const heartbeatPath = join(feedRoot, 'sessions', owner.sessionId, 'heartbeat.json');
  const queue = coalesceFeedWrites(async () => { await publishSessionFeed(feedRoot, await source!.snapshot(owner)); });
  const startFeed = async ({ cold = false } = {}) => {
    // A cold open has no pre-open stamp. Verify it before counting idle work.
    if (!cold) await source!.snapshot(owner);
    pending = queue(); await pending; source!.subscribe(() => { pending = queue(); });
  };
  const advance = async (ms = 2000) => { await vi.advanceTimersByTimeAsync(ms); await pending; };
  const feed = (): SessionFeed => {
    const value = parseFeed(readFileSync(feedPath, 'utf8'));
    if (!value) throw new Error('Fixture feed was invalid');
    return value;
  };
  return { root, updateGoal, runDb, runFile, globalDb, globalFile, repoDb, repoFile, needsDb, needsFile, needsReads: () => needsReads, owner, source, counts, handles, startFeed, advance, feed, feedRoot, feedPath, heartbeatPath,
    selectRunFile: (file: string) => { selectedRunFile = file; }, setRunProof: (proof: () => void) => { validateRun = proof; },
    setAfterRunOpen: (action: () => void) => { afterRunOpen = action; }, setAfterApprovalOpen: (action: typeof afterApprovalOpen) => { afterApprovalOpen = action; },
    setClock: (read: () => number) => { clock = read; }, setFileClock: (read: () => number) => { fileClock = read; },
    setRepoRegistered: (registered: boolean) => { repoRegistered = registered; },
    setLive: (value: typeof live) => { live = value; } };
}

it('keeps other sessions and projects out of the Ledger feed', async ({ onTestFinished }) => {
  const f = fixture(onTestFinished);
  const owner = { project: 'worktree:fixture:owner', sessionId: 'other-owner' };
  commitChange(f.runDb, owner, { op: 'add', operationId: 'other', goal: 'Other session', next: 'Wait', doneWhen: 'Done' });
  f.runDb.prepare('INSERT INTO sessions(id, started_at, origin_machine) SELECT ?, ?, machine_id FROM roam_meta').run('project-owner', start);
  commitChange(f.runDb, { project: 'other-project', sessionId: 'project-owner' },
    { op: 'add', operationId: 'foreign', goal: 'Other project', next: 'Wait', doneWhen: 'Done' });
  await f.startFeed();
  expect(goals(f.feed())).toEqual(['First work', 'Inspect [REDACTED:github_personal_token]']);
  expect(readLedgerFeed(f.runDb, f.owner.sessionId, owner, start, (_key, value) => value).ledger).toEqual({ ready: false });
  expect(readLedgerFeed(f.runDb, f.owner.sessionId, { project: 'other-project', sessionId: 'owner' }, start, (_key, value) => value).ledger).toEqual({ ready: false });
});

it('keeps an unchanged feed alive without reopening or reading its rows', async ({ onTestFinished }) => {
  const f = fixture(onTestFinished); await f.startFeed();
  expect(f.handles).not.toHaveLength(0);
  expect(f.handles.every(db => !db.raw.open)).toBe(true);
  const initial = f.feed(), bytes = readFileSync(f.feedPath, 'utf8');
  expect(goals(initial)).toEqual(['First work', 'Inspect [REDACTED:github_personal_token]']);
  expect(initial.approvals.find(row => row.uuid === 'global-1')).toMatchObject({ origin: 'box-a.invalid', preview: 'Global first' });
  const before = { ...f.counts, ...work };
  await f.advance(); await f.advance();
  expect(readFileSync(f.feedPath, 'utf8')).toBe(bytes);
  expect(JSON.parse(readFileSync(f.heartbeatPath, 'utf8'))).toMatchObject({ sessionId: 'owner', generation: 'generation', updatedAt: start + 4000 });
  expect(f.counts).toEqual({ runOpens: before.runOpens, approvalOpens: before.approvalOpens, runRows: before.runRows, approvalRows: before.approvalRows });
  expect(work).toEqual({ previews: before.previews, origins: before.origins });
});

it.for(['recent', 'future'] as const)('publishes both same-stamp commits when file times are %s', async (timing, { onTestFinished }) => {
  const f = fixture(onTestFinished);
  const fileTick = realNow() + 10_000, fileTime = fileTick + (timing === 'future' ? 1000 : 0);
  let now = fileTick;
  f.setFileClock(() => now);
  await f.startFeed();

  f.runDb.raw.pragma('wal_checkpoint(RESTART)'); f.updateGoal('Commit A');
  const wal = `${f.runFile}-wal`, size = lstatSync(wal, { bigint: true }).size;
  const realLstat = nodeFs.lstatSync;
  const stats = vi.spyOn(nodeFs, 'lstatSync').mockImplementation((...args) => {
    const stat: Stats | BigIntStats | undefined = Reflect.apply(realLstat, nodeFs, args);
    // Simulate a coarse timestamp tick. Delegate identity, size, missing files,
    // and errors to lstat, and keep all representations of each time in sync.
    if (stat && 'mtimeNs' in stat && (args[0] === wal || args[0] === f.runFile)) {
      stat.mtimeMs = stat.ctimeMs = BigInt(fileTime);
      stat.mtimeNs = stat.ctimeNs = BigInt(fileTime) * 1_000_000n;
      stat.mtime = new Date(fileTime); stat.ctime = new Date(fileTime);
    }
    return stat;
  });
  onTestFinished(() => { stats.mockRestore(); syncBuiltinESMExports(); });
  syncBuiltinESMExports();
  await f.advance();
  expect(goals(f.feed())[0]).toBe('Commit A');

  f.runDb.raw.pragma('wal_checkpoint(RESTART)'); f.updateGoal('Commit B');
  expect(lstatSync(wal, { bigint: true }).size).toBe(size);
  await f.advance();
  expect(goals(f.feed())[0]).toBe('Commit B');

  now = fileTime + 1000;
  await f.advance();
  const before = { ...f.counts };
  await f.advance();
  expect(f.counts).toEqual(before);
  expect(goals(f.feed())[0]).toBe('Commit B');
});

it('reads the replacement on the tick after an atomic rename during the first open', async ({ onTestFinished }) => {
  const f = fixture(onTestFinished);
  f.runDb.raw.pragma('wal_checkpoint(TRUNCATE)'); f.runDb.raw.pragma('journal_mode = DELETE');
  const replacement = join(f.root, 'first-replacement.db'), next = openDbAt(replacement, 'worktree');
  try {
    next.raw.pragma('synchronous = OFF');
    addWork(next, seedFeedLedger(next, 'owner'), 'Replacement work');
    next.raw.pragma('wal_checkpoint(TRUNCATE)'); next.raw.pragma('journal_mode = DELETE');
  } finally { next.close(); }
  f.setAfterRunOpen(() => { f.setAfterRunOpen(() => {}); renameSync(replacement, f.runFile); });
  await f.startFeed({ cold: true });
  const opens = f.counts.runOpens;
  await f.advance();
  expect(f.counts.runOpens).toBeGreaterThan(opens);
  expect(goals(f.feed())).toEqual(['Replacement work']);
  f.runDb.close();
  seedFinalRunStore(f.runFile, 'Replacement work');
  await f.advance();
  expect(goals(f.feed())).toEqual(['Replacement work']);
});

it('leaves the approval catalog closed on idle ticks when the repo file is unregistered', async ({ onTestFinished }) => {
  const f = fixture(onTestFinished);
  f.setRepoRegistered(false);
  await f.startFeed();
  expect(f.feed().approvals.map(row => row.uuid)).toEqual(['global-1', 'global-2']);
  const before = f.counts.approvalOpens;
  await f.advance();
  expect(f.counts.approvalOpens).toBe(before);
});

it('updates one goal without rescanning unchanged approvals or previews', async ({ onTestFinished }) => {
  const f = fixture(onTestFinished); await f.startFeed();
  const before = { ...work, approvalRows: f.counts.approvalRows };
  f.updateGoal(`Changed ${secret}`);
  await f.advance();
  expect(goals(f.feed())).toEqual(['Changed [REDACTED:github_personal_token]', 'Inspect [REDACTED:github_personal_token]']);
  expect(f.feed().approvals.find(row => row.uuid === 'global-1')).toMatchObject({ preview: 'Global first', origin: 'box-a.invalid' });
  expect(f.counts.approvalRows).toBe(before.approvalRows);
  expect(work.origins).toBe(before.origins);
  expect(work.previews - before.previews).toBe(2); // the changed goal and its agent name
});

it('refreshes changed approval text and origin without deriving the other rows again', async ({ onTestFinished }) => {
  const f = fixture(onTestFinished); await f.startFeed();
  const before = { ...work };
  f.globalDb.raw.transaction(() => {
    f.globalDb.prepare("UPDATE global_memory SET content=?, updated_at=? WHERE uuid='global-1'").run(`New ${secret}`, start + 1);
    f.globalDb.prepare("UPDATE roam_versions SET origin_machine='box-b.invalid', change_id='origin-2' WHERE entity='global_memory' AND row_key='global-1'").run();
  })();
  await f.advance();
  expect(f.feed().approvals.find(row => row.uuid === 'global-1')).toMatchObject({ preview: 'New [REDACTED:github_personal_token]', origin: 'box-b.invalid' });
  expect(f.feed().approvals.find(row => row.uuid === 'global-2')).toMatchObject({ preview: 'Global second' });
  expect(work.origins - before.origins).toBe(1);
  expect(work.previews - before.previews).toBe(1);
});

it('reuses an unchanged origin when memory text changes without a ledger update', async ({ onTestFinished }) => {
  const f = fixture(onTestFinished); await f.startFeed();
  const before = { ...work };
  f.globalDb.prepare("UPDATE global_memory SET content='Revised text' WHERE uuid='global-1'").run();
  await f.advance();
  expect(f.feed().approvals.find(row => row.uuid === 'global-1')).toMatchObject({ origin: 'box-a.invalid', preview: 'Revised text' });
  expect(work.origins).toBe(before.origins);
  expect(work.previews - before.previews).toBe(1);
});

it('refreshes one origin when its change ledger grows without a memory-row update', async ({ onTestFinished }) => {
  const f = fixture(onTestFinished);
  const machine = f.globalDb.prepare('SELECT machine_id FROM roam_meta WHERE id=1').pluck().get() as string;
  f.globalDb.prepare(`INSERT INTO roam_versions (entity, row_key, change_id, hlc_ms, hlc_count, origin_machine, origin_stream, deleted)
    VALUES ('global_memory', 'global-2', 'local-2', 2, 0, ?, 'local-stream', 0)`).run(machine);
  const append = f.globalDb.prepare(`INSERT INTO roam_changes (change_id, entity, row_key, op, hlc_ms, hlc_count, origin_machine, origin_stream, schema_version, body_json)
    VALUES (?, 'global_memory', 'global-2', 'put', ?, 0, ?, ?, 1, ?)`);
  append.run('peer-1', 1, 'box-a.invalid', 'peer-stream', JSON.stringify({ content: 'Global second' }));
  append.run('local-2', 2, machine, 'local-stream', JSON.stringify({ content: 'Global second' }));
  await f.startFeed();
  expect(f.feed().approvals.find(row => row.uuid === 'global-2')?.origin).toBe('box-a.invalid');
  const before = { ...work };
  append.run('local-3', 3, machine, 'local-stream', JSON.stringify({ content: 'Different recorded text' }));
  await f.advance();
  expect(f.feed().approvals.find(row => row.uuid === 'global-2')).not.toHaveProperty('origin');
  expect(work.origins - before.origins).toBe(1); expect(work.previews).toBe(before.previews);
});

it('updates an enrolled peer alias without rederiving its stored origin', async ({ onTestFinished }) => {
  const f = fixture(onTestFinished), hub = '10000000-0000-4000-8000-000000000001', peer = '20000000-0000-4000-8000-000000000002';
  f.globalDb.prepare("UPDATE roam_versions SET origin_machine=? WHERE entity='global_memory' AND row_key='global-1'").run(peer);
  const roam = join(f.root, 'roam'); mkdirSync(roam, { mode: 0o700 });
  writeFileSync(join(roam, 'machine.json'), JSON.stringify({ machineId: hub }), { mode: 0o600 });
  const config = (alias: string) => JSON.stringify({ enabled: true, role: 'hub', machineId: hub, hubMachineId: hub, coreUnit: 'fixture.service',
    peers: [{ machineId: peer, alias, node: '/fixture/node', pi: '/fixture/pi', cli: '/fixture/cli', core: '/fixture/core', globalRoot: '/fixture/global' }] });
  const file = join(roam, 'config.json'); writeFileSync(file, config('First box'), { mode: 0o600 });
  await f.startFeed();
  expect(f.feed().approvals.find(row => row.uuid === 'global-1')?.origin).toBe('First box');
  const before = { ...work, runRows: f.counts.runRows };
  const replacement = join(roam, 'next-config.json');
  writeFileSync(replacement, config('Second renamed box'), { mode: 0o600 }); renameSync(replacement, file);
  await f.advance();
  expect(f.feed().approvals.find(row => row.uuid === 'global-1')?.origin).toBe('Second renamed box');
  expect(work.origins).toBe(before.origins);
  expect(work.previews).toBe(before.previews);
  expect(f.counts.runRows).toBe(before.runRows);
});

it('refreshes time-dependent rows at the existing tick without rereading them early', async ({ onTestFinished }) => {
  const f = fixture(onTestFinished);
  f.runDb.prepare("UPDATE runs SET ended_at=? WHERE id='run-1'").run(start - 24 * 3600000 + 2000);
  const insertNotice = f.runDb.prepare("INSERT INTO events (session_id, ts, phase, tool, payload) VALUES ('owner', ?, 'after', 'notify', ?)");
  insertNotice.run(start + 4000, JSON.stringify({ version: 1, kind: 'agent-notification', id: 'later', toolCallId: 'call', message: 'Future notice', urgency: 'low', runId: null }));
  insertNotice.run(start - 7 * 24 * 3600000 + 2000, JSON.stringify({ version: 1, kind: 'agent-notification', id: 'old', toolCallId: 'old-call', message: 'Old notice', urgency: 'low', runId: null }));
  await f.startFeed();
  expect(f.feed().runs.rows.map(row => row.id)).toContain('run-1');
  expect(f.feed().notifications.map(row => row.id)).toEqual(['old']);
  const before = { ...f.counts, ...work };
  await f.advance();
  expect(f.feed().runs.rows.map(row => row.id)).toContain('run-1');
  expect(f.feed().notifications.map(row => row.id)).toEqual(['old']);
  expect(f.counts.runRows).toBe(before.runRows);
  expect(work.origins).toBe(before.origins);
  await f.advance();
  expect(f.feed().runs.rows.map(row => row.id)).not.toContain('run-1');
  expect(f.feed().notifications).toMatchObject([{ id: 'later', body: 'Future notice' }]);
});

it('rechecks time boundaries crossed while a snapshot is being prepared', async ({ onTestFinished }) => {
  const f = fixture(onTestFinished);
  f.runDb.prepare("UPDATE runs SET ended_at=? WHERE id='run-1'").run(start - 24 * 3600000 + 2005);
  await f.source.snapshot(f.owner);
  expect((await f.source.snapshot(f.owner)).runs.rows.map(row => row.id)).toContain('run-1');
  const before = f.counts.runRows;
  vi.setSystemTime(start + 2000); await f.source.snapshot(f.owner); expect(f.counts.runRows).toBe(before);
  let reads = 0;
  f.setClock(() => ++reads === 1 ? start + 2000 : start + 2010);
  expect((await f.source.snapshot(f.owner)).runs.rows.map(row => row.id)).not.toContain('run-1');
  f.runDb.prepare("UPDATE runs SET ended_at=? WHERE id='run-2'").run(start - 24 * 3600000 + 3005);
  f.setClock(() => start + 3000);
  expect((await f.source.snapshot(f.owner)).runs.rows.map(row => row.id)).toContain('run-2');
  reads = 0; f.setClock(() => ++reads === 1 ? start + 3000 : start + 3010);
  expect((await f.source.snapshot(f.owner, 'closed')).runs.rows.map(row => row.id)).not.toContain('run-2');
});

it('switches to a newly bound run store and releases its read handles on disposal', async ({ onTestFinished }) => {
  const f = fixture(onTestFinished); await f.startFeed();
  const before = { ...f.counts, ...work };
  await f.advance();
  expect(f.counts.runRows).toBe(before.runRows);
  expect(work.origins).toBe(before.origins);
  const replacement = join(f.root, 'replacement.db'), db = openDbAt(replacement, 'worktree');
  try { addWork(db, seedFeedLedger(db, 'owner'), 'Bound work'); }
  finally { db.close(); }
  f.selectRunFile(replacement);
  f.globalDb.prepare("INSERT INTO session_bindings (session_id, worktree_root, bound_at) VALUES ('owner', ?, ?)").run(f.root, start);
  await f.advance();
  expect(goals(f.feed())).toEqual(['Bound work']);
  expect(f.feed().runs.rows).toEqual([]);
  f.source.dispose();
  expect(f.handles.every(handle => !handle.raw.open)).toBe(true);
});

it('switches readers after an atomic replacement of the run database', async ({ onTestFinished }) => {
  const f = fixture(onTestFinished);
  f.runDb.raw.pragma('wal_checkpoint(TRUNCATE)'); f.runDb.raw.pragma('journal_mode = DELETE');
  await f.startFeed();
  const before = f.counts.runRows; await f.advance(); expect(f.counts.runRows).toBe(before);
  const replacement = join(f.root, 'next-runs.db'), next = openDbAt(replacement, 'worktree');
  try {
    addWork(next, seedFeedLedger(next, 'owner'), 'Replaced database');
    next.raw.pragma('wal_checkpoint(TRUNCATE)'); next.raw.pragma('journal_mode = DELETE');
  } finally { next.close(); }
  renameSync(replacement, f.runFile);
  const opens = f.counts.runOpens;
  await f.advance();
  expect(f.counts.runOpens).toBeGreaterThan(opens);
  expect(goals(f.feed())).toEqual(['Replaced database']);
  expect(f.feed().runs.rows).toEqual([]);
  expect(f.handles[0].raw.open).toBe(false);
  f.runDb.close();
  seedFinalRunStore(f.runFile, 'Replaced database');
  await f.advance();
  expect(goals(f.feed())).toEqual(['Replaced database']);
  expect(f.feed().runs.rows).toEqual([]);
});

it('refreshes global approvals after a later repository watch fails', async ({ onTestFinished }) => {
  const f = fixture(onTestFinished);
  for (const db of [f.globalDb, f.repoDb!]) {
    db.raw.pragma('synchronous = OFF');
    db.raw.pragma('wal_checkpoint(TRUNCATE)'); db.raw.pragma('journal_mode = DELETE');
  }
  expect((await f.source.snapshot(f.owner)).approvals).toContainEqual(expect.objectContaining({ uuid: 'global-1', preview: 'Global first' }));
  const oldGlobal = f.handles.find(db => db.raw.name === f.globalFile)!;
  const nextGlobalFile = join(f.root, 'next-global.db'), nextRepoFile = join(f.root, 'next-repo.db');
  const nextGlobal = openDbAt(nextGlobalFile, 'global');
  try {
    nextGlobal.raw.pragma('synchronous = OFF');
    nextGlobal.prepare("INSERT INTO global_memory (uuid, category, content, status, source, created_at) VALUES ('global-1', 'convention', 'Replacement global', 'staged', 'user', ?)").run(start);
    nextGlobal.raw.pragma('wal_checkpoint(TRUNCATE)'); nextGlobal.raw.pragma('journal_mode = DELETE');
  } finally { nextGlobal.close(); }
  const nextRepo = openDbAt(nextRepoFile, 'repo');
  try { nextRepo.raw.pragma('synchronous = OFF'); nextRepo.raw.pragma('wal_checkpoint(TRUNCATE)'); nextRepo.raw.pragma('journal_mode = DELETE'); }
  finally { nextRepo.close(); }
  renameSync(nextGlobalFile, f.globalFile); renameSync(nextRepoFile, f.repoFile);
  f.setAfterApprovalOpen(repo => {
    f.setAfterApprovalOpen(() => {});
    if (!repo) throw new Error('fixture repo missing');
    repo.prepare = () => { throw new Error('repo watch unavailable'); };
  });
  await expect(f.source.snapshot(f.owner)).rejects.toThrow('repo watch unavailable');
  expect(oldGlobal.raw.open).toBe(false);
  expect(f.handles.every(db => !db.raw.open)).toBe(true);
  expect((await f.source.snapshot(f.owner)).approvals).toContainEqual(expect.objectContaining({ uuid: 'global-1', preview: 'Replacement global' }));
});

it('retries when a database disappears between opening it and setting the watch', async ({ onTestFinished }) => {
  const f = fixture(onTestFinished);
  f.runDb.raw.pragma('wal_checkpoint(TRUNCATE)'); f.runDb.raw.pragma('journal_mode = DELETE');
  await f.source.snapshot(f.owner);
  await f.source.snapshot(f.owner);
  const opens = f.counts.runOpens;
  vi.setSystemTime(start + 2000); await f.source.snapshot(f.owner); expect(f.counts.runOpens).toBe(opens);
  f.globalDb.prepare("UPDATE global_memory SET content='changed' WHERE uuid='global-1'").run();
  f.setAfterRunOpen(() => { f.setAfterRunOpen(() => {}); rmSync(f.runFile); });
  vi.setSystemTime(start + 4000);
  await f.source.snapshot(f.owner);
  vi.setSystemTime(start + 6000);
  await expect(f.source.snapshot(f.owner)).rejects.toThrow(/Fixture DB missing/);
  f.runDb.close();
  seedFinalRunStore(f.runFile, 'Recovered work');
  expect(goals(await f.source.snapshot(f.owner))).toEqual(['Recovered work']);
});

it('rechecks a linked store when an existing SQLite sidecar becomes unsafe', async ({ onTestFinished }) => {
  const f = fixture(onTestFinished);
  const machine = f.globalDb.prepare('SELECT machine_id FROM roam_meta WHERE id=1').pluck().get() as string;
  const key = 'worktree:fixture:owner';
  f.runDb.prepare('UPDATE roam_meta SET machine_id=?, store_key=? WHERE id=1').run(machine, key);
  f.runDb.prepare('UPDATE sessions SET origin_machine=?').run(machine);
  const streamId = f.runDb.prepare('SELECT stream_id FROM roam_meta WHERE id=1').pluck().get() as string;
  const stat = lstatSync(f.runFile, { bigint: true });
  const link: StoreLink = { key, file: f.runFile, storage: 'native', machineId: machine as StoreLink['machineId'], streamId,
    dev: String(stat.dev), ino: String(stat.ino) };
  f.setRunProof(() => openLinkedStore(f.globalDb, link, file => openDbReadOnly(file)).close());
  await f.startFeed();
  const opens = f.counts.runOpens; await f.advance(); expect(f.counts.runOpens).toBe(opens);
  const wal = `${f.runFile}-wal`, mode = lstatSync(wal).mode & 0o777;
  try {
    chmodSync(wal, 0o666);
    await expect(f.source.snapshot(f.owner)).rejects.toThrow(/writable by other users/);
  } finally { chmodSync(wal, mode); }
  f.updateGoal('After recovery');
  try {
    chmodSync(wal, 0o666);
    await expect(f.source.snapshot(f.owner)).rejects.toThrow(/writable by other users/);
  } finally { chmodSync(wal, mode); }
  expect(goals(await f.source.snapshot(f.owner))[0]).toBe('After recovery');
});

it('reflects child steering changes without scanning unchanged running rows', async ({ onTestFinished }) => {
  const f = fixture(onTestFinished);
  onTestFinished(() => unregisterChild(f.owner.sessionId, 'running'));
  f.runDb.prepare("INSERT INTO runs (id, session_id, agent, name, status, child_mode, started_at) VALUES ('running', 'owner', 'worker', 'Live run', 'running', 'rpc', ?)").run(start);
  const handle = { wait: async () => ({ exitCode: 0 }), kill() {}, detach() {}, steer: async () => ({ accepted: true, delivered: true }) };
  registerChild(f.owner.sessionId, 'running', handle);
  await f.startFeed();
  expect(f.feed().runs.rows.find(row => row.id === 'running')?.canSteer).toBe(true);
  const before = { ...f.counts, ...work };
  await f.advance();
  expect(f.counts.runRows).toBe(before.runRows);
  expect(work.previews).toBe(before.previews);
  unregisterChild(f.owner.sessionId, 'running');
  await f.advance();
  expect(f.feed().runs.rows.find(row => row.id === 'running')?.canSteer).toBe(false);
  registerChild(f.owner.sessionId, 'running', handle);
  await f.advance();
  expect(f.feed().runs.rows.find(row => row.id === 'running')?.canSteer).toBe(true);
  coordinators.teardownCoordinators(f.owner.sessionId);
  registerChild(f.owner.sessionId, 'running', { wait: handle.wait, kill() {}, detach() {} });
  expect((await f.source.snapshot(f.owner)).runs.rows.find(row => row.id === 'running')?.canSteer).toBe(false);
  coordinators.teardownCoordinators(f.owner.sessionId);
  registerChild(f.owner.sessionId, 'running', handle);
  expect((await f.source.snapshot(f.owner)).runs.rows.find(row => row.id === 'running')?.canSteer).toBe(true);
  expect(f.counts.runRows).toBe(before.runRows);
});

it('does not rescan this session when another session changes its child handles', async ({ onTestFinished }) => {
  const f = fixture(onTestFinished);
  onTestFinished(() => { unregisterChild(f.owner.sessionId, 'running'); unregisterChild('another-session', 'other'); vi.restoreAllMocks(); });
  f.runDb.prepare("INSERT INTO runs (id, session_id, agent, name, status, child_mode, started_at) VALUES ('running', 'owner', 'worker', 'Live run', 'running', 'rpc', ?)").run(start);
  const handle = { wait: async () => ({ exitCode: 0 }), kill() {}, detach() {}, steer: async () => ({ accepted: true, delivered: true }) };
  registerChild(f.owner.sessionId, 'running', handle); await f.startFeed();
  const reads = vi.spyOn(coordinators, 'getChild');
  registerChild('another-session', 'other', handle);
  await f.advance();
  expect(f.feed().runs.rows.find(row => row.id === 'running')?.canSteer).toBe(true);
  expect(reads).not.toHaveBeenCalled();
});

it('refreshes decisions after local and external writes without reading them on idle ticks', async ({ onTestFinished }) => {
  const f = fixture(onTestFinished, true); await f.startFeed();
  expect(f.feed().needs).toEqual({ openDecisions: 0, waiting: false });
  const before = f.needsReads();
  expect((await f.source.snapshot({ ...f.owner, sessionId: 'other-owner' as Owner['sessionId'] })).needs).toBeUndefined();
  await f.advance();
  expect(f.needsReads()).toBe(before);
  f.needsDb!.prepare(`INSERT INTO decisions (session_id, number, title, why, question, options_json, waiting, created_at, updated_at)
    VALUES ('owner', 1, 'First question', '', '', '[]', 1, ?, ?)`).run(start, start);
  await f.advance();
  expect(f.feed().needs).toMatchObject({ openDecisions: 1, waiting: true, decision: { preview: 'First question' } });
  const writer = openDbAt(f.needsFile, 'worktree');
  try { writer.prepare("UPDATE decisions SET title='Edited elsewhere', waiting=0 WHERE session_id='owner' AND number=1").run(); }
  finally { writer.close(); }
  await f.advance();
  expect(f.feed().needs).toMatchObject({ openDecisions: 1, waiting: false, decision: { preview: 'Edited elsewhere' } });
});

it('updates real scheduler triggers at the due boundary and on replacement', async ({ onTestFinished }) => {
  vi.stubEnv('PI_SUBAGENT_CHILD', '0'); onTestFinished(() => { vi.unstubAllEnvs(); });
  let scheduler!: SessionScheduler;
  const f = fixture(onTestFinished, false, false, () => scheduler = new SessionScheduler({ appendEntry() {}, sendUserMessage() {} } as never,
    { resolveTimeZone: tz => tz ?? 'UTC', parseAt: value => Date.parse(value), formatInZone: at => new Date(at).toISOString(), parseCron: () => ({}), nextCronAt: () => start + 60000 }));
  onTestFinished(() => scheduler.shutdown());
  const context = { mode: 'tui', hasUI: false, isIdle: () => false, ui: { notify() {} }, sessionManager: { getSessionId: () => 'owner' } } as never;
  await scheduler.schedule({ name: 'check', prompt: 'Check the result', delaySeconds: 60 }, context);
  await f.source.snapshot(f.owner);
  const first = await f.source.snapshot(f.owner);
  expect(first.triggers).toMatchObject([{ name: 'check', state: 'scheduled', nextAt: start + 60000, prompt: 'Check the result' }]);
  const before = { ...work, rows: f.counts.runRows };
  vi.setSystemTime(start + 59999);
  expect((await f.source.snapshot(f.owner)).triggers[0].state).toBe('scheduled');
  expect(work.previews).toBe(before.previews); expect(f.counts.runRows).toBe(before.rows);
  vi.setSystemTime(start + 60000);
  expect((await f.source.snapshot(f.owner)).triggers[0].state).toBe('due');
  await scheduler.schedule({ name: 'check', prompt: 'Check again', delaySeconds: 120 }, context);
  expect((await f.source.snapshot(f.owner)).triggers).toMatchObject([{ name: 'check', state: 'scheduled', nextAt: start + 180000, prompt: 'Check again' }]);
});

it('notices a newly created repository store without reopening an absent one on idle ticks', async ({ onTestFinished }) => {
  const f = fixture(onTestFinished, false, true); await f.startFeed();
  expect(f.feed().approvals.map(row => row.uuid)).toEqual(['global-1', 'global-2']);
  const before = f.counts.approvalOpens;
  await f.advance();
  expect(f.counts.approvalOpens).toBe(before);
  const repo = openDbAt(f.repoFile, 'repo');
  try { repo.prepare("INSERT INTO memory (uuid, category, content, status, source, created_at) VALUES ('new-repo', 'convention', 'New repository memory', 'staged', 'user', ?)").run(start); }
  finally { repo.close(); }
  await f.advance();
  expect(f.feed().approvals).toContainEqual(expect.objectContaining({ uuid: 'new-repo', preview: 'New repository memory', scope: 'repo' }));
});

it('watches the production opener\'s missing repository path without reopening the catalog', async ({ onTestFinished }) => {
  const f = fixture(onTestFinished);
  execFileSync('git', ['init', '-q', f.root], { env: { ...process.env, TMPDIR: f.root } });
  setGlobalDbPathForTests(f.globalDb.raw.name);
  let source: ReturnType<typeof createHerdrDataSource> | undefined;
  onTestFinished(() => { source?.dispose(); setGlobalDbPathForTests(null); });
  let opens = 0;
  source = createHerdrDataSource({
    resolveRunDb: () => ({ db: openDbReadOnly(f.runFile)!, dbPath: f.runFile }),
    openApprovalDbs: owner => { opens++; return openApprovalSnapshot(owner); },
    runEvents: bus, scheduler: { listTriggers: () => [], subscribe: () => () => {} },
    readUsage: async () => ({ snapshots: [], budget: undefined, correctedMonth: null, correctedWindow: null, updatedAt: null }),
    readConfig: () => ({ globalRoot: f.root, limits: { auxiliaryPanes: 2, completedRows: 50, completedHours: 24 } }), clock: () => Date.now(),
    fileClock: () => realNow() + 10_000,
  });
  await source.snapshot(f.owner);
  const initial = await source.snapshot(f.owner); expect(initial.approvals.map(row => row.uuid)).toEqual(['global-1', 'global-2']);
  const before = opens; vi.setSystemTime(start + 2000); await source.snapshot(f.owner); expect(opens).toBe(before);
  const opened = openApprovalSnapshot(f.owner);
  const repoPath = Reflect.get(opened, 'repoPath') as string | undefined;
  opened.global.close(); opened.repo?.db.close();
  expect(repoPath).toBeTypeOf('string'); mkdirSync(dirname(repoPath!), { recursive: true });
  const db = openDbAt(repoPath!, 'repo');
  try { db.prepare("INSERT INTO memory (uuid, category, content, status, source, created_at) VALUES ('actual-repo', 'convention', 'Opened repository', 'staged', 'user', ?)").run(start); }
  finally { db.close(); }
  vi.setSystemTime(start + 4000);
  expect((await source.snapshot(f.owner)).approvals).toContainEqual(expect.objectContaining({ uuid: 'actual-repo', preview: 'Opened repository', scope: 'repo' }));
});

it('skips unchanged feed parsing but publishes changed owner, placement and status', async ({ onTestFinished }) => {
  const f = fixture(onTestFinished); await f.startFeed();
  const publishSnapshot = Reflect.get(hostMount, 'publishFeedSnapshot') as undefined | ((root: string, source: typeof f.source, owner: Owner,
    feed: SessionFeed, previous: unknown, admitted: () => boolean) => Promise<unknown>);
  let previous: unknown;
  const realPublish = publisher.publishSessionFeed;
  const writes = vi.spyOn(publisher, 'publishSessionFeed');
  onTestFinished(() => writes.mockRestore());
  const publish = async () => {
    const next = await f.source.snapshot(f.owner);
    if (publishSnapshot) previous = await publishSnapshot(f.feedRoot, f.source, f.owner, next, previous, () => true);
    else await publishSessionFeed(f.feedRoot, next);
  };
  await publish();
  expect(writes).toHaveBeenCalledTimes(1);
  const bytes = readFileSync(f.feedPath, 'utf8'), parsed = parsing.feeds;
  await publish();
  expect(writes).toHaveBeenCalledTimes(1);
  expect(parsing.feeds).toBe(parsed);
  expect(readFileSync(f.feedPath, 'utf8')).toBe(bytes);
  if (publishSnapshot) {
    f.owner.name = 'Not admitted';
    const next = await f.source.snapshot(f.owner);
    previous = await publishSnapshot(f.feedRoot, f.source, f.owner, next, previous, () => false);
    expect(readFileSync(f.feedPath, 'utf8')).toBe(bytes);
  }
  f.owner.name = 'Renamed owner';
  await publish(); expect(f.feed().owner.name).toBe('Renamed owner');
  expect(writes).toHaveBeenCalledTimes(2);
  const live: Pick<SessionFeed, 'placement' | 'status' | 'ipc'> = { placement: { spaceId: 'space' as never, spaceName: 'First', spaceOrder: 1, tabId: null },
    status: { native: 'idle', effective: 'idle', message: 'Initial' }, ipc: null };
  f.setLive(live); await publish();
  live.status.message = 'Changed'; live.placement!.spaceName = 'Second';
  await publish(); expect(f.feed()).toMatchObject({ status: { message: 'Changed' }, placement: { spaceName: 'Second' } });
  if (publishSnapshot) {
    let release!: () => void, admitted = true;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let pending: Promise<unknown> | undefined;
    onTestFinished(async () => { release(); await pending?.catch(() => {}); });
    writes.mockImplementationOnce(async (...args) => { const task = realPublish(...args); await gate; return task; });
    f.owner.name = 'Admission changed';
    const next = await f.source.snapshot(f.owner), before = writes.mock.calls.length;
    try {
      pending = publishSnapshot(f.feedRoot, f.source, f.owner, next, previous, () => admitted);
      expect(writes).toHaveBeenCalledTimes(before + 1);
      admitted = false; release();
      expect(await pending).toBe(previous);
    } finally { release(); await pending?.catch(() => {}); }
    previous = await publishSnapshot(f.feedRoot, f.source, f.owner, next, previous, () => true);
    expect(f.feed().owner.name).toBe('Admission changed');
  }
});

it('shares one writer lock per idle tick with the heartbeat timer', async ({ onTestFinished }) => {
  const f = fixture(onTestFinished);
  let previous: hostMount.FeedPublication | undefined;
  let pending = Promise.resolve(), heartbeat = Promise.resolve();
  let timer: ReturnType<typeof setInterval> | undefined;
  let unsubscribe = () => {};
  const tickets = new Set<string>();
  const rename = fsPromises.rename;
  const renames = vi.spyOn(fsPromises, 'rename').mockImplementation(async (from, to) => {
    if (typeof to === 'string' && to.startsWith(join(f.feedRoot, 'locks') + sep) && to.endsWith('.json')) tickets.add(to);
    await rename(from, to);
  });
  syncBuiltinESMExports();
  onTestFinished(async () => {
    clearInterval(timer); unsubscribe();
    await Promise.allSettled([pending, heartbeat]);
    renames.mockRestore(); syncBuiltinESMExports();
  });
  const publish = coalesceFeedWrites(async () => {
    const feed = await f.source.snapshot(f.owner);
    previous = await hostMount.publishFeedSnapshot(f.feedRoot, f.source, f.owner, feed, previous, () => true);
  });
  await f.source.snapshot(f.owner);
  await publish();
  unsubscribe = f.source.subscribe(() => { pending = publish(); });
  timer = setInterval(() => {
    if (!publisher.sessionFeedWritePending(f.feedRoot, f.owner)) heartbeat = publisher.publishSessionHeartbeat(f.feedRoot, f.owner, Date.now());
  }, 2000);
  for (const tick of [1, 2]) {
    const before = tickets.size;
    await vi.advanceTimersByTimeAsync(2000);
    await Promise.all([pending, heartbeat]);
    expect(tickets.size - before).toBe(1);
    expect(JSON.parse(readFileSync(f.heartbeatPath, 'utf8')).updatedAt).toBe(start + tick * 2000);
  }
});

it('does not acknowledge an unchanged feed replaced during its file check', async ({ onTestFinished }) => {
  const f = fixture(onTestFinished); await f.startFeed();
  const receipt = await trackedPublication(f.feedRoot, await f.source.snapshot(f.owner));
  let release!: () => void, observed!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const reached = new Promise<void>(resolve => { observed = resolve; });
  let pending: Promise<boolean> | undefined, reads = 0;
  const lstat = fsPromises.lstat;
  const stats = vi.spyOn(fsPromises, 'lstat').mockImplementation(async (...args) => {
    const result = await Reflect.apply(lstat, fsPromises, args);
    if (args[0] === f.feedPath && ++reads === 2) { observed(); await gate; }
    return result;
  });
  syncBuiltinESMExports();
  onTestFinished(async () => { release(); await pending?.catch(() => {}); stats.mockRestore(); syncBuiltinESMExports(); });
  pending = publishUnchangedSessionFeed(f.feedRoot, f.owner, start + 2000, receipt);
  void pending.catch(() => {});
  await reached;
  const replacement = { ...f.feed(), status: { native: 'idle', effective: 'idle', message: 'A different publication' } } as SessionFeed;
  await publisher.publishSessionFeed(f.feedRoot, replacement);
  release();
  expect(await pending).toBe(false);
  expect(f.feed().status.message).toBe('A different publication');
});

it('does not treat a different same-generation publication as the previous feed', async ({ onTestFinished }) => {
  const f = fixture(onTestFinished); await f.startFeed();
  const receipt = await trackedPublication(f.feedRoot, await f.source.snapshot(f.owner));
  expect(await publishUnchangedSessionFeed(f.feedRoot, f.owner, start + 1000, receipt)).toBe(true);
  const replacement = { ...f.feed(), status: { native: 'idle', effective: 'idle', message: 'A different publication' } } as SessionFeed;
  await publisher.publishSessionFeed(f.feedRoot, replacement);
  expect(await publishUnchangedSessionFeed(f.feedRoot, f.owner, start + 2000, receipt)).toBe(false);
  await publisher.publishSessionFeed(f.feedRoot, await f.source.snapshot(f.owner));
  expect(f.feed().status.message).toBeNull();
});

it('returns a receipt only for the snapshot that wins a coalesced publication', async ({ onTestFinished }) => {
  const f = fixture(onTestFinished); await f.startFeed();
  const feed = f.feed();
  const snapshots = ['first', 'middle', 'last'].map((message, index) => ({ ...feed, revision: 10 + index, status: { ...feed.status, message } }));
  const receipts = await Promise.all(snapshots.map(snapshot => trackedPublication(f.feedRoot, snapshot)));
  expect(receipts.slice(0, 2)).toEqual([undefined, undefined]);
  expect(typeof receipts[2]).toBe('symbol');
  expect(f.feed().status.message).toBe('last');
});

it('renews a known unchanged feed without parsing rows and refuses a replaced file', async ({ onTestFinished }) => {
  const f = fixture(onTestFinished); await f.startFeed();
  const receipt = await trackedPublication(f.feedRoot, await f.source.snapshot(f.owner));
  const bytes = readFileSync(f.feedPath, 'utf8'), parsed = parsing.feeds;
  expect(await publishUnchangedSessionFeed(f.feedRoot, f.owner, start + 2000, receipt)).toBe(true);
  expect(parsing.feeds).toBe(parsed);
  expect(readFileSync(f.feedPath, 'utf8')).toBe(bytes);
  expect(JSON.parse(readFileSync(f.heartbeatPath, 'utf8')).updatedAt).toBe(start + 2000);
  const tampered = JSON.parse(bytes); tampered.owner.name = 'Changed outside the writer';
  await publisher.atomicPrivateWrite(f.feedPath, JSON.stringify(tampered));
  expect(await publishUnchangedSessionFeed(f.feedRoot, f.owner, start + 4000, receipt)).toBe(false);
  await publishSessionFeed(f.feedRoot, await f.source.snapshot(f.owner));
  expect(f.feed().owner.name).toBe('Owner');
});

it('publishes a waiting row as live and exposes steering only for the attached owner', async ({ onTestFinished }) => {
  const f = fixture(onTestFinished);
  const id = 'run-waiting';
  f.runDb.prepare("INSERT INTO runs (id, session_id, agent, name, status, child_mode, started_at) VALUES (?, ?, 'worker', 'Choose', 'waiting', 'rpc', ?)")
    .run(id, f.owner.sessionId, start - 500);
  let attached = true;
  registerChild(f.owner.sessionId, id, { steer: vi.fn(), isAttached: () => attached, wait: vi.fn(), kill() {}, detach() {} });
  onTestFinished(() => unregisterChild(f.owner.sessionId, id));
  await f.startFeed();
  const bytes = readFileSync(f.feedPath, 'utf8');
  const wire = JSON.parse(bytes) as { runs: { rows: Array<{ id: string; status: string; waiting?: boolean }> } };
  const legacyStatuses = ['queued', 'running', 'paused', 'done', 'failed', 'cancelled'];
  expect(wire.runs.rows.map(row => row.status).filter(status => !legacyStatuses.includes(status))).toEqual([]);
  expect(wire.runs.rows.find(row => row.id === id)).toMatchObject({ status: 'running', waiting: true });
  expect(parseFeed(bytes)?.runs.rows.find(run => run.id === id)).toMatchObject({ status: 'waiting', canSteer: true });
  const before = { ...f.counts };
  attached = false;
  bus.emit({ runId: id, sessionId: f.owner.sessionId, ts: Date.now(), type: 'child_detached' });
  await f.advance();
  expect(f.feed().runs.rows.find(row => row.id === id)).toMatchObject({ status: 'waiting', canSteer: false });
  expect(f.counts).toEqual(before);
});
