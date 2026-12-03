// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { readFileSync } from 'node:fs';
import { expect, test, vi } from 'vitest';
import { loadSpacesAFiles, type SpacesAVersion } from './spaces-a-fixture.js';
import { replaySpacesBRecipe } from './spaces-b-fixture.js';
import { createUiModules } from './strict-mod-api.mjs';
import { identityPill } from '../../assets/shared/look.js';
import { agentDisplayName, cleanDisplayName, middlePath } from '../../assets/shared/feed.js';
import { ACTIVITY_FRAMES } from '../../../ui/src/icons.js';

const ui = createUiModules();
const flat = (root: any): any[] => root && typeof root === 'object' ? [root, ...(root.items ?? []).flatMap(flat)] : [];
const texts = (root: any): string[] => typeof root === 'string' ? [root] : root && typeof root === 'object' ? (root.items ?? []).flatMap(texts) : [];
const byId = (root: any, id: string) => flat(root).find(node => node.styles?.id?.[0] === id);
const cx: any = { notify() {}, stop_propagation() {}, spawn() {} };
const colors = { foreground: '#eeeeee', dim: '#999999', muted: '#aaaaaa', hover: '#ffffff14', chrome: '#161618', working: '#eeeeee', blocked: '#ffff00', ansi1: '#ff0000', done: '#00ff00' };
function machine() {
  const source = readFileSync(new URL('../../assets/pane/machine.js', import.meta.url), 'utf8')
    .replace(/^import .*;\s*$/gm, '').replace(/export /g, '');
  return new Function('div', `${source}; return { paneMachineFact, panePresentation, paneTargetFacts, resolvePaneHeaderFacts, renderMachinePill, initPaneHeaderProjection, closePaneHeaderProjection };`)(ui['gpui-kit'].div);
}
const target: any = { coreId: 'core-remote', terminalId: 't7', address: 'core-remote/t7', createdMs: 42, identityLabels: { 'spider.session': 'session-1' }, alias: 'box-1.invalid', machineId: 'machine-1', kind: 'session', sessionId: 'session-1', generation: 'gen-1', homeEpoch: 1, runId: null, consoleId: null, name: 'Planner', cwd: '/old' };
const presentation: any = { id: 'pres-1', revision: 1, mode: 'proxy', role: 'agent', target, proxy: 'proxy-1', slot: { space: 's1', tab: 'tab-1', pane: 'pane-1' }, visibility: 'visible', launch: 'acknowledged', closeOperationId: null, conversion: null };
const proxyLabels: any = { 'spider.kind': 'pane-proxy', 'spider.pane-id': 'pres-1', 'spider.target-core': 'core-remote', 'spider.target-terminal': 't7' };
const header: any = { address: 'proxy-1', programIsAgent: false, nativeTitle: 'Node attach', nativeStatus: null, nativeCwd: '/mac/wrong', labels: proxyLabels };
const facts = (status = 'working', patch: any = {}) => ({ terminal: { address: 'core-remote/t7', labels: { 'spider.session': 'session-1' } }, createdMs: 42, title: 'π - Planner - project', app: 'pi', status, currentCwd: '/home/example/work', identityLabels: { 'spider.session': 'session-1' }, ...patch });
const keyed = (row: any) => ({ 'core-remote/t7': row });

type RenderOptions = { p?: any; labels?: any; otherTerminals?: any[]; presentations?: any[]; targetFacts?: any; bottom?: boolean; hover?: boolean;
  openOverlay?: (spec: any) => void; feedback?: Map<string, unknown> };
function makeHeader(version: SpacesAVersion, options: RenderOptions = {}) {
  const m = machine();
  const patches = JSON.parse(readFileSync(new URL('../../assets/look/cross-machine-patches.json', import.meta.url), 'utf8'));
  const source = replaySpacesBRecipe(version, loadSpacesAFiles(version), patches.versions[version]).pane!['main.js']!;
  const p = { pane: 'pane-1', tab: 'tab-1', terminal: 'proxy-1', title: 'Node attach', cwd: '/mac/wrong', status: null, program: { name: 'node', icon: 'node.svg' }, focused: true, ...options.p };
  const labels = options.labels ?? proxyLabels;
  const host: any = { panes: () => [p], props: () => ({ pane: 'pane-1', localMachineName: 'desk-fixture' }), terminals: () => [{ address: p.terminal, labels }, ...(options.otherTerminals ?? [])], theme: () => ({ ...colors, ansi2: '#aaddff', ansi4: '#aaddff', ansi5: '#aaddff', ansi6: '#aaddff', ansi12: '#aaddff', ansi13: '#aaddff' }), home: () => '/not-home', run() {}, openOverlay: options.openOverlay, shared: (key: string) => options.feedback?.get(key), nextCommand: () => new Promise(() => {}),
    layout: () => ({ content: { tab: 'active', pane: { header: { position: options.bottom ? 'bottom' : 'top' } } } }) };
  const ports: any = { ...ui['gpui-kit'], ...ui['gpui-base'], ...host, herdrApi: host, cleanDisplayName, middlePath, identityPill, ...m, openPickerFromHost() {}, parkFocusedTerminal() {} };
  const code = source.replace(/^(?:(?:\/\* spider-look:[a-z0-9-]+ \*\/)\s*)*import .*;\s*$/gm, '').replace('export default class ', 'class ');
  const Pane = new Function('ports', `const {${Object.keys(ports).join(',')}}=ports;${code};return Pane;`)(ports);
  const pane = new Pane(); pane.init({}, cx); pane.hovered = !!options.hover;
  pane.machineSnapshot = { presentations: options.presentations ?? [presentation], targetFacts: options.targetFacts ?? keyed(facts()) };
  return () => pane.render(cx);
}
const render = (version: SpacesAVersion, options?: RenderOptions) => makeHeader(version, options)();
const pi = { key: 'pi', name: 'Pi', agent: true };
const namePill = (root: any, name: string) => flat(root).find(node => node.styles.tooltip?.[0] === name)?.styles;

