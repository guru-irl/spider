import {createHash} from 'node:crypto';
import {dirname,join} from 'node:path';
import {privateBytes,privateDirectory,publishEvidence} from './fleet-observe';
import {artifactPath} from './deploy-wire';
import {lstatSync} from 'node:fs';
import type {HomeProof} from '@spider/db-core/roam/upgrade-contracts';
import {applyTrial} from './deploy-approve';
import {confirmPlan,decisionFiles,spentApply,verifyDecision} from './deploy-apply-decision';
import type {ComposedSite,OwnerDeployment} from './deploy-compose';
import {settleDispatchedChild,type Driver,type OwnerMigration} from './deploy-driver';
import {createLedgerApply,type ApplyPorts,type WriteInputs} from './deploy-ledger-apply';
import {ForwardOnly,type ApplyIntent} from './deploy-ledger-intent';
import {completedUnit,readBound} from './deploy-ledger-receipts';
import {distributedPlan,reopenPlan} from './deploy-ledger-write-worker';
import {journalRepeat} from './deploy-ledger-repeat-journal';
import {createRepeatLedger,type RepeatPorts} from './deploy-ledger-repeat';
import {comparePlans,type LedgerPlan} from './deploy-ledger-plan';
import {ledgerReady,type ReadyPorts} from './deploy-ledger';
import type {Ref} from './deploy-migration';
import {canonicalJson,strictFleetJson,type DbVerb,type Provider} from './deploy-wire';
import {migrationOrdinal,type MigrationJournal,type MigrationState} from './fleet-migration';
import type {DriverJournal} from './fleet-driver-journal';

export type ConversionIO=Pick<ApplyPorts,'observe'|'contain'|'verifyBackupSet'|'verifyRetired'> & {
  sealed:RepeatPorts['sealed'];
  ready:ReadyPorts;
  providers:ReadonlyMap<DbVerb,Provider>;
};
type Sites=ReadonlyMap<string,ComposedSite>;
const same=(a:unknown,b:unknown)=>canonicalJson(a)===canonicalJson(b);
function check(ok:unknown,reason:string):asserts ok {if (!ok) throw Error(reason);}
function parent(state:MigrationState) {
  const root=state.roots.find(r=>r.intent.step==='convert' && !r.result);
  check(root && state.outcome==='active','ledger-convert-inactive');
  return root.intent.action;
}

/** A dispatch right is process-local. A reopened intent can only be observed. */
export function applyJournal(record:MigrationJournal,journal:DriverJournal,sites:Sites):Pick<ApplyPorts,'record'|'settle'|'dispatchRecorded'> {
  type Child=MigrationState['children'][number];
  async function settle(c:Child,send:boolean) {
    const site=sites.get(c.target);
    check(site,'apply-site-missing');
    await settleDispatchedChild(c.action,send?()=>journal.dispatch(c,c.action,site):null,
      ()=>journal.settle(c,c.action,site.route,site.ctx));
  }
  return {
    record:{
      inspect(run){
        const state=record.applyState(run);
        if (!state.firstApply) return {kind:'clear'};
        return state.applyIntent ? {kind:'latched',intent:state.applyIntent} : {kind:'ambiguous'};
      },
      async transition(directory,revision,{intent:first}){
        const state=await record.read(),{child}=first;
        check(state.directory===directory && parent(state)===child.parent && state.revision===revision,'apply-revision-conflict');
        const input=state.pendingInputs.find(p=>p.parent===child.parent && p.pin.machine===child.target)?.pin;
        check(input && same(input.ref,first.firstApply) && child.ordinal===migrationOrdinal('convert','db:apply',0),'apply-document-missing');
        const result=await journal.intent({...child,input,sample:0},{revision,first});
        if (!result.fresh) throw new ForwardOnly();
        return journal.fleet.openRun(directory);
      },
    },
    async settle(d){
      const state=await record.read();
      check(state.specSha256===d.run.specSha256 && same(state.spec.cut,d.cut),'apply-run-mismatch');
      const active=parent(state);
      for (const c of state.children) {
        if (!c.result && c.parent===active) await settle(c,false);
        else if (c.result?.outcome!=='success') throw new ForwardOnly();
      }
      const run=await journal.fleet.openRun(state.directory);
      return {run,state:record.applyState(run).children.every(c=>c.result?.outcome==='success')?'settled':'unknown'};
    },
    async dispatchRecorded(run,intent){
      const state=record.applyState(run),child=state.children.at(-1);
      check(child && !child.result && child.verb==='db:apply' && same(state.applyIntent,intent) &&
        same(child.document,state.firstApply) && child.revision===run.revision,'apply-intent-mismatch');
      await settle(child,true);
    },
  };
}

