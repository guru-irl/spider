import { afterEach, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { migrate, openDb } from '@spider/db-core';
import type { MachineId } from '@spider/db-core/roam/types';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import localIntercom from '../local.js';
import { IntercomClient } from '../broker/client.js';
import type { Message, SessionInfo } from '../types.js';
import type { LinkSessionPort, LinkToolOptions } from '../host-api.js';
import { getAgentDirPath } from '../broker/paths.js';
import { requestLinkBroker } from '../broker/roam-link-client.js';
import { startTestBroker, stopTestBroker, testBrokerEnv, testTmpDir } from '../test-support.js';
import { trackReloadActivity } from '../../../host/src/reload-activity.js';
import { registerAutoReload } from '../../../host/src/auto-reload.js';

const machineId = '11111111-1111-4111-8111-111111111111' as MachineId;
const remoteId = '22222222-2222-4222-8222-222222222222';
const autoKey = Symbol.for('spider.auto-reload.v1');
afterEach(() => {
  vi.unstubAllEnvs();
  delete (globalThis as Record<symbol, unknown>)[autoKey];
});

async function ready(broker: ChildProcessWithoutNullStreams): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => { cleanup(); reject(new Error('Fixture broker did not start')); }, 2000);
    const onData = (chunk: Buffer) => { if (chunk.toString().includes('Intercom broker started')) { cleanup(); resolve(); } };
    const onExit = () => { cleanup(); reject(new Error('Fixture broker exited before startup')); };
    const cleanup = () => { clearTimeout(timer); broker.stdout.off('data', onData); broker.off('exit', onExit); };
    broker.stdout.on('data', onData);
    broker.once('exit', onExit);
  });
}

async function fixture(custom: (...args: any[]) => Promise<unknown> = async () => undefined,
  options: { link?: LinkToolOptions; failAppend?: (type: string) => boolean } = {}) {
  vi.stubEnv('PI_SUBAGENT_CHILD', '0');
  delete (globalThis as Record<symbol, unknown>)[autoKey];
  const root = mkdtempSync(join(testTmpDir(), 'link-root-'));
  if (options.link) {
    mkdirSync(join(root, 'roam'), { mode: 0o700 });
    writeFileSync(join(root, 'roam', 'config.json'), JSON.stringify({ role: 'hub', machineId, hubMachineId: machineId }), { mode: 0o600 });
    writeFileSync(join(root, 'roam', 'machine.json'), JSON.stringify({ machineId }), { mode: 0o600 });
    const db = openDb(join(root, 'spider.db'));
    try { migrate(db, 'global', { machineId, globalRoot: root }); } finally { db.close(); }
  }
  const broker = startTestBroker(process.execPath, [join(process.cwd(), 'dist/intercom/broker.mjs')], {
    cwd: process.cwd(), env: { ...testBrokerEnv(), SPIDER_GLOBAL_ROOT: root }, stdio: ['pipe', 'pipe', 'pipe'],
  });
  await ready(broker);
  const planner = new IntercomClient();
  await planner.connect({ name: 'planner', cwd: process.cwd(), model: 'fixture', pid: process.pid, startedAt: Date.now(), lastActivity: Date.now() });
  const hooks = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
  const commands = new Map<string, (args: string, ctx: unknown) => unknown>();
  const tools: Array<{ name: string; execute: (...args: any[]) => Promise<any> }> = [];
  const events = new EventEmitter();
  let reloads = 0, sessionId = 'reload-session';
  const entries: Array<{ type: string; data: unknown }> = [], inbound: any[] = [];
  const pi = {
    events: { on(name: string, handler: (value: unknown) => void) { events.on(name, handler); return () => { events.off(name, handler); }; },
      emit(name: string, value: unknown) { events.emit(name, value); } },
    on(name: string, handler: (event: unknown, ctx: unknown) => unknown) { hooks.set(name, [...(hooks.get(name) ?? []), handler]); },
    getSessionName: () => 'reload-worker',
    setSessionName() {}, registerMessageRenderer() {}, registerShortcut() {},
    appendEntry(type: string, data: unknown) { if (options.failAppend?.(type)) throw Error('transcript unavailable'); entries.push({ type, data }); },
    sendMessage(message: unknown) { inbound.push(message); },
    registerTool(tool: { name: string; execute: (...args: any[]) => Promise<any> }) { tools.push(tool); },
    getActiveTools: () => tools.map(tool => tool.name), setActiveTools() {},
    registerCommand(name: string, command: { handler: (args: string, ctx: unknown) => unknown }) { commands.set(name, command.handler); },
  };
  const ctx = { cwd: process.cwd(), mode: 'tui' as const, model: { id: 'fixture' }, hasUI: true,
    sessionManager: { getSessionId: () => sessionId, getEntries: () => [] },
    isIdle: () => true, hasPendingMessages: () => false, abort() {},
    ui: { notify() {}, getEditorText: () => '', custom },
    reload: async () => { reloads++; },
  };
  const activity = trackReloadActivity(pi as never);
  const registration = localIntercom(activity.pi, undefined, options.link);
  registerAutoReload(activity.pi, { identity: { sha: 'aaaaaaa', dirty: false, builtAt: '2026-01-01T00:00:00.000Z', version: '0.1.0' },
    url: new URL('../../../../dist/extension.js', import.meta.url).href }, () => true, () => true, () => false,
    () => activity.busy() || registration.hasPendingInboundAsks(), undefined, () => ({ kind: "ok" }));
  const emit = async (name: string, event: unknown = {}) => { for (const handler of hooks.get(name) ?? []) await handler(event, ctx); };
  await emit('session_start', { reason: 'startup' });
  const session = await vi.waitFor(async () => {
    const found = (await planner.listSessions()).find(item => item.name === 'reload-worker');
    expect(found).toBeDefined();
    return found!;
  }, { timeout: 2000, interval: 20 });
  return { planner, broker, ctx, commands, tools, registration, session, emit, entries, inbound,
    switchSession(id: string) { sessionId = id; }, reloads: () => reloads,
    async cleanup() { await emit('session_shutdown', { reason: 'quit' }); await planner.disconnect(); await stopTestBroker(broker); rmSync(root, { recursive: true, force: true }); } };
}

