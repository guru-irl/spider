// SPDX-License-Identifier: MIT
import { readFileSync } from 'node:fs';
import { cleanDisplayName } from '../../assets/shared/feed.js';
import { expect, it } from 'vitest';
import { createUiModules } from './strict-mod-api.mjs';
import { moveReader, moveRecord, requestId, sessionId, updatedAt } from './move-progress-fixture.js';

// Run the actual mod bodies with Herdr's strict render doubles, not an app process.
function load(asset: string, ports: Record<string, any>, exports: string) {
  const source = readFileSync(new URL(`../../assets/${asset}`, import.meta.url), 'utf8')
    .replace(/^import .*;\s*$/gm, '').replace(/^export default class /m, 'class ').replace(/^export /gm, '');
  const keys = Object.keys(ports);
  return new Function(...keys, `${source}\nreturn ${exports};`)(...keys.map(key => ports[key]));
}
const kit = createUiModules();
const palette = { popover: '#1b1b20', border: '#45454d', hover: '#26262a', foreground: '#f0f0f2', muted: '#b1b1ba', dim: '#93939f' };
const scope = { ...kit['gpui-kit'], ...kit['gpui-base'] };
type Element = { items: (Element | string)[]; styles: Record<string, any[]>; events: Record<string, (...args: any[]) => void> };
const elements = (el: Element): Element[] => [el, ...el.items.filter((item): item is Element => typeof item !== 'string').flatMap(elements)];
const text = (node: Element | string): string[] => typeof node === 'string' ? [node] : node.items.flatMap(text);
const node = (el: Element, id: string) => elements(el).find(item => item.styles.id?.[0] === id)!;
const labels = { 'spider.kind': 'session', 'spider.session': sessionId };
const finished = (outcome: string, changes: Record<string, unknown> = {}) => ({
  state: 'settled', outcome, finishedAt: updatedAt, phase: outcome === 'failed' ? 'copying' : 'done', ...changes,
});
const running = (machineLabel: string) => ({ state: 'running', machineLabel, homeEpoch: 5 });
const retryId = '99999999-9999-4999-8999-999999999999';
const queued = { state: 'queued', moveId: null, startedAt: null, phase: null, phaseStartedAt: null,
  elapsedMs: null, completedPhases: [] };
const alreadyHome = { state: 'settled', sourceLabel: 'Build box', phase: 'starting', completedPhases: [],
  startedAt: updatedAt - 3000, phaseStartedAt: updatedAt - 1000, elapsedMs: 3000, outcome: null,
  availability: running('Build box') };
const arrived = finished('relocated', { elapsedMs: 28_000, availability: running('Build box'), revision: 15 });
const reopen = { state: 'failed', reasonCode: 'presentation-failed', message: 'A raw hub error must not appear.' };
const failed = finished('failed', { reasonCode: 'transfer-failed' });
function dismiss(card: Element) {
  node(card, 'spider-move-dismiss').events.on_click(null, { stop_propagation() {} });
}

it('renders the move branch of the finished toast', () => {
  const view = load('toast/main.js', {
    ...scope, props: () => ({ moveDisplay: { sessionId, requestId } }),
    theme: () => palette, automaticAgentAlert: () => false, renderMoveToast: () => scope.div().child('Copying · 12 s'),
  }, 'Toast');
  expect(text(new view().render({}))).toEqual(['Copying · 12 s']);
});

it('lets the validated move display take precedence over the machine and local spinner', () => {
  const render = load('pane/machine.js', scope, 'renderMachinePill');
  const shared = (key: string) => key === 'spider.move-displays'
    ? { [sessionId]: { kind: 'active', short: 'Copying · 12 s', paneLabel: 'Copying · 12 s', tooltip: 'Laptop → Build box' } }
    : { kind: 'pending', label: 'Moving to Build box', expiresAt: Date.now() + 5000 };
  const pill = render({ label: 'Laptop', known: true }, palette, 'CaskaydiaCove Nerd Font', {
    pane: 'p1', header: { address: 't1', labels }, host: { shared },
  });
  expect(text(pill)).toEqual(['Copying · 12 s']);
  expect(elements(pill).some(el => el.styles.frames)).toBe(false);
});

