import { piSessionId } from '../../../roam/src/__tests__/deploy-session-fixture.js';
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { mkdtemp, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { expect, it, onTestFinished, vi } from 'vitest';
import { beginPause, endPause } from '../../../roam/src/maintenance.js';
import { createProcessPresence, type PresenceMetadata } from '../sessions/presence.js';
import { createTerminalRegistry, hash, writePrivateJson } from '../sessions/registry.js';
import { createSessionLeases } from '../sessions/lease.js';
import { registerHerdrSessions } from '../sessions/register.js';
import { loadedBuildPresence } from '../../../host/src/roam/build-presence.js';
import { createHostSessionFixture } from '../../../host/src/__tests__/fixtures/pi-events.js';
import { registerAutoReload } from '../../../host/src/auto-reload.js';
import { LOADED_BUILD } from '../../../host/src/build-id.js';

it('publishes the loaded build and deploy protocol', async () => {
  const parent = resolve('.spider/scratch/h'); await mkdir(parent, { recursive: true });
  const root = await mkdtemp(join(parent, 'deploy-build-'));
  onTestFinished(async () => { await rm(root, { recursive: true, force: true }); });
  const store = createProcessPresence(root);
  await store.record({ pid: 301, startIdentity: 'birth', sessionFile: null, sessionName: null, kind: 'top-level', hcAddress: null, ...loadedBuildPresence() });
  const [live] = await store.list();
  expect(live.build).toEqual(LOADED_BUILD);
  expect(live.capabilities?.deploy).toBe(1);
});

it('rejects malformed metadata on write and read', async () => {
  const parent = resolve('.spider/scratch/h'); await mkdir(parent, { recursive: true });
  const root = await mkdtemp(join(parent, 'deploy-invalid-'));
  onTestFinished(async () => { await rm(root, { recursive: true, force: true }); });
  const store = createProcessPresence(root);
  const base = { pid: 302, startIdentity: 'birth', sessionFile: null, sessionName: null, kind: 'top-level' as const, hcAddress: null };
  const invalid = [
    { build: { sha: '', builtAt: 'time', version: 'v1', dirty: false } },
    { build: { sha: 'abc', builtAt: 'time', version: 'v1', dirty: false, extra: true } },
    { selection: { provider: 'bad provider', model: 'router', thinking: 'high' } },
    { selection: { provider: 'x'.repeat(129), model: 'router', thinking: 'high' } },
    { selection: { provider: 'fixture', model: 'bad\nmodel', thinking: 'high' } },
    { selection: { provider: 'fixture', model: 'router', thinking: 'wild' } },
    { selection: { provider: 'fixture', model: '', thinking: 'high' } },
    { selection: { provider: 'fixture', model: 'router', thinking: 'high', extra: true } },
    { capabilities: { deploy: '1' } },
    { turn: { active: false, since: 1, seq: 1 } },
    { turn: { active: false, since: 1, seq: 1, renewedAt: -1 } },
    { turn: { active: false, since: 1, seq: 1, renewedAt: 1.5 } },
  ];
  for (const thinking of ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']) {
    await store.record({ ...base, selection: { provider: 'provider/model:1', model: 'x'.repeat(128), thinking } });
    expect((await store.list())[0].selection?.thinking).toBe(thinking);
  }
  for (const metadata of invalid) {
    await expect(store.record({ ...base, ...metadata as unknown as PresenceMetadata })).rejects.toMatchObject({ code: 'invalid-process-presence' });
    await writePrivateJson(join(root, 'processes', `302-${hash('birth')}.json`), { version: 1, sessionId: null, mode: 'rpc', extensionArguments: [], ...base, ...metadata });
    await expect(store.list()).rejects.toMatchObject({ code: 'invalid-process-presence' });
  }
});

it('rejects negative zero in a turn sequence on write and read', async () => {
  const root = await mkdtemp(join(process.env.SPIDER_GLOBAL_ROOT!, 'deploy-turn-invalid-'));
  onTestFinished(async () => { await rm(root,{recursive:true,force:true}); });
  const store = createProcessPresence(root);
  const base = {pid:308,startIdentity:'birth',sessionFile:null,sessionName:null,kind:'top-level' as const,hcAddress:null};
  await expect(store.record({...base,turn:{active:false,since:1,seq:-0,renewedAt:0}})).rejects.toMatchObject({code:'invalid-process-presence'});
  await store.record({...base,turn:{active:false,since:1,seq:0,renewedAt:0}});
  const file = join(root,'processes',`308-${hash('birth')}.json`);
  await writeFile(`${file}.new`,JSON.stringify({version:1,sessionId:null,mode:'unknown',extensionArguments:[],...base,turn:{active:false,since:1,seq:0,renewedAt:0}}).replace('"seq":0','"seq":-0'),{mode:0o600});
  await rename(`${file}.new`,file);
  await expect(store.list()).rejects.toMatchObject({code:'invalid-process-presence'});
});

it('router selection survives a physical model response and an older delayed update', async () => {
  const parent = resolve('.spider/scratch/h'); await mkdir(parent, { recursive: true });
  const root = await mkdtemp(join(parent, 'deploy-presence-'));
  onTestFinished(async () => { await rm(root, { recursive: true, force: true }); });
  const store = createProcessPresence(root);
  let release!: () => void, entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const blocked = new Promise<void>(resolve => { entered = resolve; });
  let writes = 0;
  const presence = { ...store, record: async (value: Parameters<typeof store.record>[0]) => {
    if (++writes === 2) { entered(); await gate; }
    await store.record(value);
  } };
  const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => Promise<unknown>>();
  let thinking = 'low';
  const pi = { on: (name: string, handler: (event: unknown, ctx: ExtensionContext) => Promise<unknown>) => { handlers.set(name, handler); return () => handlers.delete(name); }, getThinkingLevel: () => thinking } as unknown as ExtensionAPI;
  const fire = (name: string, event: unknown, ctx: ExtensionContext) => handlers.get(name)?.(event, ctx) ?? Promise.resolve();
  const context = (model: string, sessionId = piSessionId(1)) => ({ mode: 'rpc', model: { provider: 'fixture', id: model }, sessionManager: { getSessionId: () => sessionId, getSessionFile: () => undefined } }) as unknown as ExtensionContext;
  const identity = { pid: 300, startIdentity: 'birth' };
  const registration = registerHerdrSessions(pi, { presence, leases: createSessionLeases(root), processes: async () => [], probe: async () => ({ kind: 'absent' }), registry: createTerminalRegistry(root), processIdentity: identity, currentSession: () => ({ ...identity, sessionFile: null, sessionName: null, kind: 'top-level', hcAddress: null }), owner: () => null, coreStartedAt: () => 1, launchEnvironment: { agentDirectory: root, extensionArguments: [] } });
  onTestFinished(async () => { release(); await registration.dispose(); });
  await fire('session_start', { reason: 'startup' }, context('initial'));
  expect((await store.list())[0].selection).toEqual({ provider: 'fixture', model: 'initial', thinking: 'low' });
  const earlier = fire('model_select', {}, context('router'));
  await blocked;
  thinking = 'high';
  const later = fire('thinking_level_select', { level: 'high' }, context('router'));
  await Promise.resolve();
  expect(writes).toBe(2);
  await fire('message_end', { message: { role: 'assistant', provider: 'fixture', model: 'physical' } }, context('router'));
  release(); await Promise.all([earlier, later]);
  const [live] = await store.list();
  expect(live.selection).toEqual({ provider: 'fixture', model: 'router', thinking: 'high' });
  await fire('session_tree', {}, context('tree-model', piSessionId(2)));
  expect((await store.list())[0]).toMatchObject({ sessionId: piSessionId(2), selection: { provider: 'fixture', model: 'tree-model', thinking: 'high' } });
  await fire('session_info_changed', {}, context('router', piSessionId(3)));
  expect((await store.list())[0]).toMatchObject({ sessionId: piSessionId(3), selection: { provider: 'fixture', model: 'router', thinking: 'high' } });
});

it('publishes sequenced turn activity until Pi settles without pending work', async () => {
  const root = await mkdtemp(join(process.env.SPIDER_GLOBAL_ROOT!, 'deploy-turn-'));
  onTestFinished(async () => { await rm(root, { recursive: true, force: true }); });
  const store = createProcessPresence(root);
  const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => Promise<unknown>>();
  const pi = { on: (name: string, handler: (event: unknown, ctx: ExtensionContext) => Promise<unknown>) => { handlers.set(name, handler); return () => handlers.delete(name); }, getThinkingLevel: () => 'high' } as unknown as ExtensionAPI;
  let idle = true, pending = false;
  const ctx = { mode: 'rpc', model: { provider: 'fixture', id: 'router' }, isIdle: () => idle, hasPendingMessages: () => pending, sessionManager: { getSessionId: () => piSessionId(1), getSessionFile: () => undefined } } as unknown as ExtensionContext;
  const identity = { pid: 306, startIdentity: 'birth' };
  const registration = registerHerdrSessions(pi, { presence: store, registry: createTerminalRegistry(root), leases: createSessionLeases(root), processes: async () => [], probe: async () => ({ kind: 'absent' }), processIdentity: identity, currentSession: () => ({ ...identity, sessionFile: null, sessionName: null, kind: 'top-level', hcAddress: null }), owner: () => null, coreStartedAt: () => 1, launchEnvironment: { agentDirectory: root, extensionArguments: [] } });
  onTestFinished(async () => { await registration.dispose(); });
  const fire = async (name:string) => { await handlers.get(name)?.({},ctx); };
  await fire('session_start');
  const initial = (await store.list())[0].turn;
  expect(initial).toEqual({active:false,since:expect.any(Number),seq:expect.any(Number),renewedAt:0});
  idle = false;
  await fire('before_agent_start');
  const started = (await store.list())[0].turn!;
  expect(started.active).toBe(true);
  expect(started.seq).toBeGreaterThan(initial!.seq);
  await fire('agent_start');
  await fire('agent_end');
  expect((await store.list())[0].turn?.active).toBe(true);
  await fire('agent_start'); // a retry after the low-level end stays busy
  idle = true; pending = true;
  await fire('agent_settled');
  expect((await store.list())[0].turn?.active).toBe(true);
  pending = false;
  await fire('agent_settled');
  const settled = (await store.list())[0].turn!;
  expect(settled.active).toBe(false);
  expect(settled.seq).toBeGreaterThan(started.seq);
});

async function turnFixture(manager?: ReturnType<typeof createHostSessionFixture>['ctx']['sessionManager']) {
  const root = await mkdtemp(join(process.env.SPIDER_GLOBAL_ROOT!, 'deploy-activity-'));
  onTestFinished(async () => { vi.useRealTimers(); vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }); });
  await mkdir(join(root, 'roam'), { mode: 0o700 });
  await writeFile(join(root, 'roam', 'config.json'), '{}', { mode: 0o600 });
  vi.stubEnv('PI_SUBAGENT_CHILD', '0');
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
  const host = createHostSessionFixture({ cwd: root, sessionId: piSessionId(1), hasUI: false });
  if (manager) host.ctx.sessionManager = manager;
  const pi = Object.assign(host.pi, { getThinkingLevel: () => 'high' }) as unknown as ExtensionAPI;
  let pending = false;
  const ctx = Object.assign(host.ctx, { hasPendingMessages: () => pending });
  const emit = async (name: string, event: object = {}) => {
    for (const handler of host.hooks.get(name) ?? []) await handler(event, ctx);
  };
  registerAutoReload(pi, { identity: LOADED_BUILD, url: import.meta.url }, () => false, () => true, () => false);
  const herdr = join(root, 'herdr'), identity = { pid: 310, startIdentity: 'birth' };
  const published: NonNullable<PresenceMetadata['turn']>[] = [];
  let beforePublish: (() => void) | undefined;
  const registration = registerHerdrSessions(pi, {
    registry: createTerminalRegistry(herdr), leases: createSessionLeases(herdr), processIdentity: identity,
    processes: async () => [], probe: async () => ({ kind: 'absent' }), owner: () => null, coreStartedAt: () => 1,
    currentSession: () => ({ ...identity, sessionFile: null, sessionName: null, kind: 'top-level', hcAddress: null }),
    launchEnvironment: { agentDirectory: root, extensionArguments: [] },
    presence: { ...createProcessPresence(herdr), async record({ turn }, canPublish) {
      if (canPublish) beforePublish?.();
      if (turn && (!canPublish || canPublish())) published.push(turn);
    } },
  });
  onTestFinished(async () => { await emit('session_shutdown', { reason: 'quit' }); await registration.dispose(); });
  await emit('session_start', { reason: manager ? 'reload' : 'startup' });
  return { ctx, emit, published, latest: () => published.at(-1)!, setPending(value: boolean) { pending = value; },
    pause: () => beginPause(root, '00000000-0000-4000-8000-000000000001'),
    onRenewal(fn: () => void) { beforePublish = fn; }, tick: () => vi.advanceTimersByTimeAsync(2000) };
}

