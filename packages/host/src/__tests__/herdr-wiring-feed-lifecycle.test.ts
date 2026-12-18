// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { expect, it, onTestFinished, vi } from 'vitest';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createStopIntent } from '../shutdown-intent.js';
import { createProcessPresence } from '../../../herdr/src/sessions/presence.js';
import { dirname, join } from 'node:path';
import { openDbAt } from '@spider/db-core';
import { seedFeedLedger } from './herdr-wiring-fixture.js';
import { HerdrError } from '@spider/herdr/client/parse';
import { HerdrLabelContract } from '@spider/herdr';
import { applyFeedHeartbeat, FEED_DISCONNECT_MS, parseFeed } from '../../../herdr/assets/shared/feed.js';
import { projectAgentChildren } from '../../../herdr/assets/agents/children.js';
import * as publisher from '@spider/herdr/feed/publisher';
import * as hcModule from '@spider/herdr/client/hc';
import * as processIdentity from '../../../subagents/src/process-identity.js';
import { detachForReload, registerChild } from '../../../subagents/src/coordinators.js';
import { emitStatus } from '../../../subagents/src/run-events.js';
import { RunStore } from '../../../subagents/src/run-store.js';
import * as hostPorts from '../herdr/ports.js';
import * as jobHandoff from '@spider/herdr/jobs/handoff';
import { createClientFixture } from '../../../herdr/src/__tests__/testutil.js';
import { mountHerdr } from '../herdr/mount.js';

