// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { expect, it } from 'vitest';
import { lstat, mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createSnapshots } from '../feed/reader.js';
import { sweepSessionFeeds } from '../feed/publisher.js';
import { processStartTime } from '../../../subagents/src/process-identity.js';

const now = Date.now(), old = new Date(now - 48 * 3600000);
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
  const text = await readFile(new URL('./fixtures/pane-release-n/retained-feed.json', import.meta.url), 'utf8');
  const file = await put(root, 'fixture-owner', text);
  const snapshot = await createSnapshots(root)({});
  expect(snapshot.errors).toEqual([]);
  expect(snapshot.changes[0]?.feed).toMatchObject({ version: 2, lifecycle: 'closed', ledger: { ready: false } });
  expect(await sweepSessionFeeds(root, { now, completedHours: 24 })).toMatchObject({ removed: 1 });
  await expect(lstat(file)).rejects.toMatchObject({ code: 'ENOENT' });
  expect((await createSnapshots(root)({})).errors).toEqual([]);
});

it('ignores and expires an old-format file even if its old contents are unreadable', async ({ onTestFinished }) => {
  const root = await directory(onTestFinished);
  const text = await readFile(new URL('./fixtures/pane-release-n/retained-feed.json', import.meta.url), 'utf8');
  const value = JSON.parse(text); value.todos = { rows: 'unreadable' };
  const file = await put(root, 'fixture-owner', JSON.stringify(value));
  const snapshot = await createSnapshots(root)({});
  expect(snapshot.errors).toEqual([]);
  expect(snapshot.entries).toEqual([]);
  expect(await sweepSessionFeeds(root, { now, completedHours: 24 })).toMatchObject({ removed: 1 });
  await expect(lstat(file)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('keeps an old feed when its writer is live or its writer record cannot be verified', async ({ onTestFinished }) => {
  const root = await directory(onTestFinished);
  const text = await readFile(new URL('./fixtures/pane-release-n/retained-feed.json', import.meta.url), 'utf8');
  const file = await put(root, 'fixture-owner', text);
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
