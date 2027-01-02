import { afterEach, expect, test, vi } from 'vitest';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setCapabilities, getCapabilities, setCellDimensions, getCellDimensions } from '@earendil-works/pi-tui';
import { appendRunEvent, openDbAt } from '@spider/db-core';
import { gitInit } from './fixture-safety.js';
import { RunStore, recordRunUsage, registerChild, teardownAll } from '@spider/subagents';
import { icon } from '@spider/ui';
import { mountAgentsUI } from '../agents/mount.js';
import { testRunViewTui } from './fixtures/run-view-tui.js';

const off: Array<() => void> = [];
afterEach(() => { for (const cleanup of off.splice(0).reverse()) cleanup(); teardownAll(); vi.restoreAllMocks(); });
const esc = '\x1b', enter = '\r', up = '\x1b[A', down = '\x1b[B', search = '\x1b[102;6u';
const selected = (screen: string) => screen.split('\n').find(row => row.includes(icon('text', 'select')));
const jsonl = (record: unknown) => JSON.stringify(record) + '\n';

function fixture(mode: 'regular' | 'fullscreen', options: {
  image?: boolean; count?: number; version?: string;
  dispatch?: (action: string, args: Record<string, unknown>) => Promise<unknown>;
} = {}) {
  const parent = testRunViewTui(mode, options);
  off.push(parent.close);
  if (process.env.RUN_VIEW_EXPECT_PI_VERSION) expect(parent.version).toBe(process.env.RUN_VIEW_EXPECT_PI_VERSION);
  const scratch = resolve('.spider/scratch'); mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, 'rv-'));
  gitInit(root);
  mkdirSync(join(root, '.spider'));
  const db = openDbAt(join(root, '.spider', 'project.db'), 'worktree'), store = new RunStore(db);
  off.push(() => { db.close(); rmSync(root, { force: true, recursive: true }); });
  const sessionId = 'owner';
  const run = store.create({ sessionId, agent: 'worker', name: 'catalog-check', task: 'Check the catalog filters.' });
  store.start(run.id); store.setLaunch(run.id, { childMode: 'rpc' });
  const other = store.create({ sessionId, agent: 'reviewer', name: 'release-check' });
  const directory = join(root, 'subagent-sessions', run.id); mkdirSync(directory, { recursive: true });
  const file = join(directory, 'the-child-session.jsonl');
  const saved = (text: string, timestamp: number) => jsonl({ type: 'message', message: { role: 'assistant', content: [{ type: 'text', text }], timestamp,
    api: 'demo', provider: 'example', model: 'catalog-2', stopReason: 'stop', usage: { input: 5, output: 4, cacheRead: 0, cacheWrite: 0, totalTokens: 9, cost: { total: 0 } } } });
  writeFileSync(file, jsonl({ type: 'session', cwd: root }) + saved('Saved child output.', 1));
  appendRunEvent(db, { runId: run.id, sessionId, type: 'child_transcript', payload: { version: 1, directory }, ts: 1 });
  const send = vi.fn(async (_text: string) => ({ accepted: true, delivered: true, queued: false, delivery: 'delivered' as const }));
  registerChild(sessionId, run.id, { kill() {}, detach() {}, wait: async () => ({ exitCode: 0 }), steer: send });
  const commands = new Map<string, (args?: unknown) => unknown>();
  const shortcuts = new Map<string, (ctx: unknown) => unknown>();
  let active = true;
  const dispose = mountAgentsUI({
    registerCommand: (key, command) => commands.set(key, command.handler),
    registerShortcut: (key, command) => shortcuts.set(key, command.handler),
  }, { ui: parent.ui }, { db, sessionId, cwd: root, piVersion: options.version ?? parent.version,
    admitted: () => active, runView: { components: parent.hostClasses }, dispatch: options.dispatch,
    formatRunCost: () => '60 AIC',
  });
  const unmount = () => { active = false; dispose(); };
  off.push(unmount);
  return { ...parent, db, store, run, other, sessionId, sendSteer: send, unmount,
    deactivate: () => { active = false; }, saved: (text: string, timestamp: number) => appendFileSync(file, saved(text, timestamp)),
    async table(route: 'command' | 'shortcut' = 'command') {
      if (route === 'command') void commands.get('agents')!('');
      else void shortcuts.get('alt+shift+up')!({});
      await parent.settle();
    },
    async direct(id = run.id) {
      const closing = commands.get('agents')!(id) as Promise<void>;
      await parent.settle();
      return { closing };
    },
  };
}

