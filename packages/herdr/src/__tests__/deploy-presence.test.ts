// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { expect, it, onTestFinished } from 'vitest';
import { createProcessPresence, type PresenceMetadata } from '../sessions/presence.js';
import { createTerminalRegistry, hash, writePrivateJson } from '../sessions/registry.js';
import { createSessionLeases } from '../sessions/lease.js';
import { registerHerdrSessions } from '../sessions/register.js';
import { loadedBuildPresence } from '../../../host/src/roam/build-presence.js';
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
  const context = (model: string, sessionId = 'session') => ({ mode: 'rpc', model: { provider: 'fixture', id: model }, sessionManager: { getSessionId: () => sessionId, getSessionFile: () => undefined } }) as unknown as ExtensionContext;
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
  await fire('session_tree', {}, context('tree-model', 'tree-session'));
  expect((await store.list())[0]).toMatchObject({ sessionId: 'tree-session', selection: { provider: 'fixture', model: 'tree-model', thinking: 'high' } });
  await fire('session_info_changed', {}, context('router', 'new-session'));
  expect((await store.list())[0]).toMatchObject({ sessionId: 'new-session', selection: { provider: 'fixture', model: 'router', thinking: 'high' } });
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
  const ctx = { mode: 'rpc', model: { provider: 'fixture', id: 'router' }, sessionManager: { getSessionId: () => 'session', getSessionFile: () => undefined } } as unknown as ExtensionContext;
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
  const parent = resolve('.spider/scratch/h'); await mkdir(parent, { recursive: true });
  const root = await mkdtemp(join(parent, 'deploy-refresh-'));
  onTestFinished(async () => { await rm(root, { recursive: true, force: true }); });
  const store = createProcessPresence(root), baseRegistry = createTerminalRegistry(root);
  let records = 0, lookups = 0;
  const registry = { ...baseRegistry,
    get: async (...args: Parameters<typeof baseRegistry.get>) => { lookups++; return baseRegistry.get(...args); },
    record: async (...args: Parameters<typeof baseRegistry.record>) => { records++; return baseRegistry.record(...args); } };
  const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => Promise<unknown>>();
  let thinking = 'low';
  const pi = { on: (name: string, handler: (event: unknown, ctx: ExtensionContext) => Promise<unknown>) => { handlers.set(name, handler); return () => handlers.delete(name); }, getThinkingLevel: () => thinking } as unknown as ExtensionAPI;
  const ctx = (model: string | undefined) => ({ mode: 'tui', ...(model ? { model: { provider: 'fixture', id: model } } : {}), sessionManager: { getSessionId: () => 'session', getSessionFile: () => undefined } }) as unknown as ExtensionContext;
  const identity = { pid: 304, startIdentity: 'birth' };
  const owner = { sessionId: 'session', generation: 'g1', terminal: { coreId: 'core', socket: '/socket', sessionNamespace: 'ns', terminalId: 'terminal', address: 'core:terminal' }, cwd: root, sessionFile: null, name: null } as unknown as NonNullable<ReturnType<Parameters<typeof registerHerdrSessions>[1]['owner']>>;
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
  const parent = resolve('.spider/scratch/h'); await mkdir(parent, { recursive: true });
  const root = await mkdtemp(join(parent, 'deploy-snapshot-'));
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
  let sessionId = 'before';
  const ctx = { mode: 'rpc', model: { provider: 'fixture', id: 'router' }, sessionManager: { getSessionId: () => sessionId, getSessionFile: () => undefined } } as unknown as ExtensionContext;
  const identity = { pid: 305, startIdentity: 'birth' }, sessionFile = join(root, 'session.jsonl');
  const registration = registerHerdrSessions(pi, { presence, leases, registry: createTerminalRegistry(root), processes: async () => [], probe: async () => ({ kind: 'absent' }), processIdentity: identity, currentSession: () => ({ ...identity, sessionFile, sessionName: null, kind: 'top-level', hcAddress: null }), owner: () => null, active: () => true, coreStartedAt: () => 1, launchEnvironment: { agentDirectory: root, extensionArguments: [] } });
  onTestFinished(async () => { release(); await registration.dispose(); });
  const pending = handlers.get('session_start')!({ reason: 'startup' }, ctx);
  await blocked;
  sessionId = 'after';
  release(); await pending;
  expect((await store.list())[0].sessionId).toBe('before');
  expect(claimed).toBe('before');
});
