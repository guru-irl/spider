import {type SyncHelpers, validHelpers} from './deploy-sync-helpers';
import { isDeepStrictEqual } from 'node:util';
import type { ApplyIntent } from "./deploy-ledger-intent";
import { validStages, type StageMap, validSnapshots, type SnapshotMap } from "./deploy-snapshot-map";
import { createHash, randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import type { MachineId } from "@spider/db-core/roam/types";
import { writePrivateJson } from "@spider/herdr/sessions/registry";
import { actionId, canonicalJson, isArtifact, strictFleetJson, type Phase, type Stage } from "./deploy-wire";
import { recordIO, type CompatibleSpec, type Digest, type Entry, type FleetEvent, type FleetRun, type FleetSpec, type Home, type TargetState } from "./fleet-record";
import { scheduledActions, type Action } from "./fleet-order";
import { isMachineId } from "./machine-id";
import { verifyRetirementInputs, type RetirementAuthority } from "./deploy-retirement-inputs";

export type Cut = {
  id:"ledger-v15"; mode:"trial"|"apply"; attempt:string; approval:Digest; scope:Digest; release:Digest;
  old:Readonly<Record<MachineId,Digest>>; helper:SyncHelpers;helperManifestSha256:Digest; policy:Digest;
  window:{start:number;end:number}; environment:"isolated"|"live";
};
export type MigrationSpec = Omit<CompatibleSpec,"version"> & {
  snapshots?:SnapshotMap; stages?:StageMap;
  // New runs seal policy order separately. Older journals replay in roster order.
  quiesceFirst?:readonly Home['sessionId'][];
  version:3; cut:Cut; cutPin:{attempt:string;sha256:Digest;bytes:number}; generations:Readonly<Record<MachineId,number>>; retirement?:1;
};
type Ref = Stage["manifest"];
export type Pin = {machine:MachineId;ref:Ref};
type Boundary = "prepare"|"restore"|"convert"|"ready";
type Parent = "prepare"|"convert";
const preparation = {
  "db:inventory":[0,5], "db:backup-a":[1], "db:sync":[2], "db:streams":[3,4], "db:backup-b":[6],
  "db:collect":[7], "db:plan":[8], "db:settle":[9,15], "db:list":[14], "pin:backup-a":[10], "pin:backup-b":[11], "db:distribute":[12], "catalog:retire":[13],
} as const;
const conversion = ["db:inventory","db:repeat","db:preflight","db:apply","db:export","db:proof","db:committed"] as const;
export type ChildVerb = keyof typeof preparation | typeof conversion[number];
export type DbVerb = Exclude<ChildVerb,`pin:${string}`>;
export type ChildRequest = {
  parent:Digest;step:Parent;verb:ChildVerb;target:MachineId;input:Pin;inputsSha256:Digest|null;sample:number;
};
type Reservation = ChildRequest & {kind:"reserve";ordinal:number;action:Digest};
type ChildResult = {kind:"result";action:Digest} & (
  {outcome:"success";pin:Pin;observation:Ref;summary?:import("./deploy-ledger-plan").LedgerPlan} | {outcome:"failed"|"unknown"|"unpublished";pin:null;observation:Ref|null}
);
type Proof = {kind:"proof";writers?:Ref;role:"permit"|"cold"|"plan"|"restored";pin:Pin;observation:Ref;expiresAt:number};
type Begin = {kind:"begin";step:Boundary;target:MachineId;action:Digest};
type Inputs = {kind:"inputs";parent:Digest;verb:ChildVerb;pin:Pin};
type Evidence = {kind:"transfer"|"observation";parent:Digest;source:Pin;pin:Pin};
type Finish = {kind:"finish";action:Digest;pin:Pin|null};
export type RecoveryEffect={verb:'catalog:retire'|'db:settle';pin:Pin};
export type MigrationEvent = {kind:'close';outcome:'trial-restored'|'apply-restored';effects:readonly RecoveryEffect[]} |
  {kind:'discard-prewrite';reservation:Digest|null;inputs:readonly Inputs[]} | FleetEvent | Begin | Finish | Inputs | Evidence | Reservation | ChildResult | Proof |
  {kind:"child";action:Digest;reservation?:Reservation;first?:ApplyIntent} | {kind:"permit";pin:Pin} | {kind:"revoke-permits"} | {kind:"close";outcome:"trial-complete"|"completed"};
type Clock = Awaited<ReturnType<typeof recordIO.sample>>;
type Row = Clock & {event:MigrationEvent;nonce?:string};
export type MigrationLog = {spec:MigrationSpec;specSha256:Digest;revision:number;start:Clock;journal:Row[]};
type Binding = {worker:Digest;generation:number};
type Intent = Binding & {revision:number;intentAt:number;nonce:string};
type Root = Intent & {intent:Omit<Begin,"kind"> & {session?:undefined};ordinal:number;result:null|(Omit<Begin,"kind"> & {kind:"success";digest:Digest;session?:undefined});resultAt?:number};
type Child = Intent & Reservation & {document:Pin|null;result:null|(ChildResult & {at:number})};
type TrialChildPlan = {parent:Digest;step:Parent;target:MachineId;verb:DbVerb;inputsSha256:Digest;ordinal:number};
type TrialProof = Binding & {revision:number;observedAt:number;kind:Proof["role"];pin:Pin;observation:Ref;expiresAt:number};
type TrialEvent = ({kind:"permit"|"plan"|"restored";pin:Pin}|{kind:"revoke-permits"}) & {revision:number;at:number};
export type TrialJournal = {
  version:3;run:string;cut:Cut & {mode:"trial"};workers:MigrationSpec["workers"];generations:MigrationSpec["generations"];
  bindings:readonly (Binding & {action:Digest;parent:string})[];proofs:readonly TrialProof[];events:readonly TrialEvent[];
  planned:readonly TrialChildPlan[];children:readonly (Binding & {action:Digest;child:TrialChildPlan;revision:number;intentAt:number;
    result:null|{kind:ChildResult["outcome"];at:number;observation:Ref|null}})[];
};
export type MigrationProgress = {cut:Cut;plan:Pin|null;converted:boolean;ready:boolean;restored:boolean;complete:boolean};
export type MigrationState = Omit<FleetRun,"spec"|"outcome"> & {
  spec:MigrationSpec;outcome:FleetRun["outcome"]|"trial-complete"|"trial-restored"|"apply-restored";progress:MigrationProgress;
  roots:readonly Root[];planned:readonly Reservation[];children:readonly Child[];proofs:readonly TrialProof[];events:readonly TrialEvent[];
  applyIntent?:ApplyIntent;firstApply:Pin|null;pendingInputs:readonly Inputs[];producers:readonly Pin[];transfers:readonly Evidence[];
};
export type RevocationRequest = {revision:number;at:number;sites:readonly {machine:MachineId;pause:Digest;generation:number;unchanged?:true}[]};
export type MigrationPorts = {
  // Return only sites with authenticated revocation of this pause and generation.
  confirmedRevocations?(spec:MigrationSpec,request:RevocationRequest):readonly MachineId[];
  // Use the extended wire codec. The compatible wire only accepts ordinary phases.
  actionId(parent:string,machine:MachineId,verb:ChildVerb|Boundary,inputSha256:Digest,ordinal:number):Digest;
  // Authenticate the retained evidence, including the independent observation and its validity interval.
  verify(spec:MigrationSpec,row:Row,source:Entry|Root|Child|Reservation|null,boundary?:Pick<MigrationState,"applyIntent"|"children">,history?:readonly Entry[]):boolean;
  beforeIntent(state:MigrationState,event:Extract<MigrationEvent,{kind:"intent"|"begin"|"child"}>,at:number):Promise<boolean>;
  retirement?:RetirementAuthority;
};
const hash = (value:unknown) => createHash("sha256").update(canonicalJson(value)).digest("hex");
const samePin = (a:Pin,b:Pin) => a.machine===b.machine && isDeepStrictEqual(a,b);
const same = (x:unknown,y:unknown) => canonicalJson(x) === canonicalJson(y);
const uint = (x:unknown):x is number => Number.isSafeInteger(x) && !Object.is(x,-0) && (x as number)>=0;
const digest = (x:unknown):x is string => typeof x==="string" && /^[a-f0-9]{64}$/.test(x);
const obj = (x:unknown):x is Record<string,unknown> => !!x && typeof x==="object" && !Array.isArray(x);
const exact = (x:unknown,keys:string[]) => obj(x) && Object.keys(x).length===keys.length && keys.every(k=>Object.hasOwn(x,k));
function requireRow(ok:unknown):asserts ok { if (!ok) throw Error("transition-invalid"); }

export function validMigrationSpec(value:unknown):value is MigrationSpec {
  if (!obj(value) || value.version!==3) return false;
  const {cut,cutPin,generations,retirement,snapshots,stages,quiesceFirst,...fields} = value, base = {...fields,version:2};
  if (retirement!==undefined && retirement!==1 || !recordIO.validSpec(base) || base.schema!==15 || base.machines.length!==8) return false;
  if (Object.hasOwn(value,'quiesceFirst')) {
    const enrolled = new Set(base.homes.map(h=>h.sessionId));
    if (!Array.isArray(quiesceFirst) || quiesceFirst.length>enrolled.size || !quiesceFirst.every(id=>enrolled.delete(id))) return false;
  }
  if (Object.hasOwn(value,"stages") && (!validStages(stages,base.run,base.machines) || !validSnapshots(snapshots,base.run,base.machines))) return false;
  if (Object.hasOwn(value,"snapshots") && !validSnapshots(snapshots,base.run,base.machines)) return false;
  return obj(cut) && exact(cut,["id","mode","attempt","approval","scope","release","old","helper","helperManifestSha256","policy","window","environment"]) &&
    cut.id==="ledger-v15" && (cut.mode==="trial" || cut.mode==="apply") && isMachineId(cut.attempt) &&
    (cut.environment==="isolated" || cut.environment==="live") && validHelpers(cut.helper,base.machines) && [cut.approval,cut.scope,cut.policy,cut.helperManifestSha256].every(digest) &&
    cut.release===base.releaseSha256 && obj(cut.old) && exact(cut.old,[...base.machines]) && Object.values(cut.old).every(digest) &&
    obj(cut.window) && exact(cut.window,["start","end"]) && uint(cut.window.start) && uint(cut.window.end) && cut.window.end>cut.window.start &&
    obj(cutPin) && exact(cutPin,["attempt","sha256","bytes"]) && cutPin.attempt===cut.attempt && digest(cutPin.sha256) && uint(cutPin.bytes) && cutPin.bytes>0 && cutPin.bytes<=1048576 &&
    obj(generations) && exact(generations,[...base.machines]) && Object.values(generations).every(uint);
}

// Samples identify a pass, never a caller-selected wire ordinal. Keep the original nine slots stable.
export function migrationOrdinal(step:Parent,verb:ChildVerb,sample:number):number {
  requireRow(uint(sample));
  if (step==="prepare") {
    requireRow(Object.hasOwn(preparation,verb));
    const slot = preparation[verb as keyof typeof preparation][sample];
    requireRow(slot!==undefined);
    return slot;
  }
  const index = conversion.findIndex(v=>v===verb);
  const ordinal = sample*conversion.length+index;
  requireRow(step==="convert" && index>=0 && uint(ordinal));
  return ordinal;
}
function checkRef(ref:Ref,run:string,action:Digest,slot:"act"|"observe"|"input") {
  requireRow(exact(ref,["from","artifact"]) && isArtifact(ref.artifact) && exact(ref.from,["run","action","slot"]) &&
    ref.from.run===run && digest(action) && ref.from.action===action && typeof ref.from.slot==="string");
  const name = ref.from.slot;
  requireRow(slot==="observe" ? /^observe-[0-9a-f]{32}$/.test(name) : slot==="act" ? name==="act" :
    ["in","inputs","act"].includes(name) || /^observe-[0-9a-f]{32}$/.test(name));
}
function checkPin(pin:Pin,spec:MigrationSpec,target:string,action:string,slot:"act"|"input"="act") {
  requireRow(exact(pin,["machine","ref"]) && pin.machine===target && spec.machines.includes(target));
  checkRef(pin.ref,spec.run,action,slot);
}
const binding = (spec:MigrationSpec,m:string):Binding => ({worker:spec.workers[m]!,generation:spec.generations[m]!});
const passed = (site:TargetState,step:Phase) => site.history.some(e=>e.intent.step===step && e.result?.kind==="success");
const done = (roots:readonly Root[],step:Boundary,target:string) => roots.some(r=>r.intent.step===step && r.intent.target===target && r.result);
const pending = (site:TargetState) => {
  const last = site.history.at(-1);
  return last && (!last.result || last.result.kind==="observe");
};
type Unit = Pick<Action,"step"|"session">;
export function trialRestoreTargets(state:Pick<MigrationState,'targets'|'spec'>):MachineId[] {
  const {spec,targets}=state;
  return spec.machines.filter(m=>targets.some(t=>t.target===m && t.history.some(h=>h.intent.step==='pause')));
}
export function unchangedPause(state:Pick<MigrationState,'targets'>,machine:MachineId):Entry|undefined {
  const pause=state.targets.find(t=>t.target===machine)?.history.findLast(h=>h.intent.step==='pause');
  const result=pause?.result;
  return result?.kind==='unpublished' || (result?.kind==='failed'||result?.kind==='hold') && result.reason==='busy' ? pause:undefined;
}
export function changedTrialSites(state:Pick<MigrationState,'targets'|'spec'>):MachineId[] {
  return trialRestoreTargets(state).filter(m=>!unchangedPause(state,m));
}
export function recoveryEffects(state:Pick<MigrationState,'children'>):RecoveryEffect[] {
  return state.children.flatMap(c=>(c.verb==='catalog:retire'||c.verb==='db:settle') && c.result?.outcome==='success'?
    [{verb:c.verb,pin:c.result.pin}]:[]);
}
export function trialSettled(state:MigrationState):boolean {
  return state.spec.cut.mode==='trial' && !state.firstApply && state.targets.every(t=>!pending(t) && t.history.every(h=>{
    const r=h.result;
    return r && r.kind!=='observe' && (r.kind!=='hold' || r.reason==='busy' || r.reason==='explicit-failure');
  })) && state.children.every(c=>c.result && c.result.outcome!=='unknown');
}

/** A reserved first write is already forward-only, even before its child is appended. */
export function applyRestoreSettled(state:MigrationState):boolean {
  return state.spec.cut.mode==='apply' && !state.firstApply &&
    !state.planned.some(p=>p.step==='convert' && p.verb==='db:apply') &&
    !state.children.some(c=>c.step==='convert' && c.verb==='db:apply') &&
    !state.pendingInputs.length && state.planned.length===state.children.length &&
    state.targets.every(t=>!pending(t) && t.history.every(h=>{
      const r=h.result;
      return r && r.kind!=='observe' && (r.kind!=='hold' || r.reason==='busy' || r.reason==='explicit-failure');
    })) && state.children.every(c=>c.result && c.result.outcome!=='unknown');
}
function nextUnit(spec:MigrationSpec,site:TargetState):Unit|"hold"|"observe"|"done" {
  if (pending(site)) return "observe";
  const last = site.history.at(-1)?.result;
  if (last?.kind==="hold" || last?.kind==="failed" || site.history.slice(-3).filter(e=>e.result?.kind==="unpublished").length===3) return "hold";
  const homes = spec.homes.filter(h=>h.machine===site.target);
  const units:Unit[] = [{step:"preflight"},{step:"stage"},{step:"pause"}];
  const stops = [...homes];
  if (spec.quiesceFirst) {
    const priority = new Map(spec.quiesceFirst.map((id,index)=>[id,index]));
    const rank = (h:Home) => h.role==='controller' ? priority.size+1 : priority.get(h.sessionId)??priority.size;
    stops.sort((a,b)=>rank(a)-rank(b));
  }
  for (const h of stops) units.push({step:"stop",session:h.sessionId});
  if (spec.cut.mode==="apply") {
    units.push({step:"install"},{step:"verify"},{step:"resume"},{step:"health"});
    for (const {sessionId:session} of homes.sort((a,b)=>Number(a.role==="controller")-Number(b.role==="controller")))
      units.push({step:"restart",session},{step:"adoption",session});
    if (!homes.length) units.push({step:"restart"},{step:"adoption"});
    units.push({step:"finish"});
  }
  return units[site.history.filter(e=>e.result?.kind==="success").length] ?? "done";
}
function allProofs(spec:MigrationSpec,proofs:readonly TrialProof[],events:readonly TrialEvent[],kind:"permit"|"cold",now:number) {
  return spec.machines.every(m=>proofs.some(p=>p.kind===kind && p.pin.machine===m && p.expiresAt>=now &&
    (kind==="cold" || events.some(e=>e.kind==="permit" && samePin(e.pin,p.pin))))) && !events.some(e=>e.kind==="revoke-permits");
}
function stopBarrier(state:MigrationState,at:number):boolean {
  if (!uint(at) || at<state.lastAt) return false;
  // Once admitted, the recorded prepare intent proves the barrier at that revision.
  if (state.roots.some(r=>r.intent.step==="prepare")) return true;
  const {spec,proofs,events} = state;
  return state.outcome==="active" && at>=spec.cut.window.start && at<=spec.cut.window.end &&
    allProofs(spec,proofs,events,"permit",at) && allProofs(spec,proofs,events,"cold",at);
}
function eligible(state:MigrationState,site:TargetState,now:number):Unit|undefined {
  const {spec,targets,progress,proofs,events} = state;
  if (events.some(e=>e.kind==="revoke-permits") || state.outcome!=="active" || now<spec.cut.window.start || now>spec.cut.window.end || targets.some(t=>t.next==="hold")) return;
  const unit = nextUnit(spec,site);
  if (typeof unit==="string") return;
  const all = (step:Phase) => targets.every(t=>passed(t,step));
  switch (unit.step) {
    case "preflight": return unit;
    case "stage": return all("preflight") ? unit : undefined;
    case "pause": return all("stage") ? unit : undefined;
    case "stop":
      if (spec.quiesceFirst && spec.homes.some(h=>h.sessionId===unit.session && h.role==='controller') &&
          !targets.every(other=>other===site || other.next==='install' || other.next==='done')) return;
      return all("pause") && allProofs(spec,proofs,events,"permit",now) ? unit : undefined;
    case "install": return progress.converted && (site.target!==spec.hub || targets.every(t=>t===site || passed(t,"verify"))) ? unit : undefined;
    case "verify": return progress.converted ? unit : undefined;
    case "resume": return progress.ready ? unit : undefined;
    case "health": return all("resume") ? unit : undefined;
    case "restart":
      if (unit.session && spec.homes.some(h=>h.sessionId===unit.session && h.role==="controller") &&
          !targets.every(other=>other===site || other.next==="finish" || other.next==="done")) return;
      return all("health") ? unit : undefined;
    default: return all("health") ? unit : undefined;
  }
}

function requireChild(state:MigrationState,r:Reservation,at:number,retirement:boolean) {
  const {spec,roots,children,events,proofs,planned} = state, {step,verb,target,parent,ordinal,sample} = r;
  const active = roots.find(root=>root.intent.action===parent);
  requireRow(active && !active.result && active.intent.step===step && (step==="prepare" || step==="convert") &&
    ordinal===migrationOrdinal(step,verb,sample) && spec.machines.includes(target) &&
    !planned.some(p=>p!==r && p.parent===parent && p.target===target && p.ordinal===ordinal));
  requireRow(children.every(c=>c.result?.outcome==="success") && allProofs(spec,proofs,events,"cold",at));
  const has = (v:ChildVerb,m:string,n=0) => children.some(c=>c.verb===v && c.target===m && c.sample===n && c.parent===parent);
  const all = (v:ChildVerb,n=0) => spec.machines.every(m=>has(v,m,n));
  if (step==="convert") {
    requireRow(spec.cut.mode==="apply" && state.progress.plan);
    const covered = (v:DbVerb) => spec.machines.every(m=>children.some(c=>c.parent===parent && c.verb===v && c.target===m));
    if (verb==="db:inventory") requireRow(!children.some(c=>c.parent===parent && c.verb!==verb));
    if (verb==="db:repeat") requireRow(covered("db:inventory") && !state.firstApply);
    if (verb==="db:preflight") requireRow(covered("db:repeat") && !state.firstApply &&
      children.filter(c=>c.parent===parent && c.verb==="db:repeat" && c.target===spec.hub).length===2);
    if (["db:export","db:proof","db:committed"].includes(verb)) requireRow(state.firstApply);
    if (verb==="db:apply") requireRow(covered("db:preflight"));
    return;
  }
  const hub = spec.hub;
  if (has("db:plan",hub)) requireRow(verb==="db:distribute" && spec.cut.mode==="apply");
  const ordered=retirement;
  if (ordered && ['db:settle','db:list','catalog:retire'].includes(verb)) requireRow(r.input.ref.from.slot==='inputs' && r.inputsSha256===r.input.ref.artifact.sha256);
  switch (verb) {
    case 'db:list':requireRow(ordered && all('db:settle',0));break;
    case "catalog:retire":
      if (ordered) {requireRow(all('db:settle',1));break;}
      requireRow(retirement && sample===0 && !children.some(c=>c.parent===parent && (c.verb==="db:settle" || c.verb==="db:backup-a")));
      break;
    case "db:settle":
      if (ordered) requireRow(sample===0 || sample===1 && all('db:list'));
      else requireRow(sample===0 && (!retirement || all('catalog:retire')));
      break;
    case "db:inventory":
      if (ordered) requireRow(all('catalog:retire'));
      if (sample===1) requireRow(all("db:streams",1));
      break;
    case "db:backup-a": requireRow(all("db:settle") && all("db:inventory")); break;
    case "pin:backup-a": requireRow(target===hub && all("db:backup-a")); break;
    case "db:sync": requireRow(target===hub && has("pin:backup-a",hub)); break;
    case "db:streams": requireRow(has("db:sync",hub) && (sample===0 || all("db:streams"))); break;
    case "db:backup-b": requireRow(all("db:inventory",1)); break;
    case "pin:backup-b": requireRow(target===hub && all("db:backup-b")); break;
    case "db:collect": requireRow(has("pin:backup-b",hub)); break;
    case "db:plan": requireRow(target===hub && all("db:collect")); break;
    case "db:distribute": requireRow(spec.cut.mode==="apply" && has("db:plan",hub)); break;
    default: throw Error("transition-invalid");
  }
}

function replay(raw:unknown,expected:MigrationSpec,ports:MigrationPorts,directory:string):MigrationState {
  requireRow(exact(raw,["spec","specSha256","revision","start","journal"]) && validMigrationSpec(expected));
  const log = raw as MigrationLog;
  const {spec,specSha256,start,journal} = log;
  requireRow(spec.retirement!==1 || !!ports.retirement);
  requireRow(same(spec,expected) && specSha256===hash(expected) && exact(start,["at","mono","up","boot"]) &&
    recordIO.validClock(start) && start.at>=spec.readyAt && Array.isArray(journal) && log.revision===journal.length);
  const {hub,cut,run,machines} = spec;
  const targets = machines.map((target):TargetState & {history:Entry[]}=>({target,history:[],next:"preflight"}));
  const roots:Root[] = [], planned:Reservation[] = [], children:Child[] = [], proofs:TrialProof[] = [], events:TrialEvent[] = [];
  const pendingInputs:Inputs[] = [], producers:Pin[] = [], transfers:Evidence[] = [];
  // Compare bytes only at the matching origin. A second value there is a conflict.
  const origins=new Map<string,Pin>();
  const originKey=({machine,ref:{from,artifact}}:Pin)=>`${machine}:${from.action}:${from.slot}:${artifact.name}`;
  const producer = (pin:Pin) => origins.get(originKey(pin));
  const remember = (pin:Pin) => {
    const key=originKey(pin), match=origins.get(key);
    if (match) requireRow(samePin(match,pin));
    else {origins.set(key,pin);producers.push(pin);}
  };
  const progress:MigrationProgress = {cut,plan:null,converted:false,ready:false,restored:false,complete:false};
  const state:MigrationState = {directory,spec,specSha256,targets,progress,roots,planned,children,proofs,events,pendingInputs,producers,transfers,firstApply:null,
    deadline:spec.readyAt+600000,revision:0,lastAt:start.at,outcome:"active",next:[],sleepMs:0,unknownMs:start.at-spec.readyAt};
  const site = (m:string) => {
    const t = targets.find(t=>t.target===m);
    requireRow(t);
    return t;
  };
  const nonces = new Set<string>(), actions = new Set<string>();
  const unique = (action:string) => { requireRow(digest(action) && !actions.has(action)); actions.add(action); };
  const fresh = (role:Proof["role"],pin:Pin,at:number) => proofs.some(p=>p.kind===role && samePin(p.pin,pin) && p.expiresAt>=at);
  const settled = () => !pendingInputs.length && planned.length===children.length && children.every(c=>c.result?.outcome==="success");
  let previous = start;
  for (const row of journal) {
    const revision = ++state.revision;
    requireRow(!progress.complete && recordIO.validClock(row) && row.at>=previous.at && obj(row.event));
    const {event:e,at,nonce} = row;
    const restoring=e.kind==='begin' && e.step==='restore';
    if (events.some(v=>v.kind==='revoke-permits')) {
      requireRow(restoring || e.kind==='discard-prewrite' || e.kind==='proof' && e.role==='restored' || e.kind==='finish' && roots.some(r=>r.intent.step==='restore' && r.intent.action===e.action) ||
        e.kind==='close' || e.kind==='result' || e.kind==='unpublished' || e.kind==='success' || e.kind==='failed' || e.kind==='hold' || e.kind==='observe');
    }
    const intent = e.kind==="intent" || e.kind==="begin" || e.kind==="child";
    requireRow(exact(row,["at","mono","up","boot","event",...(intent?["nonce"]:[])]));
    if (intent) {
      requireRow(isMachineId(nonce) && !nonces.has(nonce) && (state.outcome==="active" || restoring && state.outcome==="blocked" &&
        (!progress.plan || cut.mode==='apply' && applyRestoreSettled(state))));
      nonces.add(nonce);
    }
    if ((intent || e.kind==="reserve") && !(e.kind==="begin" && e.step==="restore"))
      requireRow(at>=cut.window.start && at<=cut.window.end);
    const wall = at-previous.at, active = row.mono-previous.mono;
    if (!row.boot || previous.boot!==row.boot || active<0 || row.up<previous.up) state.unknownMs+=wall;
    else if (wall-active>1000) {
      if (Math.abs(row.up-previous.up-wall)<=1000) state.sleepMs+=wall-active;
      else state.unknownMs+=wall-active;
    }
    previous = row; state.lastAt = at;
    const verify = (source:Parameters<MigrationPorts["verify"]>[2]) => requireRow(ports.verify(spec,row,source,e.kind==="finish" && cut.mode==="apply" ? {applyIntent:state.applyIntent,children}:undefined)===true);
    function confirmRevoked() {
      const revoked=events.find(e=>e.kind==='revoke-permits'),affected=trialRestoreTargets(state);
      requireRow(revoked && affected.length);
      const sites=affected.map(machine=>{
        const pause=site(machine).history.findLast(h=>h.intent.step==='pause' && (!progress.plan || h.result?.kind==='success'));
        requireRow(pause);
        return {machine,pause:pause.intent.action,generation:spec.generations[machine]!,...(unchangedPause(state,machine)?{unchanged:true as const}:{})};
      });
      const confirmed=ports.confirmedRevocations?.(structuredClone(spec),{revision:revoked.revision,at:revoked.at,sites});
      requireRow(Array.isArray(confirmed) && confirmed.length===affected.length && new Set(confirmed).size===affected.length && affected.every(m=>confirmed.includes(m)));
    }
    function reserve(e:Reservation) {
        requireRow(exact(e,["kind","parent","step","target","verb","sample","ordinal","action","input","inputsSha256"]) &&
          digest(e.parent) && (e.inputsSha256===null || digest(e.inputsSha256)) && planned.length===children.length);
        requireChild(state,e,at,spec.retirement===1);
        checkPin(e.input,spec,e.target,e.input.ref.from.action,"input");
        const original=producer(e.input);
        requireRow(original && samePin(original,e.input));
        const inputs = pendingInputs.find(p=>p.parent===e.parent && p.pin.machine===e.target);
        if (inputs) requireRow(inputs.verb===e.verb && inputs.pin.ref.artifact.sha256===e.inputsSha256);
        else requireRow(e.inputsSha256===null || e.inputsSha256===e.input.ref.artifact.sha256);
        if (e.input.ref.from.slot==="inputs") requireRow(inputs && samePin(inputs.pin,e.input));
        if (spec.retirement===1 && (e.verb==='db:settle' || e.verb==='db:list')) {
          requireRow(inputs && ports.retirement);
          const data=ports.retirement.read(spec,e.target,inputs.pin.ref);
          const expected:import('./deploy-wire').TrialPreparationInput=e.verb==='db:list'?{version:1,verb:e.verb}:
            e.sample===0?{version:1,verb:e.verb,scope:'global'}:{version:1,verb:e.verb,scope:'stores',input:children.find(c=>
              c.parent===e.parent && c.target===e.target && c.verb==='db:list')!.result!.pin!.ref};
          requireRow(data.length===inputs.pin.ref.artifact.bytes && data.equals(Buffer.from(canonicalJson(expected))) && hash(expected)===e.inputsSha256);
        }
        requireRow(e.action===ports.actionId(e.parent,e.target,e.verb,specSha256,e.ordinal));
        unique(e.action);
        requireRow(ports.verify(spec,{...row,event:e},e)===true);
        planned.push(e);
    }
    switch (e.kind) {
      case "begin": {
        const {target,step,action} = e, t = site(target);
        const ordinal = t.history.length+roots.filter(r=>r.intent.target===target).length;
        requireRow(exact(e,["kind","target","step","action"]) && !roots.some(r=>r.intent.target===target && r.intent.step===step) &&
          (step==='restore' && cut.mode==='apply' ? applyRestoreSettled(state) :
            step==="restore" && !progress.plan ? trialSettled(state) : targets.every(t=>!pending(t) && t.next!=="hold") && settled()));
        if (step==="restore") {
          const revoked=events.find(e=>e.kind==="revoke-permits");
          const affected=trialRestoreTargets(state);
          requireRow((cut.mode==='trial' && !state.firstApply || cut.mode==='apply' && applyRestoreSettled(state)) &&
            revoked && affected.includes(target) && (!progress.plan || affected.length===machines.length));
          requireRow(changedTrialSites(state).includes(target));
          confirmRevoked();
        } else {
          requireRow(target===hub && roots.every(r=>r.result));
          if (step==="prepare") requireRow(!roots.length && stopBarrier(state,at));
          else if (step==="convert") requireRow(cut.mode==="apply" && progress.plan);
          else requireRow(step==="ready" && progress.converted && targets.every(t=>passed(t,"verify")));
        }
        requireRow(action===ports.actionId(run,target,step,specSha256,ordinal));
        unique(action);
        roots.push({intent:{target,step,action},ordinal,revision,intentAt:at,nonce:nonce!,result:null,...binding(spec,target)});
        break;
      }
      case "inputs": case "transfer": case "observation": {
        const root = roots.find(r=>r.intent.action===e.parent);
        requireRow(root && !root.result && state.outcome==="active");
        const {pin} = e, {from,artifact} = pin.ref;
        checkPin(pin,spec,pin.machine,from.action,"input");
        if (e.kind==="inputs") {
          const step = root.intent.step;
          requireRow(exact(e,["kind","parent","verb","pin"]) && (step==="prepare" || step==="convert") &&
            typeof e.verb==="string" && (e.verb.startsWith("db:") || (step==="prepare" && e.verb==="catalog:retire") || (step==="prepare" && pin.machine===hub && (e.verb==="pin:backup-a" || e.verb==="pin:backup-b"))) &&
            (cut.mode==="apply" || e.verb!=="db:distribute") &&
            from.slot==="inputs" && artifact.name==="inputs.json" && artifact.bytes<=1048576 &&
            !pendingInputs.some(p=>p.parent===e.parent && p.pin.machine===pin.machine) && planned.length===children.length);
          migrationOrdinal(step,e.verb,0);
          if (e.verb==="catalog:retire") {
            requireRow(spec.retirement===1 && ports.retirement);
            // Match the grant's RetirementSpec; do not copy eight snapshots into each scope read.
            verifyRetirementInputs({run,machines,cut:{scope:cut.scope}},pin.machine,pin.ref,ports.retirement);
          }
          pendingInputs.push(e);
        } else {
          const origin=producer(e.source);
          requireRow(exact(e,["kind","parent","source","pin"]) && origin && same(origin,e.source));
          if (e.kind==="transfer") {
            requireRow(from.slot==="in" && pin.machine!==e.source.machine && same(artifact,e.source.ref.artifact));
            requireRow(!transfers.some(t=>t.parent===e.parent && t.pin.machine===pin.machine && same(t.source,e.source)));
            unique(from.action); transfers.push(e);
          } else requireRow(pin.machine===e.source.machine && from.action===e.source.ref.from.action &&
            from.slot.startsWith("observe-") && !producers.some(p=>same(p.ref.from,from)));
        }
        verify(root); remember(pin); break;
      }
      case "reserve": {
        reserve(e);
        break;
      }
      case "child": {
        if (e.reservation) {
          requireRow(cut.mode==="apply" && e.reservation.kind==="reserve" && e.reservation.verb==="db:apply");
          reserve(e.reservation);
        }
        const r = planned[children.length];
        requireRow(exact(e,["kind","action",...(e.reservation?["reservation"]:[]),...(e.first?["first"]:[])]) && r && r.action===e.action);
        requireChild(state,r,at,spec.retirement===1);
        const i = pendingInputs.findIndex(p=>p.parent===r.parent && p.pin.machine===r.target);
        const document = i<0 ? null : pendingInputs.splice(i,1)[0]!.pin;
        const inputs = (document ?? r.input).ref.artifact;
        if (e.first) {
          const first=e.first;
          requireRow(!state.firstApply && e.reservation && document && samePin(document,r.input) && same(document.ref,first.firstApply) &&
            exact(first,["child","unit","plan","answer","firstApply"]) && digest(first.plan) && typeof first.unit==="string" && first.unit &&
            same(first.child,{parent:r.parent,step:"convert",verb:"db:apply",target:r.target,ordinal:r.ordinal,inputsSha256:r.inputsSha256}));
          checkRef(first.answer,run,r.parent,"act");
          requireRow(first.answer.artifact.name==="cut-answer.json");
          state.applyIntent=first;
        }
        children.push({...r,document,...binding(spec,r.target),intentAt:at,revision,nonce:nonce!,result:null});
        if (r.verb==="db:apply") {
          requireRow(r.inputsSha256===inputs.sha256 && (spec.retirement!==1 || state.applyIntent));
          state.firstApply ??= document ?? r.input;
        }
        break;
      }
      case "result": {
        const c = children.at(-1);
        const summary=e.outcome==="success" && e.summary;
        requireRow(exact(e,["kind","action","outcome","pin","observation",...(summary?["summary"]:[])]) && c && !c.result && c.action===e.action);
        if (summary) {
          requireRow(cut.mode==="apply" && c.verb==="db:plan" && c.target===hub && e.pin && summary.cohort===`ledger-${run}` &&
            summary.release===cut.release && digest(summary.confirm) && hash(summary)===e.pin.ref.artifact.sha256 &&
            Buffer.byteLength(canonicalJson(summary))===e.pin.ref.artifact.bytes && summary.manifest.name==="manifest.json" && summary.plan.name==="plan.json");
          for (const artifact of [summary.manifest,summary.plan]) {
            requireRow(isArtifact(artifact));remember({machine:hub,ref:{from:e.pin.ref.from,artifact}});
          }
        } else requireRow(spec.retirement!==1 || cut.mode!=="apply" || c.verb!=="db:plan" || e.outcome!=="success");
        if (e.outcome==="success") {
          checkPin(e.pin,spec,c.target,c.action);
          if (c.verb==="catalog:retire") requireRow(e.pin.ref.artifact.name==="retirement.json");
          checkRef(e.observation,run,c.action,"observe");
        } else {
          requireRow((cut.mode==="trial" ? e.outcome==="failed" : ["failed","unknown","unpublished"].includes(e.outcome)) && e.pin===null);
          if (e.observation!==null) checkRef(e.observation,run,c.action,"observe");
          state.outcome="blocked";
        }
        verify(c); c.result={...e,at};
        if (e.pin) remember(e.pin);
        if (e.observation) remember({machine:c.target,ref:e.observation});
        break;
      }
      case "proof": {
        requireRow(exact(e,["kind","role","pin","observation","expiresAt",...(e.writers?["writers"]:[])]) && uint(e.expiresAt) && e.expiresAt>=at);
        const {pin,role,observation,expiresAt} = e, m = pin.machine, action = pin.ref.from.action;
        checkPin(pin,spec,m,action); checkRef(observation,run,action,"observe");
        requireRow(!proofs.some(p=>p.observation.from.action===action && p.observation.from.slot===observation.from.slot));
        if (role==="permit" || role==="cold") {
          const t = site(m),renewal=role==='permit' && events.some(e=>e.kind==='permit' && samePin(e.pin,pin));
          const source=t.history.findLast(h=>h.result?.kind==='success' && (!renewal || h.intent.step==='pause'));
          requireRow(source && source.intent.action===action && passed(t,"pause") && !events.some(e=>e.kind==="revoke-permits"));
          if (role==='permit') requireRow(source.intent.step==='pause' && !roots.length && (renewal ?
            observation.artifact.name==="permit-read.json" && at<=cut.window.end && !t.history.some(h=>!h.result || h.result.kind==='observe') : !targets.some(t=>t.history.some(h=>h.intent.step==='stop'))));
          else requireRow(spec.homes.every(h=>h.machine!==m || t.history.some(s=>s.intent.step==="stop" &&
            s.intent.session===h.sessionId && s.result?.kind==="success")) && !pending(t));
          verify(source);
        } else if (role==="plan") {
          const c = children.find(c=>c.action===action);
          requireRow(!progress.plan && c?.verb==="db:plan" && c.result?.outcome==="success" && same(pin,c.result.pin) && same(observation,c.result.observation));
          verify(c);
        } else {
          const root = roots.find(r=>r.intent.action===action);
          requireRow(role==="restored" && root && !root.result && root.intent.step==="restore" && root.intent.target===m);
          verify(root);
        }
        if (e.writers) {
          requireRow(role==='cold' && same(e.writers.from,observation.from) && e.writers.artifact.name!==observation.artifact.name);
          checkRef(e.writers,run,action,'observe');remember({machine:m,ref:e.writers});
        }
        remember(pin); remember({machine:m,ref:observation});
        proofs.push({revision,kind:role,pin,observation,observedAt:at,expiresAt,...binding(spec,m)});
        break;
      }
      case "permit":
        requireRow(exact(e,["kind","pin"]) && fresh("permit",e.pin,at) && !roots.length &&
          !events.some(v=>v.kind==="revoke-permits" || v.kind==="permit" && v.pin.machine===e.pin.machine));
        events.push({...e,revision,at}); break;
      case "revoke-permits":
        requireRow(exact(e,["kind"]) && !events.some(v=>v.kind==="revoke-permits") &&
          (cut.mode==='trial' || !state.firstApply && !planned.some(p=>p.verb==='db:apply') && !children.some(c=>c.verb==='db:apply')));
        events.push({...e,revision,at});
        if (trialRestoreTargets(state).length && (!progress.plan && trialSettled(state) || applyRestoreSettled(state))) state.outcome='active';
        break;
      case "discard-prewrite": {
        const reserved=planned.length===children.length+1?planned.at(-1):undefined;
        requireRow(exact(e,['kind','reservation','inputs']) && cut.mode==='apply' && events.some(v=>v.kind==='revoke-permits') &&
          !state.firstApply && !planned.some(p=>p.verb==='db:apply') && !children.some(c=>c.verb==='db:apply') &&
          (planned.length===children.length || !!reserved) && (pendingInputs.length>0 || !!reserved) &&
          e.reservation===(reserved?.action??null) && same(e.inputs,pendingInputs));
        if(reserved)planned.pop();
        pendingInputs.splice(0);
        if(applyRestoreSettled(state))state.outcome='active';
        break;
      }
      case "finish": {
        const root = roots.find(r=>r.intent.action===e.action);
        requireRow(exact(e,["kind","action","pin"]) && root && !root.result &&
          (root.intent.step==='restore' && cut.mode==='apply' ? applyRestoreSettled(state) :
            root.intent.step==="restore" && !progress.plan ? trialSettled(state):settled()));
        const {step,target} = root.intent;
        if (step==="prepare" || step==="restore") {
          const kind = step==="prepare" ? "plan" : "restored";
          requireRow(e.pin && e.pin.machine===target && fresh(kind,e.pin,at));
          if (step==="prepare") {
            requireRow(cut.mode==="trial" || machines.every(m=>children.some(c=>c.verb==="db:distribute" && c.target===m)));
            progress.plan=e.pin;
          }
          else requireRow(e.pin.ref.from.action===root.intent.action);
          events.push({kind,pin:e.pin,revision,at});
        } else {
          requireRow(state.firstApply);
          if (spec.retirement===1) {
            requireRow(state.applyIntent && e.pin && e.pin.ref.artifact.name===`${step}.json`);
            checkPin(e.pin,spec,hub,e.action);
            if (step==="convert") requireRow(machines.every(m=>children.some(c=>c.verb==="db:committed" && c.target===m && c.result?.outcome==="success")));
            remember(e.pin);
          } else requireRow(e.pin===null);
          if (step==="convert") progress.converted=true;
          else progress.ready=true;
        }
        verify(root);
        root.result={...root.intent,kind:"success",digest:e.pin?.ref.artifact.sha256 ?? hash(e)};
        root.resultAt=at;
        if (step==="restore") {
          site(target).next="restored";
          progress.restored=changedTrialSites(state).every(m=>done(roots,"restore",m));
        }
        break;
      }
      case "close":
        if (e.outcome==='trial-restored' || e.outcome==='apply-restored') {
          confirmRevoked();
          if (!changedTrialSites(state).length) progress.restored=true;
          requireRow(exact(e,['kind','outcome','effects']) &&
            (e.outcome==='trial-restored' ? !progress.plan && trialSettled(state) : applyRestoreSettled(state)) && progress.restored &&
            events.some(v=>v.kind==='revoke-permits') && same(e.effects,recoveryEffects(state)));
        } else requireRow(exact(e,["kind","outcome"]) && state.outcome==="active" && (cut.mode==="trial" ?
          e.outcome==="trial-complete" && !!progress.plan && progress.restored : e.outcome==="completed" && progress.ready && targets.every(t=>t.next==="done")));
        verify(null); progress.complete=true; state.outcome=e.outcome; break;
      default: {
        requireRow(recordIO.validEvent(e) && e.kind!=="abort" && e.kind!=="restore-intent" && (e.kind!=="success" || !e.receiptSha256));
        const t = site(e.target);
        if (e.kind==="intent") {
          const unit = eligible(state,t,at), ordinal = t.history.length;
          requireRow(unit && unit.step===e.step && unit.session===e.session && e.action===actionId(run,t.target,e.step,specSha256,ordinal));
          const {kind:_,inputsSha256,...effect} = e;
          unique(e.action);
          t.history.push({intent:effect,inputsSha256:inputsSha256??null,nonce:nonce!,ordinal,intentAt:at,revision,result:null});
        } else {
          const entry = t.history.at(-1);
          requireRow(entry && pending(t) && entry.intent.action===e.action && entry.intent.step===e.step && entry.intent.session===e.session &&
            (!entry.result || (e.kind!=="unpublished" && e.kind!=="observe")));
          requireRow(ports.verify(spec,row,entry,undefined,t.history)===true); entry.result=e; entry.resultAt=at;
        }
        const next = nextUnit(spec,t);
        t.next=typeof next==="string" ? next : next.step;
        if (t.next==="hold") state.outcome="blocked";
      }
    }
  }
  state.next=targets.map(t=>t.next);
  return state;
}

// A policy projection must not accept a caller-assembled list of roots, pins or backup results.
const verified = new WeakSet<MigrationState>();
function freeze(value:unknown) {
  if (!value || typeof value!=="object" || Object.isFrozen(value)) return;
  Object.freeze(value);
  for (const v of Object.values(value)) freeze(v);
}
export function replayMigration(raw:unknown,expected:MigrationSpec,ports:MigrationPorts,directory=""):MigrationState {
  try {
    const state = structuredClone(replay(raw,expected,ports,directory));
    freeze(state);
    verified.add(state);
    return state;
  }
  catch { throw Error("record-invalid"); }
}

export function migrationActions(state:MigrationState,observed:readonly Home[],now:number):readonly Action[] {
  requireRow(verified.has(state));
  if (state.outcome!=='active') return [];
  return scheduledActions({...state,outcome:state.outcome},observed,now,t=>eligible(state,t,now));
}

/** Callers cannot turn an assembled object into authenticated journal state. */
export function requireMigrationMode(state:MigrationState,mode:Cut['mode']):void {
  requireRow(verified.has(state) && state.spec.cut.mode===mode);
}

/** A reservation is forward-only even before the first child is appended. */
export function requireApplyUnlatched(state:MigrationState):void {
  requireMigrationMode(state,'apply');
  requireRow(!state.firstApply && !state.planned.some(p=>p.step==='convert' && p.verb==='db:apply') &&
    !state.children.some(c=>c.step==='convert' && c.verb==='db:apply'));
}

/** Only an active apply journal with no reserved write may stop owners. */
export function requireApplyFence(state:MigrationState):void {
  requireApplyUnlatched(state);
  requireRow(state.outcome==='active' && !state.events.some(e=>e.kind==='revoke-permits'));
}

export function allowApplyStop(state:MigrationState,target:MachineId,session:string,at:number):void {
  requireApplyFence(state);
  const site=state.targets.find(t=>t.target===target);
  requireRow(site && uint(at) && at>=state.lastAt);
  const next=eligible(state,site,at);
  requireRow(next?.step==='stop' && next.session===session);
}

function dbPlan(r:Reservation):TrialChildPlan {
  const {parent,step,target,verb,ordinal} = r;
  requireRow(verb!=="pin:backup-a" && verb!=="pin:backup-b");
  return {parent,step,target,verb,ordinal,inputsSha256:r.inputsSha256 ?? r.input.ref.artifact.sha256};
}

/** The policy sees extra roots. They must never enter the ordinary wire dispatch queue. */
export function requireApplyState(state:MigrationState):void {
  if (!verified.has(state) || state.spec.cut.mode!=="apply" || state.spec.cut.id!=="ledger-v15") throw Error("apply-record-required");
}

export function trialView(state:MigrationState):Omit<MigrationState,"targets"> & {
  targets:readonly (Omit<TargetState,"history"> & {history:readonly (Entry|Root)[]})[];trial:TrialJournal;
} {
  const {spec,roots,planned,children,proofs,events} = state;
  requireRow(verified.has(state) && spec.cut.mode==="trial");
  const targets = state.targets.map(t=>({...t,history:[...t.history,...roots.filter(r=>r.intent.target===t.target)]}));
  const trial:TrialJournal = {
    version:3,run:spec.run,cut:{...spec.cut,mode:"trial"},workers:spec.workers,generations:spec.generations,
    bindings:targets.flatMap(t=>t.history.map(h=>({action:h.intent.action,parent:spec.run,...binding(spec,t.target)}))),
    proofs,events,planned:planned.filter(r=>r.verb.startsWith("db:") || r.verb==="catalog:retire").map(dbPlan),
    children:children.filter(c=>c.verb.startsWith("db:") || c.verb==="catalog:retire").map(c=>({action:c.action,child:dbPlan(c),revision:c.revision,
      intentAt:c.intentAt,worker:c.worker,generation:c.generation,result:c.result && {kind:c.result.outcome,at:c.result.at,observation:c.result.observation}})),
  };
  return {...state,targets,trial};
}

export type BackupProducer = {machine:MachineId;verb:"db:backup-a"|"db:backup-b";action:Digest;ref:Ref};
export function backupProducers(state:MigrationState):readonly BackupProducer[] {
  requireRow(verified.has(state));
  return state.spec.machines.flatMap(machine=>(["db:backup-a","db:backup-b"] as const).map(verb=>{
    const matches = state.children.filter(c=>c.target===machine && c.verb===verb && c.step==="prepare");
    const c = matches[0];
    requireRow(matches.length===1 && c?.result?.outcome==="success");
    return {machine,verb,action:c.action,ref:c.result.pin.ref};
  }));
}

const maximum = 8*1024*1024;
const intentKind = (e:MigrationEvent):e is Extract<MigrationEvent,{kind:"intent"|"begin"|"child"}> =>
  e.kind==="intent" || e.kind==="begin" || e.kind==="child";

export type MigrationJournal = {
  retirement?:RetirementAuthority;
  open():Promise<MigrationState>;
  read():Promise<MigrationState>;
  append(revision:number,event:MigrationEvent):Promise<MigrationState>;
  revoke(state:MigrationState):Promise<MigrationState>;
  fleet:{
    openRun(directory:string,initial?:FleetSpec):Promise<FleetRun>;
    transition(directory:string,revision:number,event:FleetEvent):Promise<FleetRun>;
    nextActions(run:FleetRun|MigrationState,observed:readonly Home[],now:number):readonly Action[];
  };
  progress(run:FleetRun|MigrationState):MigrationProgress;
  stopped(run:FleetRun,at:number):boolean;
  trial(run:FleetRun):ReturnType<typeof trialView>;
  firstApply(run:FleetRun):Promise<Pin|null>;
  pending(parent:Digest,target:MachineId):{verb:ChildVerb;pin:Pin}|null;
  producers(run:FleetRun):readonly Pin[];
  begin(run:FleetRun|MigrationState,phase:Boundary,target?:MachineId):Promise<Digest>;
  finish(parent:Digest,phase:Boundary,plan?:Pin):Promise<void>;
  applyState(run:FleetRun):MigrationState;
  intent(request:ChildRequest,latch?:{revision:number;first:ApplyIntent}):Promise<{action:Digest;fresh:boolean;ordinal:number}>;
  close(run:FleetRun|MigrationState,outcome:"trial-complete"|"trial-restored"|"apply-restored"|"completed"):Promise<void>;
};

export type MigrationHead = {revision:number;specSha256:string;revoked:boolean};
/** Read the verified head without acquiring a second journal lock. */
export async function currentHead(journal:MigrationJournal):Promise<MigrationHead> {
  const state=await journal.read();
  return {revision:state.revision,specSha256:state.specSha256,revoked:state.events.some(e=>e.kind==="revoke-permits")};
}
/** Record the local refusal; site revocation confirmation remains a separate requirement. */
export async function revokeJournal(journal:MigrationJournal,state:MigrationState):Promise<void> {await journal.revoke(state);}

/** Bind a single approved cut. A reopen never infers the expected cut from the mutable log. */
export function migrationJournal(directory:string,approved:MigrationSpec,ports:MigrationPorts):MigrationJournal {
  const spec = structuredClone(approved);
  if (!validMigrationSpec(spec)) throw Error("record-invalid");
  const specSha256 = hash(spec), file = join(directory,"fleet.json");
  const guard = (dir:string) => requireRow(dir===directory);
  const decode = (log:unknown) => replayMigration(log,spec,ports,directory);
  // Synchronous driver queries refer to the latest verified revision under the single-driver lock.
  let latest:Pick<MigrationState,"revision"|"pendingInputs"|"producers">|undefined;
  const projections = new WeakMap<MigrationSpec,MigrationState>();
  type Lease = {accepting:boolean;baseRevision:number;pending?:Promise<MigrationState>};
  const held=new AsyncLocalStorage<Lease>();
  function publish(state:MigrationState) {
    projections.set(state.spec,state);
    const {revision,pendingInputs,producers} = state;
    requireRow(!latest || revision>=latest.revision);
    latest={revision,pendingInputs,producers};
    return state;
  }
  async function load() {
    try {
      await recordIO.directory(directory);
      const seal = await recordIO.readBounded(join(directory,"spec.json"));
      if (!seal.equals(Buffer.from(canonicalJson(spec)))) throw Error("spec-changed");
      const log = strictFleetJson(await recordIO.readBounded(file,maximum));
      return {state:publish(decode(log)),log:log as MigrationLog};
    } catch { throw Error("record-invalid"); }
  }
  async function open() {
    return recordIO.locked(await recordIO.directory(directory,true),async()=>{
      await recordIO.recoverSeal(directory);
      if (await lstat(file).catch(e=>{if (e.code!=="ENOENT") throw e;})) return (await load()).state;
      const log:MigrationLog = {spec:structuredClone(spec),specSha256,revision:0,start:await recordIO.sample(),journal:[]};
      const state = decode(log);
      await recordIO.sealSpec(directory,spec);
      await writePrivateJson(file,log,undefined,maximum);
      return publish(state);
    });
  }
  async function append(revision:number,change:MigrationEvent) {
    const event = structuredClone(change);
    return recordIO.locked(await recordIO.directory(directory,true),async()=>{
      const lease:Lease={accepting:false,baseRevision:revision};
      return held.run(lease,async()=>{
        const {log,state} = await load();
        // Input documents are consumed once per reservation. A later sample
        // may legitimately use identical bytes from the same producer.
        if (event.kind==="inputs" ? state.pendingInputs.some(row=>same(row,event)) :
            !intentKind(event) && log.journal.some(r=>r.event.kind===event.kind && same(r.event,event))) return state;
        if (revision!==log.revision) throw Error("revision-conflict");
        const clock = await recordIO.sample();
        log.journal.push({...clock,event,...(intentKind(event)?{nonce:randomUUID()}:{})});
        log.revision++;
        if (intentKind(event)) {
          // A refusal may be recorded while this lock is held. Never overwrite it with
          // the proposed intent, even if the policy later returns true or throws.
          decode(log);
          let allowed:boolean;
          lease.accepting=true;
          try {allowed=await ports.beforeIntent(state,structuredClone(event),clock.at);}
          finally {lease.accepting=false;if (lease.pending) await lease.pending;}
          const current=await load();
          if (current.state.revision!==state.revision) throw Error("revision-conflict");
          requireRow(allowed===true);
          Object.assign(log.journal.at(-1)!,await recordIO.sample());
        }
        const next = decode(log);
        await writePrivateJson(file,log,undefined,maximum);
        return publish(next);
      });
    });
  }
  async function revoke(run:MigrationState):Promise<MigrationState> {
    const expected=checked(run),lease=held.getStore();
    if (!lease) return append(expected.revision,{kind:"revoke-permits"});
    requireRow(lease.accepting && lease.baseRevision===expected.revision);
    if (!lease.pending) lease.pending=(async()=>{
      const {log,state}=await load();
      if (state.events.some(e=>e.kind==="revoke-permits")) return state;
      if (state.revision!==expected.revision) throw Error("revision-conflict");
      log.journal.push({...await recordIO.sample(),event:{kind:"revoke-permits"}});log.revision++;
      const next=decode(log);
      await writePrivateJson(file,log,undefined,maximum);
      return publish(next);
    })();
    return lease.pending;
  }
  function checked(run:FleetRun|MigrationState):MigrationState {
    guard(run.directory);
    requireRow(run.spec.version===3 && run.specSha256===specSha256);
    const state = projections.get(run.spec);
    requireRow(state && state.revision===run.revision);
    return state;
  }
  // The driver returns trial-complete after consulting progress.complete; never expose a compatible completion.
  const ordinary = (state:MigrationState):FleetRun => ({...state,outcome:state.outcome==="trial-complete" || state.outcome==="trial-restored" || state.outcome==="apply-restored"?"active":state.outcome});
  const fleet = {
    async openRun(dir:string,initial?:FleetSpec) {
      guard(dir); requireRow(initial===undefined);
      return ordinary((await load()).state);
    },
    async transition(dir:string,revision:number,event:FleetEvent) {
      guard(dir); requireRow(recordIO.validEvent(event));
      return ordinary(await append(revision,event));
    },
    nextActions(run:FleetRun|MigrationState,observed:readonly Home[],now:number):readonly Action[] {
      return migrationActions(checked(run),observed,now);
    },
  };
  async function begin(run:FleetRun|MigrationState,phase:Boundary,target=spec.hub) {
    checked(run);
    const {state} = await load();
    const prior = state.roots.find(r=>r.intent.step===phase && r.intent.target===target);
    if (prior) return prior.intent.action;
    const site = state.targets.find(t=>t.target===target);
    requireRow(site);
    const ordinal = site.history.length+state.roots.filter(r=>r.intent.target===target).length;
    const action = ports.actionId(spec.run,target,phase,specSha256,ordinal);
    await append(state.revision,{kind:"begin",target,step:phase,action});
    return action;
  }
  async function finish(parent:Digest,phase:Boundary,plan?:Pin) {
    const {state} = await load();
    const root = state.roots.find(r=>r.intent.action===parent);
    requireRow(root?.intent.step===phase);
    await append(state.revision,{kind:"finish",action:parent,pin:plan??null});
  }
  async function intent(request:ChildRequest,latch?:{revision:number;first:ApplyIntent}) {
    const child = structuredClone(request);
    const {parent,target,step,verb,sample} = child;
    const ordinal = migrationOrdinal(step,verb,sample);
    const action = ports.actionId(parent,target,verb,specSha256,ordinal);
    const reservation:Reservation = {...child,kind:"reserve",ordinal,action};
    let {state} = await load();
    if (latch) requireRow(verb==="db:apply" && state.revision===latch.revision && !state.firstApply && state.planned.length===state.children.length);
    const prior = state.planned.find(r=>r.parent===parent && r.target===target && r.ordinal===ordinal);
    if (prior) {
      requireRow(same(prior,reservation));
      if (state.children.some(c=>c.action===action)) return {action,fresh:false,ordinal};
    } else if (verb==="db:apply") {
      await append(state.revision,{kind:"child",action,reservation,...(latch?{first:latch.first}:{})});
      return {action,fresh:true,ordinal};
    } else state=await append(state.revision,reservation);
    await append(state.revision,{kind:"child",action});
    return {action,fresh:true,ordinal};
  }
  async function close(run:FleetRun|MigrationState,outcome:"trial-complete"|"trial-restored"|"apply-restored"|"completed") {
    const current=checked(run);
    await append(current.revision,outcome==='trial-restored'||outcome==='apply-restored'?{kind:'close',outcome,effects:recoveryEffects(current)}:{kind:'close',outcome});
  }
  return {retirement:ports.retirement,open,append,revoke,fleet,begin,finish,intent,close,
    applyState(run){const state=checked(run);requireApplyState(state);return state;},progress:(run:FleetRun|MigrationState)=>checked(run).progress,
    read:async()=>(await load()).state,
    stopped:(run,at)=>stopBarrier(checked(run),at),trial:run=>trialView(checked(run)),
    async firstApply(run) { checked(run); return (await load()).state.firstApply; },
    pending(parent,target) {
      requireRow(latest);
      const found = latest.pendingInputs.find(p=>p.parent===parent && p.pin.machine===target);
      return found ? {verb:found.verb,pin:structuredClone(found.pin)} : null;
    },
    producers(run) {
      checked(run); requireRow(latest && latest.revision>=run.revision);
      return structuredClone(latest.producers);
    },
  };
}
