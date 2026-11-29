// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import shippedPatches from '../../assets/look/patches.json' with { type: 'json' };
import emptyRunName from './fixtures/empty-run-name.json' with { type: 'json' };
import { applyLookPatches, type HerdrClones, type LookPatchSet } from '../look/patches.js';
import * as children from '../../assets/agents/children.js';
import { HerdrLabelContract } from '../contracts.js';
import { FEED_REFRESH_MS, middlePath, panelIpcArgv, parseSessionIpcReply, parseFeed } from '../../assets/shared/feed.js';
import * as look from '../../assets/shared/look.js';

// A recording stand-in for gpui elements: every call is kept with its arguments.
interface Node { calls: [string, unknown[]][]; children: unknown[]; svg?: string; id?: string; kind: 'div' | 'row' | 'column'; click?: (...args: unknown[]) => unknown }
const data = new WeakMap<object, Node>();
function element(svgPath?: string, kind: Node['kind'] = 'div', strictChildren = false): any {
  const node: Node = { calls: [], children: [], svg: svgPath, kind };
  // Herdr v0.1.13, gpui-shell engine/quickjs/mod.rs childId: null is not a child.
  const add = (value: unknown) => {
    if (strictChildren && !data.has(value as object) && !['string', 'number', 'boolean'].includes(typeof value)) {
      throw new TypeError('child(value) expects an element, a string, or an entity from cx.new(Class, props)');
    }
    node.children.push(value);
  };
  const proxy: any = new Proxy(node, { get(_o, key: string) {
    if (key === 'when') return (on: boolean, fn: (el: unknown) => unknown) => { if (on) fn(proxy); return proxy; };
    if (key === 'child') return (value: unknown) => { add(value); return proxy; };
    if (key === 'children') return (values: unknown[]) => { values.forEach(add); return proxy; };
    if (key === 'hover') return () => proxy;
    return (...args: unknown[]) => { node.calls.push([key, args]); if (key === 'id') node.id = args[0] as string; if (key === 'on_click') node.click = args[0] as Node['click']; return proxy; };
  } });
  data.set(proxy, node); return proxy;
}
const ui = { div: () => element(), h_flex: () => element(undefined, 'row'), v_flex: () => element(undefined, 'column'), image: () => element(), svg: (path: string) => element(path), Scrollbar: { vertical: () => element() } };
function all(root: unknown): Node[] {
  const node = data.get(root as object); if (!node) return [];
  return [node, ...node.children.flatMap(all)];
}
const call = (node: Node, name: string) => node.calls.find(([key]) => key === name)?.[1];
const texts = (root: unknown): string[] => all(root).flatMap(node => node.children.filter((c): c is string => typeof c === 'string'));

async function currentClones(): Promise<HerdrClones> {
  const root = process.env.SPIDER_HERDR_MOD_FIXTURE!;
  const result = {} as HerdrClones;
  for (const name of ['agents', 'spaces', 'pane', 'tabs', 'workspace-chrome'] as const) {
    result[name] = { name: `spider-${name}`, clonedFrom: { name, version: '0.1.12' }, files: { 'main.js': await readFile(join(root, name, 'main.js'), 'utf8'), 'mod.json': await readFile(join(root, name, 'mod.json'), 'utf8') } };
  }
  return result;
}
function loadView(source: string, supplied: Record<string, unknown>): any {
  const ports = { FEED_REFRESH_MS, middlePath, panelIpcArgv, parseSessionIpcReply, ...look, ...children, machines: () => [], View: class {}, ...ui, ...supplied };
  const code = source.replace(/^(?:\/\* spider-look:[a-z0-9-]+ \*\/)?import .*;\s*$/gm, '').replace('export default class ', 'class ').replaceAll('export function ', 'function ');
  const name = /class (\w+) extends View/.exec(code)![1];
  return new Function('ports', `const { ${Object.keys(ports).join(', ')} } = ports; ${code}; return ${name};`)(ports);
}
const palette = { chrome: '#101012', foreground: '#ececed', muted: '#b4b4b5', dim: '#969697', hover: '#262628', selected: '#29292a', raised: '#303031', input: '#242426', ansi1: '#ff5555', blocked: '#ffcb6b', working: '#ececed', idle: '#969697', done: '#969697', border: '#2f2f32' };
const configured = [{ name: 'alpha.invalid' }, { name: 'beta.invalid' }, { name: 'gamma.invalid' }, { name: 'delta.invalid' }];
const inventory = [{ name: 'alpha.invalid', state: 'connected' }, { name: 'beta.invalid', state: 'disconnected' }, { name: 'gamma.invalid', state: 'stopped' }];

describe('sidebar render recovery', () => {
  it.each([null, undefined, { key: 'custom', name: 'Custom', icon: null, tint: true, tile: null, color: null, shell: false, agent: true }])('keeps grouped agents renderable when program metadata becomes %j', async missing => {
    const patched = await applyLookPatches(await currentClones(), shippedPatches as LookPatchSet);
    const strictUi = {
      div: () => element(undefined, 'div', true), h_flex: () => element(undefined, 'row', true),
      v_flex: () => element(undefined, 'column', true), image: () => element(undefined, 'div', true),
      svg: (path: string) => element(path, 'div', true),
    };
    const known = { key: 'pi', name: 'Pi', agent: true };
    let program: unknown = known;
    const actions: unknown[] = [];
    const Agents = loadView(patched.agents.files['main.js'], { ...strictUi,
      props: () => ({ labelContract: HerdrLabelContract }), theme: () => palette,
      layout: () => ({ id: 'sidebar', size: { px: 268 } }),
      spaces: () => [{ id: 's1', name: 'Fixture', tabs: [{ id: 'tab1', name: 'Task', named: true }] }],
      agents: () => [{ address: 't1', pane: 'p1', space: 's1', space_name: 'Fixture', tab: 'tab1', status: 'working', seq: 1, program }],
      terminals: () => [], panes: () => [], focused: () => null,
      shared: (key: string) => key === 'agents.sort' ? 'grouped' : null,
      setShared() {}, setAgentOrder() {}, run: (...args: unknown[]) => actions.push(args),
      localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    });
    const cx = { notify() {}, timer: { every() {} } };
    const view = new Agents(); view.init({}, cx);
    for (const current of [known, missing, known]) {
      program = current;
      // A rejected child here makes Herdr cover the last valid tree with its error strip.
      const tree = view.render(cx);
      expect(texts(tree)).toEqual(expect.arrayContaining(['Agents', 'Fixture', 'Task']));
      const row = all(tree).find(node => node.id === 'ag-t1')!;
      row.click?.({}, cx);
      expect(all(tree).some(node => call(node, 'text_color')?.[0] === palette.blocked || call(node, 'bg')?.[0] === palette.blocked)).toBe(false);
    }
    expect(actions).toEqual(Array(3).fill(['pane.focus', { pane: 'p1' }]));
  });
});

