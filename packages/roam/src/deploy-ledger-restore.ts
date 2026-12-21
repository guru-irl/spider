import type { RestoreOperation } from "./deploy-restore-operation";
export type { RestoreOperation } from "./deploy-restore-operation";
import {restorationPermit} from './deploy-ledger-pause';
import {managerTransition} from './deploy-manager-transition';
import {createManagerJobs} from './maintenance-jobs';
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { dirname } from 'node:path';
import { artifactPath, canonicalJson, strictFleetJson, type Request, type Session, type Site } from './deploy-wire';
import { privateBytes, privateDirectory, publishEvidence } from './fleet-observe';
import { applyRestoreSettled, changedTrialSites, requireApplyUnlatched, trialSettled, trialView, type MigrationState, type Pin, type Cut } from './fleet-migration';
import { execute, resolveContinuation } from './deploy-action';
import { withRestoreRecord } from './deploy-ledger-grant';
import { createContinuationVerifier, type AbortProof, type ContinuationPorts } from './deploy-continue';
import { restoreBeforePublication, withRestoreInputs, type RestoreBindings, type RestorePlan } from './deploy-restore';
import type { TrialRestoreBindings } from './deploy-ledger-journal-bindings';
import { createRestarterControl, type PinnedCoreRoute } from './deploy-inhibit';
import { ledgerRestarterPorts, undoLedgerInhibition } from './deploy-ledger-restarters';
import { sources } from './deploy-ledger-managers';
import { readMigrationRoster } from './deploy-ledger-site-evidence';
import { recoveryRoster } from './deploy-recovery-roster';
import { observeProcesses, type ProcessSnapshot } from './deploy-processes';
import { captureLegacyShim,existingLegacyFence,verifyHeldLegacyRecovery,type ShimSnapshot } from './deploy-legacy-shim';
import { parseLaunchEvidence } from './deploy-health';
import { readAdmission, findBoundLaunch } from './deploy-admission';
import { readPause } from './maintenance';
import { localBootId } from '@spider/herdr/sessions/id-lock';

type Machine=Site['machine'];
type Ref=Pin['ref'];
type Root=MigrationState['roots'][number];
const hash=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
const encode=(v:unknown)=>Buffer.from(canonicalJson(v));
function check(ok:unknown,reason='trial-restore-unproven'):asserts ok {if (!ok) throw Error(reason);}
function checked(bytes:Buffer,ref:Ref) {
  check(bytes.length===ref.artifact.bytes && bytes.length<=1048576 && hash(bytes)===ref.artifact.sha256);
  const parsed=strictFleetJson(bytes);
  check(encode(parsed).equals(bytes));
  return parsed;
}
export type RootAttestation={site:Site;action:string;receipt:Ref;data:Buffer;run:string;specSha256:string;cut:Cut;generation:number;expiresAt:number};
/** Read the actual final site observation again, independently of the aggregate receipt. */
export async function attestTrialRoot(args:RootAttestation,read:(pin:Pin)=>Promise<Buffer|null>):ReturnType<TrialRestoreBindings['attest']> {
  const {site,action,receipt,data,run,specSha256,cut,generation,expiresAt}=args, machine=site.machine;
  check(receipt.artifact.name===(cut.mode==='trial'?'trial.json':'apply-restore.json') && receipt.from.run===run && receipt.from.slot==='act');
  const body=checked(data,receipt) as {version:number;cut:Cut;from:Ref['from'];restored:{prior:{machine:Machine;generation:number};observation:Pin}[]};
  check(body.version===1 && canonicalJson(body.cut)===canonicalJson(cut) && canonicalJson(body.from)===canonicalJson(receipt.from));
  const rows=body.restored.filter(r=>r.prior.machine===machine), row=rows[0];
  check(rows.length===1 && row.prior.generation===generation && row.observation.machine===machine);
  const final=row.observation;
  check(final.ref.from.run===run && /^observe-[a-f0-9]{32}$/.test(final.ref.from.slot));
  const bytes=await read(final);
  check(bytes,'trial-attestation-missing');
  const observed=checked(bytes,final.ref) as {machine:Machine;generation:number;run:string;admission:string;triggersRestored:boolean;unknown:number};
  check(observed.machine===machine && observed.generation===generation && observed.run===run && observed.admission==='normal' &&
    observed.triggersRestored===true && observed.unknown===0);
  function publish(slot:string,name:string,value:unknown,producer=action) {
    const file=artifactPath(site,run,producer,slot,name), bytes=encode(value);
    privateDirectory(dirname(dirname(file)));privateDirectory(dirname(file));
    if (!lstatSync(file,{throwIfNoEntry:false})) publishEvidence(file,bytes);
    const actual=privateBytes(file,1048576);
    check(actual.equals(bytes),'trial-attestation-conflict');
    return {from:{run,action:producer,slot},artifact:{name,bytes:actual.length,sha256:hash(actual)}};
  }
  // Retain the exact aggregate bytes. They grant no authority until a later apply
  // supplies the digest selected by the hub's completed trial certificate.
  if(cut.mode==='trial' && site.role==='box'){
    const copy=publish('act','trial.json',body,receipt.from.action);
    check(copy.artifact.sha256===receipt.artifact.sha256 && copy.artifact.bytes===receipt.artifact.bytes);
  }
  const ref=publish('act','restored.json',{run,action,machine,specSha256,generation,receipt,final});
  const independent=await read(final);
  check(independent && independent.equals(bytes) && hash(independent)===final.ref.artifact.sha256,'trial-attestation-missing');
  const observation=publish(`observe-${randomUUID().replaceAll('-','')}`,'restored-read.json',{ref,final,sha256:hash(independent)});
  return {kind:'proof',role:'restored',pin:{machine,ref},observation,expiresAt} as const;
}