test.each(['0.1.13', '0.1.16', '0.1.18'] as const)('%s keeps host labels local and accents each pi session on re-render', version => {
  const labels = { 'spider.session': 'planner-id', 'spider.session-accent': 'planner-id:#f2c063' };
  const local = makeHeader(version, { p: { terminal: 'planner', title: 'π - Planner - project', program: pi }, labels, presentations: [] });
  const second = makeHeader(version, { p: { terminal: 'writer', title: 'π - Writer - project', program: pi }, labels: {}, presentations: [] });
  const remote = render(version, { targetFacts: keyed(facts('working', { terminal: { address: 'core-remote/t7', labels: { 'spider.session': 'session-1', 'spider.session-accent': 'session-1:#86efac' } } })) });
  expect.soft(texts(byId(local(), 'spider-machine-pill'))).toEqual(['desk-fixture']);
  expect.soft(texts(byId(remote, 'spider-machine-pill'))).toEqual(['box-1.invalid']);
  expect.soft(namePill(local(), 'Planner')).toMatchObject({ bg: ['#f2c06333'], text_color: ['#f2c063'] });
  expect.soft(namePill(second(), 'Writer')).toMatchObject({ bg: ['#82aaff33'], text_color: [colors.foreground] });
  expect.soft(namePill(remote, 'Planner')).toMatchObject({ bg: ['#86efac33'], text_color: ['#86efac'] });
  labels['spider.session-accent'] = 'planner-id:#111111';
  expect.soft(namePill(local(), 'Planner')).toMatchObject({ bg: ['#11111133'], text_color: [colors.foreground] });
  expect.soft(namePill(second(), 'Writer')).toMatchObject({ bg: ['#82aaff33'] });
});

test.each(['0.1.13', '0.1.16', '0.1.18'] as const)('%s cleans native remote pane names and Pi titles', version => {
  const remote = { terminal: 'box-1.invalid/t7' };
  const shell = render(version, { p: { ...remote, title: 'Remote\u2028 shell\u2060' }, labels: {}, presentations: [] });
  expect.soft(texts(shell)).toContain('Remote  shell');
  const planner = render(version, { p: { ...remote, title: 'π - Plan\u2028ner - project', program: pi }, labels: {}, presentations: [] });
  expect.soft(namePill(planner, 'Plan ner')).toBeDefined();
});

test('a viewer uses the live parent session accent, not the viewer color or a reused owner terminal', () => {
  const ownerLabels = { 'spider.session-accent': 'parent-id:#f2c063' };
  const render = makeHeader('0.1.18', { p: { terminal: 'viewer', title: 'Review' }, presentations: [], labels: {
    'spider.kind': 'subagent-viewer', 'spider.display-name': 'Review', 'spider.parent-name': 'Writer',
    'spider.session': 'parent-id', 'spider.owner-terminal': 'owner', 'spider.owner-core': 'core-local',
  }, otherTerminals: [{ address: 'owner', labels: ownerLabels }] });
  expect.soft(namePill(render(), 'Started by Writer')).toMatchObject({ bg: ['#f2c06333'] });
  ownerLabels['spider.session-accent'] = 'parent-id:#86efac';
  expect.soft(namePill(render(), 'Started by Writer')).toMatchObject({ bg: ['#86efac33'] });
  ownerLabels['spider.session-accent'] = 'new-session:#f2c063';
  expect(namePill(render(), 'Started by Writer')).toMatchObject({ bg: ['#82aaff33'] });
});

test('a remote viewer does not borrow the accent of a local terminal with the same short ID', () => {
  const row = { ...presentation, role: 'subagent', target: { ...target, kind: 'subagent', runId: 'run-1' } };
  const source = facts('working', { app: 'node', terminal: { address: 'core-remote/t7', labels: {
    'spider.session': 'session-1', 'spider.kind': 'subagent-viewer', 'spider.display-name': 'Child',
    'spider.parent-name': 'Parent', 'spider.owner-terminal': 'owner', 'spider.owner-core': 'core-remote',
  } } });
  const root = render('0.1.18', { presentations: [row], targetFacts: keyed(source), otherTerminals: [
    { address: 'owner', labels: { 'spider.session-accent': 'session-1:#f2c063' } },
    { address: 'box-1.invalid/owner', labels: { 'spider.session-accent': 'session-1:#86efac' } },
  ] });
  expect(namePill(root, 'Started by Parent')).toMatchObject({ bg: ['#86efac33'] });
});

