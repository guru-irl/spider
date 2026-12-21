import {stoppingOwner} from './deploy-writer-state';
import {failedPause} from './deploy-pause-hold';
import {requireKeepRecoveryJoin} from './deploy-site-manager-recovery';
import {recoverDescendants,type WriterFrame} from './deploy-writer-enrollment';
import {processArguments} from './deploy-trial-children';
import { lstatSync } from 'node:fs';
import { join, isAbsolute } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { inspectIdLock, localBootId } from '@spider/herdr/sessions/id-lock';
import { readAdmission, revokePermits } from './deploy-admission';
import { drainRoster } from './deploy-drain';
import { probeLocalProcess } from './relocate/local';
import { localProcessTree } from './relocate/local-process';
import { observeLegacyFence } from './deploy-legacy-shim';
import { checkLedgerInhibition, inhibitLedger, ledgerRestarterPorts } from './deploy-ledger-restarters';
import { observeLedgerWriters } from './deploy-ledger-writers';
import { journalApplyFenceProviders, journalFenceProviders, refreshStopPermit, type FencePorts } from './deploy-ledger-pause';
import { sources } from './deploy-ledger-managers';
import { shellExclusion, createRestarterControl, type RestarterInventory, type PinnedCoreRoute } from './deploy-inhibit';
import { createHash } from 'node:crypto';
import { artifactPath, canonicalJson, parseSession, strictFleetJson, type Artifact, type Session, type Request, type Site } from './deploy-wire';
import { requireApplyFence, requireApplyUnlatched, requireMigrationMode, type MigrationState, type Pin } from './fleet-migration';
import { privateBytes, publishEvidence, validJob } from './fleet-observe';
import { journalStep, readInputs } from './deploy-action';
import { parsePauseInputs } from './deploy-pause';
import { captureLedgerRoster, ledgerCensus, stoppedTranscript, type CapturedRoster } from './deploy-roster';
import { writerIO, type LedgerEvidence } from './deploy-ledger-writers';
import { ledgerPlatform } from './deploy-ledger-descriptors';
import type { Inventory } from './deploy-ledger-sources';
import type {PreStopScope,PreStopAuthority} from './deploy-stop-types';

const same=(a:unknown,b:unknown)=>canonicalJson(a)===canonicalJson(b);
function requireEvidence(ok:unknown):asserts ok {if (!ok) throw Error('trial-roster-unproven');}
type Owner={session:string;terminalPid:number;terminalBirth:string;executable:string;leaf:string;bytes:number;sha256:string};
type Writers={children?:import('./deploy-ledger-pause').KnownPiChild[];version:number;strictness:string;unknown:number;boot:string;sessions:Owner[];brokers:{session:string;pid:number;birth:string}[]};
function document(site:Site,ref:Pin['ref']) {
  const {from,artifact}=ref;
  const bytes=privateBytes(artifactPath(site,from.run,from.action,from.slot,artifact.name),1048576);
  requireEvidence(bytes.length===artifact.bytes && createHash('sha256').update(bytes).digest('hex')===artifact.sha256);
  const value=strictFleetJson(bytes);
  requireEvidence(bytes.equals(Buffer.from(canonicalJson(value))));
  return value;
}

