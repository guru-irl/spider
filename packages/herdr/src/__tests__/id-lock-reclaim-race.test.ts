// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { claimIdLock, inspectIdLock, removeStaleIdLock } from '../sessions/id-lock.js';
import type { ProcessProbe } from '../sessions/lease.js';
import { hash } from '../sessions/registry.js';

const hooks = vi.hoisted(() => ({
  beforeWrite: undefined as undefined | (() => void | Promise<void>),
  beforeLock: undefined as undefined | (() => void),
}));
vi.mock('../sessions/registry.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../sessions/registry.js')>();
  return {
    ...actual,
    async writePrivateJson(...args: Parameters<typeof actual.writePrivateJson>) {
      await hooks.beforeWrite?.();
      return actual.writePrivateJson(...args);
    },
    withProcessLock(...args: Parameters<typeof actual.withProcessLock>) {
      hooks.beforeLock?.();
      return actual.withProcessLock(...args);
    },
  };
});

const sessionId = 'session-1';
const owner = { pid: process.pid, startIdentity: 'owner-start' };
const stale = { pid: owner.pid + 1, startIdentity: 'stale-start' };
const bootId = async () => 'boot-a';
let root: string;
let processes: Map<number, ProcessProbe>;
const probe = async (pid: number): Promise<ProcessProbe> => processes.get(pid) ?? { kind: 'absent' };
const inspect = () => inspectIdLock(root, sessionId);
const claim = (identity: typeof owner) => claimIdLock(root, sessionId, identity, probe, { bootId });
const claimFile = () => join(root, 'id-locks', `${hash(sessionId)}.json`);
const clear = () => removeStaleIdLock(root, sessionId, probe, bootId);
function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

beforeEach(async () => {
  root = await mkdtemp(join(process.env.SPIDER_GLOBAL_ROOT!, 'id-lock-race-'));
  processes = new Map([[owner.pid, { kind: 'live', startIdentity: owner.startIdentity }]]);
});
afterEach(async () => {
  hooks.beforeWrite = hooks.beforeLock = undefined;
  await rm(root, { recursive: true, force: true });
});

it('does not block a new owner with a temporary lock after the stale record disappears', async () => {
  const old = await claim(stale);
  await old.release();
  const writing = barrier(), publish = barrier();
  hooks.beforeWrite = async () => {
    hooks.beforeWrite = undefined;
    writing.resolve();
    await publish.promise;
  };
  const reclaim = clear();
  // The old cleaner pauses before writing its record. Queue the owner behind
  // it, but don't wait for a write when cleanup correctly removes nothing.
  await Promise.race([writing.promise, reclaim]);
  hooks.beforeWrite = undefined;
  hooks.beforeLock = () => publish.resolve();
  const [held] = await Promise.all([claim(owner), reclaim]);
  expect(await inspect()).toMatchObject({ identity: owner });
  await held.release();
});

it('does not take over a new owner in the same process after inspection', async () => {
  await claim(stale);
  const writing = barrier(), publish = barrier();
  hooks.beforeWrite = async () => {
    hooks.beforeWrite = undefined;
    writing.resolve();
    await publish.promise;
  };
  const replacement = claim(owner);
  await writing.promise;
  const queued = barrier();
  hooks.beforeLock = () => queued.resolve();
  const reclaim = clear().catch((error: unknown) => error);
  await Promise.race([queued.promise, reclaim]);
  publish.resolve();
  const [held, result] = await Promise.all([replacement, reclaim]);
  expect(result).toMatchObject({ code: 'session-id-owner' });
  expect(await held.isHeldByClaim!()).toBe(true);
});

it('two reclaimers clear the same stale record without publishing an owner', async () => {
  await claim(stale);
  let writes = 0;
  hooks.beforeWrite = () => { writes++; };
  await Promise.all([clear(), clear()]);
  expect(await inspect()).toBeNull();
  expect(writes).toBe(0);
});

it.each(['null', '{'])('leaves an unreadable replacement record alone: %s', async bytes => {
  await claim(stale);
  await writeFile(claimFile(), bytes);
  await expect(clear()).rejects.toThrow();
  await expect(inspect()).rejects.toThrow();
  expect(await readFile(claimFile(), 'utf8')).toBe(bytes);
});

it.each([{ kind: 'live', startIdentity: owner.startIdentity }, { kind: 'unknown' }] as const)(
  'preserves the lock when the owner is $kind', async state => {
    const held = await claim(owner);
      processes.set(owner.pid, state);
    await expect(clear()).rejects.toMatchObject({ code: 'session-id-owner' });
    expect(await held.isHeldByClaim!()).toBe(true);
  },
);

it('keeps a pending handoff after its owner is gone', async () => {
  const held = await claim(stale);
  await held.prepareHandoff('op');
  await expect(clear()).rejects.toMatchObject({ code: 'session-id-owner' });
  expect(await inspect()).toMatchObject({ pendingOperationId: 'op' });
});