describe('sidebar malformed-record isolation', () => {
  const valid = { address: 't1', pane: 'p1', space: 's1', space_name: 'Fixture', tab: 'tab1', title: 'Task', status: 'working', seq: 1, program: { key: 'pi', name: 'Pi', agent: true } };
  async function fixture(overrides: Record<string, unknown> = {}) {
    const patched = await applyLookPatches(await currentClones(), shippedPatches as LookPatchSet);
    const strictUi = { div: () => element(undefined, 'div', true), h_flex: () => element(undefined, 'row', true), v_flex: () => element(undefined, 'column', true), image: () => element(undefined, 'div', true), svg: (path: string) => element(path, 'div', true) };
    const Agents = loadView(patched.agents.files['main.js'], { ...strictUi,
      props: () => ({ labelContract: HerdrLabelContract }), theme: () => palette,
      layout: () => ({ id: 'sidebar', size: { px: 268 } }),
      spaces: () => [{ id: 's1', name: 'Fixture', tabs: [{ id: 'tab1', name: 'Task', named: true }] }],
      agents: () => [valid], terminals: () => [], panes: () => [], focused: () => null,
      shared: (key: string) => key === 'agents.sort' ? 'grouped' : null,
      setShared() {}, setAgentOrder() {}, run() {},
      localStorage: { getItem: () => null, setItem() {}, removeItem() {} }, ...overrides,
    });
    const cx = { notify() {}, timer: { every() {} } }, view = new Agents(); view.init({}, cx);
    return { view, cx };
  }
  const badAgent = [null, {}, { address: null }, { address: 5 }, { title: {} }, { space_name: {} }, { program: { key: {} } }, { status: {} }, { status: "__proto__" }, { seq: { toString: null } }];
  it.each(badAgent)('isolates malformed agent %j and keeps its neighbor', async bad => {
    const record = bad === null || Object.keys(bad).length === 0 ? bad : { ...valid, address: 'bad', ...bad };
    const { view, cx } = await fixture({ agents: () => [record, valid] });
    const tree = view.render(cx);
    expect(all(tree).some(node => node.id === 'ag-t1')).toBe(true);
    expect(all(tree).some(node => node.id === 'ag-bad')).toBe(false);
    expect(texts(tree).join(' ')).toContain('Some agent rows unavailable');
    expect(view.spiderRenderRows).toBeNull();
  });
  it('rejects a malformed sequence before the priority sort can throw', async () => {
    const { view, cx } = await fixture({ agents: () => [{ ...valid, address: 'bad', seq: { toString: null } }, valid], shared: (key: string) => key === 'agents.sort' ? 'priority' : null });
    const tree = view.render(cx);
    expect(all(tree).some(node => node.id === 'ag-t1')).toBe(true);
    expect(all(tree).some(node => node.id === 'ag-bad')).toBe(false);
  });
  it.each([null, { address: 'bad', labels: null }, { address: 'bad', labels: [] }, { address: 'bad', name: {} }, { address: 'bad', status: {} }])('isolates malformed terminal %j before projection', async bad => {
    const { view, cx } = await fixture({ terminals: () => [bad] });
    expect(all(view.render(cx)).some(node => node.id === 'ag-t1')).toBe(true);
    expect(texts(view.render(cx)).join(' ')).toContain('Some agent rows unavailable');
  });
  const projected = { key: 'ok', kind: 'native', address: 't2', parentKey: null, depth: 0, status: 'working', name: 'Child', outcome: null, retained: false, terminal: null, action: null };
  it.each([null, { key: null }, { depth: -1 }, { depth: Infinity }, { depth: Number.MAX_SAFE_INTEGER }, { name: {} }, { description: {} }, { address: {} }, { outcome: {} }, { terminal: {} }])('isolates malformed projected child %j, including count paths', async bad => {
    const broken = bad === null ? null : { ...projected, key: 'bad', ...bad };
    const { view, cx } = await fixture({ projectAgentChildren: () => [broken, projected] });
    const tree = view.render(cx);
    expect(all(tree).some(node => node.id === 'sub-ok')).toBe(true);
    expect(all(tree).some(node => node.id === 'sub-bad')).toBe(false);
    view.folded.add('sp-s1');
    expect(texts(view.render(cx))).toContain('Fixture');
    expect(texts(tree).join(' ')).toContain('Some agent rows unavailable');
  });
  it('keeps optional child text/address/outcome null through unreachable and replacement transitions', async () => {
    let rows = [{ ...projected, kind: 'console', name: null, description: null, address: null, outcome: null, status: 'unreachable' }];
    const { view, cx } = await fixture({ projectAgentChildren: () => rows });
    for (const next of [rows, [], [{ ...projected, kind: 'console', name: null, description: null, address: null, outcome: null, status: 'working' }], rows]) {
      rows = next;
      const tree = view.render(cx);
      expect(all(tree).some(node => node.id === 'ag-t1')).toBe(true);
      if (rows.length) expect(texts(tree)).toContain('ok');
      expect(view.spiderRenderRows).toBeNull();
    }
  });
  it.each([null, {}, { owner: null }, { owner: { terminal: null } }, { owner: { terminal: { address: 't1' }, name: {} } }, { owner: { terminal: { address: 't1' } }, runs: null }])('drops partial feed %j without dropping valid agents', async bad => {
    const { view, cx } = await fixture(); view.spiderFeeds = [bad];
    const tree = view.render(cx);
    expect(all(tree).some(node => node.id === 'ag-t1')).toBe(true);
    expect(texts(tree).join(' ')).toContain('Some agent rows unavailable');
  });
  it('isolates an unexpected child renderer throw without printing record/error content', async () => {
    const { view, cx } = await fixture({ projectAgentChildren: () => [projected, { ...projected, key: 'bad' }] });
    const render = view.subRow.bind(view);
    view.subRow = (...args: any[]) => { if (args[1].t.key === 'bad') throw Error('SECRET record text'); return render(...args); };
    const tree = view.render(cx);
    expect(all(tree).some(node => node.id === 'sub-ok')).toBe(true);
    expect(all(tree).some(node => node.id === 'sub-bad')).toBe(false);
    expect(texts(tree).join(' ')).toContain('Some agent rows unavailable');
    expect(texts(tree).join(' ')).not.toContain('SECRET');
  });
  it('clears a projection failure on the next good render and clears both caches', async () => {
    let failed = true;
    const { view, cx } = await fixture({ projectAgentChildren: () => { if (failed) throw Error('SECRET'); return [projected]; } });
    expect(all(view.render(cx)).some(node => node.id === 'ag-t1')).toBe(true);
    failed = false;
    const good = view.render(cx);
    expect(all(good).some(node => node.id === 'sub-ok')).toBe(true);
    expect(texts(good).join(' ')).not.toContain('Some agent rows unavailable');
    expect(view.spiderRenderRows).toBeNull(); expect(view.spiderRenderSnapshot).toBeNull();
  });
  it('renders a schema-valid empty run name before its viewer exists', async () => {
    const feed = parseFeed(JSON.stringify({ ...emptyRunName, updatedAt: Date.now() }));
    expect(feed).not.toBeNull();
    const { view, cx } = await fixture(); view.spiderFeeds = [feed];
    const tree = view.render(cx);
    expect(all(tree).some(node => node.id === 'sub-empty-run')).toBe(true);
    expect(texts(tree)).toContain('empty-run');
    expect(texts(tree).join(' ')).not.toContain('Some agent rows unavailable');
  });
  it.each(['{', '{"version":1,"owner":', '{"version":1}'])('rejects a partial feed file %s before rendering', async text => {
    expect(parseFeed(text)).toBeNull();
    const { view, cx } = await fixture(); view.spiderFeeds = [];
    expect(all(view.render(cx)).some(node => node.id === 'ag-t1')).toBe(true);
  });
  it.each([null, {}, { id: 5 }, { name: {} }, { viewer: {} }, { status: "done", finishedAt: { toString: null } }])('drops one malformed run %j but preserves a valid sibling', async bad => {
    const run = { id: 'good-run', ownerSessionId: 'planner', name: 'Sibling', viewer: null, status: 'running', finishedAt: null };
    const { view, cx } = await fixture();
    view.spiderFeeds = [{ sessionId: 'planner', updatedAt: Date.now(), lifecycle: 'live', ipc: null, owner: { terminal: { address: 't1' }, name: null }, runs: { rows: [bad === null || Object.keys(bad).length === 0 ? bad : { ...run, id: 'bad', ...bad }, run] } }];
    const tree = view.render(cx);
    expect(all(tree).some(node => node.id === 'sub-good-run')).toBe(true);
    expect(all(tree).some(node => node.id === 'sub-bad')).toBe(false);
    expect(texts(tree).join(' ')).toContain('Some agent rows unavailable');
  });
  it('does not let a malformed terminal finish poison other child projections', async () => {
    const good = { address: 't2', parent: 't1', state: 'live', labels: {}, status: 'working', name: 'Good' };
    const bad = { address: 'bad', parent: 't1', state: 'finished', labels: { [HerdrLabelContract.labels.kind]: HerdrLabelContract.kinds.subagentViewer, [HerdrLabelContract.labels.run]: 'bad-run' }, status: 'error', signal: { toString: null }, exitCode: null, reason: 'exited', finishedAt: Date.now() };
    const { view, cx } = await fixture({ terminals: () => [bad, good] });
    const tree = view.render(cx);
    expect(all(tree).some(node => node.id === 'sub-t2')).toBe(true);
    expect(texts(tree).join(' ')).toContain('Some agent rows unavailable');
  });
  it('drops an unexpected root-row failure without dropping another agent', async () => {
    const { view, cx } = await fixture({ agents: () => [{ ...valid, address: 'bad' }, valid] });
    const status = view.status.bind(view);
    view.status = (...args: any[]) => { if (args[1].address === 'bad') throw Error('SECRET'); return status(...args); };
    const tree = view.render(cx);
    expect(all(tree).some(node => node.id === 'ag-t1')).toBe(true);
    expect(all(tree).some(node => node.id === 'ag-bad')).toBe(false);
    expect(texts(tree).join(' ')).not.toContain('SECRET');
  });
  it('drops a failed group heading but keeps the group members', async () => {
    const { view, cx } = await fixture({ svg: (path: string) => { if (path.includes('/space-')) throw Error('SECRET'); return element(path, 'div', true); } });
    const tree = view.render(cx);
    expect(all(tree).some(node => node.id === 'ag-t1')).toBe(true);
    expect(texts(tree)).toContain('Agents');
    expect(texts(tree).join(' ')).toContain('Some agent rows unavailable');
  });
  it('recomputes folded counts when an address leaves and returns', async () => {
    let mains: unknown[] = [valid];
    const { view, cx } = await fixture({ agents: () => mains, projectAgentChildren: () => [projected] });
    view.folded.add('sp-s1');
    expect(all(view.render(cx)).some(node => node.id === 'group-count-agents-sp-s1')).toBe(true);
    mains = [];
    expect(all(view.render(cx)).some(node => node.id === 'sp-s1')).toBe(false);
    expect(view.spiderRenderRows).toBeNull();
    mains = [valid];
    const recovered = view.render(cx);
    expect(all(recovered).some(node => node.id === 'group-count-agents-sp-s1')).toBe(true);
    expect(texts(recovered).join(' ')).not.toContain('Some agent rows unavailable');
  });
  it('uses one terminal snapshot when a member vanishes on a subsequent read', async () => {
    let calls = 0;
    const { view, cx } = await fixture({ agents: () => [{ ...valid, status: 'blocked' }], terminals: () => ++calls === 1 ? [{ address: 't1', state: 'live', labels: {}, status: 'working' }] : [null] });
    view.folded.add('sp-s1');
    expect(texts(view.render(cx))).toContain('Fixture');
    expect(calls).toBe(1);
  });
});

describe('space identity assignment', () => {
  it.each([1, 7, 8, 37])('assigns stable space shapes for %s spaces', count => {
    const assign = (look as unknown as { assignSpaceIdentities?: (spaces: { id: string; name: string }[]) => Map<string, { shape: string }> }).assignSpaceIdentities;
    expect(typeof assign).toBe('function');
    if (!assign) return;
    const spaces = Array.from({ length: count }, (_, n) => ({ id: `id-${n}`, name: `space-${String(n).padStart(2, '0')}` }));
    const assigned = assign(spaces);
    expect([...assigned.entries()].sort()).toEqual([...assign([...spaces].reverse()).entries()].sort());
    const values = spaces.map(space => assigned.get(space.id)!);
    expect(values.every(value => Object.keys(value).join() === 'shape')).toBe(true);
    expect(new Set(values.map(value => value.shape)).size).toBe(Math.min(count, 7));
    expect(values[0]).toEqual({ shape: 'triangle' });
  });

  it('probes the next free slot in name order for collisions', () => {
    const assign = (look as unknown as { assignSpaceIdentities?: (spaces: { id: string; name: string }[]) => Map<string, { shape: string }> }).assignSpaceIdentities;
    expect(typeof assign).toBe('function');
    if (!assign) return;
    // space-07 and space-00 both hash to the triangle slot, so the later name probes to the next slot.
    const values = assign([{ id: 'later', name: 'space-07' }, { id: 'first', name: 'space-00' }]);
    expect(values.get('first')).toEqual({ shape: 'triangle' });
    expect(values.get('later')).toEqual({ shape: 'diamond' });
  });

  const SHAPES = ['triangle', 'diamond', 'pentagon', 'hexagon', 'heptagon', 'octagon', 'star'];

  it('gives seven spaces seven distinct regular shapes', () => {
    const spaces = Array.from({ length: 7 }, (_, index) => ({ id: String(index), name: `space-0${index}` }));
    const shapes = look.assignSpaceIdentities(spaces);
    expect(new Set(spaces.map(space => shapes.get(space.id)?.shape))).toEqual(new Set(SHAPES));
  });

  it('draws every polygon shape as a regular polygon centred in its box', async () => {
    const sides: Record<string, number> = { triangle: 3, diamond: 4, pentagon: 5, hexagon: 6, heptagon: 7, octagon: 8 };
    for (const [shape, count] of Object.entries(sides)) {
      const svg = await readFile(resolve(`packages/herdr/assets/agents/space-${shape}.svg`), 'utf8').catch(() => '');
      const points = (svg.match(/<polygon[^>]* points="([^"]+)"/)?.[1] ?? '').trim().split(/\s+/).filter(Boolean).map(pair => pair.split(',').map(Number) as [number, number]);
      expect(points, shape).toHaveLength(count);
      const cx = points.reduce((sum, p) => sum + p[0], 0) / count, cy = points.reduce((sum, p) => sum + p[1], 0) / count;
      const radii = points.map(([x, y]) => Math.hypot(x - cx, y - cy));
      const edges = points.map(([x, y], i) => Math.hypot(points[(i + 1) % count][0] - x, points[(i + 1) % count][1] - y));
      for (const r of radii) expect(Math.abs(r - radii[0]), `${shape} radius`).toBeLessThan(0.05);
      for (const e of edges) expect(Math.abs(e - edges[0]), `${shape} edge`).toBeLessThan(0.05);
      const xs = points.map(p => p[0]), ys = points.map(p => p[1]);
      expect(Math.abs((Math.min(...xs) + Math.max(...xs)) / 2 - 12), `${shape} x centre`).toBeLessThanOrEqual(0.5);
      expect(Math.abs((Math.min(...ys) + Math.max(...ys)) / 2 - 12), `${shape} y centre`).toBeLessThanOrEqual(0.5);
    }
  });

  it('points the triangle down', async () => {
    const svg = await readFile(resolve('packages/herdr/assets/agents/space-triangle.svg'), 'utf8');
    const ys = (svg.match(/<polygon[^>]* points="([^"]+)"/)?.[1] ?? '').trim().split(/\s+/).map(pair => Number(pair.split(',')[1]));
    const apex = Math.max(...ys);
    expect(ys.filter(y => y === apex)).toHaveLength(1);
    expect(ys.filter(y => y === Math.min(...ys))).toHaveLength(2);
  });

  it('ships every space shape as a currentColor outline', async () => {
    for (const shape of SHAPES) {
      const svg = await readFile(resolve(`packages/herdr/assets/agents/space-${shape}.svg`), 'utf8').catch(() => '');
      expect(svg).toMatch(/<svg[^>]* fill="none"/);
      expect(svg).toMatch(/<svg[^>]* stroke="currentColor"/);
      expect(svg).toMatch(/<svg[^>]* stroke-width="2"/);
      expect(svg).toMatch(/<svg[^>]* viewBox="0 0 24 24"/);
      expect(svg).not.toMatch(/fill="currentColor"/);
    }
  });
});

