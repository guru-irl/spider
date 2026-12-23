import { renameSync, writeFileSync } from 'node:fs';
import { Container, stripTerminalSequences, visibleWidth } from '@earendil-works/pi-tui';
import { expect, onTestFinished, test, vi } from 'vitest';
import glass from '../../../../herdr/assets/themes/dracula-plus-glass.json' with { type: 'json' };
import { assistant, pi, setupIsolated, summaryCalls, user } from './harness.js';
import { registerCompaction, type CompactionStatusState } from '../index.js';
import { installFixtureWarningFooter, loggedWarnings } from '../../__tests__/fixtures/warning-log.js';
import { registerConversations } from '../../conversations/runtime.js';

function busy(threshold = 30) {
  const f = setupIsolated();
  const status: CompactionStatusState = {};
  const { provider, id } = f.ctx.model;
  writeFileSync(`${f.modelsPath}.new`, JSON.stringify({ providers: { [provider]: { modelOverrides: { [id]: { compactAtPercent: threshold } } } } }), { flag: 'wx' });
  renameSync(`${f.modelsPath}.new`, f.modelsPath);
  const access = { admitted: true, enabled: true };
  const admitted = () => access.admitted;
  const postMessage = vi.fn();
  const conversations = registerConversations({ on: vi.fn() } as never, {
    bundleUrl: 'file:///fixture.js', admitted, enabled: () => access.enabled, machineRole: () => 'hub',
    workerFactory: () => ({ on: vi.fn(), unref: vi.fn(), postMessage, terminate: vi.fn() }),
  });
  if (!conversations) throw Error('expected parent indexer');
  registerCompaction({ on: (name: string, fn: unknown) => f.handlers.set(name, fn), getThinkingLevel: () => 'low' } as never,
    { readConfig: f.readConfig, modelsPath: f.modelsPath, status, admitted, onBusyCompaction: conversations.catchUp });
  const sm = pi.SessionManager.inMemory(f.ctx.cwd);
  sm.appendMessage(user('old '.repeat(40)));
  sm.appendMessage(assistant('history'));
  const kept = sm.appendMessage({ ...assistant(''), content: [{ type: 'toolCall', id: 'keep', name: 'read', arguments: { path: 'kept.ts' } }], stopReason: 'toolUse' });
  const result = { role: 'toolResult' as const, toolCallId: 'keep', toolName: 'read', content: [{ type: 'text' as const, text: 'k'.repeat(160) }], isError: false, timestamp: 3 };
  sm.appendMessage(result);
  f.ctx.sessionManager = sm;
  sm.getSessionFile = () => `${f.ctx.cwd}/session.jsonl`;
  installFixtureWarningFooter(f.ctx);
  f.ctx.compact = vi.fn();
  const turn = async (percent: number | null, overrides = {}) => {
    f.ctx.getContextUsage = () => ({ tokens: percent === null ? null : percent * 10000, contextWindow: 1000000, percent });
    return f.handlers.get('turn_end')?.({ outcome: 'completed', toolResults: [result], entries: [], ...overrides }, f.ctx);
  };
  return {
    ...f, status, turn, kept, access, postMessage,
    start: () => f.handlers.get('turn_start')({}, f.ctx),
    end: () => f.handlers.get('agent_end')({}, f.ctx),
  };
}

function widgetSession(threshold = 30) {
  const f = busy(threshold);
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const colors = Object.fromEntries(Object.entries(glass.colors).map(([role, value]) => [role, glass.vars[value as keyof typeof glass.vars] ?? value]));
  f.ctx.ui.theme = new pi.Theme(colors as ConstructorParameters<typeof pi.Theme>[0], colors as ConstructorParameters<typeof pi.Theme>[1], 'truecolor');
  const above = new Container();
  const requestRender = vi.fn();
  const view = Object.assign(Object.create(pi.InteractiveMode.prototype), {
    ui: { requestRender }, widgetContainerAbove: above, widgetContainerBelow: new Container(),
    extensionWidgetsAbove: new Map(), extensionWidgetsBelow: new Map(),
  });
  view.setExtensionWidget('other', () => ({ render: () => ['neighbor'], invalidate() {} }));
  const setWidget = vi.fn(view.setExtensionWidget.bind(view));
  f.ctx.ui.setWidget = setWidget;
  onTestFinished(() => { f.handlers.get('session_shutdown')(); vi.useRealTimers(); });
  const rows = (width = 80) => above.render(width).map(stripTerminalSequences).map(row => row.trimEnd());
  const suspend = (percent: number) => {
    let resume!: () => void;
    const result = new Promise(resolve => { resume = () => resolve(f.response); });
    let started!: () => void;
    const waiting = new Promise<void>(resolve => { started = resolve; });
    f.registry.streamSimple = () => ({ result: () => { started(); return result; } });
    const draft = f.turn(percent);
    return { draft, waiting, resume };
  };
  return { ...f, rows, above, requestRender, setWidget, suspend };
}

