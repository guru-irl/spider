// SPDX-License-Identifier: MIT
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { planToastFiles } from '../setup/toast.js';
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

it('stages the move branch and its dependencies with the verified 0.1.18 toast clone', async () => {
  const home = fileURLToPath(new URL('./fixtures/herdr-0.1.18', import.meta.url));
  const files = await planToastFiles('0.1.18', home, fileURLToPath(new URL('../../assets/toast', import.meta.url)));
  expect(files.map(file => file.path.replace(`${home}/mods/spider-toast/`, ''))).toEqual(expect.arrayContaining([
    'main.js', 'move-progress.js', 'shared/move-progress.js',
  ]));
  const main = files.find(file => file.path.endsWith('/main.js'))!.bytes.toString();
  const view = load('toast/main-0.1.18.js', {
    ...scope, props: () => ({ moveDisplay: { sessionId, requestId } }),
    theme: () => palette, automaticAgentAlert: () => false, renderMoveToast: () => scope.div().child('Copying · 12 s'),
  }, 'Toast');
  expect(text(new view().render({}))).toEqual(['Copying · 12 s']);
  expect(main).toEqual(readFileSync(new URL('../../assets/toast/main-0.1.18.js', import.meta.url), 'utf8'));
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

function displayFixture() {
  let now = updatedAt, nextOverlay = 1;
  const dialogs = new Map<string, { mod: string; kind: string; props: object }>();
  const sharedState = new Map<string, any>();
  const shared = (key: string) => sharedState.get(key);
  const closeOverlay = (id: string) => { dialogs.delete(id); };
  const overlay = (spec: { mod: string; kind: string; props: object }) => {
    const id = `overlay-${nextOverlay++}`; dialogs.set(id, spec); return id;
  };
  const progress = load('shared/move-progress.js', {}, '{ MOVE_DISPLAYS_KEY, createMoveDisplays, selectMoveRows }');
  const displays = progress.createMoveDisplays({ shared, setShared: (key: string, value: any) => sharedState.set(key, value), openOverlay: overlay, closeOverlay });
  const machinePill = load('pane/machine.js', scope, 'renderMachinePill');
  const agentRows = load('agents/move-rows.js', scope, '{ renderMoveStatus, renderMoveRow }');
  const toast = load('toast/move-progress.js', { ...scope, ...progress, shared, closeOverlay }, 'renderMoveToast');
  const feedOwner = { sessionId, owner: { name: 'spiderman' } };
  return {
    dialogs, displays,
    read: () => shared(progress.MOVE_DISPLAYS_KEY),
    selectRows: (list: any[], parked: any[], terminals: any[]) => progress.selectMoveRows(list, parked, terminals, shared(progress.MOVE_DISPLAYS_KEY)),
    async observe(changes: Record<string, unknown> = {}) {
      const active = changes.state === undefined || changes.state === 'active';
      const record = moveRecord({ elapsedMs: 12_300, ...(active ? {} : { step: undefined, stepStartedAt: undefined }), ...changes });
      const reader = moveReader([{ moves: { [sessionId]: record } }]);
      displays.observe((await reader.read()).moves, [feedOwner], now);
    },
    tick(at: number) { now = at; displays.tick(now); },
    toast: (width = 336) => {
      const [id, spec] = [...dialogs][0]!;
      expect(spec).toMatchObject({ mod: 'spider-toast', kind: 'window' });
      return toast({ overlay: id, ...spec.props }, palette, width) as Element;
    },
    pill: (label = 'Laptop', feedback: object | null = null) => machinePill({ label, known: true }, palette, 'CaskaydiaCove Nerd Font', {
      header: { address: 't1', labels }, pane: 'p1', host: { shared: (key: string) => key.startsWith('spider.agent-roam:') ? feedback : shared(key) },
    }) as Element,
    sidebar: (compact = false, width = compact ? 120 : 268) => agentRows.renderMoveRow(shared(progress.MOVE_DISPLAYS_KEY)[sessionId], palette, compact, width) as Element,
  };
}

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
