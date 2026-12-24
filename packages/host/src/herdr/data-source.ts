// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { lstatSync, realpathSync, statSync, type BigIntStats } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { Db, RunEvent } from '@spider/db-core';
import { RunStore, type RunRow } from '../../../subagents/src/run-store.js';
import { childRegistryRevision, getReplyableChild } from '../../../subagents/src/coordinators.js';
import type { Owner as LedgerOwner } from '@spider/ledger';
import { readLedgerFeed } from './ledger-feed.js';
import { memoryOriginLabels } from '../pending-memory.js';
import { listPending, memoryOrigin, scrubSecrets, type MemoryRecord, type MemoryScope } from '@spider/memory';
import { isReplyableRunPhase } from '../../../herdr/src/contracts.js';
import type { Owner, SessionDataSource, SessionFeed, SessionNeeds, HerdrConfig, PaceSummary, LedgerSummary } from '../../../herdr/src/contracts.js';
import type { SessionScheduler } from '../loop/index.js';
import { computePace } from '../usage/billing-pace.js';
import { PANEL_USAGE_BINDING, PANEL_USAGE_INTERVAL_MS, type PanelBinding, type PanelUsage } from '../usage/protocol.js';
import { formatCompact, formatExact, formatMonthTitle, formatLocalTime } from '../usage/web/format.js';
import type { IntentionalNotification, PaceLabels, SessionMonthCost } from '../../../herdr/src/contracts.js';
import { decisionNoticeTitle } from '../decisions/notifications';
import { notificationAuthor } from '../notifications/presentation';
import type { NeedsStamp } from '../decisions/store.js';
import { readNotifications, type StoredNotification } from '../notifications/store.js';
export interface HostDataSourceOptions {
  /** Each opener transfers fresh handles for one synchronous read. The host supplies
   * the confirmed home for roaming sessions, or null if it cannot verify one.
   * ledgerCurrent rechecks the same grant after async work and on cache hits. */
  resolveRunDb(owner: Owner): { db: Db; dbPath: string; ledgerOwner?: LedgerOwner | null; ledgerEmpty?: boolean; ledgerCurrent?(): boolean };
  openApprovalDbs(owner: Owner): { global: Db; repo: { db: Db; repoKey: string } | null; repoPath?: string | null };
  runEvents: { on(listener: (event: RunEvent) => void): () => void };
  scheduler: Pick<SessionScheduler, 'listTriggers' | 'subscribe'>;
  needs?: {
    read(sessionId: Owner['sessionId'], scope?: 'decisions'): SessionNeeds | undefined;
    /** Omit the stamp when the adapter cannot detect all changes to its input. */
    stamp?(sessionId: Owner['sessionId'], scope?: 'decisions'): NeedsStamp | undefined;
    subscribe(listener: () => void): () => void;
  };
  readUsage(now: number, owner: Owner): Promise<PanelUsage | (Omit<Parameters<typeof computePace>[0], 'now'> & { updatedAt: number | null; monthCost?: SessionMonthCost })>;
  readConfig(owner: Owner): Pick<HerdrConfig, 'limits'> & Partial<Pick<HerdrConfig, 'globalRoot'>>;
  /** Validated core labels and read-only layout facts, never configured space guesses. */
  readOwnerFacts?(owner: Owner): Promise<Pick<SessionFeed, 'placement' | 'status' | 'ipc'>>;
  clock(): number;
  /** Wall clock for filesystem timestamps, separate from the feed clock. */
  fileClock?: () => number;
}
const realNow = Date.now;
const RACY_NS = 1_000_000_000n;
const preview = (text: string, limit = 180): string => scrubSecrets(text).text.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').slice(0, limit);
type PreviewEntry = { text: string; value: string };
type PreviewCache = Map<string, PreviewEntry>;
function cachedPreview(previous: PreviewCache, next: PreviewCache, key: string, text: string, limit: number): string {
  const old = previous.get(key);
  const entry = old?.text === text ? old : { text, value: preview(text, limit) };
  next.set(key, entry); return entry.value;
}
interface RunFacts { rows: RunRow[]; total: number; truncated: boolean; nextExpiry: number }
interface RunData { runs: SessionFeed['runs']; steerable: number[]; childRevision: number; ledger: SessionFeed['ledger']; publication?: SessionNeeds['status']; grantKey?: string; ledgerCurrent?(): boolean; notifications: StoredNotification[]; nextChange: number; readAt: number; completedHours: number; completedRows: number }
interface ApprovalEntry { uuid: string; category: MemoryRecord['category']; sessionId: string | null; text: string; preview: string; origin: string; originKey: string }
interface ApprovalData { rows: ApprovalEntry[]; entries: Map<string, ApprovalEntry> }
interface DbSample { file: string; stamp?: { identity: string; writes: string } }
interface CachedStore<T> { store: DbSample; data: T }
interface ApprovalCache {
  global: CachedStore<ApprovalData>; repo: (CachedStore<ApprovalData> & { key: string }) | null;
  repoPath?: string | null; repoPathStamp?: string; aliasStamp: string; rows: SessionFeed['approvals'];
}
interface UsageCache { at: number; period?: ReturnType<typeof computePace>['period']; valueAt?: number; pending: boolean; publishedPending?: boolean; pace?: PaceSummary; monthCost?: SessionMonthCost; binding?: PanelBinding; bindingEpoch?: number }
const usageCurrent = (usage: UsageCache) => !usage.binding || usage.bindingEpoch !== undefined && usage.binding.current() === usage.bindingEpoch;
interface OwnerCache {
  sessionId: string; cwd: string; revision: number; locationStamp?: string;
  runs?: CachedStore<RunData>; approvals?: ApprovalCache;
  runPreviews: PreviewCache; needs?: { stamp: NeedsStamp; value: SessionNeeds };
  notifications?: { notes: StoredNotification[]; key: string; value: SessionFeed['notifications'] };
  triggers?: { revision: number; at: number; nextChange: number; value: SessionFeed['triggers'] };
  lastSnapshot?: { feed: SessionFeed; ledgerCurrent?(): boolean; usage: UsageCache }; lastReadyLedger?: LedgerSummary; usage?: UsageCache;
}

