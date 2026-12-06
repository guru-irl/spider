import { afterEach, expect, test, vi } from 'vitest';
import { appendFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import * as pi from '@earendil-works/pi-coding-agent';
import * as pt from '@earendil-works/pi-tui';
import type { AgentSnapshot } from '@spider/ui';
import { RUN_VIEW_PROTOCOL, type RunId, type RunCursor, type RunSummary, type RunViewFrame, type SteerReply } from '@spider/herdr/contracts';
import { FakeTerminal } from './fixtures/agents-tui.js';
import { createRunViewOverlay, type RunViewOverlayOptions } from '../run-view/overlay.js';

const dispose: Array<() => void> = [];
afterEach(() => { for (const off of dispose.splice(0).reverse()) off(); vi.useRealTimers(); });
const id = '335bf2e6-f10c-4c12-8d0b-a570c1900898' as RunId;
const cursor = 'demo' as RunCursor;
const initial: AgentSnapshot = { runId: id, name: 'catalog-check', agent: 'worker', status: 'running', task: 'Check the catalog filters.', startedAt: 0,
  stepCount: 2, tokenCount: 425, costText: '$0.02', compactionCount: 1, recentActivity: [] };
const t = 150_000;
const user = (text: string, timestamp: number) => ({ type: 'message', message: { role: 'user', content: text, timestamp } });
const assistant = (text: string, timestamp: number) => ({ type: 'message', message: { role: 'assistant', content: [{ type: 'text', text }], timestamp,
  api: 'demo', provider: 'example', model: 'catalog-2', stopReason: 'stop', usage: { input: 5, output: 4, cacheRead: 0, cacheWrite: 0, totalTokens: 9, cost: { total: 0 } } } });
const jsonl = (...entries: unknown[]) => entries.map(entry => JSON.stringify(entry) + '\n').join('');
const header = { type: 'session', cwd: '/demo/child' };
const down = '\x1b[B', pageDown = '\x1b[6~', pageUp = '\x1b[5~', end = '\x1b[F', esc = '\x1b', stopKey = '\x1bx';

interface FixtureOptions {
  file?: string | null;
  disablePipe?: boolean;
  noRun?: boolean;
  kill?: () => void | Promise<void>;
  message?: (text: string) => Promise<SteerReply | null>;
  childMode?: RunSummary['childMode'];
  status?: RunSummary['status'];
  width?: number;
  height?: number;
  builtInRenderers?: RunViewOverlayOptions['builtInRenderers'];
}
function fixture(options: FixtureOptions = {}) {
  vi.useFakeTimers(); vi.setSystemTime(t);
  pi.initTheme('dark', false);
  const theme = (globalThis as Record<symbol, pi.Theme>)[Symbol.for('@earendil-works/pi-coding-agent:theme')]!;
  const keys = pt.getKeybindings() as unknown as pi.KeybindingsManager;
  const terminal = new FakeTerminal(options.width ?? 100, options.height ?? 22);
  const tui = new pt.TuiMainScreen(terminal);
  const back = vi.fn();
  const message = vi.fn(options.message ?? (async () => ({ accepted: true, delivered: true, queued: false, delivery: 'delivered' } as const)));
  const kill = vi.fn(options.kill ?? (() => {}));
  const unsubscribe = vi.fn();
  let row = options.noRun ? undefined : { ...initial };
  let emit!: (frame: RunViewFrame) => void;
  const snapshot = (status: RunSummary['status'], childMode: RunSummary['childMode'], canSteer: boolean, sessionFile: string | null) => {
    if (row) row = { ...row, status, endedAt: status === 'done' || status === 'cancelled' || status === 'failed' ? Date.now() : undefined };
    emit({ kind: 'snapshot', runId: id, cursor, data: { run: { id, ownerSessionId: 'owner' as RunSummary['ownerSessionId'], name: 'catalog-check', status,
      childMode, canSteer, startedAt: 0, finishedAt: row?.endedAt ?? null, viewer: null, result: null },
    view: { protocol: RUN_VIEW_PROTOCOL, sessionFile, model: 'example/catalog-2', modelName: 'Catalog 2', thinking: 'high', working: false } } });
  };
  const source = { subscribe(_run: RunId, _cursor: RunCursor | null, receiver: (frame: RunViewFrame) => void) {
    if (!row) throw Object.assign(new Error('run-not-owned'), { code: 'run-not-owned' });
    emit = receiver;
    snapshot(options.status ?? 'running', options.childMode ?? 'rpc', !options.disablePipe && options.childMode !== 'print', options.file ?? null);
    return unsubscribe;
  }, dispose: vi.fn() };
  const view = createRunViewOverlay({ tui, theme, keys, components: { ...pi, ...pt }, runId: id, cwd: '/demo/owner',
    readRun: () => row, source, message, kill, back, builtInRenderers: options.builtInRenderers });
  view.focused = true;
  dispose.push(() => view.dispose());
  const frame = () => view.render(terminal.columns).map(row => pt.stripTerminalSequences(row).trimEnd());
  const screen = () => frame().join('\n');
  const input = (data: string) => { view.handleInput(data); return screen(); };
  const live = (type: string, message: Record<string, unknown> = {}) => emit({ kind: 'live', runId: id, cursor, data: { event: { type, message } } });
  const finish = (reason: Extract<RunViewFrame, { kind: 'end' }>['data']['reason'] = 'finished') => emit({ kind: 'end', runId: id, cursor, data: { reason } });
  const gap = (reason: string) => emit({ kind: 'gap', runId: id, cursor, data: { reason } });
  const recorded = (text: string, summary?: string) => emit({ kind: 'event', runId: id, cursor, data: { text,
    events: summary ? [{ runId: id, id: 1, type: 'tool_result', summary }] : [] } });
  return { view, terminal, back, message, kill, unsubscribe, snapshot, live, finish, gap, recorded, frame, screen, input };
}
function file() {
  const root = resolve('.spider/scratch/run-view-frame'); mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, 'c-'));
  dispose.push(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'child.jsonl');
}
const tick = () => vi.advanceTimersByTimeAsync(0);

