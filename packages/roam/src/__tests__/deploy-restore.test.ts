import {fixtureLaunchAdapter,stoppedLaunch} from './restore-test-support';
import { piSessionId } from "./deploy-session-fixture";
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, onTestFinished, test, vi } from 'vitest';
import { deployFakes, fixtureBuild } from './deploy-fakes';
import { actionId, artifactPath, canonicalJson, type Job, type Provider, type Request, type Session, type Site } from '../deploy-wire';
import { beginPause, readPause } from '../maintenance';
import { readSavedPause, savePause } from '../maintenance-cli';
import { readAdmission, readServicePermit, revokePermits, setAdmission } from '../deploy-admission';
import { execute, successReceipt } from '../deploy-action';
import { privateBytes } from '../fleet-observe';
import { presenceBuild } from '../fleet-record';
import { restartSelectionSha256, type RestartInputs, type RestartPorts } from '../deploy-supervisor';
import { createContinuationVerifier, type AbortProof, type ContinuationVerdict, type Ref } from '../deploy-continue';
import { finishProvider, restoreBeforePublication, resumeProvider, withRestoreInputs, restoreRestartProvider, type RestoreBindings, type RestorePlan } from '../deploy-restore';

const owner = vi.hoisted(()=>({birth:'writer',stop:''}));
vi.mock('../../../subagents/src/process-identity',()=>({processStartTime:()=> 'current'}));
vi.mock('../launcher',()=>({createExactLaunchAdapter:(args:Parameters<typeof fixtureLaunchAdapter>[0])=>fixtureLaunchAdapter(args)}));
vi.mock(import('../maintenance'),async original=>{
  const actual=await original();
  return {...actual,async endPause(root:string,run:string) {
    if (owner.stop==='marker') throw Error('interrupted');
    const result=await actual.endPause(root,run);
    if (owner.stop==='release') throw Error('interrupted');
    return result;
  }};
});
vi.mock(import('../deploy-continue'),async original=>{
  const actual=await original();
  return {...actual,async pinContinuation(...args:Parameters<typeof actual.pinContinuation>) {
    const result=await actual.pinContinuation(...args);
    if (owner.stop==='journal') throw Error('interrupted');
    return result;
  }};
});
vi.mock('@spider/herdr/jobs/handoff',()=>({processStartIdentity:()=>owner.birth}));
vi.mock(import('@spider/herdr/sessions/id-lock'),async original=>({...await original(),localBootId:async()=> 'boot'}));
const hash = (bytes:string|Buffer)=>createHash('sha256').update(bytes).digest('hex');
function put(file:string,data:string) {
  mkdirSync(dirname(file),{recursive:true,mode:0o700});
  writeFileSync(file,data,{flag:'wx',mode:0o600});
}
async function fixture(count=0,abort=false) {
  const root=mkdtempSync(join(realpathSync(tmpdir()),'restore-'));
  onTestFinished(()=>{owner.stop='';rmSync(root,{recursive:true,force:true});});
  put(join(root,'roam/config.json'),'{}'); put(join(root,'agent/settings.json'),'{}');
  const site:Site={...deployFakes().site,root,agentDir:join(root,'agent'),runDir:join(root,'roam/deploy/runs')};
  const run=randomUUID(),target=site.machine,workerSha256=hash('worker');
  const sessions:Session[]=Array.from({length:count},(_,i)=>({uid:process.getuid!(),boot:'boot',createdAt:1,kind:'resident',launcher:'herdr-pane',
    core:'core',terminal:`p${i}`,file:join(root,`session${i}.jsonl`),cwd:root,provider:'provider',model:'model',thinking:'high',placement:{space:null,tab:null},
    home:{sessionId:piSessionId(),role:'ordinary',machine:target,epoch:null,owner:{pid:11+i,birth:`old${i}`},build:presenceBuild(fixtureBuild)}}));
  const spec=canonicalJson({version:2,run,hub:randomUUID(),machines:[target],workers:{[target]:workerSha256},settings:{[target]:hash('{}')},
    homes:sessions.map(s=>s.home),build:fixtureBuild});
  const specSha256=hash(spec),input={name:'spec.json',sha256:specSha256,bytes:spec.length};
  function store(action:string,slot:string,name:string,value:unknown):Ref {
    const bytes=canonicalJson(value);
    put(artifactPath(site,run,action,slot,name),bytes);
    return {artifact:{name,sha256:hash(bytes),bytes:Buffer.byteLength(bytes)},from:{run,action,slot}};
  }
  function ref(q:Request,name:string,slot='act'):Ref {
    const data=privateBytes(artifactPath(site,run,q.action,slot,name),1048576);
    return {artifact:{name,bytes:data.length,sha256:hash(data)},from:{run,action:q.action,slot}};
  }
  let ordinal=0;
  function request(step:Extract<Request['step'],Request['verb']>,prior?:{journal:Ref;observation:Ref},restart?:RestartInputs):Request {
    const inputs=restart ?? {version:1,...(prior?{prior}:{})},action=actionId(run,target,step,specSha256,++ordinal);
    const q:Request={version:1,run,parent:run,action,step,verb:step,target,ordinal,revision:ordinal,intentAt:ordinal*100,
      input,specSha256,workerSha256,inputsSha256:hash(canonicalJson(inputs)),role:'act',nonce:randomUUID(),...(restart?{session:sessions[0].home.sessionId}:{})};
    put(artifactPath(site,run,action,'in','spec.json'),spec);
    store(action,'inputs','inputs.json',inputs); store(action,'act','request.json',q);
    store(action,'act','started.json',{pid:process.pid,birth:'writer'});
    return q;
  }
  const pause=request('pause'),resume=request('resume');
  await beginPause(root,run); await setAdmission(root,run,'closed');
  const external=store(hash('preflight'),'act','external.json',{version:1});
  const journal=store(pause.action,'act','journal.json',{version:1,source:{run,action:pause.action,slot:'act'},generation:2,prior:external});
  const job:Job={mode:'supervisor',label:'agent.service',node:'/node',path:'/agent',definitionSha256:hash('old'),active:true,pid:41,birth:'old'};
  const idle:Job={...job,label:'idle.service',active:false,pid:null,birth:null};
  const jobs=[job,idle], expected={...job,definitionSha256:abort?job.definitionSha256:hash('new')};
  const record={version:1 as const,run,machine:target,releaseSha256:hash('release'),rosterSha256:hash('roster'),observedAt:1,expiresAt:2,
    action:pause.nonce,preflight:'/preflight',authoritySha256:hash('authority'),loadersSha256:hash('loader'),inhibitionSha256:external.artifact.sha256};
  await savePause(root,{phase:'fenced',record,jobs},null); await savePause(root,{phase:'drained',record,jobs},'fenced');
  const install=hash('install'),replacements=store(install,'act','replacements.json',{version:1,run,action:install,replacements:[{
    kind:'systemd-service',id:job.label,priorSha256:job.definitionSha256,newSha256:expected.definitionSha256},
    {kind:'systemd-timer',id:'extra.timer',priorSha256:hash('old timer'),newSha256:hash('new timer')}]});
  const successors=sessions.map((s,i)=>{
    const action=hash(`launch${i}`),launch=store(action,'act',`launch-${i}.json`,{run,action,session:s.home.sessionId,argv:Array(9).fill('pi'),cwd:s.cwd,
      selection:{provider:s.provider,model:s.model,thinking:s.thinking},terminal:{prior:s.terminal,new:`n${i}`},bound:{pid:71+i,birth:`new${i}`,boot:'boot'}});
    return {run,generation:2,pi:'/pi',launch,previousBrokers:[],brokerSha256:hash('broker')};
  });
  const effects:string[]=[];
  let active=false,services=false,keep=false,crash='',adopt=true,publication:AbortProof['publication']='not-started';
  function stop(point:string) { if (crash===point) throw Error('interrupted'); }
  const observed=():Job[]=>[active?{...expected,pid:52,birth:'new'}:{...expected,active:false,pid:null,birth:null},idle];
  const plan:RestorePlan={pause,generation:2,external,journal,route:{coreId:'core',socket:'/core'},sessions,successors:[],strict:'compatible',
    release:abort?{kind:'abort',publicationIntent:false}:{kind:'published',publication:'success',install,replacements,jobs:[expected,idle]}};
  const pin={build:fixtureBuild,treeSha256:hash('prior')};
  const ports:RestoreBindings={
    authorize:async(_site,q)=>({...plan,request:q}),health:async()=>({ok:true}),settle:async()=>({ok:true}),
    abortProof:async(_site,q)=>({request:q,kind:'abort',generation:2,boot:'boot',pin,observed:pin,publication,affected:sessions.map(s=>s.home.sessionId),unaffected:[]}),
    inspectExternal:async(_site,q)=>{stop(q.step==='resume'?'permit':'normal');return (q.step==='resume'?services:keep)?'after':'before';},
    adapters:{
      observePause:async()=>{effects.push('pause');return {state:'closed',run,generation:2,startedAt:1,expiresAt:120001,binding:hash('binding'),journal};},
      observeJobs:async()=>observed(),
      restoreJobs:async()=>{effects.push('start');active=true;stop('start');return {ok:true};},
      restoreExternal:async(_site,_prior,_from,_journal,verified,_route,at,strictness,map,replacement,phase)=>{
        expect(phase).toBe(verified?'deferred':'services');
        expect(replacement).toEqual(abort?null:replacements);
        if (verified) {
          expect(await readAdmission(root)).toMatchObject({mode:'normal'});
          expect(map).toEqual(Object.fromEntries(sessions.slice(0,plan.successors.length).map((s,i)=>[s.terminal,`n${i}`])));
          effects.push('keep');keep=true;stop('keep');
        } else {
          expect(readPause(root)).toBeNull();expect(readServicePermit(root,job.label)?.definitionSha256).toBe(expected.definitionSha256);
          expect(readServicePermit(root,idle.label)).toBeNull();effects.push('definitions');services=true;stop('definitions');
        }
        store(at.action,at.slot,'restore.json',{version:1,run,generation:2,prior:external.artifact.sha256});
        return {strictness,ok:true};
      },
      checkAdoption:async(_site,s)=>{effects.push(`adopt:${s.terminal}`);stop('adoption');return adopt?{ok:true}:{ok:false,reason:'owner-drift'};},
    },
  };
  const provider=(q:Request):Provider=>abort?restoreBeforePublication:q.step==='restart'?restoreRestartProvider:q.step==='resume'?resumeProvider:finishProvider;
  async function runJob(q:Request,verdict?:ContinuationVerdict) {
    owner.birth=q.role==='act'?'writer':'reader';
    const result=await withRestoreInputs({...ports,verdict},()=>execute(site,q,provider(q),verdict));
    return successReceipt(site,q,result,'boot');
  }
  async function observe(q:Request) {
    const nonce=randomUUID(),slot=`observe-${nonce.replaceAll('-','')}`;
    store(q.action,slot,'request.json',{...q,role:'observe',nonce});
    store(q.action,slot,'started.json',{pid:process.pid,birth:'reader'});
    const receipt=await runJob({...q,role:'observe',nonce});
    const data=privateBytes(artifactPath(site,run,q.action,slot,'observation.json'),1048576);
    return {receipt,nonce,observation:ref(q,'observation.json',slot),facts:JSON.parse(data.toString()).facts};
  }
  function finish() {
    plan.closed=ref(resume,'closed-pause.json');plan.successors=successors;
    return request('finish');
  }
  async function replacement(old:Request,outcome:'partial'|'unknown'='partial') {
    if (old.step!=='resume' && old.step!=='finish') throw Error('invalid fixture step');
    const {nonce,observation}=await observe(old),prior={journal:ref(old,'continuation.json'),observation};
    const q=request(old.step,prior),closed=ref(resume,'closed-pause.json');plan.closed=closed;
    const verify=createContinuationVerifier({recoverOutcome:async()=>({request:q,prior,closed,generation:2,boot:'boot',nonce,writer:'settled',outcome,
      jobs:observed(),settledAt:old.intentAt+1,requestedAt:old.intentAt+2,receivedAt:old.intentAt+3,checkedAt:q.intentAt+1})});
    return {q,verdict:await verify(site,q,prior)};
  }
  async function oldRestart() {
    const session=sessions[0],{home,provider,model,thinking,cwd}=session,id=home.sessionId,selection={provider,model,thinking};
    const transcript=[{type:'session',id,version:3,cwd},{type:'model_change',id:'a',parentId:null,provider,modelId:model},
      {type:'thinking_level_change',id:'b',parentId:'a',thinkingLevel:thinking}]
      .map(row=>canonicalJson({...row,timestamp:'2026-01-01T00:00:00.000Z'})).join('\n')+'\n';
    put(session.file,transcript);
    const pi={path:join(root,'pi'),sha256:hash('pi')};writeFileSync(pi.path,'pi',{mode:0o700,flag:'wx'});
    const census=store(hash('stop'),'act','census-0123456789abcdef.json',{version:1,strictness:plan.strict,unknown:0,unknownSessions:[],unknownWriters:[],
      homes:[{...home,owner:null}],turns:[{session:id,owner:home.owner,state:'stopped',boot:'boot'}],busy:[],details:[],auxiliaries:[],holders:[],tiedBrokers:[],
      final:[{session:id,leaf:'b',bytes:transcript.length,sha256:hash(transcript),
        ...plan.strict==='migration'?await stoppedLaunch(site,run,session,plan.route.socket,pi.path):{}}],writers:{name:'writers.json',sha256:hash('writers'),bytes:2}});
    const inputs:RestartInputs={version:1,generation:2,sessions:[session],selection,census,pi,core:plan.route,expectedBuild:home.build!,
      settingsSha256:hash('{}'),selectionSha256:restartSelectionSha256(id,selection),strict:plan.strict};
    ports.restart={expectedWorker:()=>workerSha256,verifyCore:async()=>true,verifyHome:async()=>true,modelAvailable:async()=>true,
      snapshot:async()=>({boot:'boot',uid:session.uid,rows:[],absent:[home.owner]}),
      exact:async()=>({base:{env:{SPIDER_GLOBAL_ROOT:root,PI_CODING_AGENT_DIR:site.agentDir},machineId:target,
        core:inputs.core,processIdentity:{pid:process.pid,startIdentity:'current'},launchMs:0},hc:{}}),
      terminalRun:async()=>{effects.push('spawn');throw Error('lost reply');},observeUnbound:async()=> 'unknown',
    } as unknown as RestartPorts;
    return request('restart',undefined,inputs);
  }
  return {root,run,runJob,resume,observe,finish,replacement,ports,effects,plan,request,oldRestart,store,
    disappeared:()=>{active=false;},
    crash:(point:string)=>{crash=point;owner.stop=point;},deny:()=>{adopt=false;},published:()=>{publication='published';}};
}