const sessionLabels = { 'spider.kind': 'session', 'spider.session': 'session-1' };

test.each(['0.1.13', '0.1.16', '0.1.18'] as const)('%s opens session controls for the clicked Mac agent', version => {
  const openOverlay = vi.fn();
  const root = render(version, { openOverlay, p: { terminal: 'local-t1', program: pi, focused: false }, labels: sessionLabels, presentations: [], targetFacts: {} });
  byId(root, 'spider-machine-pill').events.on_click?.({}, cx);
  expect(openOverlay).toHaveBeenCalledWith(expect.objectContaining({ mod: 'spider-agent-machine-menu', kind: 'popup', props: { pane: 'pane-1', terminal: 'local-t1', sessionId: 'session-1', labels: sessionLabels } }));
});

test('a native remote agent pane names its machine but cannot open controls for a Mac session', () => {
  const openOverlay = vi.fn();
  const root = render('0.1.18', { openOverlay, p: { terminal: 'box-1.invalid/t7', title: 'π - Builder - work', program: pi }, labels: sessionLabels, presentations: [], targetFacts: {} });
  const pill = byId(root, 'spider-machine-pill');
  expect(texts(pill)).toEqual(['box-1.invalid']);
  expect(namePill(root, 'Builder')).toBeDefined();
  expect(pill.events.on_click).toBeUndefined();
  expect(openOverlay).not.toHaveBeenCalled();
});

test('only a session or plain agent in a remote terminal takes its machine from the address', () => {
  const m = machine();
  const remote = (labels: any, patch: any = {}) => m.paneMachineFact({ ...header, address: 'box-1.invalid/t7', programIsAgent: true, labels, ...patch }, [], 'desk-fixture');
  expect(remote(sessionLabels)).toEqual({ label: 'box-1.invalid', known: true });
  expect(remote({})).toEqual({ label: 'box-1.invalid', known: true });
  expect(remote({}, { programIsAgent: false })).toBeNull();
  for (const kind of ['subagent-viewer', 'remote-console', 'remote-observer'])
    expect(remote({ 'spider.kind': kind })).toEqual({ label: 'Machine unavailable', known: false });
  expect(remote(sessionLabels, { address: 'box-1.invalid/nested/t7' })).toEqual({ label: 'Machine unavailable', known: false });
});

test('a proxy binding and its target facts do not prove the roaming home', () => {
  const openOverlay = vi.fn();
  const root = render('0.1.18', { openOverlay });
  const pill = byId(root, 'spider-machine-pill');
  expect(texts(pill)).toEqual(['box-1.invalid']);
  expect(pill.events.on_click).toBeUndefined();
  expect(openOverlay).not.toHaveBeenCalled();
});

test.each(['0.1.13', '0.1.16', '0.1.18'] as const)('%s shows proxy move progress and arrival with no controls', version => {
  const openOverlay = vi.fn(), feedback = new Map<string, unknown>();
  const draw = makeHeader(version, { openOverlay, feedback, labels: { ...proxyLabels, 'spider.session': 'other-session' } });
  const active = { kind: 'active', paneLabel: 'Copying · 12 s' };
  feedback.set('spider.move-displays', { 'session-1': active, 'other-session': { ...active, paneLabel: 'Wrong session' } });
  const checkPill = (label: string) => {
    const pill = byId(draw(), 'spider-machine-pill');
    expect.soft(texts(pill)).toEqual([label]);
    expect(pill.events.on_click).toBeUndefined();
    expect(pill.styles.hover).toBeUndefined();
    expect(pill.styles.cursor_pointer).toBeUndefined();
    return pill;
  };
  checkPill(active.paneLabel);
  feedback.set('spider.move-displays', { 'session-1': { kind: 'arrival', paneLabel: 'Now on build-box', arrivalMachine: 'build-box', arrivalEpoch: 2 } });
  expect.soft(checkPill('Moved to build-box').styles.tooltip).toEqual(['Moved to build-box. Reopen the session to connect.']);
  expect(openOverlay).not.toHaveBeenCalled();
});

test('shows the bound session refusal on a proxy and ignores an unverified binding', () => {
  const feedback = new Map<string, unknown>([['spider.agent-roam:session-1', {
    kind: 'refused', code: 'repo-unmapped', message: 'Repository is not mapped.', nextStep: 'Map it on build-box.',
  }]]);
  expect.soft(texts(byId(render('0.1.18', { feedback }), 'spider-agent-roam-notice'))).toEqual(['Repository is not mapped. Map it on build-box.']);
  const unverified = render('0.1.18', { feedback, labels: { ...proxyLabels, 'spider.pane-id': 'wrong', 'spider.session': 'session-1' } });
  expect(byId(unverified, 'spider-agent-roam-notice')).toBeUndefined();
  expect(byId(unverified, 'spider-machine-pill').events.on_click).toBeUndefined();
});

