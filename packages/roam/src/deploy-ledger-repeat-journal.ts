import {createHash} from 'node:crypto';
import {childProvider,readInputs} from './deploy-action';
import {artifactPath,canonicalJson,type Artifact,type Provider,type Request,type Site} from './deploy-wire';
import {privateBytes,publishEvidence} from './fleet-observe';
import {backupProducers,requireApplyState,type MigrationState,type MigrationJournal,type Pin} from './fleet-migration';
import {pendingChild} from './deploy-ledger-grant';
import {requireMigrationQuiet} from './deploy-roster';
import {requireMigrationRestarters} from './deploy-inhibit';
import {readBound} from './deploy-ledger-receipts';
import {materializeEvidence} from './deploy-ledger-transfer';
import {collectPart,comparePlans,type LedgerPlan,type PlanScope} from './deploy-ledger-plan';
import {distributedPlan,reopenPlan} from './deploy-ledger-write-worker';
import {preflightPlan} from './ledger-upgrade';
import type {ScopeDocument} from './deploy-cut-approval';
import type {PrepPorts} from './deploy-ledger-prepare';
import type {Driver} from './deploy-driver';
import type {RepeatKind,RepeatPorts} from './deploy-ledger-repeat';
import type {Ref,At} from './deploy-migration';

const same=(a:unknown,b:unknown)=>canonicalJson(a)===canonicalJson(b);
function check(ok:unknown,reason='apply-repeat-unverified'):asserts ok {if(!ok)throw Error(reason);}
function output(state:MigrationState,machine:string,verb:string,step='prepare',sample=0){
  const rows=state.children.filter(c=>c.target===machine && c.verb===verb && c.step===step && c.sample===sample);
  const result=rows[0]?.result;
  check(rows.length===1 && result?.outcome==='success',`apply-output-missing:${verb}`);
  return result;
}
export function sealedPlan(state:MigrationState,scope:ScopeDocument):{plan:LedgerPlan;scope:PlanScope;parts:Pin[];original:Pin} {
  requireApplyState(state);
  const {spec}=state,{hub}=spec,original=output(state,hub,'db:plan');
  const plan=original.summary;
  check(plan && spec.cut.scope===createHash('sha256').update(canonicalJson(scope)).digest('hex') &&
    (!state.progress.plan || same(original.pin,state.progress.plan)),'apply-summary-missing');
  const cohort=[...spec.machines].sort(),producers=backupProducers(state);
  const backups=Object.fromEntries(cohort.map(m=>[m,{a:producers.find(p=>p.machine===m && p.verb==='db:backup-a')!.ref,
    b:producers.find(p=>p.machine===m && p.verb==='db:backup-b')!.ref}]));
  const bound:PlanScope={cohort,limits:scope.limits,backups,...(scope.retire?{retire:scope.retire}:{})};
  comparePlans(plan,plan,bound);
  const parts=cohort.map(m=>output(state,m,'db:collect').pin);
  check(parts.every((pin,i)=>same(pin.ref.artifact,plan.parts[i])),'apply-parts-drift');
  return {plan,scope:bound,parts,original:original.pin};
}
const verbs={distribute:'db:distribute',inventory:'db:inventory',collect:'db:repeat',plan:'db:repeat',preflight:'db:preflight'} as const;
function sources(state:MigrationState,scope:ScopeDocument,machine:string,kind:RepeatKind):Pin[]{
  const {plan,original}=sealedPlan(state,scope);
  switch(kind){
    case 'distribute':return [plan.manifest,plan.plan].map(artifact=>({machine:original.machine,ref:{from:original.ref.from,artifact}}));
    case 'inventory':return [output(state,machine,'db:inventory','prepare',1).pin];
    case 'collect':return [output(state,machine,'db:inventory','convert').pin];
    case 'plan':return [...state.spec.machines].sort().map(m=>output(state,m,'db:repeat','convert').pin);
    case 'preflight':return [distributedPlan(state,machine,plan),output(state,machine,'db:repeat','convert').pin];
  }
}
export function journalRepeat(record:MigrationJournal,d:Driver,scope:ScopeDocument,hub:Site,sealed:RepeatPorts['sealed']):RepeatPorts {
  return {
    async baseline(_,pin){
      const state=await record.read(),bound=sealedPlan(state,scope);
      check(same(bound.original.ref,pin) && same(bound.plan,readBound(pin,await d.read(hub.machine,pin))));
      const {units}=await reopenPlan(hub,bound.plan,pin.from);
      return {...bound,units};
    },
    async input(_,target,kind){
      const state=await record.read(),refs:Ref[]=[];
      for(const p of sources(state,scope,target,kind)) refs.push(p.machine===target?p.ref:await d.transfer(p.machine,target,p.ref));
      return d.inputs(target,verbs[kind],{version:1,kind,refs});
    },
    async distributed(_,machine,pin){
      const state=await record.read(),bound=sealedPlan(state,scope);
      check(same(pin,bound.original.ref));distributedPlan(state,machine,bound.plan);
    },
    sealed,
    async scan(_,machine,ref){
      const state=await record.read(),before=output(state,machine,'db:inventory','prepare',1);
      check(same(ref,output(state,machine,'db:inventory','convert').pin.ref) && same(before.pin.ref.artifact,ref.artifact),'apply-inventory-drift');
    },
    async part(_,machine,ref){check(same(ref,output(await record.read(),machine,'db:repeat','convert').pin.ref));return ref;},
    async repeatedPlan(_,machine,ref){
      check(machine===hub.machine && same(ref,output(await record.read(),machine,'db:repeat','convert',1).pin.ref));
      const plan=readBound(ref,await d.read(machine,ref)) as LedgerPlan;
      await reopenPlan(hub,plan,ref.from);return plan;
    },
    async preflight(_,machine,ref){
      check(same(ref,output(await record.read(),machine,'db:preflight','convert').pin.ref));
      return readBound(ref,await d.read(machine,ref)) as Awaited<ReturnType<RepeatPorts['preflight']>>;
    },
  };
}