async function fixture(options: { admitted?: () => boolean; stopRequested?: () => boolean } = {}, beforeRead?: () => void) {
  let h: Awaited<ReturnType<typeof createClientFixture>> | undefined;
  let mount: ReturnType<typeof mountHerdr> | undefined;
  onTestFinished(async () => { try { await mount?.dispose(); } finally { try { await h?.close(); } finally { vi.restoreAllMocks(); vi.unstubAllEnvs(); } } });
  h = await createClientFixture();
  for (const [key, value] of Object.entries(h.localEnv)) if (value !== undefined && /^(HC_|XDG_|HERDR_)/.test(key)) vi.stubEnv(key, value);
  vi.stubEnv('SPIDER_GLOBAL_ROOT', join(h.root, 'global'));
  vi.stubEnv('PI_CODING_AGENT_DIR', join(h.root, 'agent'));
  vi.stubEnv('PI_SUBAGENT_CHILD', '0');
  vi.spyOn(processIdentity, 'processStartTime').mockReturnValue('fixture-start');
  vi.spyOn(hostPorts, 'coreStartedAt').mockResolvedValue(1);
  // The fixture has no jobs. Preserve the journal's writer transitions without
  // starting ps merely to identify this test process.
  vi.spyOn(jobHandoff, 'prepareJobRecovery').mockImplementation(async (journal, adopted) => {
    expect(journal.jobs).toEqual([]);
    const previous = journal.writer;
    journal.writer = adopted && previous ? { ...previous } : { pid: process.pid, startIdentity: 'fixture-start', shutdown: null };
    return previous !== undefined && previous.shutdown !== null;
  });
  const identity = { coreId: 'local-core' as never, socket: h.localSocket, sessionNamespace: h.namespace };
  const terminal = { ...identity, terminalId: 't1' as never, address: 't1' as never };
  const summary = { address: 't1' as never, parent: null, labels: {}, state: 'live' as const, status: null, exitCode: null, reason: null, signal: null, finishedAt: null };
  const client: ReturnType<typeof hcModule.createHcClient> = {
    identity: async () => identity, caller: async () => terminal, machines: async () => [], get: async () => summary,
    events: () => ({ ready: Promise.resolve(), lookup: async () => summary, subscribe: listener => {
      let active = true;
      queueMicrotask(() => { if (active) listener({ type: 'snapshot', seq: 0, terminals: [summary] }); });
      return () => { active = false; };
    }, dispose() {} }),
    run: async () => { throw new Error('unexpected launch'); }, read: async () => '', kill: async () => {}, rm: async () => {},
    setLabels: async () => {}, fileRead: async () => { throw new Error('unexpected read'); }, fileWrite: async () => { throw new Error('unexpected write'); },
    onMachineAvailable: () => () => {}, dispose() {},
  };
  vi.spyOn(hcModule, 'createHcClient').mockReturnValue(client);
  const globalRoot = join(h.root, 'global'), dbPath = join(h.root, 'runs.db'), globalPath = join(h.root, 'global.db');
  const config = { enabled: true, mode: 'core-only', core: { binary: h.hcBinary, config: join(h.root, 'core.toml') },
    agentDirectory: join(h.root, 'agent'), globalRoot, shellRc: join(h.root, 'shellrc'), spaces: [], machines: [],
    limits: { auxiliaryPanes: 2, completedRows: 50, completedHours: 24 }, retention: { foregroundDays: 7 }, admin: { wrappers: [] } };
  const hooks = new Map<string, Set<Function>>(), errors: unknown[] = [];
  const pi = { on(name: string, handler: Function) { if (!hooks.has(name)) hooks.set(name, new Set()); hooks.get(name)!.add(handler); return () => hooks.get(name)!.delete(handler); },
    getSessionName: () => null, registerTool() {}, registerShortcut() {}, sendMessage() {} };
  const ctx = { cwd: h.root, mode: 'rpc', hasUI: false, ui: { notify() {} },
    sessionManager: { getSessionId: () => 'owner-session', getSessionFile: () => undefined, getEntries: () => [], getBranch: () => [] } };
  const ledgerOwner = seedFeedLedger(dbPath, ctx.sessionManager.getSessionId());
  mount = mountHerdr(pi as never, { packageRoot: h.root, ...options, readConfig: async () => config as never, actionContext: () => ({}), reportError: error => errors.push(error),
    views: { agents: { open: async () => {} }, ledger: { handler: async () => {} }, usage: { handler: async () => {} }, memory: async () => {}, loop: { handler: async () => {} } },
    dataSource: { resolveRunDb: () => { beforeRead?.(); return { db: openDbAt(dbPath, 'worktree'), dbPath, ledgerOwner }; }, openApprovalDbs: () => ({ global: openDbAt(globalPath, 'global'), repo: null }),
      readUsage: async () => ({ snapshots: [], budget: undefined, correctedMonth: null, correctedWindow: null, updatedAt: null }), scheduler: { listTriggers: () => [], subscribe: () => () => {} } } });
  const emit = async (name: string, event: unknown) => { for (const handler of [...hooks.get(name) ?? []]) await handler(event, ctx); };
  await emit('session_start', { reason: 'startup' });
  expect(mount.enabled(), JSON.stringify(errors)).toBe(true);
  const feedPath = join(globalRoot, 'herdr/sessions/owner-session/session.json');
  const feed = JSON.parse(await readFile(feedPath, 'utf8'));
  expect(feed).toMatchObject({ version: 2, ledger: { ready: true, active: 0, rows: [] } });
  const presence = createProcessPresence(join(globalRoot, 'herdr'));
  return { mount, pi, ctx, emit, feedPath, errors, feed, presence, config, h, dbPath };
}

it.each(['new', 'resume', 'fork'] as const)('closes the old feed once on %s after host preparation', async reason => {
  const f = await fixture();
  const before = JSON.parse(await readFile(f.feedPath, 'utf8'));
  await f.mount.prepareSessionReplacement!();
  await f.emit('session_shutdown', { reason });
  const text = await readFile(f.feedPath, 'utf8'), feed = JSON.parse(text);
  expect(feed).toMatchObject({ sessionId: before.sessionId, generation: before.generation, revision: before.revision + 1, lifecycle: 'closed', closeReason: 'replaced', ipc: null });
  await f.emit('session_shutdown', { reason });
  expect(await readFile(f.feedPath, 'utf8')).toBe(text);
  expect(f.errors).toEqual([]);
});

