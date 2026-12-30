// SPDX-License-Identifier: MIT
import { expect, it, vi } from 'vitest';
import { createJobStore } from '../jobs/store.js';
import { cleanup, finish, monitorFixture, on, program } from './herdr-monitor-fixture.js';

vi.mock('node:timers/promises', async importOriginal => ({
  ...await importOriginal<typeof import('node:timers/promises')>(),
  setTimeout: (ms: number, value: unknown, { signal }: { signal?: AbortSignal } = {}) => new Promise((resolve, reject) => {
    const abort = () => { clearTimeout(timer); reject(signal?.reason); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', abort); resolve(value); }, ms);
    if (signal?.aborted) abort(); else signal?.addEventListener('abort', abort, { once: true });
  }),
}));

it('closes a replaced terminal with no receipt as unknown once', async () => {
  vi.useFakeTimers({ now: 1_000_000, toFake: ['Date', 'setTimeout', 'clearTimeout', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval'] });
  cleanup(() => vi.useRealTimers());
  const h = await monitorFixture(); h.options.clock = Date.now;
  h.options.outputCollector.collect = async () => ({ complete: false, summary: 'partial', receipt: null });
  const jobs = h.monitor(), handle = await jobs.start(program, h.owner, on, { background: true });
  await jobs.detach(handle.id);
  h.emit({ type: 'restarted', terminal: handle.address, seq: 2, data: { ...h.terminals.get(handle.address)!, state: 'live' } });
  await jobs.reconcile();
  const store = createJobStore(h.f.root, h.owner.sessionId);
  expect((await store.read()).jobs[0]).toMatchObject({ uncertain: true, phase: { kind: 'disconnected' } });
  await vi.advanceTimersByTimeAsync(59_999);
  expect(h.notices).toEqual([]);
  await vi.advanceTimersByTimeAsync(1); await jobs.reconcile();
  expect((await store.read()).jobs[0]).toMatchObject({ outputLost: true, phase: { kind: 'finished', result: { reason: 'unknown', exitCode: null } } });
  expect(h.notices.map(n => n.details)).toEqual([expect.objectContaining({ jobId: handle.id, reason: 'unknown', exitCode: null, complete: false })]);
  expect(h.notices[0].content).not.toMatch(/did not (?:run|start)/i);
  await jobs.reconcile();
  expect(h.notices).toHaveLength(1); expect(h.kills).toEqual([]);
});

it('retains a verified receipt that appears after replacement', async () => {
  vi.useFakeTimers({ now: 1_000_000, toFake: ['Date', 'setTimeout', 'clearTimeout', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval'] });
  cleanup(() => vi.useRealTimers());
  const h = await monitorFixture(); h.options.clock = Date.now;
  let available = false;
  h.options.outputCollector.collect = async job => available
    ? { complete: true, summary: 'finished', receipt: { jobId: job.id, nonce: 'nonce', finish } }
    : { complete: false, summary: '', receipt: null };
  const jobs = h.monitor(), handle = await jobs.start(program, h.owner, on, { background: true });
  await jobs.detach(handle.id);
  h.emit({ type: 'restarted', terminal: handle.address, seq: 2, data: { ...h.terminals.get(handle.address)!, state: 'live' } });
  await jobs.reconcile(); await vi.advanceTimersByTimeAsync(30_000);
  available = true; await vi.advanceTimersByTimeAsync(5000); await jobs.reconcile();
  expect(h.notices.map(n => n.details)).toEqual([expect.objectContaining({ jobId: handle.id, reason: 'exited', exitCode: 23, complete: true })]);
  expect(h.kills).toEqual([]);
});

it('keeps replacement evidence when the monitor reloads', async () => {
  vi.useFakeTimers({ now: 1_000_000, toFake: ['Date', 'setTimeout', 'clearTimeout', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval'] });
  cleanup(() => vi.useRealTimers());
  const h = await monitorFixture(); h.options.clock = Date.now;
  h.options.outputCollector.collect = async () => ({ complete: false, summary: '', receipt: null });
  const first = h.monitor(), handle = await first.start(program, h.owner, on, { background: true });
  await first.detach(handle.id);
  h.emit({ type: 'restarted', terminal: handle.address, seq: 2, data: { ...h.terminals.get(handle.address)!, state: 'live' } });
  await first.reconcile(); await first.shutdown('reload');
  const resumed = h.monitor(); await resumed.activate(h.owner);
  await vi.advanceTimersByTimeAsync(60_000); await resumed.reconcile();
  expect(h.notices.map(n => n.details)).toEqual([expect.objectContaining({ jobId: handle.id, reason: 'unknown', exitCode: null, complete: false })]);
  expect(h.kills).toEqual([]);
});

it('never removes a replacement shell after receipt and monitor reload', async () => {
  vi.useFakeTimers({ now: 1_000_000, toFake: ['Date', 'setTimeout', 'clearTimeout', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval'] });
  cleanup(() => vi.useRealTimers());
  const h = await monitorFixture(); h.options.clock = Date.now;
  let available = false;
  h.options.outputCollector.collect = async job => available
    ? { complete: true, summary: 'finished', receipt: { jobId: job.id, nonce: 'nonce', finish } }
    : { complete: false, summary: '', receipt: null };
  const first = h.monitor(), handle = await first.start(program, h.owner, on, { background: true });
  await first.detach(handle.id);
  h.emit({ type: 'restarted', terminal: handle.address, seq: 2, data: { ...h.terminals.get(handle.address)!, state: 'live' } });
  await first.reconcile(); available = true;
  await vi.advanceTimersByTimeAsync(5000); await first.reconcile();
  expect(h.notices).toHaveLength(1);
  await first.consumeNotice(handle.id); await first.shutdown('reload');
  Object.assign(h.terminals.get(handle.address)!, { state: 'finished', exitCode: 0 });
  const resumed = h.monitor(); await resumed.activate(h.owner); await resumed.finishCleanup();
  expect(h.terminals.has(handle.address)).toBe(true);
  expect(h.kills).toEqual([]);
});

it('does not close a loss event alone as a proven replacement', async () => {
  vi.useFakeTimers({ now: 1_000_000, toFake: ['Date', 'setTimeout', 'clearTimeout', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval'] });
  cleanup(() => vi.useRealTimers());
  const h = await monitorFixture(); h.options.clock = Date.now;
  h.options.outputCollector.collect = async () => ({ complete: false, summary: '', receipt: null });
  const jobs = h.monitor(), handle = await jobs.start(program, h.owner, on, { background: true });
  await jobs.detach(handle.id);
  h.emit({ type: 'lost', terminal: handle.address, seq: 2, data: { exitCode: null, signal: null, reason: 'unknown', finishedAt: null } });
  await jobs.reconcile(); await vi.advanceTimersByTimeAsync(60_001); await jobs.reconcile();
  expect(h.notices).toEqual([]);
  expect((await createJobStore(h.f.root, h.owner.sessionId).read()).jobs[0]).toMatchObject({ phase: { kind: 'disconnected' }, uncertain: true });
});
