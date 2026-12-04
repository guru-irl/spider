// SPDX-License-Identifier: MIT
import { expect, it, vi } from 'vitest';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { RunId, TerminalAddress } from '../contracts.js';
import { createCleanupSweep } from '../jobs/cleanup.js';
import { createJobMonitor } from '../jobs/monitor.js';
import { createJobStore } from '../jobs/store.js';
import { cleanup, deferred, finish, jobId, monitorFixture, on } from './herdr-monitor-fixture.js';

vi.mock('node:child_process', async importOriginal => ({
  ...await importOriginal<typeof import('node:child_process')>(),
  // Reconciliation needs a stable identity for this live writer, not a real ps process.
  execFile: Object.assign(() => { throw new Error('Unexpected subprocess'); }, {
    [promisify.custom]: async (file: string, args: string[]) => {
      expect([file, ...args]).toEqual(['ps', '-p', String(process.pid), '-o', 'stat=', '-o', 'lstart=']);
      return { stdout: 'S Thu Jan  1 00:00:00 2026\n', stderr: '' };
    },
  }),
}));

vi.mock('node:timers/promises', async importOriginal => ({
  ...await importOriginal<typeof import('node:timers/promises')>(),
  // Route the monitor's Promise backoff through the same fake clock as the deadline.
  setTimeout: (ms: number, value: unknown, { signal }: { signal?: AbortSignal } = {}) => new Promise((resolve, reject) => {
    const abort = () => { clearTimeout(timer); reject(signal?.reason); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', abort); resolve(value); }, ms);
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort, { once: true });
  }),
}));

const now = Date.UTC(2026, 0, 1);
const budget = 60_000;
const id = jobId('job-one');
const childRun = 'run-one' as RunId;
const missingOutput = { complete: false, summary: 'Partial output', receipt: null };

