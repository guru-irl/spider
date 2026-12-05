// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { lstatSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { Db, RunEvent } from '@spider/db-core';
import { RunStore, type RunRow } from '../../../subagents/src/run-store.js';
import { childRegistryRevision, getChild } from '../../../subagents/src/coordinators.js';
import { listTodos } from '../../../todo/src/store.js';
import { memoryOriginLabels } from '../pending-memory.js';
import { listPending, memoryOrigin, scrubSecrets, type MemoryRecord, type MemoryScope } from '@spider/memory';
import type { Owner, SessionDataSource, SessionFeed, SessionNeeds, HerdrConfig, PaceSummary } from '../../../herdr/src/contracts.js';
import type { SessionScheduler } from '../loop/index.js';
import { computePace } from '../usage/billing-pace.js';
import { PANEL_USAGE_INTERVAL_MS, type PanelUsage } from '../usage/protocol.js';
import { formatCompact, formatExact, formatMonthTitle, formatLocalTime } from '../usage/web/format.js';
import type { IntentionalNotification, PaceLabels, SessionMonthCost } from '../../../herdr/src/contracts.js';
import { decisionNoticeTitle } from '../decisions/notifications';
import type { NeedsStamp } from '../decisions/store.js';
import { readNotifications, type StoredNotification } from '../notifications/store.js';
export interface HostDataSourceOptions {
  /** Each opener transfers a fresh handle; the adapter closes it on replacement or disposal. */
  resolveRunDb(owner: Owner): { db: Db; dbPath: string };
  openApprovalDbs(owner: Owner): { global: Db; repo: { db: Db; repoKey: string } | null; repoPath?: string | null };
  runEvents: { on(listener: (event: RunEvent) => void): () => void };
  scheduler: Pick<SessionScheduler, 'listTriggers' | 'subscribe'>;
  needs?: {
    read(sessionId: Owner['sessionId']): SessionNeeds | undefined;
    /** Omit the stamp when the adapter cannot detect all changes to its input. */
    stamp?(sessionId: Owner['sessionId']): NeedsStamp | undefined;
    subscribe(listener: () => void): () => void;
  };
  readUsage(now: number, owner: Owner): Promise<PanelUsage | (Omit<Parameters<typeof computePace>[0], 'now'> & { updatedAt: number | null; monthCost?: SessionMonthCost })>;
  readConfig(owner: Owner): Pick<HerdrConfig, 'limits'> & Partial<Pick<HerdrConfig, 'globalRoot'>>;
  /** Validated core labels and read-only layout facts, never configured space guesses. */
  readOwnerFacts?(owner: Owner): Promise<Pick<SessionFeed, 'placement' | 'status' | 'ipc'>>;
  clock(): number;
}
const preview = (text: string, limit = 180): string => scrubSecrets(text).text.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').slice(0, limit);
type PreviewEntry = { text: string; value: string };
type PreviewCache = Map<string, PreviewEntry>;
function cachedPreview(previous: PreviewCache, next: PreviewCache, key: string, text: string, limit: number): string {
  const old = previous.get(key);
  const entry = old?.text === text ? old : { text, value: preview(text, limit) };
  next.set(key, entry); return entry.value;
}
interface RunFacts { rows: RunRow[]; total: number; truncated: boolean; nextExpiry: number }
interface RunData { runs: SessionFeed['runs']; steerable: number[]; childRevision: number; todos: SessionFeed['todos']; notifications: StoredNotification[]; nextChange: number; readAt: number; completedHours: number; completedRows: number }
interface ApprovalEntry { uuid: string; category: MemoryRecord['category']; sessionId: string | null; text: string; preview: string; origin: string; originKey: string }
interface ApprovalData { rows: ApprovalEntry[]; entries: Map<string, ApprovalEntry> }
interface WatchSample { version: number; changes: number; file: string }
interface DbWatch { db: Db; file: string; version: ReturnType<Db['prepare']>; changes: ReturnType<Db['prepare']>; seen: WatchSample }
interface UsageCache { at: number; period?: ReturnType<typeof computePace>['period']; valueAt?: number; pending: boolean; publishedPending?: boolean; pace?: PaceSummary; monthCost?: SessionMonthCost }
interface OwnerCache {
  sessionId: string; cwd: string; revision: number; run?: DbWatch; global?: DbWatch; repo?: DbWatch; repoKey?: string;
  repoPath?: string | null; repoPathStamp?: string; locationStamp?: string;
  runData?: RunData; globalApprovals?: ApprovalData; repoApprovals?: ApprovalData; approvals?: SessionFeed['approvals'];
  aliasStamp?: string; runPreviews: PreviewCache; todoPreviews: PreviewCache; needs?: { stamp: NeedsStamp; value: SessionNeeds };
  notifications?: { notes: StoredNotification[]; key: string; value: SessionFeed['notifications'] };
  triggers?: { revision: number; at: number; nextChange: number; value: SessionFeed['triggers'] };
  lastSnapshot?: SessionFeed; usage?: UsageCache;
}