it.each(['sequence', 'idle', 'pending'])('rejects an in-flight renewal after a change to %s', async change => {
  const f = await turnFixture();
  await f.pause();
  let entered = false, settled: Promise<void> | undefined;
  f.onRenewal(() => {
    entered = true;
    if (change === 'sequence') settled = f.emit('agent_settled');
    if (change === 'idle') f.ctx.isIdle = () => false;
    if (change === 'pending') f.setPending(true);
  });
  await f.tick();
  await settled;
  expect(entered).toBe(true);
  expect(f.published.filter(turn => turn.renewedAt)).toEqual([]);
});

it('keeps user bash busy until its new matching result and idle context', async () => {
  const f = await turnFixture();
  const entries = f.ctx.sessionManager.getEntries();
  const result = (id: string, excludeFromContext: boolean) => entries.push({ id, type: 'message',
    message: { role: 'bashExecution', command: 'pwd', excludeFromContext } });
  result('old', true);
  await f.emit('user_bash', { command: 'pwd', excludeFromContext: true });
  const busy = f.latest();
  expect(busy.active).toBe(true);
  await f.pause();
  result('different', false);
  await f.emit('agent_settled');
  await f.tick();
  expect(f.latest()).toMatchObject({ active: true, renewedAt: 0 });
  f.setPending(true);
  result('matching', true);
  await f.tick();
  expect(f.latest().active).toBe(true);
  f.setPending(false);
  await f.tick();
  expect(f.latest()).toMatchObject({ active: false, renewedAt: 0 });
  expect(f.latest().seq).toBeGreaterThan(busy.seq);
  await f.tick();
  expect(f.latest().renewedAt).toBeGreaterThan(0);
});