/** Reconstruct the original pause input binding from the authenticated entry, including during recovery. */
function readRoster(state:MigrationState,site:Site,mode:'trial'|'apply'):{
  recovery:ReturnType<typeof failedPause>;roster:CapturedRoster;owners:Map<string,Owner>;writers:Writers;inputs:ReturnType<typeof parsePauseInputs>;stopped:string[];pause:Request;
} {
  requireMigrationMode(state,mode);
  const {spec}=state, target=site.machine;
  const history=state.targets.find(t=>t.target===target)?.history;
  const stage=history?.find(e=>e.intent.step==='stage' && e.result?.kind==='success');
  const pause=history?.findLast(e=>e.intent.step==='pause');
  requireEvidence(stage && pause && pause.inputsSha256);
  const q:Request={version:1,role:'act',run:spec.run,parent:spec.run,target,step:'pause',verb:'pause',action:pause.intent.action,
    specSha256:state.specSha256,workerSha256:spec.workers[target],revision:pause.revision,ordinal:pause.ordinal,nonce:pause.nonce,
    intentAt:pause.intentAt,inputsSha256:pause.inputsSha256,input:{name:'spec.json',sha256:state.specSha256,bytes:Buffer.byteLength(canonicalJson(spec))}};
  const recovery=failedPause(state,site,q);
  requireEvidence(!pause.result || pause.result.kind==='success' || pause.result.kind==='observe' || recovery);
  const inputs=readInputs(site,q,parsePauseInputs);
  requireEvidence(inputs.pauseAction===q.action && inputs.roster.artifact.name==='roster.json' &&
    [inputs.roster,inputs.writers,inputs.external,inputs.stage].every(ref=>ref.from.action===stage.intent.action && ref.from.slot==='act'));
  if(recovery)requireKeepRecoveryJoin(site,inputs.external,{run:q.run,action:q.action,slot:'act'});
  const roster=document(site,inputs.roster) as CapturedRoster, writers=document(site,inputs.writers) as Writers;
  requireEvidence(roster.strictness==='migration' && same(roster.writers,inputs.writers.artifact) && same(roster.external,inputs.external.artifact) &&
    roster.jobs.every(validJob) && writers.version===1 && writers.strictness==='migration' && writers.unknown===0 && writers.boot);
  const sessions=roster.sessions.map(parseSession), homes=spec.homes.filter(h=>h.machine===target);
  const owners=new Map(writers.sessions.map(o=>[o.session,o]));
  requireEvidence(sessions.length===homes.length && new Set(sessions.map(s=>s.home.sessionId)).size===sessions.length &&
    owners.size===sessions.length && owners.size===writers.sessions.length);
  for (const row of sessions) {
    const o=owners.get(row.home.sessionId);
    requireEvidence(o && homes.some(h=>same(h,row.home)) && row.boot===writers.boot && Number.isSafeInteger(o.terminalPid) &&
      o.terminalPid>0 && o.terminalBirth && isAbsolute(o.executable) && o.leaf && Number.isSafeInteger(o.bytes) && o.bytes>0 && /^[a-f0-9]{64}$/.test(o.sha256));
  }
  const stopped=history!.flatMap(e=>e.intent.step==='stop' && e.intent.session && e.result?.kind==='success'?[e.intent.session]:[]);
  requireEvidence(new Set(stopped).size===stopped.length && stopped.every(id=>owners.has(id)) &&
    (!state.progress.plan || stopped.length===sessions.length));
  return {recovery,roster,owners,writers,inputs,stopped,pause:q};
}
export function readTrialRoster(state:MigrationState,site:Site):ReturnType<typeof readRoster> {return readRoster(state,site,'trial');}
export function readApplyRoster(state:MigrationState,site:Site):ReturnType<typeof readRoster> {return readRoster(state,site,'apply');}
export function readMigrationRoster(state:MigrationState,site:Site):ReturnType<typeof readRoster> {return readRoster(state,site,state.spec.cut.mode);}