function restoring(state:MigrationState,machine:Machine) {
  if (state.spec.cut.mode==='trial') trialView(state); else requireApplyUnlatched(state);
  const root=state.roots.find(r=>r.intent.step==='restore' && r.intent.target===machine);
  const settled=state.spec.cut.mode==='trial' ? trialSettled(state) : applyRestoreSettled(state);
  check(root && settled && changedTrialSites(state).includes(machine) && state.events.some(e=>e.kind==='revoke-permits') &&
    (state.spec.cut.mode==='apply' || !state.progress.plan || !state.pendingInputs.length && state.children.every(c=>c.result?.outcome==='success')) &&
    state.targets.every(t=>t.history.every(e=>!['install','verify'].includes(e.intent.step))));
  return root;
}

export type TrialActorIO=Pick<RestoreBindings,'settle'|'health'|'restart'|'inspectExternal'> & {
  continuation:ContinuationPorts;
  grant(root:Root,q:Request):Promise<{request:Request;plan:Omit<RestorePlan,'release'|'strict'>;pin:AbortProof['pin']}|null>;
  installed(site:Site):Promise<Pick<AbortProof,'boot'|'observed'|'publication'>>;
  observe?(site:Site,rows:readonly Session[]):Promise<ProcessSnapshot>;
};
/** A21 owns admission and delegates the one-use restart to A18 and its abort authorizer. */
export async function executeTrialActor(state:MigrationState,site:Site,route:PinnedCoreRoute,q:Request,io:TrialActorIO):ReturnType<typeof execute> {
  const root=restoring(state,site.machine), {spec}=state;
  check(!root.result && q.run===spec.run && q.target===site.machine && q.specSha256===state.specSha256 &&
    q.workerSha256===root.worker && q.parent===q.run && ['resume','restart','finish'].includes(q.step));
  check(io && io.continuation && [io.grant,io.installed,io.settle,io.health,io.inspectExternal].every(f=>typeof f==='function'),'trial-actor-bindings-missing');
  const grant=await io.grant(root,q);
  check(grant && canonicalJson(grant.request)===canonicalJson(q),'trial-actor-grant-missing');
  const {plan,pin}=grant;
  const saved=readMigrationRoster(state,site);
  const pause=state.targets.find(t=>t.target===site.machine)?.history.find(e=>e.intent.step==='pause' && (e.result?.kind==='success' || saved.recovery));
  check(pause && plan.pause.action===pause.intent.action && plan.pause.nonce===pause.nonce && plan.pause.inputsSha256===pause.inputsSha256 &&
    plan.pause.specSha256===q.specSha256 && plan.generation===root.generation && pin.treeSha256===spec.cut.old[site.machine] &&
    canonicalJson(plan.route)===canonicalJson(route) && plan.sessions.every(s=>s.core===route.coreId));
  check(canonicalJson(saved.pause)===canonicalJson(plan.pause) && canonicalJson(saved.inputs.external)===canonicalJson(plan.external) &&
    canonicalJson(saved.roster.sessions)===canonicalJson(plan.sessions),'trial-actor-roster-drift');
  const capability=saved.inputs.proof;
  const capabilityBytes=privateBytes(artifactPath(site,q.run,capability.from.action,capability.from.slot,capability.artifact.name),1048576);
  const legacy=checked(capabilityBytes,capability) as {version:number;machine:Machine;run:string;cut:string;wrapper:string;shim:Omit<ShimSnapshot,'bytes'>};
  check(capability.artifact.name==='legacy-capability.json' && legacy.version===1 && legacy.machine===site.machine && legacy.run===q.run &&
    legacy.cut===hash(encode(spec.cut)) && legacy.wrapper!==legacy.shim.sha256,'trial-capability-unproven');
  function wrapper() {
    if(saved.recovery){
      const from={run:q.run,action:saved.recovery.shimAction,slot:'act'},journal=existingLegacyFence(site,from,legacy.shim);
      check(journal,'pause-shim-unproven');
      verifyHeldLegacyRecovery(site,from,journal,legacy.shim,saved.recovery.ref);
    } else check(captureLegacyShim(legacy.shim.path).sha256===legacy.wrapper,'trial-wrapper-unproven');
  }
  wrapper();
  const scope=await recoveryRoster(state,site,plan.sessions,io.observe??observeProcesses);
  const affected=scope.stopped.map(s=>s.home.sessionId), release=state.spec.cut.mode==='trial'?'trial':'apply-restore';
  if (q.step==='restart') check(q.session && affected.includes(q.session),'trial-restart-not-stopped');
  return withRestoreRecord(state,async()=>{
    const verdict=await resolveContinuation(site,q,createContinuationVerifier(io.continuation));
    const bindings:RestoreBindings={settle:io.settle,health:io.health,restart:io.restart,inspectExternal:io.inspectExternal,verdict,
      adapters:{
        async restoreJobs(root,rows){
          check(root===site.root && canonicalJson(rows)===canonicalJson(saved.roster.jobs));
          const transition=managerTransition(site,plan.external,plan.journal.from,plan.generation);
          await transition.restore(async()=>{
            const jobs=createManagerJobs(sources(site).manager);
            check((await jobs.restoreJobs(root,rows)).ok,'trial-manager-start');
          });
          return {ok:true};
        },
        async observePause(s,original){
          const a=await readAdmission(s.root), marker=readPause(s.root);
          check(a.state==='valid' && a.mode==='closed' && a.run===q.run && a.generation===root.generation &&
            marker && 'run' in marker && marker.run===q.run && canonicalJson(original)===canonicalJson(saved.pause),'trial-closed-pause-missing');
          if (saved.recovery) {
            const {fence,binding,journal}=saved.recovery;
            check(!affected.length && fence.boot===await localBootId() && fence.generation===a.generation &&
              canonicalJson(journal)===canonicalJson(plan.journal));
            return {state:'closed',journal,binding,run:q.run,generation:a.generation,
              startedAt:fence.startedAt,expiresAt:fence.startedAt+spec.drainBudgetMs};
          }
          const ref=restorationPermit(state,s,original);
          const bytes=privateBytes(artifactPath(s,q.run,original.action,'act',ref.artifact.name),1048576);
          const permit=checked(bytes,ref) as {kind:string;strictness:string;journal:Ref;binding:string;fence:{generation:number;startedAt:number;boot:string}};
          check(ref.artifact.name==='ledger-permit.json' && permit.kind==='permit' && permit.strictness==='migration' &&
            permit.fence.boot===await localBootId() && permit.fence.generation===a.generation && canonicalJson(permit.journal)===canonicalJson(plan.journal));
          return {state:'closed',journal:permit.journal,binding:permit.binding,run:q.run,generation:a.generation,
            startedAt:permit.fence.startedAt,expiresAt:permit.fence.startedAt+spec.drainBudgetMs};
        },
        async restoreExternal(s,prior,from,journal,verified,core,at,strict,terminals,replacements,phase){
          check(strict==='migration' && journal && !replacements && canonicalJson(core)===canonicalJson(route) &&
            canonicalJson(sources(s).route)===canonicalJson(route));
          if (phase==='deferred' && verified && terminals) return undoLedgerInhibition(s,{artifact:prior,from},journal,true,terminals,at);
          check(phase==='services' && !verified);
          const control=createRestarterControl(ledgerRestarterPorts(s,route,sources(s).manager));
          return control.restoreExternal(s,prior,from,journal,false,at,strict,terminals,null,'services');
        },
      },
      async authorize(){return {...plan,request:grant.request,strict:'migration',release:{kind:release,publicationIntent:false}};},
      async abortProof(s,r){
        if (!(await io.settle(s,r)).ok) return null;
        const fresh=await recoveryRoster(state,s,plan.sessions,io.observe??observeProcesses);
        const current=await io.installed(s);
        wrapper();
        if (!current || current.publication!=='not-started' || canonicalJson(current.observed)!==canonicalJson(pin) ||
            canonicalJson(r)!==canonicalJson(grant.request) || canonicalJson(fresh.stopped)!==canonicalJson(scope.stopped)) return null;
        return {...current,pin,request:r,kind:release,generation:root.generation,affected,unaffected:fresh.unchanged.map(row=>row.home)};
      }};
    const result=await withRestoreInputs(bindings,()=>execute(site,q,restoreBeforePublication,verdict));
    if (q.step==='restart') {
      check(q.session,'trial-launch-missing');
      const index=affected.indexOf(q.session), row=scope.stopped[index];
      const bound=findBoundLaunch(site.root,q.run,root.generation,q.session);
      check(row && bound && bound.permit.action===q.action && bound.session===q.session,'trial-launch-binding-missing');
      const launch=parseLaunchEvidence(strictFleetJson(privateBytes(artifactPath(site,q.run,q.action,'act',`launch-${index}.json`),1048576)));
      check(launch.run===q.run && launch.action===q.action && launch.session===q.session && launch.bound.pid===bound.pid &&
        launch.bound.birth===bound.birth && launch.bound.boot===row.boot && launch.cwd===row.cwd && launch.terminal.prior===row.terminal &&
        launch.selection.model===row.model && launch.selection.provider===row.provider && launch.selection.thinking===row.thinking,
        'trial-launch-binding-conflict');
      wrapper();
    }
    return result;
  });
}

