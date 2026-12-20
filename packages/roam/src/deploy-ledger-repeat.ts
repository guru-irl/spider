import type { MachineId } from "@spider/db-core/roam/types";
import type { Digest, FleetRun } from "./fleet-record";
import type { Artifact, Request, Site, Stage } from "./deploy-wire";
import type { Observation } from "./fleet-observe";
import type { CensusResult } from "./deploy-roster";
import { requireMigrationRestarters, type InhibitionJournal, type RestarterCheck } from "./deploy-inhibit";
import { requireMigrationQuiet } from "./deploy-roster";

export type Cut = {id:"ledger-v15"; mode:"trial"|"apply"; attempt:string; approval:Digest; scope:Digest; release:Digest;
  old:Readonly<Record<MachineId,Digest>>; helper:Digest; policy:Digest; window:{start:number;end:number}; environment:"isolated"|"live"};
export type DbVerb = "db:inventory"|"db:backup-a"|"db:sync"|"db:streams"|"db:backup-b"|"db:collect"|"db:plan"|"db:distribute"|"db:repeat"|"db:preflight"|"db:apply"|"db:export"|"db:proof"|"db:committed";
export type Driver = {run:FleetRun;cut:Cut;sites:readonly MachineId[];effect(target:MachineId,verb:DbVerb,input:Artifact,ordinal:number):Promise<Artifact>;
  read(target:MachineId,ref:Artifact):Promise<Buffer>;transfer(from:MachineId,to:MachineId,ref:Artifact):Promise<Artifact>;check():Promise<void>};
