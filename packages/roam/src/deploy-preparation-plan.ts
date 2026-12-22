import {createHash} from 'node:crypto';
import {artifactPath,canonicalJson,parseReceipt,strictFleetJson,type Site} from './deploy-wire';
import {privateBytes,publishEvidence} from './fleet-observe';
import {backupProducers,type MigrationState,type Pin} from './fleet-migration';
import {materializeEvidence} from './deploy-ledger-transfer';
import {confirmedManifest,runLedgerUpgradeCli} from './ledger-upgrade';
import {comparePlans} from './deploy-ledger-plan';
import {reopenPlan} from './deploy-ledger-write-worker';
import {readInputs} from './deploy-action';
import type {ScopeDocument,PlanScope} from './deploy-cut-approval';
import type {PreparationJoinPorts} from './deploy-ledger-prepare';
import type {RetainedSite} from './deploy-site-record';

const sha=(data:Buffer|string)=>createHash('sha256').update(data).digest('hex');
const same=(a:unknown,b:unknown)=>canonicalJson(a)===canonicalJson(b);
function check(ok:unknown):asserts ok {if(!ok)throw Error('preparation-evidence-invalid');}
type Child=MigrationState['children'][number];
type Pair={original:Pin;local:Pin};
export function planIndex(pairs:readonly Pair[]):string{return sha(canonicalJson(pairs));}
export function journalParts(state:MigrationState):Pair[]{
  const {spec}=state,{hub,run}=spec,roots=state.roots.filter(r=>r.intent.step==='prepare');
  check(roots.length===1 && spec.machines.length===8);
  const parent=roots[0].intent.action;
  return [...spec.machines].sort().map(machine=>{
    const children=state.children.filter(c=>c.parent===parent && c.step==='prepare' && c.target===machine && c.verb==='db:collect');
    const value=children[0]?.result;
    check(children.length===1 && value?.outcome==='success' && children[0].sample===0);
    const original=value.pin,{from,artifact}=original.ref;
    check(original.machine===machine && from.run===run && from.action===children[0].action && from.slot==='act' && artifact.name==='part-first.json');
    if(machine===hub)return {original,local:original};
    const transfers=state.transfers.filter(t=>t.kind==='transfer' && t.parent===parent && t.pin.machine===hub && same(t.source,original));
    const local=transfers[0]?.pin;
    check(transfers.length===1 && local.ref.from.run===run && local.ref.from.slot==='in' && same(local.ref.artifact,artifact));
    return {original,local};
  });
}

/** A peer has an authenticated head, not the hub's retained cut directory. */
export function journalScope(state:MigrationState,scope:ScopeDocument):PlanScope{
  const {spec}=state,cohort=[...spec.machines].sort(),producers=backupProducers(state);
  check(spec.cut.scope===sha(canonicalJson(scope)) && same(cohort,scope.cohort.map(m=>m.id).sort()));
  const backups=Object.fromEntries(cohort.map(machine=>{
    const pair=producers.filter(p=>p.machine===machine),a=pair.find(p=>p.verb==='db:backup-a'),b=pair.find(p=>p.verb==='db:backup-b');
    check(a && b && a.action!==b.action && pair.every(p=>p.ref.from.run===spec.run && p.ref.from.action===p.action &&
      p.ref.from.slot==='act' && p.ref.artifact.name==='backup.json'));
    return [machine,{a:a.ref,b:b.ref}];
  }));
  return {cohort,limits:scope.limits,backups,...(scope.retire?{retire:scope.retire}:{})};
}

export function readPreparationOutput(site:Site,state:MigrationState,child:Child,name:string):{pin:Pin;data:Buffer}{
  const {spec}=state,{action}=child,from={run:spec.run,action,slot:'act'};
  const file=(key:string)=>artifactPath(site,spec.run,action,'act',key);
  const receipt=parseReceipt(privateBytes(file('receipt.json'),65536));
  const artifact=receipt.artifacts.find(a=>a.name===name);
  check(child.step==='prepare' && child.target===site.machine && receipt.run===spec.run && receipt.action===action && receipt.machine===site.machine &&
    receipt.nonce===child.nonce && receipt.role==='act' && receipt.outcome==='success' && receipt.workerSha256===spec.workers[site.machine] && artifact);
  const data=privateBytes(file(name),Math.min(artifact.bytes,128*1024*1024));
  check(data.length===artifact.bytes && sha(data)===artifact.sha256);
  return {pin:{machine:site.machine,ref:{from,artifact}},data};
}