test.for(['0.1.13', '0.1.16', '0.1.18'] as const)('%s shows a fresh home label without changing the click target', (version, { onTestFinished }) => {
  const now = 100_000;
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
  onTestFinished(() => { clock.mockRestore(); });
  const openOverlay = vi.fn(), labels = { 'spider.kind': 'session', 'spider.session': 'session-1' };
  const feedback = new Map<string, unknown>([['spider.leftover-homes', { at: now - 15_000, byAddress: { 'local-t1': 'box-2.invalid' } }]]);
  const root = render(version, { p: { terminal: 'local-t1', program: pi }, labels, presentations: [], openOverlay, feedback });
  const pill = byId(root, 'spider-machine-pill');
  expect.soft(texts(pill)).toEqual(['box-2.invalid']);
  pill.events.on_click?.({}, cx);
  expect(openOverlay).toHaveBeenCalledWith(expect.objectContaining({ mod: 'spider-agent-machine-menu',
    props: { pane: 'pane-1', terminal: 'local-t1', sessionId: 'session-1', labels } }));
});

test('an unlabelled local agent shows its fresh home but still has no click action', ({ onTestFinished }) => {
  const now = 100_000;
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
  onTestFinished(() => { clock.mockRestore(); });
  const feedback = new Map<string, unknown>([['spider.leftover-homes', { at: now, byAddress: { 'local-t1': 'box-2.invalid' } }]]);
  const root = render('0.1.18', { p: { terminal: 'local-t1', app: 'codex', program: { name: 'shell', shell: true, agent: false } },
    labels: {}, presentations: [], openOverlay: vi.fn(), feedback });
  const pill = byId(root, 'spider-machine-pill');
  expect.soft(texts(pill)).toEqual(['box-2.invalid']);
  expect(pill.events.on_click).toBeUndefined();
});

test.for([
  ['no shared homes', undefined],
  ['a stale timestamp', { at: 84_999, byAddress: { 'local-t1': 'box-2.invalid' } }],
  ['a future timestamp', { at: 100_001, byAddress: { 'local-t1': 'box-2.invalid' } }],
  ['an empty machine name', { at: 100_000, byAddress: { 'local-t1': '' } }],
  ['a non-string machine name', { at: 100_000, byAddress: { 'local-t1': 42 } }],
] as const)('uses the native label for %s', ([_case, home], { onTestFinished }) => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(100_000);
  onTestFinished(() => { clock.mockRestore(); });
  const feedback = new Map<string, unknown>([['spider.leftover-homes', home]]);
  const root = render('0.1.18', { p: { terminal: 'local-t1', program: pi }, labels: {}, presentations: [], feedback });
  expect(texts(byId(root, 'spider-machine-pill'))).toEqual(['desk-fixture']);
});

test('a qualified terminal ignores the shared home hint', ({ onTestFinished }) => {
  const now = 100_000;
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
  onTestFinished(() => { clock.mockRestore(); });
  const address = 'box-1.invalid/t1';
  const feedback = new Map<string, unknown>([['spider.leftover-homes', { at: now, byAddress: { [address]: 'box-2.invalid' } }]]);
  const root = render('0.1.18', { p: { terminal: address, program: pi }, labels: {}, presentations: [], feedback });
  // Its own address names the machine; the hint for that address is never read.
  expect(texts(byId(root, 'spider-machine-pill'))).toEqual(['box-1.invalid']);
});

test('an active move and pending feedback both take precedence over a fresh home', ({ onTestFinished }) => {
  const now = 100_000;
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
  onTestFinished(() => { clock.mockRestore(); });
  const feedback = new Map<string, unknown>([
    ['spider.leftover-homes', { at: now, byAddress: { 'local-t1': 'box-2.invalid' } }],
    ['spider.move-displays', { 'session-1': { kind: 'active', paneLabel: 'Moving' } }],
    ['spider.agent-roam:session-1', { kind: 'pending', label: 'Waiting for move', expiresAt: now + 60_000 }],
  ]);
  const draw = makeHeader('0.1.18', { p: { terminal: 'local-t1', program: pi }, presentations: [], feedback,
    labels: { 'spider.kind': 'session', 'spider.session': 'session-1' }, openOverlay: vi.fn() });
  const active = byId(draw(), 'spider-machine-pill');
  expect(texts(active)).toEqual(['Moving']);
  expect(active.events.on_click).toBeUndefined();
  feedback.delete('spider.move-displays');
  const pending = byId(draw(), 'spider-machine-pill');
  expect(texts(pending)).toContain('Waiting for move');
  expect(pending.events.on_click).toBeUndefined();
  feedback.delete('spider.agent-roam:session-1');
  expect(texts(byId(draw(), 'spider-machine-pill'))).toEqual(['box-2.invalid']);
});

test('a plain shell proxy keeps its passive machine label', () => {
  const openOverlay = vi.fn();
  const row = { ...presentation, role: 'shell', target: { ...target, kind: 'terminal', sessionId: null } };
  const root = render('0.1.18', { presentations: [row], openOverlay, hover: true });
  const pill = byId(root, 'spider-machine-pill');
  expect(texts(pill)).toEqual(['box-1.invalid']);
  expect(pill.events.on_click).toBeUndefined();
  expect(openOverlay).not.toHaveBeenCalled();
});

