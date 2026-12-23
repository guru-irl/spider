// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { afterEach, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { mkdir, mkdtemp, readFile, rename, rm, stat, writeFile, chmod, readdir, symlink, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { execFile } from 'node:child_process';
import * as publisher from '../feed/publisher.js';
import * as writer from '../feed/writer.js';
import * as codec from '../../assets/shared/feed.js';
import { createSnapshots } from '../feed/reader.js';
import { panelSessionState, projectSpaceNotifications } from '../../assets/mods/spider-panel/data.js';
import type { Owner, SessionFeed } from '../contracts.js';
let root: string | undefined;
afterEach(async () => { vi.restoreAllMocks(); if (root) await rm(root, { recursive: true, force: true }); root = undefined; });
async function fixture(): Promise<SessionFeed> {
  const scratch = resolve('.spider/scratch'); await mkdir(scratch, { recursive: true }); root = await mkdtemp(join(scratch, 'feed-heartbeat-'));
  const owner: Owner = { sessionId: 'planner' as Owner['sessionId'], generation: 'g' as Owner['generation'], terminal: { coreId: 'fixture' as Owner['terminal']['coreId'], terminalId: 't1' as Owner['terminal']['terminalId'], address: 't1' as Owner['terminal']['address'], socket: join(root, 'core.sock'), sessionNamespace: 'fixture' }, cwd: root, sessionFile: null, name: null };
  return { version: 2, sessionId: owner.sessionId, generation: owner.generation, revision: 1, updatedAt: 1000, owner, placement: null, lifecycle: 'live', status: { native: null, effective: null, message: null }, runs: { rows: [], total: 0, truncated: false }, ledger: { ready: true, active: 0, paused: 0, ended: 0, due: 0, review: 0, total: 0, staleReport: false, rows: [], truncated: false }, triggers: [], pace: { scope: 'shared', used: null, budget: null, projected: null, remaining: null, periodStart: null, periodEnd: null, updatedAt: null, unavailableReason: 'fixture' }, approvals: [], notifications: [], ipc: null, errors: [] };
}
const file = (name = 'session.json') => join(root!, 'sessions', 'planner', name);
it('keeps the last heartbeat across a replacement during a read but still expires it', async ({ onTestFinished }) => {
  const feed = await fixture(), now = Date.now();
  feed.updatedAt = now - 30_000;
  feed.needs = { openDecisions: 1, waiting: true, decision: { id: 'd', at: now - 3_000, preview: 'Choose' } };
  await mkdir(join(root!, 'sessions', 'planner'), { recursive: true });
  await writeFile(file(), JSON.stringify(feed), { mode: 0o600 });
  const heartbeat = (at: number) => JSON.stringify({ version: 1, sessionId: 'planner', generation: 'g', updatedAt: at });
  const lastGood = now - 2_000;
  await writeFile(file('heartbeat.json'), heartbeat(lastGood), { mode: 0o600 });
  const snapshot = createSnapshots(root!);
  expect((await snapshot({})).entries[0].updatedAt).toBe(lastGood);
  await writeFile(file('heartbeat.next'), heartbeat(now), { mode: 0o600 });
  const originalOpen = fs.promises.open;
  let replaced = false;
  const openSpy = vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
    const handle = await originalOpen(...args);
    if (String(args[0]) === file('heartbeat.json')) {
      const read = handle.read.bind(handle);
      handle.read = (async (...readArgs: Parameters<typeof handle.read>) => {
        const result = await read(...readArgs);
        if (!replaced) { replaced = true; await rename(file('heartbeat.next'), file('heartbeat.json')); }
        return result;
      }) as typeof handle.read;
    }
    return handle;
  });
  syncBuiltinESMExports();
  const restore = () => { openSpy.mockRestore(); syncBuiltinESMExports(); };
  onTestFinished(restore);
  const during = await snapshot({});
  restore();
  expect(replaced).toBe(true);
  expect(during.entries[0].updatedAt).toBe(lastGood);
  const effective = { ...during.changes[0].feed, updatedAt: during.entries[0].updatedAt };
  const scope = { spaces: [{ id: 'work', tabs: [{ id: 'tab' }] }], panes: [{ terminal: 't1', tab: 'tab' }], terminals: [{ address: 't1', state: 'live', labels: {} }], liveOwners: new Set(['planner']) };
  expect(projectSpaceNotifications({ feeds: [effective], space: { id: 'work', name: 'Work' }, scope, now, read: 'ready', errors: [] }).rows).toHaveLength(1);
  await rm(file('heartbeat.json'));
  await writeFile(file(), JSON.stringify({ ...feed, revision: 2, status: { ...feed.status, message: 'changed' } }), { mode: 0o600 });
  expect((await snapshot({})).entries[0].updatedAt).toBe(lastGood);
  const expired = (await snapshot({})).entries[0].updatedAt;
  expect(panelSessionState({ ...feed, updatedAt: expired }, lastGood + 20_001)).toBe('disconnected');
  const next = { ...feed, generation: 'new', owner: { ...feed.owner, generation: 'new' }, revision: 3 };
  await writeFile(file(), JSON.stringify(next), { mode: 0o600 });
  expect((await snapshot({})).entries[0].updatedAt).toBe(feed.updatedAt);
});

