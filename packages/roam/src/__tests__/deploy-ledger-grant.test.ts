import { piSessionId } from "./deploy-session-fixture";
import {helperPins} from './deploy-helper-fixture';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished, test, vi } from 'vitest';
import { fixtureBuild } from './deploy-fakes';
import { trialJournal } from './deploy-ledger-journal-fixture';
import { actionId, canonicalJson, encodeRequest, encodeReceipt, type Artifact, type Request } from '../deploy-wire';
import { workerPins, type FleetSpec } from '../fleet-record';
import { replayMigration, type MigrationPorts, type MigrationSpec } from '../fleet-migration';
import { publishEvidence } from '../fleet-observe';
import { captureLedgerRoster, ledgerCensus } from '../deploy-roster';
import { readTrialRoster } from '../deploy-ledger-site-evidence';
import { productionTrialPolicy, type TrialPolicyIO } from '../deploy-ledger-policy';
import { parseActionSpec, withMigrationRecord } from '../deploy-ledger-grant';
import { childProvider, recoverOutcome, settleMigrationChild, type SettleContext } from '../deploy-action';

const uuid = (n:number) => `00000000-0000-4000-8000-${String(n).padStart(12,"0")}`;
const sha = (x:unknown) => createHash("sha256").update(canonicalJson(x)).digest("hex");
const machines = Array.from({length:8},(_,i) => uuid(i+1)), hub = machines[0]!, run = uuid(20), attempt = uuid(21);
const map = <T>(f:(m:string,i:number)=>T):Record<string,T> => Object.fromEntries(machines.map((m,i)=>[m,f(m,i)]));
const digest = sha("release"), workers = map(m => sha(m));
const base:FleetSpec = {version:2,hub,run,machines,build:fixtureBuild,readyAt:1000,schema:1,runtime:"node",drainBudgetMs:120000,
  archiveSha256:digest,releaseSha256:digest,rosterSha256:digest,scopeSha256:digest,authoritySha256:digest,settings:workers,...workerPins(run,workers),
  homes:[hub,hub,machines[1]!].map((machine,i)=>({machine,sessionId:piSessionId(30+i),owner:{pid:i+1,birth:"birth"},epoch:i,role:"ordinary",build:"old"}))};
const spec:MigrationSpec = {...base,version:3,schema:15,generations:map((_,i)=>i+1),cutPin:{attempt,sha256:sha("retained"),bytes:42},
  cut:{id:"ledger-v15",mode:"trial",attempt,approval:sha("approval"),scope:sha("scope"),release:digest,old:workers,helperManifestSha256:'a'.repeat(64),helper:helperPins(Object.keys(workers),digest),policy:digest,
    window:{start:1000,end:Number.MAX_SAFE_INTEGER},environment:"isolated"}};
const ports:MigrationPorts = {
  actionId:(parent,machine,verb,inputSha256,ordinal)=>sha({parent,machine,verb,inputSha256,ordinal}),
  verify:()=>true, beforeIntent:async()=>true,
};
const scenario=()=>trialJournal(spec,ports);
const bytes=(v:unknown)=>Buffer.from(canonicalJson(v));
const input=(v:unknown)=>({name:'spec.json',sha256:sha(v),bytes:bytes(v).length});
const request=(v:unknown)=>({run,specSha256:sha(v),input:input(v)});