test('restricted release and empty finish return complete, independently observed receipts',async()=>{
  const f=await fixture();
  const act=await f.runJob(f.resume);
  expect(act.artifacts.map(a=>a.name)).toEqual(['claim.json','closed-pause.json','continuation.json','restore.json']);
  expect((await f.observe(f.resume)).receipt.effectSha256).toBe(act.effectSha256);
  expect(await readAdmission(f.root)).toMatchObject({mode:'services'});
  const finish=f.finish(),done=await f.runJob(finish);
  expect(done.artifacts.map(a=>a.name)).toEqual(['claim.json','continuation.json','restore.json']);
  expect((await f.observe(finish)).receipt.effectSha256).toBe(done.effectSha256);
  expect(f.effects).toEqual(['pause','definitions','start','keep']);
  expect((await readSavedPause(f.root,f.run)).phase).toBe('restored');
});

test('pre-write recovery receipts name the reopened admission and its closed pause',async()=>{
  const f=await fixture(0,true),old=f.ports.abortProof;
  f.plan.strict='migration';f.plan.release={kind:'trial',publicationIntent:false};
  f.ports.abortProof=async(site,q)=>{const proof=await old(site,q);return proof && {...proof,kind:'trial'};};
  await f.runJob(f.resume);const finish=f.finish(),receipt=await f.runJob(finish);
  const admission=receipt.artifacts.find(a=>a.name==='admission-restored.json');expect(admission).toBeDefined();
  const data=privateBytes(artifactPath({ ...deployFakes().site,root:f.root,runDir:join(f.root,'roam/deploy/runs') },f.run,finish.action,'act','admission-restored.json'),4096);
  expect(JSON.parse(data.toString())).toMatchObject({run:f.run,generation:2,mode:'normal',previous:f.plan.closed!.artifact.sha256,journal:f.plan.journal.artifact.sha256});
});

