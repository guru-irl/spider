import { Agent } from '@earendil-works/pi-agent-core';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { expect, onTestFinished, test, vi } from 'vitest';
import { assistant, pi, sessionModel, setupIsolated } from './harness.js';
import { installCompactionDelivery } from '../delivery.js';
import type { JobNotice } from '../../../../herdr/src/jobs/monitor.js';
import { createJobStore } from '../../../../herdr/src/jobs/store.js';
import { deferred, monitorFixture, on, program } from '../../../../herdr/src/__tests__/herdr-monitor-fixture.js';

function latch() {
  let resolve!: () => void;
  const promise = new Promise<void>(ready => { resolve = ready; });
  return { promise, resolve };
}

async function runningSession(child = false, holdSecondTool = false) {
  const f = setupIsolated(child);
  const handlers = new Map<string, Array<(event: any, ctx: ExtensionContext) => unknown>>();
  const runtime = pi.createExtensionRuntime();
  let failSend = false;
  const api = {
    on(name: string, fn: any) { handlers.set(name, [...handlers.get(name) ?? [], fn]); },
    sendMessage: (...args: Parameters<ExtensionAPI['sendMessage']>) => {
      if (failSend) { failSend = false; throw new Error('send unavailable'); }
      runtime.sendMessage(...args);
    },
    sendUserMessage: (...args: Parameters<ExtensionAPI['sendUserMessage']>) => runtime.sendUserMessage(...args),
  } as unknown as ExtensionAPI;
  let admitted = true;
  const sm = pi.SessionManager.inMemory(f.ctx.cwd);
  const gate = installCompactionDelivery(api, () => admitted);
  api.on('session_shutdown', gate.retireSession);
  let context!: ExtensionContext;
  api.on('session_start', (_event, ctx) => { context = ctx; });
  const inTool = latch(), finishTool = latch(), inSecondTool = latch(), finishSecondTool = latch();
  let requests = 0, starts = 0, toolCalls = 0;
  const contexts: string[][] = [];
  const agent = new Agent({ initialState: { model: sessionModel }, convertToLlm: pi.convertToLlm,
    streamFn: async (_model, request, options) => {
      const reply = assistant('done');
      if (options?.signal?.aborted) reply.stopReason = 'aborted';
      else {
        contexts.push(request.messages.flatMap(message => message.role !== 'user' ? [] : typeof message.content === 'string'
          ? [message.content] : message.content.flatMap(block => block.type === 'text' ? [block.text] : [])));
        requests++;
      }
      if (!options?.signal?.aborted && (requests === 1 || holdSecondTool && requests === 2)) {
        reply.stopReason = 'toolUse';
        reply.content = [{ type: 'toolCall', id: `call-${requests}`, name: 'work', arguments: {} }];
      }
      const stream = createAssistantMessageEventStream();
      stream.push({ type: 'start', partial: { ...reply, content: [] } });
      stream.push({ type: 'done', reason: reply.stopReason, message: reply });
      stream.end();
      return stream;
    } });
  const work = { name: 'work', label: 'work', description: 'fixture', parameters: { type: 'object', properties: {} },
    async execute() {
      if (++toolCalls === 1) { inTool.resolve(); await finishTool.promise; }
      else { inSecondTool.resolve(); await finishSecondTool.promise; }
      return { content: [{ type: 'text', text: 'result' }], details: {} };
    } };
  const session = new pi.AgentSession({ cwd: f.ctx.cwd, agent, sessionManager: sm, baseToolsOverride: { work },
    settingsManager: pi.SettingsManager.inMemory({ compaction: { enabled: false, keepRecentTokens: 100 }, retry: { enabled: false } }),
    modelRuntime: { getModel: () => sessionModel, getPhysicalModel: () => sessionModel, hasConfiguredAuth: () => true,
      getAuth: async () => undefined, isUsingOAuth: () => false },
    resourceLoader: { getExtensions: () => ({ extensions: [{ path: 'fixture', handlers, tools: new Map(), commands: new Map(), flags: new Map(), shortcuts: new Map(), messageRenderers: new Map() }], runtime }),
      getSystemPrompt: () => 'fixture', getAppendSystemPrompt: () => [], getSkills: () => ({ skills: [] }),
      getAgentsFiles: () => ({ agentsFiles: [] }), getPrompts: () => ({ prompts: [] }) },
  } as any);
  onTestFinished(async () => { finishTool.resolve(); finishSecondTool.resolve(); await session.waitForIdle(); session.dispose(); });
  session.subscribe(event => { if (event.type === 'agent_start') starts++; });
  await session.extensionRunner!.emit({ type: 'session_start', reason: 'startup' });
  const run = session.prompt('start');
  await inTool.promise;
  return { api, gate, session, sm, run, finishTool, inSecondTool, finishSecondTool, contexts, requests: () => requests, starts: () => starts,
    admit: (allowed: boolean) => { admitted = allowed; },
    failNextSend: () => { failSend = true; },
    startWith: (manager: ExtensionContext['sessionManager'], overrides: Partial<ExtensionContext> = {}) => {
      for (const handler of handlers.get('session_start') ?? []) handler({ type: 'session_start', reason: 'resume' }, { ...context, sessionManager: manager, ...overrides });
    },
    installPeer: () => {
      const previous = handlers.get('session_start')?.length ?? 0;
      const peer = installCompactionDelivery(api, () => admitted);
      for (const handler of (handlers.get('session_start') ?? []).slice(previous)) handler({ type: 'session_start', reason: 'reload' }, context);
      return peer;
    } };
}