test('the pane renders progress and then one refusal notice with a code tooltip', () => {
  const key = 'spider.agent-roam:session-1';
  const feedback = new Map<string, unknown>([[key, { kind: 'pending', label: 'Moving to build-box…', expiresAt: Date.now() + 60000 }]]);
  const openOverlay = vi.fn(), draw = makeHeader('0.1.18', {
    openOverlay, feedback, p: { terminal: 'local-t1', program: pi }, labels: sessionLabels, presentations: [], targetFacts: {},
  });
  const pill = byId(draw(), 'spider-machine-pill');
  expect(texts(pill)).toContain('Moving to build-box…');
  expect(pill.styles).toMatchObject({ px: [8], h: [18], rounded: [0], bg: ['#ffffff14'] });
  const progress = flat(pill).find(node => node.styles.frames);
  expect(progress?.styles).toMatchObject({
    frames: [ACTIVITY_FRAMES.nerd.working, 1000 / 14], font_family: ['CaskaydiaCove Nerd Font'],
  });
  expect(pill.events.on_click).toBeUndefined();
  feedback.set(key, { kind: 'refused', code: 'repo-unmapped', message: 'Repository is not mapped.', nextStep: 'Map it on build-box.' });
  const root = draw(), notice = byId(root, 'spider-agent-roam-notice');
  expect(texts(notice)).toEqual(['Repository is not mapped. Map it on build-box.']);
  expect(notice.styles).toMatchObject({ px: [8], py: [2], rounded: [0], bg: ['#ffffff14'], text_color: [colors.blocked] });
  expect(notice.styles.tooltip[0]).toContain('repo-unmapped');
  expect(flat(root).filter(node => node.styles.id?.[0] === 'spider-agent-roam-notice')).toHaveLength(1);
});

test('a working proxy for another program keeps its spinner', () => {
  const root = render('0.1.18', { targetFacts: keyed(facts('working', { app: 'codex', title: 'Assistant' })) });
  expect(flat(root).some(node => node.styles.frames?.[0]?.[0] === ACTIVITY_FRAMES.nerd.working[0])).toBe(true);
});

test('0.1.16 pane header is filled only while focused', () => {
  expect(render('0.1.16', { p: { focused: true } }).styles.bg).toEqual(['#ffffff14']);
  expect(render('0.1.16', { p: { focused: false } }).styles.bg).toEqual(['#00000000']);
});

test.each([true, false])('0.1.18 pane leaves the header fill transparent with focused=%s', focused => {
  expect(render('0.1.18', { p: { focused } }).styles.bg).toEqual(['#00000000']);
});

test('0.1.18 pane keeps the coloured session pill and separate machine label', () => {
  const root = render('0.1.18');
  expect(texts(root).slice(0, 3)).toEqual(['Planner', 'box-1.invalid', '/home/example/work']);
  const name = flat(root).find(node => node.styles.tooltip?.[0] === 'Planner');
  expect(name?.styles).toMatchObject({ px: [8], rounded: [0], bg: ['#82aaff33'], text_color: [colors.foreground] });
});

test('local agent has the hostname after its name pill', () => {
  const localHeader = { ...header, address: 'local-t1', programIsAgent: true, nativeTitle: 'π - Planner - project', nativeStatus: 'working', nativeCwd: '/home/example/work', labels: {} };
  expect(machine().paneMachineFact(localHeader, [], 'desk-fixture')).toEqual({ label: 'desk-fixture', known: true });
  expect(machine().resolvePaneHeaderFacts(localHeader, [], {})).toMatchObject({ name: localHeader.nativeTitle, status: 'working', cwd: '/home/example/work' });
  for (const version of ['0.1.13', '0.1.16'] as const) {
    const root = render(version, { p: { terminal: 'local-t1', title: localHeader.nativeTitle, cwd: localHeader.nativeCwd, status: 'working', program: { key: 'pi', name: 'pi', agent: true } }, labels: {}, presentations: [], targetFacts: {} });
    expect(texts(root).slice(0, 3)).toEqual(['Planner', 'desk-fixture', '/home/example/work']);
  }
});

test('a local reported agent gets a pill even when detected as a shell', () => {
  for (const version of ['0.1.13', '0.1.16'] as const) {
    const root = render(version, { p: { terminal: 'local-t1', app: 'codex', title: 'Assistant', cwd: '/home/example/work', status: 'working', program: { name: 'shell', shell: true, agent: false } }, labels: {}, presentations: [], targetFacts: {} });
    expect(texts(root)).toContain('desk-fixture');
  }
});