test('the frame shows the role, run facts, and the footer without repeating the brief', () => {
  const path = file(); writeFileSync(path, jsonl(header, user(initial.task!, 1), assistant('The test passes.', 2)));
  const f = fixture({ file: path, height: 28 });
  const rows = f.frame();
  expect(rows).toHaveLength(28);
  expect(rows[0]).toMatch(/worker.*catalog-check · .*running · 2 turns · 2m30s/);
  const text = rows.join('\n');
  expect(text).toContain(id);
  expect(text.split(initial.task!)).toHaveLength(2);
  for (const fact of ['425 tokens', '$0.02', '1 compaction', 'The test passes.', 'Catalog 2', 'Esc back', 'PgUp/PgDn scroll', 'End follow', 'Alt+X stop']) expect(text).toContain(fact);
});

test('a typed steer reaches the run once and shows the send and queue states', async () => {
  const path = file(); writeFileSync(path, jsonl(header));
  let ack!: (reply: SteerReply) => void;
  const f = fixture({ file: path, message: () => new Promise(resolve => { ack = resolve; }) });
  f.input('Check keyboard navigation.');
  expect(f.input('\r')).toMatch(/Steering: Check keyboard navigation\.[\s\S]+sending/);
  expect(f.message).toHaveBeenCalledExactlyOnceWith('Check keyboard navigation.');
  ack({ accepted: true, delivered: false, delivery: 'accepted but not confirmed', queued: true });
  await tick();
  expect(f.screen()).toContain('accepted but not confirmed');
  appendFileSync(path, jsonl(user('Check keyboard navigation.', t + 5)));
  await vi.advanceTimersByTimeAsync(1000);
  expect(f.screen()).toContain('Check keyboard navigation.');
  expect(f.screen()).not.toContain('Steering:');
});

