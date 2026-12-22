import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { dirname } from 'node:path';
import { lstatSync } from 'node:fs';
import { readAdmission } from './deploy-admission';
import { executableDigest } from './deploy-executable';
import { fixedDeployEnv } from './deploy-owner';
import type { OwnerQuiesce } from './deploy-ledger-policy';
import { artifactPath, canonicalJson, encodeRequest, strictFleetJson, type Request, type Session, type Site } from './deploy-wire';
import { privateBytes, publishEvidence } from './fleet-observe';

type Outcome='idle'|'busy'|'unverified';
type Fence={startedAt:number;generation:number;boot:string};
const hash=(value:unknown)=>createHash('sha256').update(canonicalJson(value)).digest('hex');

// The group can outlive its leader, including after the pipes are closed.
// A group still present at normal exit makes even exit 0 unverified.
function killGroup(pid:number):boolean {
  try {process.kill(-pid,'SIGKILL');return false;}
  catch(error){return (error as NodeJS.ErrnoException).code==='ESRCH';}
}
async function groupGone(pid:number):Promise<boolean>{
  for(let attempt=0;attempt<=25;attempt++){
    try {process.kill(-pid,0);}catch(error){if((error as NodeJS.ErrnoException).code==='ESRCH')return true;}
    if(attempt<25)await new Promise(resolve=>setTimeout(resolve,20));
  }
  return false;
}

/** A probe has no input channel. Only its exit status crosses the boundary. */
async function run(probe:OwnerQuiesce,uid:number):Promise<Outcome>{
  const {command,timeoutMs}=probe;
  try {
    if(uid!==process.getuid?.() || executableDigest(command.path)!==command.sha256)return 'unverified';
    const child=spawn(command.path,command.argv,{uid,env:fixedDeployEnv(),cwd:dirname(command.path),
      detached:true,stdio:['ignore','pipe','pipe']});
    const status=await new Promise<number|null>(resolve=>{
      let total=0,failed=false,leftovers=false;
      const refuse=()=>{
        if(failed)return;
        failed=true;
        clearTimeout(timer);
        if(child.pid && !leftovers)killGroup(child.pid);
        child.stdout.destroy();child.stderr.destroy();
        resolve(null);
      };
      const timer=setTimeout(refuse,timeoutMs);
      for(const stream of [child.stdout,child.stderr]){
        stream.on('error',refuse);
        stream.on('data',(chunk:Buffer)=>{total+=chunk.length;if(total>65536)refuse();});
      }
      child.once('error',refuse);
      child.once('exit',()=>{if(!failed && child.pid)leftovers=!killGroup(child.pid);});
      child.once('close',(code,signal)=>{clearTimeout(timer);resolve(failed||leftovers||signal?null:code);});
    });
    if(!child.pid || !await groupGone(child.pid))return 'unverified';
    if(executableDigest(command.path)!==command.sha256)return 'unverified';
    return status===0?'idle':status===75?'busy':'unverified';
  }catch{return 'unverified';}
}

type HoldReason='owner-busy'|'owner-quiesce-unverified'|'owner-stop-budget';
type EvidenceName='owner-quiesce.json'|'owner-stop-budget.json';
class OwnerHold extends Error {
  constructor(reason:HoldReason,readonly digest:string,readonly pause:string,readonly fence:Fence,readonly evidence:EvidenceName){super(reason);}
}

function record(site:Site,q:Request,row:Session,pause:string,fence:Fence,attempts:Outcome[],outcome:'idle'|HoldReason,
  evidence:EvidenceName='owner-quiesce.json'){
  const entry={version:1,request:hash(q),session:row.home.sessionId,pause,fence,attempts,outcome};
  publishEvidence(artifactPath(site,q.run,q.action,'act',evidence),Buffer.from(canonicalJson(entry)));
  if(outcome!=='idle')throw new OwnerHold(outcome,hash(entry),pause,fence,evidence);
}

export function requireStopBudget(site:Site,q:Request,row:Session,pause:string,fence:Fence,remaining:number,afterIdle=false):void{
  // An idle probe already published its immutable result before journal admission.
  if(remaining<0)record(site,q,row,pause,fence,[],'owner-stop-budget',afterIdle?'owner-stop-budget.json':'owner-quiesce.json');
}

export async function quiesceOwner(site:Site,q:Request,row:Session,probe:OwnerQuiesce,pause:string,fence:Fence,
  budget:{remaining():number;wait(ms:number):Promise<void>;verify():Promise<void>}):Promise<void>{
  const attempts:Outcome[]=[];
  for(;;){
    let outcome:'idle'|HoldReason='owner-stop-budget';
    if(budget.remaining()>=probe.timeoutMs){
      outcome='owner-quiesce-unverified';
      const status=await run(probe,row.uid);
      attempts.push(status);
      try {
        if(status==='busy'){
          if(attempts.length<=probe.maxDefers && budget.remaining()>=probe.deferMs+probe.timeoutMs){
            await budget.wait(probe.deferMs);
            await budget.verify();
            continue;
          }
          outcome=attempts.length>probe.maxDefers?'owner-busy':'owner-stop-budget';
        }else if(status==='idle'){
          await budget.verify();
          outcome=budget.remaining()>=0?'idle':'owner-stop-budget';
        }
      }catch{outcome='owner-quiesce-unverified';}
    }
    return record(site,q,row,pause,fence,attempts,outcome);
  }
}

/** Only a revoked, independently readable pre-intent refusal is a known
 * failure. A partial step or missing evidence keeps the effect unknown. */
export async function confirmedOwnerHold(site:Site,q:Request,boot:string,error:unknown):Promise<boolean>{
  if(!(error instanceof OwnerHold) || q.role!=='act' || q.step!=='stop' || q.verb!=='stop' || !q.session ||
      q.parent!==q.run || q.target!==site.machine || error.fence.boot!==boot)return false;
  const file=(name:string)=>artifactPath(site,q.run,q.action,'act',name);
  try {
    const {generation}=error.fence,admission=await readAdmission(site.root);
    const entry=strictFleetJson(privateBytes(file(error.evidence),8192)) as Record<string,unknown>;
    const revoked=artifactPath(site,q.run,error.pause,'act','stop-revoked.json');
    return hash(entry)===error.digest && entry.request===hash(q) && entry.session===q.session && entry.outcome===error.message &&
      admission.state==='valid' && admission.run===q.run && admission.mode==='closed' && admission.generation===generation &&
      privateBytes(revoked,4096).equals(Buffer.from(canonicalJson({run:q.run,machine:site.machine,generation,specSha256:q.specSha256}))) &&
      privateBytes(file('request.json'),65536).equals(encodeRequest(q)) &&
      !['step-0.json','claim.json','result.json'].some(name=>lstatSync(file(name),{throwIfNoEntry:false}));
  }catch{return false;}
}
