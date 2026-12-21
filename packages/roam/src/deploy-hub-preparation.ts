import {parseScopeDocument,type ScopeDocument} from './deploy-cut-approval';
import {physicalPinVerifier} from './deploy-hub-bindings';
import {digest,encode,requireHub,same,type HubChannel} from './deploy-hub-channel';
import type {JournalTrialPorts} from './deploy-ledger-journal-bindings';
import {comparePlans} from './deploy-ledger-plan';
import {reopenPlan} from './deploy-ledger-write-worker';
import {journalScope,journalParts,planIndex} from './deploy-preparation-plan';
import {strictFleetJson,type Site} from './deploy-wire';
import type {MigrationState,Pin} from './fleet-migration';
import type {Driver} from './deploy-migration';

/** All parts and backup references are selected by the active prepare root.
 * No file search or receipt from a previous attempt can supply a worker input. */
export function hubPreparation(site:Site,channel:HubChannel,scope:ScopeDocument,head:()=>Promise<MigrationState>):JournalTrialPorts['preparation']{
  const {fresh}=channel;
  async function current(d?:Driver){
    const state=await head(),{spec}=state;
    requireHub(site.machine===spec.hub && site.role==='hub' && digest(encode(scope))===spec.cut.scope &&
      state.outcome==='active' && !state.firstApply && !state.applyIntent && !state.events.some(e=>e.kind==='revoke-permits') &&
      state.roots.filter(r=>r.intent.step==='prepare' && !r.result).length===1 &&
      (!d || state.specSha256===d.run.specSha256 && same(spec.cut,d.cut)),'prepare-head');
    return state;
  }
  function select(state:MigrationState,machine:string,verb:string,sample=0){
    const parent=state.roots.find(r=>r.intent.step==='prepare')!.intent.action;
    const matches=state.children.filter(c=>c.parent===parent && c.target===machine && c.verb===verb && c.sample===sample);
    const result=matches[0]?.result;
    requireHub(matches.length===1 && result?.outcome==='success' && result.pin.ref.from.action===matches[0].action &&
      result.pin.machine===machine && result.pin.ref.from.run===state.spec.run && result.pin.ref.from.slot==='act','prepare-source');
    return result.pin;
  }
  const summary=(state:MigrationState)=>select(state,site.machine,'db:plan');
  return {
    verifyPins:physicalPinVerifier(channel),
    async scopeDocument(d){await current(d);return encode(scope);},
    projectScope(value,cut){
      const parsed=parseScopeDocument(value);
      requireHub(same(parsed,scope) && digest(encode(parsed))===cut.scope,'prepare-scope');
      return {cohort:parsed.cohort.map(m=>m.id).sort(),limits:parsed.limits};
    },
    async inputDocument(d,machine,verb,sample,refs){
      const state=await current(d);
      requireHub(sample===0 && state.spec.machines.includes(machine),'prepare-input');
      if(verb==='db:inventory'){
        requireHub(!refs.length,'prepare-inventory');return {version:1,verb,pass:'before'};
      }
      if(verb==='db:backup-a'){
        requireHub(same(refs,[select(state,machine,'db:inventory')]),'prepare-backup');
        return {version:1,verb,inventory:refs[0].ref};
      }
      if(verb==='db:collect'){
        requireHub(same(refs,[select(state,machine,'db:inventory',1),select(state,machine,'db:backup-a'),select(state,machine,'db:backup-b')]),'prepare-collect');
        return {version:1,verb,inventory:refs[0].ref,cohort:`ledger-${state.spec.run}`};
      }
      requireHub(machine===site.machine && verb==='db:plan','prepare-verb');
      const pairs=journalParts(state);
      requireHub(same(refs,pairs.flatMap(p=>[p.original,p.local])),'prepare-parts');
      return {version:1,verb,partsSha256:planIndex(pairs),limit:Math.min(...state.spec.machines.map(m=>scope.limits[m].planBytes))};
    },
    async compareInventory(machine,first,second){
      const state=await current();
      requireHub(same(first,select(state,machine,'db:inventory')) && same(second,select(state,machine,'db:inventory',1)) &&
        (await fresh(first)).equals(await fresh(second)),'prepare-inventory-drift');
    },
    async compareBackups(machine,first,second,a,b){
      const state=await current();
      for(const [proof,generation,input] of [[a,'a',first],[b,'b',second]] as const){
        const {candidate,publication,observation}=proof;
        requireHub(same(candidate,select(state,machine,`db:backup-${generation}`)) &&
          same(publication,select(state,site.machine,`pin:backup-${generation}`)) &&
          observation.ref.from.action===publication.ref.from.action && state.producers.some(p=>same(p,observation)),'prepare-pins');
        const inventory=strictFleetJson(await fresh(input)) as {digest:string};
        const manifest=strictFleetJson(await fresh(candidate)) as {inventory:string};
        const set=strictFleetJson(await fresh(observation)) as {source:Pin;readings:Pin[]};
        const selected=set.readings.filter(p=>p.machine===machine);
        requireHub(inventory.digest===manifest.inventory && same(set.source,publication) && selected.length===1,'prepare-readback');
        const row=strictFleetJson(await fresh(selected[0])) as {source:Pin;comparison:{before:Pin;after:Pin;helper:string;digest:string}};
        requireHub(same(row.source,candidate),'prepare-source');
        if(generation==='b'){
          const comparison=row.comparison;
          requireHub(comparison && same(comparison.before,a.candidate) && same(comparison.after,b.candidate) &&
            comparison.helper===scope.helper[machine].sha256 && /^[0-9a-f]{64}$/.test(comparison.digest),'prepare-change-check');
        }
      }
    },
    async planScope(d){return journalScope(await current(d),scope);},
    async syncIntent(d){
      const state=await current(d),matches=state.planned.filter(c=>c.verb==='db:sync');
      if(!matches.length)return null;
      const child=matches[0];
      requireHub(matches.length===1 && child.target===site.machine && same(child.input,select(state,site.machine,'pin:backup-a')),'prepare-sync');
      return {target:site.machine,input:child.input.ref,ordinal:child.sample};
    },
    async completed(d){
      const state=await current(d);
      if(!state.children.some(c=>c.verb==='db:plan' && c.result?.outcome==='success'))return null;
      return {summary:summary(state).ref,parts:journalParts(state).map(p=>p.original),scope:journalScope(state,scope)};
    },
    async verifyPlan(d,plan,parts,approved){
      const state=await current(d),pin=summary(state),pairs=journalParts(state);
      requireHub(same(approved,journalScope(state,scope)) && same(parts,pairs.map(p=>p.original)) &&
        (await fresh(pin)).equals(encode(plan)),'prepare-plan');
      comparePlans(plan,plan,approved);
      for(const {original,local} of pairs)requireHub((await fresh(original)).equals(await fresh(local)),'prepare-part-transfer');
      await reopenPlan(site,plan,pin.ref.from);
      requireHub((await current(d)).revision===state.revision,'prepare-revision');
    },
    async recover(d){
      // Only the enclosing driver may unwind a preparation. Never promote an
      // unresolved actor to a clean failure or launch recovery from here.
      const state=await current(d);
      requireHub(state.children.every(c=>c.result && c.result.outcome!=='unknown'),'prepare-unsettled');
    },
  };
}
