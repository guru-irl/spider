import {validReplay,type SpentReceipt} from './deploy-terminal-record';
import {validHelpers} from './deploy-sync-helpers';
import { applyRestoreSettled, changedTrialSites, recoveryEffects, requireApplyUnlatched, type MigrationState, type RecoveryEffect } from './fleet-migration';
import type { At, Pin, Cut, Driver } from './deploy-migration';
import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { MachineId } from '@spider/db-core/roam/types';
import type { InhibitionJournal as Ref } from './deploy-inhibit';
import type { Approval } from './deploy-release';
import { artifactPath, canonicalJson, parseSession, strictFleetJson, type Artifact, type Session, type Site } from './deploy-wire';
import { privateBytes, privateDirectory, publishEvidence } from './fleet-observe';
import type { Digest } from './fleet-record';
import { isMachineId } from './machine-id';
import { isSessionId } from './session-id';
import { parseCutContext, parseScopeDocument, type RetainedCut, type TrialEvidence } from './deploy-cut-approval';

export type RestorePorts = {
  // Settle and revoke under the driver lock. Unknown actions must not return.
  settle(d:Driver):Promise<void>;
  // Arm only the pinned wrapper. Return the saved scope and any settled launches.
  restore(site:MachineId):Promise<Pin>;
  restart(site:MachineId,row:Session):Promise<Pin>;
  // Finish under exclusion, then sample independently after all triggers return.
  verify(site:MachineId,launches:readonly Pin[]):Promise<Pin>;
  normal(site:MachineId,proof:Pin):Promise<void>;
};

type WrapperPin = {wrapper:Ref; wrapperSha256:Digest; originalShimSha256:Digest};
type BoundLegacyLaunch = {replay:SpentReceipt;launch:Ref; binding:Ref; run:string; generation:number; session:string; pid:number; birth:string; boot:string; wrapperSha256:Digest};
type SelectionReadback = {run:string; session:string; pid:number; birth:string; boot:string; file:string; leaf:string; provider:string;
  model:string; thinking:Session['thinking']; loadedBuild:string; wrapperSha256:Digest};
type Transcript = {leaf:string; bytes:number; sha256:Digest};
type Saved = {saved:Session; transcript:Transcript; stopped:boolean; recovered:Pin|null};
type Baseline = {run:string; machine:MachineId; generation:number; cut:Digest; build:Digest; install:false; firstApply:null;
  syncRevoked:true; launchesRevoked:true; delivery:Digest|null; unknown:0};
type Service = {label:string; active:boolean; definitionSha256:Digest};
type Arm = Baseline & {approval:Approval; core:string; at:At; plan:Pin|null; shim:{mode:number;sha256:Digest};
  capability:Ref; journal:Ref; completed:Pin|null; clean:boolean; armed:Digest;
  services:Service[]; admission:'roster'; owners:Saved[]} & ({permit:Ref;wrapper:WrapperPin}|{pauseHold:Ref;shimRecovery:Ref});
