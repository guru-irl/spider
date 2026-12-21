import { retireStep, type RetireStepInputs } from "./deploy-retirement";
import { childProvider } from './deploy-action';
import { canonicalJson } from './deploy-wire';
import type { Driver, Migration } from './deploy-driver-types';
import type { DbVerb, Provider } from './deploy-wire';
import { prepareLedger, type BackupProof } from './deploy-ledger-prepare';
import { finalSync, withDeliveryPorts, type DeliveryPorts } from './deploy-ledger-delivery';
import { restoreTrial, type RestorePorts } from './deploy-ledger-trial';
import type { DriverEffects } from './fleet-driver-journal';
import { allowApplyStop, applyRestoreSettled, changedTrialSites, requireApplyUnlatched, trialView, type MigrationPorts, type MigrationState } from './fleet-migration';
import { replayTrial, allowTrialChild, allowTrialStop } from './deploy-migration-record';
import { checkStopSet, type StopDriver } from './deploy-ledger-pause';
import type { Session } from './deploy-wire';
import type { PrepareBindings, Pin, PrepareVerb, PlanScope } from './deploy-ledger-prepare';
import type { MachineId } from '@spider/db-core/roam/types';

export type JournalPreparationPorts = Omit<PrepareBindings,'cold'|'preCold'|'retire'|'input'|'transfer'|'pinBackups'|'observePins'> & {
  retirement?(machine:MachineId):Promise<RetireStepInputs>;
  /** Build a canonical document from authenticated, target-local references only. */
  inputDocument(d:Driver,target:MachineId,verb:PrepareVerb,sample:number,refs:readonly Pin[],scope?:PlanScope):Promise<unknown>;
  /** Independently inspect every backup and its journaled set publication and readback. */
  verifyPins(d:Driver,generation:'A'|'B',candidates:readonly Pin[],publication:Pin,observation:Pin):Promise<void>;
};

/** No fallback manufactures a producer: every side effect goes through the v3 journal. */
export function bindJournalPreparation(d:Driver,ports:JournalPreparationPorts):PrepareBindings & {preCold:PrepareBindings['cold']} {
  const {inputDocument,verifyPins,retirement,...rest}=ports, hub=d.run.spec.hub;
  return {...rest,
    preCold:machine=>d.cold(machine),
    cold:machine=>d.cold(machine),
    async retire(machine) {
      if (!retirement) throw Error('retirement-inputs-unavailable');
      await retireStep(machine,d,await retirement(machine));
    },
    async input(target,verb,sample,refs,scope) {
      const seal=canonicalJson({refs,scope:scope??null});
      let document:unknown;
      if(verb==='db:inventory' && sample===1 || verb==='db:backup-b'){
        const source=refs.at(-1);
        if(!source || source.machine!==hub || source.ref.artifact.name!=='delivery.json' ||
          !/^observe-[a-f0-9]{32}$/.test(source.ref.from.slot) || refs.length!==(verb==='db:inventory'?1:3) ||
          refs.slice(0,-1).some(p=>p.machine!==target))throw Error('trial-delivery-origin');
        // journal.copy reuses the first transfer for backup B and on resume.
        const delivery=target===hub?source.ref:await d.transfer(hub,target,source.ref);
        document=verb==='db:inventory'?{version:1,verb,pass:'after',delivery}:
          {version:1,verb,inventory:refs[0].ref,previous:refs[1].ref,delivery};
      }else document=await inputDocument(d,target,verb,sample,refs,scope);
      if (canonicalJson({refs,scope:scope??null})!==seal) throw Error('evidence-conflict');
      return d.inputs(target,verb,document);
    },
    async transfer(source,target) {return {machine:target,ref:await d.transfer(source.machine,target,source.ref)};},
    async pinBackups(generation,candidates) {
      const seal=canonicalJson(candidates);
      if (candidates.length!==d.sites.length || new Set(candidates.map(p=>p.machine)).size!==d.sites.length ||
          d.sites.some(machine=>!candidates.some(p=>p.machine===machine))) throw Error('evidence-conflict');
      const local: {machine:MachineId;ref:Pin['ref']}[]=[];
      for (const candidate of candidates) local.push({machine:candidate.machine,ref:candidate.machine===hub ? candidate.ref : await d.transfer(candidate.machine,hub,candidate.ref)});
      if (canonicalJson(candidates)!==seal) throw Error('evidence-conflict');
      const verb=generation==='A'?'pin:backup-a':'pin:backup-b';
      const input=await d.inputs(hub,verb,{version:1,generation,backups:local});
      return {machine:hub,ref:await d.hubAct(verb,input)};
    },
    async observePins(generation,candidates,publication) {
      const seal=canonicalJson({candidates,publication});
      const observation={machine:hub,ref:await d.observe(hub,publication.ref)};
      await verifyPins(d,generation,candidates,publication,observation);
      if (canonicalJson({candidates,publication})!==seal) throw Error('evidence-conflict');
      return observation;
    },
  };
}

