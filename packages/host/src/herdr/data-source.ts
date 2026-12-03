// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import type { Db, RunEvent } from '@spider/db-core';
import { RunStore, type RunRow } from '../../../subagents/src/run-store.js';
import { getChild } from '../../../subagents/src/coordinators.js';
import { listTodos } from '../../../todo/src/store.js';
import { listPendingWithOrigin, memoryOriginLabels } from '../pending-memory.js';
import { scrubSecrets } from '@spider/memory';
import type { Owner, SessionDataSource, SessionFeed, SessionNeeds, HerdrConfig, PaceSummary } from '../../../herdr/src/contracts.js';
import type { SessionScheduler } from '../loop/index.js';
import { computePace } from '../usage/billing-pace.js';
import { PANEL_USAGE_INTERVAL_MS, type PanelUsage } from '../usage/protocol.js';
import { formatCompact, formatExact, formatMonthTitle, formatLocalTime } from '../usage/web/format.js';
import type { IntentionalNotification, PaceLabels, SessionMonthCost } from '../../../herdr/src/contracts.js';
import { decisionNoticeTitle } from '../decisions/notifications';
import { readNotifications, type StoredNotification } from '../notifications/store.js';
export interface HostDataSourceOptions {
  /** Each opener transfers a fresh handle; the adapter closes it after its read. */
  resolveRunDb(owner: Owner): { db: Db; dbPath: string };
  openApprovalDbs(owner: Owner): { global: Db; repo: { db: Db; repoKey: string } | null };
  runEvents: { on(listener: (event: RunEvent) => void): () => void };
  scheduler: Pick<SessionScheduler, 'listTriggers' | 'subscribe'>;
  needs?: {
    read(sessionId: Owner['sessionId']): SessionNeeds | undefined;
    subscribe(listener: () => void): () => void;
  };
  readUsage(now: number, owner: Owner): Promise<PanelUsage | (Omit<Parameters<typeof computePace>[0], 'now'> & { updatedAt: number | null; monthCost?: SessionMonthCost })>;
  readConfig(owner: Owner): Pick<HerdrConfig, 'limits'> & Partial<Pick<HerdrConfig, 'globalRoot'>>;
  /** Validated core labels and read-only layout facts, never configured space guesses. */
  readOwnerFacts?(owner: Owner): Promise<Pick<SessionFeed, 'placement' | 'status' | 'ipc'>>;
  clock(): number;
}
const preview = (text: string, limit = 180): string => scrubSecrets(text).text.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').slice(0, limit);
interface RunFacts { rows: RunRow[]; total: number; truncated: boolean }
interface OwnedFacts { runs: RunFacts; todos: SessionFeed['todos']['rows']; approvals: SessionFeed['approvals']; notifications: StoredNotification[] }
function feedRuns(owner: Owner, facts: RunFacts): SessionFeed['runs'] {
  const rows = facts.rows.map((row): SessionFeed['runs']['rows'][number] => ({
    id: row.id as SessionFeed['runs']['rows'][number]['id'], ownerSessionId: owner.sessionId,
    name: row.name === null ? null : preview(row.name), status: row.status, childMode: row.child_mode ?? 'print',
    canSteer: row.status === 'running' && row.child_mode === 'rpc' && Boolean(getChild(owner.sessionId, row.id)?.steer),
    startedAt: row.started_at, finishedAt: row.ended_at, viewer: null, result: row.result === null ? null : preview(row.result, 2000),
  }));
  return { rows, total: facts.total, truncated: facts.truncated };
}
interface UsageCache { at: number; period?: ReturnType<typeof computePace>['period']; valueAt?: number; pending: boolean; publishedPending?: boolean; pace?: PaceSummary; monthCost?: SessionMonthCost }
interface OwnerCache { sessionId: string; readAt: number; dirty: boolean; revision: number; facts: OwnedFacts | null; lastSnapshot?: SessionFeed; usage?: UsageCache }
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
    let changed = shared;
    for (const cache of caches.values()) {
      if (cache.sessionId === event.sessionId || shared) { cache.dirty = true; changed = true; }
    }
    if (changed) notify();
  });
  const removeScheduler = options.scheduler.subscribe(notify);
  const removeNeeds = options.needs?.subscribe(notify);
  const timer = setInterval(() => { for (const cache of caches.values()) cache.dirty = true; notify(); }, 2000);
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
  const readRunFacts = (db: Db, owner: Owner): RunFacts => {
    const limits = options.readConfig(owner).limits;
    const cutoff = options.clock() - limits.completedHours * 3600000;
    const retained = "session_id = ? AND status IN ('done', 'failed', 'cancelled') AND ended_at >= ?";
    const active = new RunStore(db).listActive(owner.sessionId);
    const completed = db.prepare(`SELECT * FROM runs WHERE ${retained} ORDER BY ended_at DESC, id LIMIT ?`).all(owner.sessionId, cutoff, limits.completedRows) as RunRow[];
    const count = db.prepare(`SELECT COUNT(*) AS total FROM runs WHERE ${retained}`).get(owner.sessionId, cutoff) as { total: number };
    return { rows: [...active, ...completed], total: active.length + count.total, truncated: count.total > completed.length };
  };
  const readFacts = (owner: Owner): OwnedFacts => {
    const facts = readRunDb(owner, db => ({
      runs: readRunFacts(db, owner),
      todos: listTodos(db, owner.sessionId).map(todo => ({ ...todo, text: preview(todo.text, 2000), sessionId: owner.sessionId })),
      notifications: readNotifications(db, owner.sessionId, options.clock()),
    }));
    const handles = options.openApprovalDbs(owner);
    let approvals: SessionFeed['approvals'];
    try {
      const label = memoryOriginLabels(handles.global);
      approvals = listPendingWithOrigin(handles.global, 'global', label).map(({ uuid, category, content, origin }) => ({ uuid, scope: 'global', repoKey: null, ownerSessionId: null, category, preview: preview(content), ...(origin && { origin }) }));
      const repo = handles.repo;
      if (repo) approvals.push(...listPendingWithOrigin(repo.db, 'repo', label).map(({ uuid, sessionId, category, content, origin }) => ({ uuid, scope: 'repo' as const, repoKey: repo.repoKey, ownerSessionId: sessionId as Owner['sessionId'] | null, category, preview: preview(content), ...(origin && { origin }) })));
    } finally { handles.global.close(); handles.repo?.db.close(); }
    approvals = [...new Map(approvals.map(row => [JSON.stringify([row.scope, row.repoKey, row.uuid]), row])).values()];
    return { ...facts, approvals };
  };
  return {
    subscribe(listener) { if (disposed) return () => {}; listeners.add(listener); return () => { listeners.delete(listener); }; },
    dispose() { if (disposed) return; disposed = true; clearInterval(timer); removeEvents(); removeScheduler(); removeNeeds?.(); listeners.clear(); caches.clear(); },
    async snapshot(owner, lifecycle = 'live') {
      if (disposed) throw new Error('data-source-disposed');
      const now = options.clock(); const key = JSON.stringify([owner.sessionId, owner.generation]);
      let cache = caches.get(key);
      if (!cache) { cache = { sessionId: owner.sessionId, readAt: now, dirty: true, revision: 0, facts: null }; caches.set(key, cache); }
      if (lifecycle === 'closed') {
        if (!cache.lastSnapshot) throw new Error('No live snapshot to close');
        let runs = cache.lastSnapshot.runs;
        // Child teardown can commit after the last live update.
        try { runs = feedRuns(owner, readRunDb(owner, db => readRunFacts(db, owner))); }
        catch { /* A failed run read must not leave the feed live. */ }
        return { ...cache.lastSnapshot, runs, lifecycle, ipc: null, revision: ++cache.revision, updatedAt: now };
      }
      if (cache.dirty || now - cache.readAt >= 2000 || !cache.facts) { cache.facts = readFacts(owner); cache.readAt = now; cache.dirty = false; }
      const facts = cache.facts;
      const runs = feedRuns(owner, facts.runs);
      const usage = await accountUsage(owner, cache, now);
      const account = { ...(usage.pace ?? unavailablePace()) };
      const errors: SessionFeed['errors'] = [];
      let live: Awaited<ReturnType<NonNullable<HostDataSourceOptions['readOwnerFacts']>>> | undefined;
      try { live = await options.readOwnerFacts?.(owner); } catch { errors.push({ source: 'placement', message: 'Observed owner placement is unavailable.' }); }
      if (disposed) throw new Error('data-source-disposed');
      const needs = options.needs?.read(owner.sessionId);
      const notifications = facts.notifications.flatMap<IntentionalNotification>(note => {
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
      const feed: SessionFeed = { version: 1, sessionId: owner.sessionId, generation: owner.generation, revision: ++cache.revision, updatedAt: options.clock(), owner,
        placement: live?.placement ?? null, lifecycle: 'live', status: live?.status ?? { native: null, effective: null, message: null },
        runs, todos: { rows: facts.todos.map(row => ({ ...row })), total: facts.todos.length, truncated: false },
        triggers: options.scheduler.listTriggers().map(trigger => ({ name: trigger.name, kind: trigger.kind === 'once' ? 'schedule' : 'loop', nextAt: trigger.nextAt, tz: trigger.tz, state: trigger.state, prompt: preview(trigger.prompt, 80) })),
        pace: account, approvals: facts.approvals.map(row => ({ ...row })), notifications, ipc: live?.ipc ?? null, errors, monthCost: { ...(usage.monthCost ?? UNAVAILABLE_COST) },
        ...(needs ? { needs } : {}) };
      cache.lastSnapshot = feed; return feed;
    },
  };
}