// An idle tick must not pin a SQLite file (legacy cutover needs it closed).
// Include WAL writes even when the main DB has not been checkpointed. The SHM
// file supplies identity and permission checks, not a content change signal.
function sampleDb(file: string, fileClock: () => number): DbSample {
  const sample: DbSample = { file };
  if (!file || file === ':memory:') return sample;
  const identity = (s: BigIntStats | undefined) => s ? `${s.dev}:${s.ino}:${s.mode}:${s.uid}:${s.gid}:${s.nlink}` : '';
  const writes = (s: BigIntStats | undefined) => s ? `${s.size}:${s.mtimeNs}:${s.ctimeNs}` : '';
  const sidecar = (suffix: string) => lstatSync(file + suffix, { bigint: true, throwIfNoEntry: false });
  try {
    const db = lstatSync(file, { bigint: true });
    const parent = directoryIdentity(dirname(file));
    const wal = sidecar('-wal'), shm = sidecar('-shm'), journal = sidecar('-journal');
    if (!parent || !db.isFile() || [wal, shm, journal].some(s => s && !s.isFile())) return sample;
    // Committed writes within one filesystem tick can have identical stamps.
    // Recent or future times are not safe to reuse.
    let newest = db.mtimeNs;
    for (const s of [db, wal, journal]) {
      if (!s) continue;
      if (s.mtimeNs > newest) newest = s.mtimeNs;
      if (s.ctimeNs > newest) newest = s.ctimeNs;
    }
    if (BigInt(fileClock()) * 1_000_000n - newest < RACY_NS) return sample;
    sample.stamp = { identity: [parent, ...[db, wal, shm, journal].map(identity)].join('|'),
      writes: [db, wal, journal].map(writes).join('|') };
  } catch { /* A missing or unstatable store is not eligible for reuse. */ }
  return sample;
}
function sameStore(a: DbSample | undefined, b: DbSample | undefined): boolean {
  return a?.stamp !== undefined && a.file === b?.file && a.stamp.identity === b.stamp?.identity;
}
function sameDb(a: DbSample | undefined, b: DbSample | undefined): boolean {
  return sameStore(a, b) && a?.stamp?.writes === b?.stamp?.writes;
}
function openedDbSample(db: Db, before: DbSample | undefined, fileClock: () => number): DbSample {
  const sample = sampleDb(db.raw.name, fileClock);
  // Trust a stamp only if the same path was sampled before the open and
  // still matches. The handle may otherwise read a replaced file.
  return sameDb(before, sample) ? sample : { file: sample.file };
}
function closeDb(db: Db): void { if (db.raw.open) db.close(); }
function metadataStamp(file: string): string {
  try { const s = lstatSync(file, { bigint: true }); return `${s.dev}:${s.ino}:${s.mode}:${s.uid}:${s.nlink}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`; }
  catch { return ''; }
}
function directoryIdentity(file: string): string {
  try { const s = statSync(file, { bigint: true }); return `${realpathSync(file)}:${s.dev}:${s.ino}:${s.mode}:${s.uid}`; }
  catch { return ''; }
}
function originLabelStamp(globalFile: string): string {
  const root = dirname(globalFile), roam = join(root, 'roam');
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
  if (a.runs !== b.runs || a.ledger !== b.ledger || a.triggers !== b.triggers || a.approvals !== b.approvals || a.notifications !== b.notifications) return false;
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
  const fileClock = options.fileClock ?? realNow;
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
    const bindingChanged = cache.usage !== undefined && !usageCurrent(cache.usage);
    if (!cache.usage || periodChanged || bindingChanged || !cache.usage.pending && (now - cache.usage.at >= PANEL_USAGE_INTERVAL_MS || now < cache.usage.at)) {
      const binding = cache.usage?.binding;
      const previous = periodChanged || bindingChanged ? undefined : cache.usage;
      const reading: UsageCache = { at: now, period: previous?.period, pending: true, valueAt: previous?.valueAt, pace: previous?.pace, monthCost: previous?.monthCost, binding, bindingEpoch: binding?.current() };
      cache.usage = reading;
      void (async () => {
        try {
          const usage = await options.readUsage(now, owner);
          if (disposed || cache.usage !== reading) return;
          const binding = 'pace' in usage ? usage[PANEL_USAGE_BINDING] : undefined;
          if (binding && binding.current() !== binding.epoch) { cache.usage = undefined; return; }
          reading.binding = binding; reading.bindingEpoch = binding?.epoch;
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
    const usage: UsageCache = cache.usage ?? { at: now, pending: false };
    if (usage.pending) usage.publishedPending = true;
    // Neither a late subscriber nor a slow replacement may renew a sample's age.
    if (usage.valueAt === undefined ? usage.pending : now < usage.valueAt || now - usage.valueAt >= PANEL_USAGE_INTERVAL_MS) {
      usage.pace = undefined;
      usage.monthCost = undefined;
    }
    return usage;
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
      const canSteer = isReplyableRunPhase(row.status) && row.child_mode === 'rpc';
      if (canSteer) steerable.push(index);
      return { id: row.id as SessionFeed['runs']['rows'][number]['id'], ownerSessionId: owner.sessionId,
        name: row.name === null ? null : cachedPreview(previous, next, `name:${row.id}`, row.name, 180), status: row.status, childMode: row.child_mode ?? 'print',
        canSteer: canSteer && Boolean(getReplyableChild(owner.sessionId, row.id)), startedAt: row.started_at, finishedAt: row.ended_at, viewer: null,
        result: row.result === null ? null : cachedPreview(previous, next, `result:${row.id}`, row.result, 2000) };
    });
    return { runs: { rows, total: facts.total, truncated: facts.truncated }, steerable, previews: next };
  };
  const readRunData = (db: Db, owner: Owner, cache: OwnerCache, limits: Limits, grant?: LedgerOwner | null, empty = false): RunData => {
    const read = () => {
      const runAt = options.clock();
      const facts = readRunFacts(db, owner, runAt, limits), projected = projectRuns(owner, facts, cache.runPreviews);
      const { ledger, nextDue, publication } = readLedgerFeed(db, owner.sessionId, grant, runAt,
        (key, text) => cachedPreview(cache.runPreviews, projected.previews, key, text, 4096), empty);
      const noticeAt = options.clock(), notifications = readNotifications(db, owner.sessionId, noticeAt);
      const nextFuture = db.prepare("SELECT MIN(ts) FROM events WHERE session_id=? AND phase='after' AND tool='notify' AND ts>?").pluck().get(owner.sessionId, noticeAt) as number | null;
      // Notifications remain visible for seven days, including the boundary millisecond.
      const noticeExpiry = notifications.reduce((at, note) => Math.min(at, note.createdAt + 7 * 24 * 3600000 + 1), Infinity);
      return { projected, ledger, publication, notifications, readAt: Math.max(runAt, noticeAt),
        nextChange: Math.min(facts.nextExpiry, noticeExpiry, nextFuture ?? Infinity, nextDue) };
    };
    const value = db.raw.readonly ? db.raw.transaction(read)() : db.transaction(read)();
    cache.runPreviews = value.projected.previews;
    const previous = cache.runs?.data.ledger;
    const ledger = previous && JSON.stringify(previous) === JSON.stringify(value.ledger) ? previous : value.ledger;
    return { runs: value.projected.runs, steerable: value.projected.steerable, childRevision: childRegistryRevision(owner.sessionId),
      ledger, publication: value.publication, grantKey: JSON.stringify(grant), notifications: value.notifications, nextChange: value.nextChange, readAt: value.readAt,
      completedHours: limits.completedHours, completedRows: limits.completedRows };
  };
  const refreshSteering = (owner: Owner, data: RunData, revision: number): RunData => {
    let runs = data.runs;
    for (const index of data.steerable) {
      const row = runs.rows[index], canSteer = Boolean(getReplyableChild(owner.sessionId, row.id));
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
  const refreshApprovalStore = (db: Db, scope: MemoryScope, before: DbSample | undefined, old: CachedStore<ApprovalData> | undefined): CachedStore<ApprovalData> => {
    const store = openedDbSample(db, before, fileClock);
    if (old && sameDb(old.store, store)) return old;
    return { store, data: readApprovals(db, scope, sameStore(old?.store, store) ? old?.data : undefined) };
  };
  const refreshFacts = (owner: Owner, cache: OwnerCache, limits: Limits): void => {
    const run = cache.runs, approvals = cache.approvals;
    const runSample = run && sampleDb(run.store.file, fileClock);
    const globalSample = approvals && sampleDb(approvals.global.store.file, fileClock);
    const repoSample = approvals?.repo ? sampleDb(approvals.repo.store.file, fileClock) : undefined;
    const globalChanged = !sameDb(approvals?.global.store, globalSample);
    const repoChanged = !!approvals?.repo && !sameDb(approvals.repo.store, repoSample);
    const location = locationStamp(owner.cwd);
    const moved = cache.cwd !== owner.cwd || cache.locationStamp !== location;
    const aliasChanged = !!approvals && approvals.aliasStamp !== originLabelStamp(approvals.global.store.file);
    const missingRepoAppeared = !approvals?.repo && typeof approvals?.repoPath === 'string' && metadataStamp(approvals.repoPath) !== approvals.repoPathStamp;
    const runNow = options.clock(), data = run?.data;
    const runExpired = !data || runNow < data.readAt || runNow >= data.nextChange ||
      data.completedHours !== limits.completedHours || data.completedRows !== limits.completedRows;
    if (runExpired || !sameDb(run?.store, runSample) || globalChanged || moved || aliasChanged) {
      const { db, ledgerOwner, ledgerEmpty, ledgerCurrent } = options.resolveRunDb(owner);
      try {
        const store = openedDbSample(db, runSample, fileClock);
        if (runExpired || !sameDb(run?.store, store) || data?.grantKey !== JSON.stringify(ledgerOwner)) {
          cache.runs = { store, data: { ...readRunData(db, owner, cache, limits, ledgerOwner, ledgerEmpty), ledgerCurrent } };
        }
      } finally { closeDb(db); }
    }
    const currentRun = cache.runs!;
    const revision = childRegistryRevision(owner.sessionId);
    if (revision !== currentRun.data.childRevision) currentRun.data = refreshSteering(owner, currentRun.data, revision);

    if (globalChanged || repoChanged || moved || aliasChanged || missingRepoAppeared || !approvals?.repo && approvals?.repoPath === undefined) {
      const opened = options.openApprovalDbs(owner);
      try {
        const aliasStamp = originLabelStamp(opened.global.raw.name);
        const global = refreshApprovalStore(opened.global, 'global', globalSample, approvals?.global);
        const repo = opened.repo ? { ...refreshApprovalStore(opened.repo.db, 'repo', repoSample, approvals?.repo ?? undefined), key: opened.repo.repoKey } : null;
        let rows = approvals?.rows ?? [];
        if (!approvals || global !== approvals.global || repo?.data !== approvals.repo?.data || repo?.key !== approvals.repo?.key || aliasStamp !== approvals.aliasStamp) {
          const label = memoryOriginLabels(opened.global);
          const globalRows: SessionFeed['approvals'] = global.data.rows.map(({ uuid, category, preview, origin }) => ({
            uuid, scope: 'global', repoKey: null, ownerSessionId: null, category, preview,
            ...(origin === 'local' ? {} : { origin: label(origin) }),
          }));
          const repoRows: SessionFeed['approvals'] = repo ? repo.data.rows.map(({ uuid, category, sessionId, preview, origin }) => ({
            uuid, scope: 'repo', repoKey: repo.key, ownerSessionId: sessionId as Owner['sessionId'] | null, category, preview,
            ...(origin === 'local' ? {} : { origin: label(origin) }),
          })) : [];
          rows = [...new Map([...globalRows, ...repoRows].map(row => [JSON.stringify([row.scope, row.repoKey, row.uuid]), row])).values()];
        }
        // Commit the stamps and rows together. A failed repo read must not
        // acknowledge a global change while keeping the old global rows.
        const repoPathStamp = !repo && typeof opened.repoPath === 'string' ? metadataStamp(opened.repoPath) : undefined;
        cache.approvals = { global, repo, repoPath: opened.repoPath, repoPathStamp, aliasStamp, rows };
      } finally {
        try { closeDb(opened.global); } finally { if (opened.repo) closeDb(opened.repo.db); }
      }
    }
    cache.cwd = owner.cwd; cache.locationStamp = location;
  };
  const readNeeds = (owner: Owner, cache: OwnerCache): SessionNeeds | undefined => {
    if (!options.needs) return;
    let stamp: NeedsStamp | undefined;
    try { stamp = options.needs.stamp?.(owner.sessionId, 'decisions'); } catch { /* An unavailable stamp falls back to the real read. */ }
    const old = cache.needs;
    if (stamp && old && old.stamp.source === stamp.source && old.stamp.dataVersion === stamp.dataVersion && old.stamp.changes === stamp.changes) return old.value;
    const value = options.needs.read(owner.sessionId, 'decisions');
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
    const key = JSON.stringify([owner.sessionId, owner.name, owner.cwd, owner.terminal.address, needs?.openDecisions]);
    if (cache.notifications?.notes === notes && cache.notifications.key === key) return cache.notifications.value;
    const author = notificationAuthor(owner.name, owner.cwd);
    const value = notes.flatMap<IntentionalNotification>(note => {
      let title = note.title ?? author;
      if (note.source === 'decision') {
        const count = needs?.openDecisions;
        if (count === 0) return [];
        if (count !== undefined) title = decisionNoticeTitle(author, count);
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
      caches.clear();
    },
    async snapshot(owner, lifecycle = 'live') {
      if (disposed) throw new Error('data-source-disposed');
      const now = options.clock(); const key = JSON.stringify([owner.sessionId, owner.generation]);
      let cache = caches.get(key);
      if (!cache) { cache = { sessionId: owner.sessionId, cwd: owner.cwd, revision: 0, runPreviews: new Map() }; caches.set(key, cache); }
      if (lifecycle === 'closed') {
        if (!cache.lastSnapshot) throw new Error('No live snapshot to close');
        const { feed, ledgerCurrent, usage } = cache.lastSnapshot;
        let runs = feed.runs;
        // Child teardown can commit after the last live update.
        try { runs = projectRuns(owner, readRunDb(owner, db => {
          const limits = options.readConfig(owner).limits;
          return readRunFacts(db, owner, options.clock(), limits);
        }), cache.runPreviews).runs; }
        catch { /* A failed run read must not leave the feed live. */ }
        const ledger = cache.lastReadyLedger ?? feed.ledger;
        const closed: SessionFeed = { ...feed, runs, ledger, lifecycle, ipc: null, revision: ++cache.revision, updatedAt: now };
        if (!usageCurrent(usage)) { closed.pace = unavailablePace(); closed.monthCost = { ...UNAVAILABLE_COST }; }
        if (closed.needs?.status && ledgerCurrent?.() === false) {
          const { status: _status, ...decisions } = closed.needs;
          closed.needs = decisions;
        }
        return closed;
      }
      refreshFacts(owner, cache, options.readConfig(owner).limits);
      const facts = cache.runs!.data;
      const usage = await accountUsage(owner, cache, now);
      const errors: SessionFeed['errors'] = [];
      let live: Awaited<ReturnType<NonNullable<HostDataSourceOptions['readOwnerFacts']>>> | undefined;
      try { live = await options.readOwnerFacts?.(owner); } catch { errors.push({ source: 'placement', message: 'Observed owner placement is unavailable.' }); }
      if (disposed) throw new Error('data-source-disposed');
      // A switch can arrive while awaiting placement after the cache read.
      const currentUsage = usageCurrent(usage);
      if (!currentUsage && cache.usage === usage) cache.usage = undefined;
      const account = currentUsage ? { ...(usage.pace ?? unavailablePace()), ...(usage.pace?.labels ? { labels: { ...usage.pace.labels } } : {}) } : unavailablePace();
      // The grant can expire while awaiting usage or placement, even on a cache hit.
      const authorized = facts.ledgerCurrent?.() !== false;
      if (!authorized && cache.runs?.data === facts) cache.runs = undefined;
      const needs = readNeeds(owner, cache);
      const notifications = readNotices(owner, cache, facts.notifications, needs);
      const feed: SessionFeed = { version: 2, sessionId: owner.sessionId, generation: owner.generation, revision: ++cache.revision, updatedAt: options.clock(),
        owner: { ...owner, terminal: { ...owner.terminal } },
        placement: live?.placement ? { ...live.placement } : null, lifecycle: 'live',
        status: live?.status ? { ...live.status } : { native: null, effective: null, message: null },
        runs: facts.runs, ledger: authorized ? facts.ledger : { ready: false }, triggers: readTriggers(cache),
        pace: account, approvals: cache.approvals!.rows, notifications, ipc: live?.ipc ? { ...live.ipc } : null, errors, monthCost: { ...(currentUsage ? usage.monthCost ?? UNAVAILABLE_COST : UNAVAILABLE_COST) },
        ...(needs ? { needs: { openDecisions: needs.openDecisions, waiting: needs.waiting,
          ...(needs.decision ? { decision: { ...needs.decision } } : {}),
          ...(authorized && facts.publication ? { status: { ...facts.publication } } : {}) } } : {}) };
      // A failed Ledger read must not roll back newer notifications on close.
      if (feed.ledger.ready) cache.lastReadyLedger = feed.ledger;
      cache.lastSnapshot = { feed, ledgerCurrent: facts.ledgerCurrent, usage };
      return feed;
    },
  };
}