type Popup = { mod: string; kind: string; props: object; at: { x: number; y: number }; width: number; height: number; key: string };

function displayFixture(platform = 'macos', ownerName = 'spiderman') {
  let now = updatedAt, nextOverlay = 1;
  const dialogs = new Map<string, Popup>();
  const sharedState = new Map<string, any>();
  const shared = (key: string) => sharedState.get(key);
  const closeOverlay = (id: string) => { dialogs.delete(id); };
  const overlay = (spec: Popup) => {
    const id = `overlay-${nextOverlay++}`; dialogs.set(id, spec); return id;
  };
  const progress = load('shared/move-progress.js', { cleanDisplayName }, '{ MOVE_DISPLAYS_KEY, MOVE_POPUPS_KEY, createMoveDisplays, dismissMoveToast, movePopupBounds, selectMoveRows }');
  const setShared = (key: string, value: any) => sharedState.set(key, value);
  const saved = new Map<string, string>();
  const sessionStorage = { getItem: (key: string) => saved.get(key) ?? null, setItem: (key: string, value: string) => saved.set(key, value), removeItem: (key: string) => saved.delete(key) };
  const layout = { id: 'root', type: 'row', divider: { width: 1 }, children: [
    { id: 'sidebar', size: { px: 268 } },
    { id: 'work', type: 'column', children: [
      { id: 'tabs', size: { px: 42 } },
      { id: 'work-body', type: 'row', padding: 8, gap: 8, children: [{ id: 'main' }, { id: 'panel', size: { px: 368 } }] },
      { id: 'status', size: { px: 28 } },
    ] },
  ] };
  const viewport = { width: 1440, height: 900 };
  const create = () => progress.createMoveDisplays({ shared, setShared, openOverlay: overlay, closeOverlay, sessionStorage,
    getBounds: () => progress.movePopupBounds(viewport, layout, 1), platform: () => platform });
  let displays = create();
  const machinePill = load('pane/machine.js', scope, 'renderMachinePill');
  const agentRows = load('agents/move-rows.js', scope, '{ renderMoveStatus, renderMoveRow }');
  const toast = load('toast/move-progress.js', { ...scope, ...progress, shared, setShared, closeOverlay }, 'renderMoveToast');
  const feedOwner = { sessionId, owner: { name: ownerName } };
  return {
    dialogs, viewport, reload() { displays = create(); },
    selectRows: (list: any[], parked: any[], terminals: any[]) => progress.selectMoveRows(list, parked, terminals, displays.value()),
    async observe(changes: Record<string, unknown> = {}) {
      const active = changes.state === undefined || changes.state === 'active';
      const record = moveRecord({ elapsedMs: 12_300, ...(active ? {} : { step: undefined, stepStartedAt: undefined }), ...changes });
      const reader = moveReader([{ moves: { [sessionId]: record } }]);
      displays.observe((await reader.read()).moves, [feedOwner], now);
    },
    async snapshot(moves: unknown) {
      displays.observe((await moveReader([{ moves }]).read()).moves, [feedOwner], now);
    },
    tick(at: number) { now = at; displays.tick(now); },
    toast: (width = 336, at = 0) => {
      const [id, spec] = [...dialogs][at]!;
      expect(spec).toMatchObject({ mod: 'spider-toast', kind: 'window' });
      return toast({ overlay: id, ...spec.props }, palette, width) as Element;
    },
    pill: (label = 'Laptop', feedback: object | null = null) => machinePill({ label, known: true }, palette, 'CaskaydiaCove Nerd Font', {
      header: { address: 't1', labels }, pane: 'p1', host: { shared: (key: string) => key.startsWith('spider.agent-roam:') ? feedback : shared(key), openOverlay: overlay },
    }) as Element,
    sidebar: (compact = false, width = compact ? 120 : 268) => agentRows.renderMoveRow(shared(progress.MOVE_DISPLAYS_KEY)[sessionId], palette, compact, width) as Element,
  };
}