/** Replay the same bounded index on the target for both execution and independent observation. */
export function repeatWorker(state:MigrationState,scope:ScopeDocument,p:PrepPorts,current:()=>Promise<MigrationState>):Provider {
  async function execute(site:Site,q:Request,slot:string):Promise<Artifact>{
    const child=pendingChild(state,q),machine=site.machine,staged=p.planIO.staged;
    check(staged && machine===q.target && !state.firstApply && child.document && q.run===state.spec.run,'apply-repeat-grant');
    const kind:RepeatKind=q.verb==='db:distribute'?'distribute':q.verb==='db:inventory'?'inventory':q.verb==='db:preflight'?'preflight':child.sample===1?'plan':'collect';
    check(verbs[kind]===q.verb && (kind==='distribute'?'prepare':'convert')===child.step && child.sample===(kind==='plan'?1:0));
    const at={run:q.run,action:q.action,slot};
    const fresh=async()=>{
      const head=await current();check(head.revision===state.revision && head.specSha256===state.specSha256);
      const {census,restarters}=await p.cold(site,at);requireMigrationQuiet(census);requireMigrationRestarters(restarters);
    };
    const {plan,scope:bound}=sealedPlan(state,scope);
    const original=sources(state,scope,machine,kind);
    const refs=original.map(pin=>{
      if(pin.machine===machine)return pin.ref;
      const transfer=state.transfers.find(t=>t.parent===q.parent && t.pin.machine===machine && same(t.source,pin));
      check(transfer,'apply-transfer-missing');return transfer.pin.ref;
    });
    readInputs(site,q,value=>check(same(value,{version:1,kind,refs})));
    if(q.role==='act')check(Date.now()<state.spec.cut.window.end,'apply-window-closed');
    await fresh();
    const result=await run(site,at,kind,original,refs,plan,bound,q,staged);
    const head=await current();check(head.revision===state.revision && head.specSha256===state.specSha256);
    return result;
  }
  async function run(site:Site,at:At,kind:RepeatKind,original:Pin[],refs:Ref[],plan:LedgerPlan,scope:PlanScope,q:Request,staged:NonNullable<PrepPorts['planIO']['staged']>) {
    const machine=site.machine;
    const path=(name:string)=>artifactPath(site,at.run,at.action,at.slot,name);
    const materialize=(ref:Ref)=>materializeEvidence(site,{machine,ref},256*1024*1024);
    switch(kind){
      case 'distribute':{
        for (const ref of refs) {
          const file=await materialize(ref);
          publishEvidence(path(ref.artifact.name),privateBytes(file,ref.artifact.bytes));
        }
        await reopenPlan(site,plan,at);
        return plan.plan;
      }
      case 'inventory':{
        const inventory=await p.discover(site,q);
        const artifact=await p.inventoryEvidence(site,inventory,at);
        check(same(artifact,refs[0].artifact),'apply-inventory-drift');return artifact;
      }
      case 'collect':{
        const inventory=await p.readInventory(site,refs[0]);
        return collectPart(site,inventory,plan.cohort,'repeat',at,scope,staged);
      }
      case 'plan':{
        check(machine===state.spec.hub);
        const repeated=await p.plan(site,original,plan.limit,{...p.planIO,staged,materialize(pin){
          const i=original.findIndex(item=>same(item,pin));check(i>=0);return materialize(refs[i]);
        }},at,scope);
        comparePlans(plan,repeated,scope);
        return p.writePlan(site,repeated,at);
      }
      case 'preflight':{
        const {paths,bundle}=await reopenPlan(site,plan,refs[0].from);
        const local=preflightPlan(paths.manifest,bundle,plan.cohort,plan.confirm,[],site.root,true);
        local.checkJournal();
        const {partDigest,planDigest,releaseDigest}=local;
        check(local.machine===machine && partDigest===refs[1].artifact.sha256 && planDigest===plan.confirm && releaseDigest===plan.release);
        const data=Buffer.from(canonicalJson({machine,partDigest,planDigest,releaseDigest}));
        const name='apply-preflight.json';publishEvidence(path(name),data);
        return {name,bytes:data.length,sha256:createHash('sha256').update(data).digest('hex')};
      }
    }
  }
  return childProvider({act:(site,q)=>execute(site,q,'act'),async observe(site,q,nonce){
    check(q.role==='observe' && q.nonce===nonce);
    const result=await execute(site,q,`observe-${nonce.replaceAll('-','')}`);
    return {action:q.action,target:q.target,job:nonce,at:Date.now(),digest:result.sha256,facts:{outputSha256:result.sha256}};
  }});
}