it('does not churn directory metadata when the directory is already private', async () => {
  await fixture(); await publisher.privateDirectory(root!); const before = await stat(root!);
  await publisher.privateDirectory(root!);
  expect((await stat(root!)).ctimeMs).toBe(before.ctimeMs);
});
it('keeps content and its revision unchanged when only heartbeat time and snapshot revision advance', async () => {
  const feed = await fixture(); await publisher.publishSessionFeed(root!, feed);
  const before = await stat(file()), text = await readFile(file(), 'utf8');
  await publisher.publishSessionFeed(root!, { ...feed, revision: 2, updatedAt: 2000 });
  const after = await stat(file());
  expect(after.ino).toBe(before.ino);
  expect(after.mtimeMs).toBe(before.mtimeMs);
  expect(await readFile(file(), 'utf8')).toBe(text);
  expect(JSON.parse(await readFile(file('heartbeat.json'), 'utf8'))).toEqual({ version: 1, sessionId: 'planner', generation: 'g', updatedAt: 2000 });
  expect((await stat(file('heartbeat.json'))).mode & 0o777).toBe(0o600);
  expect(codec.parseFeed(text)?.revision).toBe(1);
});
it('publishes private feed rewrites without leaving temporary files', async () => {
  const feed = await fixture(); await publisher.publishSessionFeed(root!, feed);
  for (const revision of [2, 3, 4]) {
    await publisher.publishSessionFeed(root!, { ...feed, revision, updatedAt: revision * 1000, status: { ...feed.status, message: String(revision) } });
  }
  expect(JSON.parse(await readFile(file('heartbeat.json'), 'utf8')).updatedAt).toBe(4000);
  expect(codec.parseFeed(await readFile(file(), 'utf8'))?.revision).toBe(4);
  for (const destination of [file(), file('heartbeat.json')]) {
    expect((await stat(destination)).mode & 0o777).toBe(0o600);
  }
  expect((await readdir(join(root!, 'sessions', 'planner'))).sort()).toEqual(['heartbeat.json', 'session.json']);
});
it('recovers a leftover heartbeat staging file but refuses a symlink at that name', async ({ onTestFinished }) => {
  const feed = await fixture(); await publisher.publishSessionFeed(root!, feed);
  const originalRename = fs.promises.rename, originalRm = fs.promises.rm;
  let leftover = '';
  const renameSpy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (source, destination) => {
    if (String(destination) === file('heartbeat.json')) { leftover = String(source); throw Object.assign(new Error('rename failed'), { code: 'EIO' }); }
    return originalRename(source, destination);
  });
  const rmSpy = vi.spyOn(fs.promises, 'rm').mockImplementation(async (path, options) => {
    if (String(path) === leftover) throw Object.assign(new Error('cleanup failed'), { code: 'EIO' });
    return originalRm(path, options);
  });
  syncBuiltinESMExports();
  const restore = () => { renameSpy.mockRestore(); rmSpy.mockRestore(); syncBuiltinESMExports(); };
  onTestFinished(restore);
  await expect(publisher.publishSessionHeartbeat(root!, feed.owner, 3000)).rejects.toThrow();
  restore();
  await unlink(leftover);
  const target = join(root!, 'target'); await writeFile(target, 'untouched'); await symlink(target, leftover);
  await expect(publisher.publishSessionHeartbeat(root!, feed.owner, 3000)).rejects.toThrow();
  expect(await readFile(target, 'utf8')).toBe('untouched');
  await unlink(leftover); await writeFile(leftover, 'abandoned', { mode: 0o600 });
  await publisher.publishSessionHeartbeat(root!, feed.owner, 3000);
  expect(JSON.parse(await readFile(file('heartbeat.json'), 'utf8')).updatedAt).toBe(3000);
  expect((await readdir(join(root!, 'sessions', 'planner'))).sort()).toEqual(['heartbeat.json', 'session.json']);
});
it('still publishes a changed status and a terminal closed snapshot', async () => {
  const feed = await fixture(); await publisher.publishSessionFeed(root!, feed);
  await publisher.publishSessionFeed(root!, { ...feed, revision: 2, updatedAt: 2000, status: { ...feed.status, effective: 'working' } });
  expect(codec.parseFeed(await readFile(file(), 'utf8'))).toMatchObject({ revision: 2, updatedAt: 2000, status: { effective: 'working' } });
  await publisher.publishSessionFeed(root!, { ...feed, revision: 3, updatedAt: 3000, lifecycle: 'closed' });
  expect(codec.parseFeed(await readFile(file(), 'utf8'))).toMatchObject({ revision: 3, lifecycle: 'closed' });
  expect(await readdir(join(root!, 'sessions', 'planner'))).toEqual(['session.json']);
});
it('repairs removed, replaced or public content instead of trusting an old cached publication', async () => {
  const feed = await fixture(); await publisher.publishSessionFeed(root!, feed);
  for (const change of [() => rm(file()), () => writeFile(file(), '{broken'), () => chmod(file(), 0o644)]) {
    await change(); await publisher.publishSessionFeed(root!, { ...feed, revision: 2, updatedAt: 2000 });
    expect(codec.parseFeed(await readFile(file(), 'utf8'))?.sessionId).toBe('planner');
    expect((await stat(file())).mode & 0o777).toBe(0o600);
  }
});
it('does not churn control-file metadata for an already renewed unchanged snapshot', async () => {
  const feed = await fixture(); await publisher.publishSessionFeed(root!, feed);
  await publisher.publishSessionHeartbeat(root!, feed.owner, 2000);
  const [name] = await readdir(join(root!, 'locks')), directory = join(root!, 'locks', name!);
  const before = await stat(directory);
  await publisher.publishSessionFeed(root!, { ...feed, revision: 2, updatedAt: 2000 });
  expect((await stat(directory)).ctimeMs).toBe(before.ctimeMs);
  expect(JSON.parse(await readFile(file(), 'utf8')).revision).toBe(1);
});
it('does not claim a missing writer record for a rejected heartbeat generation', async () => {
  const feed = await fixture(); await publisher.publishSessionFeed(root!, feed);
  const writer = join(root!, 'feed-writers/planner.json'); await rm(writer);
  await expect(publisher.publishSessionHeartbeat(root!, { ...feed.owner, generation: 'other' as Owner['generation'] }, 6000)).rejects.toMatchObject({ code: 'feed-writer-occupied' });
  await expect(stat(writer)).rejects.toMatchObject({ code: 'ENOENT' });
  await publisher.publishSessionHeartbeat(root!, feed.owner, 6000);
  expect(JSON.parse(await readFile(writer, 'utf8')).generation).toBe('g');
});
it('refreshes liveness independently without touching session content', async () => {
  const feed = await fixture(); await publisher.publishSessionFeed(root!, feed);
  const before = await stat(file());
  await publisher.publishSessionHeartbeat(root!, feed.owner, 3000);
  expect((await stat(file())).ino).toBe(before.ino);
  expect(JSON.parse(await readFile(file('heartbeat.json'), 'utf8')).updatedAt).toBe(3000);
  await expect(publisher.publishSessionHeartbeat(root!, { ...feed.owner, generation: 'other' as Owner['generation'] }, 4000)).rejects.toMatchObject({ code: 'feed-writer-occupied' });
  expect(JSON.parse(await readFile(file('heartbeat.json'), 'utf8')).generation).toBe('g');
});
it('does not renew the timestamp of a closed feed', async () => {
  const feed = await fixture(); await publisher.publishSessionFeed(root!, { ...feed, lifecycle: 'closed' });
  await publisher.publishSessionHeartbeat(root!, feed.owner, 3000);
  expect(await readdir(join(root!, 'sessions', 'planner'))).toEqual(['session.json']);
});
it('retains a recently renewed dead writer and removes its expired sidecar with the feed', async () => {
  const feed = await fixture(); await publisher.publishSessionFeed(root!, feed);
  await publisher.publishSessionHeartbeat(root!, feed.owner, 3601000);
  const deadPid = await new Promise<number>((resolvePid, reject) => execFile(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { env: { ...process.env, TMPDIR: root } }, (error, stdout) => error ? reject(error) : resolvePid(Number(stdout))));
  await writeFile(join(root!, 'feed-writers', 'planner.json'), JSON.stringify({ pid: deadPid, startIdentity: 'exited-fixture', generation: 'g' }));
  expect(await publisher.sweepSessionFeeds(root!, { now: 3602000, completedHours: 1 })).toMatchObject({ removed: 0 });
  expect(await publisher.sweepSessionFeeds(root!, { now: 7202000, completedHours: 1 })).toMatchObject({ removed: 1 });
  expect(await readdir(join(root!, 'sessions'))).toEqual([]);
});
it('uses a matching heartbeat while old, malformed and different-generation sidecars fall back to the feed', async () => {
  const feed = await fixture(); await publisher.publishSessionFeed(root!, feed);
  const read = async () => codec.applyFeedHeartbeat(feed, await readFile(file('heartbeat.json'), 'utf8').catch(() => null));
  const fresh = await read();
  expect(fresh.updatedAt).toBe(1000);
  await writeFile(file('heartbeat.json'), JSON.stringify({ version: 1, sessionId: 'planner', generation: 'g', updatedAt: 9000 }));
  expect((await read()).updatedAt).toBe(9000);
  expect(feed.updatedAt).toBe(1000);
  for (const value of ['{broken', JSON.stringify({ version: 1, sessionId: 'planner', generation: 'other', updatedAt: 9000 }), JSON.stringify({ version: 1, sessionId: 'foreign', generation: 'g', updatedAt: 9000 }), JSON.stringify({ version: 1, sessionId: 'planner', generation: 'g', updatedAt: -1 }), JSON.stringify({ version: 1, sessionId: 'planner', generation: 'g', updatedAt: 9000, padding: 'x'.repeat(1024) }), JSON.stringify({ version: 1, sessionId: 'planner', generation: 'g', updatedAt: 9000, padding: '🙂'.repeat(250) }), 'x'.repeat(2048)]) {
    await writeFile(file('heartbeat.json'), value);
    expect((await read()).updatedAt).toBe(1000);
  }
  await rm(file('heartbeat.json'));
  expect((await read()).updatedAt).toBe(1000);
  expect(codec.applyFeedHeartbeat({ ...feed, lifecycle: 'closed' }, JSON.stringify({ version: 1, sessionId: 'planner', generation: 'g', updatedAt: 9000 })).updatedAt).toBe(1000);
});