const notices = ['spider.job_done', 'spider.subagent_done', 'spider.message_delivered', 'spider.escalation'];
const kinds = [...notices, 'intercom_message'];
const entries = (sm: ReturnType<typeof pi.SessionManager.inMemory>) => sm.getBranch()
  .filter(entry => entry.type === 'custom_message' && kinds.includes(entry.customType))
  .map(entry => entry.type === 'custom_message' ? entry.customType : '');

for (const action of ['escape', 'dequeue'] as const) test(`keeps queued notices when the user chooses ${action}`, async () => {
  const f = await runningSession();
  await f.session.followUp('typed by the user');
  for (const customType of notices) f.gate.pi.sendMessage({ customType, content: customType, display: true }, { triggerTurn: true });
  const restored = f.session.clearQueue();
  expect(restored).toEqual({ steering: [], followUp: ['typed by the user'] });
  const abort = action === 'escape' ? f.session.abort() : undefined;
  f.finishTool.resolve();
  await Promise.all([f.run, abort]);
  expect(entries(f.sm).sort()).toEqual([...notices].sort());
  if (action === 'escape') { expect(f.requests()).toBe(1); expect(f.starts()).toBe(1); }
  else expect(f.contexts[1]?.filter(text => notices.includes(text)).sort()).toEqual([...notices].sort());
  await f.session.prompt('continue');
  expect(entries(f.sm).sort()).toEqual([...notices].sort());
});

for (const customType of ['spider.job_done', 'spider.subagent_done']) test(`a later ${customType} wakes the agent after Escape`, async () => {
  const f = await runningSession();
  const abort = f.session.abort();
  f.finishTool.resolve();
  await Promise.all([f.run, abort]);
  f.gate.pi.sendMessage({ customType, content: 'later', display: true }, { triggerTurn: true });
  await new Promise<void>(resolve => setImmediate(resolve));
  await f.session.waitForIdle();
  expect(entries(f.sm)).toEqual([customType]);
  expect(f.starts()).toBe(2);
});

test('a queue clear leaves intercom messages and questions to intercom', async () => {
  const f = await runningSession();
  f.gate.pi.sendMessage({ customType: 'intercom_message', content: 'plain', display: true,
    details: { message: { id: 'plain', expectsReply: false } } }, { triggerTurn: true });
  f.gate.pi.sendMessage({ customType: 'intercom_message', content: 'question', display: true,
    details: { message: { id: 'question', expectsReply: true } } }, { triggerTurn: true });
  f.session.clearQueue();
  const abort = f.session.abort();
  f.finishTool.resolve();
  await Promise.all([f.run, abort]);
  expect(f.sm.getBranch().filter(entry => entry.type === 'custom_message').map(entry => entry.content)).toEqual([]);
  expect(f.starts()).toBe(1);
});