type Broker = {pid:number; birth:string; boot:string; build:Digest; clients:string[]};
type SiteState = {arm:Pin; prior:Arm; launches:Pin[]; bindings:BoundLegacyLaunch[]; owners:{owner:Session;transcript:Transcript}[]};
const limit = 1024 * 1024;
const encode = (v:unknown) => Buffer.from(canonicalJson(v));
const hash = (bytes:Buffer) => createHash('sha256').update(bytes).digest('hex');
const digest = (v:unknown) => typeof v==='string' && /^[0-9a-f]{64}$/.test(v);
const text = (v:unknown) => typeof v==='string' && v.length>0 && v.length<=4096;
const uint = (v:number) => Number.isSafeInteger(v) && v>=0;
function check(ok:unknown):asserts ok { if (!ok) throw Error('trial-evidence-invalid'); }
function equal(a:unknown,b:unknown) { check(canonicalJson(a)===canonicalJson(b)); }
function keys(v:object,fields:string) { equal(Object.keys(v).sort(),fields.split(' ').sort()); }
function parse(data:Buffer):unknown {
  check(data.length<=limit);
  const value = strictFleetJson(data);
  check(data.equals(encode(value)));
  return value;
}
function location(at:At,run:string) {
  keys(at,'run action slot');
  check(isMachineId(run) && at.run===run && digest(at.action) && (at.slot==='act'||/^observe-[0-9a-f]{32}$/.test(at.slot)));
}
function reference(ref:Ref,run:string) {
  keys(ref,'from artifact'); location(ref.from,run);
  const a = ref.artifact;
  keys(a,'name bytes sha256');
  check(/^[a-z0-9-]{1,32}(\.[a-z0-9]{1,8})?$/.test(a.name) && digest(a.sha256) && uint(a.bytes) && a.bytes>0 && a.bytes<=limit);
}
function producer(pin:Pin,machine:string,run:string) {
  keys(pin,'machine ref'); check(pin.machine===machine); reference(pin.ref,run);
}
async function read(d:Driver,machine:string,pin:Pin) {
  producer(pin,machine,d.run.spec.run);
  check(pin.ref.from.slot.startsWith('observe-'));
  const a = pin.ref.artifact, data = await d.read(machine,pin.ref);
  check(data.length===a.bytes && hash(data)===a.sha256);
  return parse(data);
}
function approved(a:Approval,c:Cut) {
  keys(c,'id mode attempt approval scope release old helper helperManifestSha256 policy window environment');
  keys(c.window,'start end');
  check(c.id==='ledger-v15' && ['live','isolated'].includes(c.environment) && uint(c.window.start) && uint(c.window.end) && c.window.end>c.window.start);
  check(validHelpers(c.helper,Object.keys(c.old)) && [c.scope,c.release,c.policy,c.helperManifestSha256,...Object.values(c.old)].every(digest));
  keys(a,'version attempt archiveSha256 manifestSha256 platformsSha256 hub peers controller');
  check(a.version===1 && isMachineId(a.attempt) && a.attempt===c.attempt && hash(encode(a))===c.approval);
  check([a.archiveSha256,a.manifestSha256,a.platformsSha256].every(digest) && isSessionId(a.controller));
  for (const p of a.peers) { keys(p,'uuid core'); check(text(p.core)); }
  const cohort = [a.hub,...a.peers.map(p=>p.uuid)];
  check(cohort.every(isMachineId) && (c.environment!=='live'||cohort.length===8));
  equal(cohort.sort(),Object.keys(c.old).sort());
}
function baseline(c:Cut,run:string,machine:string,generation:number,delivery:Digest|null):Baseline {
  check(uint(generation) && (delivery===null || digest(delivery)));
  return {run,machine,generation,cut:hash(encode(c)),build:c.old[machine],install:false,firstApply:null,
    syncRevoked:true,launchesRevoked:true,delivery,unknown:0};
}
function validateArm(value:unknown,c:Cut,run:string,machine:string,rows:readonly Session[],plan:Ref|null):Arm {
  const arm = value as Arm;
  const {generation,delivery,approval,core,at,shim,services,owners,capability,journal,completed} = arm;
  const pause='permit' in arm?{permit:arm.permit,wrapper:arm.wrapper}:{pauseHold:arm.pauseHold,shimRecovery:arm.shimRecovery};
  if ('pauseHold' in arm) check(plan===null && delivery===null && arm.pauseHold.artifact.name==='pause-hold.json' &&
    arm.pauseHold.from.slot==='act' && arm.pauseHold.from.action===journal.from.action && owners.every(o=>!o.stopped && !o.recovered));
  approved(approval,c); location(at,run); check(at.slot==='act');
  check(text(core) && (machine===approval.hub || approval.peers.some(p=>p.uuid===machine && p.core===core)));
  equal(arm,{...baseline(c,run,machine,generation,delivery),approval,core,at,shim,services,owners,admission:'roster',plan:arm.plan,
    clean:plan!==null,armed:'permit' in arm?arm.wrapper.wrapperSha256:shim.sha256,capability,journal,...pause,completed});
  for (const ref of [capability,journal,'permit' in arm?arm.permit:arm.pauseHold,'permit' in arm?arm.wrapper.wrapper:arm.shimRecovery]) reference(ref,run);
  if (completed!==null) producer(completed,machine,run);
  if('permit' in arm)equal(arm.wrapper,{wrapper:arm.wrapper.wrapper,wrapperSha256:arm.wrapper.wrapper.artifact.sha256,originalShimSha256:shim.sha256});
  else check(arm.shimRecovery.artifact.name==='shim-recovered.json' && arm.shimRecovery.from.slot==='act');
  if (plan) {
    check(arm.plan && digest(delivery)); producer(arm.plan,approval.hub,run); equal(arm.plan.ref,plan);
  } else check(arm.plan===null);
  keys(shim,'mode sha256');
  check(uint(shim.mode) && shim.mode<=0o7777 && digest(shim.sha256) && ('pauseHold' in arm || arm.wrapper.wrapperSha256!==shim.sha256));
  check(Array.isArray(services) && new Set(services.map(s=>s.label)).size===services.length);
  for (const s of services) {
    keys(s,'label active definitionSha256'); check(text(s.label) && typeof s.active==='boolean' && digest(s.definitionSha256));
  }
  equal(owners.map(o=>o.saved),rows);
  for (const o of owners) {
    keys(o,'saved transcript stopped recovered'); keys(o.transcript,'leaf bytes sha256');
    check(text(o.transcript.leaf) && uint(o.transcript.bytes) && digest(o.transcript.sha256));
    check(typeof o.stopped==='boolean' && (!plan||o.stopped) && (o.stopped||o.recovered===null));
    if (o.recovered!==null) producer(o.recovered,machine,run);
  }
  return arm;
}