test('ordinary specs need no migration grant; unknown versions hold',()=>{
  expect(parseActionSpec(bytes(base),request(base))).toEqual(base);
  expect(()=>parseActionSpec(bytes({...base,version:4}),request(base))).toThrow();
});
test('a migration spec requires the authenticated record, not just its own digest',()=>{
  const {log}=scenario();
  expect(()=>parseActionSpec(bytes(spec),request(spec))).toThrow();
  expect(()=>withMigrationRecord({...log,spec:base,specSha256:sha(base)},spec,ports,()=>parseActionSpec(bytes(spec),request(spec)))).toThrow();
  withMigrationRecord(log,spec,ports,()=>{
    expect(parseActionSpec(bytes(spec),request(spec))).toEqual(spec);
    expect(()=>parseActionSpec(bytes(spec),request(base))).toThrow();
    const other={...spec,scopeSha256:sha('other')};
    expect(()=>parseActionSpec(bytes(other),request(other))).toThrow();
    expect(()=>parseActionSpec(bytes(base),request(base))).toThrow();
  });
});
function pending() {
  const scenarioState=scenario();
  scenarioState.stop();
  const parent=scenarioState.begin('prepare');
  scenarioState.child(parent,hub,'db:settle');
  const {log}=scenarioState;
  const result=log.journal.pop()!;
  log.revision--;
  const state=replayMigration(log,spec,ports), c=state.children[0]!;
  const q:Request={version:1,...request(spec),parent,target:hub,step:c.step,verb:c.verb,ordinal:c.ordinal,revision:c.revision,
    action:c.action,role:'act',nonce:c.nonce,intentAt:c.intentAt,inputsSha256:c.inputsSha256,workerSha256:c.worker};
  return {log,state,result,q};
}
test('only a unique unresolved child gets as far as the receipt reader',async()=>{
  const directory=mkdtempSync(join(tmpdir(),'grant-'));
  try {
    const {log,state,result,q}=pending();
    publishEvidence(join(directory,'spec.json'),bytes(spec));
    let reads=0;
    const ctx:SettleContext={site:{machine:hub,role:'hub',root:directory,runDir:directory,agentDir:directory},
      stage:{workerSha256:q.workerSha256,archiveSha256:digest,node:{path:'node',sha256:digest},
        manifest:{from:spec.bootstrap[hub]!,artifact:{name:'tree.json',sha256:q.workerSha256,bytes:1}}},verify:async()=>({ok:true}),
      local:{async readReceipt(){reads++;return {state:'unknown',reason:'pending'};},async startJob(){throw Error('unexpected launch');}}};
    const settle=(r:typeof state,req=q)=>withMigrationRecord(log,spec,ports,()=>settleMigrationChild({...r,directory,outcome:'active'},req,null,ctx));
    await expect(settle(state)).rejects.toThrow('child-pending');
    await expect(settle(state,{...q,inputsSha256:sha('wrong')})).rejects.toThrow();
    await expect(settle(state,{...q,ordinal:10,action:actionId(q.parent,hub,q.verb,q.specSha256,10)})).rejects.toThrow();
    await expect(withMigrationRecord(log,spec,ports,()=>settleMigrationChild({...state,directory,outcome:'active',spec:base},q,null,ctx))).rejects.toThrow();
    const duplicate=structuredClone(log);
    duplicate.journal.push(...duplicate.journal.slice(-2)); duplicate.revision+=2;
    expect(()=>withMigrationRecord(duplicate,spec,ports,()=>settleMigrationChild({...state,directory,outcome:'active'},q,null,ctx))).toThrow();
    log.journal.push(result); log.revision++;
    await expect(settle(replayMigration(log,spec,ports))).rejects.toThrow();
    expect(reads).toBe(1);
  } finally {rmSync(directory,{recursive:true,force:true});}
});

test('stop refresh failure revokes all eight sites and requires a durable journal refusal',async()=>{
  const s=scenario();s.pause();
  const state=replayMigration(s.log,spec,ports), revoked:string[]=[];
  let durable=false;
  const io:TrialPolicyIO={
    async current(){return {revision:state.revision,specSha256:state.specSha256,revoked:durable};},
    async refresh(){throw Error('owner-drift');},async revoke(machine){revoked.push(machine);},
    async revokeJournal(){durable=true;},async now(){return state.lastAt;},
  };
  const driver=await productionTrialPolicy(io).stopDriver(state);
  await expect(driver.stopSet!.refresh(state.proofs[0].pin)).rejects.toThrow();
  await driver.stopSet!.revoke();
  expect(revoked.sort()).toEqual(machines);
  await expect(driver.check()).rejects.toThrow('trial-permits-revoked');
});