test('busy widget animates only during the summary and leaves other widgets in place', async () => {
  const f = widgetSession(32);
  await f.turn(32);
  await f.turn(37);
  expect(f.setWidget).not.toHaveBeenCalled();
  const before = f.rows();
  const pending = f.suspend(51.94);
  await pending.waiting;
  const rows = f.rows();
  expect(rows.join('\n')).toMatch(/◐ compacting +51.9% of context\n.*Crossed 42% · Work resumes automatically/);
  expect(rows.join('\n')).not.toMatch(/esc|cancel/i);
  expect(rows).toContain('neighbor');
  for (const width of [1, 9, 20, 35]) {
    expect(f.above.render(width).slice(2).every((row: string) => visibleWidth(row) <= width)).toBe(true);
  }
  expect(f.rows(20).join('\n')).toContain('compacting');
  f.requestRender.mockClear();
  vi.advanceTimersByTime(250);
  expect(f.requestRender).toHaveBeenCalled();
  expect(f.rows().join('\n')).toContain('◓ compacting');
  pending.resume();
  expect((await pending.draft).entries.map((entry: { type: string }) => entry.type)).toEqual(['compaction']);
  expect(summaryCalls).toHaveLength(1);
  expect(f.rows()).toEqual(before);
  expect(vi.getTimerCount()).toBe(0);
});

test('busy widget clears before an aborted provider settles and stale completion cannot clear a replacement', async () => {
  const f = widgetSession();
  delete f.config['compaction.summaryModel'];
  f.config['ui.icons'] = 'nerd';
  f.ctx.signal = f.controller.signal;
  const before = f.rows();
  const old = f.suspend(51.9);
  await old.waiting;
  expect(f.rows().join('\n')).toContain('\uE3E3 compacting');
  f.controller.abort();
  expect(f.rows()).toEqual(before);
  expect(vi.getTimerCount()).toBe(0);
  f.ctx.signal = undefined;
  f.handlers.get('session_start')({}, f.ctx);
  const next = f.suspend(65);
  await next.waiting;
  old.resume();
  expect(await old.draft).toBeUndefined();
  expect(f.rows().join('\n')).toContain('65.0% of context');
  f.handlers.get('session_shutdown')();
  expect(f.rows()).toEqual(before);
  expect(vi.getTimerCount()).toBe(0);
  next.resume();
  expect(await next.draft).toBeUndefined();
});

test('busy widget skips unavailable models and back-off and clears on failure', async () => {
  const f = widgetSession();
  const before = f.rows();
  f.response.content = [];
  expect(await f.turn(40)).toBeUndefined();
  expect(f.setWidget).toHaveBeenCalled();
  expect(f.rows()).toEqual(before);
  expect(vi.getTimerCount()).toBe(0);
  f.setWidget.mockClear();
  await f.turn(40);
  f.registry.getAvailable = () => [];
  await f.turn(50);
  expect(f.setWidget).not.toHaveBeenCalled();
});

test('busy widget stops when Pi replaces it and leaves the replacement alone', async () => {
  const f = widgetSession();
  const pending = f.suspend(45);
  await pending.waiting;
  const [key] = f.setWidget.mock.calls[0];
  f.ctx.ui.setWidget(key, () => ({ render: () => ['replacement'], invalidate() {} }));
  expect(vi.getTimerCount()).toBe(0);
  pending.resume();
  await pending.draft;
  expect(f.rows()).toContain('replacement');
});