test.each([
  [{ accepted: false, delivered: false, queued: false, delivery: 'refused', error: 'Input refused by the child.' }, 'Steer not delivered:', 'Input refused by the child.'],
  [{ accepted: true, delivered: false, queued: false, delivery: 'consumed by an extension, not delivered' }, 'Steer not delivered:', 'consumed by an extension, not delivered'],
  [{ accepted: false, delivered: false, queued: false, delivery: 'no reply yet, delivery unknown' }, 'Steering:', 'Delivery unknown. Do not resend.'],
] as const)('shows a truthful steer chip: %j', async (reply, label, reason) => {
  const f = fixture({ message: async () => reply });
  f.input('Check the latest fixture.'); f.input('\r');
  await tick();
  expect(f.message).toHaveBeenCalledExactlyOnceWith('Check the latest fixture.');
  expect(f.screen()).toContain(`${label} Check the latest fixture.`);
  expect(f.screen()).toContain(reason);
});

test('Esc clears both active and parked drafts, then goes back without aborting', () => {
  const f = fixture();
  expect(f.input('Keep this draft')).toContain('Esc clear draft');
  f.input(esc);
  expect(f.back).not.toHaveBeenCalled();
  expect(f.screen()).not.toContain('Keep this draft');
  f.input('Park this draft');
  f.snapshot('running', 'rpc', false, null);
  expect(f.screen()).toContain('The owning session has no live RPC pipe.');
  expect(f.screen()).toContain('Esc clear draft');
  f.input('\x03'); f.input('\r');
  expect(f.message).not.toHaveBeenCalled(); expect(f.back).not.toHaveBeenCalled();
  f.input(esc);
  f.snapshot('running', 'rpc', true, null);
  expect(f.screen()).not.toContain('Park this draft');
  f.input(esc);
  expect(f.back).toHaveBeenCalledTimes(1); expect(f.kill).not.toHaveBeenCalled();
});

test.each([
  { status: 'done', childMode: 'rpc', reason: 'This run is done.' },
  { status: 'running', childMode: 'print', reason: 'This is a one-shot print child. Start a new run to change its brief.' },
  { status: 'running', childMode: 'rpc', reason: 'The owning session has no live RPC pipe.' },
] as const)('shows the read-only reason and refuses input: $reason', ({ status, childMode, reason }) => {
  const f = fixture({ status, childMode, disablePipe: true });
  expect(f.screen()).toContain(reason);
  expect(f.input('not for the parent')).not.toContain('not for the parent');
  f.input('\r');
  expect(f.message).not.toHaveBeenCalled();
});

test('an unavailable owner leaves the last saved rows visible but read-only', () => {
  const path = file(); writeFileSync(path, jsonl(header, assistant('Saved reply remains.', 3)));
  const f = fixture({ file: path });
  f.finish('wrong-generation');
  expect(f.screen()).toContain('Saved reply remains.');
  expect(f.screen()).toContain('The owning session is unavailable. The saved log is read-only.');
  f.input('not sent'); f.input('\r');
  expect(f.message).not.toHaveBeenCalled();
});

test('distinguishes a missing run from a live run waiting and a finished run with no output', () => {
  expect(fixture({ noRun: true }).screen()).toContain('Run not found.');
  expect(fixture().screen()).toContain('Waiting for output.');
  expect(fixture({ status: 'done' }).screen()).toContain('No recorded conversation.');
});