// The authenticated receipt binds the replay digest, never the original argv or environment.
function launchEvidence(owner:Session,bound:BoundLegacyLaunch,prior:Arm,row:Saved,c:Cut) {
  check('wrapper' in prior);
  const {run,machine,generation,delivery,wrapper} = prior;
  const {saved,transcript} = row;
  parseSession(owner);
  equal(owner,{...saved,terminal:owner.terminal,createdAt:owner.createdAt,home:{...saved.home,owner:owner.home.owner}});
  const identity = owner.home.owner;
  check(identity && (identity.pid!==saved.home.owner?.pid || identity.birth!==saved.home.owner.birth));
  const {file,provider,model,thinking,boot} = saved;
  const common = {run,session:saved.home.sessionId,...identity,boot,wrapperSha256:wrapper.wrapperSha256};
  reference(bound.launch,run); reference(bound.binding,run);
  check(bound.launch.from.slot==='act' && bound.launch.artifact.sha256!==bound.binding.artifact.sha256);
  check(bound.launch.from.action===bound.binding.from.action && /^launch-[0-9]+\.json$/.test(bound.launch.artifact.name));
  check(validReplay(bound.replay) && bound.replay.address===owner.terminal && bound.replay.created_ms===owner.createdAt);
  equal(bound,{...common,generation,launch:bound.launch,binding:bound.binding,replay:bound.replay});
  check(saved.home.build);
  const selection:SelectionReadback = {...common,file,leaf:transcript.leaf,provider,model,thinking,loadedBuild:saved.home.build};
  return {...baseline(c,run,machine,generation,delivery),owner,transcript,beforeLoad:true,summary:'read-only',
    originalSha256:bound.replay.originalSha256,
    bound,selection};
}

