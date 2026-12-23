// SPDX-License-Identifier: MIT
import { expect, test, vi } from 'vitest';
import { readFile } from 'node:fs/promises';
import * as connections from '../../assets/agents/connections.js';
import * as paneState from '../../assets/shared/pane-service-state.js';
import * as navigation from '../../assets/shared/navigation.js';
import * as quickExit from '../../assets/agents/quick-exit.js';
// @ts-expect-error Herdr loads this asset directly.
import * as moveProgress from '../../assets/shared/move-progress.js';
import * as sound from '../../assets/mods/spider-panel/sound.js';
import * as children from '../../assets/agents/children.js';
import * as sharedFeed from '../../assets/shared/feed.js';
import { HerdrLabelContract } from '../contracts.js';
import type { SessionFeed } from '../contracts.js';
import { runPanelScene } from './acceptance/i.js';

export const panelFeed = (id = 'planner'): SessionFeed => ({
  version: 2, sessionId: id as never, generation: 'generation' as never, revision: 1, updatedAt: Date.now(),
  owner: { sessionId: id as never, generation: 'generation' as never,
    terminal: { coreId: 'core' as never, terminalId: 't1' as never, address: 't1' as never, socket: '/fixture/core.sock', sessionNamespace: 'fixture' },
    cwd: '/fixture', sessionFile: null, name: id },
  placement: null, lifecycle: 'live', status: { native: 'blocked', effective: 'blocked', message: 'Approve?' },
  runs: { rows: [], total: 0, truncated: false }, ledger: { ready: true, active: 0, paused: 0, ended: 0, due: 0, review: 0, total: 0, staleReport: false, rows: [], truncated: false }, triggers: [],
  pace: { scope: 'shared', used: null, budget: null, projected: null, remaining: null, periodStart: null, periodEnd: null, updatedAt: null, unavailableReason: 'No counters' },
  approvals: [], notifications: [], ipc: { address: '/fixture/ipc', capabilityFile: '/fixture/capability' }, errors: [],
});

test('unplaced sessions follow their actual panes between spaces without an automatic card', async () => {
  const result = await runPanelScene<{ sessions: string[][]; waiting: string[][] }>(`
    const a=JSON.parse(files[0]);a.updatedAt=Date.now();files[0]=JSON.stringify(a);
    const b=JSON.parse(files[0]);b.sessionId=b.owner.sessionId='reviewer';b.owner.name='reviewer';
    b.owner.terminal.address=b.owner.terminal.terminalId='t2';b.placement={spaceId:'other',spaceName:'other',spaceOrder:0,tabId:null};files.push(JSON.stringify(b));
    let active='one';api.spaces=()=>[{id:'one',active:active==='one',tabs:[{id:'tab-one'}]},{id:'two',active:active==='two',tabs:[{id:'tab-two'}]}];
    api.panes=()=>[{pane:'one-pane',terminal:'t1',tab:'tab-one'},{pane:'two-pane',terminal:'t2',tab:'tab-two'}];
    api.terminals=()=>[{address:'t1',state:'live',labels:{}},{address:'t2',state:'live',labels:{}}];initView(panel,cx);await tasks[0];
    const sessions=[],waiting=[];
    for(const space of ['one','two']) {active=space;const tree=panel.render(cx);
      sessions.push(texts(byId(tree,'spider-sessions')));waiting.push(texts(byId(tree,'spider-notifications')));}
    panel.close();console.log(JSON.stringify({sessions,waiting}));`, panelFeed());
  expect(result.sessions).toEqual([['Sessions', 'AIC', 'planner', '\u2013'], ['Sessions', 'AIC', 'reviewer', '\u2013']]);
  expect(result.waiting).toEqual([[], []]);
});


test('panel liveness refreshes within five seconds even when a healthy watch emits no events', async () => {
  const result = await runPanelScene<{ reloads: number[]; disconnected: string[]; now: number; watches: number }>(`
    let now=100000,watches=0;Date.now=()=>now;const reloads=[],disconnected=[];
    api.watchFolder=()=>{watches++;return new Promise(()=>{});};
    api.exec=async()=>{reloads.push(now);return {code:0,stdout:JSON.stringify({feeds:files,errors:[]}),stderr:''};};
    const heartbeat=()=>{const a=JSON.parse(files[0]);a.updatedAt=now;files[0]=JSON.stringify(a);};heartbeat();
    initView(panel,cx);await tasks[0];await drain();
    for(let i=0;i<30;i++){now+=2000;heartbeat();timers[0].f(cx);await drain();disconnected.push(...texts(panel.render(cx)).filter(text=>text.includes('Disconnected')));}
    panel.close();console.log(JSON.stringify({reloads,disconnected,now,watches}));`, panelFeed());
  const points = [...result.reloads, result.now];
  expect(Math.max(...points.slice(1).map((at, i) => at - points[i]!))).toBeLessThanOrEqual(5000);
  expect(result.disconnected).toEqual([]);
  expect(result.watches).toBe(1);
});

