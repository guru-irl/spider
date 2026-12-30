// SPDX-License-Identifier: MIT
import { afterEach, expect, it, vi } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import type { Writable } from 'node:stream';
import { probeProcess } from '../process-probe.js';

let parent: ChildProcess | undefined;
afterEach(async () => {
  vi.restoreAllMocks();
  // A child that still waits for its input would keep the output open.
  (parent?.stdio[3] as Writable | undefined)?.end();
  if (parent && parent.exitCode === null) { const closed = once(parent, 'close'); parent.kill('SIGKILL'); await closed; }
  parent = undefined;
});

it('reports this process as running', () => {
  expect(probeProcess(process.pid)).toMatchObject({ kind: 'live', startIdentity: expect.any(String) });
});

it('counts a process that ends between the two looks as gone', () => {
  let looks = 0;
  vi.spyOn(process, 'kill').mockImplementation(() => {
    if (looks++) throw Object.assign(new Error('gone'), { code: 'ESRCH' });
    return true;
  });
  // No process has this ID, so its start time can't be read.
  expect(probeProcess(2 ** 30)).toEqual({ kind: 'absent' });
  expect(looks).toBe(2);
});

it('does not call an unreadable process gone', () => {
  vi.spyOn(process, 'kill').mockReturnValue(true);
  expect(probeProcess(2 ** 30)).toEqual({ kind: 'unknown' });
});

// macOS still reports a start time for such a process, so it counts as running there.
it.skipIf(process.platform !== 'linux')('counts an ended process that its parent has not collected as gone', async () => {
  // The shell starts a child and then becomes a program that never collects it.
  parent = spawn('/bin/sh', ['-c', 'cat <&3 & echo $!; exec sleep 60'], { stdio: ['ignore', 'pipe', 'ignore', 'pipe'] });
  const pid = Number(String((await once(parent.stdout!, 'data'))[0]).trim());
  // End the child only then. The shell itself could still collect it.
  await vi.waitFor(() => expect(readFileSync(`/proc/${parent!.pid}/comm`, 'utf8')).toBe('sleep\n'), { timeout: 10_000 });
  (parent.stdio[3] as Writable).end();
  await vi.waitFor(() => expect(probeProcess(pid)).toEqual({ kind: 'absent' }), { timeout: 10_000 });
  expect(readFileSync(`/proc/${pid}/stat`, 'utf8')).toContain(') Z ');
}, 20_000);