// A connection's data_version detects other writers; total_changes also detects
// writes on a shared handle. File identity catches a replaced SQLite store.
function fileIdentity(file: string): string {
  if (file === ':memory:' || !file) return file;
  const entry = (path: string, links: boolean): string => {
    try { const s = lstatSync(path, { bigint: true }); return `${s.dev}:${s.ino}:${s.mode}:${s.uid}${links ? `:${s.nlink}` : ''}`; }
    catch { return ''; }
  };
  try {
    const parent = dirname(file);
    // Linked-store proofs also cover the parent and SQLite sidecars. Do not
    // include their sizes or timestamps: ordinary SQLite writes change those.
    return [realpathSync(file), entry(file, true), realpathSync(parent), entry(parent, false),
      ...['-wal', '-shm', '-journal'].map(suffix => entry(file + suffix, true))].join('|');
  } catch { return ''; }
}
function watchDb(db: Db): DbWatch {
  const version = db.prepare('PRAGMA data_version').pluck(), changes = db.prepare('SELECT total_changes()').pluck();
  const watch = { db, file: db.raw.name, version, changes, seen: { version: 0, changes: 0, file: '' } };
  watch.seen = sampleDb(watch); return watch;
}
function sampleDb(watch: DbWatch): WatchSample {
  const file = fileIdentity(watch.file);
  if (!watch.db.raw.open || (watch.file !== '' && watch.file !== ':memory:' && !file) || (watch.seen.file !== '' && file !== watch.seen.file))
    return { version: -1, changes: -1, file };
  return { version: Number(watch.version.get()), changes: Number(watch.changes.get()), file };
}
function changedDb(watch: DbWatch, sample: WatchSample): boolean {
  return sample.version === -1 || sample.file !== watch.seen.file || sample.version !== watch.seen.version || sample.changes !== watch.seen.changes;
}
function closeDb(db: Db): void { if (db.raw.open) db.close(); }
function replaceWatch(previous: DbWatch | undefined, db: Db): { watch: DbWatch; replaced: boolean } {
  const file = db.raw.name, identity = fileIdentity(file);
  if (previous?.db.raw.open && previous.file === file && previous.seen.file === identity && (file !== ':memory:' || previous.db.raw === db.raw)) {
    if (previous.db.raw !== db.raw) closeDb(db);
    return { watch: previous, replaced: false };
  }
  let watch: DbWatch;
  try { watch = watchDb(db); } catch (error) { closeDb(db); throw error; }
  if (previous && previous.db.raw !== db.raw) closeDb(previous.db);
  return { watch, replaced: true };
}
function metadataStamp(file: string): string {
  try { const s = lstatSync(file, { bigint: true }); return `${s.dev}:${s.ino}:${s.mode}:${s.uid}:${s.nlink}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`; }
  catch { return ''; }
}
function directoryIdentity(file: string): string {
  try { const s = statSync(file, { bigint: true }); return `${realpathSync(file)}:${s.dev}:${s.ino}:${s.mode}:${s.uid}`; }
  catch { return ''; }
}
function originLabelStamp(global: DbWatch): string {
  const root = dirname(global.file), roam = join(root, 'roam');
  return [directoryIdentity(root), directoryIdentity(roam), metadataStamp(join(roam, 'config.json')), metadataStamp(join(roam, 'machine.json'))].join('|');
}
function locationStamp(cwd: string): string {
  const parts: string[] = [];
  for (let at = resolve(cwd); ; at = dirname(at)) {
    parts.push(directoryIdentity(at), metadataStamp(join(at, '.git')));
    if (dirname(at) === at) break;
  }
  return parts.join('|');
}