test('recorded print output does not mix with previews and is replaced when a file appears', () => {
  const path = file();
  const f = fixture({ childMode: 'print' });
  f.recorded('Recorded message.', 'Recorded tool completed.');
  f.live('message_end', assistant('Uncommitted preview', 2).message);
  expect(f.screen()).toContain('Saved transcript unavailable. Showing recorded events.');
  expect(f.screen()).toContain('Recorded message.');
  expect(f.screen()).toContain('Recorded tool completed.');
  expect(f.screen()).not.toContain('Uncommitted preview');
  writeFileSync(path, jsonl(header, assistant('Saved message.', 3)));
  f.snapshot('running', 'print', false, path);
  expect(f.screen()).toContain('Saved message.');
  expect(f.screen()).not.toMatch(/Recorded message|Recorded tool completed|Showing recorded events/);
});

test('a replaced file is replayed, and a failed refresh leaves the last good rows', async () => {
  const path = file(); writeFileSync(path, jsonl(header, assistant('Before replacement.', 3)));
  const f = fixture({ file: path });
  writeFileSync(path + '.new', jsonl(header, assistant('After replacement.', 4))); renameSync(path + '.new', path);
  await vi.advanceTimersByTimeAsync(1000);
  expect(f.screen()).toContain('After replacement.');
  expect(f.screen()).not.toContain('Before replacement.');
  rmSync(path);
  f.gap('unsafe-transcript-path');
  expect(f.screen()).toContain('After replacement.');
  expect(f.screen()).toContain('Saved transcript is unavailable.');
});

test('tool cards use the verified header cwd even when the tail starts after the header', () => {
  const path = file();
  const renderCall = vi.fn((_args: unknown, _theme: unknown, context: { cwd: string }) => new pt.Text(`Tool cwd: ${context.cwd}`, 0, 0));
  writeFileSync(path, jsonl(header) + 'x'.repeat(2 * 1024 * 1024) + '\n' + jsonl({ type: 'message', message: {
    ...assistant('Checking the saved location.', 4).message,
    content: [{ type: 'toolCall', id: 'tool-1', name: 'read', arguments: { path: 'package.json' } }],
  } }));
  const f = fixture({ file: path, builtInRenderers: name => name === 'read' ? { renderCall } : undefined });
  expect(f.screen()).toContain('Tool cwd: /demo/child');
  expect(f.screen()).toContain('partial totals');
  expect(f.screen()).not.toContain('Tool cwd: /demo/owner');
});

test('finished runs drain saved records and mark an incomplete final line', async () => {
  const path = file(); writeFileSync(path, jsonl(header));
  const f = fixture({ file: path });
  const late = assistant('Final committed answer.', 4);
  appendFileSync(path, jsonl(late) + '{"type":');
  f.snapshot('done', 'rpc', false, path); f.finish();
  await tick();
  expect(f.screen()).toContain('Final committed answer.');
  expect(f.screen()).toContain('partial totals');
  expect(f.screen()).toContain('Some saved session records could not be shown.');
  appendFileSync(path, '\n' + jsonl(assistant('Do not poll after final drain.', 5)));
  await vi.advanceTimersByTimeAsync(2500);
  expect(f.screen()).not.toContain('Do not poll after final drain.');
});

test('page up holds the top message through streaming and resize, counts completions once, and End resumes', () => {
  const path = file();
  writeFileSync(path, jsonl(header, ...Array.from({ length: 60 }, (_, i) => assistant(`reply item ${i}, text which wraps into later rows in a narrow terminal`, i + 1))));
  const f = fixture({ file: path, width: 100 });
  expect(f.screen()).toContain('reply item 59');
  expect(f.input(pageUp)).toContain('reply item');
  const top = () => f.frame().slice(1).find(row => row.includes('reply item'))?.match(/reply item \d+/)?.[0];
  const first = top(); expect(first).toBeDefined();
  const next = assistant('A new streamed answer.', 80);
  f.live('message_update', next.message);
  expect(f.screen()).not.toContain('new ↓'); expect(f.screen()).not.toContain('↓ 1 new');
  appendFileSync(path, jsonl(next)); f.live('message_end', next.message);
  expect(f.screen()).toContain('↓ 1 new');
  expect(top()).toBe(first);
  f.terminal.resize(46, 22);
  expect(top()).toBe(first);
  expect(f.input(end)).not.toContain('↓ 1 new');
  expect(f.screen().match(/A new streamed answer\./g)).toHaveLength(1);
  f.input(pageUp);
  for (let i = 0; i < 10; i++) f.input(pageDown);
  expect(f.screen()).toContain('A new streamed answer.');
  expect(f.screen()).not.toContain('new ↓');
});

