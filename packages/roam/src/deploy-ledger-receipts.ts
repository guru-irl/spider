import { createHash } from 'node:crypto';
import type { CheckedFile, HomeProof } from '@spider/db-core/roam/upgrade-contracts';
import { canonicalJson, strictFleetJson } from './deploy-wire';
import { requireApplyState, type MigrationState, type Pin } from './fleet-migration';
import type { LocalPorts, Unit } from './deploy-ledger-local';
import type { WriteInputs } from './deploy-ledger-apply';
import { homeProofKey } from './deploy-ledger-order';
import type { Ref, WriteVerb } from './deploy-migration';

const same=(a:unknown,b:unknown)=>canonicalJson(a)===canonicalJson(b);
function requireProducer(ok:unknown):asserts ok {if (!ok) throw Error('ledger-producer-missing');}
export function readBound(ref:Ref,data:Buffer):unknown {
  requireProducer(data.length===ref.artifact.bytes && createHash('sha256').update(data).digest('hex')===ref.artifact.sha256);
  const value=strictFleetJson(data);
  requireProducer(data.equals(Buffer.from(canonicalJson(value))));
  return value;
}

/** Follow exact transfer edges, never a search for matching bytes. */
function observedWrite(state:MigrationState,parent:string,pin:Pin,verb:WriteVerb,source:string) {
  requireApplyState(state);
  const {spec}=state;
  requireProducer(state.firstApply && state.progress.plan && pin.ref.from.run===spec.run);
  let origin=pin;
  const seen=new Set<string>();
  while (origin.ref.from.slot==='in') {
    requireProducer(!seen.has(origin.ref.from.action));
    seen.add(origin.ref.from.action);
    const edge=state.transfers.find(t=>t.parent===parent && same(t.pin,origin));
    requireProducer(edge && same(edge.source.ref.artifact,origin.ref.artifact));
    origin=edge.source;
  }
  const child=state.children.find(c=>c.action===origin.ref.from.action);
  requireProducer(origin.machine===source && origin.ref.from.slot==='act' && child?.step==='convert' && child.parent===parent &&
    child.target===source && child.verb===verb && child.worker===spec.workers[source] && child.generation===spec.generations[source] &&
    child.result?.outcome==='success' && same(child.result.pin,origin) && child.result.observation.from.run===spec.run &&
    child.result.observation.from.action===child.action && child.result.observation.from.slot.startsWith('observe-'));
  return child;
}

export function completedUnit(state:MigrationState,parent:string,pin:Pin,data:Buffer,unit:Unit,plan:string):string {
  observedWrite(state,parent,pin,'db:committed',unit.machine);
  const expected={version:1,machine:unit.machine,plan,unit:unit.id,files:unit.files.map(path=>({path,status:'committed'}))};
  if (!same(readBound(pin.ref,data),expected)) throw Error('ledger-completion-missing');
  return unit.id;
}

export function dependencies(state:MigrationState,parent:string,unit:Unit,units:readonly Unit[],plan:string,
    files:readonly CheckedFile[],read:(ref:Ref)=>Buffer):{proof:LocalPorts['proof'];completed(refs:readonly Ref[]):string[];homes(refs:readonly Ref[]):HomeProof[]} {
  const local=(ref:Ref)=>({machine:unit.machine,ref});
  function completed(refs:readonly Ref[]) {
    if (refs.length!==unit.requires.length) throw Error('ledger-completion-missing');
    return unit.requires.map((id,i)=>{
      const source=units.find(u=>u.id===id);
      requireProducer(source);
      return completedUnit(state,parent,local(refs[i]),read(refs[i]),source,plan);
    });
  }
  function homes(refs:readonly Ref[]) {
    if (refs.length!==unit.proofs.length) throw Error('ledger-home-proof-missing');
    return unit.proofs.map((key,i)=>{
      const source=units.filter(u=>u.exports.includes(key));
      requireProducer(source.length===1 && unit.requires.includes(source[0].id));
      observedWrite(state,parent,local(refs[i]),'db:export',source[0].machine);
      const home=readBound(refs[i],read(refs[i])) as HomeProof;
      if (homeProofKey(files,home)!==key) throw Error('ledger-home-proof-mismatch');
      return home;
    });
  }
  const proof:LocalPorts['proof']=async(site,ref,chosen,requires)=>{
    requireProducer(site.machine===unit.machine && chosen && same(chosen,unit) && same(requires.map(u=>u.id),unit.requires));
    const child=observedWrite(state,parent,local(ref),'db:proof',unit.machine);
    requireProducer(child.document && child.document.ref.artifact.sha256===child.inputsSha256);
    const inputs=readBound(child.document.ref,read(child.document.ref)) as WriteInputs;
    requireProducer(inputs.unit===unit.id && inputs.plan.from.run===state.spec.run);
    const result={homes:homes(inputs.exports),completed:completed(inputs.completed)};
    if (!same(readBound(ref,read(ref)),{version:1,unit:unit.id,plan,...result})) throw Error('ledger-proof-mismatch');
    return result;
  };
  return {proof,completed,homes};
}
