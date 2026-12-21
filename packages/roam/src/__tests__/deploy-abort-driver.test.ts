import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { expect, onTestFinished, test, vi } from 'vitest';
import { actionId, artifactPath, canonicalJson, type JobState, type Request, type Site, type WireReceipt } from '../deploy-wire';
import { createRestoreBeforePublication, type AbortSite } from '../deploy-abort-driver';
import { openRun, transition, workerPins, type FleetSpec } from '../fleet-record';
import { pinExpected } from '../fleet-evidence';
import { fixtureBuild } from './deploy-fakes';

vi.mock('@spider/herdr/sessions/id-lock',()=>({localBootId:async()=> '00000000-0000-4000-8000-000000000009'}));
vi.mock('@spider/herdr/jobs/handoff',()=>({processStartIdentity:()=> 'running'}));
const machine='00000000-0000-4000-8000-000000000001', runId='00000000-0000-4000-8000-000000000003', digest='a'.repeat(64);
const hash=(value:string|Buffer)=>createHash('sha256').update(value).digest('hex');
const spec:FleetSpec={version:2,run:runId,hub:machine,runtime:'node',...workerPins(runId,{[machine]:digest}),drainBudgetMs:120000,machines:[machine],homes:[],rosterSha256:digest,scopeSha256:digest,authoritySha256:digest,settings:{[machine]:digest},readyAt:1000,archiveSha256:digest,releaseSha256:digest,schema:1,build:fixtureBuild};
function put(file:string,bytes:Buffer) {mkdirSync(dirname(file),{recursive:true,mode:0o700});writeFileSync(file,bytes,{flag:'wx',mode:0o600});}
async function fixture() {
  const dir=mkdtempSync(join(tmpdir(),'abort-driver-'));onTestFinished(()=>{vi.restoreAllMocks();rmSync(dir,{recursive:true,force:true});});
  vi.spyOn(Date,'now').mockReturnValue(2000);
  let fleet=await openRun(dir,spec);
  for (const step of ['preflight','stage','pause'] as const) {
    const action=actionId(runId,machine,step,fleet.specSha256,fleet.targets[0].history.length);
    fleet=await transition(dir,fleet.revision,{kind:'intent',target:machine,action,step});
    fleet=await transition(dir,fleet.revision,{kind:'success',target:machine,action,step,digest});
  }
  const action=actionId(runId,machine,'stop',fleet.specSha256,fleet.targets[0].history.length);
  fleet=await transition(dir,fleet.revision,{kind:'intent',target:machine,action,step:'stop'});
  fleet=await transition(dir,fleet.revision,{kind:'failed',target:machine,action,step:'stop',reason:'explicit-failure'});
  const failed=fleet.targets[0].history.at(-1)!;
  const site:Site={machine,role:'hub',root:dir,agentDir:dir,runDir:join(dir,'roam/deploy/runs')};
  mkdirSync(join(site.runDir,runId),{recursive:true,mode:0o700});
  let mode:'success'|'lost'|'failed'='success', publication:'not-started'|'started'='not-started', starts=0, checks=0;
  const observations=new Map<string,Buffer>();let act:JobState={state:'absent'};
  const ref=(name:string,bytes:Buffer)=>({name,bytes:bytes.length,sha256:hash(bytes)});
  let facts:Record<string,unknown>,claim:Buffer;
  const wire=(q:Request,bytes:Buffer):WireReceipt=>({version:1,run:runId,machine,action:q.action,role:q.role,nonce:q.nonce,boot:'boot',workerSha256:digest,
    outcome:'success',effectSha256:hash(claim),artifacts:[ref(q.role==='act'?'claim.json':'observation.json',bytes)]});
  const local={async startJob(_site:Site,q:Request) {
      if (q.role==='act') {
        starts++; facts={run:runId,step:'resume',revision:q.revision,settingsSha256:digest,generation:2,jobs:[]};
        claim=Buffer.from(canonicalJson({...facts,specSha256:q.specSha256})+'\n');
        put(artifactPath(site,runId,q.action,'act','started.json'),Buffer.from(canonicalJson({pid:42,birth:'running'})));
        if (mode==='failed') {const {effectSha256:_,...receipt}=wire(q,claim);act={state:'receipt',receipt:{...receipt,outcome:'failed',artifacts:[]}};}
        else if (mode==='lost') act={state:'in-flight',started:{pid:42,birth:'running'}};
        else {put(artifactPath(site,runId,q.action,'act','claim.json'),claim);act={state:'receipt',receipt:wire(q,claim)};}
      } else {
        const bytes=Buffer.from(canonicalJson({request:q,boot:'boot',facts})), slot=`observe-${q.nonce.replaceAll('-','')}`;
        put(artifactPath(site,runId,q.action,slot,'observation.json'),bytes);observations.set(slot,bytes);
      }
      return {state:'unknown' as const,reason:'pending'};
    },async readReceipt(_site:Site,q:Request,slot:string):Promise<JobState> {return slot==='act'?act:{state:'receipt',receipt:wire(q,observations.get(slot)!)};}};
  const pipeline:AbortSite={ctx:{site,local,verify:async()=>({ok:true}),stage:{archiveSha256:digest,workerSha256:digest,node:{path:'/node',sha256:digest},manifest:{artifact:{name:'tree.json',sha256:digest,bytes:1},from:spec.bootstrap[machine]}}},route:null,
    async inputsSha256(){throw Error('unused');},async upload(_run,q){pinExpected(dir,q,{generation:2,jobs:[]});},async capture(){},
    async authorizeAbort(){checks++;return {publication,settled:true,affected:[]};},async restoreInputs(){return digest;}};
  const preconditions=async()=>({reservation:{ok:true as const},authority:{ok:true as const},compatibility:{ok:true as const},census:{homes:[]},
    sites:new Map([[machine,{at:2000,inhibition:{ok:true as const},routerHandoff:{ok:true as const},reloadDrain:{ok:true as const}}]])});
  const restore=createRestoreBeforePublication({sites:new Map([[machine,pipeline]]),preconditions});
  return {dir,fleet,failed,restore,pipeline,setMode:(v:typeof mode)=>{mode=v;},setPublication:(v:typeof publication)=>{publication=v;},
    finishLost(q:Request){put(artifactPath(site,runId,q.action,'act','claim.json'),claim);act={state:'receipt',receipt:wire(q,claim)};},counts:()=>({starts,checks})};
}