test('the small screen parks the composer and suppresses send and stop', () => {
  const f = fixture(); f.input('do not send on resize');
  f.terminal.resize(22, 8);
  expect(f.screen()).toContain('Use a larger terminal');
  expect(f.frame()).toHaveLength(8);
  f.input('\r'); f.input(stopKey); f.input(stopKey);
  expect(f.message).not.toHaveBeenCalled(); expect(f.kill).not.toHaveBeenCalled();
  f.terminal.resize(100, 22);
  expect(f.screen()).toContain('do not send on resize');
  f.terminal.resize(12, 1);
  f.input(esc); expect(f.back).not.toHaveBeenCalled();
  f.input(esc); expect(f.back).toHaveBeenCalledTimes(1);
});

test('stop takes two Alt+X presses in three seconds and leaves the finished conversation open', async () => {
  const f = fixture();
  f.input('x'); expect(f.kill).not.toHaveBeenCalled();
  expect(f.input(stopKey)).toContain('Alt+X again');
  await vi.advanceTimersByTimeAsync(3001);
  f.input(stopKey); expect(f.kill).not.toHaveBeenCalled();
  expect(f.input(stopKey)).toContain('Stopping');
  await tick();
  expect(f.kill).toHaveBeenCalledExactlyOnceWith(id);
  f.snapshot('cancelled', 'rpc', false, null); f.finish();
  expect(f.screen()).toContain('This run is cancelled.');
  f.input(stopKey); f.input(stopKey);
  expect(f.kill).toHaveBeenCalledTimes(1); expect(f.back).not.toHaveBeenCalled();
});

test('a failed stop is visible inline and does not close the transcript', async () => {
  const f = fixture({ kill: async () => { throw new Error('The run changed ownership.'); } });
  f.input(stopKey); f.input(stopKey);
  await tick();
  expect(f.screen()).toContain('The run changed ownership.');
  expect(f.back).not.toHaveBeenCalled();
});

test('the current owner can reply to a waiting run and stop it if it asks again', async () => {
  const f = fixture({ status: 'waiting' });
  expect(f.frame()[0]).toContain('· waiting ·');
  f.input('Use option B.'); f.input('\r'); await tick();
  expect(f.message).toHaveBeenCalledExactlyOnceWith('Use option B.');
  f.snapshot('running', 'rpc', true, null);
  expect(f.frame()[0]).toContain('· running ·');
  f.snapshot('waiting', 'rpc', true, null);
  expect(f.input(stopKey)).toContain('Alt+X again to stop this run');
  f.input(stopKey); await tick();
  expect(f.kill).toHaveBeenCalledTimes(1);
  f.snapshot('cancelled', 'rpc', false, null); f.finish();
  f.input('Do not send.'); f.input('\r'); f.input(stopKey); f.input(stopKey);
  expect(f.message).toHaveBeenCalledTimes(1);
  expect(f.kill).toHaveBeenCalledTimes(1);
});

test('an unreachable waiting run keeps the saved view but no live controls', () => {
  const f = fixture({ status: 'waiting', disablePipe: true });
  expect(f.screen()).toContain('The owning session has no live RPC pipe.');
  expect(f.screen()).not.toContain('Alt+X stop');
  f.input('Do not send.'); f.input('\r'); f.input(stopKey); f.input(stopKey);
  expect(f.kill).not.toHaveBeenCalled();
  expect(f.message).not.toHaveBeenCalled();
});
