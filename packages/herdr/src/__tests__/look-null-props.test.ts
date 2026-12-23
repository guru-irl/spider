// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { expect, test } from 'vitest';
import { readFile } from 'node:fs/promises';
import { createUiModules, createHostModule, initView } from './strict-mod-api.mjs';
import * as localSpaces from '../../assets/spaces/local.js';
import * as sidebarApi from '../../assets/spaces/sidebar.js';
import * as look from '../../assets/shared/look.js';
import * as children from '../../assets/agents/children.js';
import * as groups from '../../assets/agents/grouping.js';
import * as connections from '../../assets/agents/connections.js';
import { italicName } from '../../assets/shared/italic.js';

async function source(mod: 'agents' | 'spaces') { return readFile(new URL(`../../assets/mods/spider-${mod}/main.js`, import.meta.url), 'utf8'); }
function texts(value: any): string[] {
  if (typeof value === 'string') return [value];
  return Array.isArray(value?.items) ? value.items.flatMap(texts) : [];
}
async function load(mod: 'agents' | 'spaces', supplied: null | undefined | Record<string, unknown>) {
  const tasks: Promise<unknown>[] = [], calls: unknown[] = [];
  const palette = { chrome: '#161618', foreground: '#ffffff', muted: '#aaaaaa', dim: '#888888', hover: '#ffffff14', background: '#161618', popover: '#161618f0', border: '#222222', unknown: '#aaaaaa' };
  const ports = {
    props: () => supplied, agents: () => [], terminals: () => [], panes: () => [], spaces: () => [], machines: () => [], focused: () => null,
    shared: () => null, setShared: () => {}, setAgentOrder: () => {}, theme: () => palette, settings: () => ({ zoom: 1 }), window: () => ({}), layout: () => ({ id: 'sidebar', size: { px: 268 } }),
    hc: async () => ({ code: 0, stdout: '{"machines":[]}', stderr: '' }),
    exec: async (...args: unknown[]) => { calls.push(args); throw new Error('Unexpected external execution'); },
    readTextFile: async () => { throw new Error('Unexpected file read'); }, watchFolder: async () => { throw new Error('Unexpected watcher'); },
    run: () => { throw new Error('Unexpected native action'); }, openOverlay: () => {}, closeOverlay: () => {},
  };
  const ui = createUiModules(), host = createHostModule(ports);
  const bindings = { ...ui['gpui-kit'], ...ui['gpui-base'], ...host, herdr: host, ...localSpaces, ...sidebarApi, ...look, ...children, ...groups, ...connections,
    ScrollHandle: { new: () => ({ scroll_to_item() {} }) }, italicName, SpiderItalicTextView: ui['gpui-base'].TextView, localStorage: { removeItem() {}, getItem: () => null, setItem() {} },
    nextCommand: async () => { throw new Error('fixture command stream closed'); },
    globalThis: { window: { sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} } } },
  };
  const code = (await source(mod)).replace(/^(?:\/\* spider-look:[a-z0-9-]+ \*\/)*import .*;\s*$/gm, '').replace('export default class ', 'class ').replaceAll('export function ', 'function ');
  const name = mod === 'agents' ? 'Agents' : 'Spaces';
  const View = new Function('ports', `const { ${Object.keys(bindings).join(', ')} } = ports; ${code}; return ${name};`)(bindings);
  const cx: any = { notify() {}, timer: { every() { return { cancel() {} }; }, after() { return { cancel() {} }; } }, spawn(fn: (cx: any) => unknown) { tasks.push(Promise.resolve().then(() => fn(cx))); } };
  const view = new View(); initView(view, cx); await Promise.all(tasks);
  return { text: texts(view.render(cx)), calls };

}

test.each([null, undefined, {}])('standalone agents props %j render a clear unconfigured state without external work', async props => {
  const rendered = await load('agents', props);
  expect(rendered.text).toContain('Agents unavailable');
  expect(rendered.text).toContain('Open a configured workspace or run doctor.');
  expect(rendered.calls).toEqual([]);
});
test('retired filter popup props without a contract render the unconfigured state', async () => {
  const rendered = await load('agents', { modId: 'glass-agents', filterMenu: 'machine', filterOptions: { machines: [], agents: [] } });
  expect(rendered.text).toContain('Agents unavailable');
  expect(rendered.text).not.toContain('All machines');
  expect(rendered.calls).toEqual([]);
});
test('native sort popup props without a root contract still render sorting choices', async () => {
  const rendered = await load('agents', { sortMenu: true });
  expect(rendered.text).toContain('Priority');
  expect(rendered.text).not.toContain('Agents unavailable');
});

test.each([null, undefined, {}])('standalone spaces props %j render the New space action in an empty workspace', async props => {
  const rendered = await load('spaces', props);
  expect(rendered.text).toEqual(['New space']);
  expect(rendered.calls).toEqual([]);
});
