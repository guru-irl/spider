import {readTerminalLaunch,saveTerminalLaunch} from '../deploy-terminal-record';
import { createServer } from 'node:net';
import { createHash } from 'node:crypto';
import { chmodSync, statSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync, readFileSync as fsRead } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { expect, it, onTestFinished, vi } from 'vitest';
import * as processIdentity from '../../../subagents/src/process-identity';
import type { PiSpawnRequest } from '@spider/herdr/sessions/launcher';
import type { SessionId, TerminalAddress } from '@spider/herdr';
import { deployFakes } from './deploy-fakes';
import { actionId, canonicalJson } from '../deploy-wire';
import { effectDigest } from '../fleet-evidence';

import { setAdmission, bindLaunch, takeLaunchFile } from '../deploy-admission';
import { createSessionLeases } from '@spider/herdr/sessions/lease';
import { createProcessPresence } from '@spider/herdr/sessions/presence';
import { claimIdLock } from '@spider/herdr/sessions/id-lock';
import { readLaunchHandoff, removeLaunchHandoff } from '@spider/herdr/sessions/launch-handoff';
import { deployCoreRun, parseRestartInputs, verifyRestartPin, readRestartCensus, verifyRestartedOwner, restoreRoster, restartProvider, restartArtifacts, setVerifiedPlacementLabels, type RestartPorts } from '../deploy-supervisor';
import { createAbortAuthorizer } from '../deploy-continue';
import type { ProcessSnapshot } from '../deploy-processes';
import type { Journal } from '../contracts';
import type { JsonObject } from '@spider/db-core/roam/types';

function replaceFixtureFile(file:string, bytes:Buffer):void {
  const next = `${file}.next`;
  writeFileSync(next,bytes,{mode:0o600}); renameSync(next,file);
}

it('sends only the launch-file path to the pinned core without putting it in argv', async () => {
  expect(deployFakes().effects).toEqual([]);
  const root = mkdtempSync(join(tmpdir(), 'd18-'));
  const socket = join(root, 's'), launchFile = join(root, 'launch.token');
  writeFileSync(launchFile, 'fixture credential', { mode:0o600 });
  const calls: unknown[] = [];
  const server = createServer(connection => {
    let buffer = '';
    connection.on('data', chunk => {
      buffer += chunk.toString();
      for (;;) {
        const end = buffer.indexOf('\n'); if (end < 0) break;
        const req = JSON.parse(buffer.slice(0, end)); buffer = buffer.slice(end + 1); calls.push(req);
        const result = req.method === 'hello' ? {generation:1, framed:false, core:{id:'fixture-core'}, methods:['terminal.run']}
          : {address:'t12'};
        connection.write(JSON.stringify({jsonrpc:'2.0', id:req.id, result}) + '\n');
      }
    });
  });
  onTestFinished(async () => { await new Promise<void>(done => server.close(() => done())); rmSync(root, {recursive:true,force:true}); });
  server.listen(socket); await once(server, 'listening'); chmodSync(socket, 0o600);
  const request:PiSpawnRequest = {sessionId:'fixture' as SessionId,sessionFile:'/fixture/session',cwd:'/fixture/cwd with spaces',
    environment:{agentDirectory:'/fixture/agent',extensionArguments:[]},argv:['/fixture/pi','--session','/fixture/session'],
    env:{SPIDER_DEPLOY_LAUNCH_FILE:launchFile,OTHER:'not forwarded'},terminal:{background:true,noNotify:true,outliveParent:true,parent:null,labels:{'spider.session':'fixture'}}};
  expect(await deployCoreRun({socket,coreId:'fixture-core'},request)).toEqual({terminal:'t12'});
  expect(calls).toHaveLength(2);
  expect(calls[1]).toMatchObject({method:'terminal.run',params:{argv:['/fixture/pi','--session','/fixture/session'],
    cwd:'/fixture/cwd with spaces',env:{SPIDER_DEPLOY_LAUNCH_FILE:launchFile},keep:false,no_parent:true,outlive_parent:true,no_notify:true}});
  expect(JSON.stringify(calls)).not.toContain('fixture credential');
  expect(JSON.stringify((calls[1] as {params:{argv:string[]}}).params.argv)).not.toContain(launchFile);
});

it('refuses a label write if the addressed terminal or its placement was replaced', async () => {
  const pin = {socket:'/fixture/core.sock',coreId:'core-1'}, session = 'session-1', action = 'a'.repeat(64);
  let labels:Record<string,string> = {'spider.session':session,'spider.roam.operation':action};
  let writes = 0;
  const hc = {identity:async()=>({coreId:'core-1',socket:pin.socket,sessionNamespace:'test'}),
    get:async()=>({address:'t2',state:'live',labels:{...labels}}),
    setLabels:async(_address:string,values:Readonly<Record<string,string|null>>)=>{writes++; for (const [k,v] of Object.entries(values)) { if (v === null) delete labels[k]; else labels[k]=v; }} };
  const desired = {'herdr.space':'space-1','herdr.tab':'tab-2'};
  const apply = () => setVerifiedPlacementLabels(hc as never,pin,'t2',session,action,desired);
  labels['spider.roam.operation'] = 'foreign';
  await expect(apply()).rejects.toThrow('restart-unverified'); expect(writes).toBe(0);
  labels['spider.roam.operation'] = action; labels['herdr.tab'] = 'tampered';
  await expect(apply()).rejects.toThrow('placement-mismatch'); expect(writes).toBe(0);
  delete labels['herdr.tab'];
  await expect(apply()).resolves.toBeUndefined();
  expect(labels).toMatchObject(desired); expect(writes).toBe(1);
});