async function runningChild(f: Awaited<ReturnType<typeof fixture>>, cancel: (store: RunStore, id: string) => void) {
  const sessionId = f.mount.owner()!.sessionId;
  const db = openDbAt(f.dbPath, 'worktree'), store = new RunStore(db);
  onTestFinished(async () => { try { await detachForReload(sessionId, { durableOnly: true }); } finally { db.close(); } });
  const { id } = store.create({ sessionId, agent: 'worker' });
  store.start(id);
  const kill = () => cancel(store, id);
  registerChild(sessionId, id, { pid: 0, wait: () => new Promise(() => {}), detach() {}, kill, killAsync: async () => kill() });
  emitStatus(db, { runId: id, sessionId, status: 'running' });
  await f.mount.drainRoamFeeds!();
  const readFeed = async () => JSON.parse(await readFile(f.feedPath, 'utf8'));
  expect((await readFeed()).runs.rows).toMatchObject([{ id, status: 'running' }]);
  return { sessionId, id, store, readFeed };
}

async function idleFixture(beforeRead?: () => void) {
  onTestFinished(() => { vi.useRealTimers(); });
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
  const timers = vi.spyOn(globalThis, 'setInterval');
  const f = await fixture({}, beforeRead);
  f.ctx.hasUI = true;
  // Deliver just the independent timer, not the simultaneous snapshot retry.
  const heartbeat = timers.mock.calls.filter(call => call[1] === 2000).at(-1)![0] as () => void;
  const refresh = () => {
    expect(f.mount.queueNotification(f.mount.owner()!.sessionId)).toBe(true);
    return f.mount.drainRoamFeeds!();
  };
  return { ...f, heartbeat, refresh };
}

it('lets a stale child disconnect after failed reads and resumes heartbeats on unchanged recovery', async () => {
  let failing = false;
  const f = await idleFixture(() => { if (failing) throw new Error('store unavailable'); });
  const { id } = await runningChild(f, (store, child) => { store.cancel(child); });
  const saved = await readFile(f.feedPath, 'utf8');
  const beats = vi.spyOn(publisher, 'publishSessionHeartbeat');
  const tick = async (ms: number) => {
    vi.setSystemTime(Date.now() + ms);
    const index = beats.mock.results.length;
    f.heartbeat();
    await beats.mock.results[index]?.value;
    const feed = applyFeedHeartbeat(parseFeed(await readFile(f.feedPath, 'utf8'))!,
      await readFile(join(dirname(f.feedPath), 'heartbeat.json'), 'utf8'));
    return projectAgentChildren([], [feed], feed.owner.terminal.address, HerdrLabelContract).find(row => row.key === id)?.status;
  };
  expect(await tick(FEED_DISCONNECT_MS + 1)).toBe('working');
  failing = true;
  await expect(f.refresh()).rejects.toThrow('store unavailable');
  expect(await tick(2000)).toBe('working');
  await expect(f.refresh()).rejects.toThrow('store unavailable');
  expect(await tick(FEED_DISCONNECT_MS + 1)).toBe('disconnected');
  expect(await tick(2000)).toBe('disconnected');
  failing = false;
  await f.refresh();
  expect(await readFile(f.feedPath, 'utf8')).toBe(saved);
  expect(await tick(FEED_DISCONNECT_MS + 1)).toBe('working');
});

