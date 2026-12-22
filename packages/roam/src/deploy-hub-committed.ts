import type {HomeProof} from '@spider/db-core/roam/upgrade-contracts';
import {canonicalJson,type Site} from './deploy-wire';
import {homeProofKey,type Unit} from './deploy-ledger-order';
import {completedUnit,readBound} from './deploy-ledger-receipts';
import {sealedPlan} from './deploy-ledger-repeat-journal';
import {reopenPlan} from './deploy-ledger-write-worker';
import {requireConverted} from './deploy-migration-install';
import type {ScopeDocument} from './deploy-cut-approval';
import type {Driver,LedgerExpectations,ReadyPorts} from './deploy-ledger';
import type {MigrationJournal} from './fleet-migration';

export type Commitment=Pick<ReadyPorts,'confirmed'|'requireCommitted'>;
function check(ok:unknown):asserts ok {if(!ok)throw Error('ledger-commitment-unverified');}
export function unitFileId(unit:Unit):string {
  check(unit.files.length===1 && /^unit:[a-f0-9]{64}$/.test(unit.id));return unit.id.slice(5);
}

/** Derive readiness from the original confirmed plan and the successful
 * conversion's independently observed exports. No holder ack is an input. */
export function hubCommitted(hub:Site,scope:ScopeDocument,record:Pick<MigrationJournal,'read'>):Commitment {
  async function inputs(d:Driver){
    const state=await record.read(),{spec,applyIntent}=state;
    check(spec.hub===hub.machine && state.specSha256===d.run.specSha256 && applyIntent && state.progress.plan &&
      state.roots.some(r=>r.intent.step==='ready' && !r.result) && !state.events.some(e=>e.kind==='revoke-permits'));
    for(const machine of spec.machines)requireConverted(state,machine);
    const {plan,original}=sealedPlan(state,scope);
    check(plan.confirm===applyIntent.plan && canonicalJson(readBound(original.ref,await d.read(spec.hub,original.ref)))===canonicalJson(plan));
    const {files,units}=await reopenPlan(hub,plan,original.ref.from);
    return {state,parent:applyIntent.child.parent,plan,files,units};
  }
  return {
    async confirmed(d){
      const {state,parent,plan,files,units}=await inputs(d);
      const selected=files.filter(f=>f.plan!==null),file=selected[0];
      check(selected.length===1 && file.machine===hub.machine && file.plan?.hub===hub.machine && file.manifest===plan.confirm &&
        files.every(f=>f.manifest===file.manifest && f.generation===file.generation && f.release===plan.release));
      const keys=new Set(file.plan.holders.map(holder=>holder.key));
      const stores:LedgerExpectations['stores'][number][]=[];
      const pending=new Map(units.flatMap(unit=>unit.exports.map(key=>[key,unit.machine] as const)));
      const results=new Map<string,Map<string,HomeProof & {kind:'roaming'}>>();
      for(const child of state.children.filter(c=>c.parent===parent && c.verb==='db:export')){
        check(child.result?.outcome==='success');
        const {pin}=child.result;
        check(pin.machine===child.target && pin.ref.from.action===child.action && pin.ref.from.slot==='act');
        const proof=readBound(pin.ref,await d.read(child.target,pin.ref)) as HomeProof;
        const key=homeProofKey(files,proof);
        check(proof.kind==='roaming' && keys.has(proof.pin.key) && pending.get(key)===child.target && pending.delete(key));
        const roots=results.get(proof.pin.key)??new Map<string,HomeProof & {kind:'roaming'}>();
        check(!roots.has(proof.root.value.root));roots.set(proof.root.value.root,proof);results.set(proof.pin.key,roots);
      }
      check(!pending.size);
      for(const key of keys){
        const roots=[...results.get(key)?.values()??[]].map(({root:{value:{root,result}}})=>({root,result}));
        stores.push({key,roots});
      }
      const sites=state.spec.machines.map(machine=>({machine,files:units.filter(u=>u.machine===machine).map(unitFileId)}));
      return {sites,stores,plan:file.plan,manifest:file.manifest,generation:file.generation};
    },
    async requireCommitted(d,expected){
      const {state,parent,units,plan}=await inputs(d);
      const rows=state.children.filter(c=>c.parent===parent && c.verb==='db:committed');
      check(rows.length===units.length && plan.confirm===expected.manifest);
      for(const [i,unit] of units.entries()){
        const {result}=rows[i];check(result?.outcome==='success');
        const {pin}=result;
        completedUnit(state,parent,pin,await d.read(unit.machine,pin.ref),unit,plan.confirm);
      }
      const latest=await record.read();check(latest.specSha256===state.specSha256 && latest.revision===state.revision);
    },
  };
}
