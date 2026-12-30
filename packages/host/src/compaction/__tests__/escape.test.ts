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

async function runningSession(child = false, holdSecondTool = false, observerThrows = false) {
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
  const observed: string[][] = [];
  const gate = installCompactionDelivery(api, () => admitted, undefined, () => {
    observed.push(entries(sm));
    if (observerThrows && observed.length === 1) throw new Error('observation unavailable');
  });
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
  return { gate, session, sm, run, finishTool, inSecondTool, finishSecondTool, observed, contexts, requests: () => requests, starts: () => starts,
    admit: (allowed: boolean) => { admitted = allowed; },
    failNextSend: () => { failSend = true; },
    replaceIdle: (isIdle: ExtensionContext['isIdle']) => { const previous = context.isIdle; context.isIdle = isIdle; return () => { context.isIdle = previous; }; },
    on: (name: string, handler: (event: any, ctx: ExtensionContext) => unknown) => { handlers.set(name, [...handlers.get(name) ?? [], handler]); },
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

const kinds = ['spider.job_done', 'spider.subagent_done', 'spider.message_delivered', 'intercom_message'];
const entries = (sm: ReturnType<typeof pi.SessionManager.inMemory>) => sm.getBranch()
  .filter(entry => entry.type === 'custom_message' && kinds.includes(entry.customType))
  .map(entry => entry.type === 'custom_message' ? entry.customType : '');

for (const action of ['escape', 'dequeue'] as const) test(`keeps queued notices when the user chooses ${action}`, async () => {
  const f = await runningSession();
  await f.session.followUp('typed by the user');
  for (const customType of kinds) f.gate.pi.sendMessage({ customType, content: customType, display: true }, { triggerTurn: true });
  const restored = f.session.clearQueue();
  expect(restored).toEqual({ steering: [], followUp: ['typed by the user'] });
  const abort = action === 'escape' ? f.session.abort() : undefined;
  f.finishTool.resolve();
  await Promise.all([f.run, abort]);
  expect(entries(f.sm).sort()).toEqual([...kinds].sort());
  if (action === 'escape') { expect(f.requests()).toBe(1); expect(f.starts()).toBe(1); }
  else expect(f.contexts[1]?.filter(text => kinds.includes(text)).sort()).toEqual([...kinds].sort());
  await f.session.prompt('continue');
  expect(entries(f.sm).sort()).toEqual([...kinds].sort());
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

test('an unrecognized Pi queue layout still returns typed text', async () => {
  const f = await runningSession();
  const foreign = Object.assign(Object.create(pi.AgentSession.prototype), {
    sessionManager: f.sm, agent: { clearAllQueues() {} }, _steeringMessages: ['typed'], _followUpMessages: [], _emitQueueUpdate() {},
  }) as InstanceType<typeof pi.AgentSession>;
  let restored: ReturnType<typeof foreign.clearQueue> | undefined;
  expect(() => { restored = foreign.clearQueue(); }).not.toThrow();
  expect(restored).toEqual({ steering: ['typed'], followUp: [] });
  f.finishTool.resolve();
  await f.run;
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

test('child sessions also preserve remote job notices', async () => {
  const f = await runningSession(true);
  f.gate.pi.sendMessage({ customType: 'spider.job_done', content: 'job', display: true }, { triggerTurn: true });
  f.session.clearQueue();
  const abort = f.session.abort();
  f.finishTool.resolve();
  await Promise.all([f.run, abort]);
  expect(entries(f.sm)).toEqual(['spider.job_done']);
  expect(f.starts()).toBe(1);
});

test('repeated queue returns preserve each notice and leave other extensions to Pi', async () => {
  const f = await runningSession();
  const details = { message: { id: 'notice-1', content: { text: 'hello' } }, from: { id: 'peer' } };
  const message = { customType: 'intercom_message', content: 'hello', display: true, details };
  f.gate.pi.sendMessage(message, { triggerTurn: true, deliverAs: 'followUp' });
  f.gate.pi.sendMessage({ customType: 'another-extension', content: 'foreign', display: true }, { triggerTurn: true });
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
  expect(entries(f.sm)).toEqual(['intercom_message', 'intercom_message']);
});

for (const child of [false, true]) test(`a queued notice survives closed admission (child=${child})`, async () => {
  const f = await runningSession(child);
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

for (const child of [false, true]) test(`notices stay passive after Escape until the user continues (child=${child})`, async () => {
  const f = await runningSession(child);
  const abort = f.session.abort();
  f.finishTool.resolve();
  await Promise.all([f.run, abort]);
  f.gate.pi.sendMessage({ customType: 'spider.job_done', content: 'first', display: true }, { triggerTurn: true });
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(entries(f.sm)).toEqual(['spider.job_done']);
  expect(f.starts()).toBe(1);
  await f.session.prompt('user continues');
  f.gate.pi.sendMessage({ customType: 'spider.subagent_done', content: 'second', display: true }, { triggerTurn: true });
  await new Promise<void>(resolve => setImmediate(resolve));
  await f.session.waitForIdle();
  expect(entries(f.sm)).toEqual(['spider.job_done', 'spider.subagent_done']);
  expect(f.starts()).toBe(3);
});

test('a reload after Escape does not start a run for a later notice', async () => {
  const f = await runningSession();
  const abort = f.session.abort();
  f.finishTool.resolve();
  await Promise.all([f.run, abort]);
  f.gate.retireSession({ type: 'session_shutdown', reason: 'reload' });
  await f.session.extensionRunner!.emit({ type: 'session_start', reason: 'reload' });
  f.gate.ready();
  await new Promise<void>(resolve => setImmediate(resolve));
  f.gate.pi.sendMessage({ customType: 'spider.job_done', content: 'job', display: true }, { triggerTurn: true });
  await new Promise<void>(resolve => setImmediate(resolve));
  await f.session.waitForIdle();
  expect(entries(f.sm)).toEqual(['spider.job_done']);
  expect(f.starts()).toBe(1);
});

test('a reload keeps interrupted queued work stopped until the user continues', async () => {
  const f = await runningSession();
  const release = f.gate.beginManaged();
  f.gate.pi.sendUserMessage('queued extension work');
  f.gate.pi.sendMessage({ customType: 'spider.job_done', content: 'job', display: true }, { triggerTurn: true });
  const abort = f.session.abort();
  f.finishTool.resolve();
  await Promise.all([f.run, abort]);
  await f.session.extensionRunner!.emit({ type: 'session_compact_failed', reason: 'manual', aborted: true, willRetry: false, fromExtension: false });
  release();
  f.gate.retireSession({ type: 'session_shutdown', reason: 'reload' });
  await f.session.extensionRunner!.emit({ type: 'session_start', reason: 'reload' });
  f.gate.ready();
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(f.starts()).toBe(1);
  await f.session.prompt('user continues');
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
  const abort = f.session.abort();
  f.finishTool.resolve();
  await Promise.all([f.run, abort]);
  expect(entries(f.sm)).toEqual(['spider.job_done', 'spider.subagent_done']);
  f.gate.ready();
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(entries(f.sm)).toEqual(['spider.job_done', 'spider.subagent_done']);
});

test('Pi starting managed compaction does not count as the user pressing Escape', async () => {
  const f = await runningSession();
  const release = f.gate.beginManaged();
  f.gate.pi.sendMessage({ customType: 'spider.job_done', content: 'job', display: true }, { triggerTurn: true });
  const internalAbort = f.session.abort();
  f.finishTool.resolve();
  await Promise.all([f.run, internalAbort]);
  release();
  await f.session.waitForIdle();
  expect(entries(f.sm)).toEqual(['spider.job_done']);
  expect(f.starts()).toBe(2);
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

test('a notice queued during cancelled manual compaction does not start a run', async () => {
  const f = await runningSession();
  f.finishTool.resolve();
  await f.run;
  f.sm.appendMessage({ role: 'user', content: 'history '.repeat(1000), timestamp: 1 });
  f.sm.appendMessage(assistant('prior'));
  f.session.refreshContext();
  const preparing = latch(), finish = latch();
  f.on('session_before_compact', async event => {
    preparing.resolve();
    await finish.promise;
    return { compaction: { summary: 'summary', firstKeptEntryId: event.preparation.firstKeptEntryId, tokensBefore: event.preparation.tokensBefore } };
  });
  const compact = f.session.compact().catch(error => error);
  await preparing.promise;
  f.gate.pi.sendMessage({ customType: 'spider.job_done', content: 'job', display: true }, { triggerTurn: true });
  f.session.abortCompaction();
  finish.resolve();
  expect(await compact).toBeInstanceOf(Error);
  await f.session.waitForIdle();
  expect(entries(f.sm)).toEqual(['spider.job_done']);
  expect(f.starts()).toBe(1);
});

test('a notice arriving while cancellation settles does not restart the agent', async () => {
  const f = await runningSession();
  f.finishTool.resolve();
  await f.run;
  const release = f.gate.beginManaged();
  await f.session.extensionRunner!.emit({ type: 'session_compact_failed', reason: 'manual', aborted: true, willRetry: false, fromExtension: false });
  f.gate.pi.sendMessage({ customType: 'spider.job_done', content: 'job', display: true }, { triggerTurn: true });
  release();
  await f.session.waitForIdle();
  expect(entries(f.sm)).toEqual(['spider.job_done']);
  expect(f.starts()).toBe(1);
});

test('an explicit decision answer can resume after compaction cancellation', async () => {
  const f = await runningSession();
  const release = f.gate.beginManaged();
  f.gate.pi.sendMessage({ customType: 'spider.decision', content: 'answer', display: true }, { triggerTurn: true });
  const abort = f.session.abort();
  f.finishTool.resolve();
  await Promise.all([f.run, abort]);
  await f.session.extensionRunner!.emit({ type: 'session_compact_failed', reason: 'manual', aborted: true, willRetry: false, fromExtension: false });
  release();
  await f.session.waitForIdle();
  expect(f.sm.getBranch().filter(entry => entry.type === 'custom_message' && entry.customType === 'spider.decision')).toHaveLength(1);
  expect(f.starts()).toBe(2);
});

test('an interrupted compaction holds other queued work until the user continues', async () => {
  const f = await runningSession();
  const release = f.gate.beginManaged();
  f.gate.pi.sendUserMessage('queued extension work');
  f.gate.pi.sendMessage({ customType: 'spider.job_done', content: 'job', display: true }, { triggerTurn: true });
  const abort = f.session.abort();
  f.finishTool.resolve();
  await Promise.all([f.run, abort]);
  await f.session.extensionRunner!.emit({ type: 'session_compact_failed', reason: 'manual', aborted: true, willRetry: false, fromExtension: false });
  release();
  await new Promise<void>(resolve => setImmediate(resolve));
  await f.session.waitForIdle();
  expect(f.starts()).toBe(1);
  await f.session.prompt('user continues');
  expect(entries(f.sm)).toEqual(['spider.job_done']);
  const texts = f.sm.getBranch().flatMap(entry => entry.type === 'message' && entry.message.role === 'user'
    ? [typeof entry.message.content === 'string' ? entry.message.content : entry.message.content.filter(block => block.type === 'text').map(block => block.text).join('')] : []);
  expect(texts.filter(text => text === 'queued extension work')).toHaveLength(1);
});

test('a notice queued during managed compaction does not restart an aborted run', async () => {
  const f = await runningSession();
  const release = f.gate.beginManaged();
  f.gate.pi.sendMessage({ customType: 'spider.job_done', content: 'job', display: true }, { triggerTurn: true });
  const abort = f.session.abort();
  f.finishTool.resolve();
  await Promise.all([f.run, abort]);
  await f.session.extensionRunner!.emit({ type: 'session_compact_failed', reason: 'manual', aborted: true, willRetry: false, fromExtension: false });
  release();
  await f.session.waitForIdle();
  expect(entries(f.sm)).toEqual(['spider.job_done']);
  expect(f.starts()).toBe(1);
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

test('a later notice follows an unexpired question after the run settles', async () => {
  const f = await runningSession();
  f.gate.pi.sendMessage({ customType: 'intercom_message', content: 'question', display: true,
    details: { message: { id: 'question', expectsReply: true } } }, { triggerTurn: true });
  f.session.clearQueue();
  f.gate.pi.sendMessage({ customType: 'spider.job_done', content: 'job', display: true }, { triggerTurn: true });
  f.finishTool.resolve();
  await f.run;
  await new Promise<void>(resolve => setImmediate(resolve));
  await f.session.waitForIdle();
  expect(entries(f.sm)).toEqual(['intercom_message', 'spider.job_done']);
  expect(f.starts()).toBe(2);
});

test('an ordinary intercom notice does not hold a later steer', async () => {
  const f = await runningSession(false, true);
  f.gate.pi.sendMessage({ customType: 'intercom_message', content: 'message', display: true }, { triggerTurn: true });
  f.session.clearQueue();
  f.gate.pi.sendMessage({ customType: 'spider.job_done', content: 'job', display: true }, { triggerTurn: true });
  f.finishTool.resolve();
  await f.inSecondTool.promise;
  expect(entries(f.sm)).toEqual(['intercom_message', 'spider.job_done']);
  f.finishSecondTool.resolve();
  await f.run;
  expect(entries(f.sm)).toEqual(['intercom_message', 'spider.job_done']);
});

test('an unexpired question is delivered once after the run settles', async () => {
  const f = await runningSession();
  f.gate.pi.sendMessage({ customType: 'intercom_message', content: 'question', display: true,
    details: { message: { id: 'question', expectsReply: true } } }, { triggerTurn: true });
  f.session.clearQueue();
  f.finishTool.resolve();
  await f.run;
  expect(entries(f.sm)).toEqual(['intercom_message']);
  await f.session.prompt('continue');
  expect(entries(f.sm)).toEqual(['intercom_message']);
});

test('an unavailable idle check leaves a held question and later notice safe', async () => {
  const f = await runningSession();
  f.gate.pi.sendMessage({ customType: 'intercom_message', content: 'question', display: true,
    details: { message: { id: 'question', expectsReply: true } } }, { triggerTurn: true });
  f.session.clearQueue();
  const restore = f.replaceIdle(() => { throw new Error('context unavailable'); });
  expect(() => f.gate.pi.sendMessage({ customType: 'spider.job_done', content: 'job', display: true }, { triggerTurn: true })).not.toThrow();
  restore();
  f.finishTool.resolve();
  await f.run;
  await new Promise<void>(resolve => setImmediate(resolve));
  await f.session.waitForIdle();
  expect(entries(f.sm)).toEqual(['intercom_message', 'spider.job_done']);
});

for (const expired of [false, true]) test(`a held question survives reload without bypassing expiry (expired=${expired})`, async () => {
  const f = await runningSession();
  f.gate.pi.sendMessage({ customType: 'intercom_message', content: 'question', display: true,
    details: { message: { id: 'question', expectsReply: true } } }, { triggerTurn: true });
  f.session.clearQueue();
  f.gate.retireSession({ type: 'session_shutdown', reason: 'reload' });
  await f.session.extensionRunner!.emit({ type: 'session_start', reason: 'reload' });
  f.gate.ready();
  await new Promise<void>(resolve => setImmediate(resolve));
  if (expired) f.gate.expireIntercom('question');
  f.finishTool.resolve();
  await f.run;
  expect(entries(f.sm)).toEqual(expired ? [] : ['intercom_message']);
});

test('an expired question stays out of history after a busy queue is cleared', async () => {
  const f = await runningSession();
  f.gate.pi.sendMessage({ customType: 'intercom_message', content: 'question', display: true,
    details: { message: { id: 'expired', expectsReply: true } } }, { triggerTurn: true });
  f.session.clearQueue();
  f.gate.expireIntercom('expired');
  f.finishTool.resolve();
  await f.run;
  expect(entries(f.sm)).toEqual([]);
});

test('a later notice is not stranded when a deferred question expires', async () => {
  const f = await runningSession();
  f.gate.pi.sendMessage({ customType: 'intercom_message', content: 'question', display: true,
    details: { message: { id: 'expired', expectsReply: true } } }, { triggerTurn: true });
  f.session.clearQueue();
  f.gate.pi.sendMessage({ customType: 'spider.job_done', content: 'job', display: true }, { triggerTurn: true });
  f.gate.expireIntercom('expired');
  f.finishTool.resolve();
  await f.run;
  expect(entries(f.sm)).toEqual(['spider.job_done']);
});

test('an expired intercom question is not restored from the admission queue', async () => {
  const f = await runningSession();
  f.gate.pi.sendMessage({ customType: 'intercom_message', content: 'question', display: true, details: { message: { id: 'expired' } } }, { triggerTurn: true });
  f.admit(false);
  f.session.clearQueue();
  f.gate.expireIntercom('expired');
  const abort = f.session.abort();
  f.finishTool.resolve();
  await Promise.all([f.run, abort]);
  f.admit(true);
  f.gate.ready();
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(entries(f.sm)).toEqual([]);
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

test('an idle queue return observes an intercom message after it is saved', async () => {
  const f = await runningSession();
  f.gate.pi.sendMessage({ customType: 'intercom_message', content: 'hello', display: true,
    details: { message: { id: 'question', expectsReply: true } } }, { triggerTurn: true, deliverAs: 'followUp' });
  const abort = f.session.abort();
  f.finishTool.resolve();
  await Promise.all([f.run, abort]);
  expect(entries(f.sm)).toEqual([]);
  f.session.clearQueue();
  expect(entries(f.sm)).toEqual(['intercom_message']);
  expect(f.observed).toEqual([['intercom_message']]);
  expect(f.starts()).toBe(1);
});

for (const child of [false, true]) test(`a failed resend recovers at settlement (child=${child})`, async () => {
  const f = await runningSession(child);
  await f.session.followUp('typed');
  f.gate.pi.sendMessage({ customType: 'spider.job_done', content: 'job', display: true }, { triggerTurn: true });
  f.failNextSend();
  expect(f.session.clearQueue()).toEqual({ steering: [], followUp: ['typed'] });
  const abort = f.session.abort();
  f.finishTool.resolve();
  await Promise.all([f.run, abort]);
  expect(entries(f.sm)).toEqual(['spider.job_done']);
  expect(f.starts()).toBe(1);
});

test('an unavailable idle check cannot consume typed text or replay a saved notice', async () => {
  const f = await runningSession();
  await f.session.followUp('typed');
  f.gate.pi.sendMessage({ customType: 'intercom_message', content: 'hello', display: true }, { triggerTurn: true, deliverAs: 'followUp' });
  const abort = f.session.abort();
  f.finishTool.resolve();
  await Promise.all([f.run, abort]);
  f.startWith(f.sm, { isIdle: () => { throw new Error('context unavailable'); } });
  let restored: ReturnType<typeof f.session.clearQueue> | undefined;
  expect(() => { restored = f.session.clearQueue(); }).not.toThrow();
  expect(restored).toEqual({ steering: [], followUp: ['typed'] });
  expect(entries(f.sm)).toEqual(['intercom_message']);
});

test('an observation failure cannot replay an already saved intercom message', async () => {
  const f = await runningSession(false, false, true);
  f.gate.pi.sendMessage({ customType: 'intercom_message', content: 'hello', display: true }, { triggerTurn: true, deliverAs: 'followUp' });
  const abort = f.session.abort();
  f.finishTool.resolve();
  await Promise.all([f.run, abort]);
  f.session.clearQueue();
  expect(entries(f.sm)).toEqual(['intercom_message']);
  f.gate.ready();
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(entries(f.sm)).toEqual(['intercom_message']);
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