it('skips a heartbeat while the same session has a content write in progress', async () => {
  const feed = await fixture(); await publisher.publishSessionFeed(root!, feed);
  let release!: () => void, entered!: () => void;
  const gate = new Promise<void>(resolveGate => { release = resolveGate; });
  const ready = new Promise<void>(resolveReady => { entered = resolveReady; });
  const original = writer.withFeedWriterLock;
  const lock = vi.spyOn(writer, 'withFeedWriterLock').mockImplementationOnce((r, s, operation) => original(r, s, async () => { entered(); await gate; return operation(); }));
  const content = publisher.publishSessionFeed(root!, { ...feed, revision: 2, updatedAt: 3000, status: { ...feed.status, effective: 'working' } });
  await ready;
  let settled = false;
  const heartbeat = publisher.publishSessionHeartbeat(root!, feed.owner, 4000).then(() => { settled = true; });
  try {
    await vi.waitFor(() => expect(settled).toBe(true), { timeout: 200 });
    expect(lock).toHaveBeenCalledTimes(1);
  } finally { release(); await Promise.all([content, heartbeat]); }
  expect(codec.parseFeed(await readFile(file(), 'utf8'))).toMatchObject({ revision: 2, status: { effective: 'working' } });
  expect(JSON.parse(await readFile(file('heartbeat.json'), 'utf8')).updatedAt).toBe(3000);
});
it('collapses queued session publications into the latest trailing state', async () => {
  const feed = await fixture(); await publisher.publishSessionFeed(root!, feed);
  let release!: () => void, entered!: () => void;
  const gate = new Promise<void>(resolveGate => { release = resolveGate; });
  const ready = new Promise<void>(resolveReady => { entered = resolveReady; });
  const original = writer.withFeedWriterLock;
  const lock = vi.spyOn(writer, 'withFeedWriterLock').mockImplementationOnce((r, s, operation) => original(r, s, async () => { entered(); await gate; return operation(); }));
  const first = publisher.publishSessionFeed(root!, { ...feed, revision: 2, updatedAt: 2000, status: { ...feed.status, message: 'state-0' } }); await ready;
  const queued = Array.from({ length: 19 }, (_, i) => publisher.publishSessionFeed(root!, { ...feed, revision: i + 3, updatedAt: 3000 + i * 1000, status: { ...feed.status, message: `state-${i + 1}` } }));
  release(); await Promise.all([first, ...queued]);
  expect(lock).toHaveBeenCalledTimes(2);
  expect(codec.parseFeed(await readFile(file(), 'utf8'))).toMatchObject({ revision: 21, status: { message: 'state-19' } });
  expect(JSON.parse(await readFile(file('heartbeat.json'), 'utf8')).updatedAt).toBe(21000);
});