it('cleans the owner name in move progress without rewriting request IDs', async () => {
  const h = displayFixture('macos', '\u202ePlan\u200bner\u001b 👩\u200d💻');
  await h.observe();
  expect(text(h.toast())).toContain('Moving Planner 👩\u200d💻');
  const empty = displayFixture('macos', '\u202e\u200b');
  await empty.observe();
  expect(text(empty.toast())).toContain('Moving session');
  const invalid = displayFixture();
  await invalid.observe({ requestId: 'request\u200b-1' });
  expect(invalid.dialogs.size).toBe(0);
});

it('does not use a cleaned session ID as the move name', async () => {
  for (const prefix of ['\u200b', '\u034f']) {
    const h = displayFixture('macos', prefix + sessionId);
    await h.observe();
    expect.soft(text(h.toast())).toContain('Moving session');
  }
});

it('bounds move names by code points and drops a joiner left at the cut', async () => {
  for (const [name, expected] of [
    ['x'.repeat(99) + '😀y', 'x'.repeat(99) + '😀'],
    ['x'.repeat(98) + '👩\u200d💻', 'x'.repeat(98) + '👩'],
  ]) {
    const h = displayFixture('macos', name);
    await h.observe();
    expect.soft(text(h.toast())).toContain(`Moving ${expected}`);
  }
});

it.each([
  ['Waiting to move', { state: 'queued', startedAt: null, phase: null, phaseStartedAt: null, elapsedMs: null, completedPhases: [] }, null],
  ['Preparing · 0 s', { phase: 'preparing', elapsedMs: 0, completedPhases: [] }, '◆ Preparing'],
  ['Stopping · 4 s', { phase: 'stopping', elapsedMs: 4999, completedPhases: ['preparing'] }, '◆ Stopping'],
  ['Copying · 12 s', {}, '◆ Copying'],
  ['Starting · 24 s', { phase: 'starting', elapsedMs: 24_001, completedPhases: ['preparing', 'copying'] }, '◆ Starting'],
] as const)('shows %s in the sidebar and pill and marks only evidenced phases in the toast', async (short, phase, current) => {
  const h = displayFixture(); await h.observe(phase);
  expect(text(h.pill())).toEqual([short]);
  expect(text(h.sidebar())).toContain(short);
  const card = h.toast(), lines = text(card);
  expect(lines).toContain('Moving spiderman');
  expect(lines).toContain('Laptop → Build box');
  if (current) expect(lines).toContain(current);
  else expect(lines).toContain('Waiting to move');
  expect(lines).toContain(('completedPhases' in phase && (phase.completedPhases as readonly string[]).includes('stopping')) || short === 'Copying · 12 s'
    ? '✓ Stopping' : current === '◆ Stopping' ? '◆ Stopping' : '◇ Stopping');
  expect(elements(card).some(el => el.styles.frames)).toBe(false);
  expect([lines, text(h.pill()), text(h.sidebar())].flat().join(' ')).not.toMatch(/session-1|77777777|88888888/);
});

it.each([
  ['preparing', '◆ Preparing', 'mark-moving', 'Marking the session as moving'],
  ['starting', '◆ Starting', 'commit-home', 'Saving the new session location'],
  ['starting', '◆ Starting', 'start-destination', 'Opening pi on Build box'],
  ['starting', '◆ Starting', 'confirm', 'Opening pi on Build box'],
])('shows step detail in %s only when the code is known', async (phase, phaseLine, step, detail) => {
  const h = displayFixture(); await h.observe({ phase, step, stepStartedAt: updatedAt - 1000 });
  const lines = text(h.toast());
  expect(lines[lines.indexOf(phaseLine) + 1]).toBe(detail);
  expect(text(h.toast(185))).toContain(detail);
  expect(text(h.sidebar())).toContain(detail);
  expect(text(h.sidebar(false, 155))).not.toContain(detail);
  expect(node(h.sidebar(true), 'spider-move-status').styles.tooltip?.[0]).toContain(detail);
  expect(text(h.pill())).not.toContain(detail);
});

