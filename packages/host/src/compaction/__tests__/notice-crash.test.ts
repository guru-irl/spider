import { once } from 'node:events';
import { fork } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import type { Owner, TerminalSummary } from '../../../../herdr/src/contracts.js';
import { prepareJobRecovery } from '../../../../herdr/src/jobs/handoff.js';
import { noticeRecoveryCandidates } from '../../../../herdr/src/jobs/notices.js';
import { createJobStore } from '../../../../herdr/src/jobs/store.js';
import type { JobNotice } from '../../../../herdr/src/jobs/monitor.js';
import { deferred, monitorFixture } from '../../../../herdr/src/__tests__/herdr-monitor-fixture.js';

test('a submitted notice absent from the session is resent after its writer crashes', async () => {
  const h = await monitorFixture();
  h.owner.sessionFile = join(h.f.root, 'session.jsonl');
  await writeFile(h.owner.sessionFile, JSON.stringify({ type: 'session', id: h.owner.sessionId }) + '\n');
  const child = fork(fileURLToPath(new URL('./notice-crash-child.mjs', import.meta.url)), [], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  let stderr = '';
  child.stderr!.on('data', data => { stderr += String(data); });
  try {
    child.send(h.owner);
    const result = await Promise.race([
      once(child, 'message').then(([message]) => message as { notice?: JobNotice; terminal?: TerminalSummary; error?: string }),
      once(child, 'exit').then(([code, signal]) => { throw new Error(`writer exited before submitting: ${code ?? signal}\n${stderr}`); }),
    ]);
    expect(result.error).toBeUndefined();
    const notice = result.notice!, terminal = result.terminal!;
    expect(notice.customType).toBe('spider.job_done');
    const exited = once(child, 'exit');
    expect(child.kill('SIGKILL')).toBe(true);
    expect(await exited).toEqual([null, 'SIGKILL']);

    const store = createJobStore(h.f.root, h.owner.sessionId);
    const journal = await store.read();
    expect(journal.writer).toMatchObject({ pid: child.pid, shutdown: null });
    expect(journal.jobs.find(job => job.id === notice.details.jobId)?.notice).toBe('submitted');
    const resumedOwner = { ...h.owner, generation: 'recovered' as Owner['generation'] };
    const previousWriterStopped = await prepareJobRecovery(journal, false);
    expect(previousWriterStopped).toBe(true);
    expect(noticeRecoveryCandidates(journal, resumedOwner, previousWriterStopped).map(record => record.id)).toEqual([notice.details.jobId]);

    h.terminals.set(terminal.address, terminal);
    const resent = deferred<JobNotice>();
    const notices: JobNotice[] = [];
    const resumed = h.monitor({ notifier: next => { notices.push(next); resent.resolve(next); } });
    await resumed.activate(resumedOwner);
    expect((await resent.promise).details.jobId).toBe(notice.details.jobId);
    await resumed.consumeNotice(notice.details.jobId);
    await resumed.reconcile();
    expect(notices.map(next => next.details.jobId)).toEqual([notice.details.jobId]);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill('SIGKILL');
      await exited;
    }
  }
});