it.each([1, 2, 3, 4])('retains a publication arriving at drain completion after %i microtasks', async turns => {
  const feed = await fixture(); await publisher.publishSessionFeed(root!, feed);
  const original = writer.withFeedWriterLock;
  let trailing: Promise<void> | undefined, arrived!: () => void;
  const arrival = new Promise<void>(resolveArrival => { arrived = resolveArrival; });
  vi.spyOn(writer, 'withFeedWriterLock').mockImplementationOnce((r, s, operation) => original(r, s, operation).then(value => {
    const enqueue = (remaining: number) => {
      if (remaining) queueMicrotask(() => enqueue(remaining - 1));
      else { trailing = publisher.publishSessionFeed(root!, { ...feed, revision: 3, updatedAt: 3000, status: { ...feed.status, message: 'last' } }); arrived(); }
    };
    enqueue(turns); return value;
  }));
  await publisher.publishSessionFeed(root!, { ...feed, revision: 2, updatedAt: 2000, status: { ...feed.status, message: 'first' } });
  await arrival; await trailing;
  expect(codec.parseFeed(await readFile(file(), 'utf8'))).toMatchObject({ revision: 3, status: { message: 'last' } });
  expect(JSON.parse(await readFile(file('heartbeat.json'), 'utf8')).updatedAt).toBe(3000);
});