it.each(['lock-occupied', 'unavailable'])('keeps a later %s outage when an earlier heartbeat finishes', async code => {
  const f = await idleFixture();
  const notify = vi.spyOn(f.ctx.ui, 'notify');
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  onTestFinished(() => { release(); });
  const heartbeat = vi.spyOn(publisher, 'publishSessionHeartbeat').mockReturnValueOnce(pending);
  f.heartbeat();
  expect(heartbeat).toHaveBeenCalledOnce();
  const write = vi.spyOn(publisher, 'publishSessionFeed').mockRejectedValue(new HerdrError(code, 'Publication failed'));
  Reflect.set(f.pi, 'getSessionName', () => 'Renamed');
  await f.emit('session_info_changed', {});
  expect(write).toHaveBeenCalledOnce();
  release();
  await f.mount.drainRoamFeeds!().catch(error => { expect(error).toMatchObject({ code: 'unavailable' }); });
  expect(notify).toHaveBeenCalledTimes(code === 'lock-occupied' ? 0 : 1);
  vi.setSystemTime(Date.now() + FEED_DISCONNECT_MS + 1);
  if (code === 'lock-occupied') {
    await f.refresh();
    expect(f.errors).toMatchObject([{ code: 'feed-write-stalled' }]);
  } else {
    await expect(f.refresh()).rejects.toMatchObject({ code });
  }
  expect(notify).toHaveBeenCalledOnce();
  f.heartbeat();
  expect(heartbeat).toHaveBeenCalledOnce();
});

it.each(['new', 'resume', 'fork'] as const)('saves the cancelled child in the final feed on %s', async reason => {
  const f = await fixture();
  const { sessionId, id, store, readFeed } = await runningChild(f, (store, id) => { store.cancel(id); });

  // Host runs these in this order; the real child coordinator commits cancellation.
  await f.mount.prepareSessionReplacement!();
  await detachForReload(sessionId, { durableOnly: true });
  await f.emit('session_shutdown', { reason });
  expect(store.get(id)?.status).toBe('cancelled');
  expect(await readFeed()).toMatchObject({ lifecycle: 'closed', closeReason: 'replaced', runs: { rows: [{ id, status: 'cancelled' }] } });
  expect(f.errors).toEqual([]);
});

it.each(['new', 'resume', 'fork'] as const)('closes the old feed on a direct %s shutdown', async reason => {
  const f = await fixture();
  const before = JSON.parse(await readFile(f.feedPath, 'utf8'));
  await f.emit('session_shutdown', { reason });
  expect(JSON.parse(await readFile(f.feedPath, 'utf8'))).toMatchObject({ revision: before.revision + 1, lifecycle: 'closed', closeReason: 'replaced' });
  expect(f.errors).toEqual([]);
});

it('reports replacement as replaced even if a stop was requested', async () => {
  const f = await fixture({ stopRequested: () => true });
  await f.mount.prepareSessionReplacement!();
  await f.emit('session_shutdown', { reason: 'resume' });
  expect(JSON.parse(await readFile(f.feedPath, 'utf8'))).toMatchObject({ lifecycle: 'closed', closeReason: 'replaced' });
  expect(f.errors).toEqual([]);
});

it('leaves the feed live on reload', async () => {
  const f = await fixture();
  const before = await readFile(f.feedPath, 'utf8');
  await f.emit('session_shutdown', { reason: 'reload' });
  expect(await readFile(f.feedPath, 'utf8')).toBe(before);
  await f.emit('session_start', { reason: 'reload' });
  const current = JSON.parse(await readFile(f.feedPath, 'utf8'));
  expect(current.lifecycle).toBe('live');
  expect(current.generation).not.toBe(JSON.parse(before).generation);
  f.config.enabled = false;
  await f.emit('session_start', { reason: 'reload' });
  expect(JSON.parse(await readFile(f.feedPath, 'utf8')).lifecycle).toBe('live');
  expect(f.errors).toEqual([]);
});


it('publishes one final closed feed without IPC when the session quits', async () => {
  const f = await fixture();
  await f.emit('session_shutdown', { reason: 'quit' });
  const text = await readFile(f.feedPath, 'utf8'), feed = JSON.parse(text);
  expect(f.feed).not.toHaveProperty('closeReason');
  expect(feed).toMatchObject({ sessionId: f.feed.sessionId, generation: f.feed.generation, revision: f.feed.revision + 1, lifecycle: 'closed', closeReason: 'quit', ipc: null });
  expect(feed.updatedAt).toBeGreaterThanOrEqual(f.feed.updatedAt);
  expect(existsSync(f.feed.ipc.address)).toBe(false); expect(await f.presence.list()).toEqual([]);
  await f.emit('session_shutdown', { reason: 'quit' });
  expect(await readFile(f.feedPath, 'utf8')).toBe(text);
  expect(f.errors).toEqual([]);
});