export type LedgerPlan = {cohort:string;manifest:Artifact;plan:Artifact;confirm:Digest;parts:readonly Artifact[];release:Digest;limit:number};
export type Unit = {id:string;machine:MachineId;pass:"base"|"repo";files:readonly string[];requires:readonly string[];exports:readonly string[]};
export type Baseline = {plan:LedgerPlan;units:readonly Unit[];parts:readonly {machine:MachineId;artifact:Artifact}[]};
export type RepeatKind = "distribute"|"inventory"|"collect"|"plan"|"preflight";
export type RepeatContext = {pin:Artifact;baseline:Baseline;scans:ReadonlyMap<MachineId,Artifact>;parts:ReadonlyMap<MachineId,Artifact>;repeated?:LedgerPlan};
export type MigrationPhase = Request["step"]|"prepare"|"seal"|"convert"|"ready";
export type MigrationRequest = Omit<Request,"step"|"verb"> & {step:MigrationPhase;verb:MigrationPhase|DbVerb;inputsSha256:Digest|null};
export type RepeatProvider = {act(site:Site,q:MigrationRequest):Promise<Artifact>;observe(site:Site,q:MigrationRequest,nonce:string):Promise<Observation>};
export type Inputs = <T>(site:Site,q:MigrationRequest,parse:(v:unknown)=>T)=>T;
export type DistributionInput = {version:1;kind:"distribute";index:InhibitionJournal};
export type RepeatInput = {version:1;kind:"collect"|"plan";index:InhibitionJournal};
export type PreflightInput = {version:1;kind:"preflight";index:InhibitionJournal};
export type RepeatProviderPorts = {
  // Each operation must authenticate the bounded index and each indexed
  // origin before materializing large files through the transfer port.
  cold(site:Site,at:Stage["manifest"]["from"]):Promise<{census:CensusResult;restarters:RestarterCheck}>;
  distribute(site:Site,q:MigrationRequest,input:DistributionInput):Promise<Artifact>;
  repeat(site:Site,q:MigrationRequest,input:RepeatInput):Promise<Artifact>;
  preflight(site:Site,q:MigrationRequest,input:PreflightInput):Promise<Artifact>;
  observe(site:Site,q:MigrationRequest,nonce:string,input:DistributionInput|RepeatInput|PreflightInput):Promise<Observation>;
};
const obj = (v:unknown):v is Record<string,unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const shape = (v:unknown,keys:readonly string[]):v is Record<string,unknown> => obj(v) && Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v,k));
const hash = (v:unknown):v is string => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
function ref(v:unknown,run:string):v is InhibitionJournal {
  if (!shape(v,["artifact","from"]) || !shape(v.artifact,["name","sha256","bytes"]) || !shape(v.from,["run","action","slot"])) return false;
  return typeof v.artifact.name === "string" && /^[a-z0-9-]{1,32}(\.[a-z0-9]{1,8})?$/.test(v.artifact.name) && hash(v.artifact.sha256) &&
    Number.isSafeInteger(v.artifact.bytes) && typeof v.artifact.bytes === "number" && v.artifact.bytes >= 0 && !Object.is(v.artifact.bytes,-0) &&
    v.from.run === run && hash(v.from.action) && typeof v.from.slot === "string" &&
    (v.from.slot === "act" || v.from.slot === "in" || /^observe-[a-f0-9]{32}$/.test(v.from.slot));
}
function parseProviderInput(v:unknown,run:string,verb:MigrationRequest["verb"]):DistributionInput|RepeatInput|PreflightInput {
  if (!obj(v) || v.version !== 1) throw Error("invalid-input");
  const allowed = verb === "db:distribute" ? v.kind === "distribute" : verb === "db:repeat" ?
    v.kind === "collect" || v.kind === "plan" : verb === "db:preflight" && v.kind === "preflight";
  if (!allowed || !shape(v,["version","kind","index"]) || !ref(v.index,run) || v.index.artifact.bytes > 1024 * 1024) throw Error("invalid-input");
  return v as DistributionInput|RepeatInput|PreflightInput;
}
export function createRepeatProviders(p:RepeatProviderPorts):(read:Inputs)=>ReadonlyMap<"db:distribute"|"db:repeat"|"db:preflight",RepeatProvider> {
  return read => {
    const provider = (verb:"db:distribute"|"db:repeat"|"db:preflight"):RepeatProvider => {
      async function ready(site:Site,q:MigrationRequest,role:"act"|"observe",nonce:string) {
        if (q.target !== site.machine || q.role !== role || q.verb !== verb || q.nonce !== nonce ||
            !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(nonce) ||
            q.step !== (verb === "db:distribute" ? "prepare" : "convert") || !hash(q.inputsSha256)) throw Error("invalid-input");
        const input = read(site,q,v => parseProviderInput(v,q.run,verb));
        const at = {run:q.run,action:q.action,slot:role === "act" ? "act" : `observe-${nonce.replaceAll("-","")}`};
        const fresh = await p.cold(site,at);
        requireMigrationQuiet(fresh.census);
        requireMigrationRestarters(fresh.restarters);
        return input;
      }
      return {
        async act(site,q) {
          const input = await ready(site,q,"act",q.nonce);
          if (input.kind === "distribute") return p.distribute(site,q,input);
          if (input.kind === "preflight") return p.preflight(site,q,input);
          return p.repeat(site,q,input);
        },
        async observe(site,q,nonce) {
          const input = await ready(site,q,"observe",nonce);
          return p.observe(site,q,nonce,input);
        },
      };
    };
    return new Map([["db:distribute",provider("db:distribute")],["db:repeat",provider("db:repeat")],["db:preflight",provider("db:preflight")]]);
  };
}
export type RepeatPorts = {
  // These ports reopen only journal-bound producer actions. The baseline uses
  // the real plan parser and ordering algorithm; no name or digest search.
  baseline(d:Driver,pin:Artifact):Promise<Baseline>;
  // Verify the exact plan and part were distributed under the prepare parent.
  distributed(d:Driver,site:MachineId,pin:Artifact):Promise<void>;
  // Require a fresh settled seal observation, including exclusion of old sync.
  sealed(d:Driver,site:MachineId):Promise<void>;
  // Publish canonical inputs and a bounded index with explicit origins.
  input(d:Driver,site:MachineId,kind:RepeatKind,context:RepeatContext):Promise<Artifact>;
  // Check fresh strict census, restarters, inventory, transcripts and B pin.
  scan(d:Driver,site:MachineId,ref:Artifact):Promise<void>;
  // Verify exact part bytes and the real repeated manifest and plan parsers.
  part(d:Driver,site:MachineId,ref:Artifact):Promise<Artifact>;
  repeatedPlan(d:Driver,site:MachineId,ref:Artifact):Promise<LedgerPlan>;
  preflight(d:Driver,site:MachineId,ref:Artifact):Promise<{machine:MachineId;partDigest:Digest;planDigest:Digest;releaseDigest:Digest}>;
  comparePlans(first:LedgerPlan,repeat:LedgerPlan):void;
};
const sameArtifact = (a:Artifact,b:Artifact) => a.sha256 === b.sha256 && a.bytes === b.bytes;
function assertBaseline(d:Driver,b:Baseline):void {
  const sites = new Set(d.sites);
  if (d.cut.id !== "ledger-v15" || d.cut.mode !== "apply" || d.run.spec.schema !== 15 || !sites.size || sites.size !== d.sites.length ||
      Object.keys(d.cut.old).length !== sites.size || [...sites].some(m => !hash(d.cut.old[m])) ||
      !sites.has(d.run.spec.hub) || d.run.spec.machines.length !== sites.size ||
      new Set(d.run.spec.machines).size !== sites.size || d.run.spec.machines.some(m => !sites.has(m)) || b.plan.cohort !== `ledger-${d.run.spec.run}` ||
      b.plan.release !== d.cut.release || d.cut.release !== d.run.spec.releaseSha256 ||
      b.parts.length !== sites.size || new Set(b.parts.map(p => p.machine)).size !== sites.size ||
      b.parts.some(p => !sites.has(p.machine)) || b.plan.parts.length !== sites.size ||
      b.units.some(u => !sites.has(u.machine)) || new Set(b.units.map(u => u.id)).size !== b.units.length) throw Error("invalid-baseline");
  const unmatched = [...b.plan.parts];
  for (const part of b.parts) {
    const index = unmatched.findIndex(a => sameArtifact(a,part.artifact));
    if (index < 0) throw Error("invalid-baseline");
    unmatched.splice(index,1);
  }
}
function samePlan(first:LedgerPlan,repeat:LedgerPlan):boolean {
  return first.cohort === repeat.cohort && first.confirm === repeat.confirm && first.release === repeat.release &&
    first.limit === repeat.limit && sameArtifact(first.manifest,repeat.manifest) && sameArtifact(first.plan,repeat.plan) &&
    first.parts.length === repeat.parts.length && first.parts.every((a,i) => sameArtifact(a,repeat.parts[i]));
}
export function createRepeatLedger(p:RepeatPorts):{
  distributeLedger(d:Driver,pin:Artifact):Promise<void>;
  repeatLedger(d:Driver,pin:Artifact):Promise<{plan:LedgerPlan;units:readonly Unit[]}>;
} {
  async function context(d:Driver,pin:Artifact):Promise<RepeatContext> {
    await d.check();
    const baseline = await p.baseline(d,pin);
    assertBaseline(d,baseline);
    return {pin,baseline,scans:new Map(),parts:new Map()};
  }
  return {
    async distributeLedger(d,pin) {
      const c = await context(d,pin);
      for (const [ordinal,site] of d.sites.entries()) {
        await d.check();
        await d.effect(site,"db:distribute",await p.input(d,site,"distribute",c),ordinal);
      }
    },
    async repeatLedger(d,pin) {
      const c = await context(d,pin);
      for (const site of d.sites) {
        await d.check();
        await p.distributed(d,site,pin);
      }
      for (const site of d.sites) {
        await d.check();
        await p.sealed(d,site);
      }
      const scans = new Map<MachineId,Artifact>(), parts = new Map<MachineId,Artifact>();
      const progress:RepeatContext = {...c,scans,parts};
      for (const [ordinal,site] of d.sites.entries()) {
        await d.check();
        const receipt = await d.effect(site,"db:inventory",await p.input(d,site,"inventory",progress),ordinal);
        await p.scan(d,site,receipt);
        scans.set(site,receipt);
      }
      for (const [ordinal,site] of d.sites.entries()) {
        await d.check();
        const receipt = await d.effect(site,"db:repeat",await p.input(d,site,"collect",progress),ordinal);
        const part = await p.part(d,site,receipt);
        const prior = c.baseline.parts.find(item => item.machine === site);
        if (!prior || !sameArtifact(prior.artifact,part)) throw Error("part-drift");
        parts.set(site,part);
      }
      const hub = d.run.spec.hub;
      await d.check();
      const receipt = await d.effect(hub,"db:repeat",await p.input(d,hub,"plan",progress),d.sites.length);
      const repeated = await p.repeatedPlan(d,hub,receipt);
      if (!samePlan(c.baseline.plan,repeated)) throw Error("plan-drift");
      p.comparePlans(c.baseline.plan,repeated);
      const prepared = {...progress,repeated};
      for (const [ordinal,site] of d.sites.entries()) {
        await d.check();
        const result = await d.effect(site,"db:preflight",await p.input(d,site,"preflight",prepared),ordinal);
        const evidence = await p.preflight(d,site,result);
        if (evidence.machine !== site || evidence.partDigest !== parts.get(site)?.sha256 ||
            evidence.planDigest !== repeated.confirm || evidence.releaseDigest !== repeated.release) throw Error("preflight-drift");
      }
      return {plan:repeated,units:c.baseline.units};
    },
  };
}