test.each([
  ['fullscreen', 'command'], ['fullscreen', 'shortcut'], ['regular', 'command'], ['regular', 'shortcut'],
] as const)('opens the run from the %s table via %s and restores the exact parent input', async (mode, route) => {
  const f = fixture(mode);
  const edits = vi.spyOn(f.editor, 'setText');
  const parentKey = vi.spyOn(f.editor, 'handleInput');
  const start = f.viewport?.scrollTop;
  await f.table(route);
  expect(selected(f.screen())).toContain('catalog-check');
  const cover = f.tui.getFocusedComponent();
  await f.send(enter);
  expect(f.screen()).toContain('Saved child output.');
  expect(f.tui.getFocusedComponent()).toBe(cover);
  expect(f.screen()).not.toMatch(/PARENT DOCUMENT|unsent parent draft|release-check/);
  expect(f.extensionOverlays.size).toBe(1);
  await f.send('Also check navigation'); await f.send(enter);
  expect(f.sendSteer).toHaveBeenCalledExactlyOnceWith('Also check navigation');
  expect(f.screen()).toContain('delivered');
  await f.send('Unsent child draft'); await f.send(esc);
  expect(f.screen()).not.toContain('Unsent child draft');
  expect(f.screen()).toContain('Saved child output.');
  await f.send(esc);
  expect(selected(f.screen())).toContain('catalog-check');
  expect(f.screen()).not.toMatch(/Saved child output|Steering:/);
  await f.send(esc);
  expect(f.extensionOverlays.size).toBe(0);
  expect(f.tui.getFocusedComponent()).toBe(f.editor);
  expect(f.viewport?.scrollTop).toBe(start);
  expect(f.editor.getText()).toBe('unsent parent draft');
  expect(parentKey).not.toHaveBeenCalled(); expect(edits).not.toHaveBeenCalled();
  await f.send('!'); expect(f.editor.getText()).toBe('unsent parent dra!ft');
});

test.each([
  ['fullscreen', '1.10.0'], ['regular', '1.10.0'],
  ['fullscreen', '1.11.0'], ['regular', '1.11.0'],
  ['fullscreen', '1.12.0'], ['regular', '1.12.0'],
] as const)('Pi %s mode opens Run View on %s', async (mode, version) => {
  const f = fixture(mode, { version });
  await f.direct();
  expect(f.screen()).toContain('Saved child output.');
  await f.send(esc);
  expect(f.tui.getFocusedComponent()).toBe(f.editor);
});

test.each(['fullscreen', 'regular'] as const)('a direct %s open returns to the parent with one Esc', async mode => {
  const f = fixture(mode, { count: 2 });
  await f.direct();
  expect(f.screen()).toContain('Saved child output.');
  expect(f.extensionOverlays.size).toBe(1);
  await f.send(esc);
  expect(f.extensionOverlays.size).toBe(0);
  expect(f.tui.getFocusedComponent()).toBe(f.editor);
  expect(f.screen()).not.toContain('Saved child output.');
  await f.send('!'); expect(f.editor.getText()).toBe('unsent parent dra!ft');
});

test('the dock opens the table, and clicking the selected row opens its run', async () => {
  const f = fixture('fullscreen');
  const click = async (x: number, y: number) => {
    await f.send(`\x1b[<0;${x + 1};${y + 1}M`);
    await f.send(`\x1b[<0;${x + 1};${y + 1}m`);
  };
  await f.settle();
  const dock = f.terminal.screen().findIndex(row => row.includes('worker'));
  expect(dock).toBeGreaterThanOrEqual(0);
  await click(f.terminal.screen()[dock]!.indexOf('worker'), dock);
  const row = f.terminal.screen().findIndex(line => line.includes('catalog-check') && line.includes('▸'));
  expect(row).toBeGreaterThan(0);
  await click(8, row);
  expect(f.screen()).toContain('Saved child output.');
  await f.send(esc);
  expect(selected(f.screen())).toContain('catalog-check');
});

