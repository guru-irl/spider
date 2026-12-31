// SPDX-License-Identifier: MIT
import { expect, it, vi } from 'vitest';
import { createJobStore } from '../jobs/store.js';
import { cleanup, monitorFixture, on, program } from './herdr-monitor-fixture.js';

vi.mock('node:timers/promises', async importOriginal => ({
  ...await importOriginal<typeof import('node:timers/promises')>(),
  setTimeout: (ms: number, value: unknown, { signal }: { signal?: AbortSignal } = {}) => new Promise((resolve, reject) => {
    const abort = () => { clearTimeout(timer); reject(signal?.reason); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', abort); resolve(value); }, ms);
    if (signal?.aborted) abort(); else signal?.addEventListener('abort', abort, { once: true });
  }),
}));

it('does not close an uncertain terminal that returns after a temporary absence', async () => {
  vi.useFakeTimers({ now: 1_000_000, toFake: ['Date', 'setTimeout', 'clearTimeout', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval'] });
  cleanup(() => vi.useRealTimers());
  const h = await monitorFixture(); h.options.clock = Date.now;
  h.options.outputCollector.collect = async () => ({ complete: false, summary: '', receipt: null });
  const jobs = h.monitor(), handle = await jobs.start(program, h.owner, on, { background: true });
  await jobs.detach(handle.id);
  h.emit({ type: 'lost', terminal: handle.address, seq: 2, data: { exitCode: null, signal: null, reason: 'unknown', finishedAt: null } });
  await jobs.reconcile();
  const terminal = h.terminals.get(handle.address)!;
  h.terminals.delete(handle.address); await jobs.reconcile();
  h.terminals.set(handle.address, terminal); await jobs.reconcile();
  await vi.advanceTimersByTimeAsync(60_001); await jobs.reconcile();
  expect(h.notices).toEqual([]);
  expect((await createJobStore(h.f.root, h.owner.sessionId).read()).jobs[0]).toMatchObject({ phase: { kind: 'disconnected' } });
});

it('never removes a replacement after a completed job and monitor reload', async () => {
  vi.useFakeTimers({ now: 1_000_000, toFake: ['Date', 'setTimeout', 'clearTimeout', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval'] });
  cleanup(() => vi.useRealTimers());
  const h = await monitorFixture(); h.options.clock = Date.now; h.early();
  const first = h.monitor(), handle = await first.start(program, h.owner, on, { background: true });
  await handle.finished; await first.detach(handle.id); await first.consumeNotice(handle.id);
  Object.assign(h.terminals.get(handle.address)!, { state: 'live', exitCode: null });
  h.emit({ type: 'restarted', terminal: handle.address, seq: 3, data: h.terminals.get(handle.address)! });
  await first.reconcile(); await first.shutdown('reload');
  Object.assign(h.terminals.get(handle.address)!, { state: 'finished', exitCode: 0 });
  const resumed = h.monitor(); await resumed.activate(h.owner); await resumed.finishCleanup();
  expect(h.terminals.has(handle.address)).toBe(true);
  expect(h.kills).toEqual([]);
});
