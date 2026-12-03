// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, onTestFinished, test, vi } from 'vitest';
import { bindSession, migrate, openDb } from '@spider/db-core';
import { main as roamMain } from '../../../roam/src/cli';
import { writeEnabledConfig } from '../../../roam/src/__tests__/fixtures/enabled-config';
import { createUiModules, initView, strictInit } from './strict-mod-api.mjs';
import { cleanDisplayName } from '../../assets/shared/feed.js';
import { planPaneModFiles } from '../setup/pane-assets.js';

const assetsRoot = new URL('../../assets/', import.meta.url).pathname;
const config = { version: 1, nodePath: '/release/node', roamCliPath: '/fixture/roam-cli.mjs', fonts: { label: 'CaskaydiaCove Nerd Font' } };
const hub = 'laptop-id', box = 'build-box-id', sessionId = 'session-1', macSelector = 'mac';
const labels = { 'spider.kind': 'session', 'spider.session': sessionId };
const capture = { pane: 'clicked-pane', terminal: 'clicked-terminal', sessionId, labels };
const home = (machineId = hub, homeState = 'running', status: string | null = null, homeEpoch = 5) => ({ sessionId, machineId, homeState, status, homeEpoch, reason: null, observedAt: null });
const success = (state: string, epoch = 5) => ({ ...home(box, state, state, epoch), code: 0, outcome: 'complete', operationId: 'operation-1' });
const moved = { ok: true, value: { home: { sessionId, machineId: box, state: 'running', epoch: 6 }, terminal: 'core:terminal', moveId: 'move-1' } };
const refusal = { ok: false, refusal: { code: 'repo-unmapped', message: 'Repository is not mapped.', nextStep: 'Map it on build-box.' } };
const result = (code: number, reply: unknown) => ({ code, stdout: JSON.stringify(reply), stderr: '' });
const flat = (root: any): any[] => root && typeof root === 'object' ? [root, ...(root.items ?? []).flatMap(flat)] : [];
const text = (root: any): string[] => typeof root === 'string' ? [root] : root && typeof root === 'object' ? (root.items ?? []).flatMap(text) : [];
const byId = (root: any, id: string) => flat(root).find(node => node.styles?.id?.[0] === id);
const source = (path: string) => readFileSync(`${assetsRoot}/${path}`, 'utf8').replace(/^import .*;\s*$/gm, '').replace(/export (default )?/g, '');

function adapterModule() {
  return new Function('cleanDisplayName', `${source('agent-machine/roam-actions.js')}; return { createAgentRoamActions, AGENT_ROAM_ACTION_TIMEOUT_MS };`)(cleanDisplayName);
}
function fixture(options: { projected?: ReturnType<typeof home>; enabled?: boolean; response?: Promise<ReturnType<typeof result>>; checking?: boolean; statusReply?: unknown } = {}) {
  const ui = createUiModules();
  const state = { projected: options.projected ?? home(), enabled: options.enabled ?? true,
    pane: { ...capture } as typeof capture | null, labels: { ...labels } as Record<string, string>, response: options.response };
  const shared = new Map<string, unknown>();
  const calls: string[][] = [], closed: string[] = [];
  const host = { props: () => ({ ...capture, overlay: 'agent-menu' }), appHome: () => '/fixture/app', checking: () => options.checking ?? false,
    panes: () => [{ pane: 'focused-pane', terminal: 'other', focused: true }, ...(state.pane ? [state.pane] : [])], terminals: () => [{ address: capture.terminal, labels: state.labels }],
    readTextFile: async () => JSON.stringify(config), shared: (key: string) => shared.get(key), setShared: (key: string, value: unknown) => { shared.set(key, value); },
    theme: () => ({ foreground: '#eeeeee', muted: '#aaaaaa', hover: '#ffffff12', selected: '#ffffff14', popover: '#161618', working: '#eeeeee', blocked: '#f2c063', border: '#555555' }),
    closeOverlay: (overlay: string) => closed.push(overlay),
    exec: async (node: string, args: string[], opts: { on: null; timeout: number }) => {
      expect(node).toBe(config.nodePath); expect(opts.on).toBeNull();
      calls.push(args);
      if (args[2] === 'status' && options.statusReply) return result(0, options.statusReply);
      if (args[2] === 'status') return result(0, { enabled: state.enabled, role: 'hub', hubMachineId: hub, cached: true, available: true, complete: true,
        homes: [], peers: [{ machineId: box, alias: 'build-box' }], sessions: [state.projected] });
      return state.response ?? result(0, moved);
    },
  };
  const jobs: Promise<unknown>[] = [];
  const cx = { focus_handle: () => ({ focus() {} }), notify() {}, stop_propagation() {}, spawn(fn: Function) { const job = Promise.resolve().then(() => fn(cx)); jobs.push(job); return job; } };
  const uiPorts = { ...ui['gpui-kit'], ...ui['gpui-base'], herdr: host, ...adapterModule() };
  const machine = new Function('div', `${source('pane/machine.js')}; return { readAgentRoamFeedback, writeAgentRoamFeedback, renderAgentRoamNotice };`)(uiPorts.div);
  const ports = { ...uiPorts, ...machine };
  const ctor = new Function('ports', `const { ${Object.keys(ports).join(', ')} } = ports; ${source('agent-machine/main.js')}; return AgentMachineMenu;`)(ports);
  const mount = () => initView(strictInit(new ctor()), cx);
  return { mount, calls, state, shared, jobs, closed, cx, mutationCalls: () => calls.filter(args => args[2] !== 'status') };
}

