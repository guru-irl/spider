import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { actionId, artifactPath, canonicalJson, encodeReceipt, encodeRequest, type JobState, type Request, type Site, type WireReceipt } from '../deploy-wire';
import { settle, type SettleContext } from '../deploy-action';
import { pinExpected } from '../fleet-evidence';
import { pinnedRequest } from '../fleet-step';
import { openRun, recordIO, transition, workerPins, type FleetEvent, type FleetRun, type FleetSpec } from '../fleet-record';
import { fixtureBuild } from './deploy-fakes';

vi.mock('@spider/herdr/sessions/id-lock',()=>({localBootId:async()=> '00000000-0000-4000-8000-000000000009'}));
const machine='00000000-0000-4000-8000-000000000001', runId='00000000-0000-4000-8000-000000000003', digest='a'.repeat(64);
const hash=(value:string|Buffer)=>createHash('sha256').update(value).digest('hex');
function put(file:string,bytes:Buffer) {mkdirSync(dirname(file),{recursive:true,mode:0o700});writeFileSync(file,bytes,{flag:'wx',mode:0o600});}
const spec:FleetSpec={version:2,run:runId,hub:machine,runtime:'node',...workerPins(runId,{[machine]:digest}),drainBudgetMs:120000,machines:[machine],homes:[],rosterSha256:digest,scopeSha256:digest,authoritySha256:digest,settings:{[machine]:digest},readyAt:1000,archiveSha256:digest,releaseSha256:digest,schema:1,build:fixtureBuild};
async function setup(clean:(f:()=>Promise<void>|void)=>void) {
  const dir=await mkdtemp(join(tmpdir(),'restore-record-'));
  clean(async()=>{vi.restoreAllMocks();await rm(dir,{recursive:true,force:true});});
  vi.spyOn(Date,'now').mockReturnValue(2000);
  let fleet=await openRun(dir,spec);
  for (const step of ['preflight','stage','pause'] as const) {
    const action=actionId(runId,machine,step,fleet.specSha256,fleet.targets[0].history.length);
    fleet=await transition(dir,fleet.revision,{kind:'intent',target:machine,action,step});
    fleet=await transition(dir,fleet.revision,{kind:'success',target:machine,action,step,digest});
  }
  const failed=actionId(runId,machine,'stop',fleet.specSha256,fleet.targets[0].history.length);
  fleet=await transition(dir,fleet.revision,{kind:'intent',target:machine,action:failed,step:'stop'});
  fleet=await transition(dir,fleet.revision,{kind:'failed',target:machine,action:failed,step:'stop',reason:'explicit-failure'});
  return {dir,fleet,failed};
}
function restoreIntent(fleet:FleetRun,failed:string):Extract<FleetEvent,{kind:'restore-intent'}> {
  return {kind:'restore-intent',target:machine,step:'resume',action:actionId(runId,machine,'resume',fleet.specSha256,fleet.targets[0].history.length),failed,inputsSha256:digest};
}
test('restore intent round trips and answers exactly a settled failure',async({onTestFinished})=>{
  const f=await setup(onTestFinished), intent=restoreIntent(f.fleet,f.failed);
  expect(recordIO.validEvent(intent)).toBe(true);
  expect(recordIO.validEvent(JSON.parse(canonicalJson(intent)))).toBe(true);
  await expect(transition(f.dir,f.fleet.revision,{...intent,failed:'b'.repeat(64)})).rejects.toThrow();
  const saved=await transition(f.dir,f.fleet.revision,intent);
  const reopened=await openRun(f.dir), entry=reopened.targets[0].history.at(-1)!;
  expect(reopened.revision).toBe(saved.revision);
  expect(entry.restoreOf).toBe(f.failed);
  expect(entry.intent.action).toBe(intent.action);
  expect(entry.result).toBeNull();
  const disk=JSON.parse(await readFile(join(f.dir,'fleet.json'),'utf8'));
  expect(disk.journal.at(-1).event).toEqual(intent);
  expect(disk.journal.at(-1).nonce).toBe(entry.nonce);
});
test('abort and forged success cannot bypass a verified restore receipt',async({onTestFinished})=>{
  const f=await setup(onTestFinished), intent=restoreIntent(f.fleet,f.failed);
  const pending=await transition(f.dir,f.fleet.revision,intent);
  const abort={kind:'abort',target:machine,action:f.failed,step:'stop',reason:'explicit-failure',affected:[],digest,restore:{action:intent.action,receiptSha256:digest}} as const;
  expect(recordIO.validEvent(abort)).toBe(true);
  await expect(transition(f.dir,pending.revision,abort)).rejects.toThrow();
  await expect(transition(f.dir,pending.revision,{kind:'success',target:machine,action:intent.action,step:'resume',digest,receiptSha256:digest})).rejects.toThrow();
  expect((await openRun(f.dir)).targets[0].history.at(-1)?.result).toBeNull();
});
test('settled restore receipt survives crashes and binds the abort',async({onTestFinished})=>{
  const f=await setup(onTestFinished), intent=restoreIntent(f.fleet,f.failed);
  let fleet=await transition(f.dir,f.fleet.revision,intent);
  const site:Site={machine,role:'hub',root:f.dir,agentDir:f.dir,runDir:join(f.dir,'roam/deploy/runs')};
  mkdirSync(join(site.runDir,runId),{recursive:true,mode:0o700});
  const q=pinnedRequest(fleet,{target:machine,step:'resume',operationId:intent.action});
  put(join(f.dir,'outbox',`${q.action}.json`),encodeRequest(q));
  pinExpected(f.dir,q,{generation:2,jobs:[]});
  const facts={run:runId,step:'resume',revision:q.revision,settingsSha256:digest,generation:2,jobs:[]};
  const claim=Buffer.from(canonicalJson({...facts,specSha256:q.specSha256})+'\n');
  const artifact=(name:string,bytes:Buffer)=>({name,bytes:bytes.length,sha256:hash(bytes)});
  const wire=(request:Request,bytes:Buffer):WireReceipt=>({version:1,run:runId,machine,action:q.action,role:request.role,nonce:request.nonce,boot:'boot',workerSha256:digest,outcome:'success',effectSha256:hash(claim),artifacts:[artifact(request.role==='act'?'claim.json':'observation.json',bytes)]});
  let act:JobState={state:'in-flight',started:{pid:12,birth:'running'}};
  const observations=new Map<string,Buffer>();
  const local={async startJob(_site:Site,request:Request) {const bytes=Buffer.from(canonicalJson({request,boot:'boot',facts}));
      const slot=`observe-${request.nonce.replaceAll('-','')}`;put(artifactPath(site,runId,q.action,slot,'observation.json'),bytes);observations.set(slot,bytes);return {state:'unknown' as const,reason:'pending'};},
    async readReceipt(_site:Site,request:Request,slot:string):Promise<JobState> {return slot==='act'?act:{state:'receipt',receipt:wire(request,observations.get(slot)!)};}};
  const ctx:SettleContext={site,local,verify:async()=>({ok:true}),stage:{archiveSha256:digest,workerSha256:digest,node:{path:'/node',sha256:digest},manifest:{artifact:{name:'tree.json',sha256:digest,bytes:1},from:spec.bootstrap[machine]}}};
  expect((await openRun(f.dir)).targets[0].history.at(-1)?.result).toBeNull();
  const pending=await settle(fleet,q,null,ctx);
  expect(pending.kind).toBe('observe');
  fleet=await transition(f.dir,fleet.revision,pending);
  expect((await openRun(f.dir)).targets[0].history.at(-1)?.result?.kind).toBe('observe');
  put(artifactPath(site,runId,q.action,'act','claim.json'),claim);
  const receipt=wire(q,claim);act={state:'receipt',receipt};
  const success=await settle(fleet,q,null,ctx);
  expect(success.kind).toBe('success');
  if (success.kind!=='success') throw Error('unsettled');
  const receiptSha256=hash(encodeReceipt(receipt));
  fleet=await transition(f.dir,fleet.revision,{...success,receiptSha256});
  expect((await openRun(f.dir)).targets[0].history.at(-1)?.result).toMatchObject({kind:'success',receiptSha256});
  const abort={kind:'abort',target:machine,action:f.failed,step:'stop',reason:'explicit-failure',affected:[],digest:success.digest,restore:{action:q.action,receiptSha256}} as const;
  fleet=await transition(f.dir,fleet.revision,abort);
  expect(fleet.targets[0].next).toBe('health');
  vi.mocked(Date.now).mockReturnValue(200000);
  expect((await openRun(f.dir)).targets[0].abort).toEqual(abort);
  const file=join(f.dir,'evidence',q.action,'act','_receipt'), saved=await readFile(file);
  await writeFile(file,Buffer.from('tampered'));
  await expect(openRun(f.dir)).rejects.toThrow();
  await writeFile(file,saved);
  expect((await openRun(f.dir)).targets[0].abort).toEqual(abort);
});
test('a second restore is permitted only after the first holds',async({onTestFinished})=>{
  const f=await setup(onTestFinished), first=restoreIntent(f.fleet,f.failed);
  const pending=await transition(f.dir,f.fleet.revision,first);
  await expect(transition(f.dir,pending.revision,restoreIntent(pending,f.failed))).rejects.toThrow();
  const held=await transition(f.dir,pending.revision,{kind:'hold',target:machine,action:first.action,step:'resume',reason:'evidence-conflict'});
  const retry=restoreIntent(held,f.failed), next=await transition(f.dir,held.revision,retry);
  expect(retry.action).not.toBe(first.action);
  expect(next.targets[0].history.at(-1)?.restoreOf).toBe(f.failed);
});