it('does not expose an unknown step code or add a line for it', async () => {
  const h = displayFixture();
  await h.observe({ step: 'future-step-code', stepStartedAt: updatedAt - 1000 });
  expect(text(h.toast())).toEqual(['Moving spiderman', '12 s', '×', 'Laptop → Build box', '✓ Preparing', '✓ Stopping', '◆ Copying', '◇ Starting']);
  expect(text(h.sidebar())).toEqual(['spiderman', '◆', 'Copying · 12 s']);
});

it('keeps the newest revision and does not restore a superseded request', async () => {
  const h = displayFixture(); await h.observe();
  const [first] = [...h.dialogs.keys()];
  await h.observe({ revision: 13, phase: 'preparing', elapsedMs: 0 });
  expect(text(h.pill())).toEqual(['Copying · 12 s']);
  const retry = '99999999-9999-4999-8999-999999999999';
  await h.observe({ requestId: retry, revision: 0, updatedAt: updatedAt - 1, phase: 'preparing', elapsedMs: 0 });
  expect(text(h.pill())).toEqual(['Preparing · 0 s']);
  expect(h.dialogs.has(first!)).toBe(false);
  expect(h.dialogs.size).toBe(1);
  await h.observe({ revision: 15, updatedAt: updatedAt + 1 });
  expect(text(h.pill())).toEqual(['Preparing · 0 s']);
  expect(h.dialogs.size).toBe(1);
});

it('holds the last elapsed value at 10 seconds without a move heartbeat', async () => {
  const h = displayFixture(); await h.observe();
  h.tick(updatedAt + 9_999);
  expect(text(h.pill())).toEqual(['Copying · 12 s']);
  h.tick(updatedAt + 10_000);
  expect(text(h.toast())).toEqual(expect.arrayContaining(['Move status unavailable.', 'Check the session location.', '12 s']));
  expect(text(h.sidebar())).toContain('Status unavailable');
  expect(text(h.pill())).toEqual(['Status unavailable']);
  expect(h.dialogs.size).toBe(1);
  h.tick(updatedAt + 60_000);
  expect(text(h.toast())).toContain('12 s');
});

it('shows that the session moved and Herdr is still opening its pane', async () => {
  const h = displayFixture(); await h.observe();
  const [id] = [...h.dialogs.keys()];
  await h.observe({ ...arrived, presentation: { state: 'pending', reasonCode: 'awaiting-app', message: 'Waiting for Herdr to show the session.' } });
  expect([...h.dialogs.keys()]).toEqual([id]);
  expect(text(h.toast())).toEqual(expect.arrayContaining(['spiderman is now on Build box · 28 s', 'Waiting for Herdr to show the session.']));
  expect(text(h.pill('Build box'))).toEqual(['Now on Build box']);
});

it('uses one toast through arrival, then closes it and restores ordinary chrome', async () => {
  const h = displayFixture(); await h.observe();
  const [id] = [...h.dialogs.keys()];
  await h.observe(finished('relocated', { elapsedMs: 28_000, availability: running('Build box'), revision: 15 }));
  expect([...h.dialogs.keys()]).toEqual([id]);
  expect(text(h.toast())).toContain('spiderman is now on Build box · 28 s');
  expect(text(h.sidebar())).toEqual(expect.arrayContaining(['✓', 'Build box']));
  expect(text(h.pill('Build box'))).toEqual(['Now on Build box']);
  expect(text(h.pill('Laptop'))).toEqual(['Moved to Build box']);
  h.tick(updatedAt + 5_999);
  expect(h.dialogs.size).toBe(1);
  h.tick(updatedAt + 6_000);
  expect(h.dialogs.size).toBe(0);
  expect(text(h.pill('Build box'))).toEqual(['Build box']);
  expect(text(h.pill('Laptop', { kind: 'complete', label: 'Build box', epoch: 5, expiresAt: Date.now() + 30_000 }))).toEqual(['Laptop']);
});