test('a cleared question does not hold a later notice', async () => {
  const f = await runningSession(false, true);
  f.gate.pi.sendMessage({ customType: 'intercom_message', content: 'question', display: true,
    details: { message: { id: 'question', expectsReply: true } } }, { triggerTurn: true });
  f.session.clearQueue();
  f.gate.pi.sendMessage({ customType: 'spider.job_done', content: 'job', display: true }, { triggerTurn: true });
  f.finishTool.resolve();
  await f.inSecondTool.promise;
  expect(entries(f.sm)).toEqual(['spider.job_done']);
  f.finishSecondTool.resolve();
  await f.run;
});

test('a child session keeps the original delivery API', async () => {
  const f = await runningSession(true);
  expect(f.gate.pi).toBe(f.api);
  f.finishTool.resolve();
  await f.run;
});

test('a session without an identity cannot attach a notice to another session', async () => {
  const f = await runningSession();
  const manager = { getSessionId: () => '' } as ExtensionContext['sessionManager'];
  f.startWith(manager);
  const agent = { steeringQueue: { messages: [{ role: 'custom', customType: 'spider.job_done', content: 'old', display: true }] },
    followUpQueue: { messages: [] }, clearAllQueues() {} };
  const foreign = Object.assign(Object.create(pi.AgentSession.prototype), {
    sessionManager: manager, agent, _steeringMessages: [], _followUpMessages: [], _emitQueueUpdate() {},
  }) as InstanceType<typeof pi.AgentSession>;
  foreign.clearQueue();
  const abort = f.session.abort();
  f.finishTool.resolve();
  await Promise.all([f.run, abort]);
  expect(entries(f.sm)).toEqual([]);
});

for (const missing of ['steeringQueue', 'followUpQueue'] as const) test(`an unrecognized ${missing} layout is left to Pi`, async () => {
  const f = await runningSession();
  const notice = { role: 'custom', customType: 'spider.job_done', content: 'job', display: true };
  const agent = { steeringQueue: { messages: [notice] }, followUpQueue: { messages: [notice] }, clearAllQueues() {} };
  (agent[missing] as { messages?: unknown[] }).messages = undefined;
  const foreign = Object.assign(Object.create(pi.AgentSession.prototype), {
    sessionManager: f.sm, agent, _steeringMessages: ['typed'], _followUpMessages: [], _emitQueueUpdate() {},
  }) as InstanceType<typeof pi.AgentSession>;
  expect(foreign.clearQueue()).toEqual({ steering: ['typed'], followUp: [] });
  f.finishTool.resolve();
  await f.run;
  expect(entries(f.sm)).toEqual([]);
});

test('overlapping registrations neither duplicate notices nor remove the new owner', async () => {
  const f = await runningSession(), peer = f.installPeer();
  f.gate.pi.sendMessage({ customType: 'spider.job_done', content: 'first', display: true }, { triggerTurn: true });
  f.session.clearQueue();
  f.gate.retireSession({ type: 'session_shutdown', reason: 'reload' });
  peer.pi.sendMessage({ customType: 'spider.subagent_done', content: 'second', display: true }, { triggerTurn: true });
  f.session.clearQueue();
  const abort = f.session.abort();
  f.finishTool.resolve();
  await Promise.all([f.run, abort]);
  expect(entries(f.sm)).toEqual(['spider.job_done', 'spider.subagent_done']);
});

test('a remote job notice recovered after Escape is observed by its monitor', async () => {
  const f = await runningSession(), h = await monitorFixture(), submitted = deferred<JobNotice>();
  const monitor = h.monitor({
    observedJobMessages: async () => f.sm.getBranch().flatMap(entry => {
      if (entry.type !== 'custom_message' || entry.customType !== 'spider.job_done') return [];
      return [(entry.details as JobNotice['details']).jobId];
    }),
    notifier: notice => { f.gate.pi.sendMessage(notice, { triggerTurn: true, deliverAs: 'steer' }); submitted.resolve(notice); },
  });
  const job = await monitor.start(program, h.owner, on, { background: true });
  await monitor.detach(job.id);
  h.complete(job.address);
  expect((await submitted.promise).details.jobId).toBe(job.id);
  f.session.clearQueue();
  const abort = f.session.abort();
  f.finishTool.resolve();
  await Promise.all([f.run, abort]);
  expect(entries(f.sm)).toEqual(['spider.job_done']);
  await monitor.reconcile();
  expect((await createJobStore(h.f.root, h.owner.sessionId).read()).jobs[0].notice).toBe('observed');
  await monitor.reconcile();
  expect(entries(f.sm)).toEqual(['spider.job_done']);
});

