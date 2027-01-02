// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { ChildProcess, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { invokeExecResult } from '../client/bytes.js';
import { createChildTerminator } from '../client/child-termination.js';
import { invokeCli } from '../client/cli-transport.js';
import { createMachineStatusPorts } from '../setup/cli.js';

// Node 22 may signal the caller's group when a failed spawn is killed before
// its error event. Intercept only that unsafe call; all real child I/O remains.
function guardFailedSpawn(): Array<NodeJS.Signals | number | undefined> {
  const unsafe: Array<NodeJS.Signals | number | undefined> = [];
  const kill = ChildProcess.prototype.kill;
  vi.spyOn(ChildProcess.prototype, 'kill').mockImplementation(function (this: ChildProcess, signal) {
    if (this.pid === undefined) { unsafe.push(signal); return false; }
    return kill.call(this, signal);
  });
  return unsafe;
}
afterEach(() => vi.restoreAllMocks());
const missing = () => join(tmpdir(), `missing-hc-${randomUUID()}`);

test('stopping a failed event or observer child waits for close without signaling', async () => {
  const unsafe = guardFailedSpawn();
  const child = spawn(missing(), [], { stdio: 'ignore' });
  child.on('error', () => {});
  let closed = false; child.once('close', () => { closed = true; });
  await createChildTerminator(child)();
  expect(closed).toBe(true);
  expect(unsafe).toEqual([]);
});

test('aborting a failed exec-result spawn does not signal the caller', async () => {
  const unsafe = guardFailedSpawn(), controller = new AbortController();
  const result = invokeExecResult(missing(), [], {}, { timeoutMs: 2000, maxStdout: 1, signal: controller.signal });
  controller.abort();
  expect(await result).toMatchObject({ hcError: 'cli-aborted' });
  expect(unsafe).toEqual([]);
});

test('aborting a failed CLI spawn does not signal the caller', async () => {
  const unsafe = guardFailedSpawn(), controller = new AbortController();
  const result = invokeCli(missing(), [], {}, undefined, undefined, { signal: controller.signal });
  controller.abort();
  await expect(result).rejects.toMatchObject({ code: 'cli-aborted' });
  expect(unsafe).toEqual([]);
});

test('disposing a failed machine status spawn does not signal the caller', async () => {
  const unsafe = guardFailedSpawn();
  const ports = createMachineStatusPorts(process.cwd(), { env: { PATH: missing() } });
  const result = ports.listeners(2000);
  ports.dispose!();
  await expect(result).rejects.toThrow('Machine status disposed');
  expect(unsafe).toEqual([]);
});