it.each([
  ['Move failed', finished('failed', { reasonCode: 'transfer-failed', availability: { state: 'stopped', machineLabel: 'Laptop', homeEpoch: 4 }, recoveryActions: ['retry-same-route'] }), 'Copy to Build box failed.', 'Retry the move. The session is stopped on Laptop.'],
  ['Move failed', finished('failed', { reasonCode: 'sync-failed', recoveryActions: ['retry-same-route'] }), 'Copy to Build box failed.', 'Check the session location before opening pi.'],
  ['Move failed', finished('failed', { reasonCode: 'unexpected-code' }), 'The move outcome could not be verified.', 'Check the session location before opening pi.'],
  ['Move undone', finished('undone', { reasonCode: 'user-requested-undo', availability: running('Laptop') }), 'You chose to return.', 'Continue on Laptop.'],
  ['Move undone', finished('undone', { reasonCode: 'undone', availability: { state: 'stopped', machineLabel: 'Laptop', homeEpoch: 5 } }), 'The move was reversed.', 'The session is stopped on Laptop. Start it there when ready.'],
  ['Move interrupted', { state: 'interrupted' }, 'Move interrupted.', 'Check the session location.'],
] as const)('keeps %s and its safe next step until dismissed', async (short, move, title, next) => {
  const h = displayFixture(); await h.observe(move);
  expect(text(h.toast())).toEqual(expect.arrayContaining([title, next]));
  expect(text(h.pill())).toEqual([short]);
  const status = node(h.sidebar(), 'spider-move-status');
  expect(status.styles.tooltip).toEqual([`${title} ${next}`]);
  h.tick(updatedAt + 60_000);
  expect(h.dialogs.size).toBe(1);
  const button = node(h.toast(), 'spider-move-dismiss');
  button.events.on_click(null, { stop_propagation() {} });
  h.tick(updatedAt + 61_000);
  expect(h.dialogs.size).toBe(0);
});

it('shows how to continue a relay stopped on the Mac', async () => {
  const h = displayFixture();
  const target = '33333333-3333-4333-8333-333333333333';
  await h.observe({ state: 'interrupted', reasonCode: 'relay-landed', relayTarget: target,
    availability: { state: 'stopped', machineLabel: 'Mac', homeEpoch: 5 } });
  expect(text(h.toast())).toEqual(expect.arrayContaining([
    'The session is stopped on Mac.', `On the Mac, run spider roam relocate ${sessionId} ${target} to continue.`,
  ]));
  const forged = displayFixture();
  await forged.observe({ state: 'interrupted', reasonCode: 'relay-landed', relayTarget: `${target};touch bad`,
    availability: { state: 'stopped', machineLabel: 'Mac', homeEpoch: 5 } });
  expect(forged.dialogs.size).toBe(0);
});

it('leaves room for phase text on a narrow row and collapses the toast checklist without losing the phase', async () => {
  const h = displayFixture(); await h.observe();
  const row = h.sidebar(true), card = h.toast(185);
  expect(text(row)).toEqual(expect.arrayContaining(['spiderman', 'Copying · 12 s']));
  expect(node(row, 'spider-move-status').styles).toMatchObject({ min_w: [0], truncate: [] });
  expect(text(card)).toEqual(expect.arrayContaining(['Moving spiderman', 'Copying · 12 s', 'Laptop → Build box']));
  expect(text(card)).not.toContain('✓ Preparing');
});

it('projects one sidebar row across the owner gap and prefers a live presentation to a stale duplicate', async () => {
  const h = displayFixture(); await h.observe();
  const old = { address: 't1', navigation: { sessionId, action: null } };
  const newOwner = { address: 't2', navigation: { sessionId, action: { kind: 'focus' } } };
  expect(h.selectRows([old], [], []).list).toEqual([old]);
  expect(h.selectRows([], [], []).missing).toMatchObject([{ name: 'spiderman', short: 'Copying · 12 s' }]);
  const arrived = h.selectRows([old, newOwner], [], []);
  expect(arrived.list).toEqual([newOwner]);
  expect(arrived.missing).toEqual([]);
});