test('repeated queue returns preserve each notice and leave other extensions to Pi', async () => {
  const f = await runningSession();
  const details = { message: { id: 'notice-1', content: { text: 'hello' } }, from: { id: 'peer' } };
  const message = { customType: 'spider.job_done', content: 'hello', display: true, details };
  f.gate.pi.sendMessage(message, { triggerTurn: true, deliverAs: 'followUp' });
  f.gate.pi.sendMessage({ customType: 'another-extension', content: 'foreign', display: true }, { triggerTurn: true });
  f.session.agent.steer({ role: 'user', customType: 'spider.job_done', content: 'not a custom notice', timestamp: 1 } as any);
  await f.session.steer('typed first');
  expect(f.session.clearQueue()).toEqual({ steering: ['typed first'], followUp: [] });
  f.gate.pi.sendMessage(message, { triggerTurn: true });
  await f.session.followUp('typed second');
  expect(f.session.clearQueue()).toEqual({ steering: [], followUp: ['typed second'] });
  const abort = f.session.abort();
  f.finishTool.resolve();
  await Promise.all([f.run, abort]);
  const notices = f.sm.getBranch().filter(entry => entry.type === 'custom_message');
  expect(notices.map(entry => ({ customType: entry.customType, content: entry.content, display: entry.display, details: entry.details })))
    .toEqual([message, message]);
  await f.session.prompt('continue');
  expect(entries(f.sm)).toEqual(['spider.job_done', 'spider.job_done']);
});

test('a queued notice survives closed admission', async () => {
  const f = await runningSession();
  f.gate.pi.sendMessage({ customType: 'spider.job_done', content: 'job', display: true }, { triggerTurn: true });
  f.admit(false);
  f.session.clearQueue();
  const abort = f.session.abort();
  f.finishTool.resolve();
  await Promise.all([f.run, abort]);
  expect(entries(f.sm)).toEqual([]);
  f.admit(true);
  f.gate.ready();
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(entries(f.sm)).toEqual(['spider.job_done']);
  expect(f.starts()).toBe(1);
  await f.session.prompt('continue');
  expect(entries(f.sm)).toEqual(['spider.job_done']);
});

test('a later cleared notice cannot overtake one waiting for admission', async () => {
  const f = await runningSession();
  f.gate.pi.sendMessage({ customType: 'spider.job_done', content: 'first', display: true }, { triggerTurn: true });
  f.admit(false);
  f.session.clearQueue();
  f.admit(true);
  await f.session.sendCustomMessage({ customType: 'spider.subagent_done', content: 'second', display: true }, { triggerTurn: true });
  f.session.clearQueue();
  await new Promise<void>(resolve => setImmediate(resolve));
  const abort = f.session.abort();
  f.finishTool.resolve();
  await Promise.all([f.run, abort]);
  expect(entries(f.sm)).toEqual(['spider.job_done', 'spider.subagent_done']);
  f.gate.ready();
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(entries(f.sm)).toEqual(['spider.job_done', 'spider.subagent_done']);
});

test('settlement does not start unrelated queued work', async () => {
  const f = await runningSession();
  f.gate.pi.sendMessage({ customType: 'spider.job_done', content: 'job', display: true }, { triggerTurn: true });
  f.admit(false);
  f.session.clearQueue();
  f.gate.pi.sendUserMessage('queued extension work');
  f.admit(true);
  f.finishTool.resolve();
  await f.run;
  await new Promise<void>(resolve => setImmediate(resolve));
  await f.session.waitForIdle();
  expect(f.starts()).toBe(1);
  f.gate.ready();
  await new Promise<void>(resolve => setImmediate(resolve));
  await f.session.waitForIdle();
  expect(entries(f.sm)).toEqual(['spider.job_done']);
  expect(f.starts()).toBe(2);
});