/** Exclusions must come from independent enrollment and launch journals, never the process scan. */
export type WriterEnrollment={
  roots:readonly string[];
  pins(state:MigrationState,site:Site,inventory:Inventory|PreStopScope):Promise<LedgerEvidence['pins']>;
};
export type RecoveryWriterOwner={session:string;pid:number;birth:string};
export type RecoveryWriterService={prior:{pid:number;birth:string};current:{pid:number;birth:string}};
export function recoveryWriterPins<T extends LedgerEvidence['pins'][number]>(state:MigrationState,machine:Site['machine'],pins:readonly T[],owners:readonly RecoveryWriterOwner[],
  services:readonly RecoveryWriterService[]=[]):T[] {
  requireMigrationMode(state,state.spec.cut.mode);
  if(state.spec.cut.mode==='apply')requireApplyUnlatched(state);
  requireEvidence(state.events.some(event=>event.kind==='revoke-permits') && state.roots.some(root=>root.intent.target===machine && root.intent.step==='restore') &&
    new Set(owners.map(owner=>owner.session)).size===owners.length && new Set(owners.map(owner=>owner.pid)).size===owners.length);
  const target=state.targets.find(row=>row.target===machine),result=pins.map(pin=>({...pin}));
  requireEvidence(target);
  for(const owner of owners){
    const prior=state.spec.homes.find(home=>home.machine===machine && home.sessionId===owner.session)?.owner;
    requireEvidence(prior);
    const stops=target.history.filter(entry=>entry.intent.step==='stop' && entry.intent.session===owner.session && entry.result?.kind==='success');
    const matches=result.filter(pin=>pin.role==='owner' && pin.pid===prior.pid && pin.birth===prior.birth);
    requireEvidence(stops.length===1 && matches.length===1 && Number.isSafeInteger(owner.pid) && owner.pid>0 &&
      typeof owner.birth==='string' && owner.birth.length>0 && (owner.pid!==prior.pid || owner.birth!==prior.birth) &&
      !result.some(pin=>pin!==matches[0] && pin.pid===owner.pid));
    matches[0].pid=owner.pid;matches[0].birth=owner.birth;
  }
  for(const {prior,current} of services){
    const matches=result.filter(pin=>pin.role==='service' && pin.pid===prior.pid && pin.birth===prior.birth);
    requireEvidence(matches.length===1 && Number.isSafeInteger(current.pid) && current.pid>0 && typeof current.birth==='string' && current.birth.length>0 &&
      (current.pid!==prior.pid || current.birth!==prior.birth) && !result.some(pin=>pin!==matches[0] && pin.pid===current.pid));
    matches[0].pid=current.pid;matches[0].birth=current.birth;
  }
  return result;
}

/** Pinned processes originate in a separate, authenticated enrollment or job record. */
export function journalWriterEnrollment(roots:readonly string[],resolve:(state:MigrationState,site:Site)=>Promise<WriterFrame>,mode:'trial'|'apply'='trial',
  recovery?:{owners:readonly RecoveryWriterOwner[];services:readonly RecoveryWriterService[]} & import('./deploy-legacy-broker').BrokerProof):WriterEnrollment {
  return {roots:[...roots],async pins(state,site,inventory){
    requireMigrationMode(state,mode);
    const frame=await resolve(state,site);
    if (frame.machine!==site.machine || frame.specSha256!==state.specSha256 || frame.revision!==state.revision ||
        !same(frame.authority.snapshot,state.spec.snapshots?.[site.machine]) ||
        ('authority' in inventory && !same(frame.authority,inventory.authority))) throw Error('trial-writer-pins-stale');
    const platform=ledgerPlatform(process.platform);
    const pins:LedgerEvidence['pins']=[];
    const authorized=recovery?await recoverDescendants(site,
      recoveryWriterPins(state,site.machine,frame.pins,recovery.owners,recovery.services),recovery.owners,recovery):frame.pins;
    for (const expected of authorized) {
      requireEvidence(Number.isSafeInteger(expected.pid) && expected.pid>0 && ['owner','broker','service','excluded','child'].includes(expected.role));
      const live=await platform.probe(expected.pid);
      if(!live && expected.role==='owner'){
        const saved=readRoster(state,site,mode);
        const row=saved.roster.sessions.find(s=>s.home.owner?.pid===expected.pid && s.home.owner.birth===expected.birth);
        requireEvidence(row && row.uid===expected.uid && row.boot===expected.boot && stoppingOwner(state,site.machine,row.home.sessionId) &&
          saved.owners.get(row.home.sessionId)?.executable===expected.path);
        continue;
      }
      if(!live)continue; // The census independently requires all live owners, services and children.
      requireEvidence(createHash('sha256').update(canonicalJson(await processArguments(expected.pid))).digest('hex')===expected.argvSha256);
      requireEvidence(live.uid===expected.uid && live.boot===expected.boot && live.birth===expected.birth &&
        live.executable===expected.executable && (!expected.path || live.path===expected.path));
      pins.push({...expected,path:live.path});
    }
    return pins;
  }};
}