export type TrialPolicyBindings = {
  stopDriver(state:MigrationState):Promise<StopDriver>;
  authorizePin(state:MigrationState,action:string,at:number):Promise<boolean>;
  authorize(state:MigrationState,event:Parameters<MigrationPorts['beforeIntent']>[1],at:number):Promise<boolean>;
};

/** A prior observation never replaces the fresh checks at the intent lock. */
export function bindTrialPolicy(base:Omit<MigrationPorts,'beforeIntent'>,p:TrialPolicyBindings):MigrationPorts {
  return {...base,async beforeIntent(state,event,at) {
    if (state.spec.cut.mode!=='trial') return false;
    try {
      const view=trialView(state), trial=replayTrial(view.trial.cut,view.trial.events);
      if (event.kind==='intent' && event.step==='stop') {
        if (!event.session) return false;
        const driver=await p.stopDriver(state);
        await checkStopSet(driver,trial.permits);
        try {
          allowTrialStop(trial,view,at,event.target,event.session);
          if (await p.authorize(state,event,at)===true) return true;
        } catch { /* Revoke the entire set before refusing the intent. */ }
        await driver.stopSet!.revoke();
        return false;
      }
      if (event.kind==='child') {
        const child=state.planned.find(row=>row.action===event.action);
        if (!child) return false;
        if (child.verb==='pin:backup-a' || child.verb==='pin:backup-b') {
          if (!await p.authorizePin(state,child.action,at)) return false;
        } else {
          const projected=view.trial.planned.find(row=>row.parent===child.parent && row.target===child.target && row.ordinal===child.ordinal);
          if (!projected) return false;
          allowTrialChild(trial,view,at,projected);
        }
      }
      return await p.authorize(state,event,at)===true;
    } catch {return false;}
  }};
}

/** Wrap the apply owner’s existing policy; conversion and approvals remain its responsibility. */
export function bindApplyStopPolicy(base:MigrationPorts,p:TrialPolicyBindings):MigrationPorts {
  return {...base,async beforeIntent(state,event,at){
    if(state.spec.cut.mode!=='apply')return base.beforeIntent(state,event,at);
    if(event.kind==='intent' && event.step==='stop'){
      if(!event.session)return false;
      try {
        const driver=await p.stopDriver(state),permits=state.events.flatMap(e=>e.kind==='permit'?[e.pin]:[]);
        await checkStopSet(driver,permits);
        try {
          allowApplyStop(state,event.target,event.session,at);
          if(await p.authorize(state,event,at)===true)return true;
        } catch { /* Revoke before refusing a stale grant. */ }
        await driver.stopSet!.revoke();
      } catch {return false;}
      return false;
    }
    if(event.kind==='begin' && event.step==='restore'){
      try {requireApplyUnlatched(state);return await p.authorize(state,event,at)===true;} catch {return false;}
    }
    return base.beforeIntent(state,event,at);
  }};
}

export type TrialRestoreBindings = {
  driver: (state:Parameters<DriverEffects['restore']>[0],parent:string)=>Promise<Driver>;
  roster: (state:Parameters<DriverEffects['restore']>[0])=>Promise<readonly Session[]>;
  ports: (state:Parameters<DriverEffects['restore']>[0],parent:string)=>Promise<RestorePorts>;
  attest: (state:Parameters<DriverEffects['restore']>[0],root:Parameters<DriverEffects['restore']>[0]['roots'][number],receipt:Pin['ref'])=>Promise<Awaited<ReturnType<DriverEffects['plan']>>>;
};

