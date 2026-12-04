// SPDX-License-Identifier: MIT
import { SessionManager, type ExtensionAPI, type ExtensionContext } from '@earendil-works/pi-coding-agent';
import { expect, it, onTestFinished, vi } from 'vitest';
import type { JobId, Owner } from '../contracts.js';
import { registerHerdrJobs } from './register.js';

// Capture the callback at the monitor boundary; session traversal stays real.
const captured = vi.hoisted(() => ({ observers: [] as Array<() => Promise<readonly JobId[]>> }));
vi.mock('./monitor.js', () => ({
  createJobMonitor(options: { observedJobMessages: () => Promise<readonly JobId[]> }) {
    captured.observers.push(options.observedJobMessages);
    return { async activate() {}, async shutdown() {} };
  },
}));

async function fixture() {
  captured.observers.length = 0;
  const manager = SessionManager.inMemory();
  const branch = vi.spyOn(manager, 'getBranch');
  const entries = vi.spyOn(manager, 'getEntries');
  const lookup = vi.spyOn(manager, 'getEntry');
  const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => Promise<void>>();
  const pi = { on(name: string, handler: (event: unknown, ctx: ExtensionContext) => Promise<void>) {
    handlers.set(name, handler); return () => handlers.delete(name);
  }, sendMessage() {} } as unknown as ExtensionAPI;
  let owner = { sessionId: manager.getSessionId(), generation: 'gen-one' } as Owner;
  // Registration reads only the real session manager from this context.
  const ctx = { sessionManager: manager } as unknown as ExtensionContext;
  const registration = registerHerdrJobs(pi, { currentOwner: () => owner, monitorOptions: () => ({}) as never,
    bind() {}, jobIdsForToolResult: () => [] });
  onTestFinished(async () => { await registration.dispose(); vi.restoreAllMocks(); });
  const activate = async () => {
    await handlers.get('session_start')!({ reason: 'startup' }, ctx);
    return captured.observers.at(-1)!;
  };
  const notice = (id: string, generation = 'gen-one') => manager.appendCustomMessageEntry('spider.job_done', 'finished', true, { jobId: id, generation });
  const idle = async (observe: () => Promise<readonly JobId[]>, expected: string[]) => {
    branch.mockClear(); entries.mockClear(); lookup.mockClear();
    expect(await observe()).toEqual(expected);
    expect(await observe()).toEqual(expected);
    expect(branch).not.toHaveBeenCalled();
    expect(entries).not.toHaveBeenCalled();
    expect(lookup).not.toHaveBeenCalled();
  };
  const appended = async (observe: () => Promise<readonly JobId[]>, expected: string[], addedEntries: number) => {
    branch.mockClear(); entries.mockClear(); lookup.mockClear();
    expect(await observe()).toEqual(expected);
    expect(branch).not.toHaveBeenCalled();
    expect(entries).not.toHaveBeenCalled();
    expect(lookup).toHaveBeenCalledTimes(addedEntries);
  };
  return { manager, notice, activate, idle, appended, setOwner: (next: Owner) => { owner = next; } };
}

it('observes appended notices in order and ignores other generations without rescanning when idle', async () => {
  const f = await fixture();
  f.notice('job-a'); f.notice('foreign', 'gen-two');
  f.manager.appendCustomMessageEntry('other', 'not a job', true, { jobId: 'ignored', generation: 'gen-one' });
  const observe = await f.activate();
  expect(await observe()).toEqual(['job-a']);
  f.notice('job-b'); f.notice('job-a');
  await f.appended(observe, ['job-a', 'job-b', 'job-a'], 2);
  await f.idle(observe, ['job-a', 'job-b', 'job-a']);
}, 5_000);

it('drops notices from an abandoned branch and restores them on tree navigation', async () => {
  const f = await fixture();
  const first = f.notice('job-a'); f.notice('job-b'); const oldLeaf = f.notice('job-b');
  const observe = await f.activate();
  expect(await observe()).toEqual(['job-a', 'job-b', 'job-b']);
  f.manager.branch(first); f.notice('job-c');
  expect(await observe()).toEqual(['job-a', 'job-c']);
  f.manager.branch(oldLeaf);
  expect(await observe()).toEqual(['job-a', 'job-b', 'job-b']);
  f.manager.resetLeaf();
  expect(await observe()).toEqual([]);
  f.manager.branch(first);
  expect(await observe()).toEqual(['job-a']);
  await f.idle(observe, ['job-a']);
}, 5_000);

it('does not carry observations into a new session or a reloaded owner generation', async () => {
  const f = await fixture(); f.notice('old');
  let observe = await f.activate();
  expect(await observe()).toEqual(['old']);
  f.manager.newSession(); f.notice('new'); f.notice('next-owner', 'gen-two');
  expect(await observe()).toEqual(['new']);
  f.setOwner({ sessionId: f.manager.getSessionId(), generation: 'gen-two' } as Owner);
  observe = await f.activate();
  expect(await observe()).toEqual(['next-owner']);
  await f.idle(observe, ['next-owner']);
}, 5_000);