/** Capture the strict stage roster separately from compatible readiness. */
async function captureStage(state:MigrationState,site:Site,route:PinnedCoreRoute,at:Pin['ref']['from'],
    enrolled:readonly Session[],basis:PreStopScope,enrollment:WriterEnrollment,mode:'trial'|'apply',legacyTree?:LegacyTree):Promise<{roster:Artifact;writers:Artifact;external:Artifact}> {
  requireMigrationMode(state,mode);
  const {spec}=state, rows=enrolled.map(parseSession), homes=spec.homes.filter(h=>h.machine===site.machine);
  requireEvidence(at.run===spec.run && at.slot==='act' && state.targets.some(t=>t.target===site.machine &&
    t.history.some(e=>e.intent.step==='stage' && e.intent.action===at.action && !e.result)) &&
    rows.length===homes.length && homes.every(h=>rows.some(s=>same(h,s.home) && s.core===route.coreId)));
  const source=sources(site);
  requireEvidence(same(source.route,route));
  const control=createRestarterControl(ledgerRestarterPorts(site,route,source.manager));
  const {strictness,...external}=await control.restarters(site,at,'migration');
  requireEvidence(strictness==='migration');
  const io=writerIO(site,async input=>({pins:await enrollment.pins(state,site,input),residents:rows.flatMap(s=>s.kind==='resident'?
    [{session:s.home.sessionId,machine:site.machine,root:s.cwd,file:s.file}]:[])}),enrollment.roots,basis);
  const id=homes.find(h=>h.role==='controller')?.sessionId??null;
  const roster=await captureLedgerRoster(site,external,at,id,()=>observeLedgerWriters(site,rows,basis,io),legacyTree);
  requireEvidence(roster.sessions.length===rows.length && rows.every(s=>roster.sessions.some(r=>same(r,s))));
  const data=Buffer.from(canonicalJson(roster)), name='roster.json';
  publishEvidence(artifactPath(site,at.run,at.action,at.slot,name),data);
  return {roster:{name,bytes:data.length,sha256:createHash('sha256').update(data).digest('hex')},writers:roster.writers,external};
}
export function captureTrialStage(state:MigrationState,site:Site,route:PinnedCoreRoute,at:Pin['ref']['from'],enrolled:readonly Session[],basis:PreStopScope,enrollment:WriterEnrollment,legacyTree?:LegacyTree):Promise<{roster:Artifact;writers:Artifact;external:Artifact}> {
  return captureStage(state,site,route,at,enrolled,basis,enrollment,'trial',legacyTree);
}
export function captureApplyStage(state:MigrationState,site:Site,route:PinnedCoreRoute,at:Pin['ref']['from'],enrolled:readonly Session[],basis:PreStopScope,enrollment:WriterEnrollment,legacyTree?:LegacyTree):Promise<{roster:Artifact;writers:Artifact;external:Artifact}> {
  requireApplyFence(state);
  return captureStage(state,site,route,at,enrolled,basis,enrollment,'apply',legacyTree);
}

