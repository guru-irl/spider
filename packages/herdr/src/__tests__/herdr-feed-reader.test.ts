// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile, readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { paths } from '@spider/db-core';
import { runPanelScene } from './acceptance/i.js';
import type { Owner, SessionFeed } from '../contracts.js';
import { createFeedReader, FEED_DISCONNECT_MS } from '../../assets/shared/feed.js';
import emptyRunName from './fixtures/empty-run-name.json' with { type: 'json' };
import { createSnapshots } from '../feed/reader.js';
import { indexPaneNavigation, sidebarActivity, sidebarActivitySources } from '../../assets/shared/navigation.js';

const openFault = vi.hoisted(() => ({ path: '', remaining: 0 }));
vi.mock('node:fs/promises', async importOriginal => {
  const real = await importOriginal<typeof import('node:fs/promises')>();
  return { ...real, open: (...args: Parameters<typeof real.open>) => {
    if (args[0] === openFault.path && openFault.remaining > 0) {
      openFault.remaining--; return Promise.reject(Object.assign(new Error('transient read'), { code: 'EIO' }));
    }
    return real.open(...args);
  } };
});

it('retries one failed feed read without disconnecting either row, but isolates two failures', async ({ onTestFinished }) => {
  const scratch = paths.scratch('worktree', process.cwd()); await mkdir(scratch, { recursive: true });
  const root = await mkdtemp(join(scratch, 'reader-transient-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const now = Date.now();
  const feeds = ['planner', 'worker'].map(id => {
    const owner: Owner = { sessionId: id as Owner['sessionId'], generation: 'g' as Owner['generation'], terminal: { coreId: 'core' as Owner['terminal']['coreId'], terminalId: id as Owner['terminal']['terminalId'], address: id as Owner['terminal']['address'], socket: join(root, 'socket'), sessionNamespace: 'fixture' }, cwd: root, sessionFile: null, name: id };
    const feed: SessionFeed = { version: 2, sessionId: owner.sessionId, generation: owner.generation, revision: 1, updatedAt: now, owner, placement: null, lifecycle: 'live', status: { native: 'idle', effective: 'idle', message: null },
      runs: { rows: [], total: 0, truncated: false }, ledger: { ready: false }, triggers: [], pace: { scope: 'shared', used: null, budget: null, projected: null, remaining: null, periodStart: null, periodEnd: null, updatedAt: null, unavailableReason: null }, approvals: [], notifications: [], ipc: null, errors: [] };
    return feed;
  });
  const writeFeeds = async (revision: number) => {
    for (const feed of feeds) {
      const directory = join(root, 'sessions', feed.sessionId); await mkdir(directory, { recursive: true });
      await writeFile(join(directory, 'session.json'), JSON.stringify({ ...feed, revision }), { mode: 0o600 });
    }
  };
  await writeFeeds(1);
  const snapshots = createSnapshots(root);
  const reader = createFeedReader({ nodePath: '/fixture/node', cliPath: '/fixture/cli.mjs', feedRoot: root }, {
    timer: { every: (ms, callback) => { const handle = setTimeout(callback, ms); return { cancel: () => clearTimeout(handle) }; } },
    exec: async () => ({ code: 0, stdout: JSON.stringify({ version: 1, port: 32000, pid: 1, token: 'a'.repeat(64) }), stderr: '' }),
    fetch: async (url, options) => ({ ok: true, json: async () => url.endsWith('/close') ? {} : snapshots(JSON.parse(options.body).known) }),
  });
  onTestFinished(() => reader.close());
  const rows = feeds.map(feed => ({ sessionId: feed.sessionId, generation: feed.generation, owner: feed.owner, updatedAt: now - 30_000,
    target: { ...feed.owner.terminal, alias: null, kind: 'session', sessionId: feed.sessionId, generation: feed.generation, machineId: null, createdMs: now - 60_000, identityLabels: {} },
    machineKey: 'core', children: [], consoles: [], unavailableReason: null }));
  const index = indexPaneNavigation({ rows, presentations: [] } as any);
  const status = (result: { feeds: SessionFeed[] }) => {
    const input = { feeds: result.feeds, terminals: feeds.map(feed => ({ address: feed.sessionId, state: 'live', labels: { session: feed.sessionId } })),
      contract: { labels: { session: 'session', kind: 'kind', ownerCore: 'ownerCore', ownerTerminal: 'ownerTerminal', ownerGeneration: 'ownerGeneration' } } };
    const check = sidebarActivitySources(index, input as any, 'core', now, reader.contentTimes(), null, null)!;
    return Object.fromEntries([...sidebarActivity(check.choices, result.feeds)].map(([id, activity]) => [id, activity.status]));
  };
  expect(status(await reader.read())).toEqual({ planner: 'idle', worker: 'idle' });
  openFault.path = join(root, 'sessions', 'planner', 'session.json'); openFault.remaining = 1;
  onTestFinished(() => { openFault.path = ''; openFault.remaining = 0; });
  await writeFeeds(2);
  const once = await reader.read();
  expect(once.errors).toEqual([]);
  expect(status(once)).toEqual({ planner: 'idle', worker: 'idle' });
  openFault.remaining = 2; await writeFeeds(3);
  const twice = await reader.read();
  expect(twice.errors).toEqual([{ source: 'planner', message: 'EIO' }]);
  expect(status(twice)).toEqual({ planner: 'disconnected', worker: 'idle' });
});
it('keeps the newer cache and lease when a lost snapshot settles late', async ({ onTestFinished }) => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(100_000);
  onTestFinished(() => clock.mockRestore());
  let starts = 0, requests = 0, finishOld!: (response: any) => void;
  const closes: string[] = [];
  const response = (name: string, known: boolean, ownerLive = false) => {
    const feed = { ...structuredClone(emptyRunName), updatedAt: Date.now(), owner: { ...emptyRunName.owner, name } };
    const entry = { source: feed.sessionId, stamp: name, updatedAt: feed.updatedAt, ownerLive };
    return { ok: true, json: async () => ({ version: 1, entries: [entry], changes: known ? [] : [{ ...entry, feed }], errors: [] }) };
  };
  const reader = createFeedReader({ nodePath: '/fixture/node', cliPath: '/fixture/cli.mjs', feedRoot: '/fixture/feeds' }, {
    timer: { every: () => ({ cancel() {} }) },
    exec: async () => ({ code: 0, stdout: JSON.stringify({ version: 1, port: 34567, pid: 1, token: (++starts === 1 ? 'a' : 'b').repeat(64) }), stderr: '' }),
    fetch: (url, options) => {
      if (url.endsWith('/close')) { closes.push(options.headers.authorization); return Promise.resolve({ ok: true, json: async () => ({}) }); }
      if (++requests === 1) return new Promise(resolve => { finishOld = resolve; });
      const body = JSON.parse(options.body);
      return Promise.resolve(response('Fresh', body.known[emptyRunName.sessionId] === 'Fresh', body.ownerTerminals?.includes(emptyRunName.owner.terminal.address) === true));
    },
  });
  onTestFinished(async () => { finishOld?.(response('Stale', false)); await reader.close(); });
  const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
  void reader.read().catch(() => {}); await flush();
  clock.mockReturnValue(100_000 + FEED_DISCONNECT_MS + 1);
  const fresh = reader.read(); void fresh.catch(() => {}); await flush();
  expect(starts).toBe(2);
  expect((await fresh).feeds[0].owner.name).toBe('Fresh');
  finishOld(response('Stale', false)); await flush();
  expect([...reader.stamps().values()]).toEqual(['Fresh']);
  expect((await reader.read()).feeds[0].owner.name).toBe('Fresh');
  const [present, absent] = await Promise.all([
    reader.read({ ownerTerminals: [emptyRunName.owner.terminal.address] }),
    reader.read({ ownerTerminals: [] }),
  ]);
  expect([...present.liveOwners]).toEqual([emptyRunName.sessionId]);
  expect([...absent.liveOwners]).toEqual([]);
  expect(closes).toEqual([`Bearer ${'a'.repeat(64)}`]);
});

it('reader snapshots keep legacy run statuses and omit retired notices', async ({ onTestFinished }) => {
  const scratch = paths.scratch('worktree', process.cwd()); await mkdir(scratch, { recursive: true });
  const root = await mkdtemp(join(scratch, 'intentional-reader-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const owner: Owner = { sessionId: 'owner' as never, generation: 'g' as never, terminal: { coreId: 'core' as never, terminalId: 'owner' as never, address: 'owner' as never, socket: join(root, 'socket'), sessionNamespace: 'fixture' }, cwd: root, sessionFile: null, name: 'Owner' };
  const base = { createdAt: Date.now(), title: 'Owner', body: 'Choose a fix', scope: 'session' as const, sessionId: owner.sessionId, ownerAddress: owner.terminal.address };
  const feed: SessionFeed = { version: 2, sessionId: owner.sessionId, generation: owner.generation, revision: 1, updatedAt: Date.now(), owner, placement: null, lifecycle: 'live', status: { native: null, effective: null, message: null },
    runs: { rows: [{ id: 'run' as never, ownerSessionId: owner.sessionId, name: 'Choose', status: 'waiting', childMode: 'rpc', canSteer: true, startedAt: 1, finishedAt: null, viewer: null, result: null }], total: 1, truncated: false },
    ledger: { ready: true, active: 0, paused: 0, ended: 0, due: 0, review: 0, total: 0, staleReport: false, rows: [], truncated: false }, triggers: [], pace: { scope: 'shared', used: null, budget: null, projected: null, remaining: null, periodStart: null, periodEnd: null, updatedAt: null, unavailableReason: null }, approvals: [],
    notifications: [{ ...base, id: 'notice-1', kind: 'intentional', urgency: 'attention', runId: null, action: { kind: 'focus-owner', sessionId: owner.sessionId, address: owner.terminal.address } },
      { ...base, id: 'job-1', kind: 'job-result', action: { kind: 'focus-owner', sessionId: owner.sessionId, address: owner.terminal.address } },
      { ...base, id: 'old', kind: 'escalation', action: { kind: 'focus-owner', sessionId: owner.sessionId, address: owner.terminal.address } }], ipc: null, errors: [] };
  const directory = join(root, 'sessions', owner.sessionId); await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'session.json'), JSON.stringify(feed), { mode: 0o600 });
  const snapshot = await createSnapshots(root)({});
  expect(snapshot.errors).toEqual([]);
  expect(snapshot.version).toBe(1);
  expect(snapshot.changes[0].feed).toMatchObject({ version: 2, ledger: { ready: true } });
  expect(snapshot.changes[0].feed.notifications.map(notice => notice.id)).toEqual(['notice-1', 'job-1']);
  expect(snapshot.changes[0].feed.runs.rows).toEqual([expect.objectContaining({ status: 'running', waiting: true })]);

  const reader = createFeedReader({ nodePath: '/fixture/node', cliPath: '/fixture/cli.mjs', feedRoot: root }, {
    timer: { every: (ms, callback) => { const handle = setTimeout(callback, ms); return { cancel: () => clearTimeout(handle) }; } },
    exec: async () => ({ code: 0, stdout: JSON.stringify({ version: 1, port: 32000, pid: 1, token: 'a'.repeat(64) }), stderr: '' }),
    fetch: async () => ({ ok: true, json: async () => structuredClone(snapshot) }),
  });
  onTestFinished(() => reader.close());
  expect((await reader.read()).feeds[0].runs.rows).toEqual(feed.runs.rows);
});

it('does not wait for an earlier launch during close and closes a late acknowledgement', async () => {
  let release!: (reply: { code: number; stdout: string; stderr: string }) => void;
  const requests: string[] = [];
  const reader = createFeedReader({ nodePath: '/fixture/node', cliPath: '/fixture/cli.mjs', feedRoot: '/fixture/feeds' }, {
    timer: { every: (ms, callback) => { const handle = setTimeout(callback, ms); return { cancel: () => clearTimeout(handle) }; } },
    exec: () => new Promise(resolve => { release = resolve; }),
    fetch: async url => { requests.push(url); return { ok: true, json: async () => ({ ok: true }) }; },
  });
  const reading = reader.read().then(() => null, error => error.message);
  let done = false; const closing = reader.close().then(() => { done = true; });
  try { await Promise.resolve(); await Promise.resolve(); expect(done).toBe(true); }
  finally { release({ code: 0, stdout: JSON.stringify({ version: 1, port: 34567, pid: 1, token: '0'.repeat(64) }), stderr: '' }); await closing; }
  expect(await reading).toBe('Feed reader closed');
  expect(requests).toEqual(['http://127.0.0.1:34567/close']);
});
it('refreshes the panel after the first reader request hangs', async () => {
  const owner: Owner = { sessionId: 'planner' as Owner['sessionId'], generation: 'g' as Owner['generation'], terminal: { coreId: 'core' as Owner['terminal']['coreId'], terminalId: 't1' as Owner['terminal']['terminalId'], address: 't1' as Owner['terminal']['address'], socket: '/fixture/core.sock', sessionNamespace: 'fixture' }, cwd: '/fixture', sessionFile: null, name: null };
  const feed: SessionFeed = { version: 2, sessionId: owner.sessionId, generation: owner.generation, revision: 1, updatedAt: 1, owner, placement: null, lifecycle: 'live', status: { native: null, effective: null, message: null }, runs: { rows: [], total: 0, truncated: false }, ledger: { ready: true, active: 0, paused: 0, ended: 0, due: 0, review: 0, total: 0, staleReport: false, rows: [], truncated: false }, triggers: [], pace: { scope: 'shared', used: null, budget: null, projected: null, remaining: null, periodStart: null, periodEnd: null, updatedAt: null, unavailableReason: 'fixture' }, approvals: [], notifications: [], ipc: null, errors: [] };
  const output = await runPanelScene<{ loading: boolean; sessions: string[] }>(`
    const request=context.fetch;let hang=true, signal;
    const reached=new Promise(resolve=>{signal=resolve;});
    context.fetch=(url,options)=>{
      if(hang&&url.endsWith('/snapshot')) {hang=false;signal();return new Promise(()=>{});}
      return request(url,options);
    };
    initView(panel,cx);
    await reached;
    timers.filter(timer=>!timer.cancelled).at(-1).f(cx);
    await tasks[0];
    const result={loading:panel.reloading,sessions:panel.feeds.map(feed=>feed.sessionId)};
    await panel.close();console.log(JSON.stringify(result));`, feed);
  expect(output).toEqual({ loading: false, sessions: ['planner'] });
});

it('starts one reader for repeated panel reloads and stops it when the panel closes', async () => {
  const scratch = resolve('.spider/scratch'); await mkdir(scratch, { recursive: true });
  const root = await mkdtemp(join(scratch, 'reader-panel-'));
  try {
    const owner: Owner = { sessionId: 'planner' as Owner['sessionId'], generation: 'g' as Owner['generation'], terminal: { coreId: 'fixture' as Owner['terminal']['coreId'], terminalId: 't1' as Owner['terminal']['terminalId'], address: 't1' as Owner['terminal']['address'], socket: join(root, 'core.sock'), sessionNamespace: 'fixture' }, cwd: root, sessionFile: null, name: null };
    const feed: SessionFeed = { version: 2, sessionId: owner.sessionId, generation: owner.generation, revision: 1, updatedAt: Date.now(), owner, placement: null, lifecycle: 'live', status: { native: null, effective: null, message: null }, runs: { rows: [], total: 0, truncated: false }, ledger: { ready: true, active: 0, paused: 0, ended: 0, due: 0, review: 0, total: 0, staleReport: false, rows: [], truncated: false }, triggers: [], pace: { scope: 'shared', used: null, budget: null, projected: null, remaining: null, periodStart: null, periodEnd: null, updatedAt: null, unavailableReason: 'fixture' }, approvals: [], notifications: [], ipc: null, errors: [] };
    await mkdir(join(root, 'sessions', 'planner'), { recursive: true }); await writeFile(join(root, 'sessions', 'planner', 'session.json'), JSON.stringify(feed), { mode: 0o600 });
    const output = await runPanelScene<{ starts: number; sessions: string[]; left: string[] }>(`
      props.feedRoot=${JSON.stringify(root)};props.nodePath=process.execPath;props.cliPath=${JSON.stringify(resolve('dist/herdr/cli.mjs'))};
      api.nativeReader=true;
      const {execFile}=await import('node:child_process');let starts=0;
      api.exec=(command,args)=>{starts++;return new Promise((resolve,reject)=>execFile(command,args,{maxBuffer:8*1024*1024,env:{...process.env,TMPDIR:path.dirname(m.identifier)}},(error,stdout,stderr)=>error?reject(error):resolve({code:0,stdout,stderr})));};
      initView(panel,cx);await tasks[0];
      for(let i=0;i<5;i++)await panel.reload(cx);
      const sessions=panel.feeds.map(feed=>feed.sessionId);await panel.close();
      let left=[];try{left=await fs.readdir(path.join(props.feedRoot,'readers'));}catch{}
      console.log(JSON.stringify({starts,sessions,left}));`, feed);
    expect(output.sessions).toEqual(['planner']);
    expect(output.starts).toBe(1);
    expect(output.left).toEqual([]);
  } finally { await rm(root, { recursive: true, force: true }); }
}, 15000);
