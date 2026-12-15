import { renameSync, writeFileSync } from 'node:fs';
import { expect, test, vi } from 'vitest';
import { assistant, pi, setupIsolated, summaryCalls, user } from './harness.js';
import { registerCompaction, type CompactionStatusState } from '../index.js';

function busy(threshold = 30) {
  const f = setupIsolated();
  const status: CompactionStatusState = {};
  const { provider, id } = f.ctx.model;
  writeFileSync(`${f.modelsPath}.new`, JSON.stringify({ providers: { [provider]: { modelOverrides: { [id]: { compactAtPercent: threshold } } } } }), { flag: 'wx' });
  renameSync(`${f.modelsPath}.new`, f.modelsPath);
  registerCompaction({ on: (name: string, fn: unknown) => f.handlers.set(name, fn), getThinkingLevel: () => 'low' } as never,
    { readConfig: f.readConfig, modelsPath: f.modelsPath, status });
  const sm = pi.SessionManager.inMemory(f.ctx.cwd);
  sm.appendMessage(user('old '.repeat(40)));
  sm.appendMessage(assistant('history'));
  const kept = sm.appendMessage({ ...assistant(''), content: [{ type: 'toolCall', id: 'keep', name: 'read', arguments: { path: 'kept.ts' } }], stopReason: 'toolUse' });
  const result = { role: 'toolResult' as const, toolCallId: 'keep', toolName: 'read', content: [{ type: 'text' as const, text: 'k'.repeat(160) }], isError: false, timestamp: 3 };
  sm.appendMessage(result);
  f.ctx.sessionManager = sm;
  f.ctx.compact = vi.fn();
  const turn = async (percent: number | null, overrides = {}) => {
    f.ctx.getContextUsage = () => ({ tokens: percent === null ? null : percent * 10000, contextWindow: 1000000, percent });
    return f.handlers.get('turn_end')?.({ outcome: 'completed', toolResults: [result], entries: [], ...overrides }, f.ctx);
  };
  return { ...f, status, turn, kept, end: () => f.handlers.get('agent_end')({}, f.ctx) };
}

test('busy parent checkpoints once per stage, then compacts without forcing another turn', async () => {
  const f = busy();
  expect(await f.turn(29.99)).toBeUndefined();
  const prior = { type: 'custom', customType: 'prior' };
  expect(await f.turn(30, { entries: [prior] })).toEqual({ entries: [prior, expect.objectContaining({
    type: 'custom_message', display: false, content: expect.stringMatching(/30%.*checkpoint/i),
  })] });
  expect(await f.turn(34.99)).toBeUndefined();
  expect(await f.turn(35)).toEqual({ entries: [expect.objectContaining({ type: 'custom_message', content: expect.stringMatching(/35%.*40%/) })] });
  expect(await f.turn(39.99)).toBeUndefined();
  expect(summaryCalls).toHaveLength(0);
  const draft = f.turn(40);
  expect(f.status.current).toMatchObject({ percent: 40, threshold: 40 });
  expect(await f.turn(41)).toBeUndefined();
  expect(await draft).toEqual({ entries: [expect.objectContaining({ type: 'compaction', firstKeptEntryId: f.kept,
    details: expect.objectContaining({ summaryModel: 'fixture-provider/summary-model', summaryThinking: 'high' }) })] });
  expect(f.status.current).toBeUndefined();
  expect(summaryCalls[0]).toMatchObject({ model: { id: 'summary-model' }, thinkingLevel: 'high' });
  expect(await f.turn(null)).toBeUndefined();
  expect(await f.turn(42)).toBeUndefined();
  await f.end();
  expect(f.ctx.compact).not.toHaveBeenCalled();
  expect(summaryCalls).toHaveLength(1);
  expect(await f.turn(25)).toBeUndefined();
  expect((await f.turn(30)).entries[0].content).toMatch(/checkpoint/i);
  await f.end();
  expect(f.ctx.compact).toHaveBeenCalledOnce();
});

test('jumps use the highest action, reset on session change and honor lower thresholds', async () => {
  const f = busy(10);
  expect((await f.turn(16))?.entries[0].content).toMatch(/20%/);
  expect(await f.turn(10)).toBeUndefined();
  f.handlers.get('session_start')({}, f.ctx);
  expect((await f.turn(10)).entries[0].content).toMatch(/checkpoint/i);
  f.handlers.get('session_start')({}, f.ctx);
  delete f.config['compaction.summaryModel'];
  expect((await f.turn(22)).entries.map((entry: any) => entry.type)).toEqual(['compaction']);
  expect(summaryCalls[0].model.id).toBe('session-model');
});