export function trialWriterIO(state:MigrationState,site:Site,enrollment:WriterEnrollment,basis?:PreStopScope,mode:'trial'|'apply'='trial'):ReturnType<typeof writerIO> {
  if (!enrollment?.roots.length || !enrollment.pins) throw Error('trial-writer-enrollment-missing');
  const {roster,writers,owners}=readRoster(state,site,mode);
  const seal=canonicalJson(roster);
  return writerIO(site,async inventory=>{
    const current=readRoster(state,site,mode);
    requireEvidence(canonicalJson(current.roster)===seal && ('authority' in inventory?inventory.former.machine:inventory.sources.machine)===site.machine);
    const pins=structuredClone(await enrollment.pins(state,site,inventory));
    if (!Array.isArray(pins)) throw Error('trial-writer-pins-missing');
    for (const pin of pins) {
      requireEvidence(pin.boot===writers.boot);
      if (pin.role==='owner') {
        const row=roster.sessions.find(s=>s.home.owner?.pid===pin.pid && s.home.owner.birth===pin.birth);
        requireEvidence(row && row.uid===pin.uid && pin.path===owners.get(row.home.sessionId)?.executable);
      } else if (pin.role==='broker') requireEvidence(writers.brokers.some(b=>b.pid===pin.pid && b.birth===pin.birth && owners.has(b.session)));
      else if(pin.role==='child')requireEvidence(pin.child && writers.children?.some(child=>same(child,pin.child)));
      else if (pin.role==='service') requireEvidence(roster.jobs.some(j=>j.active && j.pid===pin.pid && j.birth===pin.birth));
      else requireEvidence(pin.role==='excluded');
    }
    const residents=roster.sessions.flatMap(row=>row.kind==='resident'?[{session:row.home.sessionId,machine:site.machine,root:row.cwd,file:row.file}]:[]);
    return {pins,residents};
  },[...enrollment.roots],basis);
}