export type TrialRestoreIO=Pick<TrialRestoreBindings,'driver'|'roster'> & {
  settle(state:MigrationState,root:Root):Promise<{pending:number;syncRevoked:boolean;launchesRevoked:boolean}>;
  /** The target invokes executeTrialActor for service and session changes and returns the observed evidence. */
  dispatch(state:MigrationState,root:Root,operation:RestoreOperation):Promise<Pin>;
  attest(state:MigrationState,root:Root,receipt:Ref):ReturnType<TrialRestoreBindings['attest']>;
  read(machine:Machine,ref:Ref):Promise<Buffer>;
};
export function productionTrialRestore(io:TrialRestoreIO):TrialRestoreBindings {
  check(io && [io.driver,io.roster,io.settle,io.dispatch,io.attest,io.read].every(f=>typeof f==='function'),'trial-restore-bindings-missing');
  return {driver:(state,parent)=>io.driver(state,parent),roster:state=>io.roster(state),
    async ports(state,parent) {
      check(state.roots.some(r=>r.intent.step==='restore' && r.intent.action===parent && (!state.progress.plan || r.intent.target===state.spec.hub)));
      const dispatch=async(machine:Machine,operation:RestoreOperation)=>{
        const root=restoring(state,machine);
        const pin=await io.dispatch(state,root,operation);
        check(pin && pin.machine===machine && pin.ref.from.run===state.spec.run && /^observe-[a-f0-9]{32}$/.test(pin.ref.from.slot),
          `trial-${operation.step}-evidence-missing`);
        const evidence=checked(await io.read(machine,pin.ref),pin.ref) as {machine:Machine;generation:number;run:string;at?:Ref['from']};
        check(evidence.machine===machine && evidence.generation===root.generation && evidence.run===state.spec.run,'trial-restore-generation-drift');
        if (operation.step==='resume') check(evidence.at?.action===parent && evidence.at.slot==='act','trial-arm-root-mismatch');
        return pin;
      };
      return {
        async settle(d){
          await d.check();
          for (const m of changedTrialSites(state)) {
            const result=await io.settle(state,restoring(state,m));
            check(result && result.pending===0 && result.syncRevoked===true && result.launchesRevoked===true,'trial-settlement-unproven');
          }
          await d.check();
        },
        restore:m=>dispatch(m,{step:'resume'}),restart:(m,row)=>dispatch(m,{step:'restart',row}),
        verify:(m,launches)=>dispatch(m,{step:'verify',launches}),
        async normal(m,proof){await dispatch(m,{step:'finish',proof});},
      };
    },
    async attest(state,root,receipt){
      const machine=root.intent.target;
      check(restoring(state,machine).intent.action===root.intent.action && state.roots.some(r=>r.intent.step==='restore' && r.intent.action===receipt.from.action && (!state.progress.plan || r.intent.target===state.spec.hub)));
      const body=checked(await io.read(state.spec.hub,receipt),receipt) as {restored:{prior:{machine:Machine};observation:Pin}[]};
      const final=body.restored.find(r=>r.prior.machine===machine)?.observation;
      check(final && final.machine===machine,'trial-attestation-missing');
      const proof=await io.attest(state,root,receipt);
      check(proof && proof.expiresAt>=state.lastAt && proof.pin.ref.from.run===state.spec.run && proof.observation.from.run===state.spec.run &&
        proof.pin.machine===machine && proof.role==='restored' && proof.observation.from.action===root.intent.action &&
        /^observe-[a-f0-9]{32}$/.test(proof.observation.from.slot),'trial-attestation-missing');
      const ref=proof.pin.ref;
      const claim=checked(await io.read(machine,ref),ref) as {final:Pin};
      check(canonicalJson(claim)===canonicalJson({run:state.spec.run,action:root.intent.action,machine,specSha256:state.specSha256,
        generation:root.generation,receipt,final}));
      const readback=checked(await io.read(machine,proof.observation),proof.observation);
      check(canonicalJson(readback)===canonicalJson({ref,final:claim.final,sha256:claim.final.ref.artifact.sha256}));
      return proof;
    }};
}
