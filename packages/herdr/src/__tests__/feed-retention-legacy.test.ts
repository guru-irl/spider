// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { expect, it } from 'vitest';
import { lstat, mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createSnapshots } from '../feed/reader.js';
import { sweepSessionFeeds } from '../feed/publisher.js';
import { processStartTime } from '../../../subagents/src/process-identity.js';

const now = Date.now(), old = new Date(now - 48 * 3600000);
const retainedFeed = `{"version":1,"sessionId":"fixture-owner","generation":"fixture-generation","revision":2,"updatedAt":1500,"owner":{"sessionId":"fixture-owner","generation":"fixture-generation","terminal":{"coreId":"fixture-core","terminalId":"fixture-terminal","address":"fixture-terminal","socket":"synthetic/core.sock","sessionNamespace":"fixture-namespace"},"cwd":"/__synthetic__/project","sessionFile":null,"name":"Fixture owner"},"placement":null,"lifecycle":"live","status":{"native":"done","effective":"done","message":null},"runs":{"rows":[{"id":"fixture-run-a","ownerSessionId":"fixture-owner","name":"Fixture alpha","status":"done","childMode":"rpc","canSteer":false,"startedAt":1000,"finishedAt":1400,"viewer":null,"result":"Fixture result"},{"id":"fixture-run-b","ownerSessionId":"fixture-owner","name":"Fixture beta","status":"done","childMode":"rpc","canSteer":false,"startedAt":1100,"finishedAt":1401,"viewer":null,"result":"Fixture result"},{"id":"fixture-run-c","ownerSessionId":"fixture-owner","name":"Fixture gamma","status":"done","childMode":"rpc","canSteer":false,"startedAt":900,"finishedAt":1200,"viewer":null,"result":"Fixture result"}],"total":3,"truncated":false},"todos":{"rows":[],"total":0,"truncated":false},"triggers":[],"pace":{"scope":"shared","used":null,"budget":null,"projected":null,"remaining":null,"periodStart":null,"periodEnd":null,"updatedAt":null,"unavailableReason":"unavailable"},"approvals":[],"notifications":[],"ipc":null,"errors":[]}`;
async function directory(onTestFinished: (callback: () => Promise<void>) => void) {
  const root = await mkdtemp(resolve('.spider/scratch/retained-feed-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  return root;
}
async function put(root: string, id: string, text: string, aged = true) {
  const dir = join(root, 'sessions', id); await mkdir(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, 'session.json'); await writeFile(file, text, { mode: 0o600 });
  if (aged) await utimes(file, old, old);
  return file;
}
async function writer(root: string, id: string, identity: string) {
  await mkdir(join(root, 'feed-writers'), { recursive: true, mode: 0o700 });
  await writeFile(join(root, 'feed-writers', `${id}.json`), JSON.stringify({ pid: process.pid, startIdentity: identity, generation: 'g' }), { mode: 0o600 });
}

it('shows a real old feed as ended without an error, then removes it in retention', async ({ onTestFinished }) => {
  const root = await directory(onTestFinished);
  const file = await put(root, 'fixture-owner', retainedFeed);
  const snapshot = await createSnapshots(root)({});
  expect(snapshot.errors).toEqual([]);
  expect(snapshot.changes[0]?.feed).toMatchObject({ version: 2, lifecycle: 'closed', ledger: { ready: false } });
  expect(await sweepSessionFeeds(root, { now, completedHours: 24 })).toMatchObject({ removed: 1 });
  await expect(lstat(file)).rejects.toMatchObject({ code: 'ENOENT' });
  expect((await createSnapshots(root)({})).errors).toEqual([]);
});

it('ignores and expires an old-format file even if its old contents are unreadable', async ({ onTestFinished }) => {
  const root = await directory(onTestFinished);
  const value = JSON.parse(retainedFeed); value.todos = { rows: 'unreadable' };
  const file = await put(root, 'fixture-owner', JSON.stringify(value));
  const snapshot = await createSnapshots(root)({});
  expect(snapshot.errors).toEqual([]);
  expect(snapshot.entries).toEqual([]);
  expect(await sweepSessionFeeds(root, { now, completedHours: 24 })).toMatchObject({ removed: 1 });
  await expect(lstat(file)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('keeps an old feed when its writer is live or its writer record cannot be verified', async ({ onTestFinished }) => {
  const root = await directory(onTestFinished);
  const file = await put(root, 'fixture-owner', retainedFeed);
  await writer(root, 'fixture-owner', processStartTime(process.pid)!);
  expect(await sweepSessionFeeds(root, { now, completedHours: 24 })).toMatchObject({ removed: 0 });
  await writeFile(join(root, 'feed-writers', 'fixture-owner.json'), '{', { mode: 0o600 });
  expect(await sweepSessionFeeds(root, { now, completedHours: 24 })).toMatchObject({ removed: 0 });
  expect((await lstat(file)).isFile()).toBe(true);
});

it('removes an unreadable old feed after its writer is known dead', async ({ onTestFinished }) => {
  const root = await directory(onTestFinished), id = 'dead';
  const file = await put(root, id, '{');
  await writer(root, id, 'a-different-process-start');
  expect((await createSnapshots(root)({})).errors).toEqual([{ source: id, message: 'Unavailable: invalid feed' }]);
  expect(await sweepSessionFeeds(root, { now, completedHours: 24 })).toMatchObject({ removed: 1 });
  await expect(lstat(file)).rejects.toMatchObject({ code: 'ENOENT' });
  expect((await createSnapshots(root)({})).errors).toEqual([]);
});

it('keeps unreadable feeds that are fresh or have a live or unknown writer', async ({ onTestFinished }) => {
  const root = await directory(onTestFinished);
  const live = await put(root, 'live', '{');
  const unknown = await put(root, 'unknown', '{');
  const fresh = await put(root, 'fresh', '{', false);
  const recentHeartbeat = await put(root, 'recent-heartbeat', '{');
  await writeFile(join(root, 'sessions', 'recent-heartbeat', 'heartbeat.json'), '{}', { mode: 0o600 });
  await writer(root, 'live', processStartTime(process.pid)!);
  await writer(root, 'fresh', 'a-different-process-start');
  await writer(root, 'recent-heartbeat', 'a-different-process-start');
  expect(await sweepSessionFeeds(root, { now, completedHours: 24 })).toMatchObject({ removed: 0 });
  for (const file of [live, unknown, fresh, recentHeartbeat]) expect((await lstat(file)).isFile()).toBe(true);
});