type LegacyTree=import('./deploy-site-physical').VerifiedLegacyTree;
type Bound=Awaited<ReturnType<NonNullable<FencePorts['local']>['authorize']>>;
export type SiteFenceIO=Pick<FencePorts,'legacy'> & Pick<Bound,'close'|'journal'|'readback'|'cohort'|'captureLaunch'|'quiesce'> & {
  readLegacyTree?():Promise<LegacyTree|undefined>;
  enrollment:WriterEnrollment;
  basis:PreStopScope;
  legacyRequest:Request;
  /** Reopen the original checkpoint and recheck input, reload and timer exclusion. */
  checkpoint():Promise<Awaited<ReturnType<Bound['close']>>|null>;
  revoke():Promise<void>;
};
export function productionSiteFence(state:MigrationState,site:Site,route:PinnedCoreRoute,io:SiteFenceIO,mode:'trial'|'apply'='trial'):FencePorts {
  const {spec}=state;
  if (!io?.checkpoint || !io.cohort || !io.close || !io.journal || !io.readback || !io.revoke || !io.legacy?.fence || !io.legacyRequest)
    throw Error('trial-fence-bindings-missing');
  function settings(){
    const data=privateBytes(join(site.agentDir,'settings.json'),4*1048576);
    if (createHash('sha256').update(data).digest('hex')!==spec.settings[site.machine]) throw Error('settings-mismatch');
  }
  const saved=readRoster(state,site,mode);
  requireEvidence(!saved.recovery);
  const {pause,roster,owners,inputs,stopped,writers}=saved;
  const permit=state.events.find(e=>e.kind==='permit' && e.pin.machine===site.machine);
  const admission=async()=>{
    settings();
    if (lstatSync(artifactPath(site,spec.run,pause.action,'act','stop-revoked.json'),{throwIfNoEntry:false})) throw Error('trial-permits-revoked');
    const a=await readAdmission(site.root);
    if (a.state!=='valid' || a.mode!=='closed' || a.run!==spec.run || a.generation!==spec.generations[site.machine])
      throw Error('trial-admission-unproven');
    return a;
  };
  return {readInputs,async snapshot(target,rows){
      const fresh={...io.basis,former:await io.basis.reobserve()};
      return observeLedgerWriters(target,rows,fresh,trialWriterIO(state,site,io.enrollment,fresh,mode));
    },inhibit:inhibitLedger,async check(target,prior,journal,core,at){
      const checked=await checkLedgerInhibition(target,prior,journal,core,at);
      if(!checked.ok)return checked;
      const bytes=privateBytes(artifactPath(target,at.run,at.action,at.slot,'inhibited.json'),4096);
      const {inventory}=document(target,prior) as {inventory:RestarterInventory};
      requireEvidence(bytes.equals(Buffer.from(canonicalJson({version:1,run:at.run,generation:spec.generations[target.machine],
        prior:prior.artifact.sha256,...shellExclusion(inventory)}))));
      return {...checked,readbackSha256:createHash('sha256').update(bytes).digest('hex')};
    },legacy:io.legacy,
    async cold(target,at){
      requireEvidence(target.machine===site.machine && at.run===spec.run && permit?.kind==='permit');
      await admission();
      const evidence=document(site,permit.pin.ref) as {journal:Pin['ref'];fence:{generation:number;boot:string}};
      requireEvidence(evidence.fence.generation===spec.generations[site.machine] && evidence.fence.boot===writers.boot &&
        evidence.journal.from.action===pause.action && evidence.journal.from.run===spec.run);
      const from={external:inputs.external.from,writers:inputs.writers.from};
      const reader=trialWriterIO(state,site,io.enrollment,io.basis,mode);
      const census=await ledgerCensus(site,roster,from,at,()=>observeLedgerWriters(site,roster.sessions,io.basis,reader));
      const restarters=await checkLedgerInhibition(site,inputs.external,evidence.journal,route,at);
      await admission();
      return {census,restarters};
    },
    local:{parsePauseInputs,async revoke(){await io.revoke();},async authorize(target,q,value){
      requireEvidence(target.machine===site.machine && target.root===site.root && target.runDir===site.runDir &&
        same(value,inputs) && q.specSha256===state.specSha256 && q.workerSha256===pause.workerSha256 &&
        q.run===spec.run && q.parent===q.run && roster.sessions.every(row=>row.core===route.coreId));
      settings();
      const entry=state.targets.find(t=>t.target===site.machine)?.history.find(e=>e.intent.action===q.action);
      requireEvidence(entry && entry.intent.step===q.step && entry.intent.session===q.session && entry.ordinal===q.ordinal &&
        entry.intentAt===q.intentAt && entry.inputsSha256===q.inputsSha256 && entry.revision===q.revision &&
        (q.role==='observe'?q.nonce!==entry.nonce:q.nonce===entry.nonce));
      if (q.step==='stop') requireEvidence(!entry.result || entry.result.kind==='observe');
      return {legacyTree:await io.readLegacyTree?.(),proof:inputs.proof,roster,owners,route,stopped,children:writers.children??[],authority:io.basis.authority,legacyRequest:io.legacyRequest,
        async close(){
          const closed=await io.close(), a=await admission();
          requireEvidence(closed.generation===a.generation && closed.boot===writers.boot && closed.boot===await localBootId());
          return closed;
        },
        async checkpoint(){await admission();return io.checkpoint();},
        journal:ref=>io.journal(ref),readback:at=>io.readback(at),cohort:()=>io.cohort(),drain:drainRoster,
        async guard(shim){
          const a=await admission();
          if (observeLegacyFence(site,shim.from,shim.artifact)!=='after') throw Error('trial-shim-unproven');
          const checkpoint=await io.checkpoint();
          if (!checkpoint || checkpoint.boot!==writers.boot || checkpoint.boot!==await localBootId() || checkpoint.generation!==a.generation)
            throw Error('trial-checkpoint-unproven');
          return checkpoint;
        },
        async permit(){
          requireEvidence(permit?.kind==='permit' && !state.events.some(e=>e.kind==='revoke-permits'));
          return permit.pin.ref;
        },
        captureLaunch:io.captureLaunch,quiesce:io.quiesce,
        async pinStopped(row){
          const pin=owners.get(row.home.sessionId);
          requireEvidence(pin && roster.sessions.some(saved=>same(saved,row)));
          return stoppedTranscript(row,pin);
        },
        process:{now:Date.now,wait:async ms=>{await delay(ms);},tree:pid=>localProcessTree(pid,{verifyAncestry:true}),probe:probeLocalProcess,
          async released(row){return await inspectIdLock(join(site.root,'herdr'),row.home.sessionId)===null;},
          async permit(row,exited){
            await admission();
            requireEvidence(row.home.sessionId===q.session && !exited.has(row.home.sessionId));
            const lock=await inspectIdLock(join(site.root,'herdr'),row.home.sessionId);
            requireEvidence(lock && lock.identity.pid===row.home.owner?.pid && lock.identity.startIdentity===row.home.owner.birth &&
              lock.bootId===row.boot && lock.pendingOperationId===null && lock.pendingFile===null && lock.pendingCoreId===null);
          },
          async intent(row,work,beforePublish){
            requireEvidence(row.home.sessionId===q.session && q.role==='act' && q.step==='stop');
            await journalStep(site,q,0,createHash('sha256').update(canonicalJson(row)).digest('hex'),work,undefined,beforePublish);
          },
          async signal(pid,signal){
            const owner=roster.sessions.find(row=>row.home.sessionId===q.session)?.home.owner;
            requireEvidence(owner && owner.pid===pid && signal==='SIGTERM');
            await admission();
            const current=await probeLocalProcess(pid);
            requireEvidence(current.kind==='live' && current.pi && current.startIdentity===owner.birth);
            process.kill(pid,'SIGTERM');
          },
        }};
    }}};
}
export async function refreshSitePermit(state:MigrationState,site:Site,route:PinnedCoreRoute,io:SiteFenceIO,pin:Pin,mode:'trial'|'apply'='trial'):Promise<Pin> {
  if(mode==='apply')requireApplyFence(state);
  const ports=productionSiteFence(state,site,route,io,mode);
  return refreshStopPermit(ports,site,readRoster(state,site,mode).pause,pin);
}
export async function revokeSitePermits(state:MigrationState,site:Site,mode:'trial'|'apply'='trial'):Promise<void> {
  requireMigrationMode(state,mode);
  const a=await readAdmission(site.root);
  requireEvidence(a.state==='valid' && a.run===state.spec.run && a.mode==='closed' && a.generation===state.spec.generations[site.machine]);
  const pause=state.targets.find(t=>t.target===site.machine)?.history.findLast(e=>e.intent.step==='pause');
  requireEvidence(pause);
  const file=artifactPath(site,state.spec.run,pause.intent.action,'act','stop-revoked.json');
  const data=Buffer.from(canonicalJson({run:state.spec.run,machine:site.machine,generation:a.generation,specSha256:state.specSha256}));
  if (!lstatSync(file,{throwIfNoEntry:false})) publishEvidence(file,data);
  requireEvidence(privateBytes(file,4096).equals(data));
  await revokePermits(site.root,state.spec.run);
}

export function trialFenceProviders(state:MigrationState,site:Site,route:PinnedCoreRoute,io:SiteFenceIO):ReturnType<typeof journalFenceProviders> {
  return journalFenceProviders(productionSiteFence(state,site,route,io),state.spec.settings[site.machine]);
}
export function applyFenceProviders(state:MigrationState,site:Site,route:PinnedCoreRoute,io:SiteFenceIO,current:()=>Promise<MigrationState>):ReturnType<typeof journalFenceProviders> {
  requireApplyFence(state);
  return journalApplyFenceProviders(state,site,productionSiteFence(state,site,route,io,'apply'),current);
}