it('carries a pending bash result across a reload of the same manager', async () => {
  const prior = await turnFixture();
  await prior.emit('user_bash', { command: 'pwd', excludeFromContext: false });
  await prior.emit('session_shutdown', { reason: 'reload' });
  const next = await turnFixture(prior.ctx.sessionManager);
  expect(next.latest().active).toBe(true);
  next.ctx.sessionManager.getEntries().push({ id: 'new', type: 'message', message: { role: 'bashExecution', command: 'pwd' } });
  await next.tick();
  expect(next.latest().active).toBe(false);
});

it('does not settle a concurrent agent when user bash finishes', async () => {
  const f = await turnFixture();
  await f.emit('agent_start');
  await f.emit('user_bash', { command: 'pwd', excludeFromContext: false });
  f.ctx.sessionManager.getEntries().push({ id: 'new', type: 'message', message: { role: 'bashExecution', command: 'pwd' } });
  await f.tick();
  expect(f.latest().active).toBe(true);
  await f.emit('agent_settled');
  expect(f.latest().active).toBe(false);
});

it('does not renew the idle proof when publishing busy fails', async () => {
  const root = await mkdtemp(join(process.env.SPIDER_GLOBAL_ROOT!, 'deploy-turn-failure-'));
  onTestFinished(async () => { vi.useRealTimers(); await rm(root,{recursive:true,force:true}); });
  await mkdir(join(root,'roam'),{mode:0o700});
  await writeFile(join(root,'roam','config.json'),'{}',{mode:0o600});
  const herdr = join(root,'herdr');
  const store = createProcessPresence(herdr);
  let writes = 0, delayRenewal = false;
  const deferred = () => { let resolve!: () => void; const promise = new Promise<void>(done => { resolve = done; }); return {promise,resolve}; };
  let completed = deferred();
  const entered = deferred(), release = deferred();
  onTestFinished(() => { release.resolve(); });
  const presence = {...store,record:async (value:Parameters<typeof store.record>[0], canPublish?: () => boolean) => {
    writes++;
    if (value.turn?.active) throw new Error('write-failed');
    if (delayRenewal && value.turn?.renewedAt) { entered.resolve(); await release.promise; }
    await store.record(value,canPublish); completed.resolve();
  }};
  const handlers = new Map<string,(event:unknown,ctx:ExtensionContext)=>Promise<unknown>>();
  const pi = {on:(name:string,handler:(event:unknown,ctx:ExtensionContext)=>Promise<unknown>)=>{handlers.set(name,handler);return()=>handlers.delete(name);},getThinkingLevel:()=> 'high'} as unknown as ExtensionAPI;
  let idle = true, pending = false;
  const ctx = {mode:'rpc',model:{provider:'fixture',id:'router'},isIdle:()=>idle,hasPendingMessages:()=>pending,sessionManager:{getSessionId:()=> piSessionId(1),getSessionFile:()=>undefined}} as unknown as ExtensionContext;
  const identity = {pid:309,startIdentity:'birth'};
  vi.useFakeTimers({toFake:['setInterval','clearInterval','Date']}); vi.setSystemTime(100000);
  const registration = registerHerdrSessions(pi,{presence,registry:createTerminalRegistry(herdr),leases:createSessionLeases(herdr),processes:async()=>[],probe:async()=>({kind:'absent'}),processIdentity:identity,currentSession:()=>({...identity,sessionFile:null,sessionName:null,kind:'top-level',hcAddress:null}),owner:()=>null,coreStartedAt:()=>1,launchEnvironment:{agentDirectory:root,extensionArguments:[]}});
  onTestFinished(async () => { await registration.dispose(); });
  await handlers.get('session_start')!({reason:'startup'},ctx);
  await vi.advanceTimersByTimeAsync(4000);
  expect(writes).toBe(1); // No writes merely because the session is idle.
  const run = '00000000-0000-4000-8000-000000000001';
  await beginPause(root,run);
  pending = true;
  await vi.advanceTimersByTimeAsync(2000);
  expect(writes).toBe(1);
  pending = false;
  completed = deferred();
  await vi.advanceTimersByTimeAsync(2000);
  expect(writes).toBe(2); await completed.promise;
  const first = (await store.list())[0].turn!;
  completed = deferred();
  await vi.advanceTimersByTimeAsync(2000);
  expect(writes).toBe(3); await completed.promise;
  const second = (await store.list())[0].turn!;
  expect(first).toMatchObject({active:false,seq:second.seq,renewedAt:108000});
  expect(second.renewedAt).toBe(110000);
  delayRenewal = true;
  await vi.advanceTimersByTimeAsync(2000);
  expect(writes).toBe(4); await entered.promise;
  idle = false;
  const busy = handlers.get('before_agent_start')!({},ctx);
  release.resolve();
  await expect(busy).rejects.toThrow('write-failed');
  await vi.advanceTimersByTimeAsync(6000);
  expect((await store.list())[0].turn).toEqual(second); // A13 cannot see a later renewal.
  expect(writes).toBe(5);
  idle = true; pending = true;
  await vi.advanceTimersByTimeAsync(2000);
  expect(writes).toBe(5);
  await endPause(root,run);
  pending = false;
  await handlers.get('agent_settled')!({},ctx);
  expect(writes).toBe(6);
  await vi.advanceTimersByTimeAsync(4000);
  expect(writes).toBe(6);
  await writePrivateJson(join(root,'roam','maintenance.json'),{version:1,run:'invalid'});
  await vi.advanceTimersByTimeAsync(4000);
  expect(writes).toBe(6);
});