async function fixture() {
  cleanup(() => vi.useRealTimers());
  vi.useFakeTimers({ now, toFake: ['Date', 'setTimeout', 'clearTimeout', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval'] });
  const h = await monitorFixture(), reads: number[] = [];
  const get = h.hc.get;
  let terminalReads = 0;
  h.hc.get = address => { terminalReads++; return get(address); };
  h.options.clock = Date.now;
  h.options.outputCollector.collect = async () => { reads.push(Date.now() - now); return missingOutput; };
  return { ...h, reads, terminalReads: () => terminalReads };
}

async function saveJob(h: Awaited<ReturnType<typeof fixture>>, updatedAt: number, runId?: RunId, { hasNativeFinish = true, ended = true } = {}) {
  const store = createJobStore(h.f.root, h.owner.sessionId, runId);
  const journal = await store.read();
  if (runId) journal.child = { id: runId, pid: process.pid, startIdentity: 'exited-writer', ended };
  journal.jobs.push({ version: 1, id, ...(runId ? { runId } : {}), owner: h.owner, machine: on, kind: 'exec',
    phase: { kind: 'disconnected', address: `${on}/t1` as TerminalAddress, lastSeq: 0 }, viewer: null,
    remoteDirectory: '/fixture/program', localDirectory: join(store.directory, 'logs', id), detached: false,
    noticeMode: 'async', notice: 'pending', nonce: 'nonce', releaseDeadlineAt: updatedAt,
    originalFinish: hasNativeFinish ? { ...finish, finishedAt: updatedAt } : null, output: null, callerOwned: false, uncertain: false,
    evidenceConflict: false, noticeDelivered: false, settledMarked: false, terminalExpired: true, updatedAt });
  await store.write(journal);
  return store;
}

const unknownExit = { kind: 'finished', result: { exitCode: null, signal: null, reason: 'unknown' } };

it.each([true, false])('stops collecting at the budget for an expired terminal (native finish: %s)', async hasNativeFinish => {
  const h = await fixture(), store = await saveJob(h, now, childRun, { hasNativeFinish });
  // An adopted monitor has no periodic tick. Explicit reconciles control the ordering.
  const monitor = h.monitor({ adoptedRunId: childRun });
  await monitor.activate(h.owner);
  expect(h.reads).toEqual([0]);
  if (!hasNativeFinish) {
    const probing = deferred(), missing = deferred(), get = h.hc.get;
    cleanup(() => missing.resolve());
    h.hc.get = async address => { probing.resolve(); await missing.promise; return get(address); };
    const refresh = monitor.reconcile();
    // While an absence check is in flight, it must not erase the previous absence.
    await Promise.race([probing.promise, refresh]);
    await vi.advanceTimersByTimeAsync(100);
    missing.resolve();
    await refresh;
  }
  await vi.advanceTimersByTimeAsync(budget - 1 - (Date.now() - now));
  expect(h.reads.length).toBeGreaterThan(1);
  expect((await store.read()).jobs[0].phase.kind).toBe('disconnected');
  await vi.advanceTimersByTimeAsync(2);
  await monitor.reconcile();
  expect.soft((await store.read()).jobs[0]).toMatchObject({ phase: unknownExit, output: { complete: false } });
  await vi.advanceTimersByTimeAsync(5000);
  await monitor.reconcile();
  expect(h.reads.filter(at => at >= budget)).toEqual([]);
});

it.each([
  { journal: 'old session', runId: undefined, age: 25 * 86_400_000, ended: true, notices: 0 },
  { journal: 'old child', runId: childRun, age: 25 * 86_400_000, ended: true, notices: 0 },
  { journal: 'old crashed child', runId: childRun, age: 25 * 86_400_000, ended: false, notices: 0 },
  { journal: 'recent child', runId: childRun, age: 300_000, ended: true, notices: 1 },
])('retires a saved $journal journal without reading its remote job', async ({ runId, age, ended, notices }) => {
  const h = await fixture(), store = await saveJob(h, now - age, runId, { ended });
  const monitor = h.monitor({ closeAgentConsoles: async () => {} });
  await monitor.activate(h.owner);
  await monitor.reconcile(runId ? { runId } : undefined);
  expect.soft(h.reads).toEqual([]);
  expect.soft(h.terminalReads()).toBe(0);
  const saved = await store.read();
  expect.soft(saved.jobs[0]).toMatchObject({ phase: unknownExit, output: { complete: false } });
  if (runId) expect.soft(saved.child).toMatchObject({ settled: true });
  expect(h.notices).toHaveLength(notices);
  await monitor.shutdown('reload');

  const reloaded = h.monitor({ closeAgentConsoles: async () => {} });
  await reloaded.activate({ ...h.owner, generation: 'reloaded' as typeof h.owner.generation });
  await reloaded.reconcile(runId ? { runId } : undefined);
  expect(h.reads).toEqual([]);
  expect(h.terminalReads()).toBe(0);
  expect(h.notices).toHaveLength(notices);
});

it('submits one notice for a recent lost job even if the session reloads before saving the notice', async () => {
  const h = await fixture(), sessionFile = join(h.f.root, 'session.jsonl');
  h.owner.sessionFile = sessionFile;
  await writeFile(sessionFile, JSON.stringify({ type: 'session', id: h.owner.sessionId }) + '\n', { flag: 'wx' });
  const store = await saveJob(h, now - 300_000);
  const monitor = h.monitor();
  await monitor.activate(h.owner);
  await monitor.reconcile();
  expect(h.notices.map(notice => notice.details)).toEqual([expect.objectContaining({ jobId: id, exitCode: null, reason: 'unknown', signal: null, complete: false })]);
  expect((await store.read()).jobs[0].notice).toBe('submitted');
  await monitor.shutdown('reload');

  const sweep = createCleanupSweep(Date.now, error => { h.errors.push(error); });
  cleanup(() => sweep.dispose());
  const reloaded = createJobMonitor(h.options, sweep);
  cleanup(() => reloaded.shutdown('reload'));
  await reloaded.activate({ ...h.owner, generation: 'reloaded' as typeof h.owner.generation });
  // Wait for any saved-notice recovery the reload queued, without simulating a saved message.
  await sweep.flush([`${h.owner.sessionId}/notices`]);
  await reloaded.reconcile();
  expect(h.notices).toHaveLength(1);
  expect(h.errors).toEqual([]);
});

it('backs off after receipt misses and completes with output when the receipt appears in budget', async () => {
  const h = await fixture();
  const store = await saveJob(h, now - 20_000, childRun);
  const receiptFinish = { ...finish, finishedAt: now - 20_000 };
  h.options.outputCollector.collect = async job => {
    h.reads.push(Date.now() - now);
    if (h.reads.length < 3) return missingOutput;
    return { complete: true, summary: 'Final output', receipt: { jobId: job.id, nonce: 'nonce', finish: receiptFinish } };
  };
  const monitor = h.monitor({ adoptedRunId: childRun });
  await monitor.activate(h.owner);
  await vi.advanceTimersByTimeAsync(300);
  await monitor.reconcile();
  expect.soft(h.reads).toEqual([0, 100, 300]);
  expect((await store.read()).jobs[0]).toMatchObject({ phase: { kind: 'finished', result: receiptFinish }, output: { complete: true, summary: 'Final output' } });
  expect(h.notices.map(notice => notice.details)).toEqual([expect.objectContaining({ jobId: id, exitCode: 23, reason: 'exited', signal: null, complete: true })]);
});