const outputs={'db:settle':'settlement.json','db:list':'store-list.json','db:inventory':'inventory.json','db:backup-a':'backup.json',
  'db:backup-b':'backup.json','db:collect':'part-first.json','db:plan':'summary.json','db:sync':'sync.json','db:streams':'streams.json'} as const;
type PlanBindings=Pick<PreparationJoinPorts,'planBinding'|'planIO'|'readParts'|'writePlan'|'readInputs'|'observe'>;
export function sitePlan(record:RetainedSite):PlanBindings{
  const {state,scope,site,current}=record;
  const plan=()=>journalScope(state,scope);
  return {readInputs,
    async planBinding(target,q){
      check(target.machine===site.machine && q.target===site.machine && q.run===state.spec.run && q.specSha256===state.specSha256);
      return {state:await current(),scope};
    },
    planIO:{plan:runLedgerUpgradeCli,confirm:confirmedManifest,
      async verifyB(machine,backups){
        check(same(backups,journalScope(await current(),scope).backups[machine]));
        const anchor=state.children.find(c=>c.verb==='pin:backup-b' && c.target===state.spec.hub)?.result;
        check(anchor?.outcome==='success' && site.role==='hub');
        const file=await materializeEvidence(site,anchor.pin,1048576);
        const index=strictFleetJson(privateBytes(file,1048576)) as {backups:Pin[];generation:string;run:string};
        check(index.generation==='B' && index.run===state.spec.run && index.backups.length===state.spec.machines.length &&
          index.backups.some(p=>p.machine===machine && same(p.ref,backups.b)));
      },
      async materialize(pin){
        const found=journalParts(await current()).find(p=>same(p.original,pin));
        check(found);return materializeEvidence(site,found.local,scope.limits[pin.machine].partBytes);
      },
    },
    async readParts(target,expected){
      check(target.machine===site.machine && target.role==='hub');
      const pairs=journalParts(await current());check(planIndex(pairs)===expected);
      return pairs.map(p=>p.original);
    },
    async writePlan(target,summary,at){
      check(target.machine===state.spec.hub && target.machine===site.machine && at.run===state.spec.run);
      comparePlans(summary,summary,plan());await current();
      const name='summary.json',data=Buffer.from(canonicalJson(summary));check(data.length<=1048576);
      publishEvidence(artifactPath(site,at.run,at.action,at.slot,name),data);
      return {name,sha256:sha(data),bytes:data.length};
    },
    async observe(target,q,nonce,input){
      const child=state.children.find(c=>c.action===q.action && c.parent===q.parent && c.verb===q.verb && !c.result);
      check(child && q.role==='observe' && q.nonce===nonce && nonce!==child.nonce && q.verb===input.verb && target.machine===site.machine);
      const name=outputs[input.verb],{pin,data}=readPreparationOutput(site,state,child,name);
      if(input.verb==='db:plan'){
        const summary=strictFleetJson(data) as import('./deploy-ledger-plan').LedgerPlan,pairs=journalParts(state);
        check(planIndex(pairs)===input.partsSha256 && same(summary.parts,pairs.map(p=>p.original.ref.artifact)));
        comparePlans(summary,summary,plan());await reopenPlan(site,summary,pin.ref.from);
      }else if(input.verb==='db:sync'){
        const drained=privateBytes(artifactPath(site,q.run,q.action,'act','sync-result.json'),1048576);
        check(data.equals(Buffer.from(canonicalJson(strictFleetJson(drained)))));
      }
      await current();
      check(readPreparationOutput(site,state,child,name).data.equals(data));
      const outputSha256=pin.ref.artifact.sha256;
      return {action:q.action,target:q.target,at:Date.now(),job:nonce,digest:outputSha256,facts:{outputSha256}};
    },
  };
}