async function readyMenu(options?: Parameters<typeof fixture>[0]) {
  const h = fixture(options), view: any = h.mount();
  await h.jobs[0];
  const draw = () => view.render();
  const click = (id: string) => byId(draw(), `agent-roam-${id}`).events.on_click({}, h.cx);
  return { ...h, draw, click };
}

test('setup stages the popup and absolute local CLI configuration with the existing picker', async () => {
  const files = await planPaneModFiles({ assetsRoot, appHome: '/fixture/agent-machine-test', nodePath: config.nodePath, cliPath: '/fixture/herdr-cli.mjs',
    roamCliPath: config.roamCliPath, modIds: ['spider-machine-picker', 'spider-agent-machine-menu'], fonts: config.fonts });
  const installed = files.filter(({ path }) => path.includes('/spider-agent-machine-menu/'));
  expect(installed.map(({ path }) => path.split('/').at(-1)).sort()).toEqual(['config.json', 'feed.js', 'machine.js', 'main.js', 'mod.json', 'roam-actions.js']);
  expect(installed.find(({ path }) => path.endsWith('/shared/feed.js'))?.bytes.toString()).toBe(readFileSync(`${assetsRoot}/shared/feed.js`, 'utf8'));
  const settings = installed.find(({ path }) => path.endsWith('/config.json'))!;
  expect(settings.mode).toBe(0o600);
  expect(JSON.parse(settings.bytes.toString())).toEqual(config);
});

test('cleans remote names and refusal text without changing action IDs', async () => {
  const alias = '  build\u202e.invalid  ';
  const reply = result(1, { ok: false, refusal: { code: 'repo-unmapped', message: '  Map\u2028repository.  ', nextStep: 'Run\u2060 setup.' } });
  const actions = adapterModule().createAgentRoamActions(config, async (_node: string, args: string[]) => {
    if (args[2] === 'status') return result(0, { enabled: true, role: 'hub', available: true, hubMachineId: hub,
      peers: [{ machineId: box, alias }], sessions: [home(box)] });
    expect(args).toEqual([config.roamCliPath, 'roam', 'relocate', sessionId, box, '--json']);
    return reply;
  });
  expect.soft(await actions.status(sessionId)).toMatchObject({ kind: 'ready', home: { id: box, selector: box, label: 'build.invalid' } });
  expect.soft(await actions.run(sessionId, { kind: 'move', machine: box })).toEqual({ kind: 'refused', code: 'repo-unmapped', message: 'Map repository.', nextStep: 'Run setup.' });
});

test('keeps a space where refusal text breaks a line', async () => {
  const reply = result(1, { ok: false, refusal: { code: 'repo-unmapped', message: 'Repository is not mapped.\nTry again.', nextStep: 'Map it\r\n\ton build-box.\u0007' } });
  const actions = adapterModule().createAgentRoamActions(config, async (_node: string, args: string[]) => {
    if (args[2] === 'status') return result(0, { enabled: true, role: 'hub', available: true, hubMachineId: hub,
      peers: [{ machineId: box, alias: 'build-box.invalid' }], sessions: [home(box)] });
    return reply;
  });
  expect(await actions.run(sessionId, { kind: 'move', machine: box })).toEqual({ kind: 'refused', code: 'repo-unmapped',
    message: 'Repository is not mapped. Try again.', nextStep: 'Map it on build-box.' });
});

