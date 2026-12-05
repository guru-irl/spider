// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import type { ExtensionAPI, ExtensionContext, SessionEntry } from '@earendil-works/pi-coding-agent';
import type { Disposable, JobId, Owner } from '../contracts.js';
import { createJobMonitor, type JobMonitor, type JobMonitorOptions } from './monitor.js';
import { HerdrError } from '../client/parse.js';
import { jobNoticeIdentity } from './notices.js';
type NoticeRead<T> = { kind: 'known'; value: T } | { kind: 'unknown' };
type NoticePath = { on: { leafId: string | null }; fromOrdinal?: number };
type JobNoticeHistory = { kind: 'stock' } | { kind: 'unknown' } | {
  kind: 'windowed';
  entries<T>(query: NoticePath & { select: readonly [{ type: 'custom_message'; customType: 'spider.job_done' }] },
    consume: (entries: Iterable<SessionEntry>) => T): NoticeRead<T>;
  metadata<T>(query: NoticePath, consume: (entries: Iterable<{ id: string; ordinal: number }>) => T): NoticeRead<T>;
  ordinal(id: string): NoticeRead<number | undefined>;
};
function requireNoticeHistory<T>(read: NoticeRead<T>): T {
  if (read.kind === 'unknown') throw new Error('Session history is unavailable');
  return read.value;
}
export interface JobRegistrationPorts {
  currentOwner(ctx: ExtensionContext): Owner | null;
  noticeHistory?(manager: ExtensionContext['sessionManager']): JobNoticeHistory;
  monitorOptions(owner: Owner, ctx: ExtensionContext): Omit<JobMonitorOptions, 'notifier' | 'observedJobMessages'>;
  bind(monitor: JobMonitor | null): void;
  activationFailed?(error: unknown): void;
  jobIdsForToolResult(result: unknown): readonly JobId[];
}
function observeJobMessages(ctx: ExtensionContext, generation: Owner['generation'], noticeHistory?: JobRegistrationPorts['noticeHistory']): () => Promise<readonly JobId[]> {
  let cache: { manager: ExtensionContext['sessionManager']; sessionId: string; leaf: string | null; ids: readonly JobId[] } | undefined;
  const collect = (entries: Iterable<SessionEntry>): JobId[] => {
    const ids: JobId[] = [];
    for (const entry of entries) {
      const notice = jobNoticeIdentity(entry);
      if (notice?.generation === generation) ids.push(notice.jobId);
    }
    return ids;
  };
  return async () => {
    const manager = ctx?.sessionManager;
    const history = manager && noticeHistory?.(manager);
    const scan = () => collect(manager?.getBranch?.() ?? []);
    if (history?.kind === 'unknown') throw new Error('Session history is unavailable');
    if (!manager || typeof manager.getLeafId !== 'function' || typeof manager.getSessionId !== 'function'
        || (history?.kind !== 'windowed' && typeof manager.getEntry !== 'function')) {
      if (history?.kind === 'windowed') throw new Error('Session history is unavailable');
      cache = undefined; return scan();
    }
    const sessionId = manager.getSessionId(), leaf = manager.getLeafId();
    const previous = cache?.manager === manager && cache.sessionId === sessionId ? cache : undefined;
    if (history?.kind === 'windowed') {
      if (leaf !== null && typeof leaf !== 'string') throw new Error('Session history is unavailable');
      if (previous?.leaf === leaf) return previous.ids;
      const path = { on: { leafId: leaf } };
      let suffix: { fromOrdinal: number; prefix: readonly JobId[] } | undefined;
      const previousLeaf = previous?.leaf;
      if (previous && previousLeaf != null && leaf !== null) {
        const ordinal = requireNoticeHistory(history.ordinal(previousLeaf));
        if (ordinal !== undefined) {
          // A path may include forward parent references, so its descendants
          // can have earlier physical ordinals than the cached leaf.
          const canExtend = requireNoticeHistory(history.metadata(path, entries => {
            let seen = false, ascending = true;
            for (const entry of entries) {
              if (entry.id === previousLeaf) {
                seen = true;
                if (ordinal === 0) return true; // No descendant can have an earlier physical ordinal.
              } else if (seen && entry.ordinal <= ordinal) ascending = false;
            }
            return seen && ascending;
          }));
          if (canExtend) suffix = { fromOrdinal: ordinal + 1, prefix: previous.ids };
        }
      }
      const added = requireNoticeHistory(history.entries({ ...path, fromOrdinal: suffix?.fromOrdinal,
        select: [{ type: 'custom_message', customType: 'spider.job_done' }] }, collect));
      const ids = suffix ? added.length ? [...suffix.prefix, ...added] : suffix.prefix : added;
      cache = { manager, sessionId, leaf, ids }; return ids;
    }
    if (previous) {
      if (leaf === previous.leaf) return previous.ids;
      const appended: JobId[] = [];
      let cursor: string | null | undefined = leaf;
      while (cursor && cursor !== previous.leaf) {
        const entry = manager.getEntry(cursor);
        if (!entry) { cursor = undefined; break; }
        const notice = jobNoticeIdentity(entry);
        if (notice?.generation === generation) appended.push(notice.jobId);
        cursor = entry.parentId;
      }
      if (cursor === previous.leaf) {
        const ids = appended.length ? [...previous.ids, ...appended.reverse()] : previous.ids;
        cache = { manager, sessionId, leaf, ids }; return ids;
      }
    }
    const ids = scan();
    cache = { manager, sessionId, leaf, ids }; return ids;
  };
}
export function registerHerdrJobs(pi: ExtensionAPI, ports: JobRegistrationPorts): Disposable {
  let monitor: JobMonitor | null = null;
  let ownerGeneration: Owner['generation'] | null = null;
  let activation = 0;
  let disposed = false;
  async function stop(reason: 'reload' | 'quit'): Promise<void> {
    const previous = monitor; monitor = null; ownerGeneration = null; activation++; ports.bind(null);
    await previous?.shutdown(reason);
  }
  const subscriptions = [
    pi.on('session_start', async (event, ctx) => {
      if (disposed) return;
      const stopping = stop(event?.reason === 'reload' ? 'reload' : 'quit'), generation = activation;
      await stopping;
      if (disposed || generation !== activation) return;
      const owner = ports.currentOwner(ctx);
      if (!owner) return;
      const options = ports.monitorOptions(owner, ctx);
      const next = createJobMonitor({ ...options,
        observedJobMessages: observeJobMessages(ctx, owner.generation, ports.noticeHistory),
        notifier: notice => {
          if (disposed || generation !== activation) throw new HerdrError('activation-ended', 'Notice remains uncertain after its owning activation ended');
          // A busy agent reads follow-ups only after all its work ends, so it would keep waiting on a finished job.
          // Steering arrives when the current step ends. From pi 1.2 on it cancels no tool calls.
          pi.sendMessage(notice, { triggerTurn: true, deliverAs: 'steer' });
        },
      });
      try {
        await next.activate(owner);
        if (disposed || generation !== activation) { await next.shutdown('reload'); return; }
        monitor = next; ownerGeneration = owner.generation; ports.bind(next);
      }
      catch (error) {
        const current = !disposed && generation === activation;
        if (current) ports.activationFailed?.(error);
        try { await next.shutdown('reload'); }
        finally { if (current) options.reportError?.(error); }
      }
    }),
    pi.on('session_shutdown', async event => { await stop(event?.reason === 'reload' ? 'reload' : 'quit'); }),
    pi.on('tool_execution_end', async event => {
      const current = monitor; if (!current) return;
      for (const id of ports.jobIdsForToolResult(event?.result)) await current.toolReturned(id);
    }),
    pi.on('message_end', async event => {
      const current = monitor, notice = jobNoticeIdentity(event?.message); if (!current || !notice || notice.generation !== ownerGeneration) return;
      try { await current.consumeNotice(notice.jobId); }
      catch (error) { if (!(error instanceof HerdrError && error.code === 'job-not-owned')) throw error; }
    }),
  ];
  return { dispose: async () => { if (disposed) return; disposed = true; for (const unsubscribe of subscriptions) unsubscribe(); await stop('quit'); } };
}