test('the empty restart opens roster admission only after health, without a launch',async()=>{
  const f=await fixture(); await f.runJob(f.resume);
  const q=f.request('restart');
  const receipt=await f.runJob(q);
  expect((await f.observe(q)).receipt.effectSha256).toBe(receipt.effectSha256);
  expect(receipt.artifacts.map(a=>a.name)).toEqual(['claim.json']);
  expect(await readAdmission(f.root)).toMatchObject({mode:'roster'});
});
for (const point of ['release','permit','definitions','start','normal','keep']) {
  test(`a crash at ${point} needs a new verified action, without repeating completed effects`,async()=>{
    const f=await fixture();
    const finishing=point==='keep'||point==='normal';
    if (finishing) await f.runJob(f.resume);
    const old=finishing?f.finish():f.resume;
    f.crash(point);
    await expect(f.runJob(old)).rejects.toThrow(finishing?'keep not restored':'interrupted');
    f.crash('');
    await expect(f.runJob(old)).rejects.toThrow();
    if (old.step!=='resume' && old.step!=='finish') throw Error('invalid fixture step');
    await expect(f.runJob(f.request(old.step))).rejects.toThrow('not-authorized');
    const {q,verdict}=await f.replacement(old);
    expect(verdict.check.ok).toBe(true);
    await expect(f.runJob(q)).rejects.toThrow('not-authorized');
    await expect(f.runJob(q,{...verdict})).rejects.toThrow('not-authorized');
    const receipt=await f.runJob(q,verdict);
    expect((await f.observe(q)).receipt.effectSha256).toBe(receipt.effectSha256);
    expect(f.effects).toEqual(['pause','definitions','start',...(finishing?['keep']:[])]);
  });
}
test('an unknown manager outcome stays held even with a live replacement',async()=>{
  const f=await fixture(); f.crash('start');
  await expect(f.runJob(f.resume)).rejects.toThrow('interrupted'); f.crash('');
  const {q,verdict}=await f.replacement(f.resume,'unknown');
  expect(verdict.check.ok).toBe(false);
  await expect(f.runJob(q,verdict)).rejects.toThrow('not-authorized');
  expect(f.effects).toEqual(['pause','definitions','start']);
});
for (const publication of ['unknown','failed'] as const) {
  test(`${publication} publication never clears the marker or starts a service`,async()=>{
    const f=await fixture(); Object.assign(f.plan.release,{publication});
    await expect(f.runJob(f.resume)).rejects.toThrow('not-authorized');
    expect(readPause(f.root)).toMatchObject({run:f.run});expect(f.effects).toEqual([]);
  });
}
for (const denial of ['denied','intent','published'] as const) {
  test(`abort refused: ${denial}`,async()=>{
    const f=await fixture(0,true);
    if (denial==='denied') f.ports.abortProof=async()=>null;
    if (denial==='intent') Object.assign(f.plan.release,{publicationIntent:true});
    if (denial==='published') f.published();
    await expect(f.runJob(f.resume)).rejects.toThrow('not-authorized');
    expect(readPause(f.root)).toMatchObject({run:f.run});expect(f.effects).toEqual([]);
  });
}
for (const abort of [false,true]) {
  test(`all successors and mapped terminals are checked on ${abort?'abort':'publication'}`,async()=>{
    const f=await fixture(2,abort); await f.runJob(f.resume);
    await setAdmission(f.root,f.run,'roster');
    const q=f.finish(),receipt=await f.runJob(q);
    expect(f.effects.slice(3,6)).toEqual(['adopt:p0','adopt:p1','keep']);
    expect((await f.observe(q)).receipt.effectSha256).toBe(receipt.effectSha256);
  });
}
test('owner drift holds before normal admission and keep',async()=>{
  const f=await fixture(1);await f.runJob(f.resume);await setAdmission(f.root,f.run,'roster'); f.deny();
  await expect(f.runJob(f.finish())).rejects.toThrow('owner-drift');
  expect(await readAdmission(f.root)).toMatchObject({mode:'roster'});
  expect(f.effects).not.toContain('keep');
});
test('finish reports a successor placement mismatch by name',async()=>{
  const f=await fixture(1);
  await f.runJob(f.resume);
  await setAdmission(f.root,f.run,'roster');
  f.ports.adapters!.checkAdoption=async()=>({ok:false,reason:'placement-mismatch'});
  await expect(f.runJob(f.finish())).rejects.toThrow('placement-mismatch');
});