test.each([
  [home(), true, ['This computer', 'Current home', 'Move agent to build-box', 'Stop', 'Stop now']],
  [home(box), true, ['build-box', 'Current home', 'Move agent to This computer', 'Stop', 'Stop now']],
  [home(box, 'stopped', 'stopped'), true, ['build-box', 'Current home', 'Move agent to This computer', 'Start']],
  [home(hub, 'stopped', 'stopped'), true, ['This computer', 'Current home', 'Move agent to build-box']],
  [home(box, 'stopped', 'stop-pending'), true, ['build-box', 'Current home', 'Session state is not settled']],
  [home(), false, ['Roaming is disabled']],
] as const)('shows controls for a %j session with roaming enabled=%s', async (projected, enabled, expected) => {
  const h = await readyMenu({ projected, enabled });
  expect(text(h.draw())).toEqual([...expected]);
  expect(h.mutationCalls()).toEqual([]);
});

test('a fresh catalog session offers a move in the machine menu', async () => {
  const root = mkdtempSync(join(resolve('.spider/scratch'), 'fresh-menu-'));
  onTestFinished(() => { vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }); });
  vi.stubEnv('HOME', root); vi.stubEnv('SPIDER_GLOBAL_ROOT', root); vi.stubEnv('PATH', root);
  const macId = '00000000-0000-4000-8000-000000000001', boxId = '00000000-0000-4000-8000-000000000002';
  writeEnabledConfig(root, { peers: [{ machineId: boxId, alias: 'build-box', node: '/node', pi: '/pi', cli: '/cli', core: '/hc', globalRoot: '/data' }] });
  const global = openDb(join(root, 'spider.db')), project = openDb(join(root, 'project.db'));
  try {
    migrate(global, 'global', { machineId: macId, globalRoot: root });
    migrate(project, 'worktree', { machineId: macId, globalRoot: root });
    global.prepare('INSERT INTO projects(project_key,real_path,db_path,created_at,last_seen_at) VALUES (?,?,?,1,1)').run(root, root, project.raw.name);
    project.prepare('INSERT INTO sessions(id,started_at,origin_machine) VALUES (?,1,?)').run(sessionId, macId);
    bindSession(global, sessionId, root);
    const out: string[] = [], err: string[] = [];
    expect(await roamMain(['roam', 'status', sessionId, '--json'], { out: value => out.push(value), err: value => err.push(value) })).toBe(0);
    expect(err).toEqual([]);
    const h = await readyMenu({ statusReply: JSON.parse(out.join('')) });
    expect(text(h.draw())).toContain('Move agent to build-box');
    h.click(`move-${boxId}`); await Promise.all(h.jobs);
    expect(h.mutationCalls()).toEqual([[config.roamCliPath, 'roam', 'relocate', sessionId, boxId, '--json']]);
  } finally { project.close(); global.close(); }
});

test('native mod check never invokes the roam CLI', async () => {
  const h = await readyMenu({ checking: true });
  expect(h.calls).toEqual([]);
});

test('moving keeps one request in flight across two menus and publishes the confirmed home', async () => {
  let finish!: (r: ReturnType<typeof result>) => void;
  const response = new Promise<ReturnType<typeof result>>(resolve => { finish = resolve; });
  const h = await readyMenu({ response });
  const other: any = h.mount(); await h.jobs.at(-1);
  const button = byId(other.render(), `agent-roam-move-${box}`);
  const oldClick = button.events.on_click;
  h.click(`move-${box}`);
  await vi.waitFor(() => expect(h.mutationCalls()).toHaveLength(1));
  expect(text(other.render())).toContain('Moving to build-box…');
  expect(byId(other.render(), `agent-roam-move-${box}`).events.on_click).toBeUndefined();
  oldClick({}, h.cx);
  expect(h.mutationCalls()).toEqual([[config.roamCliPath, 'roam', 'relocate', sessionId, box, '--json']]);
  finish(result(0, moved)); await Promise.all(h.jobs);
  expect(h.shared.get(`spider.agent-roam:${sessionId}`)).toMatchObject({ kind: 'complete', machineId: box, label: 'build-box', epoch: 6 });
  expect(h.closed).toContain('agent-menu');
});