test('a failed panel watch polls at a bounded cadence, re-arms and resumes event-driven updates', async () => {
  const result = await runPanelScene<{ reloads: number[]; watches: string[]; waiting: string[]; state: string }>(`
    let now=100000;Date.now=()=>now;const reloads=[],watches=[];let wake;
    api.watchFolder=path=>{watches.push(path);if(watches.length<3)return Promise.reject(new Error('watch unavailable'));return new Promise(resolve=>{wake=resolve;});};
    api.exec=async()=>{reloads.push(now);return {code:0,stdout:JSON.stringify({feeds:files,errors:[]}),stderr:''};};
    const heartbeat=()=>{const a=JSON.parse(files[0]);a.updatedAt=now;files[0]=JSON.stringify(a);};heartbeat();
    initView(panel,cx);await tasks[0];await drain();
    for(let i=0;i<8;i++){now+=2000;heartbeat();timers[0].f(cx);await drain();}
    now+=2000;heartbeat();wake?.();for(let i=0;i<30;i++)await Promise.resolve();
    timers[0].f(cx);await drain();const tree=panel.render(cx);
    const head=byId(tree,'session-head-planner');const state=head.items[1].styles.tooltip[0];
    panel.close();console.log(JSON.stringify({reloads,watches,waiting:texts(byId(tree,'spider-notifications')),state}));`, panelFeed());
  expect(result.reloads).toEqual([100000, 100000, 104000, 108000, 112000, 116000, 118000]);
  expect(result.watches).toEqual(Array(4).fill('/fixture/feeds/sessions'));
  expect(result.waiting).toEqual([]);
  expect(result.state).toBe('planner');
});


test('the production sidebar re-arms a failed watch after its bounded fallback and receives later events', async () => {
  const source = await readFile(new URL('../../assets/mods/spider-agents/main.js', import.meta.url), 'utf8');
  let now = 10000, revision = 1, wake: (() => void) | undefined;
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
  const listings: number[] = [], watched: string[] = [], timers: { ms: number; tick(cx: unknown): void }[] = [];
  const ports = { ...children, ...sharedFeed, ...connections, ...paneState, ...navigation, ...quickExit, ...moveProgress, ...sound, View: class {}, herdr: { checking: () => false, settings: () => ({ zoom: 1 }) }, hc: async () => ({ code: 0, stdout: '{"machines":[]}' }), shared: () => null, setShared() {}, openOverlay() {}, closeOverlay() {}, spiderPlaySound() {}, spiderPostToast() {}, window: () => ({}), layout: () => ({}), globalThis: { window: { sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} }, viewport_size: () => ({ width: 900, height: 600 }) } }, nextCommand: async () => { throw new Error('fixture command stream closed'); },
    props: () => ({ labelContract: HerdrLabelContract, feedRoot: '/fixture/feeds', nodePath: '/fixture/node', cliPath: '/fixture/cli.mjs', paneServiceConfigured: true }),
    createFeedReader: () => ({ read: async () => { listings.push(now); return { feeds: [{ ...panelFeed(), revision }], errors: [] }; } }),
    exec: async () => { throw new Error('Unexpected reader process'); },
    watchFolder: (path: string) => { watched.push(path); const next: any = watched.length === 1 ? Promise.reject(new Error('ENOENT')) : new Promise<void>(resolve => { wake = resolve; }); next.cancel = () => {}; return next; },
    readTextFile: async () => { throw new Error('ENOENT'); },
    localStorage: { removeItem: () => {}, getItem: () => null, setItem() {} },
  };
  const code = source.replace(/^(?:\/\* spider-look:[a-z0-9-]+ \*\/)*import .*;\s*$/gm, '').replace('export default class ', 'class ').replaceAll('export function ', 'function ');
  const name = /class (\w+) extends View/.exec(code)![1];
  const Agents = new Function('ports', `const { ${Object.keys(ports).join(', ')} } = ports; ${code}; return ${name};`)(ports);
  const cx: any = { notify() {}, spawn: (fn: (cx: any) => Promise<unknown>) => fn(cx), timer: { after: () => ({ cancel() {} }), every: (ms: number, tick: (cx: unknown) => void) => { const timer = { ms, tick }; timers.push(timer); return { cancel() { const at = timers.indexOf(timer); if (at >= 0) timers.splice(at, 1); } }; } } };
  const settle = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
  try {
    const view = new Agents(); view.init({}, cx); await settle();
    for (let i = 0; i < 6; i++) { now += 5000; revision++; timers.filter(t => t.ms === 1000).forEach(t => t.tick(cx)); await settle(); }
    now += 5000; revision++; wake?.(); await settle(); timers.filter(t => t.ms === 1000).forEach(t => t.tick(cx)); await settle();
    expect(listings).toEqual([10000, 15000, 20000, 25000, 30000, 35000, 40000, 45000]);
    expect(watched).toEqual(Array(3).fill('/fixture/feeds/sessions'));
    expect(view.spiderFeeds[0].revision).toBe(8);
    // This fixture has no pane service, so only a feed error would be wrong here.
    expect(view.spiderFeedError).toBe('Pane service unavailable; run doctor');
  } finally { clock.mockRestore(); }
});