it('blocks reload for a real inbound ask until its reply is delivered', async () => {
  const f = await fixture();
  const replies: Message[] = [];
  f.planner.on('message', (_from: SessionInfo, message: Message) => { replies.push(message); });
  try {
    const askId = 'reload-blocking-ask';
    expect((await f.planner.send(f.session.id, { messageId: askId, text: 'Need an answer', expectsReply: true })).delivered).toBe(true);
    await vi.waitFor(() => expect(f.registration.hasPendingInboundAsks()).toBe(true));
    await f.commands.get('spider-reload')!('', f.ctx);
    expect(f.reloads()).toBe(0);
    const result = await f.tools.find(tool => tool.name === 'intercom')!.execute('reload-reply',
      { action: 'reply', replyTo: askId, message: 'Answered' }, new AbortController().signal, undefined, f.ctx);
    expect(result.details?.delivered).toBe(true);
    await vi.waitFor(() => expect(replies.some(message => message.replyTo === askId)).toBe(true));
    expect(f.registration.hasPendingInboundAsks()).toBe(false);
    await f.commands.get('spider-reload')!('', f.ctx);
    expect(f.reloads()).toBe(1);
  } finally { await f.cleanup(); }
});

it('blocks reload for the real intercom picker and compose overlays', async () => {
  let showPicker!: () => void, showCompose!: () => void;
  let choose!: (session: SessionInfo | undefined) => void, closeCompose!: (value: undefined) => void;
  const pickerOpened = new Promise<void>(resolve => { showPicker = resolve; });
  const composeOpened = new Promise<void>(resolve => { showCompose = resolve; });
  let step = 0;
  const f = await fixture(() => {
    step++;
    if (step === 1) return new Promise<SessionInfo | undefined>(resolve => { choose = resolve; showPicker(); });
    return new Promise<undefined>(resolve => { closeCompose = resolve; showCompose(); });
  });
  try {
    const selected = (await f.planner.listSessions()).find(session => session.name === 'planner');
    expect(selected).toBeDefined();
    const overlay = Promise.resolve(f.commands.get('intercom')!('', f.ctx));
    await pickerOpened;
    await f.commands.get('spider-reload')!('', f.ctx);
    expect(f.reloads()).toBe(0);
    choose(selected);
    await composeOpened;
    await f.commands.get('spider-reload')!('', f.ctx);
    expect(f.reloads()).toBe(0);
    closeCompose(undefined);
    await overlay;
    await f.commands.get('spider-reload')!('', f.ctx);
    expect(f.reloads()).toBe(1);
  } finally { choose?.(undefined); closeCompose?.(undefined); await f.cleanup(); }
});