describe('thread geometry', () => {
  const draw = (lines: string[], height = 26, options = {}) => look.threadKeylines(ui.div, lines, height, options).flatMap(all);
  const number = (node: Node, name: string) => call(node, name)?.[0] as number;
  const elbow = (nodes: Node[]) => nodes.find(node => number(node, 'h') === 1)!;
  const end = (node: Node) => number(node, 'left') + number(node, 'w');

  it('joins a terminating stem and horizontal connector at the same square pixel', () => {
    const nodes = draw(['└']), join = elbow(nodes);
    expect(join).toBeDefined();
    const stem = nodes.find(node => number(node, 'w') === 1)!;
    expect(end(join)).toBe(43);
    expect(number(join, 'top')).toBe(12.5);
    expect(number(stem, 'left')).toBe(number(join, 'left'));
    expect(number(stem, 'top') + number(stem, 'h')).toBe(13.5);
    expect(nodes.every(node => !call(node, 'rounded_bl'))).toBe(true);
    expect(nodes.some(node => call(node, 'bottom'))).toBe(false);
  });

  it('ends a caret connector at the same fixed slot at every depth', () => {
    for (const [lines, x] of [[['└'], 30], [['│', '└'], 56], [['│', '', '└'], 82]] as const) {
      const join = elbow(draw([...lines], 30, { first: 20 }));
      expect(join).toBeDefined();
      expect(end(join)).toBe(x);
      expect(number(join, 'top')).toBe(14.5);
    }
  });

  it('continues earlier and branching stems past the row but ends the final stem', () => {
    for (const [lines, continued] of [[['│', '└'], [24]], [['│', '├'], [24, 50]]] as const) {
      const nodes = draw([...lines]);
      const stems = nodes.filter(node => call(node, 'bottom'));
      expect(stems.map(node => number(node, 'left') + 0.5)).toEqual(continued);
      const join = elbow(nodes);
      expect(join).toBeDefined();
      expect(number(join, 'left') + 0.5).toBe(50);
      expect(end(join)).toBe(69);
    }
  });

  it('joins a folded row at its toggle edge and starts below a parent icon', () => {
    const join = elbow(draw(['└'], 24, { first: 5 }));
    expect(join).toBeDefined();
    expect(end(join)).toBe(45);
    expect(number(join, 'top')).toBe(11.5);
    const stem = draw(['│'], 30, { start: 22 })[0]!;
    expect(number(stem, 'w')).toBe(1);
    expect(number(stem, 'top')).toBe(22);
    expect(number(stem, 'bottom')).toBe(0);
  });
});

describe('machine consoles in the agent tree', () => {
  it('keeps consoles under their owner without adding duplicate top-level agents', () => {
    const console = { address: 'alpha.invalid/t2', parent: 't1', state: 'live' as const, status: 'working', labels: { 'spider.kind': 'remote-console', 'spider.machine': 'alpha.invalid' } };
    const rows = children.projectAgentChildren([console], [], 't1', HerdrLabelContract);
    expect(rows.map(row => row.key)).toEqual(['console:alpha.invalid/t2']);
    expect(children.filterTopLevelAgents([{ address: 't1' }, { address: console.address }], [console], HerdrLabelContract)).toEqual([{ address: 't1' }]);
  });
});