test('no publication intent: writes one restore grant and returns a receipt-bound abort',async()=>{
  const f=await fixture(), event=await f.restore(f.fleet,f.failed);
  expect(event?.kind).toBe('abort');if (!event || event.kind!=='abort') throw Error('held');
  expect(f.counts()).toEqual({starts:1,checks:4});
  const run=await openRun(f.dir), latest=run.targets[0].history.at(-1)!;
  expect(latest.restoreOf).toBe(f.failed.intent.action);
  expect(event.restore.action).toBe(latest.intent.action);
  expect(event.restore.receiptSha256).toBe(latest.result?.kind==='success' && latest.result.receiptSha256);
  const done=await transition(f.dir,run.revision,event);
  expect((await openRun(f.dir)).targets[0].abort).toEqual(event);
  expect(done.targets[0].next).toBe('health');
});
test('crash after the verified receipt reopens it without dispatching again',async()=>{
  const f=await fixture(), first=await f.restore(f.fleet,f.failed);
  expect(first?.kind).toBe('abort');
  const saved=await openRun(f.dir), replayed=await f.restore(saved,f.failed);
  expect(replayed).toEqual(first);
  expect(f.counts().starts).toBe(1);
  if (!replayed || replayed.kind!=='abort') throw Error('held');
  await transition(f.dir,saved.revision,replayed);
  expect((await openRun(f.dir)).targets[0].abort).toEqual(replayed);
});
test('publication intent prevents restore before any journal change',async()=>{
  const f=await fixture();f.setPublication('started');
  expect(await f.restore(f.fleet,f.failed)).toBeNull();
  expect((await openRun(f.dir)).revision).toBe(f.fleet.revision);
  expect(f.counts().starts).toBe(0);
});
test('a failed restore receipt records a hold, never abort',async()=>{
  const f=await fixture();f.setMode('failed');
  const event=await f.restore(f.fleet,f.failed);
  expect(event).toMatchObject({kind:'hold',reason:'explicit-failure'});
  expect((await openRun(f.dir)).targets[0].history.at(-1)?.result?.kind).toBe('hold');
  expect((await openRun(f.dir)).targets[0].abort).toBeUndefined();
});
test('a lost outcome settles the same durable grant without a second spawn',async()=>{
  const f=await fixture();f.setMode('lost');
  expect((await f.restore(f.fleet,f.failed))?.kind).toBe('observe');
  const pending=await openRun(f.dir), entry=pending.targets[0].history.at(-1)!;
  const q=JSON.parse(await readFile(join(f.dir,'outbox',`${entry.intent.action}.json`),'utf8')) as Request;
  f.finishLost(q);
  expect((await f.restore(pending,f.failed))?.kind).toBe('abort');
  expect(f.counts().starts).toBe(1);
});