test('the saved roster comes from the journaled pause inputs, not the current owner list',()=>{
  const root=mkdtempSync(join(tmpdir(),'roster-'));
  try {
    const s=scenario();s.pause();
    const machine=machines[7], site={root,runDir:root,agentDir:root,machine,role:'box' as const};
    const before=replayMigration(s.log,spec,ports).targets[7].history;
    const stage=before[1].intent.action, pause=before[2].intent.action;
    const dir=join(root,run,stage,'act');mkdirSync(dir,{recursive:true,mode:0o700});
    function file(name:string,value:unknown){
      publishEvidence(join(dir,name),bytes(value));
      return {from:{run,action:stage,slot:'act'},artifact:{...input(value),name}};
    }
    const writers=file('writers-123456789abcdef0.json',{version:1,boot:'boot',strictness:'migration',sessions:[],unknown:0,brokers:[]});
    const external=file('external.json',{});
    const roster=file('roster.json',{sessions:[],jobs:[],strictness:'migration',writers:writers.artifact,external:external.artifact,busy:[]});
    const doc={roster,external,writers,stage:file('proof.json',{}),proof:file('legacy-capability.json',{}),pauseAction:pause};
    const event=s.log.journal[before[2].revision-1].event;
    if (event.kind!=='intent') throw Error('fixture');
    event.inputsSha256=sha(doc);
    mkdirSync(join(root,run,pause,'inputs'),{recursive:true,mode:0o700});
    publishEvidence(join(root,run,pause,'inputs','inputs.json'),bytes(doc));
    const state=replayMigration(s.log,spec,ports);
    expect(readTrialRoster(state,site).roster.sessions).toEqual([]);
    writeFileSync(join(dir,'roster.json'),'{}');
    expect(()=>readTrialRoster(state,site)).toThrow();
  } finally {rmSync(root,{recursive:true,force:true});}
});

test('settlement captures the child output and independently observed digest, not the envelope',async()=>{
  const directory=mkdtempSync(join(tmpdir(),'child-'));
  try {
    const {log,state,q}=pending(), root=join(directory,run,q.action);
    const site={machine:hub,role:'hub' as const,root:directory,agentDir:directory,runDir:directory};
    const facts={run,step:q.step,revision:q.revision};
    const put=(slot:string,name:string,data:Buffer):Artifact=>{
      mkdirSync(join(root,slot),{recursive:true,mode:0o700});publishEvidence(join(root,slot,name),data);
      return {name,sha256:createHash('sha256').update(data).digest('hex'),bytes:data.length};
    };
    const output=put('act','settlement.json',bytes({settled:[],held:[]}));
    const provider=childProvider({async act(){return output;},async observe(_s,r,job){return {job,target:hub,action:r.action,at:1000,
      facts:{...facts,outputSha256:output.sha256},digest:sha(facts)};}});
    const {artifacts:extra,...claim}=await provider.act(site,q);
    expect(extra).toEqual([output]);
    publishEvidence(join(directory,'spec.json'),bytes(spec));mkdirSync(join(directory,'outbox'),{mode:0o700});
    publishEvidence(join(directory,'outbox',q.action+'.json'),encodeRequest(q));
    let observed:Artifact|undefined;
    const ctx:SettleContext={site,stage:{workerSha256:q.workerSha256,archiveSha256:digest,node:{path:'node',sha256:digest},
      manifest:{from:spec.bootstrap[hub]!,artifact:{name:'tree.json',sha256:q.workerSha256,bytes:1}}},verify:async()=>({ok:true}),
      local:{async readReceipt(_s,r){return {state:'receipt',receipt:{version:1,run,action:r.action,role:r.role,nonce:r.nonce,machine:hub,
        boot:'test',workerSha256:q.workerSha256,outcome:'success',effectSha256:claim.sha256,artifacts:r.role==='act'?[claim,output]:[observed!]}};},
      async startJob(_s,r){
        const sample=await provider.observe(site,r,r.nonce);
        observed=put(`observe-${r.nonce.replaceAll('-','')}`,'observation.json',bytes({request:r,boot:'test',facts:sample.facts}));
        return {state:'unknown',reason:'pending'};
      }}};
    const result=await withMigrationRecord(log,spec,ports,()=>settleMigrationChild({...state,directory,outcome:'active'},q,null,ctx));
    expect(result).toMatchObject({outcome:'success',pin:{machine:hub,ref:{artifact:output}},observation:{artifact:observed}});
  } finally {rmSync(directory,{recursive:true,force:true});}
});

