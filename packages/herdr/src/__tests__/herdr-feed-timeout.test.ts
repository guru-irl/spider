// SPDX-License-Identifier: MIT
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { createFeedReader, FEED_DISCONNECT_MS } from '../../assets/shared/feed.js';

const config = { nodePath: '/fixture/node', cliPath: '/fixture/cli.mjs', feedRoot: '/fixture/feeds' };
const acknowledgement = { version: 1, port: 34567, pid: 1, token: 'a'.repeat(64) };
const empty = { version: 1, entries: [], changes: [], errors: [] };
const timer = { every(ms: number, callback: () => void) {
  const handle = setTimeout(callback, ms);
  return { cancel: () => clearTimeout(handle) };
} };
afterEach(() => vi.useRealTimers());

test.each(['launch', 'request', 'body'] as const)('recovers within 10 seconds when the first %s hangs', async hang => {
  vi.useFakeTimers();
  let starts = 0, requests = 0, loaded = false, cleaningUp = false;
  const reader = createFeedReader(config, {
    timer,
    exec: async () => ++starts === 1 && hang === 'launch' ? new Promise(() => {})
      : { code: 0, stdout: JSON.stringify({ ...acknowledgement, port: 34567 + starts }), stderr: '' },
    fetch: async url => {
      // A broken transport can hang on lease release as well as on snapshot.
      if (url.endsWith('/close')) return !cleaningUp && url.includes(':34568/') ? new Promise(() => {}) : { ok: true, json: async () => ({}) };
      if (++requests === 1 && hang === 'request') return new Promise(() => {});
      if (requests === 1 && hang === 'body') return { ok: true, json: () => new Promise(() => {}) };
      return { ok: true, json: async () => empty };
    },
  });
  onTestFinished(() => { cleaningUp = true; return reader.close(); });
  const reading = reader.read().then(() => { loaded = true; }, () => {});
  await vi.advanceTimersByTimeAsync(10_000);
  expect(loaded).toBe(true);
  await reading;
});

test.for([
  ['fits a slow launch and a hung request plus repair into one five-second refresh', 'slow'],
  ['bounds a hung request when the clock moves back during launch', 'clock'],
] as const)('%s', async ([_name, mode], { onTestFinished }) => {
  vi.useFakeTimers();
  if (mode === 'clock') vi.setSystemTime(4_000_000);
  let starts = 0, requests = 0, loaded = false;
  const reader = createFeedReader(config, {
    timer,
    exec: mode === 'slow'
      ? () => new Promise(resolve => setTimeout(() => resolve({ code: 0, stdout: JSON.stringify(acknowledgement), stderr: '' }), 2000))
      : async () => {
        if (++starts === 1) vi.setSystemTime(Date.now() - 3_600_000);
        return { code: 0, stdout: JSON.stringify(acknowledgement), stderr: '' };
      },
    fetch: async url => {
      if (url.endsWith('/close')) return { ok: true, json: async () => ({}) };
      if (++requests === 1) return new Promise(() => {});
      return { ok: true, json: async () => empty };
    },
  });
  onTestFinished(() => reader.close());
  void reader.read().then(() => { loaded = true; }, () => {});
  await vi.advanceTimersByTimeAsync(5000);
  expect(loaded).toBe(true);
});

test('closing a reader also times out if the close request hangs', async () => {
  vi.useFakeTimers(); let closed = false;
  const reader = createFeedReader(config, {
    timer,
    exec: async () => ({ code: 0, stdout: JSON.stringify(acknowledgement), stderr: '' }),
    fetch: async url => url.endsWith('/close') ? new Promise(() => {}) : { ok: true, json: async () => empty },
  });
  await reader.read();
  const close = reader.close().then(() => { closed = true; });
  await vi.advanceTimersByTimeAsync(15000);
  expect(closed).toBe(true);
  await close;
  await expect(reader.read()).rejects.toThrow('Feed reader closed');
});

test('a failed refresh makes one repair attempt and does not delay a later refresh', async ({ onTestFinished }) => {
  vi.useFakeTimers();
  let starts = 0;
  const reader = createFeedReader(config, {
    timer,
    exec: async () => ++starts <= 2 ? { code: 1, stdout: '', stderr: '' }
      : { code: 0, stdout: JSON.stringify(acknowledgement), stderr: '' },
    fetch: async url => ({ ok: true, json: async () => url.endsWith('/close') ? {} : empty }),
  });
  onTestFinished(() => reader.close());
  await expect(reader.read()).rejects.toThrow();
  expect(starts).toBe(2);
  await expect(reader.read()).resolves.toEqual({ feeds: [], errors: [] });
});

