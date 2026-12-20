import type { Pin, PrepareVerb, DbVerb, Cut, Driver, At, Cold, Inputs } from './deploy-migration';
export type { Pin, PrepareVerb, DbVerb, Cut, Driver, At, Cold, Inputs } from './deploy-migration';
import type { Inventory } from './deploy-ledger-sources';
export type { Inventory } from './deploy-ledger-sources';
import type { PlanScope } from './deploy-cut-approval';
export type { PlanScope } from './deploy-cut-approval';
import type { LedgerPlan, PlanIO } from './deploy-ledger-plan';
export type { LedgerPlan, PlanIO } from './deploy-ledger-plan';
import type { BackupPorts } from './deploy-ledger-backup';
export type { BackupPorts } from './deploy-ledger-backup';
import { createHash } from "node:crypto";
import type { MachineId } from "@spider/db-core/roam/types";

import { artifactPath, canonicalJson, strictFleetJson, type Artifact, type Site, type Request, type Provider } from "./deploy-wire";
import { publishEvidence } from "./fleet-observe";
import type { Observation } from "./fleet-observe";
import { discoverEnrolledSources, inventoryEvidence, type DiscoveryScope } from "./deploy-ledger-sources";
import { collectPart, makePlan, planScopeSha256 as scopeHash } from "./deploy-ledger-plan";
import { validRetireScopes, planScope as retainedPlanScope, type CutPin, type PlanPorts } from "./deploy-cut-approval";
import type { Approval } from "./deploy-release";

import { requireMigrationQuiet, type CensusResult } from "./deploy-roster";
import { requireMigrationRestarters, type InhibitionJournal, type RestarterCheck } from "./deploy-inhibit";
import { planSettlement, settleStores, type SettleArtifact, type SettleDeps } from "./store-settle";
import { observeLedgerWriters, type WriterIO } from "./deploy-ledger-writers";
import type { Session } from "./deploy-wire";

export type ScopeProjection = {retire?:PlanScope["retire"];cohort:readonly MachineId[];limits:Readonly<Record<MachineId,{partBytes:number;planBytes:number}>>};

export type TrialVerb = Exclude<PrepareVerb,"db:distribute"|"db:repeat"|"db:preflight">;
export type PreparationInput =
  | {version:1;verb:"db:inventory";pass:"before"}
  | {version:1;verb:"db:inventory";pass:"after";delivery:InhibitionJournal}
  | {version:1;verb:"db:settle"|"db:backup-a"|"db:streams";inventory:InhibitionJournal}
  | {version:1;verb:"db:backup-b";inventory:InhibitionJournal;previous:InhibitionJournal;delivery:InhibitionJournal}
  | {version:1;verb:"db:sync";index:InhibitionJournal}
  | {version:1;verb:"db:collect";inventory:InhibitionJournal;cohort:string}
  | {version:1;verb:"db:plan";parts:InhibitionJournal;limit:number};
export type PrepPorts = {
  readInputs:Inputs;cold:Cold;
  discover(site:Site):Promise<Inventory>;
  inventoryEvidence(site:Site,inventory:Inventory,at:At):Promise<Artifact>;
  readInventory(site:Site,ref:InhibitionJournal):Promise<Inventory>;
  settle?(site:Site,inventory:Inventory,at:At):Promise<Artifact>;
  backup(site:Site,inventory:Inventory,generation:"A"|"B",p:BackupPorts,at:At):Promise<Artifact>;
  verify(site:Site,pin:InhibitionJournal,untouched:readonly string[],p:BackupPorts,at:At):Promise<void>;
  backupPorts:BackupPorts;
  backupResult(site:Site,q:Request):Promise<InhibitionJournal>;
  syncAction(site:Site,q:Request,index:InhibitionJournal):Promise<Artifact>;
  streams(site:Site,inventory:Inventory,at:At):Promise<Artifact>;
  collect(site:Site,inventory:Inventory,cohort:string,pass:"first",at:At,scope:PlanScope):Promise<Artifact>;
  plan(site:Site,parts:readonly Pin[],limit:number,p:PlanIO,at:At,scope:PlanScope):Promise<LedgerPlan>;
  planIO:PlanIO;
  planScope(site:Site,q:Request):Promise<PlanScope>;
  readParts(site:Site,ref:InhibitionJournal):Promise<readonly Pin[]>;
  writePlan(site:Site,plan:LedgerPlan,at:At):Promise<Artifact>;
  observe(site:Site,q:Request,nonce:string,input:PreparationInput):Promise<Observation>;
};
export type SettlementBinding = {
  deps:SettleDeps;
  exclusion(site:Site,inventory:Inventory):Promise<void>;
  publish?(site:Site,at:At,result:SettleArtifact):Promise<Artifact>;
};
export type PreparationJoinPorts = Omit<PrepPorts,"discover"|"inventoryEvidence"|"collect"|"plan"|"planScope"|"settle"> & {
  settlement:SettlementBinding;
  approvedScope(site:Site):Promise<DiscoveryScope>;
  planBinding(site:Site,q:Request):Promise<{approval:Approval;pin:CutPin;cut:Cut;ports:PlanPorts}>;
};