test('a cleared notice waits for managed compaction without starting a turn', async () => {
  const f = await runningSession();
  f.gate.pi.sendMessage({ customType: 'spider.job_done', content: 'job', display: true }, { triggerTurn: true });
  const release = f.gate.beginManaged();
  f.session.clearQueue();
  const abort = f.session.abort();
  f.finishTool.resolve();
  await Promise.all([f.run, abort]);
  expect(entries(f.sm)).toEqual([]);
  release();
  expect(entries(f.sm)).toEqual(['spider.job_done']);
  expect(f.starts()).toBe(1);
});

test('a notice cleared while compaction settles is saved without another delivery', async () => {
  const f = await runningSession();
  f.gate.pi.sendMessage({ customType: 'spider.job_done', content: 'job', display: true }, { triggerTurn: true });
  for (const type of ['session_before_compact', 'session_compact']) await f.session.extensionRunner!.emit({ type, reason: 'manual' } as any);
  expect(f.gate.blocked()).toBe(true);
  f.session.clearQueue();
  const abort = f.session.abort();
  f.finishTool.resolve();
  await Promise.all([f.run, abort]);
  await vi.waitFor(() => expect(entries(f.sm)).toEqual(['spider.job_done']));
  expect(f.starts()).toBe(1);
});

test('a reload keeps a rescued notice only for the same session', async () => {
  const f = await runningSession();
  f.gate.pi.sendMessage({ customType: 'spider.job_done', content: 'job', display: true }, { triggerTurn: true });
  f.admit(false);
  f.session.clearQueue();
  const abort = f.session.abort();
  f.finishTool.resolve();
  await Promise.all([f.run, abort]);
  f.gate.retireSession({ type: 'session_shutdown', reason: 'reload' });
  await f.session.extensionRunner!.emit({ type: 'session_start', reason: 'reload' });
  f.admit(true);
  f.gate.ready();
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(entries(f.sm)).toEqual(['spider.job_done']);
  expect(f.starts()).toBe(1);
});

for (const reason of ['new', 'resume', 'fork'] as const) test(`a rescued notice never crosses ${reason}`, async () => {
  const f = await runningSession();
  f.gate.pi.sendMessage({ customType: 'spider.job_done', content: 'old', display: true }, { triggerTurn: true });
  f.admit(false);
  f.session.clearQueue();
  const abort = f.session.abort();
  f.finishTool.resolve();
  await Promise.all([f.run, abort]);
  const warning = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  try {
    f.gate.retireSession({ type: 'session_shutdown', reason });
    expect(warning).toHaveBeenCalledWith(expect.stringMatching(/queued message was not delivered/));
  } finally { warning.mockRestore(); }
  f.sm.newSession();
  await f.session.extensionRunner!.emit({ type: 'session_start', reason });
  f.admit(true);
  f.gate.ready();
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(entries(f.sm)).toEqual([]);
  f.session.refreshContext();
  f.gate.pi.sendMessage({ customType: 'spider.subagent_done', content: 'new', display: true }, { triggerTurn: true });
  await new Promise<void>(resolve => setImmediate(resolve));
  await f.session.waitForIdle();
  expect(entries(f.sm)).toEqual(['spider.subagent_done']);
  expect(f.starts()).toBe(2);
});

test('clearing after one notice is consumed keeps both notices once', async () => {
  const f = await runningSession(false, true);
  f.gate.pi.sendMessage({ customType: 'spider.job_done', content: 'first', display: true }, { triggerTurn: true });
  f.finishTool.resolve();
  await f.inSecondTool.promise;
  expect(entries(f.sm)).toEqual(['spider.job_done']);
  f.gate.pi.sendMessage({ customType: 'spider.subagent_done', content: 'second', display: true }, { triggerTurn: true });
  f.session.clearQueue();
  const abort = f.session.abort();
  f.finishSecondTool.resolve();
  await Promise.all([f.run, abort]);
  await f.session.prompt('continue');
  expect(entries(f.sm)).toEqual(['spider.job_done', 'spider.subagent_done']);
});