type AdmissionRecovery = {closed:Ref;receipt:Ref};
type Sample = SiteState & {brokers:Broker[];admissionRecovery?:AdmissionRecovery};
function checkBrokers(state:Sample) {
  const {brokers,prior,owners} = state;
  const clients:string[] = [];
  check(Array.isArray(brokers) && brokers.length<=owners.length);
  const pids = new Set(owners.map(o=>o.owner.home.owner?.pid));
  for (const b of brokers) {
    keys(b,'pid birth boot build clients');
    check(uint(b.pid) && b.pid>0 && !pids.has(b.pid) && text(b.birth) && b.boot===owners[0].owner.boot);
    check(b.build===prior.build && Array.isArray(b.clients) && b.clients.length>0);
    pids.add(b.pid);
    clients.push(...b.clients);
  }
  equal(clients.sort(),owners.map(o=>o.owner.home.sessionId).sort());
}
function verified(c:Cut,state:Sample,final:boolean) {
  const {prior,launches,owners} = state;
  const {machine,run,generation,delivery,services,shim} = prior;
  return {...baseline(c,run,machine,generation,delivery),services,shim,launches,owners,
    brokers:state.brokers,admission:final?'normal':'roster',triggersRestored:final,
    ...(final && 'pauseHold' in prior?{admissionRecovery:state.admissionRecovery}:{})};
}
async function verify(d:Driver,p:RestorePorts,state:SiteState,final:boolean) {
  const {prior,launches} = state;
  await d.check();
  const pin = !final && prior.completed ? prior.completed : await p.verify(prior.machine,launches);
  const data = await read(d,prior.machine,pin);
  const {brokers,admissionRecovery} = data as {brokers:Broker[];admissionRecovery?:AdmissionRecovery};
  const sample = {...state,brokers,...(admissionRecovery?{admissionRecovery}:{})};
  checkBrokers(sample);
  if(final && 'pauseHold' in prior){
    check(admissionRecovery);
    keys(admissionRecovery,'closed receipt');
    const {closed,receipt}=admissionRecovery;
    for(const ref of [closed,receipt])reference(ref,prior.run);
    check(closed.from.slot==='act' && closed.artifact.name==='closed-pause.json' && receipt.from.slot==='act' && receipt.artifact.name==='admission-restored.json');
    const load=async(ref:Ref)=>{const bytes=await d.read(prior.machine,ref);check(bytes.length===ref.artifact.bytes && hash(bytes)===ref.artifact.sha256);return parse(bytes);};
    const row=await load(closed) as {version:number;request:{action:string;run:string;target:string;step:string};pause:{action:string;run:string;target:string;step:string};
      observation:{run:string;generation:number;journal:Ref;state:string}};
    check(row.version===1 && row.request.action===closed.from.action && row.request.run===prior.run && row.request.target===prior.machine && row.request.step==='resume' &&
      row.pause.action===prior.pauseHold.from.action && row.pause.run===prior.run && row.pause.target===prior.machine && row.pause.step==='pause' &&
      row.observation.run===prior.run && row.observation.generation===prior.generation && ['closed','drained'].includes(row.observation.state));
    equal(row.observation.journal,prior.journal);
    equal(await load(receipt),{version:1,run:prior.run,machine:prior.machine,generation:prior.generation,mode:'normal',
      previous:closed.artifact.sha256,journal:prior.journal.artifact.sha256});
  }
  equal(data,verified(d.cut,sample,final));
  return {pin,brokers,admissionRecovery};
}

type Restored = Sample & {finish:Pin; observation:Pin};
type Receipt = {version:1; cut:Cut; from:At; plan:Ref|null; restored:Restored[];retirement?:'not-reversed';recovery?:{outcome:'trial-restored'|'apply-restored';effects:RecoveryEffect[]}};
const name = 'trial.json';