export function bindColdCollector(cold:Cold):PrepPorts["collect"] {
  return async (site,inventory,cohort,pass,at,scope) => {
    const original = canonicalJson({site,inventory,cohort,pass,at,scope});
    const proof = await cold(site,at);
    requireMigrationQuiet(proof.census); requireMigrationRestarters(proof.restarters);
    if (canonicalJson({site,inventory,cohort,pass,at,scope}) !== original) return hold();
    return collectPart(site,inventory,cohort,pass,at,scope);
  };
}

export function bindColdPlanner(cold:Cold):PrepPorts["plan"] {
  return async (site,parts,limit,io,at,scope) => {
    const original = canonicalJson({site,parts,limit,at,scope});
    const methods = [io.materialize,io.verifyB,io.plan,io.confirm];
    const proof = await cold(site,at);
    requireMigrationQuiet(proof.census); requireMigrationRestarters(proof.restarters);
    if (canonicalJson({site,parts,limit,at,scope}) !== original ||
        methods.some((method,index) => method !== [io.materialize,io.verifyB,io.plan,io.confirm][index])) return hold();
    return makePlan(site,parts,limit,io,at,scope);
  };
}

export function bindRetainedPlanScope(planBinding:PreparationJoinPorts["planBinding"]):PrepPorts["planScope"] {
  return async (site,q) => {
    const original = canonicalJson({site,q});
    if (site.machine !== q.target) return hold();
    const binding = await planBinding(site,q);
    if (canonicalJson({site,q}) !== original) return hold();
    const scope = await retainedPlanScope(site.root,binding.approval,binding.pin,q.run,binding.cut,binding.ports);
    if (canonicalJson({site,q}) !== original) return hold();
    return scope;
  };
}

export async function publishSettlement(site:Site,at:At,result:SettleArtifact):Promise<Artifact> {
  if (at.slot!=='act') return hold();
  const name='settlement.json', bytes=Buffer.from(canonicalJson(result));
  publishEvidence(artifactPath(site,at.run,at.action,at.slot,name),bytes);
  return {name,sha256:createHash('sha256').update(bytes).digest('hex'),bytes:bytes.length};
}

export function bindLedgerWriterExclusion(ports:{saved(site:Site):Promise<readonly Session[]>;io(site:Site):Promise<WriterIO>}):SettlementBinding['exclusion'] {
  return async (site,inventory)=>{
    const seal=canonicalJson({site,inventory}), [saved,io]=await Promise.all([ports.saved(site),ports.io(site)]);
    const snapshot=await observeLedgerWriters(site,saved,inventory,io);
    if (canonicalJson({site,inventory})!==seal || snapshot.unknown!==0 || snapshot.unknownWriters?.length || snapshot.rosterProblems?.length ||
        snapshot.rows.length || snapshot.busy.length || snapshot.brokers.length || snapshot.holders.length || snapshot.auxiliaries.length ||
        snapshot.jobs.some(job=>job.active) || !digest(snapshot.coverage)) return hold();
  };
}

export function bindColdSettler(cold:Cold,binding:SettlementBinding):NonNullable<PrepPorts['settle']> {
  return async (site,inventory,at)=>{
    const seal=canonicalJson({site,inventory,at});
    const proof=await cold(site,at);
    requireMigrationQuiet(proof.census);requireMigrationRestarters(proof.restarters);
    await binding.exclusion(site,inventory);
    if (canonicalJson({site,inventory,at})!==seal) return hold();
    const plan=planSettlement([...inventory.stores],binding.deps);
    if (plan.entries.some(entry=>entry.kind==='hold')) return hold();
    const result=settleStores(plan.entries,binding.deps,plan.otherHuman);
    if (result.digest!==plan.digest || result.stopped || result.held.length || result.settled.length+result.clean.length!==inventory.stores.length) return hold();
    const after=await cold(site,at);
    requireMigrationQuiet(after.census);requireMigrationRestarters(after.restarters);
    await binding.exclusion(site,inventory);
    if (canonicalJson({site,inventory,at})!==seal) return hold();
    return (binding.publish ?? publishSettlement)(site,at,result);
  };
}