it('saves the cancelled child on quit without another live feed update', async () => {
  // Hold periodic refreshes. The durable child update has no local status event.
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  onTestFinished(() => { vi.useRealTimers(); });
  const f = await fixture();
  const { sessionId, id, store, readFeed } = await runningChild(f, (store, id) => { store.finish(id, { status: 'cancelled' }); });
  const before = await readFeed();
  await f.mount.prepareSessionQuit!();
  await detachForReload(sessionId, { durableOnly: true });
  expect(store.get(id)?.status).toBe('cancelled');
  expect(await readFeed()).toEqual(before);

  await f.emit('session_shutdown', { reason: 'quit' });
  expect(await readFeed()).toMatchObject({ lifecycle: 'closed', closeReason: 'quit', revision: before.revision + 1, ipc: null,
    runs: { rows: [{ id, status: 'cancelled' }], total: 1, truncated: false } });
  expect(f.errors).toEqual([]);
});

it('keeps stop intent per instance and ignores a missing context', () => {
  const first = createStopIntent(), second = createStopIntent();
  first.request(undefined); expect(first.requested()).toBe(false);
  first.request({ shutdown() {} }); expect(first.requested()).toBe(true);
  expect(second.requested()).toBe(false);
});

it('restores the previous stop intent if shutdown throws', () => {
  const intent = createStopIntent(), error = new Error('shutdown failed');
  const context = { shutdown() { expect(intent.requested()).toBe(true); throw error; } };
  expect(() => intent.request(context)).toThrow(error); expect(intent.requested()).toBe(false);
  intent.request({ shutdown() {} }); expect(() => intent.request(context)).toThrow(error); expect(intent.requested()).toBe(true);
});

it('publishes handoff after a spider-requested stop while admitted', async () => {
  const intent = createStopIntent(), f = await fixture({ admitted: () => true, stopRequested: intent.requested });
  let requestedAtShutdown = false, calls = 0;
  intent.request({ shutdown() { calls++; requestedAtShutdown = intent.requested(); } });
  expect(calls).toBe(1); expect(requestedAtShutdown).toBe(true);
  await f.mount.prepareSessionQuit!(); await f.emit('session_shutdown', { reason: 'quit' });
  expect(JSON.parse(await readFile(f.feedPath, 'utf8'))).toMatchObject({ lifecycle: 'closed', closeReason: 'handoff' });
  expect(f.errors).toEqual([]);
});

it('keeps the live feed and writer after a requested stop while frozen', async () => {
  let admitted = true;
  const f = await fixture({ admitted: () => admitted, stopRequested: () => true });
  const writerPath = join(f.config.globalRoot, 'herdr/feed-writers', `${f.feed.sessionId}.json`);
  const writer = JSON.parse(await readFile(writerPath, 'utf8'));
  admitted = false; await f.mount.prepareSessionQuit!(); await f.emit('session_shutdown', { reason: 'quit' });
  const feed = JSON.parse(await readFile(f.feedPath, 'utf8'));
  expect(feed.lifecycle).toBe('live'); expect(feed).not.toHaveProperty('closeReason');
  expect(JSON.parse(await readFile(writerPath, 'utf8'))).toEqual(writer); expect(f.errors).toEqual([]);
});

it('uses the configured feed root for IPC after reactivation', async () => {
  const f = await fixture();
  await f.emit('session_shutdown', { reason: 'reload' });
  vi.stubEnv('SPIDER_GLOBAL_ROOT', join(f.h.root, 'different-global'));
  await f.emit('session_start', { reason: 'startup' });
  const current = JSON.parse(await readFile(f.feedPath, 'utf8'));
  expect(current.ipc.address.startsWith(join(f.config.globalRoot, 'herdr/ipc') + '/')).toBe(true);
  expect(current.ipc.capabilityFile.startsWith(join(f.config.globalRoot, 'herdr/ipc') + '/')).toBe(true);
});