// A real broker delivers the ask; the link port represents the remote transport.
function linkOptions(reply: LinkSessionPort['reply'],
  prepare: LinkSessionPort['prepareLinkTarget'] = async () => ({ kind: 'refused', code: 'no-match' })): LinkToolOptions {
  return { homeEpoch: () => undefined, registerLink: () => true, forSession: () => ({ prepareLinkTarget: prepare, reply }) };
}

async function incomingLinkAsk(f: Awaited<ReturnType<typeof fixture>>, id: string) {
  const target = { machineId, scopeId: null, sessionId: 'reload-session', endpointEpoch: f.session.endpointEpoch!, pin: { kind: 'resident' as const } };
  const from = { machineId: remoteId, scopeId: null, sessionId: 'box-session', endpointEpoch: 'box-epoch', pin: { kind: 'resident' as const } };
  const result = await requestLinkBroker(getAgentDirPath(), { kind: 'deliver', delivery: {
    kind: 'deliver', toMachineId: machineId, generation: 'active-link', operationId: `delivery-${id}`,
    delivery: 'ask', timeoutMs: 30_000, from, fromName: 'Ben', target, originLabel: 'box',
    message: { id, timestamp: 1, text: 'Question' },
  } });
  expect(result).toEqual({ kind: 'delivery', outcome: { kind: 'socket_delivered', id } });
  await vi.waitFor(() => expect(f.registration.hasPendingInboundAsks()).toBe(true));
}

it('warns when a remote reply may have arrived', async () => {
  const f = await fixture(undefined, { link: linkOptions(async (_id, message) => ({ kind: 'unknown', id: message.id })) });
  try {
    await incomingLinkAsk(f, 'unknown-reply');
    const result = await f.tools.find(tool => tool.name === 'intercom')!.execute('reply',
      { action: 'reply', replyTo: 'unknown-reply', message: 'Answer' }, new AbortController().signal, undefined, f.ctx);
    expect(result.details).toMatchObject({ error: true, delivery: 'unknown', outcomeKnown: false, retryable: false });
    expect(result.content[0].text).toContain('Check with the asker before replying again');
  } finally { await f.cleanup(); }
});

it('refuses unsupported remote reply options without closing the ask', async () => {
  const replies: string[] = [];
  const f = await fixture(undefined, { link: linkOptions(async (id, message) => {
    replies.push(id); return { kind: 'socket_delivered', id: message.id };
  }) });
  try {
    await incomingLinkAsk(f, 'options-reply');
    for (const flags of [{ cwd: '/fixture' }, { attachments: [{ type: 'snippet', name: 'x', content: 'x' }] },
      { supersedes: 'old' }, { retryOf: 'old' }, { messageId: 'old' }, { openProjectPaneIfMissing: true }, { focus: true }]) {
      const result = await f.tools.find(tool => tool.name === 'intercom')!.execute('reply',
        { action: 'reply', replyTo: 'options-reply', message: 'Answer', ...flags }, new AbortController().signal, undefined, f.ctx);
      expect(result.details).toMatchObject({ error: true, code: 'unsupported' });
    }
    expect(f.registration.hasPendingInboundAsks()).toBe(true);
    expect(replies).toEqual([]);
    const result = await f.tools.find(tool => tool.name === 'intercom')!.execute('reply',
      { action: 'reply', replyTo: 'options-reply', message: 'Answer' }, new AbortController().signal, undefined, f.ctx);
    expect(result.details).toMatchObject({ delivered: true, replyTo: 'options-reply' });
    expect(replies).toEqual(['options-reply']);
  } finally { await f.cleanup(); }
});