function hubSite(root:string,machine:MachineId):Site {
  const runDir = join(root,'roam/deploy/runs');
  for (const path of [root,join(root,'roam'),join(root,'roam/deploy'),runDir]) {
    const s = lstatSync(path);
    check(s.isDirectory() && realpathSync(path)===path && (s.mode&0o7777)===0o700 && s.uid===process.getuid?.());
  }
  return {root,machine,role:'hub',agentDir:root,runDir};
}
function terminal(site:Site,at:At,artifact=name) { return artifactPath(site,at.run,at.action,at.slot,artifact); }
function publish(d:Driver,result:Receipt):Ref {
  const {directory,spec} = d.run;
  const site = hubSite(join(directory,'../../../..'),spec.hub);
  check(directory===join(site.runDir,spec.run));
  const artifact=result.cut.mode==='trial'?name:'apply-restore.json';
  const file = terminal(site,result.from,artifact), data = encode(result);
  check(data.length<=limit);
  privateDirectory(dirname(dirname(file)));
  privateDirectory(dirname(file));
  if (!lstatSync(file,{throwIfNoEntry:false})) publishEvidence(file,data);
  const stored = privateBytes(terminal(site,result.from,artifact),limit);
  if (!stored.equals(data)) {
    // Recovery can add settled references and fresh observation nonces, not
    // change a single owner, service, launch, generation or plan.
    check(result.restored.every(s=>s.prior.completed));
    const prior = parse(stored) as Receipt;
    if (result.recovery) equal(prior.recovery,result.recovery);
    else validateReceipt(prior,result.restored[0].prior.approval);
    equal(stable(prior),stable(result));
  }
  return {artifact:{name:artifact,bytes:stored.length,sha256:hash(stored)},from:result.from};
}
function validateRoster(rows:readonly Session[],cut:Cut,hub:string,absent=false) {
  check(new Set(rows.map(r=>r.home.sessionId)).size===rows.length);
  for (const r of rows) {
    parseSession(r);
    check(Object.hasOwn(cut.old,r.home.machine) && text(r.home.build));
  }
  const controllers = rows.filter(r=>r.home.role==='controller');
  if (absent) {check(!controllers.length);return null;}
  check(controllers.length===1 && controllers[0].home.machine===hub);
  return controllers[0].home.sessionId;
}
function distinct(rows:readonly Session[]) {
  check(new Set(rows.map(r=>r.home.sessionId)).size===rows.length);
  check(new Set(rows.map(r=>canonicalJson([r.core,r.terminal]))).size===rows.length);
  check(new Set(rows.map(r=>canonicalJson([r.boot,r.home.owner?.pid]))).size===rows.length);
}