test.each(['returned','thrown'] as const)('a %s changed-core hold keeps its name after successor verification',async kind=>{
  const f=await fixture(1);await f.runJob(f.resume);await setAdmission(f.root,f.run,'roster');
  f.ports.adapters!.restoreExternal=async()=>{
    if(kind==='thrown')throw Error('herdr-core-restarted');
    return {ok:false,strictness:'compatible',reason:'herdr-core-restarted'};
  };
  await expect(f.runJob(f.finish())).rejects.toThrow('herdr-core-restarted');
  expect(f.effects).toContain('adopt:p0');
  expect(f.effects).not.toContain('keep');
  expect(await readAdmission(f.root)).toMatchObject({mode:'normal'});
  expect((await readSavedPause(f.root,f.run)).phase).toBe('resuming');
});

test('a warning from keep never becomes a successful finish receipt',async()=>{
  const f=await fixture(); await f.runJob(f.resume);
  f.ports.adapters!.restoreExternal=async()=>({ok:true,strictness:'compatible',warnings:['keep not restored: terminal replaced']});
  await expect(f.runJob(f.finish())).rejects.toThrow('keep not restored');
  expect(await readAdmission(f.root)).toMatchObject({mode:'normal'});
  expect((await readSavedPause(f.root,f.run)).phase).toBe('resuming');
});