test('shell detected proxy uses remote metadata', () => {
  const m = machine(); const resolved = m.resolvePaneHeaderFacts(header, [presentation], keyed(facts()));
  expect(resolved).toEqual({ name: 'Planner', status: 'working', cwd: '/home/example/work', machine: { label: 'box-1.invalid', known: true } });
  const pill = m.renderMachinePill(resolved.machine, colors, 'JetBrains Mono');
  expect(texts(pill)).toEqual(['box-1.invalid']);
  expect(pill.styles.bg).toEqual(['#ffffff14']);
  expect(pill.styles.tooltip).toEqual(['box-1.invalid']);
});

test.each(['subagent', 'console'])('viewer and console name their actual execution machine: %s', role => {
  const row = { ...presentation, role }; const m = machine();
  expect(m.paneMachineFact(header, [row])).toEqual({ label: 'box-1.invalid', known: true });
  expect(m.paneMachineFact({ ...header, address: 'local', labels: { 'spider.kind': role === 'subagent' ? 'subagent-viewer' : 'remote-console' } }, [], 'desk-fixture')).toEqual({ label: 'desk-fixture', known: true });
});

test('missing proxy metadata never says local', () => {
  const m = machine();
  for (const labels of [proxyLabels, { 'spider.kind': 'pane-proxy' }, { ...proxyLabels, 'spider.target-core': 'core-other' }]) {
    const result = m.resolvePaneHeaderFacts({ ...header, labels }, [], {});
    expect(result.machine).toEqual({ label: 'Machine unavailable', known: false });
    expect(result.cwd).toBeNull();
    expect(result.status).toBeNull();
  }
  expect(m.paneMachineFact({ ...header, labels: { ...proxyLabels, 'spider.target-terminal': 'other' } }, [presentation])).toEqual({ label: 'Machine unavailable', known: false });
  expect(m.paneMachineFact({ ...header, address: 'local', labels: {}, programIsAgent: false }, [])).toBeNull();
  expect(m.paneMachineFact({ ...header, address: 'box-1.invalid/t7', labels: { 'spider.kind': 'remote-console' } }, [], 'desk-fixture')).toEqual({ label: 'Machine unavailable', known: false });
  const missingAlias = { ...presentation, target: { ...target, alias: null } };
  expect(m.paneMachineFact(header, [missingAlias])).toEqual({ label: 'Machine unavailable', known: false });
  const mismatchedNative = { ...presentation, mode: 'native', target: { ...target, address: 'local-t1' } };
  expect(m.paneMachineFact({ ...header, address: 'local-t1', programIsAgent: true, labels: {} }, [mismatchedNative])).toEqual({ label: 'Machine unavailable', known: false });
});

test('restarted or mislabeled target facts cannot replace the bound header', () => {
  const m = machine();
  for (const bad of [facts('error', { createdMs: 43 }), facts('error', { identityLabels: {} }), facts('error', { terminal: { address: 'core-other/t7', labels: { 'spider.session': 'session-1' } } })]) {
    const resolved = m.resolvePaneHeaderFacts(header, [presentation], keyed(bad));
    expect(resolved.cwd).toBeNull(); expect(resolved.status).toBeNull();
    expect(resolved.name).not.toBe('Node attach');
  }
  expect(m.resolvePaneHeaderFacts(header, [presentation], { 'core-other/t7': facts() }).status).toBeNull();
});

test.each(['working', 'blocked', 'error', 'done'])('remote proxy header uses target name status and foreground cwd: %s', status => {
  for (const version of ['0.1.13', '0.1.16'] as const) for (const bottom of [false, true]) {
    const root = render(version, { targetFacts: keyed(facts(status)), bottom, hover: true });
    const visible = texts(root);
    expect(visible.slice(0, 3)).toEqual(['Planner', 'box-1.invalid', '/home/example/work']);
    expect(visible).not.toContain('Node attach'); expect(visible).not.toContain('/mac/wrong');
    if (status === 'blocked') expect(visible).toContain('Needs you');
    if (status === 'error') expect(visible).toContain('Error');
    if (status === 'working') expect(flat(root).some(node => JSON.stringify(node.styles.frames) === JSON.stringify([ACTIVITY_FRAMES.nerd.working, 1000 / 14]))).toBe(false);
    if (status === 'done') expect(flat(root).some(node => node.styles.bg?.[0] === colors.done)).toBe(true);
    expect(byId(root, 'ph-x-pane-1')).toBeDefined();
  }
});

test('unnamed native agents preserve their native name and status', () => {
  for (const version of ['0.1.13', '0.1.16'] as const) {
    const root = render(version, { p: { terminal: 'local-t1', title: 'π - project', cwd: '/home/example/work', status: 'blocked', program: { key: 'pi', name: 'pi', agent: true } }, labels: {}, presentations: [], targetFacts: {} });
    expect(texts(root).slice(0, 3)).toEqual(['pi', 'desk-fixture', '/home/example/work']);
    expect(texts(root)).toContain('Needs you');
  }
});

test('missing proxy metadata renders unavailable without the local proxy cwd', () => {
  for (const version of ['0.1.13', '0.1.16'] as const) {
    const root = render(version, { presentations: [], targetFacts: {} });
    expect(texts(root)).toContain('Machine unavailable');
    expect(texts(root)).not.toContain('desk-fixture');
    expect(texts(root)).not.toContain('/mac/wrong');
  }
});