test.each([['rpc', true], ['print', false]] as const)('busy widget stays out of %s sessions', async (mode, hasUI) => {
  const f = widgetSession();
  Object.assign(f.ctx, { mode, hasUI });
  expect((await f.turn(50)).entries[0].type).toBe('compaction');
  expect(f.setWidget).not.toHaveBeenCalled();
});

test('busy widget failures do not interfere with a draft', async () => {
  const f = widgetSession();
  f.requestRender.mockImplementation(() => { throw Error('detached'); });
  expect((await f.turn(50)).entries[0].type).toBe('compaction');
  expect(vi.getTimerCount()).toBe(0);
  expect(f.rows().join('\n')).not.toContain('compacting');
});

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

test('failed tools still receive both warnings but cannot trigger a summary', async () => {
  const f = busy();
  const failed = { toolResults: [{ isError: true }] };
  expect((await f.turn(30, failed))?.entries[0].content).toMatch(/Checkpoint now/);
  expect((await f.turn(35, failed))?.entries[0].content).toMatch(/Final warning/);
  expect(await f.turn(40, failed)).toBeUndefined();
  expect(summaryCalls).toHaveLength(0);
  expect((await f.turn(40)).entries[0].type).toBe('compaction');
});

test('ownership gates warnings and summary work before config reads', async () => {
  const f = busy();
  f.access.admitted = false;
  expect(await f.turn(30)).toBeUndefined();
  expect(await f.turn(40)).toBeUndefined();
  expect(f.readConfig).not.toHaveBeenCalled();
  expect(summaryCalls).toHaveLength(0);
});

test('ownership lost during summary publishes neither a draft nor an indexing job', async () => {
  const f = busy();
  const pending = f.turn(40);
  expect(summaryCalls).toHaveLength(1);
  f.access.admitted = false;
  expect(await pending).toBeUndefined();
  expect(f.status.current).toBeUndefined();
  await f.start();
  await f.end();
  expect(f.ctx.compact).not.toHaveBeenCalled();
  f.access.admitted = true;
  await f.start();
  expect(f.postMessage).not.toHaveBeenCalled();
  expect((await f.turn(40)).entries[0].type).toBe('compaction');
});

test('provider abort backs off and reports redacted UI warnings without stderr', async () => {
  const f = busy();
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  onTestFinished(() => { stderr.mockRestore(); });
  f.response.stopReason = 'aborted';
  f.response.rawStopReason = 'private-response';
  expect(await f.turn(40)).toBeUndefined();
  expect(await f.turn(40)).toBeUndefined();
  expect(summaryCalls).toHaveLength(1);
  await f.start();
  expect(f.postMessage).not.toHaveBeenCalled();
  expect(stderr).not.toHaveBeenCalled();
  const warnings = loggedWarnings(f.ctx.sessionManager.getSessionId(), 'compaction');
  expect(warnings).toEqual([expect.stringContaining('busy compaction failed'), expect.stringContaining('back-off')]);
  expect(warnings.join()).not.toContain('private-response');
  f.response.stopReason = 'stop';
  expect((await f.turn(40.002)).entries[0].type).toBe('compaction');
});

test('headless parent redacts config errors on stderr', async () => {
  const f = busy();
  f.ctx.hasUI = false;
  f.readConfig.mockImplementation(() => { throw Error('private-config'); });
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  onTestFinished(() => { stderr.mockRestore(); });
  expect(await f.turn(40)).toBeUndefined();
  expect(stderr).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('could not read config (Error)'));
  expect(stderr.mock.calls[0][0]).not.toContain('private-config');
});

test('an idle baseline re-arms busy warnings once after growth', async () => {
  const f = busy();
  expect((await f.turn(40)).entries[0].type).toBe('compaction');
  f.ctx.getContextUsage = () => ({ tokens: 350000, percent: 35 });
  await f.end();
  expect(f.ctx.compact).not.toHaveBeenCalled();
  expect(await f.turn(null)).toBeUndefined();
  expect(await f.turn(35.0019)).toBeUndefined();
  expect((await f.turn(35.002)).entries[0].content).toMatch(/Final warning/);
  expect(await f.turn(35.003)).toBeUndefined();
});