test('a confirmed box Stop leaves Start in the open menu even if Herdr removes the finished pane', async () => {
  let finish!: (r: ReturnType<typeof result>) => void;
  const h = await readyMenu({ projected: home(box), response: new Promise(resolve => { finish = resolve; }) });
  h.click('stop');
  await vi.waitFor(() => expect(h.mutationCalls()).toHaveLength(1));
  h.state.pane = null;
  h.state.projected = home(box, 'stopped', 'stopped', 6);
  finish(result(0, success('stopped', 6))); await Promise.all(h.jobs);
  expect(h.closed).toEqual([]);
  expect(text(h.draw())).toContain('Start');
  expect(text(h.draw())).not.toContain('Move agent to This computer');
  h.state.response = Promise.resolve(result(0, success('running', 7)));
  h.click('start'); await Promise.all(h.jobs);
  expect(h.mutationCalls().at(-1)).toEqual([config.roamCliPath, 'roam', 'start', sessionId, '--json']);
  expect(h.closed).toEqual(['agent-menu']);
});

test('refuses to act after the clicked pane changes session', async () => {
  const h = await readyMenu();
  h.state.labels['spider.session'] = 'another-session';
  h.click('stop'); await Promise.all(h.jobs);
  expect(h.mutationCalls()).toEqual([]);
  expect(text(h.draw())).toContain('The agent pane changed.');
});

test('a lost or pending reply never resubmits the action', async () => {
  const h = await readyMenu({ response: Promise.resolve(result(3, { code: 3, reason: 'outcome-unknown' })) });
  h.click('stop'); await Promise.all(h.jobs);
  expect(text(h.draw())).toContain('Outcome unknown, run `spider roam doctor`');
  expect(h.mutationCalls()).toEqual([[config.roamCliPath, 'roam', 'stop', sessionId, '--json']]);
  expect(byId(h.draw(), 'agent-roam-stop')?.events.on_click).toBeUndefined();
});

test.each([
  [{ kind: 'move', machine: macSelector }, result(0, { ...moved, value: { ...moved.value, home: { ...moved.value.home, machineId: hub } } }), ['relocate', sessionId, 'mac'], { kind: 'complete', machineId: hub, epoch: 6 }],
  [{ kind: 'stop', now: true }, result(0, success('stopped')), ['stop', sessionId, '--now'], { kind: 'complete', machineId: box, epoch: 5 }],
  [{ kind: 'start' }, result(0, success('running')), ['start', sessionId], { kind: 'complete', machineId: box, epoch: 5 }],
  [{ kind: 'move', machine: box }, result(1, refusal), ['relocate', sessionId, box], { kind: 'refused', ...refusal.refusal }],
  [{ kind: 'start' }, result(1, { ...success('stopped'), code: 1, outcome: 'refused', reason: 'hub-unavailable' }), ['start', sessionId], { kind: 'refused', code: 'hub-unavailable' }],
  [{ kind: 'stop', now: false }, result(2, { code: 2, reason: 'invalid-arguments' }), ['stop', sessionId], { kind: 'invalid' }],
  [{ kind: 'start' }, result(3, { code: 3, reason: 'outcome-unknown' }), ['start', sessionId], { kind: 'unknown' }],
  [{ kind: 'move', machine: box }, result(1, { ...refusal, refusal: { ...refusal.refusal, code: 'start-pending' } }), ['relocate', sessionId, box], { kind: 'unknown' }],
  [{ kind: 'stop', now: false }, result(0, { ...success('stopped'), sessionId: 'wrong-session' }), ['stop', sessionId], { kind: 'unknown' }],
] as const)('passes exact argv and interprets CLI response for %j', async (action, reply, args, expected) => {
  const exec = vi.fn(async () => reply), log = vi.fn();
  const adapter = adapterModule().createAgentRoamActions(config, exec, log);
  expect(await adapter.run(sessionId, action)).toMatchObject(expected);
  expect(exec).toHaveBeenCalledExactlyOnceWith(config.nodePath, [config.roamCliPath, 'roam', ...args, '--json'], expect.objectContaining({ on: null }));
  if (expected.kind === 'invalid') expect(log).toHaveBeenCalledOnce();
});

test('a rejected host exec is unknown and is not retried', async () => {
  const exec = vi.fn(async () => { throw new Error('lost host reply'); });
  const adapter = adapterModule().createAgentRoamActions(config, exec, () => {});
  expect(await adapter.run(sessionId, { kind: 'move', machine: box })).toEqual({ kind: 'unknown' });
  expect(exec).toHaveBeenCalledOnce();
});

test('the menu reads one session status instead of a status of every store', async () => {
  const h = await readyMenu();
  expect(h.calls.filter(args => args[2] === 'status')).toEqual([[config.roamCliPath, 'roam', 'status', sessionId, '--json']]);
});