function childSettlement() {
  const directory=mkdtempSync(join(tmpdir(),'child-state-'));
  onTestFinished(()=>rmSync(directory,{recursive:true,force:true}));
  const {log,state,q}=pending(), root=join(directory,run,q.action);
  const site={machine:hub,role:'hub' as const,root:directory,agentDir:directory,runDir:directory};
  const put=(slot:string,name:string,data:Buffer):Artifact=>{
    mkdirSync(join(root,slot),{recursive:true,mode:0o700});
    publishEvidence(join(root,slot,name),data);
    return {name,sha256:createHash('sha256').update(data).digest('hex'),bytes:data.length};
  };
  const output=put('act','settlement.json',bytes({settled:[],held:[]}));
  const facts={run,step:q.step,revision:q.revision};
  const provider=childProvider({async act(){return output;},async observe(_s,r,job){return {job,target:hub,action:r.action,at:1000,
    facts:{...facts,outputSha256:output.sha256},digest:sha(facts)};}});
  publishEvidence(join(directory,'spec.json'),bytes(spec));
  mkdirSync(join(directory,'outbox'),{mode:0o700});
  publishEvidence(join(directory,'outbox',q.action+'.json'),encodeRequest(q));
  const current={request:encodeRequest(q) as Buffer|null,started:null as Buffer|null,receipt:null as Buffer|null,
    process:null as 'live'|'dead'|'unknown'|null,exit:null as number|null,boot:'test' as string|null,
    launch:'possible' as 'dispatching'|'never-started'|'possible'};
  let act:import('../deploy-wire').JobState={state:'unknown',reason:'pending'};
  let read:import('../deploy-wire').JobState={state:'unknown',reason:'pending'};
  let launches=0, readRequest:Request|undefined, observation:Artifact|undefined;
  const envelope=(r:Request,outcome:'success'|'failed'|'unknown',artifacts:Artifact[],effect?:string)=>({version:1 as const,run,action:r.action,
    role:r.role,nonce:r.nonce,machine:hub,boot:'test',workerSha256:q.workerSha256,outcome,artifacts,...(effect?{effectSha256:effect}:{})});
  const ctx:SettleContext={site,stage:{workerSha256:q.workerSha256,archiveSha256:digest,node:{path:'node',sha256:digest},
    manifest:{from:spec.bootstrap[hub]!,artifact:{name:'tree.json',sha256:q.workerSha256,bytes:1}}},verify:async()=>({ok:true}),
    local:{async readReceipt(_s,r){return r.role==='act'?act:read;},async startJob(_s,r){
      launches++;readRequest=r;
      const sample=await provider.observe(site,r,r.nonce);
      observation=put(`observe-${r.nonce.replaceAll('-','')}`,'observation.json',bytes({request:r,boot:'test',facts:sample.facts}));
      return {state:'unknown',reason:'pending'};
    }}};
  const probe={async read(_s:typeof site,r:Request){
    return r.role==='act'?{...current}:{request:readRequest?encodeRequest(readRequest):null,started:null,receipt:null,process:null,
      exit:null,boot:'test',launch:'possible' as const};
  }};
  const fleet={...state,directory,outcome:'active' as const};
  const call=()=>withMigrationRecord(log,spec,ports,()=>settleMigrationChild(fleet,q,null,ctx,undefined,probe));
  const recover=()=>withMigrationRecord(log,spec,ports,()=>recoverOutcome(fleet,q,ctx,{route:null,probe}));
  async function success() {
    const {artifacts:extra,...claim}=await provider.act(site,q);
    const receipt=envelope(q,'success',[claim,...extra!],claim.sha256);
    return {receipt,claim};
  }
  return {q,ctx,current,probe,call,recover,success,envelope,output,get launches(){return launches;},
    setAct(value:import('../deploy-wire').JobState){act=value;},
    readEvidence(effect:string){if (!readRequest || !observation) throw Error('missing observer');
      return {request:encodeRequest(readRequest),started:bytes({pid:456,birth:'observer'}),
        receipt:encodeReceipt(envelope(readRequest,'success',[observation],effect)),process:'dead' as const,exit:null,boot:'test',launch:'possible' as const};},
    completeRead(effect:string){if (!readRequest || !observation) throw Error('missing observer');
      read={state:'receipt',receipt:envelope(readRequest,'success',[observation],effect)};}};
}

