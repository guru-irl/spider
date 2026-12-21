import {createHash} from 'node:crypto';
import {canonicalJson,type Request} from './deploy-wire';
import type {MigrationState} from './fleet-migration';
import type {RestrictedStart} from './deploy-manager-transition';

function check(ok:unknown):asserts ok {if(!ok)throw Error('published-action-unverified');}
function ready(state:MigrationState,machine:string){
  check(state.spec.cut.mode==='apply' && state.outcome==='active' && state.progress.ready && state.progress.converted &&
    state.firstApply && state.applyIntent && !state.events.some(e=>e.kind==='revoke-permits') &&
    state.spec.machines.every(m=>state.targets.find(t=>t.target===m)?.history.some(e=>e.intent.step==='health' && e.result?.kind==='success')));
  const target=state.targets.find(t=>t.target===machine);check(target);return target.history;
}
export function publishedAction(state:MigrationState,machine:string,q:Request,now:number):void{
  const entry=ready(state,machine).at(-1),{spec}=state;
  check(entry && now>=spec.cut.window.start && now<spec.cut.window.end && q.run===spec.run && q.specSha256===state.specSha256 &&
    q.workerSha256===spec.workers[machine] && q.target===machine && q.verb===q.step && entry.intent.step===q.step &&
    ['restart','adoption','finish'].includes(q.step) && q.action===entry.intent.action && q.session===entry.intent.session &&
    q.revision===entry.revision && q.ordinal===entry.ordinal && q.intentAt===entry.intentAt && q.inputsSha256 &&
    entry.inputsSha256===q.inputsSha256 && (q.role==='act'?!entry.result && entry.nonce===q.nonce:
      (!entry.result || entry.result.kind==='observe') && entry.nonce!==q.nonce));
}
export function publishedLaunch(state:MigrationState,machine:string,session:string):string{
  const entries=ready(state,machine).filter(e=>e.intent.step==='restart' && e.intent.session===session &&
    (!e.result || e.result.kind==='observe' || e.result.kind==='success'));
  check(entries.length===1);return entries[0].intent.action;
}
export type ServiceReceipt={version:1;run:string;machine:string;root:string;generation:number;start:RestrictedStart};
export function finishGrant(state:MigrationState,machine:string,receipt:ServiceReceipt):ServiceReceipt&{step:'finish';adoptions:string[]}{
  const {spec}=state;
  const history=state.targets.find(t=>t.target===machine)?.history??[];
  const resume=history.filter(e=>e.intent.step==='resume' && e.result?.kind==='success');
  const sessions=spec.homes.filter(h=>h.machine===machine).map(h=>h.sessionId);
  const adopted=history.filter(e=>e.intent.step==='adoption' && e.result?.kind==='success');
  const names=sessions.length?sessions:[undefined];
  if(!state.progress.ready || receipt.version!==1 || receipt.run!==spec.run || receipt.machine!==machine ||
    receipt.generation!==spec.generations[machine] || !state.roots.some(r=>r.intent.step==='ready' && r.intent.action===receipt.root && r.result?.kind==='success') ||
    resume.length!==1 || resume[0].inputsSha256!==createHash('sha256').update(canonicalJson(receipt)).digest('hex') ||
    !history.some(e=>e.intent.step==='health' && e.result?.kind==='success') || adopted.length!==names.length ||
    !names.every(session=>adopted.some(e=>e.intent.session===session)))throw Error('finish-unverified');
  const adoptions=adopted.map(e=>{if(e.result?.kind!=='success')throw Error('finish-unverified');return e.result.digest;});
  return {...receipt,step:'finish',adoptions};
}