// The caller obtains both bindings from the authenticated run and enrollment.
export function bindPreparationPorts(input:PreparationJoinPorts):PrepPorts {
  const {approvedScope,planBinding,settlement,...ports} = input;
  return {...ports,settle:bindColdSettler(ports.cold,settlement),
    async discover(site) {
      const original = canonicalJson(site), scope = await approvedScope(site);
      if (canonicalJson(site) !== original) return hold();
      return discoverEnrolledSources(site,scope);
    },
    inventoryEvidence,
    collect:bindColdCollector(ports.cold),
    plan:bindColdPlanner(ports.cold),
    planScope:bindRetainedPlanScope(planBinding),
  };
}

export type BackupProof = {candidate:Pin;publication:Pin;observation:Pin};
export type SyncIntent = {target:MachineId;input:InhibitionJournal;ordinal:number};
export type BackupPair = {a:Pin;b:Pin};
export type CompletedPlan = {summary:InhibitionJournal;parts:readonly Pin[];scope:PlanScope};

// All methods must be bound to authenticated journal and producer evidence.
// None has a production default on this unjoined base.
export type PrepareBindings = {
  retire?(machine:MachineId):Promise<void>;
  cold(machine:MachineId):Promise<{census:CensusResult;restarters:RestarterCheck}>;
  input(target:MachineId,verb:PrepareVerb,ordinal:number,refs:readonly Pin[],scope?:PlanScope):Promise<InhibitionJournal>;
  transfer(source:Pin,target:MachineId):Promise<Pin>;
  pinBackups(generation:"A"|"B",candidates:readonly Pin[]):Promise<Pin>;
  observePins(generation:"A"|"B",candidates:readonly Pin[],published:Pin):Promise<Pin>;
  syncIntent(d:Driver):Promise<SyncIntent|null>;
  delivery(d:Driver,backups:readonly BackupProof[]):Promise<Pin>;
  compareInventory(machine:MachineId,first:Pin,second:Pin):Promise<void>;
  compareBackups(machine:MachineId,first:Pin,second:Pin,a:BackupProof,b:BackupProof):Promise<void>;
  scopeDocument(d:Driver):Promise<Buffer>;
  projectScope(value:unknown,cut:Cut):ScopeProjection;
  planScope(d:Driver):Promise<PlanScope>;
  completed(d:Driver):Promise<CompletedPlan|null>;
  verifyPlan(d:Driver,plan:LedgerPlan,parts:readonly Pin[],scope:PlanScope):Promise<void>;
  recover(d:Driver):Promise<void>;
};

const digest = (v:unknown):v is string => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
const uint = (v:unknown):v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const obj = (v:unknown):v is Record<string,unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const keys = (v:Record<string,unknown>,names:readonly string[]) => Object.keys(v).length === names.length && names.every(k=>Object.hasOwn(v,k));
const same = (a:unknown,b:unknown) => canonicalJson(a) === canonicalJson(b);
const hash = (b:string|Buffer) => createHash("sha256").update(b).digest("hex");