it('keeps delayed turn updates ordered by their events', async () => {
  const root = await mkdtemp(join(process.env.SPIDER_GLOBAL_ROOT!, 'deploy-turn-order-'));
  onTestFinished(async () => { await rm(root,{recursive:true,force:true}); });
  const store = createProcessPresence(root);
  let release!: () => void, entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const blocked = new Promise<void>(resolve => { entered = resolve; });
  const published:boolean[] = [];
  let writes = 0;
  const presence = {...store, record:async (value:Parameters<typeof store.record>[0]) => {
    if (++writes === 2) { entered(); await gate; }
    await store.record(value); published.push((await store.list())[0].turn!.active);
  }};
  const handlers = new Map<string,(event:unknown,ctx:ExtensionContext)=>Promise<unknown>>();
  const pi = {on:(name:string,handler:(event:unknown,ctx:ExtensionContext)=>Promise<unknown>)=>{handlers.set(name,handler);return()=>handlers.delete(name);},getThinkingLevel:()=> 'high'} as unknown as ExtensionAPI;
  const ctx = {mode:'rpc',model:{provider:'fixture',id:'router'},isIdle:()=>true,hasPendingMessages:()=>false,sessionManager:{getSessionId:()=> piSessionId(1),getSessionFile:()=>undefined}} as unknown as ExtensionContext;
  const identity = {pid:307,startIdentity:'birth'};
  const registration = registerHerdrSessions(pi,{presence,registry:createTerminalRegistry(root),leases:createSessionLeases(root),processes:async()=>[],probe:async()=>({kind:'absent'}),processIdentity:identity,currentSession:()=>({...identity,sessionFile:null,sessionName:null,kind:'top-level',hcAddress:null}),owner:()=>null,coreStartedAt:()=>1,launchEnvironment:{agentDirectory:root,extensionArguments:[]}});
  onTestFinished(async () => { release(); await registration.dispose(); });
  await handlers.get('session_start')!({reason:'startup'},ctx);
  const first = handlers.get('before_agent_start')!({},ctx); await blocked;
  const second = handlers.get('agent_start')!({},ctx);
  const third = handlers.get('agent_settled')!({},ctx);
  release(); await Promise.all([first,second,third]);
  expect(published).toEqual([false,true,true,false]);
});

