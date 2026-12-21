import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { readInputs } from './deploy-action';
import { parsePauseInputs } from './deploy-pause';
import { actionId, parseRequest, artifactPath, canonicalJson, encodeRequest, parseReceipt, strictFleetJson, type Request, type Site } from './deploy-wire';
import { privateBytes, publishEvidence } from './fleet-observe';
import { localCheckpoint } from './deploy-site-fence';
import {requireApplyUnlatched,type MigrationState,type Pin} from './fleet-migration';

type ClosedPause={binding:string;fence:{boot:string;startedAt:number;generation:number};journal:Pin['ref'];shimAction:string};
const hash=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
const encode=(value:unknown)=>Buffer.from(canonicalJson(value));
const name='pause-hold.json';
class PauseHold extends Error {
  constructor(readonly digest:string,reason:string){super(reason);}
}
function check(ok:unknown):asserts ok {if (!ok) throw Error('pause-recovery-unverified');}

/** Save the binding before the first switch intent, not when inhibition returns. */
export function recordPauseSwitches(site:Site,q:Request,plan:Omit<ClosedPause,'journal'>):void {
  publishEvidence(artifactPath(site,q.run,q.action,'act','pause-switches.json'),encode({version:1,request:hash(encodeRequest(q)),...plan}));
}

/** Only the pause actor can publish this row. It grants neither a permit nor a restart. */
export function recordPauseHold(site:Site,q:Request,closed:ClosedPause,reason='pause-loader-unverified'):Error {
  const bytes=encode({version:1,request:hash(encodeRequest(q)),...closed});
  publishEvidence(artifactPath(site,q.run,q.action,'act',name),bytes);
  return new PauseHold(hash(bytes),reason);
}

function read(site:Site,q:Request){
  const {run,action,target:machine,specSha256}=q,from={run,action,slot:'act'};
  const file=(key:string)=>artifactPath(site,run,action,'act',key);
  const bytes=privateBytes(file(name),4096),row=strictFleetJson(bytes) as ClosedPause;
  const {binding,fence,journal,shimAction}=row;
  check(q.step==='pause' && q.verb==='pause' && q.role==='act' && q.parent===run && site.machine===machine &&
    !lstatSync(file('ledger-permit.json'),{throwIfNoEntry:false}) && !lstatSync(file('claim.json'),{throwIfNoEntry:false}) &&
    privateBytes(file('request.json'),65536).equals(encodeRequest(q)) && /^[0-9a-f]{64}$/.test(binding) &&
    shimAction===actionId(action,machine,'pause',specSha256,0) && bytes.equals(encode({version:1,request:hash(encodeRequest(q)),binding,fence,journal,shimAction})));
  const {generation,boot,startedAt}=fence;
  check(privateBytes(file('site-fence.json'),4096).equals(encode({run,action,machine,generation,boot,startedAt})) &&
    privateBytes(file('stop-revoked.json'),4096).equals(encode({run,machine,generation,specSha256})) &&
    privateBytes(file('site-inhibition.json'),4096).equals(encode(journal)) && canonicalJson(journal.from)===canonicalJson(from));
  const saved=privateBytes(file('journal.json'),1048576);
  check(canonicalJson(journal.artifact)===canonicalJson({name:'journal.json',bytes:saved.length,sha256:hash(saved)}));
  return {binding,fence,journal,shimAction,ref:{from,artifact:{name,bytes:bytes.length,sha256:hash(bytes)}}};
}

/** Exceptions alone are unknown. Require independent readback after the actor revoked its grants. */
export async function confirmedPauseHold(site:Site,q:Request,boot:string,error:unknown):Promise<boolean> {
  if (!(error instanceof PauseHold)) return false;
  try {
    const {ref,fence}=read(site,q);
    const actual=await localCheckpoint(site,ref.from,fence.generation,async()=>boot).checkpoint();
    return ref.artifact.sha256===error.digest && canonicalJson(fence)===canonicalJson(actual);
  } catch {return false;}
}

// This path never issues an actor receipt. A subsequent restore must reopen
// both the independent settlement and the original immutable switch intent.
type PauseSettlement={version:1;run:string;machine:string;action:string;request:string;generation:number;prepared:string;plan:string;journal:string};
function interrupted(site:Site,q:Request,generation:number):{closed:ClosedPause;proof:PauseSettlement}{
  const {run,action}=q,from={run,action,slot:'act'},machine=site.machine;
  const file=(key:string)=>artifactPath(site,run,action,'act',key);
  const exists=(key:string)=>!!lstatSync(file(key),{throwIfNoEntry:false});
  const get=(key:string,limit=4096)=>privateBytes(file(key),limit);
  check(q.target===machine && q.role==='act' && q.step==='pause' && q.verb==='pause' && q.parent===run &&
    get('request.json',65536).equals(encodeRequest(q)) && !['receipt.json','result.json','claim.json','ledger-permit.json'].some(exists));
  const owner=strictFleetJson(get('started.json')) as {pid:number;birth:string};
  check(Number.isSafeInteger(owner.pid) && owner.pid>0 && typeof owner.birth==='string' && owner.birth &&
    get('started.json').equals(encode({pid:owner.pid,birth:owner.birth})));
  let absent=false;
  try {process.kill(owner.pid,0);} catch(error){absent=(error as NodeJS.ErrnoException).code==='ESRCH';}
  check(absent);
  if(exists('exit.json'))check(get('exit.json').equals(encode({pid:owner.pid,exit:null,digest:null})));
  const request=hash(encodeRequest(q)),plan=get('pause-switches.json');
  const {binding,fence,shimAction}=strictFleetJson(plan) as ClosedPause;
  check(fence.generation===generation && /^[0-9a-f]{64}$/.test(binding) && shimAction===actionId(action,machine,'pause',q.specSha256,0) &&
    plan.equals(encode({version:1,request,binding,fence,shimAction})));
  const prepared=get('prepared.json',131072),{admission}=strictFleetJson(prepared) as {admission:{run:unknown}};
  check((admission.run===null || typeof admission.run==='string') && prepared.equals(encode({request:q,owner,boot:fence.boot,admission:{state:'valid',mode:'normal',generation:generation-2,run:admission.run}})));
  const input=readInputs(site,q,parsePauseInputs),bytes=get('journal.json',1048576);
  check(input.pauseAction===action && bytes.equals(encode({version:1,source:from,prior:input.external,generation})));
  const journal={from,artifact:{name:'journal.json',bytes:bytes.length,sha256:hash(bytes)}};
  const closed={binding,fence,shimAction,journal};
  const proof:PauseSettlement={version:1,run,machine,action,request,generation,prepared:hash(prepared),plan:hash(plan),journal:journal.artifact.sha256};
  return {closed,proof};
}

