import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { actionId, artifactPath, canonicalJson, encodeRequest, parseReceipt, strictFleetJson, type Request, type Site } from './deploy-wire';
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
  const receipt=parseReceipt(privateBytes(artifactPath(site,q.run,q.action,'act','receipt.json'),65536));
  check(hold.fence.generation===state.spec.generations[site.machine] && receipt.run===q.run && receipt.action===q.action &&
    receipt.machine===site.machine && receipt.role==='act' && receipt.nonce===q.nonce && receipt.workerSha256===q.workerSha256 &&
    receipt.boot===hold.fence.boot && receipt.outcome==='failed');
  return hold;
}
