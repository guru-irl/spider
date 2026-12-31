// SPDX-License-Identifier: MIT
import { expect, it } from 'vitest';
import { createJobStore } from '../jobs/store.js';
import { jobPruneCandidates } from '../jobs/prune.js';
import { processStartIdentity } from '../jobs/handoff.js';
import type { RunId } from '../contracts.js';
import { finish, monitorFixture, on, program } from './herdr-monitor-fixture.js';

it('closes conflicting exit records as unknown and reports both once', async () => {
  const h = await monitorFixture(); h.early();
  h.options.outputCollector.collect = async job => ({ complete: true, summary: 'complete output',
    receipt: { jobId: job.id, nonce: 'nonce', finish: { ...finish, exitCode: 25 } } });
  const jobs = h.monitor(), handle = await jobs.start(program, h.owner, on, { background: true });
  expect(await handle.finished).toMatchObject({ reason: 'unknown', exitCode: null, evidenceConflict: true,
    exitEvidence: { native: { exitCode: 23 }, receipt: { exitCode: 25 } } });
  await jobs.detach(handle.id);
  expect(h.notices.map(n => n.details)).toEqual([expect.objectContaining({ jobId: handle.id, reason: 'unknown', exitCode: null, complete: true })]);
  expect(h.notices[0].content).toMatch(/native.*23/i);
  expect(h.notices[0].content).toMatch(/receipt.*25/i);
  expect(h.notices[0].content).toContain('complete output');
  expect(h.notices[0].content).not.toMatch(/did not (?:run|start)|no receipt was available/i);
  const store = createJobStore(h.f.root, h.owner.sessionId), journal = await store.read();
  expect(journal.jobs[0]).toMatchObject({ phase: { kind: 'finished', result: { reason: 'unknown', exitCode: null } }, evidenceConflict: true, output: { complete: true } });
  expect(journal.jobs[0]).not.toHaveProperty('outputLost');
  await jobs.reconcile(); await jobs.shutdown('reload');
  const resumed = h.monitor(); await resumed.activate(h.owner); await resumed.reconcile();
  expect(h.notices).toHaveLength(1);

  const retained = (await store.read());
  Object.assign(retained.jobs[0], { notice: 'observed', callerOwned: false, detached: false, updatedAt: 0 });
  expect(jobPruneCandidates(retained, { directory: store.directory, now: 8 * 86400_000, recoveringNotices: new Set(), holds: new Map(), unreturned: new Set() })).toEqual([]);
});

it('reports a conflict once even when output is incomplete', async () => {
  const h = await monitorFixture(); h.early();
  let reads = 0, lookups = 0;
  const events = h.hc.events;
  h.hc.events = () => { const stream = events(); return { ...stream, lookup: async address => { lookups++; return stream.lookup(address); } }; };
  h.options.outputCollector.collect = async job => { reads++; return { complete: false, summary: 'partial output',
    receipt: { jobId: job.id, nonce: 'nonce', finish: { ...finish, exitCode: 25 } } }; };
  const jobs = h.monitor(), handle = await jobs.start(program, h.owner, on, { background: true });
  await jobs.detach(handle.id); await jobs.reconcile();
  const count = reads, terminalCount = lookups;
  await jobs.reconcile();
  expect(reads).toBe(count); expect(lookups).toBe(terminalCount);
  expect(h.notices.map(n => n.details)).toEqual([expect.objectContaining({ jobId: handle.id, reason: 'unknown', exitCode: null, complete: false })]);
  expect(h.notices[0].content).toContain('partial output');
});

it('leaves a complete older disconnected conflict alone when remote files are gone', async () => {
  const h = await monitorFixture(); h.early();
  h.options.outputCollector.collect = async job => ({ complete: true, summary: 'complete output',
    receipt: { jobId: job.id, nonce: 'nonce', finish: { ...finish, exitCode: 25 } } });
  const jobs = h.monitor(), handle = await jobs.start(program, h.owner, on, { background: true });
  await handle.finished; await jobs.shutdown('reload');
  const store = createJobStore(h.f.root, h.owner.sessionId), journal = await store.read();
  Object.assign(journal.jobs[0], { phase: { kind: 'disconnected', address: handle.address, lastSeq: 0 }, notice: 'pending', noticeMode: 'async', noticeDelivered: false });
  await store.write(journal); h.notices.length = 0;
  let reads = 0;
  h.options.outputCollector.collect = async () => { reads++; throw new Error('remote files missing'); };
  const resumed = h.monitor(); await resumed.activate(h.owner); await resumed.reconcile();
  expect(reads).toBe(0); expect(h.notices).toEqual([]); expect(h.errors).toEqual([]);
  expect((await store.read()).jobs[0]).toMatchObject({ phase: { kind: 'disconnected' }, evidenceConflict: true, output: { complete: true } });
});

it('lets the parent finish a child journal after a conflict notice', async () => {
  const h = await monitorFixture(); h.early();
  h.options.outputCollector.collect = async job => ({ complete: true, summary: 'complete output',
    receipt: { jobId: job.id, nonce: 'nonce', finish: { ...finish, exitCode: 25 } } });
  const id = 'run-one' as RunId;
  const child = h.monitor({ child: { id, pid: process.pid, startIdentity: processStartIdentity(process.pid)! } });
  const handle = await child.start(program, h.owner, on, { background: true });
  expect(h.notices).toEqual([]);
  await child.shutdown('quit');
  const parent = h.monitor({ closeAgentConsoles: async () => {} });
  await parent.activate(h.owner); await parent.reconcile();
  expect((await createJobStore(h.f.root, h.owner.sessionId, id).read()).child).toMatchObject({ ended: true, settled: true });
  expect(h.notices.map(n => n.details)).toEqual([expect.objectContaining({ jobId: handle.id, reason: 'unknown', exitCode: null })]);
});