test('a late launch is used on the next read and another late launch is closed', async () => {
  vi.useFakeTimers(); const late: ((reply: { code: number; stdout: string; stderr: string }) => void)[] = [];
  const requests: string[] = [];
  const reader = createFeedReader(config, {
    timer,
    exec: () => new Promise(resolve => { late.push(resolve); }),
    fetch: async url => { requests.push(url); return { ok: true, json: async () => url.endsWith('/snapshot') ? empty : {} }; },
  });
  const reading = reader.read().then(() => 'success', () => 'timeout');
  try {
    await vi.advanceTimersByTimeAsync(5000);
    expect(await reading).toBe('timeout');
    expect(late).toHaveLength(2);
    late[0]({ code: 0, stdout: JSON.stringify(acknowledgement), stderr: '' });
    await vi.advanceTimersByTimeAsync(0);
    expect(requests).not.toContain('http://127.0.0.1:34567/close');
    await expect(reader.read()).resolves.toEqual({ feeds: [], errors: [] });
    expect(requests).toContain('http://127.0.0.1:34567/snapshot');
    late[1]({ code: 0, stdout: JSON.stringify({ ...acknowledgement, port: 34568 }), stderr: '' });
    await vi.advanceTimersByTimeAsync(0);
    expect(requests).toContain('http://127.0.0.1:34568/close');
    expect(requests).not.toContain('http://127.0.0.1:34567/close');
  } finally {
    for (const resolve of late) resolve({ code: 1, stdout: '', stderr: '' });
    await reader.close();
  }
});

test.each(['launch', 'request'] as const)('replaces a lost %s even when its deadline timer never fires', async lost => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(100_000);
  onTestFinished(() => clock.mockRestore());
  let starts = 0, requests = 0;
  const closed: number[] = [];
  let finishLaunch!: (reply: { code: number; stdout: string; stderr: string }) => void;
  let finishOld!: (response: any) => void, finishNew!: (response: any) => void;
  const ack = (port: number) => ({ code: 0, stdout: JSON.stringify({ ...acknowledgement, port }), stderr: '' });
  const response = { ok: true, json: async () => empty };
  const reader = createFeedReader(config, {
    timer: { every: () => ({ cancel() {} }) }, // The app loses the timer as well as the read.
    exec: () => ++starts === 1 && lost === 'launch'
      ? new Promise(resolve => { finishLaunch = resolve; }) : Promise.resolve(ack(34567 + starts)),
    fetch: url => {
      const port = Number(new URL(url).port);
      if (url.endsWith('/close')) {
        closed.push(port);
        return port === 34568 ? new Promise(() => {}) : Promise.resolve(response);
      }
      if (++requests === 1 && lost === 'request') return new Promise(resolve => { finishOld = resolve; });
      return new Promise(resolve => { finishNew = resolve; });
    },
  });
  onTestFinished(() => reader.close());
  const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
  void reader.read().catch(() => {});
  await flush();
  clock.mockReturnValue(100_000 + FEED_DISCONNECT_MS + 1);
  const fresh = reader.read(); void fresh.catch(() => {});
  await flush();
  expect(starts).toBe(2);
  expect(requests).toBe(lost === 'launch' ? 1 : 2);
  if (lost === 'launch') finishLaunch(ack(34568)); else finishOld(response);
  await flush();
  expect(closed).not.toContain(34569);
  finishNew(response);
  await expect(fresh).resolves.toEqual({ feeds: [], errors: [] });
  expect(closed).toContain(34568);
});

test('closing a reader while its launch is still pending closes the helper when it acknowledges late', async () => {
  let resolveLaunch!: (reply: { code: number; stdout: string; stderr: string }) => void;
  let closes = 0;
  const reader = createFeedReader(config, {
    timer,
    exec: () => new Promise(resolve => { resolveLaunch = resolve; }),
    fetch: async url => { if (url.endsWith('/close')) closes++; return { ok: true, json: async () => ({}) }; },
  });
  const reading = reader.read().catch(() => {});
  await reader.close();
  resolveLaunch({ code: 0, stdout: JSON.stringify(acknowledgement), stderr: '' });
  await reading;
  for (let i = 0; i < 8; i++) await Promise.resolve();
  expect(closes).toBe(1);
});
