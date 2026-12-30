import { Agent } from '@earendil-works/pi-agent-core';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { expect, onTestFinished, test, vi } from 'vitest';
import { assistant, pi, sessionModel, setupIsolated, user } from './harness.js';
import { SessionScheduler } from '../../loop/index.js';
import { fakeTime } from '../../loop/__tests__/harness.js';
import { registerCompaction } from '../index.js';
import { installCompactionDelivery } from '../delivery.js';

function latch() {
  let resolve!: () => void;
  const promise = new Promise<void>(ready => { resolve = ready; });
  return { promise, resolve };
}

function fixture() {
  const handlers = new Map<string, Array<(event: any, ctx: ExtensionContext) => unknown>>();
  const runtime = pi.createExtensionRuntime();
  const api = { on(name: string, fn: any) { handlers.set(name, [...handlers.get(name) ?? [], fn]); },
    sendUserMessage: (...args: Parameters<ExtensionAPI['sendUserMessage']>) => runtime.sendUserMessage(...args),
    sendMessage: (...args: Parameters<ExtensionAPI['sendMessage']>) => runtime.sendMessage(...args),
  } as unknown as ExtensionAPI;
  return { handlers, runtime, api };
}
const notice = (customType: string) => ({ customType, content: customType, display: true });

// A real Pi run, summary request and tool. Hold both requests at their actual boundaries:
// a misplaced trigger otherwise puts the compaction between toolUse and toolResult.
for (const outcome of ['success', 'cancel', 'failure', 'native', 'prompt']) test(`defers completions through manual compaction: ${outcome}`, async () => {
  const f = setupIsolated();
  const { handlers, runtime, api } = fixture();
  const gate = installCompactionDelivery(api, () => true);
  registerCompaction(gate.pi, { readConfig: () => ({}), modelsPath: f.modelsPath, beginManaged: gate.beginManaged });
  const cwd = f.ctx.cwd;
  const sm = pi.SessionManager.inMemory(cwd);
  sm.appendMessage(user('history'.repeat(200)));
  sm.appendMessage(assistant('old'));
  const summary = latch(), release = latch();
  const tool = latch(), finish = latch();
  const ended = latch(), cancelled = latch();
  if (outcome === 'cancel') api.on('session_compact_failed', event => { if (event.aborted) cancelled.resolve(); });
  let requests = 0;
  const agent = new Agent({ initialState: { model: sessionModel, messages: sm.buildSessionProjection().messages },
    convertToLlm: pi.convertToLlm, streamFn: async () => {
      const n = ++requests;
      if (n === 2) {
        summary.resolve();
        await release.promise;
        if (outcome === 'failure') throw new Error('summary failed');
      }
      const reply = assistant(n === 2 ? 'summary' : 'done');
      if (n === 3) {
        reply.stopReason = 'toolUse';
        reply.content = [{ type: 'toolCall', id: 'call1', name: 'work', arguments: {} }];
      }
      const stream = createAssistantMessageEventStream();
      stream.push({ type: 'start', partial: { ...reply, content: [] } });
      stream.push({ type: 'done', reason: reply.stopReason, message: reply });
      stream.end();
      return stream;
    } });
  const work = { name: 'work', label: 'work', description: 'synthetic', parameters: { type: 'object', properties: {} },
    async execute() { tool.resolve(); await finish.promise; return { content: [{ type: 'text', text: 'result' }], details: {} }; } };
  const session = new pi.AgentSession({ cwd, agent, sessionManager: sm, baseToolsOverride: { work },
    settingsManager: pi.SettingsManager.inMemory({ compaction: { enabled: false, keepRecentTokens: 100 }, retry: { enabled: false } }),
    modelRuntime: { getModel: () => sessionModel, getPhysicalModel: () => sessionModel, hasConfiguredAuth: () => true,
      getAuth: async () => undefined, isUsingOAuth: () => false },
    resourceLoader: { getExtensions: () => ({ extensions: [{ path: 'fixture', handlers, tools: new Map(), commands: new Map(), flags: new Map(), shortcuts: new Map(), messageRenderers: new Map() }], runtime }),
      getSystemPrompt: () => 'fake', getAppendSystemPrompt: () => [], getSkills: () => ({ skills: [] }),
      getAgentsFiles: () => ({ agentsFiles: [] }), getPrompts: () => ({ prompts: [] }) },
  } as any);
  onTestFinished(async () => { release.resolve(); finish.resolve(); await session.waitForIdle(); session.dispose(); });
  const events: string[] = [];
  session.subscribe(e => {
    if (e.type === 'compaction_end') events.push(e.result ? 'compact' : e.aborted ? 'cancel' : 'failure');
    if (e.type === 'agent_start') events.push('start');
    if (e.type === 'agent_settled' && requests > 2) ended.resolve();
  });
  await session.extensionRunner.emit({ type: 'session_start', reason: 'startup' });
  if (outcome !== 'native') vi.spyOn(session, 'getContextUsage').mockReturnValueOnce({ tokens: 600000, percent: 60, contextWindow: 1000000 });
  await session.prompt('initial input '.repeat(100));
  const later = latch(), resume = latch();
  if (outcome === 'native') api.on('session_compact', async () => { later.resolve(); await resume.promise; });
  onTestFinished(() => resume.resolve());
  const native = outcome === 'native' ? session.compact() : undefined;
  await summary.promise;
  expect(session.isCompacting).toBe(true);
  if (outcome === 'prompt') gate.pi.sendUserMessage('queued prompt');
  gate.pi.sendMessage(notice('spider.subagent_done'), { triggerTurn: true });
  gate.pi.sendMessage(notice('spider.job_done'), { triggerTurn: true, deliverAs: 'steer' });
  expect(session.isStreaming).toBe(false);
  if (outcome === 'cancel') session.abortCompaction();
  release.resolve();
  if (native) {
    await later.promise;
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(session.isStreaming).toBe(false);
    resume.resolve();
    await native;
  }
  let continuation: Promise<void> | undefined;
  if (outcome === 'cancel') {
    await cancelled.promise;
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(events).toEqual(['start', 'cancel']);
    const notices = sm.getBranch().filter(entry => entry.type === 'custom_message').map(entry => entry.customType);
    expect(notices).toEqual(['spider.subagent_done', 'spider.job_done']);
    continuation = session.prompt('continue');
  }
  await tool.promise;
  expect(events).toEqual(['start', native || outcome === 'success' || outcome === 'prompt' ? 'compact' : outcome, 'start']);
  expect(session.isCompacting).toBe(false);
  gate.pi.sendMessage(notice('active'), { deliverAs: 'steer' });
  finish.resolve();
  await ended.promise;
  await continuation;
  const branch = sm.getBranch().map(e => e.type === 'custom_message' ? e.customType : e.type === 'message' ? e.message.role : e.type);
  expect(branch.filter(x => x.startsWith('spider.') || x === 'active')).toEqual(['spider.subagent_done', 'spider.job_done', 'active']);
  // Pi consumes one steer at a time. With a leading prompt the first
  // completion is itself a steer, so the second follows the tool result.
  const first = outcome === 'prompt' ? ['user', 'spider.subagent_done'] : ['spider.subagent_done', 'spider.job_done'];
  const result = branch.indexOf('toolResult');
  if (outcome === 'cancel') expect(branch.slice(result - 2, result + 1)).toEqual(['user', 'assistant', 'toolResult']);
  else expect(branch.slice(result - 3, result + 1)).toEqual([...first, 'assistant', 'toolResult']);
});

