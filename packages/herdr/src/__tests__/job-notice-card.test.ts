// SPDX-License-Identifier: MIT
import { expect, it } from 'vitest';
import type { JobNotice } from '../jobs/monitor.js';
import { createJobStore } from '../jobs/store.js';
import { deferred, finish, monitorFixture, on, program } from './herdr-monitor-fixture.js';

it.each([[660, 340], [1100, undefined], [undefined, undefined]] as const)(
  'sends the existing notice and includes only valid receipt timing (start %s)', async (startedAt, elapsedMs) => {
    const f = await monitorFixture();
    const sent = deferred<JobNotice>();
    const jobs = f.monitor({ clock: () => 50000, notifier: notice => { sent.resolve(notice); }, outputCollector: {
      ...f.options.outputCollector,
      async collect(job) {
        const output = await f.options.outputCollector.collect(job);
        if (!output.receipt) return output;
        return { ...output, receipt: { ...output.receipt, startedAt }, card: { stdout: 'job output', stderr: '', lineCount: 1 } };
      },
    } });
    const commandPreview = 'printf [REDACTED:github_personal_token]';
    const job = await jobs.start(async () => ({ ...await program(), commandPreview }), f.owner, on, {});
    await jobs.detach(job.id);
    f.complete(job.address);
    const notice = await sent.promise;
    const stored = (await createJobStore(f.f.root, f.owner.sessionId).read()).jobs.find(record => record.id === job.id)!;
    expect(notice.content).toBe(`Job ${job.id} on ${on} (${job.address}): exited; exit=${finish.exitCode}, signal=none.\njob output\nLogs: ${job.localDirectory}; remote receipt: ${job.remoteDirectory}/receipt.json`);
    const card = { stdout: 'job output', stderr: '', lineCount: 1, ...(elapsedMs !== undefined ? { elapsedMs } : {}) };
    expect(notice.details).toMatchObject({ commandPreview, card });
    expect(notice.details.card).toEqual(card);
    expect(stored.output?.card).toEqual(card);
  },
);