/** A fresh hub head may settle a dead pause only before the stop barrier.
 * The switch itself is reconciled later, under a separate restore grant. */
export async function settleInterruptedPause(site:Site,state:MigrationState,action:string,revoke:()=>Promise<void>):Promise<PauseSettlement>{
  const {spec}=state,{run}=spec,machine=site.machine,generation=spec.generations[machine];
  const file=(key:string)=>artifactPath(site,run,action,'act',key);
  const entry=state.targets.find(t=>t.target===machine)?.history.at(-1);
  check(entry?.intent.step==='pause' && entry.intent.action===action && (!entry.result || entry.result.kind==='observe') &&
    !state.firstApply && !state.applyIntent && !state.progress.plan && !state.roots.length && !state.children.length &&
    !state.targets.some(t=>t.history.some(h=>h.intent.step==='stop')) && !state.proofs.some(p=>p.kind==='permit' && p.pin.machine===machine));
  const q=parseRequest(privateBytes(file('request.json'),65536));
  check(q.action===action && q.run===run && q.nonce===entry.nonce && q.inputsSha256===entry.inputsSha256 && q.ordinal===entry.ordinal &&
    q.revision===entry.revision && q.intentAt===entry.intentAt && q.specSha256===state.specSha256 && q.workerSha256===spec.workers[machine]);
  const {closed,proof}=interrupted(site,q,generation);
  const verify=async()=>check(canonicalJson(await localCheckpoint(site,closed.journal.from,generation).checkpoint())===canonicalJson(closed.fence) &&
    canonicalJson(interrupted(site,q,generation).proof)===canonicalJson(proof));
  const retain=(key:string,bytes:Buffer)=>{
    if(!lstatSync(file(key),{throwIfNoEntry:false}))publishEvidence(file(key),bytes);
    check(privateBytes(file(key),4096).equals(bytes));
  };
  await verify();await revoke();await verify();
  retain('site-inhibition.json',encode(closed.journal));
  retain(name,encode({version:1,request:proof.request,...closed}));
  read(site,q);
  retain('pause-settled.json',encode(proof));
  return proof;
}

/** A failed job is usable only by a revoked, pre-write recovery with no stop intent. */
export function failedPause(state:MigrationState,site:Site,q:Request):(ClosedPause & {ref:Pin['ref']})|undefined {
  const entry=state.targets.find(t=>t.target===site.machine)?.history.at(-1);
  if (entry?.intent.step!=='pause' || entry.result?.kind!=='failed') return undefined;
  if(state.spec.cut.mode==='apply')requireApplyUnlatched(state);
  check(entry.intent.action===q.action && entry.nonce===q.nonce && entry.inputsSha256===q.inputsSha256 &&
    entry.revision===q.revision && entry.intentAt===q.intentAt && entry.ordinal===q.ordinal && state.spec.workers[site.machine]===q.workerSha256 && entry.result.reason==='explicit-failure' &&
    state.specSha256===q.specSha256 && state.spec.run===q.run && !state.firstApply && !state.progress.plan &&
    state.events.some(e=>e.kind==='revoke-permits') && state.roots.some(r=>r.intent.step==='restore' && r.intent.target===site.machine) &&
    !state.proofs.some(p=>p.kind==='permit' && p.pin.machine===site.machine) &&
    !state.targets.some(t=>t.history.some(e=>e.intent.step==='stop')));
  const hold=read(site,q);
  const settlement=artifactPath(site,q.run,q.action,'act','pause-settled.json');
  if(lstatSync(settlement,{throwIfNoEntry:false})){
    const {closed,proof}=interrupted(site,q,state.spec.generations[site.machine]);
    check(privateBytes(settlement,4096).equals(encode(proof)) && canonicalJson(hold)===canonicalJson({...closed,ref:hold.ref}));
    return hold;
  }
  const receipt=parseReceipt(privateBytes(artifactPath(site,q.run,q.action,'act','receipt.json'),65536));
  check(hold.fence.generation===state.spec.generations[site.machine] && receipt.run===q.run && receipt.action===q.action &&
    receipt.machine===site.machine && receipt.role==='act' && receipt.nonce===q.nonce && receipt.workerSha256===q.workerSha256 &&
    receipt.boot===hold.fence.boot && receipt.outcome==='failed');
  return hold;
}