test('direct open discloses no facts or output for a run owned by another session', async () => {
  const f = fixture('fullscreen');
  const foreign = f.store.create({ sessionId: 'other-owner', name: 'another session', agent: 'worker', task: 'Private task' });
  f.store.start(foreign.id); f.store.setLaunch(foreign.id, { childMode: 'rpc' });
  appendRunEvent(f.db, { runId: foreign.id, sessionId: 'other-owner', type: 'message', summary: 'Private output', ts: 1 });
  await f.direct(foreign.id);
  expect(f.screen()).toContain('Run not found.');
  expect(f.screen()).not.toMatch(/another session|Private task|Private output/);
  await f.send('do not send'); await f.send(enter);
  expect(f.sendSteer).not.toHaveBeenCalled();
  await f.send(esc); expect(f.tui.getFocusedComponent()).toBe(f.editor);
});

test('a stale activation parks the draft and no longer sends', async () => {
  const f = fixture('fullscreen');
  await f.direct(); await f.send('stale draft');
  f.deactivate(); await f.settle();
  expect(f.screen()).toContain('The owning session is unavailable.');
  await f.send(enter);
  expect(f.sendSteer).not.toHaveBeenCalled();
  await f.send(esc);
  expect(f.screen()).toContain('Saved child output.');
  await f.send(esc);
  expect(f.tui.getFocusedComponent()).toBe(f.editor);
});

test('a late acknowledgment cannot reopen the run or take focus from a dialog', async () => {
  const f = fixture('fullscreen');
  let ack!: (reply: Awaited<ReturnType<typeof f.sendSteer>>) => void;
  f.sendSteer.mockImplementationOnce(() => new Promise(resolve => { ack = resolve; }));
  await f.direct(); await f.send('Change the brief'); await f.send(enter);
  expect(f.screen()).toContain('sending');
  await f.send(esc);
  const foreign = { render: () => ['Foreign dialog'], invalidate() {} };
  const handle = f.tui.showOverlay(foreign, { width: '50%' });
  try {
    ack({ accepted: true, delivered: true, queued: false, delivery: 'delivered' });
    await f.settle();
    expect(f.tui.getFocusedComponent()).toBe(foreign);
    expect(f.screen()).not.toMatch(/Steering:|Saved child output/);
    expect(f.completions).toEqual(['cover']);
  } finally { handle.hide(); }
});

test('returns to the same table row after reorder and retention expiry', async () => {
  const f = fixture('fullscreen');
  await f.table(); await f.send(enter);
  expect(f.screen()).toContain('Saved child output.');
  f.store.finish(f.run.id, { status: 'done' });
  f.db.prepare('UPDATE runs SET ended_at=? WHERE id=?').run(Date.now() - 11_000, f.run.id);
  appendRunEvent(f.db, { runId: f.run.id, sessionId: f.sessionId, type: 'status', summary: 'done', ts: Date.now() });
  f.store.start(f.other.id);
  await f.send(esc);
  expect(selected(f.screen())).toContain('catalog-check');
  expect(f.screen()).toContain('release-check');
  await f.send(up);
  expect(selected(f.screen())).toContain('release-check');
  expect(f.screen()).not.toContain('catalog-check');
});

test('wheel input at the bottom of the run does not scroll the fullscreen parent', async () => {
  const f = fixture('fullscreen');
  for (let i = 0; i < 50; i++) f.saved(`Child line ${i}`, i + 2);
  const start = f.viewport!.scrollTop;
  await f.table(); await f.send(enter);
  expect(f.screen()).toContain('Child line 49');
  await f.send(`\x1b[<64;12;${f.terminal.rows}M`);
  expect(f.screen()).not.toContain('Child line 49');
  expect(f.viewport!.scrollTop).toBe(start);
});