it('shutdown drains pending presence updates before removal', async () => {
  const parent = resolve('.spider/scratch/h'); await mkdir(parent, { recursive: true });
  const root = await mkdtemp(join(parent, 'deploy-shutdown-'));
  onTestFinished(async () => { await rm(root, { recursive: true, force: true }); });
  const store = createProcessPresence(root);
  let release!: () => void, entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const blocked = new Promise<void>(resolve => { entered = resolve; });
  let removed = false;
  const presence = { ...store, record: async (value: Parameters<typeof store.record>[0]) => { entered(); await gate; await store.record(value); }, remove: async (identity: Parameters<typeof store.remove>[0]) => { removed = true; await store.remove(identity); } };
  const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => Promise<unknown>>();
  const pi = { on: (name: string, handler: (event: unknown, ctx: ExtensionContext) => Promise<unknown>) => { handlers.set(name, handler); return () => handlers.delete(name); }, getThinkingLevel: () => 'high' } as unknown as ExtensionAPI;
  const ctx = { mode: 'rpc', model: { provider: 'fixture', id: 'router' }, sessionManager: { getSessionId: () => piSessionId(1), getSessionFile: () => undefined } } as unknown as ExtensionContext;
  const identity = { pid: 303, startIdentity: 'birth' };
  const registration = registerHerdrSessions(pi, { presence, leases: createSessionLeases(root), processes: async () => [], probe: async () => ({ kind: 'absent' }), registry: createTerminalRegistry(root), processIdentity: identity, currentSession: () => ({ ...identity, sessionFile: null, sessionName: null, kind: 'top-level', hcAddress: null }), owner: () => null, coreStartedAt: () => 1, launchEnvironment: { agentDirectory: root, extensionArguments: [] } });
  onTestFinished(async () => { release(); await registration.dispose(); });
  const start = handlers.get('session_start')!({ reason: 'startup' }, ctx);
  await blocked;
  const shutdown = handlers.get('session_shutdown')!({ reason: 'quit' }, ctx);
  await Promise.resolve();
  expect(removed).toBe(false);
  release(); await Promise.all([start, shutdown]);
  expect(await store.list()).toEqual([]);
});