describe.skipIf(!process.env.SPIDER_HERDR_MOD_FIXTURE)('sidebar without machine controls (requires SPIDER_HERDR_MOD_FIXTURE; no app window)', () => {
  const props = { modId: 'spider-agents', labelContract: HerdrLabelContract, labelFont: 'Glass Label', machines: configured };
  async function agentsView(extra: Record<string, unknown> = {}, store = new Map<string, unknown>()) {
    const clones = await applyLookPatches(await currentClones(), shippedPatches as LookPatchSet);
    const Agents = loadView(clones.agents.files['main.js'], { agents: () => [], terminals: () => [], panes: () => [], focused: () => null, spaces: () => [], theme: () => palette,
      shared: (key: string) => store.get(key) ?? null, setShared: (key: string, value: unknown) => store.set(key, value), setAgentOrder: () => {}, openOverlay: () => {}, closeOverlay: () => {},
      props: () => props, window: () => ({}), layout: () => ({ id: 'sidebar', size: { px: 268 } }), run: () => {}, localStorage: { removeItem: () => {}, getItem: () => null, setItem: () => {} },
      hc: async () => ({ code: 0, stdout: JSON.stringify({ machines: inventory }), stderr: '' }), ...extra });
    const view = new Agents(); view.folded = new Set(); view.changed = {}; view.pendingPins = []; view.migratingPins = new Set(); view.spiderFeeds = []; view.listed = new Map(); view.spiderFeedsLoaded = true;
    view.spiderMachineInventory = inventory;
    return { view, store };
  }
  function confirmViewer(view: any, viewer: { address: string; labels: object }) {
    const sessionId = 'session', runId = (viewer.labels as Record<string, string>)['spider.run'];
    Object.assign(viewer.labels, { 'spider.session': sessionId, 'spider.owner-core': 'fixture-core', 'spider.owner-terminal': 't1',
      'spider.parent-name': 'Agent', 'spider.steer': 'headless', 'spider.display-name': 'Worker', 'spider.viewer-lifetime': 'live' });
    view.spiderFeeds = [{ ...emptyRunName, sessionId, generation: 'gen', lifecycle: 'live', updatedAt: Date.now(),
      owner: { ...emptyRunName.owner, sessionId, generation: 'gen' },
      ipc: { address: '/fixture/socket', capabilityFile: '/fixture/cap' },
      runs: { rows: [{ id: runId, ownerSessionId: sessionId, name: 'Worker', status: 'running', childMode: 'rpc', canSteer: true,
        viewer: null, startedAt: Date.now(), finishedAt: null, result: null }], total: 1, truncated: false } }];
  }
  const section = (root: unknown) => all(root).find(node => node.id === 'spider-machines');
  async function spacesView(spaces: any[], remote: any[], layouts: any[], stored = new Map<string, string>(), run: (...args: any[]) => void = () => {}) {
    const clones = await applyLookPatches(await currentClones(), shippedPatches as LookPatchSet);
    const colors = { ...palette, ansi2: '#50fa7b', ansi4: '#82aaff', ansi5: '#c792ea', ansi6: '#8be9fd', ansi12: '#d6acff', ansi13: '#ff92df' };
    const Spaces = loadView(clones.spaces.files['main.js'], { machines: () => layouts, spaces: () => spaces, panes: () => [], theme: () => colors, props: () => props,
      shared: () => null, setShared: () => {}, run, layout: () => ({ id: 'sidebar', size: { px: 268 }, children: [] }), window: () => ({ platform: 'macos' }),
      localStorage: { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => stored.set(key, value) } });
    const view = new Spaces(); view.machines = remote; view.reconnecting = {}; view.folded = new Set(JSON.parse(stored.get('machines.folded') ?? '[]'));
    view.shown = new Set(spaces.map(space => space.id)); view.git = {}; view.born = {}; view.pressed = null;
    return { view, colors, stored };
  }

  it('keeps a + on machine headings that adds a space on that machine', async () => {
    const { view, colors } = await spacesView([{ id: 's1', name: 'bundler', tabs: [] }], inventory.slice(0, 1), [{ name: 'alpha.invalid', layout: 'ready' }]);
    const nodes = view.grouped(colors, false).flatMap(all) as Node[];
    expect(nodes.find(node => node.id === 'machine-add-local')?.children).toContain('+');
    expect(nodes.find(node => node.id === 'machine-local')).toBeDefined();
  });

  it('machine headings put a stateful fold caret before the icon', async () => {
    const sp = [{ id: 's1', name: 'one', tabs: [] }, { id: 's2', name: 'two', machine: 'alpha.invalid', tabs: [] }];
    const remote = [{ name: 'alpha.invalid', state: 'connected' }];
    const layouts = [{ name: 'alpha.invalid', layout: 'ready' }];
    const commands: unknown[][] = [];
    const { view, colors, stored } = await spacesView(sp, remote, layouts, new Map(), (...args) => commands.push(args));
    const heading = (instance: any): Node => instance.grouped(colors, false).flatMap(all).find((node: Node) => node.id === 'machine-local')!;
    let stopped = 0;
    const cx = { stop_propagation() { stopped++; }, notify() {} };
    for (const [icon, tooltip, folded] of [['down', 'Hide spaces', false], ['right', 'Show spaces', true]] as const) {
      const nodes = heading(view).children.flatMap(all);
      const caret = nodes.find(node => node.svg === `mods/workspace-chrome/chevron-${icon}.svg`)!;
      expect(caret).toBeDefined();
      expect(call(caret, 'size')).toEqual([11]);
      expect(nodes.some(node => call(node, 'tooltip')?.[0] === tooltip)).toBe(true);
      expect(nodes.indexOf(caret)).toBeLessThan(nodes.findIndex(node => node.svg === 'mods/workspace-chrome/monitor.svg'));
      const add = nodes.find(node => node.id === 'machine-add-local')!;
      expect(add).toBeDefined();
      add.click!({}, cx);
      expect(nodes.some(node => call(node, 'size')?.[0] === 6 && call(node, 'bg')?.[0] === colors.ansi2)).toBe(true);
      expect(view.folded.has(null)).toBe(folded);
      heading(view).click!({}, cx);
    }
    expect(commands).toEqual([['space.new', { machine: '' }], ['space.new', { machine: '' }]]);
    expect(stopped).toBe(2);
    expect(JSON.parse(stored.get('machines.folded')!)).toEqual([]);
    heading(view).click!({}, cx);
    const restored = await spacesView(sp, remote, layouts, stored);
    expect(heading(restored.view).children.flatMap(all).some(node => node.svg === 'mods/workspace-chrome/chevron-right.svg')).toBe(true);
  });

  it('local-only spaces use the root icon column without a parent connector', async () => {
    const sp = [{ id: 's1', name: 'one', tabs: [] }, { id: 's2', name: 'two', tabs: [] }, { id: 's3', name: 'three', tabs: [] }];
    const { view, colors } = await spacesView(sp, [], []);
    const nodes = view.grouped(colors, false).flatMap(all) as Node[];
    for (const id of ['s1', 's2', 's3']) {
      const row = nodes.find(node => node.id === `space-${id}`)!;
      expect(row).toBeDefined();
      expect(call(row, 'pl')).toEqual([17]);
      const shape = row.children.flatMap(all).find(node => node.svg?.includes('/space-'))!;
      expect(shape).toBeDefined();
      expect(call(shape, 'absolute')).toBeUndefined();
      expect(row.children.flatMap(all).some(node => call(node, 'border_l'))).toBe(false);
    }
  });

  it('narrow machine headings retain their fold carets', async () => {
    const sp = [{ id: 's1', name: 'one', tabs: [] }];
    const remote = [{ name: 'alpha.invalid', state: 'connected' }, { name: 'beta.invalid', state: 'connected' }];
    const { view, colors } = await spacesView(sp, remote, remote.map(machine => ({ name: machine.name, layout: 'ready' })));
    const nodes = () => view.grouped(colors, true).flatMap(all) as Node[];
    const caret = (id: string, direction: string) => nodes().find(node => node.id === id)!.children.flatMap(all).some(node => node.svg === `mods/workspace-chrome/chevron-${direction}.svg`);
    expect(caret('machine-local', 'down')).toBe(true);
    expect(caret('machine-empty-group', 'right')).toBe(true);
    nodes().find(node => node.id === 'machine-local')!.click!({}, { stop_propagation() {}, notify() {} });
    expect(caret('machine-local', 'right')).toBe(true);
  });

  it('shows machine space counts only when folded and opens from the pill', async () => {
    const sp = [{ id: 's1', name: 'one', tabs: [] }, { id: 's2', name: 'two', tabs: [] }, { id: 's3', name: 'three', machine: 'alpha.invalid', tabs: [] }];
    const { view, colors, stored } = await spacesView(sp, [{ name: 'alpha.invalid', state: 'connected' }], [{ name: 'alpha.invalid', layout: 'ready' }]);
    const nodes = () => view.grouped(colors, false).flatMap(all) as Node[];
    const cx = { stop_propagation() {}, notify() {} };
    expect(nodes().find(node => node.id === 'machine-count-local')).toBeUndefined();
    expect(nodes().find(node => node.id === 'machine-count-alpha.invalid')).toBeUndefined();
    nodes().find(node => node.id === 'machine-local')!.click!({}, cx);
    nodes().find(node => node.id === 'machine-alpha.invalid')!.click!({}, cx);
    const local = nodes().find(node => node.id === 'machine-count-local')!;
    expect(local.children).toContain('2');
    expect(local.children.flatMap(all).some(node => node.svg === 'mods/workspace-chrome/layers.svg')).toBe(true);
    expect(nodes().find(node => node.id === 'machine-count-alpha.invalid')?.children).toContain('1');
    expect(nodes().find(node => node.id === 'space-s1')).toBeUndefined();
    local.click!({}, cx);
    expect(nodes().find(node => node.id === 'space-s1')).toBeDefined();
    expect(nodes().find(node => node.id === 'machine-count-local')).toBeUndefined();
    expect(JSON.parse(stored.get('machines.folded')!)).toEqual(['alpha.invalid']);
  });

  it('machine space count pills toggle rows and keep their status and add controls', async () => {
    const sp = [{ id: 's1', name: 'space-00', tabs: [] }, { id: 's2', name: 'space-06', machine: 'alpha.invalid', tabs: [] }];
    const { view, colors } = await spacesView(sp, [{ name: 'alpha.invalid', state: 'connected' }], [{ name: 'alpha.invalid', layout: 'ready' }]);
    const render = () => view.grouped(colors, false).flatMap(all) as Node[];
    const cx = { stop_propagation() {}, notify() {} };
    let nodes = render();
    nodes.find(node => node.id === 'machine-local')!.click!({}, cx);
    nodes.find(node => node.id === 'machine-alpha.invalid')!.click!({}, cx); nodes = render();
    const pill = nodes.find(node => node.id === 'machine-count-local');
    expect(pill).toBeDefined();
    expect(pill!.children).toContain('1');
    expect(pill!.children.flatMap(all).some(node => node.svg === 'mods/workspace-chrome/layers.svg')).toBe(true);
    expect(call(pill!, 'rounded')).toEqual([999]);
    expect(nodes.find(node => node.id === 'machine-count-alpha.invalid')?.children).toContain('1');
    expect(nodes.find(node => node.id === 'machine-add-local')).toBeDefined();
    expect(nodes.some(node => call(node, 'size')?.[0] === 6 && call(node, 'bg')?.[0] === colors.ansi2)).toBe(true);
    expect(nodes.find(node => node.id === 'space-s1')).toBeUndefined();
    nodes.find(node => node.id === 'machine-count-local')!.click!({}, cx); nodes = render();
    expect(nodes.find(node => node.id === 'space-s1')).toBeDefined();
    expect(view.folded.has(null)).toBe(false);
  });

  it('open machine threads connect the icon column to each space and end at the last row', async () => {
    const sp = [{ id: 's1', name: 'one', folder: '/project/main', tabs: [] }, { id: 's2', name: 'two', folder: '/project/linked', tabs: [] }, { id: 's3', name: 'three', machine: 'alpha.invalid', tabs: [] }];
    const commands: unknown[][] = [];
    const { view, colors } = await spacesView(sp, [{ name: 'alpha.invalid', state: 'connected' }], [{ name: 'alpha.invalid', layout: 'ready' }], new Map(), (...args) => commands.push(args));
    view.git = {
      [JSON.stringify([null, '/project/main'])]: { name: 'project', repo: 'repo', branch: 'main', linked: false },
      [JSON.stringify([null, '/project/linked'])]: { name: 'project', repo: 'repo', branch: 'topic', linked: true },
    };
    const nodes = () => view.grouped(colors, false).flatMap(all) as Node[];
    const subtree = (id: string) => nodes().find(node => node.id === id)!.children.flatMap(all);
    const lines = (id: string) => subtree(id).filter(node => call(node, 'border_l'));
    expect(lines('machine-local').length).toBeGreaterThan(0);
    expect(lines('space-s1').some(node => call(node, 'bottom')?.[0] === 0)).toBe(true);
    expect(lines('space-s1').some(node => call(node, 'border_b'))).toBe(true);
    expect(lines('space-s2').some(node => call(node, 'border_b'))).toBe(true);
    expect(lines('space-s2').some(node => call(node, 'bottom')?.[0] === 0)).toBe(false);
    expect(lines('space-s3').some(node => call(node, 'border_b'))).toBe(true);
    expect(lines('space-s3').some(node => call(node, 'bottom')?.[0] === 0)).toBe(false);
    const linked = nodes().find(node => node.id === 'space-s2')!;
    expect(call(linked, 'h')).toEqual([28]);
    expect(subtree('space-s2').some(node => node.svg === 'mods/workspace-chrome/branch.svg')).toBe(true);
    expect(subtree('space-s2').some(node => node.svg?.startsWith('mods/spider-agents/space-'))).toBe(true);
    const row = nodes().find(node => node.id === 'space-s1')!;
    (call(row, 'on_mouse_down')![1] as Function)();
    (call(row, 'on_mouse_up')![1] as Function)({}, { notify() {} });
    expect(commands).toEqual([['space.select', { id: 's1' }]]);
    nodes().find(node => node.id === 'machine-local')!.click!({}, { stop_propagation() {}, notify() {} });
    expect(lines('machine-local').length).toBe(0);
    expect(nodes().find(node => node.id === 'space-s1')).toBeUndefined();
  });

  it('threads expanded empty machine groups with the same icon and caret steps', async () => {
    const remote = inventory.slice(0, 2);
    const { view, colors } = await spacesView([{ id: 's1', name: 'bundler', tabs: [] }], remote, remote.map(machine => ({ name: machine.name, layout: 'ready' })));
    view.folded.add('\u0000spider-empty-machines-open');
    const nodes = view.grouped(colors, false).flatMap(all) as Node[];
    const row = (id: string) => nodes.find(node => node.id === id)!;
    const parts = (id: string) => row(id).children.flatMap(all);
    expect(call(row('machine-empty-group'), 'pl')).toEqual([17]);
    expect(call(row('machine-alpha.invalid'), 'pl')).toEqual([43]);
    expect(call(row('machine-beta.invalid'), 'pl')).toEqual([43]);
    expect(call(row('machine-fold-alpha.invalid'), 'left')).toEqual([30]);
    expect(call(row('machine-new-alpha.invalid'), 'pl')).toEqual([70]);
    expect(call(row('machine-new-alpha.invalid'), 'h')).toEqual([28]);
    const join = parts('machine-alpha.invalid').find(node => call(node, 'border_b'))!;
    expect((call(join, 'left')![0] as number) + (call(join, 'w')![0] as number)).toBe(30);
    const emptyJoin = parts('machine-new-alpha.invalid').find(node => call(node, 'border_b'))!;
    expect((call(emptyJoin, 'left')![0] as number) + (call(emptyJoin, 'w')![0] as number)).toBe(70);
    expect(parts('machine-new-alpha.invalid').some(node => call(node, 'left')?.[0] === 23.5 && call(node, 'bottom')?.[0] === 0)).toBe(true);
    expect(parts('machine-new-beta.invalid').some(node => call(node, 'left')?.[0] === 23.5 && call(node, 'bottom')?.[0] === 0)).toBe(false);
  });

  it('connects a loading child to its text without changing its row height', async () => {
    const { view, colors } = await spacesView([{ id: 's1', name: 'bundler', tabs: [] }], inventory.slice(0, 1), [{ name: 'alpha.invalid', layout: 'loading' }]);
    const nodes = view.grouped(colors, false).flatMap(all) as Node[];
    const loading = nodes.find(node => node.id === 'machine-loading-alpha.invalid')!;
    expect(call(loading, 'pl')).toEqual([66]);
    expect(call(loading, 'h')).toEqual([28]);
    expect(call(loading, 'items_center')).toEqual([]);
    expect(loading.children).toContain('Loading…');
    const join = loading.children.flatMap(all).find(node => call(node, 'border_b'))!;
    expect((call(join, 'left')![0] as number) + (call(join, 'w')![0] as number)).toBe(66);
    expect(loading.children.flatMap(all).some(node => call(node, 'bottom'))).toBe(false);
  });

  it('empty machine group has a left caret for its own persisted fold', async () => {
    const sp = [{ id: 's1', name: 'one', tabs: [] }];
    const remote = [{ name: 'alpha.invalid', state: 'connected' }, { name: 'beta.invalid', state: 'disconnected' }];
    const layouts = remote.map(machine => ({ name: machine.name, layout: 'ready' }));
    const { view, colors, stored } = await spacesView(sp, remote, layouts);
    const group = (instance: any): Node => instance.grouped(colors, false).flatMap(all).find((node: Node) => node.id === 'machine-empty-group')!;
    const cx = { stop_propagation() {}, notify() {} };
    for (const [icon, tooltip] of [['right', 'Show machines'], ['down', 'Hide machines']] as const) {
      const nodes = group(view).children.flatMap(all);
      const caret = nodes.find(node => node.svg === `mods/workspace-chrome/chevron-${icon}.svg`)!;
      expect(caret).toBeDefined();
      expect(call(caret, 'size')).toEqual([11]);
      expect(nodes.some(node => call(node, 'tooltip')?.[0] === tooltip)).toBe(true);
      expect(nodes.indexOf(caret)).toBeLessThan(nodes.findIndex(node => node.svg === 'mods/workspace-chrome/server.svg'));
      if (icon === 'down') {
        const restored = await spacesView(sp, remote, layouts, stored);
        expect(group(restored.view).children.flatMap(all).some(node => node.svg === 'mods/workspace-chrome/chevron-down.svg')).toBe(true);
      }
      group(view).click!({}, cx);
    }
  });

  it('groups known empty machines by default and persists expansion', async () => {
    const sp = [{ id: 'local', name: 'space-00', tabs: [] }, { id: 'remote', name: 'space-06', machine: 'gamma.invalid', tabs: [] }];
    const remote = [{ name: 'alpha.invalid', state: 'disconnected' }, { name: 'beta.invalid', state: 'connected' }, { name: 'gamma.invalid', state: 'connected' }, { name: 'delta.invalid', state: 'connected' }];
    const layouts = remote.map(machine => ({ name: machine.name, layout: machine.name === 'delta.invalid' ? 'loading' : 'ready' }));
    const { view, colors, stored } = await spacesView(sp, remote, layouts);
    const render = (instance: any) => instance.grouped(colors, false).flatMap(all) as Node[];
    let nodes = render(view);
    const group = nodes.find(node => node.id === 'machine-empty-group');
    expect(group).toBeDefined();
    expect(group!.children.flatMap(all).some(node => node.children.includes('2 machines'))).toBe(true);
    expect(group!.children.flatMap(all).some(node => node.svg === 'mods/workspace-chrome/server.svg')).toBe(true);
    expect(nodes.find(node => node.id === 'machine-empty-group-count')?.children).toContain('2');
    expect(nodes.find(node => node.id === 'machine-alpha.invalid')).toBeUndefined();
    expect(nodes.find(node => node.id === 'machine-beta.invalid')).toBeUndefined();
    expect(nodes.find(node => node.id === 'machine-local')).toBeDefined();
    expect(nodes.find(node => node.id === 'machine-gamma.invalid')).toBeDefined();
    expect(nodes.find(node => node.id === 'machine-delta.invalid')).toBeDefined();
    group!.click!({}, { stop_propagation() {}, notify() {} }); nodes = render(view);
    expect(nodes.find(node => node.id === 'machine-alpha.invalid')).toBeDefined();
    expect(nodes.find(node => node.id === 'machine-beta.invalid')).toBeDefined();
    nodes.find(node => node.id === 'machine-beta.invalid')!.click!({}, { stop_propagation() {}, notify() {} }); nodes = render(view);
    expect(nodes.find(node => node.id === 'machine-count-beta.invalid')?.children).toContain('0');
    expect(nodes.find(node => node.id === 'machine-add-beta.invalid')).toBeDefined();
    const restored = await spacesView(sp, remote, layouts, stored);
    expect(render(restored.view).find(node => node.id === 'machine-beta.invalid')).toBeDefined();
    render(restored.view).find(node => node.id === 'machine-empty-group-count')!.click!({}, { stop_propagation() {}, notify() {} });
    expect(render(restored.view).find(node => node.id === 'machine-beta.invalid')).toBeUndefined();
  });

  it.each([268, 76])('shows children despite a saved machine filter at width %s, without filter controls', async width => {
    const store = new Map<string, unknown>([['spider.agents.filters/spider-agents', { machine: 'alpha.invalid', agent: null }]]);
    const child = { address: 't2', parent: 't1', state: 'live', status: 'working', name: 'child', labels: {} };
    const { view } = await agentsView({ agents: () => [{ address: 't1', status: 'working', seq: 1 }], terminals: () => [child],
      layout: () => ({ id: 'sidebar', size: { px: width } }) }, store);
    const rendered = all(view.render({}));
    expect(view.tree([child], 't1').map((row: any) => row.t.key)).toContain('t2');
    if (width < 160) {
      expect(rendered.map(node => node.id)).not.toContain('ag-t1');
      expect(rendered.map(node => node.id)).not.toContain('sub-t2');
      expect(rendered.some(node => node.id?.startsWith('agents-filter-') || node.id === 'agents-clear-filters')).toBe(false);
      return;
    }
    expect(rendered.map(node => node.id)).toContain('ag-t1');
    if (width >= 160) expect(rendered.map(node => node.id)).toContain('sub-t2');
    expect(rendered.some(node => node.id?.startsWith('agents-filter-') || node.id === 'agents-clear-filters')).toBe(false);
  });

  const groupedFixtures = () => {
    const spaces = [{ id: 's1', name: 'bundler', tabs: [] }];
    const mains = [1, 2].map(n => ({ address: `t${n}`, pane: `p${n}`, space: 's1', space_name: 'bundler', status: 'idle', seq: n, title: `agent ${n}` }));
    const terminals = [
      { address: 't3', parent: 't1', state: 'live', status: 'idle', labels: { 'spider.kind': 'subagent-viewer', 'spider.run': 'run-one' } },
      { address: 't4', parent: 't1', state: 'live', status: 'idle', labels: {} },
      { address: 'alpha.invalid/c1', parent: 't1', state: 'live', status: 'idle', labels: { 'spider.kind': 'remote-console', 'spider.machine': 'alpha.invalid' } },
      ...['job-one', 'job-two'].map(id => ({ address: `alpha.invalid/${id}`, parent: 't1', state: 'live', status: id === 'job-one' ? 'blocked' : 'idle', labels: { 'spider.kind': 'exec', 'spider.job': id, 'spider.machine': 'alpha.invalid' } })),
    ];
    return { spaces, mains, terminals };
  };

  it('aligns space shapes with the thread endpoints using parent-relative coordinates', async () => {
    const { spaces, mains, terminals } = groupedFixtures();
    Object.assign(spaces[0], { folder: '/project/main' });
    const { view } = await agentsView({ agents: () => mains, terminals: () => terminals, spaces: () => spaces }, new Map([['agents.sort', 'grouped']]));
    const agentHeading = all(view.render({})).find(node => node.id === 'sp-s1')!;
    const { view: spaceView, colors } = await spacesView([
      ...spaces, { id: 's2', name: 'linked', folder: '/project/link', tabs: [] },
      { id: 's3', name: 'remote', tabs: [], machine: 'alpha.invalid' },
    ], inventory.slice(0, 1), [{ name: 'alpha.invalid', layout: 'ready' }]);
    spaceView.git = {
      [JSON.stringify([null, '/project/main'])]: { name: 'project', repo: 'repo', branch: 'main', linked: false },
      [JSON.stringify([null, '/project/link'])]: { name: 'project', repo: 'repo', branch: 'topic', linked: true },
    };
    const rows = spaceView.grouped(colors, false).flatMap(all) as Node[];
    const position = (root: Node, wanted: (node: Node) => boolean): number => {
      const val = (node: Node, name: string) => Number(call(node, name)?.[0] ?? 0);
      const width = (node: Node) => val(node, 'size') || val(node, 'w');
      const find = (node: Node, x: number): number | undefined => {
        if (wanted(node)) return x;
        let cursor = x + (call(node, 'pl') ? val(node, 'pl') : val(node, 'px') || val(node, 'p'));
        let previous = false;
        for (const child of node.children) {
          const item = data.get(child as object); if (!item) continue;
          const absolute = Boolean(call(item, 'absolute'));
          if (!absolute && node.kind === 'row' && previous) cursor += val(node, 'gap');
          const found = find(item, absolute ? x + val(item, 'left') : cursor);
          if (found !== undefined) return found;
          if (!absolute && node.kind === 'row') { cursor += width(item); previous = true; }
        }
      };
      const result = find(root, 0);
      if (result === undefined) throw new Error('Element not found');
      return result;
    };
    const shape = (node: Node) => Boolean(node.svg?.startsWith('mods/spider-agents/space-'));
    const endpoint = (row: Node) => {
      const segment = row.children.flatMap(all).find(node => call(node, 'border_b'))!;
      return position(row, node => node === segment) + Number(call(segment, 'w')![0]);
    };
    expect(position(agentHeading, shape)).toBe(17);
    for (const id of ['s1', 's2', 's3']) {
      const row = rows.find(node => node.id === `space-${id}`)!;
      expect([id, position(row, shape)]).toEqual([id, endpoint(row)]);
    }
    const { view: localView, colors: localColors } = await spacesView(spaces, [], []);
    const local = localView.grouped(localColors, false).flatMap(all).find((node: Node) => node.id === 'space-s1')!;
    expect(position(local, shape)).toBe(17);
  });

  it('paints continuous ancestor lines across mixed-height rows through the final elbow', async () => {
    const { spaces, mains, terminals } = groupedFixtures();
    Object.assign(spaces[0], { folder: '/project/main' });
    terminals.push({ address: 'nested', parent: 't3', state: 'live', status: 'idle', labels: {} });
    terminals.push({ address: 'done', parent: 't1', state: 'finished', status: 'done', finishedAt: Date.now() - 1000, labels: { 'spider.kind': 'subagent-viewer', 'spider.run': 'done' } } as any);
    const { view } = await agentsView({ agents: () => mains, terminals: () => terminals, spaces: () => spaces }, new Map([['agents.sort', 'grouped']]));
    view.expandedConsoles = new Set(['console:alpha.invalid/c1']);
    const num = (node: Node, method: string) => Number(call(node, method)?.[0] ?? 0);
    const coverage = (list: Node, left: number, startId: string, startOffset: number, endId: string, endOffset: number) => {
      let y = num(list, 'pt') || num(list, 'py') || num(list, 'p');
      const positions = new Map<string, number>(), bottoms = new Map<string, number>(), segments: [number, number][] = [];
      for (const item of list.children) {
        const row = data.get(item as object); if (!row || call(row, 'absolute')) continue;
        y += num(row, 'mt');
        if (row.id) positions.set(row.id, y);
        const height = num(row, 'h') || num(row, 'size');
        if (row.id) bottoms.set(row.id, y + height);
        for (const child of row.children) {
          const part = data.get(child as object);
          if (!part || !call(part, 'absolute') || num(part, 'left') !== left) continue;
          const width = num(part, 'w') || num(part, 'size');
          // At 1x the centre pixel of a one-pixel box selects its zero-width right border.
          const hasPaint = call(part, 'bg')?.[0] === '#3a3a3d' ||
            (call(part, 'border_color')?.[0] === '#3a3a3d' && Boolean(call(part, 'border_l')) && width > 1);
          if (!hasPaint) continue;
          const top = num(part, 'top');
          const h = call(part, 'h') ? num(part, 'h') : height - top - num(part, 'bottom');
          segments.push([y + top, y + top + h - (call(part, 'border_b') ? 0.5 : 0)]);
        }
        y += height + num(row, 'mb') + num(list, 'gap');
      }
      const start = positions.get(startId)! + startOffset, end = positions.get(endId)! + endOffset;
      expect(Number.isFinite(start) && Number.isFinite(end)).toBe(true);
      let reach = start;
      for (const [from, to] of segments.filter(([from, to]) => to > start && from < end).sort((a, b) => a[0] - b[0])) {
        expect(from).toBeLessThanOrEqual(reach);
        reach = Math.max(reach, to);
      }
      expect(reach).toBe(end);
      expect(segments.some(([from, to]) => from < bottoms.get(endId)! && to > end)).toBe(false);
    };
    const list = all(view.render({})).find(node => node.id === 'ag-list')!;
    expect(list).toBeDefined();
    const nodes = all(view.render({}));
    expect(['ag-t1', 'sub-run-one', 'finished-toggle-t1'].map(id => num(nodes.find(node => node.id === id)!, 'h'))).toEqual([30, 26, 24]);
    coverage(list, 23.5, 'sp-s1', 26, 'ag-t2', 15);
    coverage(list, 49.5, 'ag-t1', 22, 'finished-toggle-t1', 12);
    coverage(list, 75.5, 'sub-run-one', 20, 'sub-nested', 13);
    coverage(list, 75.5, 'sub-console:alpha.invalid/c1', 20, 'sub-job-two', 13);
    view.folded.add('t1');
    const foldedList = all(view.render({})).find(node => node.id === 'ag-list')!;
    expect(all(view.render({})).some(node => node.id === 'sub-run-one')).toBe(false);
    coverage(foldedList, 23.5, 'sp-s1', 26, 'ag-t2', 15);
    view.folded.add('sp-s1');
    const foldedHeading = all(view.render({})).find(node => node.id === 'sp-s1')!;
    expect(foldedHeading.children.flatMap(all).some(node => call(node, 'border_l'))).toBe(false);
    const { view: spaceView, colors } = await spacesView([
      ...spaces, { id: 's2', name: 'two', folder: '/project/link', tabs: [] },
      { id: 's3', name: 'remote', tabs: [], machine: 'alpha.invalid' },
    ], inventory.slice(0, 1), [{ name: 'alpha.invalid', layout: 'ready' }]);
    spaceView.git = {
      [JSON.stringify([null, '/project/main'])]: { name: 'project', repo: 'repo', branch: 'main', linked: false },
      [JSON.stringify([null, '/project/link'])]: { name: 'project', repo: 'repo', branch: 'topic', linked: true },
    };
    const spaceList = all(spaceView.render()).find(node => node.id === 'spaces-list')!;
    expect(spaceList).toBeDefined();
    expect(num(all(spaceView.render()).find(node => node.id === 'space-s2')!, 'h')).toBe(28);
    coverage(spaceList, 23.5, 'machine-local', 20, 'space-s2', 14);
    spaceView.folded.add(null);
    const foldedSpaces = all(spaceView.render());
    expect(foldedSpaces.some(node => node.id === 'space-s1')).toBe(false);
    const foldedMachine = foldedSpaces.find(node => node.id === 'machine-local')!;
    expect(foldedMachine.children.flatMap(all).some(node => call(node, 'border_l'))).toBe(false);
  });

  it('uses equal icon steps and identical caret slots across both sections and all child kinds', async () => {
    const { spaces, mains, terminals } = groupedFixtures();
    terminals.push({ address: 'nested', parent: 't3', state: 'live', status: 'idle', labels: {} });
    const { view } = await agentsView({ agents: () => mains, terminals: () => terminals, spaces: () => spaces }, new Map([['agents.sort', 'grouped']]));
    view.expandedConsoles = new Set(['console:alpha.invalid/c1']);
    const nodes = all(view.render({}));
    const at = (id: string) => nodes.find(node => node.id === id)!;
    const left = (id: string) => call(at(id), 'left')?.[0];
    expect(left('agent-pin-t1')).toBe(43);
    expect(left('thread-icon-run-one')).toBe(69);
    expect(left('thread-icon-nested')).toBe(95);
    expect(left('thread-icon-console:alpha.invalid/c1')).toBe(69);
    expect(left('thread-icon-job-one')).toBe(95);
    expect(left('fold-slot-t1')).toBe(30);
    expect(left('child-fold-run-one')).toBe(56);
    expect(left('console-fold-console:alpha.invalid/c1')).toBe(56);
    expect(call(at('ag-t1'), 'h')).toEqual([30]);
    expect(call(at('sub-job-one'), 'h')).toEqual([26]);
    for (const [rowId, firstId] of [
      ['ag-t1', 'fold-slot-t1'], ['ag-t2', 'agent-pin-t2'],
      ['sub-run-one', 'child-fold-run-one'], ['sub-t4', 'thread-icon-t4'],
      ['sub-console:alpha.invalid/c1', 'console-fold-console:alpha.invalid/c1'], ['sub-job-one', 'thread-icon-job-one'],
    ]) {
      const join = at(rowId).children.flatMap(all).find(node => call(node, 'border_b'))!;
      expect((call(join, 'left')![0] as number) + (call(join, 'w')![0] as number)).toBe(left(firstId));
    }
    const rootIcon = nodes.find(node => node.svg?.includes('/space-') && call(node, 'left'))!;
    expect(call(rootIcon, 'left')).toEqual([17]);
    const { view: spaceView, colors } = await spacesView([...spaces, { id: 's2', name: 'remote', tabs: [], machine: 'alpha.invalid' }], inventory.slice(0, 1), [{ name: 'alpha.invalid', layout: 'ready' }]);
    const spaceNodes = spaceView.grouped(colors, false).flatMap(all) as Node[];
    const machine = spaceNodes.find(node => node.id === 'machine-local')!;
    const space = spaceNodes.find(node => node.id === 'space-s1')!;
    expect(call(machine, 'pl')).toEqual([17]);
    expect(call(space, 'pl')).toEqual([43]);
    const shape = space.children.flatMap(all).find(node => node.svg?.includes('/space-'))!;
    expect(shape).toBeDefined();
    expect(call(shape, 'absolute')).toBeUndefined();
    expect(spaceNodes.find(node => node.id === 'machine-fold-local')?.calls).toContainEqual(['left', [4]]);
  });

  it('folds a subagent subtree without moving its icon or its next sibling', async () => {
    const { spaces, mains, terminals } = groupedFixtures();
    terminals.push({ address: 'nested', parent: 't3', state: 'live', status: 'idle', labels: {} });
    const { view } = await agentsView({ agents: () => mains, terminals: () => terminals, spaces: () => spaces }, new Map([['agents.sort', 'grouped']]));
    const nodes = () => all(view.render({}));
    const caret = nodes().find(node => node.id === 'child-fold-run-one');
    expect(caret).toBeDefined();
    expect(nodes().some(node => node.id === 'sub-nested')).toBe(true);
    caret!.click!({}, { stop_propagation() {}, notify() {} });
    expect(nodes().some(node => node.id === 'sub-nested')).toBe(false);
    expect(nodes().find(node => node.id === 'thread-icon-run-one')?.calls).toContainEqual(['left', [69]]);
    expect(nodes().find(node => node.id === 'thread-icon-t4')?.calls).toContainEqual(['left', [69]]);
    nodes().find(node => node.id === 'child-fold-run-one')!.click!({}, { stop_propagation() {}, notify() {} });
    expect(nodes().some(node => node.id === 'sub-nested')).toBe(true);
  });

  it('connects the final live child through a finished toggle before ending the parent line', async () => {
    const { spaces, mains, terminals } = groupedFixtures();
    terminals.push({ address: 'done', parent: 't1', state: 'finished', status: 'done', finishedAt: Date.now() - 1000, labels: { 'spider.kind': 'subagent-viewer', 'spider.run': 'done' } } as any);
    const { view } = await agentsView({ agents: () => mains, terminals: () => terminals, spaces: () => spaces }, new Map([['agents.sort', 'grouped']]));
    const nodes = all(view.render({}));
    const subtree = (id: string) => nodes.find(node => node.id === id)!.children.flatMap(all);
    expect(subtree('sub-console:alpha.invalid/c1').some(node => call(node, 'left')?.[0] === 49.5 && call(node, 'bottom')?.[0] === 0)).toBe(true);
    const joins = subtree('finished-toggle-t1').filter(node => call(node, 'border_b'));
    expect(joins).toHaveLength(1);
    expect((call(joins[0], 'left')![0] as number) + (call(joins[0], 'w')![0] as number)).toBe(71);
    expect(subtree('finished-toggle-t1').some(node => call(node, 'left')?.[0] === 49.5 && call(node, 'bottom'))).toBe(false);
  });

  it('group headings put the fold caret on the left and omit open counts', async () => {
    const { spaces, mains, terminals } = groupedFixtures();
    const { view } = await agentsView({ agents: () => mains, terminals: () => terminals, spaces: () => spaces }, new Map([['agents.sort', 'grouped']]));
    const heading = () => all(view.render({})).find(node => node.id === 'sp-s1')!;
    const cx = { stop_propagation() {}, notify() {} };
    for (const [open, icon, tooltip] of [[true, 'down', 'Hide agents'], [false, 'right', 'Show agents']] as const) {
      const nodes = [heading(), ...heading().children.flatMap(all)];
      const carets = nodes.filter(node => node.svg?.includes('chevron-'));
      expect(carets.map(node => node.svg)).toEqual([`mods/workspace-chrome/chevron-${icon}.svg`]);
      expect(call(carets[0], 'size')).toEqual([11]);
      expect(nodes.find(node => call(node, 'tooltip')?.[0] === tooltip)).toBeDefined();
      expect(nodes.indexOf(carets[0])).toBeLessThan(nodes.findIndex(node => node.svg?.includes('/space-')));
      if (open) expect(nodes.some(node => node.id?.startsWith('group-count-'))).toBe(false);
      heading().click!({}, cx);
    }
    expect(view.folded.has('sp-s1')).toBe(false);
  });

  it('open heading connects its icon column to the first agent thread', async () => {
    const { spaces, mains, terminals } = groupedFixtures();
    const { view } = await agentsView({ agents: () => mains, terminals: () => terminals, spaces: () => spaces }, new Map([['agents.sort', 'grouped']]));
    const heading = all(view.render({})).find(node => node.id === 'sp-s1')!;
    const connector = heading.children.flatMap(all).find(node => call(node, 'top')?.[0] === 26)!;
    expect(connector).toBeDefined();
    expect(call(connector, 'border_l')).toEqual([1]);
    expect(call(connector, 'left')).toEqual([23.5]);
    view.folded.add('sp-s1');
    const folded = all(view.render({})).find(node => node.id === 'sp-s1')!;
    expect(folded.children.flatMap(all).some(node => call(node, 'border_l'))).toBe(false);
  });

  it('open group threads end at the last agent and continue around nested children', async () => {
    const { spaces, mains, terminals } = groupedFixtures();
    const { view } = await agentsView({ agents: () => mains, terminals: () => terminals, spaces: () => spaces }, new Map([['agents.sort', 'grouped']]));
    const nodes = all(view.render({}));
    const lines = (id: string) => {
      const row = nodes.find(node => node.id === id)!;
      return [row, ...row.children.flatMap(all)].filter(node => call(node, 'border_l') && call(node, 'left')?.[0] === 23.5);
    };
    expect(lines('ag-t1').some(node => call(node, 'bottom')?.[0] === 0)).toBe(true);
    expect(lines('ag-t1').some(node => call(node, 'border_b'))).toBe(true);
    expect(lines('ag-t2').some(node => call(node, 'border_b'))).toBe(true);
    expect(lines('ag-t2').some(node => call(node, 'bottom')?.[0] === 0)).toBe(false);
    expect(lines('sub-run-one').some(node => call(node, 'bottom')?.[0] === 0)).toBe(true);
    expect(lines('sub-run-one').some(node => call(node, 'border_b'))).toBe(false);
    expect(nodes.find(node => node.id === 'sub-run-one')!.children.flatMap(all).some(node => call(node, 'border_b') && call(node, 'left')?.[0] === 49.5)).toBe(true);
  });

  it('group thread continues through a finished-child toggle', async () => {
    const { spaces, mains, terminals } = groupedFixtures();
    terminals.push({ address: 't6', parent: 't1', state: 'finished', status: 'done', finishedAt: Date.now() - 1000, labels: { 'spider.kind': 'subagent-viewer', 'spider.run': 'finished' } } as any);
    const { view } = await agentsView({ agents: () => mains, terminals: () => terminals, spaces: () => spaces }, new Map([['agents.sort', 'grouped']]));
    const toggle = all(view.render({})).find(node => node.id === 'finished-toggle-t1')!;
    expect(toggle).toBeDefined();
    expect(toggle.children.flatMap(all).some(node => call(node, 'border_l') && call(node, 'bottom')?.[0] === 0)).toBe(true);
  });

  it('folded group counts match folded agent counts and pills open the group', async () => {
    const { spaces, mains, terminals } = groupedFixtures();
    const { view } = await agentsView({ agents: () => mains, terminals: () => terminals, spaces: () => spaces }, new Map([['agents.sort', 'grouped']]));
    confirmViewer(view, terminals[0]);
    view.folded.add('t1'); view.folded.add('sp-s1');
    const nodes = () => all(view.render({}));
    const pill = (kind: string) => nodes().find(node => node.id === `group-count-${kind}-sp-s1`);
    const expected = [['agents', '2', '2 agents', 'mods/spider-tabs/spider.svg'], ['subagents', '2', '2 subagents', 'mods/spider-agents/bot.svg'], ['consoles', '1', '1 console', 'mods/workspace-chrome/terminal.svg']];
    for (const [kind, count, tooltip, icon] of expected) {
      const p = pill(kind)!;
      expect(p).toBeDefined();
      expect(p.children).toContain(count);
      expect(call(p, 'tooltip')).toEqual([tooltip]);
      expect(call(p, 'rounded')).toEqual([999]);
      expect(call(p, 'bg')).toEqual([palette.hover]);
      expect(p.children.flatMap(all).some(node => node.svg === icon && call(node, 'size')?.[0] === 11)).toBe(true);
    }
    expect(call(pill('subagents')!, 'text_color')).toEqual([palette.blocked]);
    const heading = nodes().find(node => node.id === 'sp-s1')!;
    const ids = heading.children.flatMap(all).map(node => node.id);
    expect(ids.indexOf('group-count-agents-sp-s1')).toBeLessThan(ids.indexOf('group-count-subagents-sp-s1'));
    expect(ids.indexOf('group-count-subagents-sp-s1')).toBeLessThan(ids.indexOf('group-count-consoles-sp-s1'));
    const cx = { stop_propagation() {}, notify() {} };
    pill('consoles')!.click!({}, cx);
    expect(view.folded.has('sp-s1')).toBe(false);
    expect(nodes().find(node => node.id === 'fold-t1')?.children).toContain('2');
    expect(nodes().find(node => node.id === 'console-count-t1')?.children).toContain('1');
    terminals.splice(0, terminals.length); view.spiderFeeds[0].runs = { rows: [], total: 0, truncated: false }; view.folded.add('sp-s1');
    expect(pill('subagents')).toBeUndefined();
    expect(pill('consoles')).toBeUndefined();
    expect(pill('agents')?.children).toContain('2');
  });

  it('folded headings spin for a working descendant even when the owner is idle', async () => {
    const { spaces, mains, terminals } = groupedFixtures();
    terminals.splice(3, 2);
    terminals.push({ address: 't5', parent: 't4', state: 'live', status: 'working', labels: { 'spider.kind': 'subagent-viewer', 'spider.run': 'run-two' } });
    const { view } = await agentsView({ agents: () => mains, terminals: () => terminals, spaces: () => spaces }, new Map([['agents.sort', 'grouped']]));
    confirmViewer(view, terminals[terminals.length - 1]);
    view.folded.add('sp-s1');
    const heading = all(view.render({})).find(node => node.id === 'sp-s1')!;
    const nodes = heading.children.flatMap(all);
    expect(nodes.some(node => call(node, 'frames'))).toBe(true);
    expect(nodes.findIndex(node => call(node, 'frames'))).toBeGreaterThan(nodes.findIndex(node => node.id === 'group-count-consoles-sp-s1'));
    view.spiderFeeds[0].runs = { rows: [], total: 0, truncated: false };
    const unknown = all(view.render({})).find(node => node.id === 'sp-s1')!;
    expect(unknown.children.flatMap(all).some(node => call(node, 'frames'))).toBe(false);
  });

  it('pinned headings use the grouped caret and counts without a space shape', async () => {
    const { spaces, mains, terminals } = groupedFixtures();
    const pinned = [{ ...mains[0], pinned: true }];
    const { view } = await agentsView({ agents: () => pinned, terminals: () => terminals, spaces: () => spaces }, new Map([['agents.sort', 'grouped']]));
    confirmViewer(view, terminals[0]);
    const heading = () => all(view.render({})).find(node => node.id === 'pinned')!;
    let nodes = heading().children.flatMap(all);
    expect(nodes.some(node => node.svg === 'mods/workspace-chrome/chevron-down.svg')).toBe(true);
    expect(nodes.some(node => node.svg?.includes('/space-'))).toBe(false);
    expect(nodes.some(node => node.id?.startsWith('group-count-'))).toBe(false);
    const pinnedRow = all(view.render({})).find(node => node.id === 'ag-t1')!;
    expect(pinnedRow.children.flatMap(all).some(node => call(node, 'border_b'))).toBe(true);
    heading().click!({}, { stop_propagation() {}, notify() {} }); nodes = heading().children.flatMap(all);
    expect(nodes.some(node => node.svg === 'mods/workspace-chrome/chevron-right.svg')).toBe(true);
    expect(nodes.find(node => node.id === 'group-count-agents-pinned')?.children).toContain('1');
    expect(nodes.find(node => node.id === 'group-count-subagents-pinned')?.children).toContain('2');
    expect(nodes.find(node => node.id === 'group-count-consoles-pinned')?.children).toContain('1');
    expect(call(nodes.find(node => node.id === 'group-count-agents-pinned')!, 'tooltip')).toEqual(['1 agent']);
    expect(call(nodes.find(node => node.id === 'group-count-consoles-pinned')!, 'tooltip')).toEqual(['1 console']);
    terminals.splice(1, 1);
    nodes = heading().children.flatMap(all);
    expect(call(nodes.find(node => node.id === 'group-count-subagents-pinned')!, 'tooltip')).toEqual(['1 subagent']);
  });

  it('shows the same space shape in spaces and both agent views', async () => {
    const colors = { ...palette, ansi2: '#50fa7b', ansi4: '#82aaff', ansi5: '#c792ea', ansi6: '#8be9fd', ansi12: '#d6acff', ansi13: '#ff92df' };
    const spaces = [{ id: 's1', name: 'space-00', tabs: [{ id: 'tab', name: 'charlie', named: true }] }];
    const main = { address: 't1', pane: 'p1', tab: 'tab', space: 's1', space_name: 'space-00', status: 'working', seq: 1, title: 'charlie', program: { key: 'pi', name: 'pi', icon: 'pi.svg', agent: true } };
    const clones = await applyLookPatches(await currentClones(), shippedPatches as LookPatchSet);
    const Spaces = loadView(clones.spaces.files['main.js'], { spaces: () => spaces, panes: () => [], theme: () => colors, props: () => props, shared: () => null, setShared: () => {}, run: () => {} });
    const spaceView = new Spaces();
    const spaceRow = spaceView.row({ w: spaces[0], i: 0, g: null, tree: null }, colors);
    const nodes = (root: unknown): Node[] => data.has(root as object) ? all(root) : [root as Node, ...(root as Node).children.flatMap(all)];
    const mark = (root: unknown) => nodes(root).find(node => node.svg === 'mods/spider-agents/space-triangle.svg');
    expect(mark(spaceRow)).toBeDefined();
    expect(call(mark(spaceRow)!, 'text_color')).toEqual([colors.muted]);
    const store = new Map<string, unknown>();
    const { view } = await agentsView({ agents: () => [main], spaces: () => spaces, theme: () => colors }, store);
    let root = view.render({});
    let row = all(root).find(node => node.id === 'ag-t1')!;
    expect(mark(row)).toBeDefined();
    expect(call(mark(row)!, 'tooltip')).toEqual(['space-00']);
    expect(nodes(row).flatMap(node => node.children)).not.toContain('space-00');
    store.set('agents.sort', 'grouped'); root = view.render({});
    const heading = all(root).find(node => node.id === 'sp-s1')!;
    expect(mark(heading)).toBeDefined();
    expect(call(mark(heading)!, 'text_color')).toEqual([colors.muted]);
    store.set('agents.sort', 'priority'); root = view.render({});
    row = all(root).find(node => node.id === 'ag-t1')!;
    expect(call(mark(row)!, 'text_color')).toEqual([colors.muted]);
    expect(nodes(heading).flatMap(node => node.children)).toContain('space-00');
  });

  it('renders session names as plain monospace text without a pill in both sort views', async () => {
    const colors = { ...palette, ansi2: '#50fa7b', ansi4: '#82aaff', ansi5: '#c792ea', ansi6: '#8be9fd', ansi12: '#d6acff', ansi13: '#ff92df' };
    const main = { address: 't1', pane: 'p1', tab: 'tab', space: 's1', space_name: 'sample', status: 'working', seq: 1, title: 'charlie', program: { key: 'pi', name: 'pi', icon: 'pi.svg', agent: true } };
    const store = new Map<string, unknown>();
    const { view } = await agentsView({ agents: () => [main], spaces: () => [{ id: 's1', name: 'sample', tabs: [{ id: 'tab', name: 'charlie', named: true }] }], theme: () => colors }, store);
    for (const sort of ['priority', 'grouped']) {
      store.set('agents.sort', sort);
      const row = all(view.render({})).find(node => node.id === 'ag-t1')!;
      const name = [row, ...row.children.flatMap(all)].find(node => node.children.includes('charlie') || node.children.includes('· charlie'))!;
      expect(call(name, 'bg')).toBeUndefined();
      expect(call(name, 'rounded')).toBeUndefined();
      expect(call(name, 'text_color')).toEqual([colors.foreground]);
      expect(call(name, 'font_family')).toEqual(['CaskaydiaCove Nerd Font']);
    }
  });

  it('renders unreachable rows dim and disables opening until the machine is ready', async () => {
    let state: 'unavailable' | 'ready' = 'unavailable';
    const commands: unknown[] = [];
    const terminals = [
      { address: 'alpha.invalid/c1', parent: 't1', state: 'live', status: 'idle', labels: { 'spider.kind': 'remote-console', 'spider.machine': 'alpha.invalid' } },
      { address: 'alpha.invalid/job', parent: 't1', state: 'live', status: 'working', labels: { 'spider.kind': 'exec', 'spider.job': 'job', 'spider.machine': 'alpha.invalid' } },
      { address: 'alpha.invalid/v1', parent: 't1', state: 'live', status: 'working', labels: { 'spider.kind': 'subagent-viewer', 'spider.run': 'run-one' } },
    ];
    const { view } = await agentsView({ agents: () => [{ address: 't1', status: 'idle', seq: 1, title: 'alpha' }], terminals: () => terminals,
      machines: () => [{ name: 'alpha.invalid', layout: state }], run: (...args: unknown[]) => commands.push(args) });
    view.expandedConsoles = new Set(['console:alpha.invalid/c1']);
    const render = () => all(view.render({}));
    let nodes = render();
    for (const id of ['sub-console:alpha.invalid/c1', 'sub-job', 'sub-run-one']) {
      const row = nodes.find(node => node.id === id)!;
      expect(row).toBeDefined();
      const contents = row.children.flatMap(all);
      const chip = contents.find(node => node.children.includes('\uE3E3') && call(node, 'accessibility_label')?.[0] === 'Unreachable')!;
      expect(chip).toBeDefined();
      expect(call(chip, 'text_color')).toEqual([palette.dim]);
      expect(call(chip, 'tooltip')).toEqual(['Unreachable']);
      expect(row.click).toBeUndefined();
      expect(call(row, 'on_mouse_down')).toBeUndefined();
      row.click?.({}, { spawn: (fn: Function) => fn({ notify() {} }), notify() {} });
    }
    expect(commands).toEqual([]);
    expect(nodes.some(node => node.children.includes('alpha.invalid') && String(call(node, 'tooltip')?.[0]).includes('Agent console on alpha.invalid'))).toBe(true);
    state = 'ready'; nodes = render();
    expect(nodes.filter(node => call(node, 'accessibility_label')?.[0] === 'Unreachable')).toHaveLength(0);
    for (const id of ['sub-console:alpha.invalid/c1', 'sub-job', 'sub-run-one']) {
      const row = nodes.find(node => node.id === id)!;
      expect(row.click).toBeTypeOf('function');
      expect(call(row, 'on_mouse_down')?.[0]).toBe('right');
    }
  });

  it('excludes unavailable children from folded agent and space counts and restores them on reconnect', async () => {
    let state: 'unavailable' | 'ready' = 'unavailable';
    const spaces = [{ id: 's1', name: 'work', tabs: [] }];
    const mains = [{ address: 't1', pane: 'p1', space: 's1', space_name: 'work', status: 'idle', seq: 1, title: 'alpha' }];
    const terminals = [
      { address: 'alpha.invalid/c1', parent: 't1', state: 'live', status: 'idle', labels: { 'spider.kind': 'remote-console', 'spider.machine': 'alpha.invalid' } },
      { address: 'alpha.invalid/v1', parent: 't1', state: 'live', status: 'working', labels: { 'spider.kind': 'subagent-viewer', 'spider.run': 'run-one' } },
    ];
    const { view } = await agentsView({ agents: () => mains, terminals: () => terminals, spaces: () => spaces, machines: () => [{ name: 'alpha.invalid', layout: state }] }, new Map([['agents.sort', 'grouped']]));
    confirmViewer(view, terminals[1]);
    view.folded.add('t1');
    const nodes = () => all(view.render({}));
    expect(nodes().find(node => node.id === 'console-count-t1')).toBeUndefined();
    expect(nodes().find(node => node.id === 'fold-t1')).toBeUndefined();
    view.folded.add('sp-s1');
    expect(nodes().find(node => node.id === 'group-count-consoles-sp-s1')).toBeUndefined();
    expect(nodes().find(node => node.id === 'group-count-subagents-sp-s1')).toBeUndefined();
    state = 'ready';
    expect(nodes().find(node => node.id === 'group-count-consoles-sp-s1')?.children).toContain('1');
    expect(nodes().find(node => node.id === 'group-count-subagents-sp-s1')?.children).toContain('1');
    view.folded.delete('sp-s1');
    expect(nodes().find(node => node.id === 'console-count-t1')?.children).toContain('1');
    expect(nodes().find(node => node.id === 'fold-t1')?.children).toContain('1');
  });

  it('does not show activity spinners for unknown viewers or a closed feed', async () => {
    const now = Date.now();
    const viewer = (id: string) => ({ address: `viewer-${id}`, parent: 't1', state: 'live', status: 'working',
      labels: { 'spider.kind': 'subagent-viewer', 'spider.session': 'session', 'spider.run': id } });
    const terminals = [viewer('unknown-run'), viewer('known-run')];
    const current = { sessionId: 'session', generation: 'gen', lifecycle: 'closed', updatedAt: now,
      owner: { terminal: { address: 't1' } }, ipc: null,
      runs: { rows: [{ id: 'known-run', ownerSessionId: 'session', name: 'Worker', status: 'running', viewer: null, finishedAt: null }] } };
    const { view } = await agentsView({ agents: () => [{ address: 't1', status: 'idle', seq: 1, title: 'parent' }], terminals: () => terminals });
    view.spiderFeeds = [current];
    const nodes = () => all(view.render({}));
    const child = (id: string) => nodes().find(node => node.id === `sub-${id}`)!;
    const content = (id: string) => child(id).children.flatMap(all);
    expect(content('unknown-run').some(node => node.children.includes('Unknown'))).toBe(true);
    expect(content('known-run').some(node => node.children.includes('Disconnected'))).toBe(true);
    for (const id of ['unknown-run', 'known-run']) expect(content(id).some(node => call(node, 'frames'))).toBe(false);
    view.spiderFeeds = [{ ...current, generation: 'next', lifecycle: 'live' }];
    expect(content('known-run').some(node => call(node, 'frames'))).toBe(true);
    view.spiderFeeds = [{ ...current, generation: 'next', lifecycle: 'live',
      runs: { rows: [{ ...current.runs.rows[0], status: 'done', finishedAt: now - 1 }] } }];
    view.spiderShowFinished = new Set(['t1']);
    expect(content('known-run').some(node => call(node, 'frames'))).toBe(false);
  });

  it('opens the saved view and its right-click menu when the old viewer machine is unavailable', async () => {
    const opened: any[] = [], requests: any[] = [];
    const now = Date.now(), viewer = { address: 'alpha.invalid/v1', parent: 't1', state: 'live', status: 'working', labels: { 'spider.kind': 'subagent-viewer', 'spider.session': 'session', 'spider.run': 'run-one' } };
    const feed = { sessionId: 'session', generation: 'gen', lifecycle: 'live', updatedAt: now, owner: { terminal: { address: 't1' } }, ipc: { address: '/fixture/socket', capabilityFile: '/fixture/cap' },
      runs: { rows: [{ id: 'run-one', ownerSessionId: 'session', name: 'Worker', status: 'done', viewer: viewer.address, finishedAt: now - 1 }] } };
    const { view } = await agentsView({ agents: () => [{ address: 't1', status: 'idle', seq: 1, title: 'alpha' }], terminals: () => [viewer],
      machines: () => [{ name: 'alpha.invalid', layout: 'unavailable' }], props: () => ({ ...props, nodePath: 'node', cliPath: 'cli' }),
      openOverlay: (spec: unknown) => opened.push(spec), exec: async (_binary: string, args: string[]) => { const request = JSON.parse(args[args.indexOf('--request') + 1]); requests.push(request); return { code: 0, stdout: JSON.stringify({ ok: true, op: request.op }), stderr: '' }; } });
    view.spiderFeeds = [feed]; view.spiderShowFinished = new Set(['t1']);
    const row = all(view.render({})).find(node => node.id === 'sub-run-one')!;
    expect(row.click).toBeTypeOf('function');
    expect(call(row, 'on_mouse_down')?.[0]).toBe('right');
    (call(row, 'on_mouse_down')![1] as Function)({}, { stop_propagation() {} });
    expect(opened[0].props.moveMenu).toMatchObject({ kind: 'subagent', key: 'run-one', retained: true, action: { kind: 'ipc' } });
    await row.click!({}, { spawn: (fn: Function) => fn({ notify() {} }), notify() {} });
    expect(requests).toMatchObject([{ op: 'openRun', runId: 'run-one' }]);
  });

  it('ignores a listed unreachable viewer for fold colour and priority until its machine is ready', async () => {
    let state: 'unavailable' | 'ready' = 'unavailable';
    const order: string[][] = [];
    const mains = [
      { address: 't1', space: 's1', space_name: 'work', status: 'idle', seq: 1, title: 'parent' },
      { address: 't3', space: 's1', space_name: 'work', status: 'done', seq: 2, title: 'other' },
      // A stale viewer can remain in agents() when it is absent from terminals().
      { address: 'alpha.invalid/v1', space: 's1', space_name: 'work', status: 'blocked', seq: 3, title: 'stale viewer' },
    ];
    const terminals = [{ address: 't2', parent: 't1', state: 'live', status: 'working', labels: {} }];
    const feed = { sessionId: 'session', generation: 'gen', lifecycle: 'live', updatedAt: Date.now(), owner: { terminal: { address: 't1' } }, ipc: { address: '/fixture/socket', capabilityFile: '/fixture/cap' },
      runs: { rows: [{ id: 'run-one', ownerSessionId: 'session', name: 'Worker', status: 'running', viewer: 'alpha.invalid/v1', finishedAt: null }] } };
    const store = new Map<string, unknown>([['agents.sort', 'grouped']]);
    const { view } = await agentsView({ agents: () => mains, terminals: () => terminals, spaces: () => [{ id: 's1', name: 'work', tabs: [] }],
      machines: () => [{ name: 'alpha.invalid', layout: state }], setAgentOrder: (value: string[]) => order.push(value) }, store);
    view.spiderFeeds = [feed]; view.folded.add('t1');
    const foldColor = () => call(all(view.render({})).find(node => node.id === 'fold-t1')!, 'text_color');
    expect(foldColor()).toEqual([palette.working]);
    state = 'ready'; expect(foldColor()).toEqual([palette.blocked]);
    store.set('agents.sort', 'priority'); state = 'unavailable'; view.render({});
    expect(order.at(-1)!.indexOf('t3')).toBeLessThan(order.at(-1)!.indexOf('t1'));
    state = 'ready'; view.render({});
    expect(order.at(-1)!.indexOf('t1')).toBeLessThan(order.at(-1)!.indexOf('t3'));
  });

  it('counts a subagent and native child separately from a console and its commands', async () => {
    const terminals: any[] = [
      { address: 't2', parent: 't1', state: 'live', status: 'working', labels: { 'spider.kind': 'subagent-viewer', 'spider.run': 'run-one' } },
      { address: 't3', parent: 't1', state: 'live', status: 'working', labels: {} },
      { address: 'alpha.invalid/c1', parent: 't1', state: 'live', status: 'idle', labels: { 'spider.kind': 'remote-console', 'spider.machine': 'alpha.invalid' } },
      ...['job-one', 'job-two'].map(id => ({ address: `alpha.invalid/${id}`, parent: 't1', state: 'live', status: id === 'job-one' ? 'blocked' : 'working', labels: { 'spider.kind': 'exec', 'spider.job': id, 'spider.machine': 'alpha.invalid' } })),
    ];
    const { view } = await agentsView({ agents: () => [{ address: 't1', pane: 'p1', title: 'alpha', status: 'working', seq: 1 }], terminals: () => terminals });
    confirmViewer(view, terminals[0]);
    view.folded.add('t1');
    const pill = (id: string) => all(view.render({})).find(node => node.id === id);
    expect(pill('fold-t1')?.children).toContain('2');
    expect(call(pill('fold-t1')!, 'tooltip')).toEqual(['2 subagents']);
    expect(call(pill('fold-t1')!, 'text_color')).toEqual([palette.blocked]);
    expect(pill('console-count-t1')?.children).toContain('1');
    terminals.push({ address: 'beta.invalid/job-three', parent: 't1', state: 'live', status: 'working', labels: { 'spider.kind': 'exec', 'spider.job': 'job-three', 'spider.machine': 'beta.invalid' } });
    expect(pill('fold-t1')?.children).toContain('3');
    expect(pill('console-count-t1')?.children).toContain('1');
    terminals.splice(0, terminals.length, terminals[2]); view.spiderFeeds[0].runs = { rows: [], total: 0, truncated: false };
    expect(pill('fold-t1')).toBeUndefined();
    expect(pill('console-count-t1')?.children).toContain('1');
  });

  it('counts only live consoles including nested consoles on a collapsed owner', async () => {
    const mains = [{ address: 't1', status: 'working', seq: 1, title: 'alpha' }, { address: 't9', status: 'working', seq: 2, title: 'beta' }];
    const terminals = [
      { address: 't2', parent: 't1', state: 'live', status: 'working', labels: { 'spider.kind': 'subagent-viewer', 'spider.run': 'run-one' } },
      { address: 'alpha.invalid/c1', parent: 't1', state: 'live', status: 'idle', labels: { 'spider.kind': 'remote-console', 'spider.machine': 'alpha.invalid' } },
      { address: 'beta.invalid/c2', parent: 't2', state: 'live', status: 'idle', labels: { 'spider.kind': 'remote-console', 'spider.machine': 'beta.invalid', 'spider.run': 'run-one' } },
      { address: 'alpha.invalid/c3', parent: 't1', state: 'finished', status: 'done', exitCode: 0, reason: 'exited', finishedAt: Date.now() - 1000, labels: { 'spider.kind': 'remote-console', 'spider.machine': 'alpha.invalid' } },
    ];
    const { view } = await agentsView({ agents: () => mains, terminals: () => terminals });
    view.folded.add('t1'); view.folded.add('t9');
    let rendered = all(view.render({}));
    const pill = rendered.find(node => node.id === 'console-count-t1');
    expect(pill).toBeDefined();
    expect(pill!.children).toContain('2');
    expect(pill!.children.flatMap(all).some(node => node.svg === 'mods/workspace-chrome/terminal.svg' && call(node, 'size')?.[0] === 11)).toBe(true);
    expect(call(pill!, 'rounded')).toEqual([999]);
    expect(rendered.find(node => node.id === 'console-count-t9')).toBeUndefined();
    pill!.click!({}, { stop_propagation() {}, notify() {} });
    expect(view.folded.has('t1')).toBe(false);
    rendered = all(view.render({}));
    expect(rendered.find(node => node.id === 'console-count-t1')).toBeUndefined();
  });

  it('uses the spider mark for pi agents and keeps other program icons', async () => {
    const mains = [
      { address: 't1', status: 'working', seq: 1, title: 'alpha', program: { key: 'pi', name: 'pi', icon: 'pi.svg', agent: true } },
      { address: 't2', status: 'working', seq: 2, title: 'beta', program: { key: 'node', name: 'node', icon: 'node.svg', tint: true, agent: true } },
    ];
    const { view } = await agentsView({ agents: () => mains });
    const nodes = all(view.render({}));
    const mark = nodes.find(node => node.svg === 'mods/spider-tabs/spider.svg');
    expect(mark).toBeDefined();
    expect(call(mark!, 'size')).toEqual([11]);
    const slot = nodes.find(node => node.children.some(child => data.get(child as object) === mark));
    expect(call(slot!, 'size')).toEqual([14]);
    expect(call(mark!, 'text_color')).toEqual([palette.muted]);
    expect(nodes.some(node => node.svg === 'pi.svg')).toBe(false);
    const other = nodes.find(node => node.svg === 'node.svg' && call(node, 'size')?.[0] === 14);
    expect(other).toBeDefined();
    expect(call(other!, 'text_color')).toEqual([palette.foreground]);
  });

  it('does not render a Machines section for configured machines', async () => {
    const { view } = await agentsView();
    const rendered = all(view.render({}));
    expect(rendered.map(node => node.id)).not.toContain('spider-machines');
    expect(rendered.some(node => node.id?.startsWith('machine-row-'))).toBe(false);
    expect(texts(view.render({}))).not.toContain('Machines');
  });

  it('does not poll machine inventory when the sidebar starts', async () => {
    const calls: string[][] = [], timers: number[] = [], tasks: Promise<unknown>[] = [];
    const { view } = await agentsView({ hc: async (argv: string[]) => { calls.push(argv); return { code: 0, stdout: '{}', stderr: '' }; } });
    const cx = { spawn: (f: (cx: unknown) => Promise<unknown>) => { const task = f(cx); tasks.push(task); return task; }, notify: () => {}, timer: { every: (ms: number) => { timers.push(ms); } } };
    view.init({}, cx); await Promise.all(tasks);
    expect(calls).toEqual([]);
    expect(timers).not.toContain(15000);
  });

  it('keeps the Agents header and omits machine rows and their status controls', async () => {
    const { view } = await agentsView();
    const root = view.render({}), nodes = all(root);
    expect(texts(root)).toContain('Agents');
    expect(texts(root)).not.toContain('Machines');
    expect(nodes.some(node => node.svg === 'mods/workspace-chrome/server.svg')).toBe(false);
    expect(configured.map(machine => Boolean(nodes.find(node => node.id === `machine-row-${machine.name}`)))).toEqual([false, false, false, false]);
  });

  it('does not read or modify saved filters when a sidebar renders', async () => {
    const saved = { machine: 'beta.invalid', agent: null };
    const store = new Map<string, unknown>([['spider.agents.filters/spider-agents', saved]]);
    const { view } = await agentsView({}, store);
    const rendered = all(view.render({}));
    expect(store.get('spider.agents.filters/spider-agents')).toEqual(saved);
    expect(rendered.some(node => node.id === 'agents-filter-machine')).toBe(false);
    expect(rendered.some(node => node.id?.startsWith('machine-row-'))).toBe(false);
  });

  it('has no Clear control in either sidebar width even with a stored filter', async () => {
    const store = new Map<string, unknown>([['spider.agents.filters/spider-agents', { machine: 'alpha.invalid', agent: null }]]);
    for (const width of [268, 44]) {
      const { view } = await agentsView({ layout: () => ({ id: 'sidebar', size: { px: width } }) }, store);
      const nodes = all(view.render({}));
      expect(nodes.some(node => node.id === 'agents-filter-machine-clear' || node.id === 'agents-clear-filters')).toBe(false);
    }
  });

  it('no configured machines, no section; a narrow sidebar hides it', async () => {
    const { view } = await agentsView({ props: () => ({ ...props, machines: [] }) });
    expect(section(view.render({}))).toBeUndefined();
    const narrow = await agentsView({ layout: () => ({ id: 'sidebar', size: { px: 44 } }) });
    expect(section(narrow.view.render({}))).toBeUndefined();
  });

  it('retains the native group-by-space sort option', async () => {
    const store = new Map<string, unknown>(), closed: unknown[] = [];
    const { view } = await agentsView({ props: () => ({ ...props, sortMenu: true, overlay: 'sort-popup' }),
      closeOverlay: (id: unknown) => closed.push(id) }, store);
    const menu = all(view.render({}));
    expect(menu.some(node => node.children.includes('Grouped by space'))).toBe(true);
    menu.find(node => node.id === 'sort-grouped')!.click!();
    expect(store.get('agents.sort')).toBe('grouped');
    expect(closed).toEqual(['sort-popup']);
  });
});