test.each([
  ['verified current cwd', '/run/live-project', '/checkout/old-project', 42, 'live-project'],
  ['target cwd when the current cwd is missing', null, '/checkout/old-project', 42, 'old-project'],
  ['target cwd when the current cwd is stale', '/run/reused-terminal', '/checkout/old-project', 43, 'old-project'],
  ['generic name without a cwd', null, null, 42, 'Agent'],
] as const)('an unnamed agent proxy uses the %s', (_source, currentCwd, cwd, createdMs, name) => {
  const row = { ...presentation, target: { ...target, name: null, cwd } };
  const root = render('0.1.18', { presentations: [row], targetFacts: keyed(facts('working', { title: '', currentCwd, createdMs })) });
  expect(namePill(root, name)).toBeDefined();
});

test.each(['/home/example/project', 'C:\\work\\project', '\\\\server\\share\\project', '/', '/home/project/', '/home/project\\notes', '/home/π - work - test'])(
  'an unnamed proxy uses the shared folder naming rule for %s', cwd => {
    const row = { ...presentation, target: { ...target, name: null, cwd } };
    const { name } = machine().resolvePaneHeaderFacts(header, [row], {});
    expect(name).toBe(agentDisplayName(null, null, cwd));
  },
);

test('an unnamed shell proxy uses Terminal even with a cwd', () => {
  const row = { ...presentation, role: 'shell', target: { ...target, kind: 'terminal', sessionId: null, name: null } };
  const root = render('0.1.18', { presentations: [row], targetFacts: keyed(facts('working', { title: '' })) });
  expect(texts(root)).toContain('Terminal');
});

test('new remote agents without a registered session keep an agent machine pill', () => {
  const identityLabels = { 'spider.pane-operation': 'op-new' };
  const row = { ...presentation, role: 'agent', target: { ...target, kind: 'terminal', sessionId: null, generation: null, identityLabels } };
  const source = facts('working', { identityLabels, terminal: { address: 'core-remote/t7', labels: identityLabels } });
  expect(row.target.identityLabels).not.toHaveProperty('spider.session');
  const projected = machine().resolvePaneHeaderFacts(header, [row], keyed(source));
  expect(projected.machine).toEqual({ label: 'box-1.invalid', known: true });
  expect(projected.name).toBe('Planner');
  for (const version of ['0.1.13', '0.1.16'] as const) {
    const root = render(version, { presentations: [row], targetFacts: keyed(source) });
    expect(texts(root).slice(0, 3)).toEqual(['Planner', 'box-1.invalid', '/home/example/work']);
  }
});

test('remote console header names the console execution machine', () => {
  const row = { ...presentation, role: 'console', target: { ...target, kind: 'console', consoleId: 'console-1' } };
  const source = facts('done', { title: 'Console', identityLabels: { 'spider.session': 'session-1', 'spider.kind': 'remote-console', 'spider.display-name': 'Console' } });
  for (const version of ['0.1.13', '0.1.16'] as const) {
    const root = render(version, { presentations: [row], targetFacts: keyed(source) });
    expect(texts(root).slice(0, 3)).toEqual(['Console', 'box-1.invalid', '/home/example/work']);
  }
});

test('long escaped names and parent pills retain order with shrinkable machine text', () => {
  const row = { ...presentation, role: 'subagent', target: { ...target, kind: 'subagent', runId: 'run-1' } };
  const source = facts('working', { title: 'Worker', identityLabels: { 'spider.session': 'session-1', 'spider.kind': 'subagent-viewer', 'spider.display-name': 'Child <&> long', 'spider.parent-name': 'Parent long' }, terminal: { address: 'core-remote/t7', labels: { 'spider.session': 'session-1' } } });
  for (const version of ['0.1.13', '0.1.16'] as const) {
    const root = render(version, { presentations: [row], targetFacts: keyed(source), hover: true });
    expect(texts(root).slice(0, 3)).toEqual(['Child <&> long', 'box-1.invalid', 'Parent long']);
    const pill = flat(root).find(node => texts(node).length === 1 && texts(node)[0] === 'box-1.invalid');
    expect(pill.styles.flex_shrink_1).toBeDefined();
    expect(byId(root, 'ph-x-pane-1')).toBeDefined();
  }
});

test('long escaped session names remain text and shrink without losing controls', () => {
  const name = 'Planner<&>'.repeat(40);
  for (const version of ['0.1.13', '0.1.16'] as const) {
    const root = render(version, { p: { terminal: 'local-t1', title: `π - ${name} - project`, program: { key: 'pi', name: 'pi', agent: true } }, labels: {}, presentations: [], targetFacts: {}, hover: true });
    expect(texts(root).slice(0, 2)).toEqual([name, 'desk-fixture']);
    const pill = flat(root).find(node => node.styles?.tooltip?.[0] === name);
    expect(pill.styles.max_w).toEqual([220]); expect(pill.styles.flex_shrink_1).toBeDefined();
    expect(byId(root, 'ph-x-pane-1')).toBeDefined();
  }
});