it('refreshes model and thinking without rewriting the terminal registry', async () => {
  const root = await mkdtemp(join(process.env.SPIDER_GLOBAL_ROOT!, 'deploy-refresh-'));
  onTestFinished(async () => { await rm(root, { recursive: true, force: true }); });
  const store = createProcessPresence(root), baseRegistry = createTerminalRegistry(root);
  let records = 0, lookups = 0;
  const registry = { ...baseRegistry,
    get: async (...args: Parameters<typeof baseRegistry.get>) => { lookups++; return baseRegistry.get(...args); },
    record: async (...args: Parameters<typeof baseRegistry.record>) => { records++; return baseRegistry.record(...args); } };
  const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => Promise<unknown>>();
  let thinking = 'low';
  const pi = { on: (name: string, handler: (event: unknown, ctx: ExtensionContext) => Promise<unknown>) => { handlers.set(name, handler); return () => handlers.delete(name); }, getThinkingLevel: () => thinking } as unknown as ExtensionAPI;
  const ctx = (model: string | undefined) => ({ mode: 'tui', ...(model ? { model: { provider: 'fixture', id: model } } : {}), sessionManager: { getSessionId: () => piSessionId(1), getSessionFile: () => undefined } }) as unknown as ExtensionContext;
  const identity = { pid: 304, startIdentity: 'birth' };
  const owner = { sessionId: piSessionId(1), generation: 'g1', terminal: { coreId: 'core', socket: '/socket', sessionNamespace: 'ns', terminalId: 'terminal', address: 'core:terminal' }, cwd: root, sessionFile: null, name: null } as unknown as NonNullable<ReturnType<Parameters<typeof registerHerdrSessions>[1]['owner']>>;
  const registration = registerHerdrSessions(pi, { presence: store, registry, leases: createSessionLeases(root), processes: async () => [], probe: async () => ({ kind: 'absent' }), processIdentity: identity, currentSession: () => ({ ...identity, sessionFile: null, sessionName: null, kind: 'top-level', hcAddress: null }), owner: () => owner, coreStartedAt: () => 1, launchEnvironment: { agentDirectory: root, extensionArguments: [] }, metadata: () => ({ selection: { provider: 'wrong', model: 'wrong', thinking: 'high' } }) });
  onTestFinished(async () => { await registration.dispose(); });
  await handlers.get('session_start')!({ reason: 'startup' }, ctx('initial'));
  expect(records).toBe(1); expect(lookups).toBe(1);
  await handlers.get('model_select')!({}, ctx('router'));
  thinking = 'high';
  await handlers.get('thinking_level_select')!({}, ctx('router'));
  expect((await store.list())[0].selection).toEqual({ provider: 'fixture', model: 'router', thinking: 'high' });
  expect(records).toBe(1); expect(lookups).toBe(1);
  await handlers.get('model_select')!({}, ctx(undefined));
  expect((await store.list())[0].selection).toBeUndefined();
});

