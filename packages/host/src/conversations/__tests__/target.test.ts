import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { MessageChannel } from 'node:worker_threads';
import { afterEach, expect, it, vi } from 'vitest';
import { openDbAt, openDbReadOnly, openGlobal, paths, setGlobalDbPathForTests } from '@spider/db-core';
import { catchUpFile } from '@spider/context';
import { resolveTarget } from '../target';
import { bootConversationWorker } from '../worker-entry';

const roots: string[] = [];
const oldRoot = paths.globalRoot;
afterEach(() => {
  setGlobalDbPathForTests(null); paths.globalRoot = oldRoot; vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const base = resolve('.spider/scratch/conversation-target'); mkdirSync(base, { recursive: true });
  const root = mkdtempSync(join(base, 'fixture-')); roots.push(root);
  const cwd = join(root, 'workspace'); mkdirSync(cwd);
  const global = join(root, 'global'); paths.globalRoot = global; setGlobalDbPathForTests(join(global, 'spider.db'));
  vi.stubEnv('GIT_CEILING_DIRECTORIES', root);
  openGlobal();
  return { root, cwd, project: join(cwd, '.spider', 'project.db'), repo: join(cwd, '.spider', 'repo.db') };
}

async function catchUp(cwd: string, file: string) {
  const channel = new MessageChannel();
  bootConversationWorker(channel.port1, { resolveTarget });
  try {
    const received = new Promise<Array<{ type: string; reason?: string }>>(done => {
      const events: Array<{ type: string; reason?: string }> = [];
      channel.port2.on('message', event => { events.push(event); if (event.type === 'idle') done(events); });
    });
    channel.port2.postMessage({ type: 'catch-up', cwd, file });
    return await received;
  } finally { channel.port1.close(); channel.port2.close(); }
}

it.each(['unreadable', 'invalid header', 'different folder', 'existing repo'] as const)(
  'does not create a project when catch-up is skipped: %s', async reason => {
    const f = fixture(), file = join(f.root, 'session.jsonl');
    if (reason === 'invalid header') writeFileSync(file, 'not a session\n');
    if (reason === 'different folder') writeFileSync(file, JSON.stringify({ type: 'session', id: 'foreign', cwd: f.root, timestamp: '2026-01-01T00:00:00.000Z' }) + '\n');
    if (reason === 'existing repo') openDbAt(f.repo, 'repo').close();
    const events = await catchUp(f.cwd, file);
    expect(events.at(-1)?.type).toBe('idle');
    expect(events.some(event => event.reason === 'unreadable session file')).toBe(reason === 'unreadable' || reason === 'existing repo');
    expect(existsSync(f.project)).toBe(false);
    expect(existsSync(f.repo)).toBe(reason === 'existing repo');
    expect(openGlobal().prepare('SELECT count(*) AS n FROM projects').get()).toEqual({ n: 0 });
  },
);

it('does not create a project when the conversation is already indexed', async () => {
  const f = fixture(), file = join(f.root, 'session.jsonl'), timestamp = '2026-01-01T00:00:00.000Z';
  writeFileSync(file, [
    { type: 'session', id: 'fixture', cwd: f.cwd, timestamp },
    { type: 'message', id: 'first', timestamp, message: { role: 'user', content: 'first message' } },
  ].map(row => JSON.stringify(row) + '\n').join(''));
  const seed = openDbAt(f.repo, 'repo');
  try { expect((await catchUpFile(seed, file, { isMember: () => true })).inserted).toBe(1); }
  finally { seed.close(); }
  expect(await catchUp(f.cwd, file)).toEqual([{ type: 'idle', received: 1 }]);
  expect(existsSync(f.project)).toBe(false);
  expect(openGlobal().prepare('SELECT count(*) AS n FROM projects').get()).toEqual({ n: 0 });
  const snapshot = openDbReadOnly(f.repo)!;
  try { expect(snapshot.prepare('SELECT text FROM conversation_messages').all()).toEqual([{ text: 'first message' }]); }
  finally { snapshot.close(); }
});

it.each([false, true])('indexes a valid conversation on the first write (existing repo: %s)', async existingRepo => {
  const f = fixture(), file = join(f.root, 'session.jsonl'), timestamp = '2026-01-01T00:00:00.000Z';
  if (existingRepo) openDbAt(f.repo, 'repo').close();
  writeFileSync(file, [
    { type: 'session', id: 'fixture', cwd: f.cwd, timestamp },
    { type: 'message', id: 'first', timestamp, message: { role: 'user', content: 'first message' } },
  ].map(row => JSON.stringify(row) + '\n').join(''));
  expect(await catchUp(f.cwd, file)).toEqual([{ type: 'idle', received: 1 }]);
  expect(existsSync(f.project)).toBe(true); expect(existsSync(f.repo)).toBe(true);
  const db = openDbReadOnly(f.repo)!;
  try { expect(db.prepare('SELECT text FROM conversation_messages').all()).toEqual([{ text: 'first message' }]); }
  finally { db.close(); }
  expect(openGlobal().prepare('SELECT count(*) AS n FROM projects').get()).toEqual({ n: 1 });
});
