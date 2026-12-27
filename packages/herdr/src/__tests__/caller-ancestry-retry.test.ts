import childProcess from 'node:child_process';
import { afterEach, expect, it, vi } from 'vitest';
import { processContainsCaller } from '../client/hc.js';

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

function processList(responses: Array<string | Error | null>) {
  let calls = 0;
  const child = { kill: vi.fn(), unref: vi.fn(), stdout: { destroy: vi.fn() }, stderr: { destroy: vi.fn() } };
  vi.spyOn(childProcess, 'execFile').mockImplementation((...args: any[]) => {
    const callback = args[args.length - 1] as (error: Error | null, output: string, stderr: string) => void;
    const response = responses[Math.min(calls++, responses.length - 1)];
    if (response !== null) void Promise.resolve().then(() => callback(response instanceof Error ? response : null, typeof response === 'string' ? response : '', ''));
    return child as never;
  });
  return { calls: () => calls };
}

it('retries a failed process listing and accepts a later matching ancestry', async () => {
  vi.useFakeTimers();
  const ps = processList([new Error('read failed'), '100 1\n200 100\n300 200\n']);
  const result = processContainsCaller(100, {}, 300).then(value => value, () => 'unavailable');
  await vi.advanceTimersByTimeAsync(10_000);
  expect(await result).toBe(true);
  expect(ps.calls()).toBe(2);
});

it('reports an unavailable probe after a bounded run of failed readings', async () => {
  vi.useFakeTimers();
  const ps = processList([new Error('read failed')]);
  const result = processContainsCaller(100, {}, 300).then(() => 'accepted', error => error.code);
  await vi.advanceTimersByTimeAsync(10_001);
  expect(await result).toBe('caller-probe-unavailable');
  expect(ps.calls()).toBeGreaterThan(1);
});

it('accepts a process listing that takes two seconds', async () => {
  vi.useFakeTimers();
  let calls = 0;
  vi.spyOn(childProcess, 'execFile').mockImplementation((...args: any[]) => {
    calls++;
    const callback = args[args.length - 1] as (error: Error | null, output: string, stderr: string) => void;
    setTimeout(() => callback(null, '100 1\n300 100\n', ''), 2000);
    return { kill() {}, unref() {}, stdout: { destroy() {} }, stderr: { destroy() {} } } as never;
  });
  const result = processContainsCaller(100, {}, 300).then(value => value, () => 'unavailable');
  await vi.advanceTimersByTimeAsync(10_001);
  expect(await result).toBe(true);
  expect(calls).toBe(1);
});

it('does not retry a missing process-listing program', async () => {
  vi.useFakeTimers();
  const ps = processList([Object.assign(new Error('not found'), { code: 'ENOENT' })]);
  const result = processContainsCaller(100, {}, 300).then(() => 'accepted', error => error.code);
  await vi.advanceTimersByTimeAsync(10_001);
  expect(await result).toBe('caller-probe-unavailable');
  expect(ps.calls()).toBe(1);
});

it('does not retry a successful listing with the wrong ancestry', async () => {
  vi.useFakeTimers();
  const ps = processList(['100 1\n300 2\n', '100 1\n300 100\n']);
  const result = processContainsCaller(100, {}, 300);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(await result).toBe(false);
  expect(ps.calls()).toBe(1);
});

it('gives up within the total bound when process listing never calls back', async () => {
  vi.useFakeTimers();
  processList([null]);
  const result = processContainsCaller(100, {}, 300).then(() => 'accepted', error => error.code);
  const bounded = Promise.race([result, new Promise(resolve => setTimeout(() => resolve('timed out waiting for probe'), 10_100))]);
  await vi.advanceTimersByTimeAsync(10_101);
  expect(await bounded).toBe('caller-probe-unavailable');
});

it('reads again after a listing that hangs for five seconds', async () => {
  vi.useFakeTimers();
  // Real clocks return fractions of a millisecond, and Node refuses a fractional timeout.
  const clock = performance.now.bind(performance);
  let reads = 0, calls = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => clock() + ++reads / 1000);
  vi.spyOn(childProcess, 'execFile').mockImplementation((...args: any[]) => {
    const { timeout } = args[2] as { timeout: number };
    if (!Number.isInteger(timeout) || timeout < 1) throw Object.assign(new RangeError('timeout'), { code: 'ERR_OUT_OF_RANGE' });
    const callback = args[args.length - 1] as (error: Error | null, output: string, stderr: string) => void;
    if (++calls > 1) void Promise.resolve().then(() => callback(null, '100 1\n300 100\n', ''));
    return { kill() {}, unref() {}, stdout: { destroy() {} }, stderr: { destroy() {} } } as never;
  });
  const result = processContainsCaller(100, {}, 300).then(value => value, error => error.code);
  await vi.advanceTimersByTimeAsync(10_001);
  expect(await result).toBe(true);
  expect(calls).toBe(2);
});