test('a disconnected machine raises no card and identity is queried only by explicit refresh', async () => {
  const result = await runPanelScene<{ rows: string[][]; configReads: number; before: unknown[]; hcCalls: unknown[] }>(`
    let now=100000,configReads=0,deliver;Date.now=()=>now;const hcCalls=[];
    props.labelContract=${JSON.stringify(HerdrLabelContract)};props.machines=[{name:'build.invalid'}];api.readTextFile=async()=>{configReads++;return JSON.stringify({machines:props.machines});};
    api.hc=async args=>{hcCalls.push(args);return {code:0,stdout:JSON.stringify({core:{id:'core'}}),stderr:''};};api.nextCommand=()=>new Promise(resolve=>{deliver=resolve;});
    const a=JSON.parse(files[0]);a.updatedAt=now;a.status={native:'idle',effective:'idle',message:null};files[0]=JSON.stringify(a);
    initView(panel,cx);await tasks[0];const rows=[];
    for(const at of [0,6000,16000,20000]){now=100000+at;timers[0].f(cx);await drain();rows.push(texts(byId(panel.render(cx),'spider-notifications')));}
    const before=[...hcCalls];deliver('refresh');for(let i=0;i<50;i++)await Promise.resolve();
    panel.close();console.log(JSON.stringify({rows,configReads,before,hcCalls}));`, panelFeed());
  expect(result.rows).toEqual([[], [], [], []]);
  expect(result.configReads).toBe(0);
  expect(result.before).toEqual([]);
  expect(result.hcCalls).toEqual([['server', 'status', '--json']]);
});

test('hidden or visible, passive updates never query core identity', async () => {
  const result = await runPanelScene<{ calls: unknown[]; before: unknown[]; configReads: number }>(`
    let now=100000,hidden=true,active='other',configReads=0,deliver;Date.now=()=>now;const calls=[];
    props.labelContract=${JSON.stringify(HerdrLabelContract)};props.machines=[{name:'build.invalid'}];api.readTextFile=async()=>{configReads++;return JSON.stringify({machines:props.machines});};
    api.hc=async args=>{calls.push(args);return {code:0,stdout:JSON.stringify({core:{id:'core'}}),stderr:''};};api.nextCommand=()=>new Promise(resolve=>{deliver=resolve;});
    api.layout=()=>({children:[{id:'panel',hidden,children:[{type:'stack',active,children:[{id:'other',content:{mod:'files'}},{id:'spider',content:{mod:props.modId}}]}]}]});
    const a=JSON.parse(files[0]);a.updatedAt=now;files[0]=JSON.stringify(a);initView(panel,cx);await tasks[0];
    for(let i=1;i<=30;i++){now=100000+i*2000;if(i===11)hidden=false;if(i===16)active='spider';if(i===26)hidden=true;timers[0].f(cx);await drain();}
    const before=[...calls];deliver('refresh');for(let i=0;i<50;i++)await Promise.resolve();
    panel.close();console.log(JSON.stringify({calls,before,configReads}));`, panelFeed());
  expect(result.before).toEqual([]);
  expect(result.calls).toEqual([['server', 'status', '--json']]);
  expect(result.configReads).toBe(0);
});