test('only the focused run suppresses native search; reload keeps a foreign dialog focused', async () => {
  const f = fixture('fullscreen');
  const originalSearch = Reflect.get(f.tui, 'toggleSearch');
  await f.table(); await f.send(enter);
  const run = f.tui.getFocusedComponent();
  await f.send(search);
  expect(f.tui.getFocusedComponent()).toBe(run);
  const foreign = { render: () => ['Foreign dialog'], invalidate() {}, handleInput: vi.fn() };
  const handle = f.tui.showOverlay(foreign, { width: '50%' });
  try {
    await f.send(esc);
    expect(foreign.handleInput).toHaveBeenCalledExactlyOnceWith(esc);
    expect(f.completions).toEqual([]);
    f.unmount(); await f.settle();
    expect(f.tui.getFocusedComponent()).toBe(foreign);
    expect(f.completions).toEqual(['cover']);
    expect(f.extensionOverlays.size).toBe(0);
    expect(Reflect.get(f.tui, 'toggleSearch')).toBe(originalSearch);
    expect(f.screen()).toContain('Foreign dialog');
  } finally { handle.hide(); }
  await f.settle();
  expect(f.tui.getFocusedComponent()).toBe(f.editor);
  await f.send('!'); expect(f.editor.getText()).toBe('unsent parent dra!ft');
});

test('native search works over another dialog and after Run View closes', async () => {
  const f = fixture('fullscreen');
  await f.direct();
  const run = f.tui.getFocusedComponent();
  await f.send(search);
  expect(f.tui.getFocusedComponent()).toBe(run);
  const foreign = { render: () => ['Foreign dialog'], invalidate() {} };
  const handle = f.tui.showOverlay(foreign, { width: '50%' });
  try {
    await f.send(search);
    expect(f.tui.getFocusedComponent()).not.toBe(foreign);
    await f.send(search);
    expect(f.tui.getFocusedComponent()).toBe(foreign);
  } finally { handle.hide(); }
  await f.send(esc);
  expect(f.tui.getFocusedComponent()).toBe(f.editor);
  await f.send(search);
  expect(f.tui.getFocusedComponent()).not.toBe(f.editor);
  await f.send(search);
  expect(f.tui.getFocusedComponent()).toBe(f.editor);
});

test('Pi teardown settles the cover and does not leave a search guard installed', async () => {
  const f = fixture('fullscreen');
  const originalSearch = Reflect.get(f.tui, 'toggleSearch');
  const { closing } = await f.direct();
  expect(f.screen()).toContain('Saved child output.');
  for (const remove of f.extensionOverlays.values()) remove();
  await f.settle();
  expect(f.completions).toEqual(['cover']);
  await closing;
  expect(f.extensionOverlays.size).toBe(0);
  expect(Reflect.get(f.tui, 'toggleSearch')).toBe(originalSearch);
  expect(f.tui.getFocusedComponent()).toBe(f.editor);
});

test('covering the transcript hides a Kitty placement and restores it after resizing', async () => {
  const caps = getCapabilities(), cells = getCellDimensions();
  off.push(() => { setCapabilities(caps); setCellDimensions(cells); });
  setCapabilities({ ...caps, images: 'kitty', trueColor: true });
  setCellDimensions({ widthPx: 9, heightPx: 18 });
  const f = fixture('fullscreen', { image: true });
  expect(f.terminal.kittyPlacements.has(42)).toBe(true);
  await f.table(); await f.send(enter);
  expect(f.terminal.kittyPlacements.size).toBe(0);
  f.terminal.resize(23, 8); await f.settle();
  expect(f.screen()).toContain('Use a larger terminal');
  expect(f.terminal.kittyPlacements.size).toBe(0);
  f.terminal.resize(100, 26); await f.settle();
  await f.send(esc); await f.send(esc);
  expect(f.terminal.kittyPlacements.has(42)).toBe(true);
});

