import { afterEach, expect, test, vi } from 'vitest';
import * as hostPi from '@earendil-works/pi-coding-agent';
import * as hostTui from '@earendil-works/pi-tui';
import { FakeTerminal } from '../../../host/src/__tests__/fixtures/agents-tui.js';
import { createPiRunView, type PiRunView } from '../viewers/pi-app.js';

const themeKey = Symbol.for('@earendil-works/pi-coding-agent:theme');
const historyKey = Symbol.for('spider.inputBand.history');
const globals = globalThis as Record<symbol, unknown>;
const running = { status: 'running', steerable: true, reachable: true, readOnlyReason: null } as const;
const views: PiRunView[] = [];
afterEach(() => {
  for (const view of views.splice(0)) view.dispose();
  vi.useRealTimers();
});

function mount(components = { ...hostPi, ...hostTui }) {
  hostPi.initTheme('light', false);
  const theme = globals[themeKey] as hostPi.Theme;
  const terminal = new FakeTerminal(80, 24);
  const ui = new hostTui.TuiMainScreen(terminal);
  const parent = new hostTui.Editor(ui, { borderColor: t => t, selectList: hostPi.getSelectListTheme() });
  ui.addChild(parent);
  ui.setFocus(parent);
  const repaint = vi.spyOn(ui, 'requestRender').mockImplementation(() => {});
  const keys = hostTui.getKeybindings() as unknown as hostPi.KeybindingsManager;
  const view = createPiRunView({ ui, runName: 'indexed child', ownerName: null, cwd: '/demo', themeName: 'dark',
    embedded: { components, theme, keys } });
  views.push(view);
  return { view, ui, theme, terminal, parent, repaint };
}

test('embedding does not replace the active host theme', () => {
  const { theme } = mount();
  expect(globals[themeKey]).toBe(theme);
});

test('the parent keeps focus when the embedded composer opens, parks, and reopens', () => {
  const { view, ui, parent, terminal } = mount();
  view.setState(running);
  expect(ui.getFocusedComponent()).toBe(parent);
  view.editor!.setText('Keep the child draft');
  view.setState({ status: 'running', steerable: false, reachable: true, readOnlyReason: 'The pipe closed.' });
  expect(ui.getFocusedComponent()).toBe(parent);
  expect(view.getDraft?.()).toBe('Keep the child draft');
  view.clearDraft();
  view.setState(running);
  expect(ui.getFocusedComponent()).toBe(parent);
  expect(view.editor!.getText()).toBe('');
  expect(terminal.writes).toEqual([]);
});

test('the transcript and composer use the injected host components', () => {
  class HostEditor extends hostPi.CustomEditor {}
  class HostUser extends hostPi.UserMessageComponent {
    override render(width: number) { return [...super.render(width), 'host user card']; }
  }
  const { view } = mount({ ...hostPi, ...hostTui, CustomEditor: HostEditor, UserMessageComponent: HostUser });
  view.setState(running);
  view.addEntries([{ type: 'message', message: { role: 'user', content: 'child brief', timestamp: 1 } }]);
  expect(view.parts?.transcript.render(80).join('\n')).toContain('host user card');
  expect(view.editor).toBeInstanceOf(HostEditor);
});

test('the composer neither recalls nor updates the parent prompt history', () => {
  const history = globals[historyKey] as string[];
  const old = history.slice();
  history.splice(0, history.length, 'parent-only prompt');
  try {
    const { view } = mount();
    view.setState(running);
    view.editor!.handleInput('\x1b[A');
    expect(view.editor!.getText()).toBe('');
    view.editor!.addToHistory('child-only steer');
    expect(history).toEqual(['parent-only prompt']);
    view.editor!.handleInput('\x1b[A');
    expect(view.editor!.getText()).toBe('child-only steer');
  } finally { history.splice(0, history.length, ...old); }
});

test('an uncertain steer is not shown as refused and only a new child entry clears it', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(2000);
  const { view } = mount();
  view.setState(running);
  view.onSteer(async () => ({ accepted: false, delivered: false, queued: false, delivery: 'no reply yet, delivery unknown' }));
  view.editor!.onSubmit!('check the empty state');
  const addUser = (timestamp: number) => view.addEntries([{ type: 'message', message: { role: 'user', content: 'check the empty state', timestamp } }]);
  addUser(1000);
  await Promise.resolve();
  await Promise.resolve();
  expect(view.render(80).join('\n')).toContain('Delivery unknown. Do not resend.');
  expect(view.render(80).join('\n')).not.toContain('Steer not delivered');
  addUser(3000);
  expect(view.render(80).join('\n')).not.toContain('Delivery unknown');
});

test('an extension-consumed steer keeps its explanation', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(2000);
  const { view } = mount();
  view.setState(running);
  view.onSteer(async () => ({ accepted: true, delivered: false, queued: false, delivery: 'consumed by an extension, not delivered', error: 'The extension kept this input.' }));
  view.editor!.onSubmit!('check the empty state');
  await Promise.resolve();
  await Promise.resolve();
  view.addEntries([{ type: 'message', message: { role: 'user', content: 'check the empty state', timestamp: 3000 } }]);
  expect(view.render(80).join('\n')).toContain('The extension kept this input.');
});

test('disposing an embedded view clears its work and ignores a late acknowledgement', async () => {
  vi.useFakeTimers();
  const listeners = () => process.eventNames().map(event => [event, process.rawListeners(event)]);
  const before = listeners();
  const timers = vi.getTimerCount();
  const { view, repaint } = mount();
  let acknowledge!: (value: null) => void;
  const sent = new Promise<null>(resolve => { acknowledge = resolve; });
  const send = vi.fn(() => sent);
  view.onSteer(send);
  view.setState(running);
  const editor = view.editor!;
  editor.onSubmit!('check the empty state');
  expect(send).toHaveBeenCalledExactlyOnceWith('check the empty state');
  expect(vi.getTimerCount()).toBeGreaterThan(timers);
  view.dispose();
  expect(vi.getTimerCount()).toBe(timers);
  expect(listeners()).toEqual(before);
  repaint.mockClear();
  acknowledge(null);
  await sent;
  await Promise.resolve();
  editor.onSubmit?.('do not send');
  expect(send).toHaveBeenCalledTimes(1);
  expect(repaint).not.toHaveBeenCalled();
});