test('no roster access when the health proof is missing',async()=>{
  const f=await fixture(); await f.runJob(f.resume);
  f.ports.health=async()=>({ok:false,reason:'health-failed'});
  await expect(f.runJob(f.request('restart'))).rejects.toThrow('health-failed');
  expect(await readAdmission(f.root)).toMatchObject({mode:'services'});
});

for (const point of ['journal','marker']) {
  test(`a crash at ${point} cannot re-enter a closed release with a continuation`,async()=>{
    const f=await fixture();f.crash(point);
    await expect(f.runJob(f.resume)).rejects.toThrow('interrupted');f.crash('');
    expect(readPause(f.root)).toMatchObject({run:f.run});
    await expect(f.runJob(f.resume)).rejects.toThrow();
    await expect(f.replacement(f.resume)).rejects.toThrow();
    expect(f.effects).toEqual(['pause']);
  });
}
test('continuation holds when an observed successor service has since vanished',async()=>{
  const f=await fixture();f.crash('start');
  await expect(f.runJob(f.resume)).rejects.toThrow('interrupted');f.crash('');
  const {q,verdict}=await f.replacement(f.resume);f.disappeared();
  await expect(f.runJob(q,verdict)).rejects.toThrow('job-drift');
  expect(f.effects.filter(e=>e==='start')).toHaveLength(1);
});
for (const denyAt of [2,3,4]) {
  test(`old pin rechecked on grant and spawn: deny at ${denyAt}`,async()=>{
    const f=await fixture(1,true);await f.runJob(f.resume);
    const old=f.ports.abortProof; let checks=0;
    f.ports.abortProof=async(s,q)=>++checks===denyAt?null:old(s,q);
    const q=await f.oldRestart();
    await expect(f.runJob(q)).rejects.toThrow();
    expect(checks).toBe(Math.min(3,denyAt));
    expect(f.effects.filter(e=>e==='spawn')).toHaveLength(denyAt===4?1:0);
    await expect(f.runJob(q)).rejects.toThrow();
    expect(f.effects.filter(e=>e==='spawn')).toHaveLength(denyAt===4?1:0);
  });
}

