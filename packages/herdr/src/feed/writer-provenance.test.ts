// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { afterEach, expect, test, vi } from 'vitest';
import { lstat, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { paths } from '@spider/db-core';
import { processStartTime } from '../../../subagents/src/process-identity.js';
import * as processIdentity from '../../../subagents/src/process-identity.js';
import type { Owner, SessionFeed } from '../contracts.js';
import { readPrivateJson } from '../sessions/registry.js';
import { startSessionEndpoint, type SessionEndpointPorts } from './ipc-server.js';
import { publishSessionFeed } from './publisher.js';
import { ensureFeedWriter, observeFeedWriter } from './writer.js';

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });

async function fixture() {
  const scratch = paths.scratch('worktree', process.cwd());
  await mkdir(scratch, { recursive: true });
  const root = await mkdtemp(join(scratch, 'writer-')); roots.push(root);
  const owner: Owner = { sessionId: 'session' as Owner['sessionId'], generation: 'first' as Owner['generation'], cwd: root, sessionFile: null, name: null,
    terminal: { coreId: 'core' as Owner['terminal']['coreId'], terminalId: 't1' as Owner['terminal']['terminalId'], address: 't1' as Owner['terminal']['address'], socket: join(root, 'core.sock'), sessionNamespace: 'fixture' } };
  const ports: SessionEndpointPorts = { currentOwner: () => owner, liveCapabilities: () => null,
    ownsRun: () => false, subscribeRun: () => { throw new Error('Unexpected subscription'); }, steerRun: () => { throw new Error('Unexpected steer'); },
    openView() {}, openRun: () => null, ownsJob: () => false, openJob: () => null };
  const endpoint = await startSessionEndpoint(owner, ports, root);
  const feed: SessionFeed = { version: 2, sessionId: owner.sessionId, generation: owner.generation, revision: 1, updatedAt: Date.now(), owner,
    lifecycle: 'live', placement: null, status: { native: null, effective: null, message: null }, runs: { rows: [], total: 0, truncated: false },
    ledger: { ready: true, active: 0, paused: 0, ended: 0, due: 0, review: 0, total: 0, staleReport: false, rows: [], truncated: false }, triggers: [], pace: { scope: 'shared', used: null, budget: null, projected: null, remaining: null,
      periodStart: null, periodEnd: null, updatedAt: null, unavailableReason: 'unavailable' }, approvals: [], notifications: [], ipc: endpoint.descriptor, errors: [] };
  const readWriter = () => readPrivateJson(join(root, 'feed-writers', `${owner.sessionId}.json`));
  return { root, owner, ports, endpoint, feed, readWriter };
}

test('quit stops IPC but keeps the live feed writer identity', async () => {
  const { root, owner, endpoint, feed, readWriter } = await fixture();
  try {
    await publishSessionFeed(root, feed);
    const writer = { pid: process.pid, startIdentity: processStartTime(process.pid), generation: owner.generation };
    expect(await readWriter()).toEqual(writer);

    await endpoint.dispose('quit');

    await expect(lstat(endpoint.descriptor.address)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(lstat(endpoint.descriptor.capabilityFile)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readWriter()).toEqual(writer);
  } finally { await endpoint.dispose(); }
});

test('reports the recorded writer dead when its pid was reused', async () => {
  const { root, owner, endpoint } = await fixture();
  const previous = { pid: process.pid, startIdentity: `previous:${processStartTime(process.pid)}`, generation: owner.generation };
  try {
    await writeFile(join(root, 'feed-writers', `${owner.sessionId}.json`), JSON.stringify(previous));
    expect(await observeFeedWriter(root, owner.sessionId)).toEqual({ kind: 'dead', ...previous });
  } finally { await endpoint.dispose(); }
});

test('claims a feed when the recorded writer pid was reused', async () => {
  const { root, owner, endpoint, readWriter } = await fixture();
  const previous = { pid: process.pid, startIdentity: `previous:${processStartTime(process.pid)}`, generation: owner.generation };
  const next = { ...owner, generation: 'second' as Owner['generation'] };
  try {
    await writeFile(join(root, 'feed-writers', `${owner.sessionId}.json`), JSON.stringify(previous));
    await expect(ensureFeedWriter(root, next)).resolves.toBeUndefined();
    expect(await readWriter()).toEqual({ pid: process.pid, startIdentity: processStartTime(process.pid), generation: next.generation });
  } finally { await endpoint.dispose(); }
});

test('does not replace or declare dead an unverified writer', async () => {
  const { root, owner, endpoint, readWriter } = await fixture();
  const pid = 2147483647;
  const previous = { pid, startIdentity: 'unverified', generation: owner.generation };
  const next = { ...owner, generation: 'second' as Owner['generation'] };
  const kill = process.kill.bind(process), startTime = processStartTime;
  try {
    await writeFile(join(root, 'feed-writers', `${owner.sessionId}.json`), JSON.stringify(previous));
    vi.spyOn(processIdentity, 'processStartTime').mockImplementation(target => target === pid ? null : startTime(target));
    vi.spyOn(process, 'kill').mockImplementation((target, signal) => {
      if (target === pid && signal === 0) throw Object.assign(new Error('permission denied'), { code: 'EPERM' });
      return kill(target, signal);
    });
    expect(await observeFeedWriter(root, owner.sessionId)).toEqual({ kind: 'unknown' });
    await expect(ensureFeedWriter(root, next)).rejects.toMatchObject({ code: 'feed-writer-occupied' });
    expect(await readWriter()).toEqual(previous);
  } finally { vi.restoreAllMocks(); await endpoint.dispose(); }
});

test.each([undefined, 'wrong-generation'] as const)('non-quit disposal (%s) releases the writer for the next generation', async reason => {
  const { root, owner, ports, endpoint, feed, readWriter } = await fixture();
  const nextOwner = { ...owner, generation: 'second' as Owner['generation'] };
  const startNext = () => startSessionEndpoint(nextOwner, { ...ports, currentOwner: () => nextOwner }, root);
  try {
    await publishSessionFeed(root, feed);
    await expect(startNext()).rejects.toMatchObject({ code: 'feed-writer-occupied' });
    await endpoint.dispose(reason);
    expect(await readWriter()).toBeNull();

    const next = await startNext();
    try { expect(await readWriter()).toMatchObject({ pid: process.pid, generation: nextOwner.generation }); }
    finally { await next.dispose(); }
  } finally { await endpoint.dispose(); }
});