/** A verified trial receipt precedes each independently authenticated site proof. */
export function bindTrialRestore(p:TrialRestoreBindings):DriverEffects['restore'] {
  return async (state,plan,parent)=>{
    if (state.spec.cut.mode==='apply') {
      requireApplyUnlatched(state);
      if (!applyRestoreSettled(state) || !state.events.some(e=>e.kind==='revoke-permits')) throw Error('not-authorized');
    }
    if (canonicalJson(state.progress.plan)!==canonicalJson(plan) ||
        !state.roots.some(root=>root.intent.action===parent && root.intent.step==='restore' && (!plan || root.intent.target===state.spec.hub))) throw Error('not-authorized');
    const roots=state.roots.filter(root=>root.intent.step==='restore');
    const affected=plan && state.spec.cut.mode==='trial'?state.spec.machines:changedTrialSites(state);
    if (!affected.length || roots.length!==affected.length || affected.some(machine=>roots.filter(root=>root.intent.target===machine).length!==1)) throw Error('evidence-conflict');
    const [driver,roster,bindings]=await Promise.all([p.driver(state,parent),p.roster(state),p.ports(state,parent)]);
    if (driver.run.specSha256!==state.specSha256 || canonicalJson(driver.cut)!==canonicalJson(state.spec.cut)) throw Error('evidence-conflict');
    const receipt=await restoreTrial(driver,plan?.ref??null,roster,bindings), proofs=[];
    for (const root of roots.filter(root=>!root.result && !state.proofs.some(proof=>proof.kind==='restored' && proof.pin.ref.from.action===root.intent.action))) {
      const proof=await p.attest(state,root,receipt);
      if (proof.role!=='restored' || proof.pin.machine!==root.intent.target || proof.pin.ref.from.action!==root.intent.action || proof.pin.ref.from.slot!=='act')
        throw Error('evidence-conflict');
      proofs.push(proof);
    }
    return proofs;
  };
}

export type JournalTrialPorts = {
  legacy: Pick<Migration,'preflight'|'fence'|'restoreShim'>;
  providers: ReadonlyMap<DbVerb,Provider>;
  preparation: Omit<JournalPreparationPorts,'delivery'>;
  delivery: Omit<DeliveryPorts,'publish'>;
};

/** A28 owns the root and restoration; this plugin only executes the first plan. */
export function bindJournalTrial(ports:JournalTrialPorts):Migration {return preparationPlugin(ports,'trial');}
export function preparationPlugin(ports:JournalTrialPorts,mode:'apply'|'trial'):Migration {
  const required:readonly DbVerb[]=['db:settle','db:list','db:inventory','db:backup-a','db:sync','db:streams','db:backup-b','db:collect','db:plan'];
  if (!ports || !ports.legacy || required.some(verb=>typeof ports.providers.get(verb)?.act!=='function' || typeof ports.providers.get(verb)?.observe!=='function'))
    throw Error('trial-bindings-unavailable');
  const providers=new Map<DbVerb,Provider>(required.map(verb=>[verb,childProvider(ports.providers.get(verb)!)]));
  const retirement=ports.providers.get('catalog:retire');
  if (ports.preparation.retirement) {
    if (!retirement?.act || !retirement.observe) throw Error('retirement-provider-unavailable');
    providers.set('catalog:retire',retirement);
  }
  return {...ports.legacy,id:'ledger-v15',providers,
    async prepare(d) {
      if (d.cut.mode!==mode) throw Error('migration-mode-mismatch');
      const bindings=bindJournalPreparation(d,{...ports.preparation,
        async delivery(driver,backups:readonly BackupProof[]) {
          if (driver.run.specSha256!==d.run.specSha256 || canonicalJson(driver.cut)!==canonicalJson(d.cut) || canonicalJson(driver.sites)!==canonicalJson(d.sites) ||
              backups.length!==d.sites.length || backups.some(row=>canonicalJson(row.publication)!==canonicalJson(backups[0].publication)))
            throw Error('evidence-conflict');
          const deliveryDriver={...driver,async effect(target:MachineId,verb:DbVerb,input:Pin['ref'],sample=0) {
            if (verb!=='db:sync' && verb!=='db:streams') throw Error('not-authorized');
            const document=verb==='db:sync'?{version:1,verb,index:input}:{version:1,verb,inventory:input};
            await d.inputs(target,verb,document);
            return driver.effect(target,verb,input,sample);
          }};
          const ref=await withDeliveryPorts({...ports.delivery,
            publish:(_,proof)=>d.observe(d.run.spec.hub,proof.sync.ref,proof),
          },()=>finalSync(deliveryDriver,backups[0].publication.ref));
          return {machine:d.run.spec.hub,ref};
        }});
      return prepareLedger(d,bindings);
    },
    async convert(){throw Error('trial-only');},async ready(){throw Error('trial-only');},
  };
}
