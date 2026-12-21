import {writeLaunchHandoff} from '@spider/herdr/sessions/launch-handoff';
import {readTerminalLaunch,saveTerminalLaunch} from '../deploy-terminal-record';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { actionId, artifactPath, canonicalJson, encodeReceipt, encodeRequest, type JobState, type Request, type Session, type Site, type WireReceipt } from '../deploy-wire';
import { settle, type SettleContext } from '../deploy-action';
import { pinExpected } from '../fleet-evidence';
import { pinnedRequest } from '../fleet-step';
import { transition, workerFor, type Entry, type FleetEvent, type FleetRun } from '../fleet-record';
import type { DeployRoute } from '../deploy-route-types';

const hash=(value:string|Buffer)=>createHash('sha256').update(value).digest('hex');
function put(file:string,bytes:Buffer) {mkdirSync(dirname(file),{recursive:true,mode:0o700});writeFileSync(file,bytes,{flag:'wx',mode:0o600});}

/** Produce the same retained act/readback evidence as an actual worker settlement. */
export async function settledRestore(initial:FleetRun,failed:Entry,affected:readonly string[]):Promise<{run:FleetRun;event:Extract<FleetEvent,{kind:'abort'}>}> {
  const target=failed.intent.target, action=actionId(initial.spec.run,target,'resume',initial.specSha256,
    initial.targets.find(t=>t.target===target)!.history.length);
  let run=await transition(initial.directory,initial.revision,{kind:'restore-intent',target,step:'resume',action,failed:failed.intent.action,inputsSha256:'a'.repeat(64)});
  const q=pinnedRequest(run,{target,step:'resume',operationId:action});
  put(join(run.directory,'outbox',`${action}.json`),encodeRequest(q));
  pinExpected(run.directory,q,{generation:2,jobs:[]});
  const root=join(run.directory,`test-site-${target}`), role=target===run.spec.hub?'hub' as const:'box' as const;
  const site:Site={machine:target,role,root,agentDir:root,runDir:join(root,'roam/deploy/runs')};
  mkdirSync(join(site.runDir,run.spec.run),{recursive:true,mode:0o700});
  const facts={run:run.spec.run,step:'resume',revision:q.revision,settingsSha256:run.spec.settings[target],generation:2,jobs:[]};
  const claim=Buffer.from(canonicalJson({...facts,specSha256:q.specSha256})+'\n');
  const artifact=(name:string,bytes:Buffer)=>({name,bytes:bytes.length,sha256:hash(bytes)});
  const wire=(request:Request,data:Buffer):WireReceipt=>({version:1,run:run.spec.run,machine:target,action,role:request.role,nonce:request.nonce,
    boot:'boot',workerSha256:workerFor(run,target),outcome:'success',effectSha256:hash(claim),artifacts:[artifact(request.role==='act'?'claim.json':'observation.json',data)]});
  put(artifactPath(site,q.run,action,'act','claim.json'),claim);
  const observations=new Map<string,Buffer>();
  const jobs={async startJob(_site:Site,request:Request) {
      const slot=`observe-${request.nonce.replaceAll('-','')}`,data=Buffer.from(canonicalJson({request,boot:'boot',facts}));
      put(artifactPath(site,q.run,action,slot,'observation.json'),data);observations.set(slot,data);
      return {state:'unknown' as const,reason:'pending'};
    },async readReceipt(_site:Site,request:Request,slot:string):Promise<JobState> {
      return {state:'receipt',receipt:wire(request,slot==='act'?claim:observations.get(slot)!)};
    }};
  const route=role==='hub'?null:{...jobs,async transfer(_direction:string,_run:string,_action:string,slot:string,a:{name:string},file:string) {
    put(file,slot==='act'?claim:observations.get(slot)!);
  }} as unknown as DeployRoute;
  const ctx:SettleContext={site,local:route?null:jobs,verify:async()=>({ok:true}),stage:{archiveSha256:run.spec.archiveSha256,
    workerSha256:workerFor(run,target),node:{path:'/node',sha256:'a'.repeat(64)},manifest:{artifact:{name:'tree.json',bytes:1,sha256:workerFor(run,target)},from:run.spec.bootstrap[target]}}} as SettleContext;
  const result=await settle(run,q,route,ctx);
  if (result.kind!=='success') throw Error(`restore fixture: ${result.kind}`);
  const receiptSha256=hash(encodeReceipt(wire(q,claim)));
  run=await transition(run.directory,run.revision,{...result,receiptSha256});
  if (failed.result?.kind!=='failed' || (failed.result.reason!=='busy' && failed.result.reason!=='explicit-failure')) throw Error('not failed');
  const event:Extract<FleetEvent,{kind:'abort'}>={...failed.intent,kind:'abort',reason:failed.result.reason,affected,digest:result.digest,restore:{action,receiptSha256}};
  return {run,event};
}

/** Give the migration census the same saved terminal definition as a stopped pane. */
export async function stoppedLaunch(site:Site,run:string,row:Session,socket:string,pi:string):Promise<{launchSha256:string}> {
  const live={...row.home.owner!,pi:true,parent:4,env:{}};
  const captured=await readTerminalLaunch(site,{socket,coreId:row.core},
    {...row.home.owner!,boot:row.boot,session:row.home.sessionId,address:row.terminal,created_ms:row.createdAt,file:row.file,cwd:row.cwd},{
      process:async()=>live,holder:async()=>({instance:'holder',pid:4,birth:'holder-birth'}),
      get:async()=>({keep:false,pid:live.pid,address:row.terminal,created_ms:row.createdAt,state:'live',holder:'holder',cwd:row.cwd,
        labels:{},argv:[pi,'--session',row.file]})});
  mkdirSync(join(site.runDir,run),{recursive:true,mode:0o700});
  return {launchSha256:saveTerminalLaunch(site,run,captured,captured.sha256)};
}

export function fixtureLaunchAdapter({hc,base}:{hc:{run(request:object):Promise<unknown>};base:{env:{SPIDER_GLOBAL_ROOT:string}}}) {
  return {async launch({sessionId,file,cwd,operationId}:{sessionId:string;file:string;cwd:string;operationId:string}):Promise<unknown> {
    await writeLaunchHandoff(join(base.env.SPIDER_GLOBAL_ROOT,'herdr'),{version:1,operationId,sessionId,sessionFile:file,
      nonce:'a'.repeat(64),leaseToken:'b'.repeat(64)});
    return hc.run({sessionId,sessionFile:file,cwd,terminal:{},argv:['pi'],env:{}});
  }};
}