test('projection refresh uses a bounded snapshot and retains last verified data on failure', async () => {
  const m = machine(); const jobs: Promise<any>[] = []; let tick: Function | undefined; let failures = false;
  const host: any = { checking: () => false, appHome: () => '/fixture/app', readTextFile: async () => JSON.stringify({ version: 1, nodePath: '/fixture/node', cliPath: '/fixture/cli.mjs' }),
    exec: vi.fn(async (_node: string, args: string[], options: any) => { expect(options.timeout).toBe(5000); const req = JSON.parse(args.at(-1)!); expect(req.op).toBe('snapshot');
      if (failures) throw new Error('offline'); return { code: 0, stdout: JSON.stringify({ version: 1, kind: 'snapshot', presentations: [presentation], targetFacts: keyed(facts()) }) }; }) };
  const context: any = { notify: vi.fn(), spawn(fn: Function) { const job = Promise.resolve().then(() => fn(context)); jobs.push(job); return job; }, timer: { every(_ms: number, fn: Function) { tick = fn; return { cancel: vi.fn() }; } } };
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    const view: any = {}; m.initPaneHeaderProjection(view, context, host); await jobs[0];
    expect(view.machineSnapshot.presentations[0].id).toBe('pres-1');
    vi.setSystemTime(Date.now() + 60_000);
    failures = true; tick!(context); await jobs.at(-1);
    expect(host.exec).toHaveBeenCalledTimes(2);
    expect(view.machineSnapshot.presentations[0].id).toBe('pres-1');
    failures = false; view.machineSnapshot = null;
    vi.setSystemTime(Date.now() + 60_000);
    tick!(context); await jobs.at(-1);
    expect(host.exec).toHaveBeenCalledTimes(3);
    expect(view.machineSnapshot.presentations[0].id).toBe('pres-1');
    m.closePaneHeaderProjection(view);
  } finally { vi.useRealTimers(); }
});

const snapshotHost = () => ({ checking: () => false, appHome: () => '/fixture/app',
  readTextFile: async () => JSON.stringify({ version: 1, nodePath: '/fixture/node', cliPath: '/fixture/cli.mjs' }),
  exec: vi.fn(async () => ({ code: 0, stdout: JSON.stringify({ version: 1, kind: 'snapshot', presentations: [presentation], targetFacts: keyed(facts()) }) })) });
const snapshotContext = (jobs: Promise<any>[], ticks: Function[]) => {
  const context: any = { notify: vi.fn(), spawn(fn: Function) { const job = Promise.resolve().then(() => fn(context)); jobs.push(job); return job; },
    timer: { every(_ms: number, fn: Function) { ticks.push(fn); return { cancel: vi.fn() }; } } };
  return context;
};

test('pane headers share one snapshot process instead of starting one each', async () => {
  const m = machine(); const jobs: Promise<any>[] = []; const host: any = snapshotHost(); const context = snapshotContext(jobs, []);
  const views: any[] = [{}, {}, {}];
  for (const view of views) m.initPaneHeaderProjection(view, context, host);
  await Promise.all(jobs);
  expect(host.exec).toHaveBeenCalledTimes(1);
  expect(JSON.parse(host.exec.mock.calls[0][1].at(-1))).toEqual({
    version: 1, op: 'snapshot', operationId: expect.any(String),
  });
  for (const view of views) expect(view.machineSnapshot.presentations[0].id).toBe('pres-1');
  for (const view of views) m.closePaneHeaderProjection(view);
});

test('a header refresh reuses a recent shared snapshot and asks again once it is stale', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    const m = machine(); const jobs: Promise<any>[] = []; const ticks: Function[] = []; const host: any = snapshotHost(); const context = snapshotContext(jobs, ticks);
    const first: any = {}, second: any = {};
    m.initPaneHeaderProjection(first, context, host); m.initPaneHeaderProjection(second, context, host);
    await Promise.all(jobs);
    expect(host.exec).toHaveBeenCalledTimes(1);
    vi.setSystemTime(Date.now() + 1000);
    for (const tick of ticks) tick(context);
    await Promise.all(jobs);
    expect(host.exec).toHaveBeenCalledTimes(1);
    vi.setSystemTime(Date.now() + 10_000);
    for (const tick of ticks) tick(context);
    await Promise.all(jobs);
    expect(host.exec).toHaveBeenCalledTimes(2);
    expect(second.machineSnapshot.presentations[0].id).toBe('pres-1');
  } finally { vi.useRealTimers(); }
});

test('a header snapshot is not reused after the clock steps backwards', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    const m = machine(); const jobs: Promise<any>[] = []; const ticks: Function[] = []; const host: any = snapshotHost(); const context = snapshotContext(jobs, ticks);
    const view: any = {}; m.initPaneHeaderProjection(view, context, host);
    await Promise.all(jobs);
    expect(host.exec).toHaveBeenCalledTimes(1);
    vi.setSystemTime(Date.now() - 60_000);
    for (const tick of ticks) tick(context);
    await Promise.all(jobs);
    expect(host.exec).toHaveBeenCalledTimes(2);
    m.closePaneHeaderProjection(view);
  } finally { vi.useRealTimers(); }
});