test('a partial abort verifies unaffected owners and maps only the stopped session',async()=>{
  const f=await fixture(2,true),old=f.ports.abortProof,[first,other]=f.plan.sessions;
  f.ports.abortProof=async(s,q)=>{
    const proof=await old(s,q);
    return proof && {...proof,affected:[first.home.sessionId],unaffected:[other.home]};
  };
  await f.runJob(f.resume);await setAdmission(f.root,f.run,'roster');
  const finish=f.finish(); f.plan.successors=f.plan.successors.slice(0,1);
  await f.runJob(finish);
  const {facts}=await f.observe(finish);
  expect(facts.homes[1]).toEqual(other.home);
  expect(f.effects).not.toContain('adopt:p1');
});
test('missing successor cannot open admission',async()=>{
  const f=await fixture(2);await f.runJob(f.resume);await setAdmission(f.root,f.run,'roster');
  const finish=f.finish();f.plan.successors=f.plan.successors.slice(0,1);
  await expect(f.runJob(finish)).rejects.toThrow('owner-drift');
  expect(await readAdmission(f.root)).toMatchObject({mode:'roster'});
});
test('a returned manager success cannot replace an actual service observation',async()=>{
  const f=await fixture(); f.ports.adapters!.restoreJobs=async()=>({ok:true});
  await expect(f.runJob(f.resume)).rejects.toThrow('unknown-effect');
  expect((await f.observe(f.resume)).facts.restored).toBe(false);
});
test('a lost keep reply is not a finished site even when the keep state changed',async()=>{
  const f=await fixture(); await f.runJob(f.resume);const q=f.finish(); f.crash('keep');
  await expect(f.runJob(q)).rejects.toThrow('keep not restored');f.crash('');
  expect((await f.observe(q)).facts.restored).toBe(false);
});
test('a wrong replacements origin cannot release the marker',async()=>{
  const f=await fixture();const r=f.plan.release;
  if (r.kind!=='published') throw Error('fixture');
  r.install=hash('different');
  await expect(f.runJob(f.resume)).rejects.toThrow('not-authorized');
  expect(readPause(f.root)).toMatchObject({run:f.run});
});
test('an expected definition without its matching approved replacement holds',async()=>{
  const f=await fixture();const r=f.plan.release;
  if (r.kind!=='published') throw Error('fixture');
  const action=hash('empty');r.install=action;
  r.replacements=f.store(action,'act','replacements.json',{version:1,run:f.run,action,replacements:[]});
  await expect(f.runJob(f.resume)).rejects.toThrow('not-authorized');
  expect(f.effects).toEqual([]);
});
test('unsettled work blocks the release before pinning',async()=>{
  const f=await fixture();f.ports.settle=async()=>({ok:false,reason:'unknown-effect'});
  await expect(f.runJob(f.resume)).rejects.toThrow('not-authorized');
  expect(f.effects).toEqual([]);expect(readPause(f.root)).toMatchObject({run:f.run});
});