function writeDocument(job:Parameters<ApplyPorts['prepare']>[2],plan:Ref):WriteInputs {
  return {unit:job.unit.id,plan,key:job.verb==='db:export'?job.key:null,proof:'proof' in job?job.proof??null:null,
    exports:job.verb==='db:proof'?job.proofs:[],completed:job.verb==='db:proof'?job.completed.map(c=>c.ref):[]};
}

export function bindConversion(root:string,owner:OwnerDeployment,sites:Sites,record:MigrationJournal,journal:DriverJournal,
    preparation:OwnerMigration,io:ConversionIO):OwnerMigration {
  const required:DbVerb[]=['db:distribute','db:repeat','db:preflight','db:apply','db:export','db:proof','db:committed'];
  const providers=new Map(preparation.providers);
  for (const verb of required) {
    const provider=io.providers.get(verb);
    check(typeof provider?.act==='function' && typeof provider.observe==='function' && !providers.has(verb),`apply-provider-missing:${verb}`);
    providers.set(verb,provider);
  }

  const hub=sites.get(owner.approval.hub)?.ctx.site;
  check(hub && hub.root===root && owner.retained,'apply-hub-missing');
  const scope=owner.retained.scope;
  let finished:{step:'ready'|'convert';evidence:unknown}|undefined;
  return {...preparation,providers,
    async prepare(d){
      const pin=await preparation.prepare(d);
      await createRepeatLedger(journalRepeat(record,d,scope,hub,io.sealed)).distributeLedger(d,pin);
      return pin;
    },
    async convert(d:Driver,pin:Ref){
      const repeatPorts=journalRepeat(record,d,scope,hub,io.sealed),repeat=createRepeatLedger(repeatPorts);
      const head=await record.read(),active=parent(head);
      check(head.progress.plan && same(head.progress.plan.ref,pin) && head.specSha256===d.run.specSha256,'apply-plan-missing');
      const plan=readBound(pin,await d.read(hub.machine,pin)) as LedgerPlan;
      const {files,units}=await reopenPlan(hub,plan,pin.from);
      const decision=decisionFiles(head);
      // Consume a waiting answer before additional cold samples advance the revision.
      let approved:Ref|undefined;
      if (!head.firstApply && lstatSync(decision.request,{throwIfNoEntry:false})) {
        approved=await confirmPlan(await journal.fleet.openRun(head.directory),plan.confirm);
      }
      const ports:ApplyPorts={...applyJournal(record,journal,sites),
        async requireTrial(){return (await applyTrial(root,owner.approval)).receipt;},
        async repeatLedger(driver,ref){
          const result=await repeat.repeatLedger(driver,ref);
          check(same(units,result.units) && result.plan.confirm===plan.confirm,'apply-order-drift');
          return {plan,units};
        },
        async reopenSealed(driver,ref,intent:ApplyIntent){
          const baseline=await repeatPorts.baseline(driver,ref);
          comparePlans(plan,baseline.plan,baseline.scope);
          check(same(units,baseline.units) && intent.plan===plan.confirm,'apply-order-drift');
          verifyDecision(await record.read(),plan.confirm,intent.answer);
          return {plan,units};
        },
        confirmCut:async(run,digest)=>approved??confirmPlan(run,digest),
        async checked(value){check(same(plan,value),'apply-plan-drift');return files;},
        cold:machine=>d.cold(machine),observe:io.observe,contain:io.contain,
        verifyBackupSet:io.verifyBackupSet,verifyRetired:io.verifyRetired,
        async authorize(driver,value,answer){
          const state=await record.read();
          check(parent(state)===active && same(value,plan) && Date.now()>=d.cut.window.start && Date.now()<d.cut.window.end,'apply-window-closed');
          verifyDecision(state,plan.confirm,answer);
          check(state.specSha256===driver.run.specSha256 && same(await spentApply(root,state.spec),owner.retained) &&
            (await record.read()).revision===state.revision && Date.now()<d.cut.window.end,'apply-approval-changed');
        },
        async prepare(_,value,job){
          const state=await record.read(),machine=job.unit.machine;
          check(parent(state)===active && same(value,plan),'apply-parent-drift');
          const local=distributedPlan(state,machine,plan);
          const doc=writeDocument(job,local.ref);
          const input=await d.inputs(machine,job.verb,doc);
          const siblings=state.children.filter(c=>c.parent===active && c.target===machine && c.verb===job.verb);
          const prior=siblings.find(c=>c.document && same(c.document.ref,input));
          return {input,sample:prior?.sample??siblings.length,parent:active};
        },
        proof:bytes=>strictFleetJson(bytes) as HomeProof,
        async verifyCommitted(unit,ref){
          completedUnit(await record.read(),active,{machine:unit.machine,ref},await d.read(unit.machine,ref),unit,plan.confirm);
        },
      };
      try {await createLedgerApply(ports)(d,pin);}
      catch(error) {
        if (error instanceof ForwardOnly) {
          const {specSha256,revision,directory}=await record.read();
          const file=join(directory,`apply-hold-${revision}.json`);
          if (!lstatSync(file,{throwIfNoEntry:false})) publishEvidence(file,Buffer.from(canonicalJson({specSha256,revision,reason:error.reason})));
        }
        throw error;
      }
      const state=await record.read();
      const receipts=state.children.filter(c=>c.parent===active && c.verb==='db:committed');
      check(receipts.length===units.length,'apply-completion-coverage');
      for (const [i,unit] of units.entries()) {
        const receipt=receipts[i].result;
        check(receipt?.outcome==='success','apply-completion-missing');
        await ports.verifyCommitted(unit,receipt.pin.ref);
      }
      finished={step:'convert',evidence:receipts.map(c=>c.result)};
    },
    async ready(d){
      const reads:Awaited<ReturnType<ReadyPorts['readSite']>>[]=[];
      await ledgerReady(d,{...io.ready,async readSite(...args){
        const row=await io.ready.readSite(...args);reads.push(structuredClone(row));return row;
      }});
      finished={step:'ready',evidence:reads};
    },
    async completion(step,action){
      const state=await record.read(),{spec}=state;
      check(finished?.step===step && state.applyIntent && state.roots.some(r=>r.intent.action===action && r.intent.step===step && !r.result),
        'apply-boundary-unverified');
      const data=Buffer.from(canonicalJson({run:spec.run,specSha256:state.specSha256,action,step,sites:spec.machines,
        plan:state.applyIntent.plan,evidence:finished.evidence}));
      const name=`${step}.json`,file=artifactPath(hub,spec.run,action,'act',name);
      check(data.length<=1048576,'apply-boundary-too-large');
      privateDirectory(dirname(dirname(file)));privateDirectory(dirname(file));
      if(!lstatSync(file,{throwIfNoEntry:false}))publishEvidence(file,data);
      check(privateBytes(file,1048576).equals(data),'apply-boundary-conflict');
      return {machine:hub.machine,ref:{from:{run:spec.run,action,slot:'act'},artifact:{name,bytes:data.length,sha256:createHash('sha256').update(data).digest('hex')}}};
    },
  };
}