export async function restoreTrial(d:Driver,plan:Ref|null,roster:readonly Session[],p:RestorePorts):Promise<Ref> {
  const {cut,sites} = d;
  check((cut.mode==='trial' || cut.mode==='apply') && cut.id==='ledger-v15');
  if (cut.mode==='apply') {
    const state=d.run as MigrationState;
    requireApplyUnlatched(state);
    check(applyRestoreSettled(state) && state.events.some(e=>e.kind==='revoke-permits') && canonicalJson(state.spec.cut)===canonicalJson(cut));
  }
  await p.settle(d);
  const {spec,targets} = d.run;
  const {run,hub} = spec;
  const recovering=spec.version===3 && 'children' in d.run && (plan===null || cut.mode==='apply');
  const affected=recovering?changedTrialSites(d.run as MigrationState):spec.machines;
  check(isMachineId(run) && spec.releaseSha256===cut.release && sites.length>0 && spec.machines.includes(hub));
  check(cut.environment==='isolated'||(cut.environment==='live' && spec.machines.length===8));
  equal([...spec.machines].sort(),Object.keys(cut.old).sort());
  equal([...affected].sort(),[...sites].sort());
  equal(targets.map(t=>t.target).sort(),[...spec.machines].sort());
  for (const t of targets) for (const e of t.history) {
    check(!['install','seal','convert','db:apply'].includes(e.intent.step) && e.result && e.result.kind!=='observe' &&
      (e.result.kind!=='hold' || recovering && ['busy','explicit-failure'].includes(e.result.reason)));
  }
  const controller = validateRoster(roster,cut,hub,!sites.includes(hub));
  equal(roster.map(r=>r.home),spec.homes.filter(h=>sites.includes(h.machine)));
  const states:SiteState[] = [];
  for (const machine of sites) {
    await d.check();
    const rows = roster.filter(r=>r.home.machine===machine);
    const arm = await p.restore(machine);
    const prior = validateArm(await read(d,machine,arm),cut,run,machine,rows,plan);
    if ('pauseHold' in prior) {
      const last=targets.find(t=>t.target===machine)?.history.at(-1);
      check(recovering && last?.intent.step==='pause' && last.intent.action===prior.pauseHold.from.action &&
        last.result?.kind==='failed' && last.result.reason==='explicit-failure' && !targets.some(t=>t.history.some(e=>e.intent.step==='stop')));
      const hold=await d.read(machine,prior.pauseHold);
      check(hold.length===prior.pauseHold.artifact.bytes && hash(hold)===prior.pauseHold.artifact.sha256);
      equal((parse(hold) as {journal:Ref}).journal,prior.journal);
      const data=await d.read(machine,prior.shimRecovery);
      check(data.length===prior.shimRecovery.artifact.bytes && hash(data)===prior.shimRecovery.artifact.sha256);
      const receipt=parse(data) as {version:number;kind:string;run:string;machine:string;hold:string;sha256:string;mode:number;previous:string;journal:string};
      check(receipt.version===1 && receipt.kind==='shim-recovery' && receipt.run===run && receipt.machine===machine &&
        receipt.hold===prior.pauseHold.artifact.sha256 && receipt.sha256===prior.shim.sha256 && receipt.mode===prior.shim.mode && digest(receipt.previous) && digest(receipt.journal));
    }
    if(prior.delivery===null) check(recovering && !(d.run as MigrationState).children.some(c=>c.verb==='db:sync' && c.result?.outcome==='success'));
    check(prior.approval.hub===hub && (controller===null || prior.approval.controller===controller) && prior.approval.archiveSha256===spec.archiveSha256);
    distinct(rows);
    if (states.length) {
      equal(prior.at,states[0].prior.at);
      equal(prior.plan,states[0].prior.plan);
    }
    states.push({arm,prior,launches:[],bindings:[],owners:[]});
  }
  if (plan) {
    // Settlement authenticates the sole successful, zero-hold plan and its producer.
    reference(plan,run);
    const data = await d.read(hub,plan);
    check(data.length===plan.artifact.bytes && hash(data)===plan.artifact.sha256);
  }
  const ordered = states.flatMap(state=>state.prior.owners.map(row=>({state,row})))
    .sort((a,b)=>Number(a.row.saved.home.role==='controller')-Number(b.row.saved.home.role==='controller'));
  let missing = false;
  for (const {row} of ordered) {
    if (row.recovered) check(!missing);
    else if (row.stopped) missing = true;
  }
  check(!missing || states.every(s=>!s.prior.completed));
  const bindings = new Set<string>();
  for (const {state,row} of ordered) {
    const {prior} = state;
    let owner = row.saved;
    if (row.stopped) {
      await d.check();
      const pin = row.recovered ?? await p.restart(prior.machine,row.saved);
      const value = await read(d,prior.machine,pin) as {owner:Session;bound:BoundLegacyLaunch};
      equal(value,launchEvidence(value.owner,value.bound,prior,row,cut));
      owner = value.owner;
      state.bindings.push(value.bound);
      const binding = value.bound.binding.artifact.sha256;
      check(!bindings.has(binding)); bindings.add(binding);
      state.launches.push(pin);
    }
    state.owners.push({owner,transcript:row.transcript});
  }
  const guarded = [];
  for (const state of states) {
    distinct(state.owners.map(o=>o.owner));
    const {pin,brokers} = await verify(d,p,state,false);
    guarded.push({...state,brokers,finish:pin});
  }
  for (const s of guarded) {
    await d.check();
    if (!s.prior.completed) await p.normal(s.prior.machine,s.finish);
  }
  const restored:Restored[] = [];
  for (const s of guarded) {
    const {pin:observation,brokers,admissionRecovery} = await verify(d,p,s,true);
    equal(brokers,s.brokers);
    check(observation.ref.from.slot!==s.finish.ref.from.slot);
    restored.push({...s,...(admissionRecovery?{admissionRecovery}:{}),observation});
  }
  await d.check();
  return publish(d,{version:1,cut,from:states[0].prior.at,plan,restored,
    ...(recovering?{recovery:{outcome:cut.mode==='trial'?'trial-restored' as const:'apply-restored' as const,effects:recoveryEffects(d.run as MigrationState)}}:{}),
    ...(spec.version===3 && spec.retirement===1 ? {retirement:'not-reversed' as const} : {})});
}