function lifecycle(manager = { getSessionId: () => 'one' }, reason = 'startup') {
  vi.stubEnv('PI_SUBAGENT_CHILD', '0');
  vi.useFakeTimers();
  onTestFinished(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });
  const { handlers, api } = fixture();
  const sent: string[] = [];
  api.sendMessage = message => { sent.push(message.customType); };
  const modes: Array<string | undefined> = [];
  api.sendUserMessage = (prompt, options) => { sent.push(String(prompt)); modes.push(options?.deliverAs); };
  const warn = vi.fn();
  let idle = true, admitted = true;
  const ctx = { hasUI: true, ui: { notify: warn }, sessionManager: manager, isIdle: () => idle } as unknown as ExtensionContext;
  const scans: string[][] = [];
  const gate = installCompactionDelivery(api, () => admitted, undefined, () => scans.push([...sent]));
  api.on('session_shutdown', gate.retireSession);
  function emit(type: string, reason = 'manual') {
    for (const fn of handlers.get(type) ?? []) fn({ type, reason }, ctx);
  }
  emit('session_start', reason);
  const send = (name: string) => gate.pi.sendMessage(notice(name), { triggerTurn: true });
  return { gate, sent, scans, modes, warn, emit, send, manager, ctx, setIdle(value: boolean) { idle = value; }, admit(value: boolean) { admitted = value; } };
}

test('managed gate closes before Pi prepares and opens only after the callback, even on early failure', () => {
  const f = lifecycle();
  f.send('ordinary');
  const finish = f.gate.beginManaged();
  f.send('first');
  f.emit('session_compact_failed');
  f.gate.pi.sendUserMessage('wakeup');
  vi.runAllTimers();
  expect(f.sent).toEqual(['ordinary']);
  finish(); finish();
  expect(f.sent).toEqual(['ordinary', 'first', 'wakeup']);
});

test('native success waits for later hooks with no checks until a message arrives', () => {
  const f = lifecycle();
  f.setIdle(false);
  f.emit('session_before_compact');
  f.emit('session_compact');
  expect(vi.getTimerCount()).toBe(0);
  f.send('one');
  f.send('two');
  vi.advanceTimersByTime(200);
  expect(f.sent).toEqual([]);
  f.setIdle(true);
  vi.runAllTimers();
  expect(f.sent).toEqual(['one', 'two']);
  expect(vi.getTimerCount()).toBe(0);
});

