// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { describe, expect, test } from 'vitest';
import { mkdir, mkdtemp, writeFile, rm, symlink, stat } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join, resolve } from 'node:path';
import { buildFeedReaderArtifact } from './feed-reader-artifact.js';
import { checkSpiderPanel } from './panel-app-check.mjs';
import { runPanelScene } from './acceptance/i.js';
import type { SessionFeed, CoreId, TerminalId, TerminalAddress, SpaceId } from '../contracts.js';
import { projectSpiderPanel, panelSessionState, PANEL_DISCONNECT_MS } from '../../assets/mods/spider-panel/data.js';
import { FEED_DISCONNECT_MS } from '../../assets/shared/feed.js';

function feed(id: string): SessionFeed {
  return {
    version: 2, sessionId: id as SessionFeed['sessionId'], generation: 'generation' as SessionFeed['generation'], revision: 1, updatedAt: 1000,
    owner: { sessionId: id as SessionFeed['sessionId'], generation: 'generation' as SessionFeed['generation'],
      terminal: { coreId: 'core' as CoreId, terminalId: id as TerminalId, address: id as TerminalAddress, socket: '/fixture/socket', sessionNamespace: 'fixture' },
      cwd: '/fixture', sessionFile: null, name: id },
    placement: null, lifecycle: 'live', status: { native: 'idle', effective: 'idle', message: null },
    runs: { rows: [], total: 0, truncated: false }, ledger: { ready: true, active: 0, paused: 0, ended: 0, due: 0, review: 0, total: 0, staleReport: false, rows: [], truncated: false }, triggers: [],
    pace: { scope: 'shared', used: null, budget: null, projected: null, remaining: null, periodStart: null, periodEnd: null, updatedAt: null, unavailableReason: 'No counters' },
    approvals: [{ uuid: 'approval', scope: 'global', repoKey: null, ownerSessionId: null, category: 'insight', preview: 'Review this' }],
    notifications: [], ipc: { address: '/fixture/ipc', capabilityFile: '/fixture/capability' }, errors: [],
  };
}

const scene = <T = string[]>(body: string) => runPanelScene<T>(body, feed('fixture'));

const nativeScene = async <T>(body: string): Promise<T> => scene<T>(`api.nativeReader=true;
  props.cliPath=path.join(path.dirname(m.identifier),'cli.mjs');props.nodePath=process.execPath;
  await fs.writeFile(path.join(path.dirname(m.identifier),'feed-reader.mjs'),${JSON.stringify(await buildFeedReaderArtifact())});
  ${body}`);

const fileScene = (setup: string) => nativeScene<{ids: string[]; errors: {message: string}[]}>(`props.feedRoot=path.join(path.dirname(m.identifier),'feeds');
  await fs.mkdir(path.join(props.feedRoot,'sessions','fixture'),{recursive:true});
  const file=path.join(props.feedRoot,'sessions','fixture','session.json'); ${setup}
  const {execFile}=await import('node:child_process'); api.exec=(cmd,args)=>new Promise(resolve=>execFile(cmd,args,{maxBuffer:8*1024*1024,env:{...process.env,TMPDIR:path.dirname(m.identifier)}},(error,stdout,stderr)=>resolve({code:error?Number(error.code)||1:0,stdout,stderr})));
  initView(panel,cx);await tasks[0];await panel.close();console.log(JSON.stringify({ids:panel.feeds.map(f=>f.sessionId),errors:panel.errors}));`);