/** Check the terminal producer before archiving the only active trial approval. */
export function trialCertificate(root:string,approval:Approval,state:MigrationState,ref:Ref):void {
  const {spec,progress}=state;
  check(state.outcome==='trial-complete' && progress.complete && progress.restored && progress.plan && !state.firstApply &&
    spec.cut.mode==='trial' && spec.run===approval.attempt && spec.hub===approval.hub);
  approved(approval,spec.cut);
  reference(ref,spec.run);
  check(ref.from.slot==='act' && ref.artifact.name===name);
  const data=privateBytes(terminal(hubSite(root,spec.hub),ref.from),limit);
  check(data.length===ref.artifact.bytes && hash(data)===ref.artifact.sha256);
  const trial=parse(data) as Receipt;
  equal(trial.from,ref.from); equal(trial.cut,spec.cut); equal(trial.plan,progress.plan.ref);
  validateReceipt(trial,approval);
}

export type TrialSuccessor={saved:Session;owner:Session};
/** The hub selects this ref through applyTrial. Each peer retained the same bytes at attestation. */
export function trialSuccessors(root:string,ref:Ref,machine:MachineId,policy:string):TrialSuccessor[] {
  reference(ref,ref.from.run);
  check(ref.from.slot==='act' && ref.artifact.name===name);
  const data=privateBytes(terminal(hubSite(root,machine),ref.from),limit);
  check(data.length===ref.artifact.bytes && hash(data)===ref.artifact.sha256);
  const trial=parse(data) as Receipt;
  equal(trial.from,ref.from);
  check(trial.plan && !trial.recovery && trial.cut.policy===policy && trial.cut.attempt===ref.from.run);
  const site=trial.restored.find(s=>s.prior.machine===machine);
  check(site);
  approved(site.prior.approval,trial.cut);
  validateReceipt(trial,site.prior.approval);
  return site.owners.map(({owner})=>{
    const prior=site.prior.owners.find(row=>row.saved.home.sessionId===owner.home.sessionId);
    check(prior?.stopped);
    return {saved:prior.saved,owner};
  });
}

// The driver supplies records reopened through B00d's authenticated cut reader.
export type TrialScopeBindings = () => Promise<{trial:RetainedCut;apply:RetainedCut}>;

// An apply claim must pin an explicit terminal producer. Never scan old runs
// for a matching filename or let a caller supply a receipt path.
export async function readTrialEvidence(root:string,approval:Approval,cut:Cut,bindings?:TrialScopeBindings):Promise<TrialEvidence> {
  check(typeof bindings === 'function' && cut.mode==='apply'); approved(approval,cut);
  const site = hubSite(root,approval.hub);
  const selector = join(root,'roam/deploy/cuts',`${cut.attempt}.trial.json`);
  const claim = parse(privateBytes(selector,limit)) as {ref:Ref;scope:Record<string,unknown>;requested:Record<string,unknown>};
  keys(claim,'ref scope requested');
  const {ref,scope,requested} = claim;
  reference(ref,ref.from.run); check(ref.from.slot==='act' && ref.artifact.name===name);
  const data = privateBytes(terminal(site,ref.from),limit);
  check(data.length===ref.artifact.bytes && hash(data)===ref.artifact.sha256);
  const trial = parse(data) as Receipt;
  equal(trial.from,ref.from);
  const previous = trial.cut;
  check(trial.version===1 && !trial.recovery && trial.plan && previous.attempt!==cut.attempt && previous.window.end<=cut.window.start);
  equal(previous,{...cut,mode:'trial',scope:previous.scope,attempt:previous.attempt,approval:previous.approval,window:previous.window});
  const trialScope = parseScopeDocument(scope), applyScope = parseScopeDocument(requested);
  if (Object.keys(trialScope.retire ?? {}).length) check(trial.retirement==='not-reversed');
  check(hash(encode(trialScope))===previous.scope && hash(encode(applyScope))===cut.scope);
  const {window:trialWindow,...before} = trialScope;
  const {window:applyWindow,...after} = applyScope;
  equal(trialWindow,previous.window); equal(applyWindow,cut.window); equal(before,after);
  const records = await bindings();
  check(records && records.trial && records.apply && records.trial.archive===approval.archiveSha256 && records.apply.archive===approval.archiveSha256);
  equal(records.trial.cut,previous); equal(records.apply.cut,cut);
  equal(records.trial.scope,trialScope); equal(records.apply.scope,applyScope);
  equal(parseCutContext(records.trial.context),parseCutContext(records.apply.context));
  const original = {...approval,attempt:previous.attempt};
  approved(original,previous);
  validateReceipt(trial,original);
  return {...records.trial,receipt:ref};
}