test('a discarded draft does not index or spin, and idle can re-arm after growth', async () => {
  const f = busy();
  expect((await f.turn(40)).entries[0].type).toBe('compaction');
  await f.start();
  await f.turn(null);
  await f.end();
  await f.turn(42);
  await f.turn(null);
  await f.turn(42.0019);
  await f.end();
  expect(f.postMessage).not.toHaveBeenCalled();
  expect(f.ctx.compact).not.toHaveBeenCalled();
  expect(summaryCalls).toHaveLength(1);
  f.ctx.getContextUsage = () => ({ tokens: 420020, percent: 42.002 });
  await f.end();
  expect(f.ctx.compact).toHaveBeenCalledOnce();
});

test.each(['committed', 'replaced'] as const)('agent_end checks a %s draft once without a turn_start', async kind => {
  const f = busy();
  const draft = (await f.turn(40)).entries[0];
  const details = kind === 'committed' ? draft.details : { source: 'other' };
  f.ctx.sessionManager.appendCompaction(draft.summary, draft.firstKeptEntryId, 400000, details, true);
  f.ctx.getContextUsage = () => ({ tokens: null, percent: null });
  await f.end();
  expect(f.postMessage).toHaveBeenCalledTimes(kind === 'committed' ? 1 : 0);
  await f.start();
  expect(f.postMessage).toHaveBeenCalledTimes(kind === 'committed' ? 1 : 0);
});

// Exercise Pi's real turn boundary, projection refresh and usage estimator in
// memory. No provider, extension discovery or application startup is needed.
test('Pi retains the latest tool result across two high-usage cycles and indexes only enabled commits', async () => {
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
  f.ctx.getContextUsage = () => session.getContextUsage();
  await f.start();
  expect(f.postMessage).toHaveBeenCalledExactlyOnceWith({ type: 'catch-up', cwd: f.ctx.cwd, file: sm.getSessionFile() });
  await f.end();
  expect(f.postMessage).toHaveBeenCalledOnce();

  // The first known post-compaction reading is still above 40%. The
  // retained result is large enough to summarize on the following cut.
  async function batch(id: string, totalTokens: number) {
    const call = { ...message, content: [{ ...message.content[0], id }], usage: { ...message.usage, totalTokens } };
    const latest = { ...result, toolCallId: id, content: [{ type: 'text', text: 'y'.repeat(160) }] };
    sm.appendMessage(call);
    sm.appendMessage(latest);
    expect(session.getContextUsage().tokens).toBe(totalTokens + 40);
    await session.agent.finishTurn({ message: call, toolResults: [latest] });
    return latest;
  }
  await batch('baseline', 380);
  await batch('not-yet', 399);
  expect(summaryCalls).toHaveLength(1);
  const latest = await batch('again', 400);
  expect(summaryCalls).toHaveLength(2);
  expect(sm.getBranch().at(-1)).toMatchObject({ type: 'compaction', tokensBefore: 440 });
  expect((await session._compactBeforeNextAssistantResponse({ messages: [] })).messages.at(-1)).toEqual(latest);
  f.access.enabled = false;
  await f.end();
  f.access.enabled = true;
  await f.start();
  expect(f.postMessage).toHaveBeenCalledOnce();
});

// Break: the busy card omits the model and thinking that write the summary.
test('busy card names the configured model and thinking at summary start', async () => {
  const f = widgetSession();
  f.config['compaction.summaryThinking'] = 'high';
  const pending = f.suspend(50);
  await pending.waiting;
  const text = f.rows().join('\n');
  pending.resume(); await pending.draft;
  expect(text).toContain('Summary · high');
  expect(text).toContain('50.0% of context');
});

// Break: an unconfigured busy summary claims a separate model.
test('busy card names the session model when no summary model is configured', async () => {
  const f = widgetSession();
  delete f.config['compaction.summaryModel'];
  const pending = f.suspend(50);
  await pending.waiting;
  const text = f.rows().join('\n');
  pending.resume(); await pending.draft;
  expect(text).toContain('session-model');
  expect(text).not.toContain('Summary · high');
});
