import { isMainThread } from 'node:worker_threads';
import { DashboardQueryError, type DashboardQueryContext } from './dashboard-contract.js';
import { openDashboardReader } from './dashboard-reader.js';
import { billingPeriod, computePace } from './billing-pace.js';
import { createTerminalObserver, terminalBinding, terminalHistory, type TerminalBinding } from './terminal-binding.js';
import { PanelCreditRange } from './panel-credits.js';
import { scopeFor } from './query-session.js';
import { formatCompact } from './web/format.js';
import { DAY_MS } from './dashboard-selection.js';
import type { WorkerPanelUsage } from './protocol.js';

export type PanelUsageReader = {
  read(now: number, sessionId: string, budget: number | undefined, calibrationMode: 'auto' | 'off'): WorkerPanelUsage | null;
  close(): void;
};

type Scope = Pick<ReturnType<typeof scopeFor>, 'ownerId' | 'bindings'>;
const MAX_IDENTITY_BYTES = 512 * 1024;

/** Each request reads current counters and new calls in a fresh snapshot.
 * Historical credit corrections are refreshed by the bounded range caches. */
export function createPanelUsageReader(file: string, observer: ReturnType<typeof createTerminalObserver> = createTerminalObserver()): PanelUsageReader {
  let bindingKey: string | undefined;
  let reader: ReturnType<typeof openDashboardReader>;
  let identity: { revision: string; sessionId: string; scope?: Scope | null } | undefined;
  let sessionMonth = new PanelCreditRange(), accountMonth = new PanelCreditRange(), accountWeek = new PanelCreditRange();
  function dropCache(): void {
    identity = undefined;
    sessionMonth = new PanelCreditRange(); accountMonth = new PanelCreditRange(); accountWeek = new PanelCreditRange();
  }
  let idle: ReturnType<typeof setTimeout> | undefined;
  let now = 0, calibrationMode: 'auto' | 'off' = 'auto';
  function close(): void {
    clearTimeout(idle); idle = undefined;
    const previous = reader; reader = undefined; bindingKey = undefined; dropCache();
    previous?.close();
  }
  function snapshot<T>(at: number, mode: 'auto' | 'off', query: (ctx: DashboardQueryContext, binding: TerminalBinding) => T): T | null {
    if (isMainThread) throw new Error('usage-panel-query-requires-worker');
    now = at; calibrationMode = mode;
    try {
      for (;;) {
        reader ??= openDashboardReader(file, { instanceId: 'herdr-panel', serverBuild: 'worker', now: () => now, calibrationMode: () => calibrationMode });
        if (!reader) return null;
        const value = reader.snapshot(ctx => {
          const binding = terminalBinding(ctx.db, now);
          const key = binding.kind === 'legacy' ? binding.revision : binding.key;
          if (bindingKey !== undefined && bindingKey !== key) return undefined;
          bindingKey = key;
          return { result: query(ctx, binding) };
        });
        if (value) return value.result;
        close();
      }
    } catch { close(); return null; }
  }
  return {
    close,
    read(at, sessionId, budget, mode) {
      const value = snapshot(at, mode, (source, binding) => {
        const { terminalEpoch, budgetBound } = observer.observe(binding);
        const ctx = binding.kind === 'legacy' ? source : { ...source, calibrationMode: 'off' as const };
        const period = billingPeriod(now, binding.latest);
        const fallback = binding.kind === 'legacy' || binding.kind === 'local';
        if (!budgetBound) budget = undefined;
        if (identity?.sessionId !== sessionId) sessionMonth = new PanelCreditRange();
        if (identity?.revision !== ctx.revision || identity.sessionId !== sessionId) identity = { revision: ctx.revision, sessionId };
        const owner = identity;
        const value = sessionMonth.read(ctx, { start: period.start, end: now }, period.start, { id: sessionId, scope: () => {
          if (owner.scope !== undefined) return owner.scope;
          try {
            const { ownerId, bindings } = scopeFor(ctx, sessionId);
            const scope = { ownerId, bindings };
            if (2 * (bindings.sessions.length + bindings.runs.length) <= MAX_IDENTITY_BYTES) owner.scope = scope;
            return scope;
          } catch (error) {
            // A brand-new session has no ledger identity yet.
            if (!(error instanceof DashboardQueryError) || error.code !== 'not-found') throw error;
            return owner.scope = null;
          }
        } });
        const credits = value.calls ? value.credits : 0;
        // Never search another login or reset for an allowance or rate.
        const snapshots = terminalHistory(ctx.db, binding, now, period.start);
        const counterPace = computePace({ now, snapshots, budget, correctedMonth: null, correctedWindow: null });
        // Counter-backed pace does not consume either corrected total. A missing
        // rate alone needs only the trailing window, not a second month pass.
        const correctedMonth = fallback && counterPace.used === null ? accountMonth.read(ctx, { start: period.start, end: now }, period.start).credits : null;
        const correctedWindow = fallback && counterPace.ratePerDay === null
          ? accountWeek.read(ctx, { start: Math.max(period.start, now - 7 * DAY_MS), end: now }, period.start).credits : null;
        return { terminalEpoch, monthCost: { credits, label: formatCompact(credits !== null && Number.isFinite(credits) ? credits : null) },
          pace: counterPace.used !== null && counterPace.ratePerDay !== null ? counterPace
            : computePace({ now, snapshots, budget, correctedMonth, correctedWindow }), updatedAt: snapshots.at(-1)?.ts ?? null };
      });
      if (value) {
        clearTimeout(idle);
        idle = setTimeout(() => { dropCache(); idle = undefined; }, 60000);
        idle.unref?.();
      }
      return value;
    },
  };
}