test('finish refuses a missing active service permit before normal admission',async()=>{
  const f=await fixture();await f.runJob(f.resume);
  await revokePermits(f.root,f.run);
  await expect(f.runJob(f.finish())).rejects.toThrow('not-authorized');
  expect(await readAdmission(f.root)).toMatchObject({mode:'services'});
  expect(f.effects).not.toContain('keep');
});
test('trial restores the prior pin without authorizing replacements',async()=>{
  const f=await fixture(0,true),prior=f.ports.abortProof;
  f.plan.strict='migration';f.plan.release={kind:'trial',publicationIntent:false};
  f.ports.abortProof=async(s,q)=>{
    const p=await prior(s,q);return p && {...p,kind:'trial'};
  };
  await f.runJob(f.resume);await f.runJob(f.finish());
  expect(f.effects).toEqual(['pause','definitions','start','keep']);
});

test.each(['trial','apply-restore'] as const)('%s protected restart allows a verified busy unchanged owner',async kind=>{
  const f=await fixture(2,true),prior=f.ports.abortProof;
  f.plan.strict='migration';f.plan.release={kind,publicationIntent:false};
  f.ports.abortProof=async(s,q)=>{
    const proof=await prior(s,q);return proof && {...proof,kind,affected:[f.plan.sessions[0].home.sessionId],unaffected:[f.plan.sessions[1].home]};
  };
  await f.runJob(f.resume);await setAdmission(f.root,f.run,'roster');
  const q=await f.oldRestart(),[stopped,live]=f.plan.sessions;
  f.ports.restart!.migration=async()=>({restarters:{ok:true,strictness:'migration'},census:{strictness:'migration',valid:true,unknown:0,
    writers:{name:'writers.json',sha256:hash('writers'),bytes:2},homes:[{...stopped.home,owner:null},live.home],
    turns:[{session:stopped.home.sessionId,state:'stopped',ageMs:null,seq:null,since:null,renewedAt:null,observedAt:100,boot:stopped.boot,owner:stopped.home.owner!},
      {session:live.home.sessionId,state:'busy',ageMs:1,seq:1,since:99,renewedAt:100,observedAt:100,boot:live.boot,owner:live.home.owner!}],
    busy:[{session:live.home.sessionId,kind:'turn',ageMs:1}]}});
  await expect(f.runJob(q)).rejects.toThrow('restart-unbound-unknown');
  expect(f.effects.filter(effect=>effect==='spawn')).toHaveLength(1);
  await expect(f.runJob(q)).rejects.toThrow();
  expect(f.effects.filter(effect=>effect==='spawn')).toHaveLength(1);
});