describe('Spider panel', () => {
  test('native check is headless and fences its app, state, config and temporary homes', async () => {
    const scratch = resolve('.spider/scratch'); await mkdir(scratch, { recursive: true });
    const root = await mkdtemp(join(scratch, 'panel-check-'));
    try {
      const binary = join(root, 'check-only.mjs'), appHome = join(root, 'app');
      await writeFile(binary, `#!${process.execPath}\nimport fs from 'node:fs';\nconst argv=process.argv.slice(2);if(argv[0]!=='check')throw new Error('Only headless check allowed');\nconsole.log(JSON.stringify({argv,home:process.env.HERDR_APP_HOME,state:process.env.XDG_STATE_HOME,config:process.env.XDG_CONFIG_HOME,tmp:process.env.TMPDIR,settings:JSON.parse(fs.readFileSync(process.env.HERDR_APP_HOME+'/settings.json','utf8'))}));console.error('check passed');`, { mode: 0o700 });
      const result = await checkSpiderPanel({ appBinary: binary, appHome, feed: feed('fixture') });
      const observed = JSON.parse(result.stdout);
      expect(observed.argv).toEqual(['check', join(appHome, 'probe'), '--print-spec']);
      expect(observed.home).toBe(appHome); expect(observed.settings.core).toBe('/usr/bin/false');
      for (const path of [observed.state, observed.config, observed.tmp]) expect(path.startsWith(appHome + '/')).toBe(true);
      expect(result.stderr).toContain('check passed');
    } finally { await rm(root, { recursive: true, force: true }); }
  });
  test('native check rejects a symlinked test root before creating an app home', async () => {
    const scratch = resolve('.spider/scratch'); await mkdir(scratch, { recursive: true });
    const root = await mkdtemp(join(scratch, 'panel-fence-'));
    try {
      const workspace = join(root, 'workspace'), target = join(root, 'target');
      await mkdir(join(workspace, '.spider'), { recursive: true }); await mkdir(target);
      await symlink(target, join(workspace, '.spider/scratch'));
      const source = `import {checkSpiderPanel} from ${JSON.stringify(new URL('./panel-app-check.mjs', import.meta.url).href)};
        try {await checkSpiderPanel({appBinary:'/fixture/app',appHome:${JSON.stringify(join(workspace, '.spider/scratch/app'))},feed:${JSON.stringify(feed('fixture'))}});}catch(error){console.log(error.message);}`;
      const result = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', source], { cwd: workspace, env: { ...process.env, TMPDIR: root } });
      expect(result.stdout).toContain('fenced');
      expect(await stat(join(target, 'app')).then(() => true, () => false)).toBe(false);
    } finally { await rm(root, { recursive: true, force: true }); }
  });
  test('native check refuses an app home outside project test data', async () => {
    await expect(checkSpiderPanel({ appBinary: '/fixture/app', appHome: '/fixture/not-test-data', feed: feed('fixture') })).rejects.toThrow('fenced');
  });
  test('rejects Button imported from the wrong UI module', async () => {
    await expect(runPanelScene(`console.log(JSON.stringify([]));`, feed('fixture'), source =>
      source.replace(/import \{[^}]*\} from 'gpui-kit';/, "import { View, div, svg, Button } from 'gpui-kit';")
        .replace(/import \{[^}]*\} from 'gpui-base';/, "import { v_flex, h_flex } from 'gpui-base';"))).rejects.toThrow('Button');
  });
  test('rejects nonexistent element methods', async () => {
    await expect(scene(`panel.button('invalid','Invalid',true,()=>{}).label('Invalid');console.log(JSON.stringify([]));`)).rejects.toThrow('label');
  });
  test('rejects non-hex background colors', async () => {
    await expect(scene(`panel.button('invalid','Invalid',true,()=>{}).bg('transparent');console.log(JSON.stringify([]));`)).rejects.toThrow();
  });
  test('live runs are a session fact, not a run list (the sidebar shows runs)', async () => {
    const output=await scene<{text: string[]; facts: string[]}>(`const f=JSON.parse(files[0]);f.runs={rows:[
      {id:'print',ownerSessionId:'fixture',name:'Print child',status:'running',childMode:'print',canSteer:false,startedAt:1,finishedAt:null,viewer:null,result:null},
      {id:'rpc',ownerSessionId:'fixture',name:'RPC child',status:'running',childMode:'rpc',canSteer:true,startedAt:1,finishedAt:null,viewer:null,result:null}],total:2,truncated:false};
      files[0]=JSON.stringify(f);initView(panel,cx);await tasks[0];panel.expanded.add('fixture');const tree=panel.render(cx);
      console.log(JSON.stringify({text:texts(tree),facts:byId(tree,'facts-fixture').items.map(f=>f.styles.tooltip[0])}));`);
    expect(output.facts).toContain('2 live subagents');
    expect(output.text.join(' ')).not.toMatch(/Print child|RPC child|Can steer|Read-only|\/fixture/);
  });
  test('shows only the shown space\'s sessions, without naming the space, and follows a space switch', async () => {
    const output=await scene<{first: string[]; second: string[]; mono: string[]}>(`const a=JSON.parse(files[0]),b=JSON.parse(files[0]);a.updatedAt=b.updatedAt=Date.now();
      b.sessionId=b.owner.sessionId='other';b.owner.name='other';b.owner.terminal.address='other';
      a.placement={spaceId:'space-a',spaceName:'alpha',spaceOrder:0,tabId:null};b.placement={spaceId:'space-b',spaceName:'beta',spaceOrder:1,tabId:null};
      files.splice(0,1,JSON.stringify(a),JSON.stringify(b));globalThis.sceneSpaces=[{id:'space-a',name:'alpha',active:true},{id:'space-b',name:'beta',active:false}];
      initView(panel,cx);await tasks[0];const first=texts(panel.render(cx));
      globalThis.sceneSpaces=[{id:'space-a',name:'alpha',active:false},{id:'space-b',name:'beta · rfc',active:true}];const tree=panel.render(cx);
      console.log(JSON.stringify({first,second:texts(tree),mono:[byId(tree,'spider-space')===undefined?'none':'line',byId(tree,'session-head-other').items[1].styles.font_family[0]]}));`);
    expect(output.first).toContain('fixture'); expect(output.first).not.toContain('other');
    expect(output.second).toContain('other'); expect(output.second).not.toContain('fixture');
    // No space line: neither the space's name nor "this space" appears.
    for (const text of [output.first, output.second]) expect(text.join(' ')).not.toMatch(/alpha|beta|[Tt]his space|All spaces/);
    expect(output.second).toContain('Sessions'); expect(output.second.join(' ')).not.toMatch(/Space \d|Unplaced/);
    expect(output.mono).toEqual(['none', 'CaskaydiaCove Nerd Font']);
  });
  test('close cancels the mod-owned clock timer as well as watch and commands', async () => {
    const output = await scene(`Date.now=()=>10000;const canceled=[];cx.timer.every=(n,f)=>{timers.push({n,f});return {cancel:()=>canceled.push(n)};};
      initView(panel,cx);await tasks[0];await panel.close();console.log(JSON.stringify(canceled));`);
    expect(output).toEqual([2500,2500,2500,2000,2500]);
  });
  test('keeps watching the feeds after a read started by the watch is lost', async () => {
    const output = await scene<{ beforeLoss: number; whileLost: number; recovered: number; afterEvent: number }>(`
      let now=100000,calls=0,lose=false;Date.now=()=>now;const watches=[];
      api.watchFolder=()=>new Promise(resolve=>watches.push(resolve));
      const original=context.fetch;
      context.fetch=(url,options)=>{if(url.endsWith('/close'))return original(url,options);calls++;return lose?new Promise(()=>{}):original(url,options);};
      const flush=async()=>{for(let i=0;i<80;i++)await Promise.resolve();};
      initView(panel,cx);for(let i=0;i<20&&watches.length<1;i++)await new Promise(resolve=>setImmediate(resolve));
      for(let i=0;i<20&&!panel.feedLoad.ready();i++)await new Promise(resolve=>setImmediate(resolve));
      const beforeLoss=calls;now+=1500;lose=true;watches.at(-1)();await flush();
      const whileLost=calls;lose=false;now+=10001;timers.find(t=>t.n===2000).f(cx);await flush();
      for(let i=0;i<20&&!panel.feedLoad.ready();i++)await new Promise(resolve=>setImmediate(resolve));
      const recovered=calls;now+=1500;watches.at(-1)();await flush();
      const afterEvent=calls;await panel.close();
      console.log(JSON.stringify({beforeLoss,whileLost,recovered,afterEvent}));`);
    expect(output.whileLost).toBe(output.beforeLoss + 1);
    expect(output.recovered).toBe(output.whileLost + 1);
    expect(output.afterEvent).toBe(output.recovered + 1);
  });
  test('recovers the panel when a read and its timer are lost', async () => {
    const output = await scene<{ calls: number; whileNewPending: string[]; busy: boolean; final: string[]; shown: string[]; watching: boolean; commands: boolean }>(`
      let now=100000,calls=0,old,fresh; Date.now=()=>now;
      const original=context.fetch;
      const response=name=>{const f=JSON.parse(files[0]);f.updatedAt=now;f.owner.name=name;
        return {ok:true,json:async()=>({version:1,entries:[{source:f.sessionId,stamp:name,updatedAt:now,ownerLive:true}],changes:[{source:f.sessionId,stamp:name,feed:f}],errors:[]})};};
      context.fetch=(url,options)=>url.endsWith('/close')?original(url,options):new Promise(resolve=>{if(++calls===1)old=resolve;else fresh=resolve;});
      const flush=async()=>{for(let i=0;i<80;i++)await Promise.resolve();};
      initView(panel,cx);await flush();now+=10001;timers.find(t=>t.n===2000).f(cx);await flush();
      const afterTick=calls;old(response('Stale'));await flush();
      const whileNewPending=panel.feeds.map(f=>f.owner.name),busy=!panel.feedLoad.ready();
      fresh?.(response('Fresh'));await flush();
      const final=panel.feeds.map(f=>f.owner.name),shown=texts(panel.render(cx)),watching=panel.watching,hasCommands=Boolean(panel.refreshTask);await panel.close();
      console.log(JSON.stringify({calls:afterTick,whileNewPending,busy,final,shown,watching,commands:hasCommands}));`);
    expect(output).toMatchObject({ calls: 2, whileNewPending: [], busy: true, final: ['Fresh'], watching: true, commands: true });
    expect(output.shown).toContain('Fresh');
  });
  test('watch bursts coalesce into at most one reload per second without another timer', async () => {
    const output = await scene<{ reads: number[]; timers: number[]; deadlines: number[] }>(`let now=10000;Date.now=()=>now;let reads=0;const samples=[],release=[];let registered;
      api.exec=async()=>{reads++;return {code:0,stdout:JSON.stringify({feeds:files,errors:[]}),stderr:''};};
      api.watchFolder=()=>{registered?.();return new Promise(resolve=>release.push(resolve));};
      initView(panel,cx);await tasks[0];samples.push(reads);
      for(let i=0;i<3;i++){const ready=new Promise(resolve=>registered=resolve);release.shift()([]);await ready;}samples.push(reads);
      now+=1001;timers[0].f(cx);await drain();samples.push(reads);
      console.log(JSON.stringify({reads:samples,timers:timers.filter(t=>!t.cancelled).map(t=>t.n),deadlines:timers.filter(t=>t.cancelled).map(t=>t.n)}));`);
    expect(output.reads).toEqual([2,2,3]); expect(output.timers).toEqual([2000]); expect(output.deadlines).toEqual([2500,2500,2500,2500]);
  });
  test('overlapping snapshot requests retain exactly one trailing reload and never overlap Node processes', async () => {
    const output = await scene<{ reads: number[]; maxActive: number }>(`let now=10000;Date.now=()=>now;let reads=0,active=0,maxActive=0,release;const samples=[];
      api.exec=async()=>{reads++;active++;maxActive=Math.max(maxActive,active);try{return {code:0,stdout:JSON.stringify({feeds:files,errors:[]}),stderr:''};}finally{active--;}};
      initView(panel,cx);await tasks[0];samples.push(reads);
      let started;const reading=new Promise(resolve=>started=resolve);
      api.exec=async()=>{reads++;active++;maxActive=Math.max(maxActive,active);await new Promise(resolve=>{release=resolve;started();});active--;return {code:0,stdout:JSON.stringify({feeds:files,errors:[]}),stderr:''};};
      const loading=panel.reload(cx);await reading;samples.push(reads);
      const overlaps=Promise.all([panel.reload(cx),panel.reload(cx),panel.reload(cx)]);now+=1001;timers[0].f(cx);await drain();samples.push(reads);
      release();await Promise.all([loading,overlaps]);
      api.exec=async()=>{reads++;active++;maxActive=Math.max(maxActive,active);active--;return {code:0,stdout:JSON.stringify({feeds:files,errors:[]}),stderr:''};};
      timers[0].f(cx);await drain();samples.push(reads);now+=2000;timers[0].f(cx);await drain();samples.push(reads);
      console.log(JSON.stringify({reads:samples,maxActive}));`);
    expect(output.reads).toEqual([2, 3, 3, 4, 4]); expect(output.maxActive).toBe(1);
  });
  test('a watch reload just before the clock tick cannot trigger a duplicate timer read', async () => {
    const output = await scene<number[]>(`let now=10000;Date.now=()=>now;let reads=0;const samples=[],release=[];let registered;
      api.exec=async()=>{reads++;return {code:0,stdout:JSON.stringify({feeds:files,errors:[]}),stderr:''};};
      api.watchFolder=()=>{registered?.();return new Promise(resolve=>release.push(resolve));};
      async function change(){const ready=new Promise(resolve=>registered=resolve);release.shift()([]);await ready;await Promise.resolve();await Promise.resolve();}
      initView(panel,cx);await tasks[0];await change();now+=1000;await change();samples.push(reads);
      now+=1;timers[0].f(cx);await drain();samples.push(reads);console.log(JSON.stringify(samples));`);
    expect(output).toEqual([3,3]);
  });
  test('close stops the clock, watch, reader and exact refresh-command listener', async () => {
    const output=await scene(`const canceled=[];let commandReads=0,deliver,reloads=0;api.nextCommand=()=>{commandReads++;return new Promise(resolve=>{deliver=resolve;});};
      cx.spawn=f=>{const p=f(cx);p.cancel=()=>canceled.push(p===panel.watchTask?'watch':p===panel.refreshTask?'refresh':'other');tasks.push(p);return p;};
      initView(panel,cx);await tasks[0];panel.timer.cancel=()=>canceled.push('timer');
      const original=panel.reload.bind(panel);panel.reload=async cx=>{reloads++;return original(cx);};
      deliver('refresh:extra');for(let i=0;i<30;i++)await Promise.resolve();const ignored=reloads;
      deliver('refresh');for(let i=0;i<50;i++)await Promise.resolve();const refreshed=reloads;
      const reader=panel.reader;panel.reader={...reader,close:async()=>{canceled.push('reader');await reader.close();}};
      await panel.close();console.log(JSON.stringify({canceled,commandReads,hasCommandTask:panel.commandTask!==undefined,ignored,refreshed}));`);
    expect(output).toEqual({canceled:['timer','watch','refresh','reader'],commandReads:3,hasCommandTask:false,ignored:0,refreshed:1});
  });
  test('packaged run actions carry only canonical paths and owner generation', async () => {
    const output=await scene<{calls:string[][];commands:unknown[]}>(`const f=JSON.parse(files[0]);f.updatedAt=Date.now();f.runs={total:1,truncated:false,rows:[{id:'r1',ownerSessionId:'fixture',name:'Run',status:'done',childMode:'print',canSteer:false,startedAt:1,finishedAt:2,viewer:null,result:null}]};files[0]=JSON.stringify(f);const calls=[];
      api.exec=async(cmd,args)=>{if(args[1]==='ipc'){calls.push([cmd,...args]);const request=JSON.parse(args[5]);return {code:0,stdout:JSON.stringify(request.op==='ping'?{ok:true,op:'ping',status:{native:'idle',effective:'idle'}}:{ok:true,op:request.op,viewer:'viewer-t1'}),stderr:''};}return {code:0,stdout:JSON.stringify({feeds:files,errors:[]}),stderr:''};};
      initView(panel,cx);await tasks[0];panel.expanded.add('fixture');byId(panel.render(cx),'view-fixture-ledger').events.on_click({},cx);byId(panel.render(cx),'session-run-r1').events.on_click({},cx);await drain();console.log(JSON.stringify({calls,commands}));`);
    expect(output.calls.map(argv=>[argv[0],argv[1],argv[2],argv[3],JSON.parse(argv[4]),argv[5],JSON.parse(argv[6])])).toEqual([
      ['/fixture/node','/fixture/cli.mjs','ipc','--descriptor',{version:1,sessionId:'fixture',generation:'generation',address:'/fixture/ipc',capabilityFile:'/fixture/capability'},'--request',{op:'openRun',runId:'r1',generation:'generation'}],
    ]);
    expect(output.commands).toEqual([{name:'pane.focus',args:{terminal:'viewer-t1'}}]);
  });
  test('a working session shows no status spinner in the panel (the sidebar shows status), with no extra refresh timers', async () => {
    const output=await scene<{spinner: boolean; timers: number[]; deadlines: number[]}>(`Date.now=()=>10000;const f=JSON.parse(files[0]);f.updatedAt=Date.now();f.status.effective='working';files[0]=JSON.stringify(f);initView(panel,cx);await tasks[0];
      const spins=el=>Boolean(el?.styles?.spin||el?.styles?.frames)||(el?.items||[]).some(spins);
      console.log(JSON.stringify({spinner:spins(panel.render(cx)),timers:timers.filter(t=>!t.cancelled).map(t=>t.n),deadlines:timers.filter(t=>t.cancelled).map(t=>t.n)}));`);
    expect(output.spinner).toBe(false);expect(output.timers).toEqual([2000]);expect(output.deadlines).toEqual([2500,2500,2500]);
  });
  test('missing feeds give the shell doctor command without running it in the panel', async () => {
    const output=await scene<{calls: string[][]; commands: unknown[]; hint: string[]; clickable: boolean}>(`files.splice(0);const calls=[];
      api.exec=async(cmd,args)=>{if(args[1]==='doctor')calls.push([cmd,...args]);return {code:0,stdout:JSON.stringify({feeds:files,errors:[]}),stderr:''};};
      initView(panel,cx);await tasks[0];const hint=byId(panel.render(cx),'spider-doctor-command');
      console.log(JSON.stringify({calls,commands,hint:texts(hint),clickable:Boolean(hint?.events.on_click)}));`);
    expect(output.hint).toEqual(['/fixture/node /fixture/cli.mjs doctor --config /fixture/config.json']);
    expect(output.clickable).toBe(false); expect(output.calls).toEqual([]); expect(output.commands).toEqual([]);
  });
  test('a slim pace bar pinned to the bottom, with dashboard details on hover, and no This month section', async () => {
    const output=await scene<{text: string[]; last: string | null; used: string; projection: boolean; closed: boolean; open: string[]; over: string[]}>(`const f=JSON.parse(files[0]);const now=Date.now();
      f.pace={scope:'shared',used:1284,budget:5000,projected:null,remaining:3716,periodStart:now-86400000,periodEnd:now+86400000,updatedAt:now-4*60000,unavailableReason:null,
        labels:{month:'NOV 2026',usedCompact:'1.3k',used:'1,284',projected:'unavailable',budget:'5,000',remaining:'3,716',updatedAt:'Sun 15 NOV 17:26'}};files[0]=JSON.stringify(f);
      initView(panel,cx);await tasks[0];const tree=panel.render(cx);
      const root=tree.items, bar=byId(tree,'spider-pace');bar.events.on_hover(true,cx);const open=panel.render(cx);
      f.pace.used=5600;f.pace.projected=9000;f.pace.labels={...f.pace.labels,projected:'9,000'};files[0]=JSON.stringify(f);await panel.reload(cx);
      console.log(JSON.stringify({text:texts(tree),last:root.at(-1)?.styles?.id?.[0]??null,used:byId(tree,'pace-used').styles.w[0]+'|'+byId(tree,'pace-now').styles.left[0],projection:Boolean(byId(tree,'pace-projection')),
        closed:byId(tree,'pace-popover')===undefined,open:texts(byId(open,'pace-popover')),over:texts(panel.render(cx))}));`);
    // The bar is the root's last child, outside the scrolling list, so it stays visible.
    expect(output.last).toBe('spider-pace'); expect(output.used).toBe('25.68%|25.68%'); expect(output.projection).toBe(false);
    expect(output.text).toEqual(expect.arrayContaining(['NOV', '1.3k'])); expect(output.text.join(' ')).not.toMatch(/This month|All spaces|\d{4}-\d\d-\d\dT/);
    expect(output.closed).toBe(true);
    expect(output.open).toEqual(['NOV 2026', 'Used', '1,284', 'Projected month end', 'unavailable', 'Budget', '5,000', 'Remaining', '3,716', 'On pace for the budget', 'Updated Sun 15 NOV 17:26 (4m ago)']);
    // Over pace shows in the bar and its popover, never as a notification.
    expect(output.over).toEqual(expect.arrayContaining(['Over pace for the budget']));
    expect(output.over).not.toContain('Over budget pace');
  });
  test('shared repository approvals load in the Memories view through the CLI, never through a pi session', async () => {
    const output=await scene<{calls: string[][]; commands: unknown[]; view: string}>(`const a=JSON.parse(files[0]),b=JSON.parse(files[0]);a.updatedAt=b.updatedAt=Date.now();b.sessionId=b.owner.sessionId='other';b.owner.terminal.address='other';
      a.approvals=[];b.approvals=[{uuid:'approval',scope:'repo',repoKey:'/fixture/repo-b/.git',ownerSessionId:null,category:'insight',preview:'Second'}];files.splice(0,1,JSON.stringify(a),JSON.stringify(b));
      const calls=[];api.exec=async(cmd,args)=>{if(args[0]!=='-e')calls.push(args);return args[1]==='memory'?{code:0,stdout:JSON.stringify({ok:true,op:'pending',items:[],unavailable:[]}),stderr:''}:{code:0,stdout:JSON.stringify({feeds:files,errors:[]}),stderr:''};};
      initView(panel,cx);await tasks[0];
      const button=byId(panel.render(cx),'spider-memories-open');if(button)button.events.on_click({},cx);await drain();console.log(JSON.stringify({calls,commands,view:panel.view.kind}));`);
    expect(output.calls).toEqual([['/fixture/cli.mjs','memory','pending','--repo','/fixture/repo-b/.git']]);expect(output.commands).toEqual([]);expect(output.view).toBe('memories');
  });
  test('a run reuses its displayed viewer and focuses the viewer the session returns', async () => {
    const output=await scene<{opened: string[][]; commands: unknown[]}>(`const f=JSON.parse(files[0]);f.updatedAt=Date.now();f.runs={total:2,truncated:false,rows:[
      {id:'live-run',ownerSessionId:'fixture',name:'Live',status:'failed',childMode:'rpc',canSteer:false,startedAt:1,finishedAt:Date.now()-1000,viewer:'displayed',result:'exit 1'},
      {id:'saved-run',ownerSessionId:'fixture',name:'Saved',status:'failed',childMode:'print',canSteer:false,startedAt:1,finishedAt:Date.now()-2000,viewer:'parked',result:'Failed'}]};
      files[0]=JSON.stringify(f);api.panes=()=>[{pane:'viewer-pane',terminal:'displayed'}];const opened=[];
      panel.actions={openRun:async(feed,id)=>{opened.push([feed.sessionId,id]);return 'returned-viewer';}};
      initView(panel,cx);await tasks[0];panel.showSession('fixture',cx);const tree=panel.render(cx);
      for(const id of ['session-run-live-run','session-run-saved-run']){const button=byId(tree,id);if(button)button.events.on_click({},cx);}await drain();
      console.log(JSON.stringify({opened,commands}));`);
    expect(output.opened).toEqual([['fixture','saved-run']]);
    expect(output.commands).toEqual([{name:'pane.focus',args:{terminal:'displayed'}},{name:'pane.focus',args:{terminal:'returned-viewer'}}]);
  });
  test('run output failures stay visible and never focus or type into a terminal', async () => {
    const output=await scene<{opened: string[][]; commands: unknown[]; text: string[]}>(`const f=JSON.parse(files[0]);f.updatedAt=Date.now();f.runs={total:1,truncated:false,rows:[{id:'r1',ownerSessionId:'fixture',name:'Run',status:'done',childMode:'print',canSteer:false,startedAt:1,finishedAt:2,viewer:null,result:null}]};files[0]=JSON.stringify(f);const opened=[];
      panel.actions={openRun:async(feed,id)=>{opened.push([feed.sessionId,id]);throw new Error('Viewer unavailable');}};
      initView(panel,cx);await tasks[0];panel.showSession('fixture',cx);const button=byId(panel.render(cx),'session-run-r1');if(button)button.events.on_click({},cx);await drain();
      console.log(JSON.stringify({opened,commands,text:texts(panel.render(cx))}));`);
    expect(output.opened).toEqual([['fixture','r1']]); expect(output.commands).toEqual([]);expect(output.text.join(' ')).toContain("The run's output didn't open.");
  });
  test('session focus targets the recorded terminal and stale rows cannot redirect it', async () => {
    const output=await scene<{commands: unknown[]; stalePresent: boolean; staleClickable: boolean}>(`const f=JSON.parse(files[0]);f.updatedAt=Date.now();files[0]=JSON.stringify(f);initView(panel,cx);await tasks[0];
      const tree=panel.render(cx);const focus=byId(tree,'focus-fixture');focus.events.on_click({},cx);
      f.updatedAt=1;files[0]=JSON.stringify(f);await panel.reload(cx);const stale=byId(panel.render(cx),'focus-fixture');
      stale?.events?.on_click?.({},cx);
      console.log(JSON.stringify({commands,stalePresent:!!stale,staleClickable:typeof stale?.events?.on_click==='function'}));`);
    expect(output.commands).toEqual([{name:'pane.focus',args:{terminal:'fixture'}}]);
    expect(output.stalePresent).toBe(true); expect(output.staleClickable).toBe(false);
  });
  test('no Spider/Machines switch; close affects layout only, preserving terminal focus', async () => {
    const output=await scene<{commands: unknown[]; tabs: boolean[]; text: string[]}>(`initView(panel,cx);await tasks[0];const tree=panel.render(cx);byId(tree,'panel-close').events.on_click({},cx);
      console.log(JSON.stringify({commands,tabs:['panel-spider','panel-machines'].map(id=>byId(tree,id)!==undefined),text:texts(tree)}));`);
    expect(output.commands).toEqual([{name:'layout.hide',args:{id:'panel'}}]);
    expect(output.tabs).toEqual([false, false]); expect(output.text).not.toContain('Machines');
  });
  test('reloads after registering the feed-only watch so startup changes are not lost', async () => {
    const output=await scene<{watched: string[]; text: string[]; timers: number[]; deadlines: number[]}>(`Date.now=()=>10000;const watched=[]; api.watchFolder=async root=>{watched.push(root);const f=JSON.parse(files[0]);f.owner.name='Changed';files[0]=JSON.stringify(f);return new Promise(()=>{});};
      initView(panel,cx);await tasks[0];console.log(JSON.stringify({watched,text:texts(panel.render(cx)),timers:timers.filter(t=>!t.cancelled).map(t=>t.n),deadlines:timers.filter(t=>t.cancelled).map(t=>t.n)}));`);
    expect(output.watched).toEqual(['/fixture/feeds/sessions']); expect(output.text.join(' ')).toContain('Changed');
    expect(output.timers).toEqual([2000]); expect(output.deadlines).toEqual([2500,2500,2500]);
  });
  test('reads its layout props from herdr props(), the only place the real app supplies them', async () => {
    const output=await scene<{called: string[]; ids: string[]; text: string[]}>(`const called=[];api.exec=async (cmd,args)=>{called.push(cmd,args[2]);return {code:0,stdout:JSON.stringify({feeds:files,errors:[]}),stderr:''};};
      initView(panel,cx);await tasks[0];console.log(JSON.stringify({called,ids:panel.feeds.map(f=>f.sessionId),text:texts(panel.render(cx))}));`);
    expect(output.called.slice(0, 2)).toEqual(['/fixture/node', '/fixture/feeds']);
    expect(output.ids).toEqual(['fixture']);
    expect(output.text.join(' ')).not.toMatch(/Configuration|can't start|must be absolute/);
  });
  test('invalid layout paths disable loading instead of inheriting an application environment', async () => {
    const output=await scene<{called: unknown[]; text: string[]}>(`props.feedRoot='relative';const called=[];api.exec=async (...args)=>{called.push(args);return {code:0,stdout:JSON.stringify({feeds:files,errors:[]}),stderr:''};};
      initView(panel,cx);if(tasks[0])await tasks[0];console.log(JSON.stringify({called,text:texts(panel.render(cx))}));`);
    expect(output.called).toEqual([]); expect(output.text.join(' ')).toContain('/herdr-setup');
  });
  test('refuses a symlinked session file without reading its target', async () => {
    const output=await fileScene(`await fs.writeFile(file+'.target',files[0]);await fs.symlink(file+'.target',file);`);
    expect(output.ids).toEqual([]); expect(output.errors).toMatchObject([{message:'unsafe-feed-path'}]);
  });
  test.each([
    `await fs.mkdir(file);`,
    `const {execFile:mkfifo}=await import('node:child_process');const {promisify}=await import('node:util');await promisify(mkfifo)('/usr/bin/mkfifo',[file]);`,
    `await fs.writeFile(file,files[0]);await fs.symlink(props.feedRoot,props.feedRoot+'-link');props.feedRoot+='-link';`,
    `const target=path.join(props.feedRoot,'outside-fixture');await fs.rename(path.dirname(file),target);await fs.writeFile(path.join(target,'session.json'),files[0]);await fs.symlink(target,path.dirname(file));`,
    `await fs.writeFile(file,files[0]);const sessions=path.dirname(path.dirname(file));await fs.rename(sessions,sessions+'-target');await fs.symlink(sessions+'-target',sessions);`,
  ])('refuses directories, FIFOs and symlinked roots or ancestors without hanging: case %#', async setup => {
    const output = await fileScene(setup);
    expect(output.ids).toEqual([]); expect(output.errors).toMatchObject([{ message: 'unsafe-feed-path' }]);
  });
  test('accepts an exactly one-MiB feed', async () => {
    const output = await fileScene(`await fs.writeFile(file,files[0]+' '.repeat(1024*1024-Buffer.byteLength(files[0])));`);
    expect(output.ids).toEqual(['fixture']); expect(output.errors).toEqual([]);
  });
  test('invalid feed errors identify the session directory', async () => {
    const output = await fileScene(`await fs.writeFile(file,'{broken');`);
    expect(output.ids).toEqual([]); expect(output.errors).toMatchObject([{ source: 'fixture', message: 'Unavailable: invalid feed' }]);
  });
  test('refuses a feed over one MiB before returning its contents', async () => {
    const output=await fileScene(`await fs.writeFile(file,files[0]+' '.repeat(1024*1024));`);
    expect(output.ids).toEqual([]); expect(output.errors).toMatchObject([{message:'feed-too-large'}]);
  });
  test('returns every live feed when newer stale feeds alone exhaust the reply budget', async () => {
    const output = await fileScene(`await fs.rm(path.dirname(file),{recursive:true});
      const base=JSON.parse(files[0]), now=Date.now();
      for(let i=0;i<8;i++) {const f=structuredClone(base);f.sessionId=f.owner.sessionId='a-stale-'+i;f.updatedAt=1;f.lifecycle='closed';
        const dir=path.join(props.feedRoot,'sessions',f.sessionId);await fs.mkdir(dir,{recursive:true});const target=path.join(dir,'session.json');await fs.writeFile(target,JSON.stringify(f)+' '.repeat(900000));await fs.utimes(target,new Date(now),new Date(now+i));}
      for(let i=0;i<2;i++) {const f=structuredClone(base);f.sessionId=f.owner.sessionId='z-live-'+i;f.updatedAt=now;
        const dir=path.join(props.feedRoot,'sessions',f.sessionId);await fs.mkdir(dir,{recursive:true});const target=path.join(dir,'session.json');await fs.writeFile(target,JSON.stringify(f));await fs.utimes(target,new Date(now-60000),new Date(now-60000+i));}`);
    expect(output.ids.slice(0,2)).toEqual(['z-live-1','z-live-0']);
    expect(output.ids).toContain('z-live-0'); expect(output.ids).toContain('z-live-1');
    expect(output.errors).toMatchObject([{message:expect.stringContaining('truncated')}]);
  });
  test('loads validated feed-root files without displaying an unregistered owner', async () => {
    const output = await nativeScene<{ids: string[]; text: string[]}>(`delete process.env.SPIDER_GLOBAL_ROOT;
      props.feedRoot=path.join(path.dirname(m.identifier),'feeds'); await fs.mkdir(path.join(props.feedRoot,'sessions','fixture'),{recursive:true});
      await fs.writeFile(path.join(props.feedRoot,'sessions','fixture','session.json'),files[0]);
      const {execFile}=await import('node:child_process'); api.exec=(cmd,args)=>args.length?new Promise((resolve,reject)=>execFile(cmd,args,{maxBuffer:8*1024*1024,env:{...process.env,TMPDIR:path.dirname(m.identifier)}},(error,stdout,stderr)=>error?reject(error):resolve({code:0,stdout,stderr}))):Promise.resolve({code:0,stdout:'{"feeds":[],"errors":[]}',stderr:''});
      initView(panel,cx);await tasks[0];await panel.close();console.log(JSON.stringify({ids:panel.feeds.map(f=>f.sessionId),text:texts(panel.render(cx)),errors:panel.errors}));`);
    expect(output.ids, JSON.stringify(output)).toEqual(['fixture']); expect(output.text.join(' ')).not.toContain('fixture');
  });
  test('missing usage says so, draws no bar, and shared memories need review', async () => {
    const output = await scene(`const f = JSON.parse(files[0]); f.runs.total=14; f.runs.truncated=true; f.ledger={...f.ledger,active:9,total:9,truncated:true,rows:[1,2,3,4,5].map(n=>({sessionId:f.sessionId,id:'work-'+n,state:'Next',goal:'Goal '+n,next:'Start',latest:'Planned'}))};
      files[0]=JSON.stringify(f); initView(panel,cx); await tasks[0]; panel.expanded.add('fixture'); console.log(JSON.stringify(texts(panel.render(cx))));`);
    const text = output.join(' ');
    expect(output).toContain('Usage unavailable'); expect(text).not.toContain('0 credits');
    expect(output).toContain('+4 more active in /ledger');
    expect(text).not.toMatch(/14 runs|9 active workstreams|Showing/);
    expect(output.filter(text => /memor|shared|Review/.test(text))).toEqual([]);
    // The reason sits in the bar's tooltip; no track is drawn.
    const bar = await scene<{tip: unknown; track: boolean}>(`initView(panel,cx);await tasks[0];const tree=panel.render(cx);
      console.log(JSON.stringify({tip:byId(tree,'spider-pace').items[0].styles.tooltip[0],track:byId(tree,'pace-track')!==undefined}));`);
    expect(bar).toEqual({ tip: 'No counters', track: false });
  });
  test('rejects malformed and unknown feed versions with a timestamped unavailable source', async () => {
    const output = await scene(`files.splice(0, files.length, '{broken', JSON.stringify({...JSON.parse(files[0]),version:3}));
      initView(panel,cx); await tasks[0]; console.log(JSON.stringify(texts(panel.render(cx))));`);
    expect(output.join(' ')).toContain("Spider skipped 2 session feeds it couldn't parse.");
    expect(output.join(' ')).toContain("Spider couldn't read any session feed.");
    expect(output.join(' ')).not.toContain('fixture · idle');
  });
  test('stale sessions are disconnected, not newly completed, and closed stays closed', () => {
    const live = feed('live'), closed = feed('closed'); closed.lifecycle = 'closed';
    expect(panelSessionState(live, 21000)).toBe('live');
    expect(panelSessionState(live, 21001)).toBe('disconnected');
    expect(panelSessionState(closed, 21001)).toBe('closed');
  });
  test('the panel disconnects sessions at the shared feed cutoff', () => {
    expect(PANEL_DISCONNECT_MS).toBe(FEED_DISCONNECT_MS);
  });
  test('groups observed spaces in visual order and leaves unknown placement unplaced', () => {
    const a = feed('a'), b = feed('b'), c = feed('c'), d = feed('d');
    a.placement = { spaceId: 'space-a' as SpaceId, spaceName: 'First', spaceOrder: 0, tabId: null };
    b.placement = { spaceId: 'space-b' as SpaceId, spaceName: 'Second', spaceOrder: 1, tabId: null };
    d.placement = { spaceId: 'space-d' as SpaceId, spaceName: null, spaceOrder: null, tabId: null };
    const panel = projectSpiderPanel([c, d, b, a]);
    expect(panel.sessions.map(s => s.id)).toEqual(['a', 'b', 'd', 'c']);
    expect(panel.spaces.map(s => [s.id, s.name, s.sessionIds])).toEqual([
      ['space-a', 'First', ['a']], ['space-b', 'Second', ['b']], ['space-d', null, ['d']], [null, null, ['c']],
    ]);
  });
  test('deduplicates shared approvals without inventing an owner', () => {
    const first = feed('s1');
    first.approvals.push({ uuid: 'owned', scope: 'repo', repoKey: 'repo-a' as never, ownerSessionId: first.sessionId, category: 'insight', preview: 'Only s1' });
    const rows = projectSpiderPanel([first, feed('s2')]);
    expect(rows.sharedApprovals).toMatchObject([{ uuid: 'approval', ownerSessionId: null }]);
    expect(rows.sharedApprovals).toHaveLength(1);
    expect(rows.sessions.map(s => s.id)).toEqual(['s1', 's2']);
    expect(rows.sessions[0].feed.approvals).toContainEqual(first.approvals[1]);
    expect(rows.sharedApprovals.some(a => a.uuid === 'owned')).toBe(false);
  });
  test('session-owned and shared memories remain accessible without automatic notices', async () => {
    const output = await scene<{ session: string[]; all: string[]; view: string; memories: boolean[] }>(`const f=JSON.parse(files[0]);
      f.approvals.push({uuid:'owned',scope:'repo',repoKey:'repo-a',ownerSessionId:'fixture',category:'insight',preview:'Only this session'});
      files[0]=JSON.stringify(f);initView(panel,cx);await tasks[0];panel.expanded.add('fixture');const tree=panel.render(cx);
      const session=texts(byId(tree,'session-fixture')),all=texts(tree);
      byId(tree,'spider-memories-open').events.on_click({},cx);await drain();const review=panel.render(cx);
      console.log(JSON.stringify({session,all,view:panel.view.kind,memories:['approval','owned'].map(id=>Boolean(byId(review,'memory-'+id)))}));`);
    expect(output.all.filter(text => /memor|from|shared/.test(text))).toEqual([]);
    expect(output.all.join(' ')).not.toContain('Needs you');
    expect(output.all.join(' ')).not.toMatch(/Only this session|Review this|Shared approvals/);
    expect(output.session.join(' ')).not.toContain('memor');
    expect(output.view).toBe('memories');
    expect(output.memories).toEqual([true, true]);
  });
});