it('keeps an active status when moves is absent or invalid, then clears it when a valid snapshot drops it', async () => {
  const h = displayFixture(); await h.observe();
  await h.snapshot(undefined);
  expect(text(h.pill())).toEqual(['Copying · 12 s']);
  await h.snapshot({ [sessionId]: { invalid: true } });
  h.tick(updatedAt + 10_000);
  expect(text(h.pill())).toEqual(['Status unavailable']);
  await h.snapshot({});
  expect(h.dialogs.size).toBe(0);
  expect(text(h.pill())).toEqual(['Laptop']);
  expect(h.pill().events.on_click).toBeTypeOf('function');
  expect(h.selectRows([], [], []).missing).toEqual([]);
});

it.each([failed, finished('undone')])('removes a dropped $outcome from the sidebar and pill', async result => {
  const h = displayFixture(); await h.observe(result);
  expect(h.selectRows([], [], []).missing).toHaveLength(1);
  await h.snapshot({});
  expect(h.dialogs.size).toBe(0);
  expect(text(h.pill())).toEqual(['Laptop']);
  expect(h.selectRows([], [], []).missing).toEqual([]);
});

it.each([failed, finished('undone')])('clears a dismissed $outcome while the hub still lists it', async result => {
  const h = displayFixture(); await h.observe(result);
  dismiss(h.toast()); h.tick(updatedAt + 1000);
  await h.observe({ ...result, revision: 15 });
  expect(h.dialogs.size).toBe(0);
  expect(text(h.pill())).toEqual(['Laptop']);
  expect(h.pill().events.on_click).toBeTypeOf('function');
  expect(h.selectRows([], [], []).missing).toEqual([]);
});

it('shows an already-home result without a checklist or a moving row or pill', async () => {
  const h = displayFixture(); await h.observe(alreadyHome);
  expect(text(h.toast())).toEqual(['spiderman is already on Build box', '×']);
  expect(text(h.pill('Build box'))).toEqual(['Build box']);
  expect(h.pill('Build box').events.on_click).toBeTypeOf('function');
  expect(h.selectRows([], [], []).missing).toEqual([]);
  h.tick(updatedAt + 5999);
  expect(h.dialogs.size).toBe(1);
  h.tick(updatedAt + 10_000);
  expect(h.dialogs.size).toBe(0);
  expect(text(h.pill('Build box'))).toEqual(['Build box']);
});

it.each([['macos', 'Cmd-P'], ['linux', 'Ctrl-P']])('shows the local reopen copy on %s and keeps it until dismissed', async (platform, key) => {
  const h = displayFixture(platform); await h.observe({ ...arrived, presentation: reopen });
  const expected = `Couldn't open it in this tab. Press ${key} and choose the session to open it.`;
  expect(text(h.toast())).toEqual(['spiderman is now on Build box · 28 s', '×', expected]);
  h.tick(updatedAt + 60_000);
  expect(text(h.toast())).toContain(expected);
  dismiss(h.toast()); h.tick(updatedAt + 61_000);
  await h.observe({ ...arrived, revision: 16, presentation: reopen });
  expect(h.dialogs.size).toBe(0);
});

it('reopens an expired arrival once when the presentation failure arrives later', async () => {
  const h = displayFixture(); await h.observe(arrived);
  const first = [...h.dialogs.keys()][0];
  h.tick(updatedAt + 7000);
  expect(h.dialogs.size).toBe(0);
  // The helper adds the receipt without changing the hub's revision.
  await h.observe({ ...arrived, presentation: reopen });
  expect([...h.dialogs.keys()]).not.toContain(first);
  expect(h.dialogs.size).toBe(1);
  expect(text(h.toast())).toContain("Couldn't open it in this tab. Press Cmd-P and choose the session to open it.");
  dismiss(h.toast()); h.tick(updatedAt + 8000);
  await h.observe({ ...arrived, revision: 17, presentation: reopen });
  expect(h.dialogs.size).toBe(0);
});