function hold():never {throw Error("preparation-held");}
function validArtifact(v:unknown):v is Artifact {
  return obj(v) && keys(v,["name","sha256","bytes"]) && typeof v.name === "string" && /^[a-z0-9-]{1,32}(\.[a-z0-9]{1,8})?$/.test(v.name) && digest(v.sha256) && uint(v.bytes);
}
function checkPin(pin:Pin,machine:MachineId,run:string,artifact?:Artifact):void {
  if (!pin || pin.machine !== machine || !pin.ref || !validArtifact(pin.ref.artifact) ||
      !pin.ref.from || pin.ref.from.run !== run || !digest(pin.ref.from.action) ||
      !(pin.ref.from.slot === "act" || pin.ref.from.slot === "in" || pin.ref.from.slot === "inputs" || /^observe-[a-f0-9]{32}$/.test(pin.ref.from.slot)) ||
      artifact && !same(pin.ref.artifact,artifact)) hold();
}
function distinct(a:Pin,b:Pin):boolean {return a.ref.from.action !== b.ref.from.action || a.ref.from.slot !== b.ref.from.slot;}
function checkCohort(d:Driver):MachineId[] {
  const sites = [...d.sites].sort(), spec = [...d.run.spec.machines].sort();
  if (d.cut.id !== "ledger-v15" || !["trial","apply"].includes(d.cut.mode) || !digest(d.cut.release) || !digest(d.cut.scope) ||
      !sites.length || new Set(sites).size !== sites.length || !sites.includes(d.run.spec.hub) || !same(sites,spec)) hold();
  return sites;
}
function checkProjection(scope:ScopeProjection,sites:readonly MachineId[]):void {
  if (!scope || !Array.isArray(scope.cohort) || !same([...scope.cohort].sort(),sites) || new Set(scope.cohort).size !== sites.length ||
      !obj(scope.limits) || !same(Object.keys(scope.limits).sort(),sites)) hold();
  for (const machine of sites) {
    const limits = scope.limits[machine];
    if (!limits || !keys(limits,["partBytes","planBytes"]) || !uint(limits.partBytes) || limits.partBytes === 0 ||
        !uint(limits.planBytes) || limits.planBytes === 0) hold();
  }
}
function checkScope(scope:PlanScope,sites:readonly MachineId[],run:string,backups?:Readonly<Record<MachineId,BackupPair>>):void {
  checkProjection(scope,sites);
  if (!obj(scope.backups) || !same(Object.keys(scope.backups).sort(),sites)) hold();
  const actions = new Set<string>();
  for (const machine of sites) {
    const pair = scope.backups[machine];
    if (!pair || !keys(pair,["a","b"])) hold();
    checkPin({machine,ref:pair.a},machine,run);
    checkPin({machine,ref:pair.b},machine,run);
    if (pair.a.from.slot !== "act" || pair.b.from.slot !== "act" || !distinct({machine,ref:pair.a},{machine,ref:pair.b}) ||
        backups && (!same(pair.a,backups[machine].a.ref) || !same(pair.b,backups[machine].b.ref))) hold();
    for (const action of [pair.a.from.action,pair.b.from.action]) {
      if (actions.has(action)) hold();
      actions.add(action);
    }
  }
}
function scopeProjection(scope:PlanScope):ScopeProjection {
  return {cohort:scope.cohort,limits:scope.limits,...(Object.hasOwn(scope,"retire")?{retire:scope.retire}:{})};
}
async function approvedScope(d:Driver,p:PrepareBindings,sites:readonly MachineId[]):Promise<ScopeProjection> {
  const bytes = await p.scopeDocument(d);
  if (!Buffer.isBuffer(bytes) || bytes.length > 1024*1024 || hash(bytes) !== d.cut.scope) return hold();
  const value = strictFleetJson(bytes), seal = canonicalJson(value);
  const projection = p.projectScope(value,d.cut);
  if (hash(bytes) !== d.cut.scope || canonicalJson(value) !== seal || !obj(projection) || !keys(projection,["cohort","limits"])) return hold();
  checkProjection(projection,sites);
  if (obj(value) && Object.hasOwn(value,"retire")) {
    if (!validRetireScopes(value.retire,sites)) return hold();
    return structuredClone({...projection,retire:value.retire});
  }
  return structuredClone(projection);
}
async function coldAll(d:Driver,p:PrepareBindings,sites:readonly MachineId[]):Promise<void> {
  for (const machine of sites) {
    await d.check();
    const proof = await p.cold(machine);
    requireMigrationQuiet(proof.census);
    requireMigrationRestarters(proof.restarters);
  }
}
async function effect(d:Driver,p:PrepareBindings,machine:MachineId,verb:PrepareVerb,ordinal:number,refs:readonly Pin[],scope?:PlanScope):Promise<Pin> {
  await d.check();
  const seal = canonicalJson({refs,scope:scope ?? null});
  const input = await p.input(machine,verb,ordinal,refs,scope);
  if (canonicalJson({refs,scope:scope ?? null}) !== seal) hold();
  checkPin({machine,ref:input},machine,d.run.spec.run);
  const result = await d.effect(machine,verb,input,ordinal);
  const origin = {machine,ref:result};
  checkPin(origin,machine,d.run.spec.run);
  if (origin.ref.from.slot !== "act") hold();
  return origin;
}
async function pinSet(d:Driver,p:PrepareBindings,sites:readonly MachineId[],generation:"A"|"B",candidates:Readonly<Record<MachineId,Pin>>):Promise<Record<MachineId,BackupProof>> {
  const hub = d.run.spec.hub, run = d.run.spec.run, proofs:Record<MachineId,BackupProof> = {};
  const set=sites.map(machine=>candidates[machine]), seal=canonicalJson(set);
  await d.check();
  const publication=await p.pinBackups(generation,set);
  if (canonicalJson(set)!==seal) hold();
  checkPin(publication,hub,run);
  if (publication.ref.from.slot!=="act" || set.some(candidate=>!distinct(publication,candidate))) hold();
  await d.check();
  const bound=canonicalJson({set,publication}), observation=await p.observePins(generation,set,publication);
  if (canonicalJson({set,publication})!==bound) hold();
  checkPin(observation,hub,run);
  if (observation.ref.from.action!==publication.ref.from.action || !/^observe-[a-f0-9]{32}$/.test(observation.ref.from.slot) || !distinct(observation,publication) ||
      set.some(candidate=>!distinct(observation,candidate))) hold();
  for (const machine of sites) proofs[machine]={candidate:candidates[machine],publication,observation};
  return proofs;
}
async function readPlan(d:Driver,p:PrepareBindings,completed:CompletedPlan,sites:readonly MachineId[]):Promise<InhibitionJournal> {
  const {summary,parts,scope} = completed, run = d.run.spec.run;
  checkScope(scope,sites,run);
  checkPin({machine:d.run.spec.hub,ref:summary},d.run.spec.hub,run);
  if (summary.artifact.bytes > 1024*1024 || parts.length !== sites.length) hold();
  const raw = await d.read(d.run.spec.hub,summary);
  if (!Buffer.isBuffer(raw) || raw.length !== summary.artifact.bytes || hash(raw) !== summary.artifact.sha256) hold();
  const value = strictFleetJson(raw);
  if (!obj(value) || !keys(value,["cohort","manifest","plan","confirm","parts","release","limit","scopeSha256","backups"]) ||
      canonicalJson(value) !== raw.toString("utf8") || value.cohort !== `ledger-${run}` || !validArtifact(value.manifest) ||
      !validArtifact(value.plan) || !digest(value.confirm) || value.release !== d.cut.release ||
      value.scopeSha256 !== scopeHash(scope) || value.limit !== Math.min(...sites.map(m=>scope.limits[m].planBytes)) ||
      !Array.isArray(value.parts) || value.parts.length !== sites.length || !obj(value.backups) || !same(Object.keys(value.backups).sort(),sites)) hold();
  if (value.manifest.bytes === 0 || value.manifest.bytes > 256*1024*1024 || value.plan.bytes === 0 ||
      value.plan.bytes > Math.min(...sites.map(m=>scope.limits[m].planBytes))) hold();
  for (let i=0;i<sites.length;i++) {
    const machine = sites[i], part = parts[i], saved = value.backups[machine];
    if (!part || part.machine !== machine || !validArtifact(part.ref?.artifact) || !same(part.ref.artifact,value.parts[i]) ||
        part.ref.artifact.bytes === 0 || part.ref.artifact.bytes > Math.min(scope.limits[machine].partBytes,128*1024*1024) || !obj(saved) || !keys(saved,["a","b"]) ||
        saved.a !== scope.backups[machine].a.artifact.sha256 || saved.b !== scope.backups[machine].b.artifact.sha256) hold();
    checkPin(part,machine,run);
    if (part.ref.from.slot !== "act") hold();
  }
  const checked:LedgerPlan = {cohort:`ledger-${run}`,manifest:value.manifest,plan:value.plan,confirm:value.confirm,
    parts:parts.map(part=>part.ref.artifact),release:d.cut.release,limit:Math.min(...sites.map(m=>scope.limits[m].planBytes)),
    scopeSha256:scopeHash(scope),backups:Object.fromEntries(sites.map(m=>[m,{a:scope.backups[m].a.artifact.sha256,b:scope.backups[m].b.artifact.sha256}]))};
  const seal = canonicalJson({value,checked,parts,scope,summary});
  await p.verifyPlan(d,checked,parts,scope);
  if (canonicalJson({value,checked,parts,scope,summary}) !== seal) hold();
  return summary;
}

