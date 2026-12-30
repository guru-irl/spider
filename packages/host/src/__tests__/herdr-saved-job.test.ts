// SPDX-License-Identifier: MIT
import { afterEach, expect, it, vi } from 'vitest';
import { join } from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
import { observeFeedWriter } from '../../../herdr/src/feed/writer.js';
import { createJobStore, type JournalJob } from '../../../herdr/src/jobs/store.js';
import { mountedFixture } from './herdr-wiring-fixture.js';

afterEach(() => { vi.unstubAllEnvs(); vi.resetModules(); });

it.each([false, true])('opens saved output from the same session and core (release recorded=%s)', async terminalReleased => {
  const f = await mountedFixture('fake', 'tui', true, false, true, true);
  try {
    const store = createJobStore(join(f.config.globalRoot, 'herdr/jobs'), f.owner!.sessionId), journal = await store.read();
    const localDirectory = join(store.directory, 'logs', 'saved-job'); await mkdir(localDirectory, { recursive: true });
    await writeFile(join(localDirectory, 'stdout.log'), 'retained output\n');
    await writeFile(join(localDirectory, 'stderr.log'), '');
    await writeFile(join(localDirectory, 'receipt.json'), JSON.stringify({ version: 1, exitCode: 0 }));
    const job = { version: 1, id: 'saved-job', owner: { ...f.owner!, terminal: { ...f.owner!.terminal, terminalId: 't-original', address: 't-original', socket: '/fixture/original.sock', sessionNamespace: 'former' } }, machine: 'remote.invalid', kind: 'exec', phase: { kind: 'finished', address: 'remote.invalid/t-gone', result: { exitCode: 0, reason: 'exited', signal: null, finishedAt: 1000 } }, viewer: null, localDirectory, remoteDirectory: '/fixture/old-job', detached: true, callerOwned: true, noticeMode: 'async', notice: 'observed', nonce: 'nonce', releaseDeadlineAt: 0, originalFinish: null, output: { complete: true, summary: 'retained output' }, noticeDelivered: true, settledMarked: true, terminalReleased, terminalExpired: terminalReleased, uncertain: false, evidenceConflict: false, updatedAt: Date.now() } as JournalJob;
    const refused = [
      { ...job, id: 'running-job', phase: { kind: 'running', address: 'remote.invalid/t-gone', releasedAt: 0 } },
      { ...job, id: 'unobserved-job', notice: 'pending' },
      { ...job, id: 'incomplete-job', output: { complete: false, summary: 'partial' } },
      { ...job, id: 'foreign-core-job', owner: { ...job.owner, terminal: { ...job.owner.terminal, coreId: 'other-core' } } },
    ] as JournalJob[];
    journal.jobs.push(job, ...refused); await store.write(journal);
    for (const other of refused) {
      expect(await f.ipc!.openJob(other.id)).toMatchObject({ ok: false, code: 'not-found' });
    }
    const opened = await f.ipc!.openJob(job.id);
    const refusal = opened.ok ? undefined : JSON.stringify({
      reply: opened,
      openingOwner: { generation: f.owner!.generation, terminal: f.owner!.terminal },
      originalOwner: { generation: job.owner.generation, terminal: job.owner.terminal },
      leaseState: {
        feedWriter: await observeFeedWriter(join(f.config.globalRoot, 'herdr'), job.owner.sessionId),
        asWritten: {
          phase: job.phase, terminalReleased: job.terminalReleased, terminalExpired: job.terminalExpired,
          releaseDeadlineAt: job.releaseDeadlineAt, notice: job.notice, outputComplete: job.output?.complete,
        },
      },
      // Read at failure through the same store, so a replaced or rewritten journal shows here.
      journalAtFailure: await store.read().then(
        now => ({ version: now.version, revision: now.revision, updatedAt: now.updatedAt, jobCount: now.jobs.length, writer: now.writer ?? null, job: now.jobs.find(entry => entry.id === job.id) ?? 'absent' }),
        (error: unknown) => ({ readError: error instanceof Error ? { name: error.name, message: error.message, code: (error as { code?: unknown }).code } : String(error) }),
      ),
      runtimeErrors: f.errors.map(error => error instanceof Error ? { ...error, message: error.message, stack: error.stack } : error),
    }, null, 2);
    expect(opened, refusal).toMatchObject({ ok: true, op: 'openJob' });
    if (!opened.ok || opened.op !== 'openJob') throw new Error('Saved view did not open');
    expect((await f.h.hc.get(opened.viewer)).labels).toMatchObject({ 'spider.session': f.owner!.sessionId, 'spider.job': 'saved-job' });
    await vi.waitFor(async () => expect(await f.h.hc.read(opened.viewer, { lines: 100 })).toContain('retained output'), { timeout: 10000 });
  } finally { await f.close(); }
}, 45000);