test('recorded usage and compactions remain visible beside verified output', async () => {
  const f = fixture('fullscreen');
  recordRunUsage(f.db, f.run.id, { provider: 'example', model: 'catalog-2', usage: { input: 1000, output: 200,
    cacheRead: 0, cacheWrite: 0, totalTokens: 1200, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } }, 'compaction', 1);
  for (const [type, summary, durationMs, tool] of [
    ['warning', 'The catalog fixture is slow.'], ['handoff', 'Review the test next.'],
    ['message', 'Saved child output.', 1200], ['tool_result', 'Recorded tool body', 55, 'read'],
  ] as const) {
    appendRunEvent(f.db, { runId: f.run.id, sessionId: f.sessionId, type, summary, ts: Date.now(), tool, payload: { durationMs } });
  }
  await f.direct();
  const screen = f.screen();
  for (const fact of ['1,200 tokens · 60 AIC · 1 compaction', 'The catalog fixture is slow.', 'Review the test next.', 'response time 1.2s', 'tool time 55ms']) {
    expect(screen).toContain(fact);
  }
  expect(screen.match(/Saved child output\./g)).toHaveLength(1);
  expect(screen).not.toContain('Recorded tool body');
});

test('production stop dispatch targets the captured run and leaves the transcript open', async () => {
  let finish!: () => void;
  const dispatch = vi.fn(async (_action: string, _args: Record<string, unknown>) => { finish(); });
  const f = fixture('fullscreen', { dispatch });
  finish = () => {
    f.store.finish(f.run.id, { status: 'cancelled' });
    appendRunEvent(f.db, { runId: f.run.id, sessionId: f.sessionId, type: 'status', summary: 'cancelled', ts: Date.now() });
  };
  await f.table(); await f.send(enter);
  await f.send('\x1bx'); expect(dispatch).not.toHaveBeenCalled();
  await f.send('\x1bx');
  expect(dispatch).toHaveBeenCalledExactlyOnceWith('kill', { id: f.run.id });
  expect(f.screen()).toContain('This run is cancelled.');
  expect(f.screen()).toContain('Saved child output.');
});

test('notifies once when stop fails after Esc returns to the Agents table', async () => {
  let reject!: (error: Error) => void;
  const dispatch = vi.fn(() => new Promise<never>((_resolve, fail) => { reject = fail; }));
  const f = fixture('fullscreen', { dispatch });
  const notify = vi.spyOn(f.ui, 'notify');
  await f.table(); await f.send(enter);
  await f.send('\x1bx'); await f.send('\x1bx');
  expect(dispatch).toHaveBeenCalledExactlyOnceWith('kill', { id: f.run.id });
  await f.send(esc);
  expect(selected(f.screen())).toContain('catalog-check');
  expect(f.screen()).not.toContain('Saved child output.');
  expect(notify).not.toHaveBeenCalled();
  reject(new Error('dispatch rejected'));
  await f.settle();
  expect(notify).toHaveBeenCalledExactlyOnceWith('Could not stop the run. dispatch rejected', 'error');
});

test.each([
  [() => Promise.reject(new Error('dispatch rejected')), 'dispatch rejected'],
  [() => Promise.resolve({ error: 'handler unavailable' }), 'handler unavailable'],
  [() => Promise.resolve({ isError: true, content: 'termination refused' }), 'termination refused'],
  [() => Promise.resolve({ isError: true, details: { error: 'failure detail' } }), 'failure detail'],
] as const)('reports a dispatch failure inline: %s', async (dispatch, message) => {
  const f = fixture('fullscreen', { dispatch });
  const notify = vi.spyOn(f.ui, 'notify');
  await f.direct(); await f.send('\x1bx'); await f.send('\x1bx');
  expect(f.screen()).toContain(`Could not stop the run. ${message}`);
  expect(f.screen()).toContain('Saved child output.');
  expect(notify).not.toHaveBeenCalled();
});

test.each(['1.2.0', '1.13.0'])('unsupported Pi %s keeps the table available and leaves focus there', async version => {
  const f = fixture('regular', { version });
  await f.table();
  const focus = f.tui.getFocusedComponent();
  await f.send(enter);
  expect(f.tui.getFocusedComponent()).toBe(focus);
  expect(f.extensionOverlays.size).toBe(1);
  expect(selected(f.screen())).toContain('catalog-check');
  expect(f.notices.join('\n')).toMatch(/Run view needs.*1\.5\.2/);
  await f.send(down);
  expect(selected(f.screen())).toContain('release-check');
});