function reference(v:unknown):v is InhibitionJournal {
  return obj(v) && keys(v,["artifact","from"]) && validArtifact(v.artifact) && obj(v.from) &&
    keys(v.from,["run","action","slot"]) && typeof v.from.run === "string" && digest(v.from.action) &&
    typeof v.from.slot === "string" && (v.from.slot === "act" || v.from.slot === "in" || /^observe-[a-f0-9]{32}$/.test(v.from.slot));
}
export function parsePreparationInputs(value:unknown):PreparationInput {
  if (!obj(value) || value.version !== 1 || typeof value.verb !== "string") return hold();
  switch (value.verb) {
    case "db:inventory":
      if (keys(value,["version","verb","pass"]) && value.pass === "before") return {version:1,verb:"db:inventory",pass:"before"};
      if (keys(value,["version","verb","pass","delivery"]) && value.pass === "after" && reference(value.delivery))
        return {version:1,verb:"db:inventory",pass:"after",delivery:value.delivery};
      break;
    case "db:backup-b":
      if (keys(value,["version","verb","inventory","previous","delivery"]) && reference(value.inventory) && reference(value.previous) && reference(value.delivery))
        return {version:1,verb:"db:backup-b",inventory:value.inventory,previous:value.previous,delivery:value.delivery};
      break;
    case "db:settle": case "db:backup-a": case "db:streams":
      if (keys(value,["version","verb","inventory"]) && reference(value.inventory)) return {version:1,verb:value.verb,inventory:value.inventory};
      break;
    case "db:sync":
      if (keys(value,["version","verb","index"]) && reference(value.index)) return {version:1,verb:"db:sync",index:value.index};
      break;
    case "db:collect":
      if (keys(value,["version","verb","inventory","cohort"]) && reference(value.inventory) &&
          typeof value.cohort === "string" && /^ledger-[0-9a-f-]{36}$/.test(value.cohort))
        return {version:1,verb:"db:collect",inventory:value.inventory,cohort:value.cohort};
      break;
    case "db:plan":
      if (keys(value,["version","verb","parts","limit"]) && reference(value.parts) && uint(value.limit) && value.limit > 0)
        return {version:1,verb:"db:plan",parts:value.parts,limit:value.limit};
  }
  return hold();
}
function actionAt(q:Request):At {
  return {run:q.run,action:q.action,slot:q.role === "act" ? "act" : `observe-${q.nonce.replaceAll("-","")}`};
}
async function workerCold(p:PrepPorts,site:Site,at:At):Promise<void> {
  const proof = await p.cold(site,at);
  requireMigrationQuiet(proof.census);
  requireMigrationRestarters(proof.restarters);
}
function providerInput(p:PrepPorts,site:Site,q:Request,verb:TrialVerb,role:"act"|"observe"):PreparationInput {
  if (site.machine !== q.target || q.role !== role || String(q.verb) !== verb || !digest(q.action)) return hold();
  const input = p.readInputs(site,q,parsePreparationInputs);
  if (input.verb !== verb) return hold();
  for (const value of Object.values(input)) if (reference(value) && value.from.run !== q.run) hold();
  return input;
}
async function workerScope(p:PrepPorts,site:Site,q:Request):Promise<PlanScope> {
  const scope = await p.planScope(site,q);
  if (!scope || !Array.isArray(scope.cohort)) return hold();
  const sites = [...scope.cohort].sort();
  checkScope(scope,sites,q.run);
  if (!sites.includes(site.machine)) hold();
  return scope;
}
export function preparationProviders(p:PrepPorts):ReadonlyMap<TrialVerb,Provider> {
  const verbs:readonly TrialVerb[] = [...(p.settle ? ['db:settle' as const] : []),"db:inventory","db:backup-a","db:sync","db:streams","db:backup-b","db:collect","db:plan"];
  const backupPorts:BackupPorts = {...p.backupPorts,cold:p.cold};
  return new Map(verbs.map(verb=>[verb,{
    async act(site:Site,q:Request):Promise<Artifact> {
      const input = providerInput(p,site,q,verb,"act"), at = actionAt(q);
      await workerCold(p,site,at);
      let result:Artifact;
      switch (input.verb) {
        case "db:inventory": result = await p.inventoryEvidence(site,await p.discover(site),at); break;
        case "db:settle":
          if (!p.settle) return hold();
          result=await p.settle(site,await p.readInventory(site,input.inventory),at); break;
        case "db:backup-a": case "db:backup-b": {
          const inventory = await p.readInventory(site,input.inventory);
          result = await p.backup(site,inventory,input.verb === "db:backup-a" ? "A" : "B",backupPorts,at);
          break;
        }
        case "db:sync": result = await p.syncAction(site,q,input.index); break;
        case "db:streams": result = await p.streams(site,await p.readInventory(site,input.inventory),at); break;
        case "db:collect": {
          if (input.cohort !== `ledger-${q.run}`) return hold();
          const scope = await workerScope(p,site,q), seal = canonicalJson(scope);
          const inventory = await p.readInventory(site,input.inventory);
          if (canonicalJson(scope) !== seal) return hold();
          result = await p.collect(site,inventory,input.cohort,"first",at,scope);
          if (canonicalJson(scope) !== seal || result.bytes === 0 || result.bytes > Math.min(scope.limits[site.machine].partBytes,128*1024*1024)) return hold();
          break;
        }
        case "db:plan": {
          if (site.role !== "hub") return hold();
          const scope = await workerScope(p,site,q), sites = [...scope.cohort].sort(), scopeSeal = canonicalJson(scope);
          if (input.limit !== Math.min(...sites.map(machine=>scope.limits[machine].planBytes))) return hold();
          const parts = await p.readParts(site,input.parts);
          if (canonicalJson(scope) !== scopeSeal || parts.length !== sites.length) return hold();
          for (let i=0;i<sites.length;i++) {
            const part = parts[i];
            if (!part || part.machine !== sites[i]) return hold();
            checkPin(part,part.machine,q.run);
            if (part.ref.from.slot !== "act" || part.ref.artifact.bytes === 0 || part.ref.artifact.bytes > Math.min(scope.limits[part.machine].partBytes,128*1024*1024)) return hold();
          }
          const partsSeal = canonicalJson(parts);
          const plan = await p.plan(site,parts,input.limit,p.planIO,at,scope);
          if (canonicalJson(scope) !== scopeSeal || canonicalJson(parts) !== partsSeal) return hold();
          result = await p.writePlan(site,plan,at);
          if (canonicalJson(scope) !== scopeSeal || canonicalJson(parts) !== partsSeal) return hold();
          break;
        }
      }
      if (!validArtifact(result)) return hold();
      return result;
    },
    async observe(site:Site,q:Request,nonce:string):Promise<Observation> {
      const input = providerInput(p,site,q,verb,"observe"), at = actionAt(q);
      if (nonce !== q.nonce) return hold();
      await workerCold(p,site,at);
      if (input.verb === "db:backup-a" || input.verb === "db:backup-b") {
        const inventory = await p.readInventory(site,input.inventory), result = await p.backupResult(site,q);
        checkPin({machine:site.machine,ref:result},site.machine,q.run);
        if (result.from.action !== q.action || result.from.slot !== "act") return hold();
        const untouched = [...new Set([...inventory.state,...inventory.sources.transcriptRoots])];
        await p.verify(site,result,untouched,backupPorts,at);
      }
      await workerCold(p,site,at);
      const observed = await p.observe(site,q,nonce,input);
      if (!observed || observed.action !== q.action || observed.target !== q.target || observed.job !== nonce ||
          !uint(observed.at) || observed.at < q.intentAt || !digest(observed.digest) || !obj(observed.facts)) return hold();
      return observed;
    },
  }]));
}