test('native cancellation releases queued messages and does not change active steering', () => {
  const f = lifecycle();
  f.setIdle(false);
  f.gate.pi.sendMessage(notice('active'), { deliverAs: 'steer' });
  f.emit('session_before_compact');
  f.send('queued');
  expect(f.sent).toEqual(['active']);
  f.setIdle(true);
  f.emit('session_compact_failed');
  expect(f.sent).toEqual(['active', 'queued']);
});

test('a retired callback cannot deliver into another session or release its queue', () => {
  let id = 'first';
  const f = lifecycle({ getSessionId: () => id });
  const finish = f.gate.beginManaged();
  f.send('old');
  f.emit('session_shutdown', 'resume');
  expect(f.warn).toHaveBeenCalledWith(expect.stringMatching(/1 .*not delivered/i), 'warning');
  id = 'second';
  f.emit('session_start', 'resume');
  const next = f.gate.beginManaged();
  f.send('new');
  finish();
  expect(f.sent).toEqual([]);
  next();
  expect(f.sent).toEqual(['new']);
});

test('a reload hands accepted messages only to the admitted replacement on the same manager', () => {
  const f = lifecycle();
  const finish = f.gate.beginManaged();
  f.send('accepted');
  f.gate.pi.sendMessage(notice('intercom_message'), { deliverAs: 'steer' });
  f.admit(false);
  finish();
  expect(f.sent).toEqual([]);
  f.emit('session_shutdown', 'reload');
  const other = lifecycle(undefined, 'reload');
  const next = lifecycle(f.manager, 'reload');
  next.send('later');
  vi.runAllTimers();
  expect(next.sent).toEqual([]);
  next.gate.ready();
  vi.runAllTimers();
  expect(other.sent).toEqual([]);
  expect(next.sent).toEqual(['accepted', 'intercom_message', 'later']);
  expect(next.scans).toEqual([['accepted', 'intercom_message']]);
  expect(f.scans).toEqual([]);
  expect(f.sent).toEqual([]);
});

test('a scheduled wakeup stays due while Pi reports idle before the managed callback', async () => {
  const f = lifecycle();
  f.gate.pi.appendEntry = () => {};
  const scheduler = new SessionScheduler(f.gate.pi, fakeTime(), () => true, f.gate.blocked);
  onTestFinished(() => scheduler.shutdown());
  await scheduler.schedule({ delaySeconds: 60, prompt: 'check' }, f.ctx);
  const finish = f.gate.beginManaged();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(scheduler.listTriggers().map(trigger => trigger.state)).toEqual(['due']);
  finish();
  await vi.advanceTimersByTimeAsync(1000);
  expect(f.sent).toEqual(['check']);
  expect(scheduler.listTriggers()).toEqual([]);
});

test('an expired intercom ask is not injected after its deadline', () => {
  const f = lifecycle();
  const finish = f.gate.beginManaged();
  for (const id of ['expired', 'live']) {
    f.gate.pi.sendMessage({ ...notice('intercom_message'), details: { message: { id } } }, { triggerTurn: true });
  }
  f.gate.expireIntercom('expired');
  finish();
  expect(f.sent).toEqual(['intercom_message']);
});

test('an old completion callback cannot open the next compaction', () => {
  const f = lifecycle();
  const first = f.gate.beginManaged();
  first();
  const second = f.gate.beginManaged();
  f.send('next');
  first();
  expect(f.sent).toEqual([]);
  second();
  expect(f.sent).toEqual(['next']);
});

test('a user send released into a busy session has a delivery mode', () => {
  const f = lifecycle();
  const release = f.gate.beginManaged();
  f.gate.pi.sendUserMessage('prompt');
  f.setIdle(false);
  release();
  expect(f.modes).toEqual(['followUp']);
});

test('an intercepted prompt does not hold later work forever or cause a retry', () => {
  const f = lifecycle();
  const release = f.gate.beginManaged();
  f.gate.pi.sendUserMessage('handled by input');
  f.send('completion');
  release();
  expect(f.sent).toEqual(['handled by input']);
  vi.runAllTimers();
  expect(f.sent).toEqual(['handled by input', 'completion']);
  expect(vi.getTimerCount()).toBe(0);
});

test('passive notices and next-turn messages do not jump ahead of an earlier completion', () => {
  const f = lifecycle();
  const release = f.gate.beginManaged();
  f.send('first');
  f.gate.pi.sendMessage(notice('passive'), { triggerTurn: false });
  f.gate.pi.sendMessage(notice('later'), { deliverAs: 'nextTurn' });
  expect(f.sent).toEqual([]);
  release();
  expect(f.sent).toEqual(['first', 'passive', 'later']);
});