it('reports a confirmed remote reply even when its transcript cannot be saved', async () => {
  const f = await fixture(undefined, { link: linkOptions(async (_id, message) => ({ kind: 'socket_delivered', id: message.id })),
    failAppend: type => type === 'intercom_sent' });
  try {
    await incomingLinkAsk(f, 'unsaved-reply');
    const result = await f.tools.find(tool => tool.name === 'intercom')!.execute('reply',
      { action: 'reply', replyTo: 'unsaved-reply', message: 'Answer' }, new AbortController().signal, undefined, f.ctx);
    expect(result.details).toMatchObject({ delivered: true, delivery: 'socket_delivered', replyTo: 'unsaved-reply' });
    expect(result.content[0].text).toContain('The transcript entry could not be saved');
  } finally { await f.cleanup(); }
});

it('does not record a completed remote reply in a replacement session', async () => {
  let finish!: (value: { kind: 'socket_delivered'; id: string }) => void;
  let sentId = '';
  const f = await fixture(undefined, { link: linkOptions(async (_id, message) => {
    sentId = message.id; return new Promise(resolve => { finish = resolve; });
  }) });
  try {
    await incomingLinkAsk(f, 'switch-reply');
    const reply = f.tools.find(tool => tool.name === 'intercom')!.execute('reply',
      { action: 'reply', replyTo: 'switch-reply', message: 'Answer' }, new AbortController().signal, undefined, f.ctx);
    await vi.waitFor(() => expect(sentId).not.toBe(''));
    f.switchSession('replacement-session'); await f.emit('turn_start');
    finish({ kind: 'socket_delivered', id: sentId });
    expect((await reply).details).toMatchObject({ delivery: 'unknown', outcomeKnown: false });
    expect(f.entries.some(entry => entry.type === 'intercom_sent')).toBe(false);
  } finally { if (sentId) finish?.({ kind: 'socket_delivered', id: sentId }); await f.cleanup(); }
});

it('does not start a supervisor ask while a remote ask is pending', async () => {
  vi.stubEnv('PI_SUBAGENT_ORCHESTRATOR_TARGET', 'planner');
  vi.stubEnv('PI_SUBAGENT_RUN_ID', 'fixture-run');
  vi.stubEnv('PI_SUBAGENT_CHILD_AGENT', 'worker');
  vi.stubEnv('PI_SUBAGENT_CHILD_INDEX', '1');
  let finish!: (result: { kind: 'no_reply'; id: string }) => void, question = '';
  const prepare: LinkSessionPort['prepareLinkTarget'] = async () => ({
    kind: 'remote', label: 'box.invalid/ben', target: { machine: 'box.invalid', machineId: 'box-machine', id: 'ben', name: 'ben' },
    async send(message) { return { kind: 'socket_delivered', id: message.id }; },
    async ask(message) { question = message.id; return new Promise(resolve => { finish = resolve; }); },
  });
  const f = await fixture(undefined, { link: linkOptions(async (_id, message) => ({ kind: 'unknown', id: message.id }), prepare) });
  let first: Promise<any> | undefined;
  const messages: Message[] = [];
  f.planner.on('message', (_from: SessionInfo, message: Message) => messages.push(message));
  try {
    first = f.tools.find(tool => tool.name === 'intercom')!.execute('remote-ask',
      { action: 'ask', to: 'box.invalid/ben', message: 'First' }, new AbortController().signal, undefined, f.ctx);
    await vi.waitFor(() => expect(question).not.toBe(''));
    const result = await f.tools.find(tool => tool.name === 'contact_supervisor')!.execute('supervisor-ask',
      { reason: 'need_decision', message: 'Second' }, new AbortController().signal, undefined, f.ctx);
    expect(result.content[0].text).toBe('Already waiting for a reply');
    expect(messages).toEqual([]);
  } finally { if (question) finish?.({ kind: 'no_reply', id: question }); await first; await f.cleanup(); }
});