it('requires a unique saved roster, exact selection and a pinned census reference', () => {
  const machine = deployFakes().site.machine;
  const session = {home:{sessionId:'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',machine,epoch:null,owner:{pid:3,birth:'old-birth'},role:'router',build:'old-build'},
    kind:'resident',launcher:'herdr-shell-child',uid:100,createdAt:1,boot:'boot-1',core:'core-1',terminal:'t1',cwd:'/work space',file:'/work space/session.jsonl',
    provider:'virtual',model:'router/model',thinking:'high'};
  const selection = {provider:'virtual',model:'router/model',thinking:'high'};
  const inputs = {version:1,generation:2,sessions:[session],selection,census:{artifact:{name:'census-0123456789abcdef.json',sha256:'c'.repeat(64),bytes:10},
    from:{run:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',action:'a'.repeat(64),slot:'act'}},
    pi:{path:'/fixture/pi',sha256:'d'.repeat(64)},core:{socket:'/fixture/core.sock',coreId:'core-1'},
    expectedBuild:'new-build',settingsSha256:'e'.repeat(64),selectionSha256:'f'.repeat(64),strict:'compatible'};
  expect(parseRestartInputs(inputs)).toEqual(inputs);
  const placed = {...session,placement:{space:'space-1',tab:'tab-2'}};
  expect(parseRestartInputs({...inputs,sessions:[placed]}).sessions[0]).toEqual(placed);
  expect(() => parseRestartInputs({...inputs,sessions:[{...placed,placement:{space:'space-1',tab:'tab-2',other:'bad'}}]})).toThrow();
  expect(() => parseRestartInputs({...inputs,sessions:[{...placed,placement:{space:'space-1',tab:'bad\nlabel'}}]})).toThrow();
  const other = {...session,home:{...session.home,sessionId:'dddddddd-dddd-4ddd-8ddd-dddddddddddd'},core:'another-core'};
  expect(parseRestartInputs({...inputs,sessions:[session,other]}).sessions).toHaveLength(2);
  expect(() => parseRestartInputs({...inputs,sessions:[session,session]})).toThrow();
  expect(() => parseRestartInputs({...inputs,selection:{...selection,model:'other'}})).toThrow();
  expect(() => parseRestartInputs({...inputs,unexpected:true})).toThrow();
  expect(() => parseRestartInputs({...inputs,census:{...inputs.census,from:{...inputs.census.from,slot:'../../bad'}}})).toThrow();
});

it('holds if the stopped transcript leaf changes, even when its model remains the same', () => {
  const root = mkdtempSync(join(tmpdir(),'d18-')); onTestFinished(() => rmSync(root,{recursive:true,force:true}));
  const cwd = join(root,'work space'); mkdirSync(cwd,{mode:0o700});
  const file = join(cwd,'session.jsonl'), id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const rows = [
    {type:'session',version:3,id,cwd,timestamp:'2026-01-01T00:00:00.000Z'},
    {type:'model_change',id:'a',parentId:null,provider:'virtual',modelId:'router/model',timestamp:'2026-01-01T00:00:01.000Z'},
    {type:'thinking_level_change',id:'b',parentId:'a',thinkingLevel:'high',timestamp:'2026-01-01T00:00:02.000Z'},
    {type:'message',id:'c',parentId:'b',message:{role:'assistant',provider:'physical',model:'other',content:[],timestamp:1},timestamp:'2026-01-01T00:00:03.000Z'},
  ];
  const bytes = Buffer.from(rows.map(row => JSON.stringify(row)).join('\n')+'\n');
  writeFileSync(file,bytes,{mode:0o600});
  const selection = {provider:'virtual',model:'router/model',thinking:'high' as const};
  const session = {home:{sessionId:id,machine:deployFakes().site.machine,epoch:null,owner:{pid:3,birth:'old'},role:'router' as const,build:'old'},
    kind:'resident' as const,launcher:'herdr-shell-child' as const,uid:process.getuid!(),createdAt:1,boot:'boot',core:'core',terminal:'t1',cwd,file,...selection};
  const pin = {session:id,leaf:'c',bytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')};
  expect(() => verifyRestartPin(session,pin,selection)).not.toThrow();
  chmodSync(file,0o664);
  expect(() => verifyRestartPin(session,pin,selection)).toThrow('restart-drift');
  chmodSync(file,0o644);
  expect(() => verifyRestartPin(session,pin,selection)).not.toThrow();
  expect(statSync(file).mode & 0o7777).toBe(0o644);
  chmodSync(cwd,0o775);
  expect(() => verifyRestartPin(session,pin,selection)).toThrow('restart-drift');
  chmodSync(cwd,0o755);
  expect(() => verifyRestartPin(session,pin,selection)).not.toThrow();
  replaceFixtureFile(file,Buffer.concat([bytes,Buffer.from(JSON.stringify({type:'message',id:'d',parentId:'c',message:{role:'user',content:'more',timestamp:2},timestamp:'2026-01-01T00:00:04.000Z'})+'\n')]));
  expect(() => verifyRestartPin(session,pin,selection)).toThrow();
});

it('accepts only the digest-bound post-stop census with every saved owner absent', () => {
  const root = mkdtempSync(join(tmpdir(),'d18-')); onTestFinished(() => rmSync(root,{recursive:true,force:true}));
  const site = {...deployFakes().site,root,agentDir:root,runDir:join(root,'runs')};
  const run = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', action = 'a'.repeat(64), id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const dir = join(site.runDir,run,action,'act'); mkdirSync(dir,{recursive:true,mode:0o700});
  const session = {home:{sessionId:id,machine:site.machine,epoch:null,owner:{pid:3,birth:'old'},role:'router' as const,build:'old'},
    kind:'resident' as const,launcher:'herdr-shell-child' as const,uid:process.getuid!(),createdAt:1,boot:'boot',core:'core',terminal:'t1',cwd:root,file:join(root,'session.jsonl'),provider:'virtual',model:'router',thinking:'high' as const};
  const pin = {session:id,leaf:'leaf',bytes:10,sha256:'f'.repeat(64)};
  const turn = {session:id,state:'stopped',ageMs:null,seq:null,since:null,renewedAt:null,observedAt:100,boot:'boot',owner:session.home.owner};
  const value = {version:1,strictness:'compatible',unknown:1,unknownSessions:[],unknownWriters:[],homes:[{...session.home,owner:null}],turns:[turn],busy:[],details:[],auxiliaries:[],holders:[],tiedBrokers:[],final:[pin],writers:{name:'writers.json',sha256:'a'.repeat(64),bytes:2}};
  const bytes = Buffer.from(JSON.stringify(value)), name = 'census-0123456789abcdef.json', file = join(dir,name);
  writeFileSync(file,bytes,{mode:0o600});
  const ref = {artifact:{name,sha256:createHash('sha256').update(bytes).digest('hex'),bytes:bytes.length},from:{run,action,slot:'act'}};
  expect(readRestartCensus(site,ref,[session],'compatible')).toEqual([pin]);
  writeFileSync(file,Buffer.from(JSON.stringify({...value,homes:[session.home]})));
  expect(() => readRestartCensus(site,ref,[session],'compatible')).toThrow();
});

it('accepts only a bound new owner with matching live router selection', () => {
  const machine = deployFakes().site.machine, sessionId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const run = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', action = 'a'.repeat(64), uid = process.getuid!();
  const build = {sha:'abcdef0',builtAt:'2026-01-01T00:00:00.000Z',version:'1.0.0',dirty:false};
  const buildLabel = 'abcdef0@2026-01-01T00:00:00.000Z v1.0.0';
  const selection = {provider:'virtual',model:'router/model',thinking:'high' as const};
  const session = {home:{sessionId,machine,epoch:null,owner:{pid:21,birth:'old-birth'},role:'router' as const,build:'old'},
    kind:'resident' as const,launcher:'herdr-shell-child' as const,uid,createdAt:1,boot:'boot',core:'core',terminal:'t1',cwd:'/work space',file:'/work space/session.jsonl',...selection};
  const owner = {pid:21,birth:'new-birth'};
  const bound = {permit:{run,generation:2,session:sessionId,action},tokenSha256:'c'.repeat(64),pid:owner.pid,birth:owner.birth,session:sessionId};
  const row = {presence:{version:1,sessionId,pid:owner.pid,startIdentity:owner.birth,sessionFile:session.file,sessionName:null,kind:'top-level',mode:'tui',extensionArguments:[],hcAddress:'t2',selection,build},
    lock:{identity:{pid:owner.pid,startIdentity:owner.birth},bootId:'boot',pendingOperationId:null,operationId:'op'},
    process:{kind:'live',pid:owner.pid,birth:owner.birth,uid,pi:true,executable:'/fixture/pi'},
    terminal:{id:'t2',address:'t2',core:'core',createdAt:2,pid:owner.pid,birth:owner.birth,cwd:session.cwd,members:[]},
    home:{...session.home,owner,build:buildLabel,role:'ordinary'}};
  const snapshot = {boot:'boot',uid,rows:[row],jobs:[],busy:[],details:[],auxiliaries:[],holders:[],unknown:1,absent:[session.home.owner]};
  expect(verifyRestartedOwner(session,snapshot,bound,buildLabel,run,action,2)).toEqual({pid:21,birth:'new-birth',boot:'boot',terminal:'t2'});
  expect(() => verifyRestartedOwner(session,{...snapshot,rows:[{...row,presence:{...row.presence,selection:{...selection,model:'physical'}}}]},bound,buildLabel,run,action,2)).toThrow();
  expect(() => verifyRestartedOwner(session,snapshot,{...bound,birth:'wrong'},buildLabel,run,action,2)).toThrow();
  expect(() => verifyRestartedOwner(session,snapshot,{...bound,permit:{...bound.permit,generation:1}},buildLabel,run,action,2)).toThrow();
});

it.each(['success','unplaced','legacy','trial-migration-success','apply-migration-success','unbound-absent','unbound-live'] as const)('restarts or holds an interrupted resident launch (%s)', async scenario => {
  const isMigration=scenario.endsWith('migration-success');
  const root = mkdtempSync(join(tmpdir(),'d18-'));
  const identity = vi.spyOn(processIdentity,'processStartTime').mockReturnValue('launcher-birth');
  let childLock:Awaited<ReturnType<typeof claimIdLock>> | undefined;
  let childWork:Promise<void> = Promise.resolve();
  onTestFinished(async () => {
    try { await childWork.catch(() => {}); await childLock?.release(); }
    finally { identity.mockRestore(); rmSync(root,{recursive:true,force:true}); }
  });
  const run = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const site = {...deployFakes().site,root,agentDir:join(root,'agent'),runDir:join(root,'roam','deploy','runs')};
  mkdirSync(join(root,'roam'),{mode:0o700}); writeFileSync(join(root,'roam','config.json'),'{}',{mode:0o600});
  mkdirSync(site.agentDir,{mode:0o700}); const cwd = join(root,'work space'); mkdirSync(cwd,{mode:0o700});
  const file = join(cwd,'session.jsonl'), pi = join(root,'bin','pi'); mkdirSync(join(root,'bin'),{mode:0o700}); writeFileSync(pi,'fixture pi',{mode:0o700});
  const selection = {provider:'virtual',model:'router/model',thinking:'high' as const};
  const lines = [
    {type:'session',version:3,id,cwd,timestamp:'2026-01-01T00:00:00.000Z'},
    {type:'model_change',id:'a',parentId:null,provider:'virtual',modelId:'router/model',timestamp:'2026-01-01T00:00:01.000Z'},
    {type:'thinking_level_change',id:'b',parentId:'a',thinkingLevel:'high',timestamp:'2026-01-01T00:00:02.000Z'},
    {type:'message',id:'c',parentId:'b',message:{role:'assistant',provider:'physical',model:'physical',content:[],timestamp:1},timestamp:'2026-01-01T00:00:03.000Z'},
  ];
  const transcript = Buffer.from(lines.map(row => JSON.stringify(row)).join('\n')+'\n'); writeFileSync(file,transcript,{mode:0o600});
  const old = {pid:21,birth:'old-birth'}, child = {pid:102,startIdentity:'child-birth'}, launcher = {pid:process.pid,startIdentity:'launcher-birth'};
  const build = {sha:'abcdef0',builtAt:'2026-01-01T00:00:00.000Z',version:'1.0.0',dirty:false};
  const buildLabel = 'abcdef0@2026-01-01T00:00:00.000Z v1.0.0';
  const home = {sessionId:id,machine:site.machine,epoch:null,owner:old,role:'router' as const,build:isMigration?buildLabel:'old-build'};
  const unchanged={...home,sessionId:'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',owner:{pid:52,birth:'unchanged-birth'},role:'ordinary' as const};
  const otherStopped={...home,sessionId:'ffffffff-ffff-4fff-8fff-ffffffffffff',owner:{pid:53,birth:'other-old'},role:'ordinary' as const};
  const saved = {home,kind:'resident' as const,launcher:'herdr-shell-child' as const,uid:process.getuid!(),createdAt:1,boot:'boot',core:'core',terminal:'t1',cwd,file,...selection,
    ...(scenario === 'legacy' ? {} : {placement:scenario === 'unplaced' ? {space:null,tab:null} : {space:'space-1',tab:'tab-2'}})};
  const otherSaved={...saved,home:otherStopped,terminal:'t3',file:join(cwd,'other.jsonl')};
  const settings = 'e'.repeat(64), worker = 'f'.repeat(64);
  const spec = {version:2,run,machines:[site.machine],hub:'00000000-0000-4000-8000-000000000001',homes:isMigration?[home,otherStopped,unchanged]:[home],settings:{[site.machine]:settings},build:[`SPIDER_BUILD_ID=${buildLabel}`,`SPIDER_BUILD_COMMIT=abcdef0${'0'.repeat(33)}`] as [string,string]};
  const specBytes = Buffer.from(canonicalJson(spec)), specSha = createHash('sha256').update(specBytes).digest('hex');
  const action = actionId(run,site.machine,'restart',specSha,0);
  const input = {name:'spec.json',sha256:specSha,bytes:specBytes.length};
  const q = {version:1 as const,run,target:site.machine,action,parent:run,ordinal:0,revision:1,intentAt:10,step:'restart' as const,verb:'restart' as const,role:'act' as const,
    nonce:'cccccccc-cccc-4ccc-8ccc-cccccccccccc',specSha256:specSha,workerSha256:worker,inputsSha256:null,input,session:id};
  const actDir = join(site.runDir,run,action,'act'), inDir = join(site.runDir,run,action,'in');
  mkdirSync(actDir,{recursive:true,mode:0o700}); mkdirSync(inDir,{mode:0o700}); writeFileSync(join(inDir,'spec.json'),specBytes,{mode:0o600});
  const censusAction = 'a'.repeat(64), censusDir = join(site.runDir,run,censusAction,'act'); mkdirSync(censusDir,{recursive:true,mode:0o700});
  const pin = {session:id,leaf:'c',bytes:transcript.length,sha256:createHash('sha256').update(transcript).digest('hex')};
  const turn = {session:id,state:'stopped',ageMs:null,seq:null,since:null,renewedAt:null,observedAt:100,boot:'boot',owner:old};
  const census = {version:1,strictness:'compatible',unknown:1,unknownSessions:[],unknownWriters:[],homes:[{...home,owner:null}],turns:[turn],busy:[],details:[],auxiliaries:[],holders:[],tiedBrokers:[],final:[pin],writers:{name:'writers.json',sha256:'a'.repeat(64),bytes:2}};
  const censusBytes = Buffer.from(canonicalJson(census)), censusName = 'census-0123456789abcdef.json'; writeFileSync(join(censusDir,censusName),censusBytes,{mode:0o600});
  const reference = {artifact:{name:censusName,sha256:createHash('sha256').update(censusBytes).digest('hex'),bytes:censusBytes.length},from:{run,action:censusAction,slot:'act'}};
  const selectionSha = createHash('sha256').update(canonicalJson({session:id,...selection})).digest('hex');
  const inputs = {version:1,generation:0,sessions:[saved],selection,census:reference,pi:{path:pi,sha256:createHash('sha256').update('fixture pi').digest('hex')},
    core:{socket:join(root,'core.sock'),coreId:'core'},expectedBuild:buildLabel,settingsSha256:settings,selectionSha256:selectionSha,strict:'compatible'};
  await setAdmission(root,run,'roster');
  const stateRoot = join(root,'herdr'), leases = createSessionLeases(stateRoot);
  const probe = async (pid:number) => pid === launcher.pid ? {kind:'live' as const,startIdentity:launcher.startIdentity} : pid === child.pid ? {kind:'live' as const,startIdentity:child.startIdentity} : {kind:'absent' as const};
  const inventory = {leases,presence:createProcessPresence(stateRoot),processes:async()=>[],probe};
  const rows = new Map<string,{action:string;result:JsonObject}[]>();
  const journal:Journal = {begin(operation) {if(rows.has(operation.id)) return {kind:'pending',result:null}; rows.set(operation.id,[]);return {kind:'new',result:null};},
    record(op,name,result) {rows.get(op)!.push({action:name,result});}, read(op) {return rows.get(op) ?? [];}};
  let live = false, terminalAlive = false, started = 0, actualArgv:readonly string[] = [], actualCwd = '', absenceChecks = 0, checkedAt = 0;
  let labels:Record<string,string|null> = {}, launchLabels:Readonly<Record<string,string>> = {}, labelWrites = 0;
  let observedSelection = selection, settlingReads = 1, settlingObserved = false;
  let unknownWriters = [{kind:'lock',session:id,pid:999,birth:'foreign'}];
  let wake!:()=>void; const ready = new Promise<void>(done => {wake=done;}); let now = 100;
  const clock = {now:()=>now,async wait(ms:number,_signal?:AbortSignal){ await ready; now += ms; }};
  const snapshot = ():ProcessSnapshot => {
    const settling = live && settlingReads-- > 0;
    if (settling) settlingObserved = true;
    const transient = {kind:'presence',session:id,pid:child.pid,birth:child.startIdentity};
    return {boot:'boot',uid:saved.uid,jobs:[],busy:[],details:[],auxiliaries:[],holders:[],unknown:1,
      unknownWriters:settling ? [...unknownWriters,transient] : unknownWriters,rosterProblems:settling ? [transient] : [],absent:isMigration?[old,otherStopped.owner]:[old],rows:live && !settling ? [{
    presence:{version:1,sessionId:id as SessionId,pid:child.pid,startIdentity:child.startIdentity,sessionFile:file,sessionName:null,kind:'top-level',mode:'tui',extensionArguments:[],hcAddress:'t2' as TerminalAddress,selection:observedSelection,build},
    lock:{identity:child,bootId:'boot',pendingOperationId:null,pendingFile:null,pendingCoreId:null,operationId:action},process:{kind:'live',pid:child.pid,birth:child.startIdentity,uid:saved.uid,pi:true,executable:pi},
    terminal:{id:'t2',address:'t2',core:'core',createdAt:2,pid:child.pid,birth:child.startIdentity,cwd,placement:{space:labels['herdr.space'] ?? null,tab:labels['herdr.tab'] ?? null},members:[]},
    home:{...home,role:'ordinary',owner:{pid:child.pid,birth:child.startIdentity},build:buildLabel}}] : []};
  };
  const hc = {async coreId(){return 'core';},async terminals(){return {complete:true,terminals:terminalAlive ? [{id:'t2',state:'live' as const}] : []};},
    async placementLabels(){return {'herdr.space':'wrong-space','herdr.tab':'wrong-tab'};},async run(){throw Error('unexpected ordinary transport');}};
  let received:PiSpawnRequest|undefined;
  const ports:RestartPorts = {readInputs:<T,>(_site:unknown,_q:unknown,parse:(v:unknown)=>T):T=>parse(inputs),expectedWorker:()=>worker,
    verifyCore:async()=>true,verifyHome:async()=>true,modelAvailable:async()=>true,snapshot:async()=>snapshot(),clock,
    exact:async()=>({journal,hc,clock,base:{leases,processInventory:inventory,processIdentity:launcher,env:{SPIDER_GLOBAL_ROOT:root,PI_CODING_AGENT_DIR:site.agentDir},
      bootId:async()=> 'boot',limits:async()=>({soft:1024,hard:100000}),shell:'/bin/sh',machineId:site.machine,core:{session:'fixture',socket:inputs.core.socket,coreId:'core'},
      launchMs:1000,reconcileMs:1000,now:clock.now,wait:clock.wait,placementFallback:()=>({'herdr.space':'wrong-space','herdr.tab':'wrong-tab'})}}),
    terminalInfo:async()=>({core:'core',terminal:'t2',live:terminalAlive,cwd,session:id,operation:action,pid:child.pid,argv:actualArgv}),
    setLabels:async(_site,_core,terminal,values)=>{expect(terminal).toBe('t2'); labelWrites++; labels={...labels,...values};},
    observeUnbound:async()=>{absenceChecks++; checkedAt=now; return terminalAlive || live ? 'present' as const : 'absent' as const;},
    terminalRun:async(_pin:unknown, request:PiSpawnRequest)=>{
      started++;received=request;if(isMigration)labels={...request.terminal!.labels}; actualArgv=request.argv; actualCwd=request.cwd; launchLabels=request.terminal!.labels; terminalAlive=true;
      if (scenario !== 'success' && scenario !== 'unplaced' && !isMigration) {terminalAlive=scenario === 'unbound-live'; wake(); return {terminal:'t2'};}
      const launchFile=request.env.SPIDER_DEPLOY_LAUNCH_FILE!;
      childWork = (async()=>{
        const env={...request.env};
        const credential=takeLaunchFile(root,launchFile,env);
        if(isMigration)expect(env.SPIDER_HERDR_HANDOFF_FILE).toBe(join(stateRoot,'handoffs',`${action}.json`));
        const bound=await bindLaunch(root,id,credential,{pid:child.pid,birth:child.startIdentity});
        if(!bound) throw Error('binding failed');
        const operationId=isMigration?action:request.terminal!.labels['spider.roam.operation'];
        const handoff=await readLaunchHandoff(stateRoot,join(stateRoot,'handoffs',`${operationId}.json`),id,file);
        childLock=await claimIdLock(stateRoot,id,child,probe,{bootId:async()=> 'boot',handoff:{operationId,nonce:handoff.nonce,file}});
        await leases.adopt(file,handoff.leaseToken,child); await removeLaunchHandoff(stateRoot,operationId); live=true;
      })().finally(wake);
      return {terminal:'t2'};
    }};
  const original={keep:true,argv:['/usr/bin/env',`SPIDER_GLOBAL_ROOT=${root}`,pi,'--session',file,'--tools','read,write'],cwd,
    labels:{'herdr.space':'space-1','herdr.tab':'tab-2'},restart_env:{TEAMS_ROUTER:'1',SPIDER_ROAM_PI:pi,PI_INTERCOM_STABLE_ID:'test-router'}};
  const roster = {sessions:[saved],jobs:[],external:{name:'external.json',sha256:'a'.repeat(64),bytes:2},writers:{name:'writers.json',sha256:'b'.repeat(64),bytes:2},busy:[]};
  if (scenario === 'legacy') {
    await expect(restoreRoster(site,roster,{q,ports})).rejects.toThrow('placement-unverified');
    expect(started).toBe(0);return;
  } else if(isMigration){
    unknownWriters=[];
    const captured=await readTerminalLaunch(site,inputs.core,{session:id,file,cwd,pid:old.pid,birth:old.birth,boot:'boot',address:'t1',created_ms:1},{
      get:async()=>({...original,state:'live',pid:old.pid,address:'t1',created_ms:1,holder:'test'}),
      process:async()=>({...old,parent:4,pi:true,env:{...original.restart_env,SPIDER_GLOBAL_ROOT:root}}),holder:async()=>({pid:4,instance:'test',birth:'holder'})});
    const launchSha256=saveTerminalLaunch(site,run,captured,captured.sha256);
    const migrationBytes=Buffer.from(canonicalJson({...census,strictness:'migration',unknown:0,final:[{...pin,launchSha256}]}));
    const migrationName='census-1111111111111111.json';writeFileSync(join(censusDir,migrationName),migrationBytes,{mode:0o600});
    const migrationInputs={...inputs,strict:'migration',sessions:[saved,otherSaved],census:{...reference,artifact:{name:migrationName,sha256:createHash('sha256').update(migrationBytes).digest('hex'),bytes:migrationBytes.length}}};
    const instruction={...q,inputsSha256:createHash('sha256').update(canonicalJson(migrationInputs)).digest('hex')};
    const prior={build:spec.build,treeSha256:'c'.repeat(64)} as const;
    const authorizeAbort=createAbortAuthorizer(async(_site,request)=>({request,kind:scenario==='apply-migration-success'?'apply-restore':'trial',generation:0,boot:'boot',publication:'not-started',
      pin:prior,observed:prior,affected:[id,otherStopped.sessionId],unaffected:[unchanged]}));
    const proof={strictness:'migration' as const,valid:true,unknown:0,writers:census.writers,homes:[{...home,owner:null},{...otherStopped,owner:null},unchanged],
      turns:[{...turn,state:'stopped' as const},{session:otherStopped.sessionId,state:'stopped' as const},{session:unchanged.sessionId,state:'busy' as const}],busy:[{session:unchanged.sessionId,kind:'turn',ageMs:1}]};
    const recoveryPorts:RestartPorts={...ports,authorizeAbort,
      replayInfo:async()=>({keep:(received as {keep?:boolean}).keep,argv:actualArgv,cwd,labels:received!.terminal!.labels,restart_env:received!.env,address:'t2',created_ms:88,state:'live',pid:child.pid}),readInputs:<T,>(_site:unknown,_q:unknown,parse:(v:unknown)=>T):T=>parse(migrationInputs),
      migration:async()=>({census:{...proof,homes:[live?{...home,owner:{pid:child.pid,birth:child.startIdentity}}:{...home,owner:null},{...otherStopped,owner:null},unchanged],
        turns:[{...turn,state:live?'idle':'stopped'},{session:otherStopped.sessionId,state:'stopped'},{session:unchanged.sessionId,state:'busy'}]} as Awaited<ReturnType<NonNullable<RestartPorts['migration']>>>['census'],restarters:{ok:true,strictness:'migration'}})};
    const recoveryRoster={...roster,sessions:migrationInputs.sessions};
    const result=await restoreRoster(site,recoveryRoster,{q:instruction,ports:recoveryPorts});await childWork;
    expect(result.terminalMap).toEqual({t1:'t2'});expect(started).toBe(1);
    expect(actualArgv).toEqual(original.argv);expect(launchLabels).toEqual(original.labels);
    const receipt=JSON.parse(fsRead(join(actDir,'launch-0.json'),'utf8'));
    expect(receipt.replay).toEqual({originalSha256:createHash('sha256').update(canonicalJson(original)).digest('hex'),launchSha256,
      address:'t2',created_ms:88,added:{SPIDER_DEPLOY_LAUNCH_FILE:received!.env.SPIDER_DEPLOY_LAUNCH_FILE,SPIDER_HERDR_HANDOFF_FILE:join(actDir,'handoff.json')}});
    expect(JSON.stringify(receipt)).not.toContain('test-router');
    const provider=restartProvider(recoveryPorts),claim=await provider.act(site,instruction);
    expect(claim.artifacts).toEqual(result.artifacts);
    const observation={...instruction,role:'observe' as const,nonce:'dddddddd-dddd-4ddd-8ddd-dddddddddddd'};
    expect(effectDigest((await provider.observe(site,observation,observation.nonce)).facts)).toBe(claim.sha256);
    expect(started).toBe(1);
    return;
  }
  await expect(restoreRoster(site,roster,{q,ports})).rejects.toThrow('restart-unverified');
  expect(started).toBe(0);
  unknownWriters = [];
  chmodSync(join(root,'bin'),0o777);
  try {
    await expect(restoreRoster(site,roster,{q,ports})).rejects.toThrow('restart-pi-invalid');
    expect(started).toBe(0);
  } finally { chmodSync(join(root,'bin'),0o700); }
  const migrationBytes = Buffer.from(canonicalJson({...census,strictness:'migration',unknown:0,final:[{...pin,launchSha256:'c'.repeat(64)}]}));
  const migrationName = 'census-1111111111111111.json'; writeFileSync(join(censusDir,migrationName),migrationBytes,{mode:0o600});
  const migrationInputs = {...inputs,strict:'migration',census:{...reference,artifact:{name:migrationName,sha256:createHash('sha256').update(migrationBytes).digest('hex'),bytes:migrationBytes.length}}};
  const quiet = {strictness:'migration' as const,homes:[{...home,owner:null}],writers:census.writers,unknown:0,turns:[{...turn,state:'stopped' as const}],busy:[],valid:true};
  const migrationPorts:RestartPorts = {...ports,readInputs:<T,>(_site:unknown,_q:unknown,parse:(v:unknown)=>T):T=>parse(migrationInputs),
    migration:async()=>({census:quiet,restarters:{ok:true,strictness:'compatible'}})};
  await expect(restoreRoster(site,roster,{q,ports:migrationPorts})).rejects.toThrow('migration-restarters-required');
  await expect(restoreRoster(site,roster,{q,ports:{...migrationPorts,migration:async()=>({census:{...quiet,strictness:'compatible'},restarters:{ok:true,strictness:'migration'}})}})).rejects.toThrow('migration-quiet-required');
  await expect(restoreRoster(site,roster,{q,ports:{...ports,modelAvailable:async()=>false}})).rejects.toThrow('restart-unverified');
  replaceFixtureFile(file,Buffer.concat([transcript,Buffer.from(JSON.stringify({type:'message',id:'later',parentId:'c',timestamp:'2026-01-01T00:00:04.000Z',message:{role:'user',content:'later',timestamp:2}})+'\n')]));
  await expect(restoreRoster(site,roster,{q,ports})).rejects.toThrow('restart-drift');
  replaceFixtureFile(file,transcript);
  expect(started).toBe(0);
  if (scenario !== 'success' && scenario !== 'unplaced') {
    await expect(restoreRoster(site,roster,{q,ports})).rejects.toThrow(scenario === 'unbound-absent' ? 'restart-unbound-absent' : 'restart-unbound-unknown');
    expect(absenceChecks).toBe(1); expect(checkedAt).toBeGreaterThanOrEqual(1100);
    await expect(restoreRoster(site,roster,{q,ports})).rejects.toThrow();
    expect(started).toBe(1);
    return;
  }
  const result = await restoreRoster(site,roster,{q,ports});
  await childWork;
  expect(started).toBe(1); expect(settlingObserved).toBe(true); expect(actualCwd).toBe(cwd);
  if (scenario === 'unplaced') {
    expect(labels).toEqual({}); expect(labelWrites).toBe(0);
    expect(launchLabels['herdr.space']).toBeUndefined(); expect(launchLabels['herdr.tab']).toBeUndefined();
  } else {
    expect(labels).toEqual({'herdr.space':'space-1','herdr.tab':'tab-2'}); expect(labelWrites).toBe(1);
    expect(launchLabels).toMatchObject({'herdr.space':'space-1','herdr.tab':'tab-2'});
  }
  expect(actualArgv.slice(-9)).toEqual([pi,'--session',file,'--provider','virtual','--model','router/model','--thinking','high']);
  expect(result.terminalMap).toEqual({t1:'t2'});
  expect(restartArtifacts(site,q,[saved])).toEqual(result.artifacts);
  const mappingPath = join(actDir,'terminals.json'), mappingBytes = fsRead(mappingPath);
  replaceFixtureFile(mappingPath,Buffer.from('{}'));
  expect(() => restartArtifacts(site,q,[saved])).toThrow();
  replaceFixtureFile(mappingPath,mappingBytes);
  const launch = result.artifacts.find(ref => ref.name === 'launch-0.json'); expect(launch).toBeDefined();
  const bytes = fsRead(join(actDir,launch!.name));
  expect(createHash('sha256').update(bytes).digest('hex')).toBe(launch!.sha256);
  expect(JSON.parse(bytes.toString())).toEqual({run,action,session:id,argv:actualArgv,cwd,selection,terminal:{prior:'t1',new:'t2'},bound:{pid:child.pid,birth:child.startIdentity,boot:'boot'}});
  expect(await restoreRoster(site,roster,{q,ports})).toEqual(result);
  expect(started).toBe(1);
  const originalArgv = actualArgv, launchPath = join(actDir,launch!.name), savedLaunchPath = `${launchPath}.saved`;
  renameSync(launchPath,savedLaunchPath);
  actualArgv = actualArgv.map((part,index) => index === 2 ? 'different wrapper' : part);
  await expect(restoreRoster(site,roster,{q,ports})).rejects.toThrow();
  expect(existsSync(launchPath)).toBe(false);
  actualArgv = originalArgv; renameSync(savedLaunchPath,launchPath);
  const provider = restartProvider(ports);
  const claim = await provider.act(site,q);
  expect(claim.name).toBe('claim.json');
  expect(claim.artifacts).toEqual(result.artifacts);
  const observeQ = {...q,role:'observe' as const,nonce:'dddddddd-dddd-4ddd-8ddd-dddddddddddd'};
  const observed = await provider.observe(site,observeQ,observeQ.nonce);
  expect(observed.facts).toMatchObject({run,step:'restart',generation:0,selectionSha256:selectionSha,homes:result.homes});
  expect(observed.facts.censusAt).toEqual(expect.any(Number));
  expect(effectDigest(observed.facts)).toBe(claim.sha256);
  expect(started).toBe(1);
  if (scenario === 'success') {
    labels['herdr.tab'] = 'tampered';
    await expect(restoreRoster(site,roster,{q,ports})).rejects.toThrow('placement-mismatch');
    await expect(provider.observe(site,observeQ,observeQ.nonce)).rejects.toThrow('placement-mismatch');
    expect(labelWrites).toBe(1);
    labels['herdr.tab'] = 'tab-2';
  }
  observedSelection = {...selection,model:'physical'};
  await expect(restoreRoster(site,roster,{q,ports})).rejects.toThrow('restart-unverified');
  await expect(provider.observe(site,observeQ,observeQ.nonce)).rejects.toThrow('restart-unverified');
  expect(started).toBe(1);
});


it('revalidates a live-only captured selection against the pinned transcript leaf', () => {
  const root = mkdtempSync(join(tmpdir(),'d18-')); onTestFinished(()=>rmSync(root,{recursive:true,force:true}));
  const id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', file = join(root,'session.jsonl');
  const rows = [{type:'session',version:3,id,cwd:root,timestamp:'2026-01-01T00:00:00.000Z'},
    {type:'message',id:'leaf',parentId:null,timestamp:'2026-01-01T00:00:01.000Z',message:{role:'assistant',provider:'physical',model:'physical',content:[],timestamp:1}}];
  const bytes = Buffer.from(rows.map(row=>JSON.stringify(row)).join('\n')+'\n'); writeFileSync(file,bytes,{mode:0o600});
  const selection = {provider:'virtual',model:'router/model',thinking:'high' as const};
  const session = {home:{sessionId:id,machine:deployFakes().site.machine,epoch:null,owner:{pid:3,birth:'old'},role:'router' as const,build:'old'},
    kind:'resident' as const,launcher:'herdr-pane' as const,uid:process.getuid!(),createdAt:1,boot:'boot',core:'core',terminal:'t1',cwd:root,file,...selection};
  const pin = {session:id,leaf:'leaf',bytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')};
  expect(()=>verifyRestartPin(session,pin,selection)).not.toThrow();
  replaceFixtureFile(file,Buffer.concat([bytes,Buffer.from(JSON.stringify({type:'message',id:'next',parentId:'leaf',timestamp:'2026-01-01T00:00:02.000Z',message:{role:'user',content:'next',timestamp:2}})+'\n')]));
  expect(()=>verifyRestartPin(session,pin,selection)).toThrow();
});