for (const replacement of ['manager', 'identity'] as const) test(`a queue clear cannot deliver after ${replacement} changes`, async () => {
  const f = await runningSession();
  f.gate.pi.sendMessage({ customType: 'spider.job_done', content: 'old', display: true }, { triggerTurn: true });
  const other = pi.SessionManager.inMemory(f.sm.getCwd());
  other.newSession({ id: f.sm.getSessionId() });
  let changed = false;
  f.session.subscribe(event => {
    if (event.type !== 'queue_update' || changed) return;
    changed = true;
    if (replacement === 'identity') f.sm.newSession();
    f.startWith(replacement === 'manager' ? other : f.sm);
  });
  f.session.clearQueue();
  expect(changed).toBe(true);
  const abort = f.session.abort();
  f.finishTool.resolve();
  await Promise.all([f.run, abort]);
  expect(entries(f.sm)).toEqual([]);
  expect(entries(other)).toEqual([]);
});

test('a session switch during recovery cannot move a later notice', async () => {
  const f = await runningSession();
  for (const customType of ['spider.job_done', 'spider.subagent_done']) {
    f.gate.pi.sendMessage({ customType, content: customType, display: true }, { triggerTurn: true, deliverAs: 'followUp' });
  }
  const abort = f.session.abort();
  f.finishTool.resolve();
  await Promise.all([f.run, abort]);
  let switched = false;
  f.session.subscribe(event => {
    if (event.type !== 'message_end' || event.message.role !== 'custom' || switched) return;
    switched = true;
    f.sm.newSession();
    f.startWith(f.sm);
  });
  f.session.clearQueue();
  expect(switched).toBe(true);
  expect(entries(f.sm)).toEqual([]);
});

test('a changed session identity cannot recover a notice into the new session', async () => {
  const f = await runningSession();
  f.gate.pi.sendMessage({ customType: 'spider.job_done', content: 'old', display: true }, { triggerTurn: true, deliverAs: 'followUp' });
  const abort = f.session.abort();
  f.finishTool.resolve();
  await Promise.all([f.run, abort]);
  expect(entries(f.sm)).toEqual([]);
  f.sm.newSession();
  f.session.clearQueue();
  expect(entries(f.sm)).toEqual([]);
});

test('a failed resend recovers without starting a turn', async () => {
  const f = await runningSession();
  await f.session.followUp('typed');
  f.gate.pi.sendMessage({ customType: 'spider.job_done', content: 'job', display: true }, { triggerTurn: true });
  f.failNextSend();
  expect(f.session.clearQueue()).toEqual({ steering: [], followUp: ['typed'] });
  const abort = f.session.abort();
  f.finishTool.resolve();
  await Promise.all([f.run, abort]);
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(entries(f.sm)).toEqual(['spider.job_done']);
  expect(f.starts()).toBe(1);
});

test('ordinary delivery and a plain abort do not duplicate notices left in Pi', async () => {
  const f = await runningSession();
  for (const customType of kinds) f.gate.pi.sendMessage({ customType, content: customType, display: true }, { triggerTurn: true });
  const abort = f.session.abort();
  f.finishTool.resolve();
  await Promise.all([f.run, abort]);
  await f.session.prompt('continue');
  expect(entries(f.sm).sort()).toEqual([...kinds].sort());
});

test('clearing one session never moves its notice into another session', async () => {
  const first = await runningSession();
  const second = await runningSession();
  first.gate.pi.sendMessage({ customType: 'spider.job_done', content: 'first', display: true }, { triggerTurn: true });
  second.gate.pi.sendMessage({ customType: 'spider.subagent_done', content: 'second', display: true }, { triggerTurn: true });
  first.session.clearQueue();
  const stop = first.session.abort();
  first.finishTool.resolve();
  await Promise.all([first.run, stop]);
  expect(entries(first.sm)).toEqual(['spider.job_done']);
  expect(entries(second.sm)).toEqual([]);
  second.finishTool.resolve();
  await second.run;
  expect(entries(second.sm)).toEqual(['spider.subagent_done']);
  expect(entries(first.sm)).toEqual(['spider.job_done']);
});