export async function requireTrial(root:string,approval:Approval,cut:Cut,bindings?:TrialScopeBindings):Promise<Ref> {
  return (await readTrialEvidence(root,approval,cut,bindings)).receipt;
}

function stable(r:Receipt) {
  return {...r,restored:r.restored.map(({prior,launches,bindings,owners,brokers,admissionRecovery})=>{
    const loader='wrapper' in prior ? (()=>{
      const original=prior.wrapper.wrapper.from;
      const from={...original,slot:original.slot.startsWith('observe-')?'observe':original.slot};
      return {wrapper:{...prior.wrapper,wrapper:{...prior.wrapper.wrapper,from}}};
    })() : {};
    return {launches,bindings,owners,brokers,...(admissionRecovery?{admissionRecovery}:{}),prior:{...prior,completed:null,owners:prior.owners.map(o=>({...o,recovered:null})),...loader}};
  })};
}
function matches(pin:Pin,value:unknown,machine:string,run:string) {
  producer(pin,machine,run);
  const data = encode(value);
  check(pin.ref.from.slot.startsWith('observe-') && pin.ref.artifact.bytes===data.length && pin.ref.artifact.sha256===hash(data));
}
function validateReceipt(trial:Receipt,original:Approval) {
  keys(trial,Object.hasOwn(trial,'retirement')?'version cut from plan restored retirement':'version cut from plan restored');
  check(trial.version===1 && trial.cut.mode==='trial' && (trial.retirement===undefined || trial.retirement==='not-reversed'));
  const {cut,from:{run}} = trial;
  equal(trial.restored.map(s=>s.prior.machine).sort(),Object.keys(cut.old).sort());
  const rows:Session[] = [], used = new Set<string>();
  for (const s of trial.restored) {
    keys(s,'arm prior launches bindings owners brokers finish observation');
    checkBrokers(s);
    const {machine} = s.prior;
    const saved = s.prior.owners.map(o=>o.saved);
    validateArm(s.prior,cut,run,machine,saved,trial.plan);
    equal(s.prior.at,trial.from); equal(s.prior.approval,original);
    equal(s.prior.plan,trial.restored[0].prior.plan);
    matches(s.arm,s.prior,machine,run);
    matches(s.finish,verified(cut,s,false),machine,run);
    matches(s.observation,verified(cut,s,true),machine,run);
    if (s.prior.completed) equal(s.prior.completed,s.finish);
    check(s.finish.ref.from.slot!==s.observation.ref.from.slot && s.owners.length===saved.length);
    distinct(s.owners.map(o=>parseSession(o.owner)));
    let index = 0;
    for (const live of s.owners) {
      keys(live,'owner transcript');
      const row = s.prior.owners.find(o=>o.saved.home.sessionId===live.owner.home.sessionId);
      check(row); equal(live.transcript,row.transcript);
      if (!row.stopped) { equal(live.owner,row.saved); continue; }
      const pin = s.launches[index], bound = s.bindings[index++];
      if (row.recovered) equal(row.recovered,pin);
      matches(pin,launchEvidence(live.owner,bound,s.prior,row,cut),machine,run);
      check(!used.has(bound.binding.artifact.sha256)); used.add(bound.binding.artifact.sha256);
    }
    check(index===s.launches.length && index===s.bindings.length);
    rows.push(...saved);
  }
  check(validateRoster(rows,cut,original.hub)===original.controller);
}