test('unsafe batches and opted-out models consume no stage', async () => {
  const f = busy();
  for (const overrides of [{ context: { canContinue: false } }, { toolResultEntryIds: [] }, { outcome: 'error' }, { outcome: 'aborted' }, { toolResults: [] }, { toolResults: [{ isError: true }] },
    { entries: [{ type: 'compaction' }] }, { entries: [{ type: 'context_edit' }] }]) {
    expect(await f.turn(40, overrides)).toBeUndefined();
  }
  f.ctx.signal = AbortSignal.abort();
  expect(await f.turn(40)).toBeUndefined();
  f.ctx.signal = undefined;
  const model = f.ctx.model;
  f.ctx.model = { ...model, id: 'unconfigured' };
  expect(await f.turn(95)).toBeUndefined();
  f.ctx.model = model;
  expect(await f.turn(null)).toBeUndefined();
  expect(summaryCalls).toHaveLength(0);
  expect((await f.turn(40))?.entries[0].type).toBe('compaction');
});

test('a retired session cannot publish a pending draft or release a new attempt', async () => {
  const f = busy();
  const stale = f.turn(40);
  f.handlers.get('session_shutdown')();
  f.handlers.get('session_start')({}, f.ctx);
  await f.turn(30);
  await f.end();
  expect(await stale).toBeUndefined();
  expect(f.status.current).toMatchObject({ threshold: 30 });
  expect(await f.turn(40)).toBeUndefined();
  expect(summaryCalls).toHaveLength(1);
});

test('failed busy summaries back off and cancellation never writes a draft', async () => {
  const f = busy();
  f.response.content = [];
  expect(await f.turn(40)).toBeUndefined();
  expect(await f.turn(40)).toBeUndefined();
  expect(summaryCalls).toHaveLength(1);
  f.response.content = assistant('## Goal\nContinue').content;
  f.ctx.signal = f.controller.signal;
  const pending = f.turn(41);
  f.controller.abort();
  expect(await pending).toBeUndefined();
  expect(f.status.current).toBeUndefined();
});

test('busy guard defers to a native compaction and resumes after failure', async () => {
  const f = busy();
  delete f.config['compaction.summaryModel'];
  await f.run();
  expect(await f.turn(40)).toBeUndefined();
  f.handlers.get('session_compact_failed')({}, f.ctx);
  expect((await f.turn(40)).entries[0].type).toBe('compaction');
});

test('legacy gates and unknown token counts defer a busy summary', async () => {
  const f = busy();
  f.config['subagents.extensions'] = ['missing/per-model-compaction.ts'];
  expect(await f.turn(30)).toBeUndefined();
  expect(await f.turn(40)).toBeUndefined();
  delete f.config['subagents.extensions'];
  f.ctx.getContextUsage = () => ({ tokens: null, percent: 40 });
  expect(await f.handlers.get('turn_end')({ outcome: 'completed', entries: [], toolResults: [{}] }, f.ctx)).toBeUndefined();
  expect(summaryCalls).toHaveLength(0);
  expect((await f.turn(30)).entries[0].type).toBe('custom_message');
});

// Exercise Pi's real turn boundary, projection refresh and usage estimator in
// memory. No provider, extension discovery or application startup is needed.
test('Pi counts the latest tool result once and keeps it for natural continuation after a jump', async () => {
  const f = busy();
  const sm = f.ctx.sessionManager;
  const handlers = new Map([['turn_end', [f.handlers.get('turn_end')]]]);
  const runner = new pi.ExtensionRunner([{ handlers, path: 'fixture' } as never], pi.createExtensionRuntime(), f.ctx.cwd, sm, f.registry);
  const session = Object.assign(Object.create(pi.AgentSession.prototype), {
    sessionManager: sm, agent: { state: { model: { ...f.ctx.model, contextWindow: 1000 }, messages: [] }, peekQueuedMessages: () => [] },
    _extensionRunner: runner, _cwd: f.ctx.cwd, _eventListeners: [], _entryIdsByMessage: new WeakMap(),
    _pendingCustomMessages: [], _boundaryDispatchedMessages: new WeakSet(),
    settingsManager: { getCompactionSettings: () => ({ enabled: false }) },
  });
  runner.bindCore({ getThinkingLevel: () => 'low' } as never, {
    getModel: () => session.model, getScopedModels: () => [], isIdle: () => false,
    isProjectTrusted: () => true, getSignal: () => undefined, getContextUsage: () => session.getContextUsage(),
  } as never);
  session._installAgentBoundaryHooks();
  const message = { ...assistant(''), content: [{ type: 'toolCall', id: 'large', name: 'read', arguments: {} }], stopReason: 'toolUse' };
  sm.appendMessage(message);
  expect(session.getContextUsage().percent).toBeLessThan(30);
  const result = { role: 'toolResult', toolName: 'read', toolCallId: 'large', content: [{ type: 'text', text: 'x'.repeat(900) }], isError: false, timestamp: 4 };
  sm.appendMessage(result);
  expect(session.getContextUsage()).toEqual({ tokens: 400, contextWindow: 1000, percent: 40 });
  expect(await session.agent.finishTurn({ message, toolResults: [result] })).toBeUndefined();
  expect(sm.getBranch().at(-1)).toMatchObject({ type: 'compaction', tokensBefore: 400 });
  const next = await session._compactBeforeNextAssistantResponse({ messages: [] });
  expect(next.messages[0].role).toBe('compactionSummary');
  expect(next.messages.at(-1)).toEqual(result);
  expect(session.getContextUsage().percent).toBeNull();
});