it('reserves the session ID captured before a delayed presence write', async () => {
  const root = await mkdtemp(join(process.env.SPIDER_GLOBAL_ROOT!, 'deploy-snapshot-'));
  onTestFinished(async () => { await rm(root, { recursive: true, force: true }); });
  const store = createProcessPresence(root), baseLeases = createSessionLeases(root);
  let release!: () => void, entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const blocked = new Promise<void>(resolve => { entered = resolve; });
  const presence = { ...store, record: async (value: Parameters<typeof store.record>[0]) => { entered(); await gate; await store.record(value); } };
  let claimed: string | undefined;
  const leases = { ...baseLeases, claim: async (...args: Parameters<typeof baseLeases.claim>) => { claimed = args[3]?.mode === 'switch' ? args[3].sessionId : undefined; return baseLeases.claim(...args); } };
  const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => Promise<unknown>>();
  const pi = { on: (name: string, handler: (event: unknown, ctx: ExtensionContext) => Promise<unknown>) => { handlers.set(name, handler); return () => handlers.delete(name); }, getThinkingLevel: () => 'high' } as unknown as ExtensionAPI;
  let sessionId = piSessionId(4);
  const ctx = { mode: 'rpc', model: { provider: 'fixture', id: 'router' }, sessionManager: { getSessionId: () => sessionId, getSessionFile: () => undefined } } as unknown as ExtensionContext;
  const identity = { pid: 305, startIdentity: 'birth' }, sessionFile = join(root, 'session.jsonl');
  const registration = registerHerdrSessions(pi, { presence, leases, registry: createTerminalRegistry(root), processes: async () => [], probe: async () => ({ kind: 'absent' }), processIdentity: identity, currentSession: () => ({ ...identity, sessionFile, sessionName: null, kind: 'top-level', hcAddress: null }), owner: () => null, active: () => true, coreStartedAt: () => 1, launchEnvironment: { agentDirectory: root, extensionArguments: [] } });
  onTestFinished(async () => { release(); await registration.dispose(); });
  const pending = handlers.get('session_start')!({ reason: 'startup' }, ctx);
  await blocked;
  sessionId = piSessionId(5);
  release(); await pending;
  expect((await store.list())[0].sessionId).toBe(piSessionId(4));
  expect(claimed).toBe(piSessionId(4));
});