test.each(['trial','apply-restore'] as const)('%s protected restart holds on an unknown writer',async kind=>{
  const f=await fixture(2,true),prior=f.ports.abortProof;
  f.plan.strict='migration';f.plan.release={kind,publicationIntent:false};
  f.ports.abortProof=async(s,q)=>{
    const proof=await prior(s,q);return proof && {...proof,kind,affected:[f.plan.sessions[0].home.sessionId],unaffected:[f.plan.sessions[1].home]};
  };
  await f.runJob(f.resume);await setAdmission(f.root,f.run,'roster');
  const q=await f.oldRestart(),[stopped,live]=f.plan.sessions;
  f.ports.restart!.migration=async()=>({restarters:{ok:true,strictness:'migration'},census:{strictness:'migration',valid:true,unknown:1,
    writers:{name:'writers.json',sha256:hash('writers'),bytes:2},homes:[{...stopped.home,owner:null},live.home],
    turns:[{session:stopped.home.sessionId,state:'stopped',ageMs:null,seq:null,since:null,renewedAt:null,observedAt:100,boot:stopped.boot,owner:stopped.home.owner!},
      {session:live.home.sessionId,state:'busy',ageMs:1,seq:1,since:99,renewedAt:100,observedAt:100,boot:live.boot,owner:live.home.owner!}],busy:[]}});
  await expect(f.runJob(q)).rejects.toThrow(stopped.home.sessionId);
  expect(f.effects).not.toContain('spawn');
});

test('a finish interrupted during adoption stays restricted and cannot continue there',async()=>{
  const f=await fixture(1); await f.runJob(f.resume);await setAdmission(f.root,f.run,'roster');
  const q=f.finish();f.crash('adoption');
  await expect(f.runJob(q)).rejects.toThrow('interrupted');f.crash('');
  await expect(f.replacement(q)).rejects.toThrow('not-authorized');
  expect(await readAdmission(f.root)).toMatchObject({mode:'roster'});
  expect(f.effects).not.toContain('keep');
});
test('a completed finish is not partial even if its reply was lost',async()=>{
  const f=await fixture();await f.runJob(f.resume);const old=f.finish();await f.runJob(old);
  const {q,verdict}=await f.replacement(old);
  await expect(f.runJob(q,verdict)).rejects.toThrow('not-authorized');
  expect(f.effects.filter(item=>item==='keep')).toHaveLength(1);
});
test('a service that disappears during a continuation is never started again',async()=>{
  const f=await fixture();f.crash('start');await expect(f.runJob(f.resume)).rejects.toThrow('interrupted');f.crash('');
  const {q,verdict}=await f.replacement(f.resume);
  f.ports.inspectExternal=async()=>{f.disappeared();return 'after';};
  await expect(f.runJob(q,verdict)).rejects.toThrow('job-drift');
  expect(f.effects.filter(item=>item==='start')).toHaveLength(1);
});