/** Only snapshots from the same data source may reuse these row projections. */
export function sameFeedContent(a: SessionFeed, b: SessionFeed): boolean {
  if (a.runs !== b.runs || a.todos !== b.todos || a.triggers !== b.triggers || a.approvals !== b.approvals || a.notifications !== b.notifications) return false;
  const fixed = (feed: SessionFeed) => [feed.version, feed.sessionId, feed.generation, feed.owner, feed.placement, feed.lifecycle, feed.closeReason,
    feed.status, feed.pace, feed.ipc, feed.errors, feed.monthCost, feed.needs];
  return JSON.stringify(fixed(a)) === JSON.stringify(fixed(b));
}

export interface HostSessionDataSource extends SessionDataSource { snapshot(owner: Owner, lifecycle?: SessionFeed['lifecycle']): Promise<SessionFeed> }
const unavailablePace = (): PaceSummary => ({ scope: 'shared', used: null, budget: null, projected: null, remaining: null, periodStart: null, periodEnd: null, updatedAt: null, unavailableReason: 'usage-counter-unavailable' });
/** The dashboard's own strings for the pace values; the panel runtime cannot format numbers. */
export function paceLabels(pace: Omit<PaceSummary, 'labels'>): PaceLabels {
  return { month: pace.periodStart === null ? null : formatMonthTitle(pace.periodStart), usedCompact: formatCompact(pace.used), used: formatExact(pace.used),
    projected: formatExact(pace.projected), budget: formatExact(pace.budget), remaining: formatExact(pace.remaining),
    updatedAt: pace.updatedAt === null ? null : formatLocalTime(pace.updatedAt, Intl.DateTimeFormat().resolvedOptions().timeZone) };
}
const UNAVAILABLE_COST: SessionMonthCost = { credits: null, label: 'unavailable' };
export function createHerdrDataSource(options: HostDataSourceOptions): HostSessionDataSource {
  let disposed = false;
  const listeners = new Set<() => void>();
  const caches = new Map<string, OwnerCache>();
  const notify = () => { if (!disposed) for (const listener of listeners) { try { listener(); } catch { /* read-only subscribers cannot break committed writes */ } } };
  const removeEvents = options.runEvents.on(event => {
    const shared = event.tool === 'memory' || event.type.includes('memory');
    if (shared || [...caches.values()].some(cache => cache.sessionId === event.sessionId)) notify();
  });
  let schedulerRevision = 0;
  const removeScheduler = options.scheduler.subscribe(() => { schedulerRevision++; notify(); });
  const removeNeeds = options.needs?.subscribe(notify);
  const timer = setInterval(notify, 2000);
  timer.unref();
  const accountUsage = async (owner: Owner, cache: OwnerCache, now: number): Promise<UsageCache> => {
    const period = cache.usage?.period;
    const periodChanged = period !== undefined && (now < period.start || now >= period.end);
    if (!cache.usage || periodChanged || !cache.usage.pending && (now - cache.usage.at >= PANEL_USAGE_INTERVAL_MS || now < cache.usage.at)) {
      const previous = periodChanged ? undefined : cache.usage;
      const reading: UsageCache = { at: now, period: previous?.period, pending: true, valueAt: previous?.valueAt, pace: previous?.pace, monthCost: previous?.monthCost };
      cache.usage = reading;
      void (async () => {
        try {
          const usage = await options.readUsage(now, owner);
          if (disposed || cache.usage !== reading) return;
          const calculated = 'pace' in usage ? usage.pace : computePace({ ...usage, now });
          reading.pace = { scope: 'shared', used: calculated.used, budget: calculated.budget, projected: calculated.projected, remaining: calculated.remaining, periodStart: calculated.period.start, periodEnd: calculated.period.end, updatedAt: usage.updatedAt, unavailableReason: calculated.used === null ? 'usage-counter-unavailable' : null };
          reading.pace.labels = paceLabels(reading.pace);
          reading.monthCost = usage.monthCost;
          reading.period = calculated.period;
          reading.at = reading.valueAt = 'sampledAt' in usage && typeof usage.sampledAt === 'number' ? usage.sampledAt : now;
        } catch {
          reading.pace = { ...unavailablePace(), unavailableReason: 'usage-read-failed' };
          reading.monthCost = undefined;
          reading.valueAt = undefined;
        }
        finally { reading.pending = false; if (reading.publishedPending) notify(); }
      })();
    }
    // Already-resolved adapters may populate this turn. Never await native work.
    await Promise.resolve();
    if (cache.usage.pending) cache.usage.publishedPending = true;
    // Neither a late subscriber nor a slow replacement may renew a sample's age.
    if (cache.usage.valueAt === undefined ? cache.usage.pending : now < cache.usage.valueAt || now - cache.usage.valueAt >= PANEL_USAGE_INTERVAL_MS) {
      cache.usage.pace = undefined;
      cache.usage.monthCost = undefined;
    }
    return cache.usage;
  };
  const readRunDb = <T>(owner: Owner, read: (db: Db) => T): T => {
    const { db } = options.resolveRunDb(owner);
    try { return db.raw.transaction(() => read(db))(); }
    finally { db.close(); }
  };
  type Limits = ReturnType<HostDataSourceOptions['readConfig']>['limits'];
  const readRunFacts = (db: Db, owner: Owner, now: number, limits: Limits): RunFacts => {
    const duration = limits.completedHours * 3600000, cutoff = now - duration;
    const retained = "session_id = ? AND status IN ('done', 'failed', 'cancelled') AND ended_at >= ?";
    const active = new RunStore(db).listActive(owner.sessionId);
    const completed = db.prepare(`SELECT * FROM runs WHERE ${retained} ORDER BY ended_at DESC, id LIMIT ?`).all(owner.sessionId, cutoff, limits.completedRows) as RunRow[];
    const count = db.prepare(`SELECT COUNT(*) AS total, MIN(ended_at) AS oldest FROM runs WHERE ${retained}`).get(owner.sessionId, cutoff) as { total: number; oldest: number | null };
    return { rows: [...active, ...completed], total: active.length + count.total, truncated: count.total > completed.length,
      nextExpiry: count.oldest === null ? Infinity : count.oldest + duration + 1 };
  };
  const projectRuns = (owner: Owner, facts: RunFacts, previous: PreviewCache) => {
    const next: PreviewCache = new Map(), steerable: number[] = [];
    const rows = facts.rows.map((row, index): SessionFeed['runs']['rows'][number] => {
      const canSteer = row.status === 'running' && row.child_mode === 'rpc';
      if (canSteer) steerable.push(index);
      return { id: row.id as SessionFeed['runs']['rows'][number]['id'], ownerSessionId: owner.sessionId,
        name: row.name === null ? null : cachedPreview(previous, next, `name:${row.id}`, row.name, 180), status: row.status, childMode: row.child_mode ?? 'print',
        canSteer: canSteer && Boolean(getChild(owner.sessionId, row.id)?.steer), startedAt: row.started_at, finishedAt: row.ended_at, viewer: null,
        result: row.result === null ? null : cachedPreview(previous, next, `result:${row.id}`, row.result, 2000) };
    });
    return { runs: { rows, total: facts.total, truncated: facts.truncated }, steerable, previews: next };
  };
  const readRunData = (db: Db, owner: Owner, cache: OwnerCache, limits: Limits): RunData => {
    const value = db.raw.transaction(() => {
      const runAt = options.clock();
      const facts = readRunFacts(db, owner, runAt, limits), projected = projectRuns(owner, facts, cache.runPreviews);
      const todoPreviews: PreviewCache = new Map();
      const rows = listTodos(db, owner.sessionId).map(todo => ({ ...todo,
        text: cachedPreview(cache.todoPreviews, todoPreviews, String(todo.seq), todo.text, 2000), sessionId: owner.sessionId }));
      const noticeAt = options.clock(), notifications = readNotifications(db, owner.sessionId, noticeAt);
      const future = db.prepare("SELECT MIN(ts) FROM events WHERE session_id=? AND phase='after' AND tool='notify' AND ts>?").pluck().get(owner.sessionId, noticeAt) as number | null;
      // Notifications remain visible for seven days, including the boundary millisecond.
      const noticeExpiry = notifications.reduce((at, note) => Math.min(at, note.createdAt + 7 * 24 * 3600000 + 1), Infinity);
      return { projected, todoPreviews, todos: { rows, total: rows.length, truncated: false }, notifications,
        readAt: Math.max(runAt, noticeAt), nextChange: Math.min(facts.nextExpiry, noticeExpiry, future ?? Infinity) };
    })();
    cache.runPreviews = value.projected.previews; cache.todoPreviews = value.todoPreviews;
    return { runs: value.projected.runs, steerable: value.projected.steerable, childRevision: childRegistryRevision(owner.sessionId),
      todos: value.todos, notifications: value.notifications, nextChange: value.nextChange, readAt: value.readAt,
      completedHours: limits.completedHours, completedRows: limits.completedRows };
  };
  const refreshSteering = (owner: Owner, data: RunData, revision: number): RunData => {
    let runs = data.runs;
    for (const index of data.steerable) {
      const row = runs.rows[index], canSteer = Boolean(getChild(owner.sessionId, row.id)?.steer);
      if (row.canSteer === canSteer) continue;
      if (runs === data.runs) runs = { ...runs, rows: runs.rows.slice() };
      runs.rows[index] = { ...row, canSteer };
    }
    return { ...data, runs, childRevision: revision };
  };
  const readApprovals = (db: Db, scope: MemoryScope, previous?: ApprovalData): ApprovalData => db.raw.transaction(() => {
    const records = listPending(db, scope), entries = new Map<string, ApprovalEntry>();
    const entity = scope === 'global' ? 'global_memory' : 'memory';
    const versioned = Number(db.raw.pragma('user_version', { simple: true })) >= 14;
    // The change ledger is append-only. A row's latest sequence and winning version
    // also catch origin changes that do not update the memory row itself.
    const version = versioned ? db.prepare(`SELECT change_id, origin_machine, origin_stream, hlc_ms, hlc_count, deleted,
      (SELECT machine_id FROM roam_meta WHERE id=1) AS local_machine,
      (SELECT MAX(seq) FROM roam_changes WHERE entity=roam_versions.entity AND row_key=roam_versions.row_key) AS last_seq
      FROM roam_versions WHERE entity=? AND row_key=?`) : undefined;
    const rows = records.map(record => {
      const old = previous?.entries.get(record.uuid);
      const originKey = JSON.stringify([record.updatedAt, versioned, version?.get(entity, record.uuid) ?? null]);
      const entry: ApprovalEntry = { uuid: record.uuid, category: record.category, sessionId: record.sessionId, text: record.content, originKey,
        origin: old?.originKey === originKey ? old.origin : memoryOrigin(db, scope, record.uuid),
        preview: old?.text === record.content ? old.preview : preview(record.content) };
      entries.set(record.uuid, entry); return entry;
    });
    return { rows, entries };
  })();
  const refreshFacts = (owner: Owner, cache: OwnerCache, limits: Limits): void => {
    const runSample = cache.run && sampleDb(cache.run), globalSample = cache.global && sampleDb(cache.global), repoSample = cache.repo && sampleDb(cache.repo);
    const runChanged = !cache.run || !runSample || changedDb(cache.run, runSample);
    const globalChanged = !cache.global || !globalSample || changedDb(cache.global, globalSample);
    const repoChanged = !!cache.repo && (!repoSample || changedDb(cache.repo, repoSample));
    const location = locationStamp(owner.cwd);
    const moved = cache.cwd !== owner.cwd || cache.locationStamp !== location;
    const aliasChanged = !!cache.global && cache.aliasStamp !== originLabelStamp(cache.global);
    const missingRepoChanged = !cache.repo && typeof cache.repoPath === 'string' && cache.repoPathStamp !== fileIdentity(cache.repoPath);
    let runReplaced = false, globalReplaced = false, repoReplaced = false, repoKeyChanged = false;
    if (runChanged || globalChanged || moved || aliasChanged) {
      const resolved = options.resolveRunDb(owner);
      const next = replaceWatch(cache.run, resolved.db);
      cache.run = next.watch; runReplaced = next.replaced;
      if (runReplaced) cache.runData = undefined;
    }
    if (globalChanged || repoChanged || moved || aliasChanged || missingRepoChanged || !cache.repo && cache.repoPath === undefined) {
      const opened = options.openApprovalDbs(owner);
      try {
        const global = replaceWatch(cache.global, opened.global);
        cache.global = global.watch; globalReplaced = global.replaced;
        if (globalReplaced) cache.globalApprovals = undefined;
        repoKeyChanged = cache.repoKey !== opened.repo?.repoKey;
        if (opened.repo) {
          const repo = replaceWatch(cache.repo, opened.repo.db);
          cache.repo = repo.watch; cache.repoKey = opened.repo.repoKey; repoReplaced = repo.replaced;
          if (repoReplaced) cache.repoApprovals = undefined;
        } else {
          if (cache.repo && cache.repo.db.raw !== cache.global.db.raw) closeDb(cache.repo.db);
          repoReplaced = !!cache.repo; cache.repo = undefined; cache.repoKey = undefined; cache.repoApprovals = undefined;
        }
        cache.repoPath = opened.repoPath;
        cache.repoPathStamp = typeof opened.repoPath === 'string' ? fileIdentity(opened.repoPath) : '';
      } catch (error) {
        if (opened.global.raw !== cache.global?.db.raw) closeDb(opened.global);
        if (opened.repo && opened.repo.db.raw !== cache.repo?.db.raw && opened.repo.db.raw !== cache.global?.db.raw) closeDb(opened.repo.db);
        throw error;
      }
    }
    cache.cwd = owner.cwd; cache.locationStamp = location;
    const run = cache.run!, global = cache.global!, runNow = options.clock();
    if (!cache.runData || runChanged || runReplaced || runNow < cache.runData.readAt || runNow >= cache.runData.nextChange
      || cache.runData.completedHours !== limits.completedHours || cache.runData.completedRows !== limits.completedRows) {
      cache.runData = readRunData(run.db, owner, cache, limits);
      if (!runReplaced && runSample) run.seen = runSample;
    } else {
      const revision = childRegistryRevision(owner.sessionId);
      if (revision !== cache.runData.childRevision) cache.runData = refreshSteering(owner, cache.runData, revision);
    }
    let approvalsChanged = globalReplaced || repoReplaced || repoKeyChanged;
    if (!cache.globalApprovals || globalChanged || globalReplaced) {
      cache.globalApprovals = readApprovals(global.db, 'global', cache.globalApprovals);
      if (!globalReplaced && globalSample) global.seen = globalSample;
      approvalsChanged = true;
    }
    if (cache.repo && (!cache.repoApprovals || repoChanged || repoReplaced)) {
      cache.repoApprovals = readApprovals(cache.repo.db, 'repo', cache.repoApprovals);
      if (!repoReplaced && repoSample) cache.repo.seen = repoSample;
      approvalsChanged = true;
    }
    const aliases = originLabelStamp(global);
    if (!cache.approvals || approvalsChanged || cache.aliasStamp !== aliases) {
      const label = memoryOriginLabels(global.db);
      const globalRows: SessionFeed['approvals'] = cache.globalApprovals.rows.map(({ uuid, category, preview, origin }) => ({
        uuid, scope: 'global', repoKey: null, ownerSessionId: null, category, preview,
        ...(origin === 'local' ? {} : { origin: label(origin) }),
      }));
      const repoRows: SessionFeed['approvals'] = (cache.repoApprovals?.rows ?? []).map(({ uuid, category, sessionId, preview, origin }) => ({
        uuid, scope: 'repo', repoKey: cache.repoKey!, ownerSessionId: sessionId as Owner['sessionId'] | null, category, preview,
        ...(origin === 'local' ? {} : { origin: label(origin) }),
      }));
      cache.approvals = [...new Map([...globalRows, ...repoRows].map(row => [JSON.stringify([row.scope, row.repoKey, row.uuid]), row])).values()];
      cache.aliasStamp = aliases;
    }
  };
  const readNeeds = (owner: Owner, cache: OwnerCache): SessionNeeds | undefined => {
    if (!options.needs) return;
    let stamp: NeedsStamp | undefined;
    try { stamp = options.needs.stamp?.(owner.sessionId); } catch { /* An unavailable stamp falls back to the real read. */ }
    const old = cache.needs;
    if (stamp && old && old.stamp.source === stamp.source && old.stamp.dataVersion === stamp.dataVersion && old.stamp.changes === stamp.changes) return old.value;
    const value = options.needs.read(owner.sessionId);
    cache.needs = stamp && value ? { stamp, value } : undefined;
    return value;
  };
  const readTriggers = (cache: OwnerCache): SessionFeed['triggers'] => {
    const now = Date.now(), old = cache.triggers;
    if (old && old.revision === schedulerRevision && now >= old.at && now < old.nextChange) return old.value;
    const listing = options.scheduler.listTriggers();
    const value = listing.map(trigger => ({ name: trigger.name, kind: trigger.kind === 'once' ? 'schedule' as const : 'loop' as const,
      nextAt: trigger.nextAt, tz: trigger.tz, state: trigger.state, prompt: preview(trigger.prompt, 80) }));
    const nextChange = listing.reduce((at, trigger) => trigger.nextAt !== null && trigger.nextAt > now ? Math.min(at, trigger.nextAt) : at, Infinity);
    cache.triggers = { revision: schedulerRevision, at: now, nextChange, value }; return value;
  };
  const readNotices = (owner: Owner, cache: OwnerCache, notes: StoredNotification[], needs: SessionNeeds | undefined): SessionFeed['notifications'] => {
    const key = JSON.stringify([owner.sessionId, owner.name, owner.terminal.address, needs?.openDecisions]);
    if (cache.notifications?.notes === notes && cache.notifications.key === key) return cache.notifications.value;
    const value = notes.flatMap<IntentionalNotification>(note => {
      let title = note.title ?? owner.name ?? 'Spider';
      if (note.source === 'decision') {
        const count = needs?.openDecisions;
        if (count === 0) return [];
        if (count !== undefined) title = decisionNoticeTitle(owner.name || owner.sessionId, count);
      }
      const common = { id: note.id, createdAt: note.createdAt, title, body: note.message, kind: 'intentional' as const,
        ...(note.source ? { source: note.source } : {}), scope: 'session' as const, sessionId: owner.sessionId, ownerAddress: owner.terminal.address, urgency: note.urgency };
      return note.runId === null ? { ...common, runId: null, action: { kind: 'focus-owner', sessionId: owner.sessionId, address: owner.terminal.address } }
        : { ...common, runId: note.runId, action: { kind: 'open-run', sessionId: owner.sessionId, runId: note.runId } };
    });
    cache.notifications = { notes, key, value }; return value;
  };
  return {
    subscribe(listener) { if (disposed) return () => {}; listeners.add(listener); return () => { listeners.delete(listener); }; },
    dispose() {
      if (disposed) return;
      disposed = true; clearInterval(timer); removeEvents(); removeScheduler(); removeNeeds?.(); listeners.clear();
      const closed = new Set<object>();
      for (const cache of caches.values()) for (const watch of [cache.run, cache.global, cache.repo]) {
        if (watch && !closed.has(watch.db.raw)) { closed.add(watch.db.raw); closeDb(watch.db); }
      }
      caches.clear();
    },
    async snapshot(owner, lifecycle = 'live') {
      if (disposed) throw new Error('data-source-disposed');
      const now = options.clock(); const key = JSON.stringify([owner.sessionId, owner.generation]);
      let cache = caches.get(key);
      if (!cache) { cache = { sessionId: owner.sessionId, cwd: owner.cwd, revision: 0, runPreviews: new Map(), todoPreviews: new Map() }; caches.set(key, cache); }
      if (lifecycle === 'closed') {
        if (!cache.lastSnapshot) throw new Error('No live snapshot to close');
        let runs = cache.lastSnapshot.runs;
        // Child teardown can commit after the last live update.
        try { runs = projectRuns(owner, readRunDb(owner, db => {
          const limits = options.readConfig(owner).limits;
          return readRunFacts(db, owner, options.clock(), limits);
        }), cache.runPreviews).runs; }
        catch { /* A failed run read must not leave the feed live. */ }
        return { ...cache.lastSnapshot, runs, lifecycle, ipc: null, revision: ++cache.revision, updatedAt: now };
      }
      refreshFacts(owner, cache, options.readConfig(owner).limits);
      const facts = cache.runData!;
      const usage = await accountUsage(owner, cache, now);
      const account = { ...(usage.pace ?? unavailablePace()), ...(usage.pace?.labels ? { labels: { ...usage.pace.labels } } : {}) };
      const errors: SessionFeed['errors'] = [];
      let live: Awaited<ReturnType<NonNullable<HostDataSourceOptions['readOwnerFacts']>>> | undefined;
      try { live = await options.readOwnerFacts?.(owner); } catch { errors.push({ source: 'placement', message: 'Observed owner placement is unavailable.' }); }
      if (disposed) throw new Error('data-source-disposed');
      const needs = readNeeds(owner, cache);
      const notifications = readNotices(owner, cache, facts.notifications, needs);
      const feed: SessionFeed = { version: 1, sessionId: owner.sessionId, generation: owner.generation, revision: ++cache.revision, updatedAt: options.clock(),
        owner: { ...owner, terminal: { ...owner.terminal } },
        placement: live?.placement ? { ...live.placement } : null, lifecycle: 'live',
        status: live?.status ? { ...live.status } : { native: null, effective: null, message: null },
        runs: facts.runs, todos: facts.todos, triggers: readTriggers(cache),
        pace: account, approvals: cache.approvals!, notifications, ipc: live?.ipc ? { ...live.ipc } : null, errors, monthCost: { ...(usage.monthCost ?? UNAVAILABLE_COST) },
        ...(needs ? { needs: { ...needs, ...(needs.decision ? { decision: { ...needs.decision } } : {}), ...(needs.status ? { status: { ...needs.status } } : {}) } } : {}) };
      cache.lastSnapshot = feed; return feed;
    },
  };
}