it('updates an open arrival in place and keeps the hint if the helper omits the receipt later', async () => {
  const h = displayFixture(); await h.observe(arrived);
  const ids = [...h.dialogs.keys()];
  await h.observe({ ...arrived, presentation: reopen });
  h.tick(updatedAt + 7000);
  await h.observe({ ...arrived, revision: 16 });
  expect([...h.dialogs.keys()]).toEqual(ids);
  expect(text(h.toast())).toContain("Couldn't open it in this tab. Press Cmd-P and choose the session to open it.");
});

it('keeps queued moves queued without a heartbeat', async () => {
  const h = displayFixture(); await h.observe(queued);
  h.tick(updatedAt + 60_000);
  expect(text(h.toast())).toContain('Waiting to move');
  expect(text(h.pill())).toEqual(['Waiting to move']);
});

it.each([
  [failed, 'Copy to Build box failed.', false],
  [finished('undone'), 'The move was reversed.', false],
  [arrived, 'spiderman is now on Build box · 28 s', true],
  [{ ...arrived, presentation: reopen }, "Couldn't open it in this tab. Press Cmd-P and choose the session to open it.", false],
] as const)('leaves the previous $outcome popup in place when a retry takes over', async (result, previousText, expires) => {
  const h = displayFixture(); await h.observe(result);
  const [previousId] = h.dialogs.keys();
  await h.observe({ ...queued, requestId: retryId, revision: 1 });
  expect(text(h.pill())).toEqual(['Waiting to move']);
  expect(text(h.sidebar())).toContain('Waiting to move');
  expect(h.dialogs.size).toBe(2);
  expect(text(h.toast())).toContain(previousText);
  expect(text(h.toast(336, 1))).toContain('Waiting to move');
  expect(new Set([...h.dialogs.values()].map(spec => spec.key)).size).toBe(2);
  h.tick(updatedAt + 6000);
  if (!expires) { expect(h.dialogs.has(previousId!)).toBe(true); dismiss(h.toast()); h.tick(updatedAt + 7000); }
  expect(h.dialogs.has(previousId!)).toBe(false);
  expect(text(h.pill())).toEqual(['Waiting to move']);
});

it('opens concurrent cards at the bottom right of the workspace, inset from the panel', async () => {
  const h = displayFixture();
  await h.snapshot({ [sessionId]: moveRecord(), 'session-2': moveRecord({ sessionId: 'session-2', requestId: retryId }) });
  const [first, second] = [...h.dialogs.values()];
  expect(first?.key).toBe('spider-move:session-1');
  expect(second?.key).toBe('spider-move:session-2');
  expect(first!.at.x + first!.width).toBe(1440 - 8 - 368 - 8 - 16);
  expect(first!.at.y + first!.height).toBe(900 - 28 - 8 - 16);
  expect(second!.at.y + second!.height + 8).toBe(first!.at.y);
  expect(second!.at.x).toBe(first!.at.x);
  expect(second!.at.y).toBeGreaterThan(42);
});

it('keeps the row without opening a card if neither sidebar leaves room for it', async () => {
  const h = displayFixture(); h.viewport.width = 750;
  await h.observe();
  expect(h.dialogs.size).toBe(0);
  expect(text(h.sidebar())).toContain('Copying · 12 s');
});

it.each(['open', 'dismissed'])('does not duplicate a %s failure after the sidebar hot-reloads', async mode => {
  const h = displayFixture(); await h.observe(failed);
  if (mode === 'dismissed') dismiss(h.toast());
  const ids = [...h.dialogs.keys()];
  h.reload();
  await h.observe({ ...failed, revision: 15 });
  expect([...h.dialogs.keys()]).toEqual(ids);
  if (mode === 'open') expect(text(h.toast())).toContain('Copy to Build box failed.');
  else expect(text(h.pill())).toEqual(['Laptop']);
});