function boundDriver(base:Driver):{driver:Driver;check:()=>void} {
  const snapshot = () => canonicalJson({cut:base.cut,sites:base.sites,spec:base.run.spec,
    ...(base.run.specSha256 === undefined ? {} : {specSha256:base.run.specSha256})});
  const initial = snapshot(), check = () => {if (snapshot() !== initial) hold();};
  const driver:Driver = {...base,
    async check() {check(); await base.check(); check();},
    async effect(target,verb,input,ordinal) {check(); const result = await base.effect(target,verb,input,ordinal); check(); return result;},
    async read(target,ref) {check(); const result = await base.read(target,ref); check(); return result;},
    async transfer(from,to,ref) {check(); const result = await base.transfer(from,to,ref); check(); return result;},
  };
  return {driver,check};
}

async function runPreparation(original:Driver,p:PrepareBindings):Promise<InhibitionJournal> {
  const bound = boundDriver(original), d = bound.driver;
  const sites = checkCohort(d), run = d.run.spec.run, hub = d.run.spec.hub;
  const approved = await approvedScope(d,p,sites);
  bound.check();
  const prior = await p.completed(d);
  bound.check();
  if (prior) {
    if (!same(scopeProjection(prior.scope),approved)) hold();
    const result = await readPlan(d,p,prior,sites); bound.check(); return result;
  }
  await coldAll(d,p,sites);
  const first:Record<MachineId,Pin> = {}, second:Record<MachineId,Pin> = {};
  const a:Record<MachineId,Pin> = {}, b:Record<MachineId,Pin> = {};
  for (const machine of sites) first[machine] = await effect(d,p,machine,"db:inventory",0,[]);
  if (d.run.spec.version===3 && d.run.spec.retirement===1) {
    if (!p.retire) return hold();
    await coldAll(d,p,sites);
    for (const machine of sites) {await d.check(); await p.retire(machine); bound.check();}
  }
  for (const machine of sites) await effect(d,p,machine,"db:settle",0,[first[machine]]);
  for (const machine of sites) a[machine] = await effect(d,p,machine,"db:backup-a",0,[first[machine]]);
  const aProof = await pinSet(d,p,sites,"A",a);
  await coldAll(d,p,sites);
  await d.check();
  const deliveryInputs = sites.map(machine=>aProof[machine]), deliverySeal = canonicalJson(deliveryInputs);
  const savedSync = await p.syncIntent(d);
  bound.check();
  if (savedSync) {
    if (savedSync.target !== hub || !uint(savedSync.ordinal)) hold();
    checkPin({machine:hub,ref:savedSync.input},hub,run);
  }
  let syncAction = savedSync ? canonicalJson({target:savedSync.target,verb:"db:sync",input:savedSync.input,ordinal:savedSync.ordinal}) : undefined;
  const syncDriver:Driver = {...d,async effect(target,verb,input,ordinal) {
    if (!sites.includes(target) || (verb !== "db:sync" && verb !== "db:streams")) return hold();
    if (verb === "db:sync") {
      const action = canonicalJson({target,verb,input,ordinal});
      if (target !== hub || syncAction !== undefined && syncAction !== action) return hold();
      syncAction = action;
    }
    return d.effect(target,verb,input,ordinal);
  }};
  const delivery = await p.delivery(syncDriver,deliveryInputs);
  if (canonicalJson(deliveryInputs) !== deliverySeal) hold();
  bound.check();
  checkPin(delivery,hub,run);
  if (!/^observe-[a-f0-9]{32}$/.test(delivery.ref.from.slot)) hold();
  await coldAll(d,p,sites);
  for (const machine of sites) second[machine] = await effect(d,p,machine,"db:inventory",1,[delivery]);
  for (const machine of sites) {
    await d.check();
    const seal = canonicalJson([first[machine],second[machine]]);
    await p.compareInventory(machine,first[machine],second[machine]);
    if (canonicalJson([first[machine],second[machine]]) !== seal) hold();
  }
  for (const machine of sites) b[machine] = await effect(d,p,machine,"db:backup-b",0,[second[machine],a[machine],delivery]);
  const bProof = await pinSet(d,p,sites,"B",b);
  const backups:Record<MachineId,BackupPair> = {};
  for (const machine of sites) {
    await d.check();
    const seal = canonicalJson([first[machine],second[machine],aProof[machine],bProof[machine]]);
    await p.compareBackups(machine,first[machine],second[machine],aProof[machine],bProof[machine]);
    if (canonicalJson([first[machine],second[machine],aProof[machine],bProof[machine]]) !== seal) hold();
    backups[machine] = {a:a[machine],b:b[machine]};
  }
  const backupSeal = canonicalJson(backups), scope = await p.planScope(d);
  bound.check();
  if (canonicalJson(backups) !== backupSeal || !same(scopeProjection(scope),approved)) hold();
  checkScope(scope,sites,run,backups);
  await coldAll(d,p,sites);
  const originals:Record<MachineId,Pin> = {}, parts:Pin[] = [], planRefs:Pin[] = [];
  for (const machine of sites) {
    const part = await effect(d,p,machine,"db:collect",0,[second[machine],a[machine],b[machine]],scope);
    if (part.ref.artifact.bytes === 0 || part.ref.artifact.bytes > Math.min(scope.limits[machine].partBytes,128*1024*1024)) hold();
    originals[machine] = part;
  }
  for (const machine of sites) {
    const part = originals[machine];
    await d.check();
    const seal = canonicalJson(part);
    const local = machine === hub ? part : await p.transfer(part,hub);
    bound.check();
    if (canonicalJson(part) !== seal) hold();
    checkPin(local,hub,run,part.ref.artifact);
    if (local.ref.from.slot !== (machine === hub ? "act" : "in")) hold();
    parts.push(part);
    planRefs.push(part,local);
  }
  await coldAll(d,p,sites);
  const plan = await effect(d,p,hub,"db:plan",0,planRefs,scope);
  const result = await readPlan(d,p,{summary:plan.ref,parts,scope},sites);
  bound.check();
  return result;
}

/** Coordinate only through the first plan. Restoration belongs to B09t/A21. */
export async function prepareLedger(d:Driver,p?:PrepareBindings):Promise<InhibitionJournal> {
  if (!p) return hold();
  try {return await runPreparation(d,p);}
  catch (error) {
    const recovery:Driver = {...d,async effect() {return hold();}};
    try {await p.recover(recovery);}
    catch {throw Error("preparation-recovery-held");}
    throw error;
  }
}