test('child request awaiting dispatch is pending, not a result',async()=>{
  const f=childSettlement();f.current.launch='dispatching';
  expect(await f.call()).toMatchObject({kind:'pending',phase:'act'});
});
test('a published child is absent only with launcher proof it never started',async()=>{
  const f=childSettlement();f.current.launch='never-started';
  expect(await f.call()).toMatchObject({kind:'absent',phase:'act'});
});
test('an unproved missing start is not absent',async()=>{
  const f=childSettlement();f.current.launch='possible';
  expect(await f.call()).toMatchObject({kind:'pending',phase:'act'});
});
test('absence proof cannot authorize a different persisted request',async()=>{
  const f=childSettlement();f.current.request=Buffer.from('{}');f.current.launch='never-started';
  expect(await f.call()).toMatchObject({kind:'failed',reason:'evidence-conflict',result:null});
  expect(f.launches).toBe(0);
});
test('an unpublished request stays nonterminal',async()=>{
  const f=childSettlement();f.current.request=null;f.current.launch='possible';
  expect(await f.call()).toMatchObject({kind:'unpublished',phase:'act'});
});
test('a live child is inflight',async()=>{
  const f=childSettlement();f.setAct({state:'in-flight',started:{pid:123,birth:'birth'}});
  expect(await f.call()).toMatchObject({kind:'inflight',phase:'act',started:{pid:123,birth:'birth'}});
});
test('a dead child without an observed exit is orphaned',async()=>{
  const f=childSettlement();f.current.started=bytes({pid:123,birth:'birth'});f.current.process='dead';
  expect(await f.call()).toMatchObject({kind:'orphan',phase:'act',started:{pid:123,birth:'birth'}});
});
test('a definite child failure is a failed result',async()=>{
  const f=childSettlement();f.setAct({state:'receipt',receipt:f.envelope(f.q,'failed',[])});
  expect(await f.call()).toMatchObject({kind:'failed',result:{outcome:'failed'}});
});
test('a completed child waits for one independent readback before done',async()=>{
  const f=childSettlement(),{receipt,claim}=await f.success();f.setAct({state:'receipt',receipt});
  expect(await f.call()).toMatchObject({kind:'pending',phase:'observe'});
  expect(await f.call()).toMatchObject({kind:'pending',phase:'observe'});
  expect(f.launches).toBe(1);
  f.completeRead(claim.sha256);
  expect(await f.call()).toMatchObject({kind:'done',result:{outcome:'success',pin:{ref:{artifact:f.output}}}});
  expect(f.launches).toBe(1);
});
test('an unavailable readback observer stays pending in the observation phase',async()=>{
  const f=childSettlement(),{receipt}=await f.success();f.setAct({state:'receipt',receipt});
  const read=f.ctx.local!.readReceipt;
  f.ctx.local!.readReceipt=async(site,q,slot)=>q.role==='observe'?Promise.reject(Error('unavailable')):read(site,q,slot);
  expect(await f.call()).toMatchObject({kind:'pending',phase:'observe'});
  expect(f.launches).toBe(1);
});
test('a lost readback launch reply never sends that request again',async()=>{
  const f=childSettlement(),{receipt}=await f.success();f.setAct({state:'receipt',receipt});
  let attempts=0;
  f.ctx.local!.startJob=async()=>{attempts++;throw Error('lost-reply');};
  expect(await f.call()).toMatchObject({kind:'pending',phase:'observe'});
  expect(await f.call()).toMatchObject({kind:'unpublished',phase:'observe'});
  expect(attempts).toBe(1);
});
test('an expired readback is held without launching another',async()=>{
  const f=childSettlement(),{receipt}=await f.success();f.setAct({state:'receipt',receipt});
  expect(await f.call()).toMatchObject({kind:'pending',phase:'observe'});
  vi.useFakeTimers({toFake:['Date']});onTestFinished(()=>{vi.useRealTimers();});
  vi.setSystemTime(Date.now()+120001);
  expect(await f.call()).toMatchObject({kind:'failed',reason:'observation-stale',result:null});
  expect(f.launches).toBe(1);
});
test('an orphaned readback recovers without launching it again',async()=>{
  const f=childSettlement(),{receipt,claim}=await f.success();f.setAct({state:'receipt',receipt});
  expect(await f.call()).toMatchObject({kind:'pending',phase:'observe'});
  const read=f.probe.read;
  f.probe.read=async(site,q)=>q.role==='observe'?f.readEvidence(claim.sha256):read(site,q);
  expect(await f.call()).toMatchObject({kind:'orphan',phase:'observe'});
  expect(await f.recover()).toMatchObject({kind:'done',result:{outcome:'success'}});
  expect(f.launches).toBe(1);
});
test('a different independently observed effect cannot complete a child',async()=>{
  const f=childSettlement(),{receipt}=await f.success();f.setAct({state:'receipt',receipt});
  expect(await f.call()).toMatchObject({kind:'pending',phase:'observe'});
  f.completeRead(sha('different'));
  expect(await f.call()).toMatchObject({kind:'failed',reason:'evidence-conflict',result:null});
});
test('an orphan with a canonical receipt recovers only after independent readback',async()=>{
  const f=childSettlement(),{receipt,claim}=await f.success();
  f.current.started=bytes({pid:123,birth:'birth'});f.current.process='dead';
  f.current.receipt=encodeReceipt(receipt);
  expect(await f.call()).toMatchObject({kind:'orphan',phase:'act'});
  expect(await f.recover()).toMatchObject({kind:'pending',phase:'observe'});
  f.completeRead(claim.sha256);
  expect(await f.recover()).toMatchObject({kind:'done',result:{outcome:'success'}});
  expect(f.launches).toBe(1);
});
test('an orphan without a canonical receipt recovers to a named hold',async()=>{
  const f=childSettlement();f.current.started=bytes({pid:123,birth:'birth'});f.current.process='dead';
  expect(await f.recover()).toMatchObject({kind:'failed',reason:'receipt-invalid',result:null});
  expect(f.launches).toBe(0);
});
test('orphan recovery refuses a readback started before the writer was proven dead',async()=>{
  const f=childSettlement(),{receipt,claim}=await f.success();f.setAct({state:'receipt',receipt});
  expect(await f.call()).toMatchObject({kind:'pending',phase:'observe'});
  f.completeRead(claim.sha256);
  f.setAct({state:'unknown',reason:'pending'});
  f.current.started=bytes({pid:123,birth:'birth'});f.current.process='dead';f.current.receipt=encodeReceipt(receipt);
  expect(await f.recover()).toMatchObject({kind:'failed',reason:'readback-not-fresh',result:null});
  expect(f.launches).toBe(1);
});
test('orphan recovery holds if the started identity changes between reads',async()=>{
  const f=childSettlement(),{receipt}=await f.success();
  f.current.started=bytes({pid:123,birth:'birth'});f.current.process='dead';f.current.receipt=encodeReceipt(receipt);
  const read=f.probe.read;let reads=0;
  f.probe.read=async(site,q)=>{
    const snapshot=await read(site,q);
    if (q.role==='act' && ++reads===2) return {...snapshot,started:bytes({pid:123,birth:'different'})};
    return snapshot;
  };
  expect(await f.recover()).toMatchObject({kind:'failed',reason:'receipt-invalid',result:null});
  expect(f.launches).toBe(0);
});
test('a receipt and exit that disagree hold rather than prove failure',async()=>{
  const f=childSettlement();f.current.started=bytes({pid:123,birth:'birth'});f.current.process='dead';
  f.current.receipt=encodeReceipt(f.envelope(f.q,'failed',[]));f.current.exit=0;
  expect(await f.call()).toMatchObject({kind:'failed',reason:'receipt-invalid',result:null});
});
test('a malformed completed child receipt is a named hold',async()=>{
  const f=childSettlement();f.current.started=bytes({pid:123,birth:'birth'});f.current.process='dead';
  f.current.receipt=Buffer.from('{not-json');f.current.exit=0;
  expect(await f.call()).toMatchObject({kind:'failed',reason:'receipt-invalid',result:null});
});
test('a matching unknown receipt is a named hold, not a journal result',async()=>{
  const f=childSettlement();f.current.started=bytes({pid:123,birth:'birth'});f.current.process='dead';
  f.current.receipt=encodeReceipt(f.envelope(f.q,'unknown',[]));f.current.exit=11;
  expect(await f.call()).toMatchObject({kind:'failed',reason:'unknown-effect',result:null});
});

test('a strict empty roster and stopped census both require the independent writer observation',async()=>{
  const root=mkdtempSync(join(tmpdir(),'cold-'));
  try {
    const machine=machines[7],site={root,runDir:root,agentDir:root,machine,role:'box' as const};
    const at={run,action:sha(machine),slot:'act'}, dir=join(root,run,at.action,at.slot);
    mkdirSync(dir,{recursive:true,mode:0o700});
    publishEvidence(join(dir,'external.json'),bytes({}));
    let unknown=0;
    const observe=async()=>({boot:'boot',uid:1,jobs:[],busy:[],details:[],auxiliaries:[],holders:[],unknown,absent:[],rows:[],brokers:[],coverage:digest});
    const saved=await captureLedgerRoster(site,{...input({}),name:'external.json'},at,null,observe);
    expect(saved.strictness).toBe('migration');
    const from={external:at,writers:at};
    expect(await ledgerCensus(site,saved,from,at,observe)).toMatchObject({valid:true,unknown:0});
    unknown=1;
    expect((await ledgerCensus(site,saved,from,at,observe)).unknown).toBeGreaterThan(0);
  } finally {rmSync(root,{recursive:true,force:true});}
});
