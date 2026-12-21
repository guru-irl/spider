import {helperPins} from './deploy-helper-fixture';
import {execFileSync} from 'node:child_process';
import {chmodSync,existsSync} from 'node:fs';
import {createHash} from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished } from "vitest";
import { canonicalJson, type Artifact, type Provider, type Request, type Site } from "../deploy-wire";
import { parsePreparationInputs, bindColdSettler, bindPreparationPorts, checkPostSyncSettlement, readJournaledSettlementList, readJournaledWriterCensus, publishSettlement, prepareLedger, preparationProviders, type Driver, type PrepareBindings, type PrepPorts, type Pin, type BackupProof, type PlanScope, type ScopeProjection, type CompletedPlan } from "../deploy-ledger-prepare";
import { bindJournalPreparation, bindJournalTrial } from "../deploy-ledger-journal-bindings";
import type { FleetRun } from "../fleet-record";

const hash = (value:string | Buffer) => createHash("sha256").update(value).digest("hex");
const machines = Array.from({length:8},(_,i) => `00000000-0000-4000-8000-${String(i+1).padStart(12,"0")}`);
const run = "00000000-0000-4000-8000-000000000100";
const release = hash("release");
const sameArtifact = (a:Artifact,b:Artifact) => canonicalJson(a) === canonicalJson(b);

type Command = {target:string;verb:string;ordinal:number;refs:readonly Pin[];scope?:PlanScope};

function fixture(reverseScope = false) {
  const log:string[] = [], bytes = new Map<string,Buffer>(), inputs = new Map<string,Command>();
  const origins:Pin[] = [], outputs = new Map<string,Pin["ref"]>(), publications = new Map<string,Pin>(), producerPins = new Map<string,Pin>(), observedPins = new Set<string>();
  const abandoned:string[] = [], copied:string[] = [];
  let transferAttempt = 0, observationAttempt = 0, savedDelivery:Pin|null = null;
  let savedSync:{target:string;input:Pin["ref"];ordinal:number}|null = null;
  let badCoverage = false, missingB = false, stale = false, interrupted = false, falseObservation = false, noDeliveryProof = false, changeCut = false, wrongScope = false, emptyPlan = false, extraPart = false, unsafeDelivery = false, requirePinProof = false, extraSync = false, boxSync = false, newSyncAfterReopen = false, strictOrigins = false, requireProducerTransfer = false;
  const limits = Object.fromEntries(machines.map(m=>[m,{partBytes:128*1024*1024,planBytes:1024*1024}]));
  const old = Object.fromEntries(machines.map(m=>[m,hash(`old:${m}`)]));
  const approvedMachines = reverseScope ? [...machines].reverse() : machines;
  const scopeDocument = {cohort:approvedMachines.map(id=>({id,core:`core-${machines.indexOf(id)}`})),limits,release,old,helperManifestSha256:'a'.repeat(64),helper:helperPins(approvedMachines,hash("helper")),policy:hash("policy"),window:{start:0,end:1}};
  const scopeBytes = Buffer.from(canonicalJson(scopeDocument));
  let completed:CompletedPlan|null = null;
  const origin = (machine:string,ref:Pin["ref"]) => origins.find(p=>p.machine===machine && canonicalJson(p.ref)===canonicalJson(ref));
  function artifact(name:string,value:unknown):Artifact {
    const body = Buffer.from(canonicalJson(value));
    const result = {name,sha256:hash(body),bytes:body.length};
    bytes.set(result.sha256,body);
    return result;
  }
  function pin(machine:string,a:Artifact,label:string):Pin {
    const result = {machine,ref:{artifact:a,from:{run,action:hash(label),slot:"act"}}};
    origins.push(result);
    return result;
  }
  function copyPart(source:Pin,to:string):Pin {
    log.push(`transfer:${source.machine}`);
    const label = `transfer:${source.machine}:${source.ref.from.action}:${++transferAttempt}`, action = hash(label);
    if (interrupted) {abandoned.push(action); throw Error("partial-transfer");}
    const copy = pin(to,source.ref.artifact,label);
    copy.ref.from.slot = "in"; copied.push(action);
    return copy;
  }
  const driver:Driver = {
    run:{spec:{run,hub:machines[0],machines}} as unknown as FleetRun,
    cut:{id:"ledger-v15",mode:"trial",release,scope:hash(scopeBytes),attempt:run,approval:hash("approval"),old,helperManifestSha256:'a'.repeat(64),helper:helperPins(machines,hash("helper")),policy:hash("policy"),window:{start:0,end:1},environment:"isolated"}, sites:machines,
    async check() { log.push("check"); },
    async read(machine:string,ref:Pin["ref"]) { if (!origin(machine,ref)) throw Error("missing-origin"); const result = bytes.get(ref.artifact.sha256); if (!result) throw Error("missing"); return result; },
    async transfer(from:string,to:string,ref:Pin["ref"]) {
      if (requireProducerTransfer) throw Error("artifact-only-transfer");
      const source = origin(from,ref);
      if (!source) throw Error("missing-source");
      return copyPart(source,to).ref;
    },
    async effect(target:string,verb:string,input:Pin["ref"],ordinal = 0) {
      const command = inputs.get(input.artifact.sha256);
      if (!origin(target,input) || !command || command.target !== target || command.verb !== verb || command.ordinal !== ordinal) throw Error("wrong-input");
      const id = `${target}:${verb}:${ordinal}:${input.artifact.sha256}`;
      const old = outputs.get(id);
      if (old) { log.push(`reopen:${verb}:${target}:${ordinal}`); return old; }
      log.push(`${verb}:${target}:${ordinal}`);
      if (verb === "db:sync" && !savedSync) savedSync = {target,input,ordinal};
      let value:unknown = {target,verb,ordinal};
      if (verb === "db:plan") {
        const scope = command.scope;
        if (!scope) throw Error("missing-scope");
        value = {cohort:`ledger-${run}`,manifest:artifact("manifest.json",{manifest:true}),plan:emptyPlan ? {name:"plan.json",sha256:hash(""),bytes:0} : artifact("plan.json",{plan:true}),
          confirm:hash("confirmation"),parts:[...command.refs.filter((_,i)=>i%2 === 0).map(x=>x.ref.artifact),...(extraPart ? [command.refs[0].ref.artifact] : [])],release,
          limit:Math.min(...machines.map(m=>scope.limits[m].planBytes)),scopeSha256:hash(canonicalJson({...scope,cohort:[...scope.cohort].sort()})),
          backups:Object.fromEntries(machines.map(m=>[m,{a:scope.backups[m].a.artifact.sha256,b:scope.backups[m].b.artifact.sha256}]))};
      }
      const result = artifact(verb === "db:plan" ? "summary.json" : `${verb.slice(3)}-${ordinal}.json`,value);
      const produced = pin(target,result,id);
      outputs.set(id,produced.ref);
      if (verb === "db:backup-a" || verb === "db:backup-b") producerPins.set(`${target}:${verb}`,produced);
      if (verb === "db:plan") {
        if (!command.scope) throw Error("missing-scope");
        completed = {summary:produced.ref,parts:command.refs.filter((_,i)=>i%2 === 0),scope:command.scope};
      }
      return produced.ref;
    },
  };
  const control:PrepareBindings = {
    async cold(machine:string) {
      log.push(`cold:${machine}`);
      return {census:{valid:true,strictness:"migration",unknown:stale ? 1 : 0,homes:[],turns:[],busy:[],writers:artifact("writers.json",{})},
        restarters:{strictness:"migration",ok:true}};
    },
    async input(target:string,verb:string,ordinal:number,refs:readonly Pin[],scope?:PlanScope) {
      if (strictOrigins && verb === "db:plan") {
        if (refs.length !== machines.length*2) throw Error("missing-transfer-origins");
        for (let i=0;i<machines.length;i++) if (refs[2*i].machine !== machines[i] || refs[2*i].ref.from.slot !== "act" ||
            refs[2*i+1].machine !== machines[0] || refs[2*i+1].ref.from.slot !== (i === 0 ? "act" : "in") ||
            !sameArtifact(refs[2*i].ref.artifact,refs[2*i+1].ref.artifact)) throw Error("wrong-transfer-origin");
      }
      const command = {target,verb,ordinal,refs,...(scope ? {scope} : {})};
      const data = artifact("inputs.json",command); inputs.set(data.sha256,command);
      const ref = pin(target,data,`input:${target}:${verb}:${ordinal}`); ref.ref.from.slot = "inputs"; return ref.ref;
    },
    async transfer(source:Pin,target:string) {return copyPart(source,target);},
    async pinBackups(generation,candidates) {
      const prior = publications.get(generation);
      if (prior) {log.push(`reopen-pin:${generation}`); return prior;}
      log.push(`pin:${generation}`);
      const saved = pin(machines[0],artifact("pin.json",{generation,candidates}),`pin:${generation}`);
      publications.set(generation,saved);
      return saved;
    },
    async observePins(generation,candidates,published) {
      log.push(`readback:${generation}`);
      if (missingB && generation === "B") throw Error("missing-pin");
      const result = pin(machines[0],artifact("readback.json",{generation,candidates,published}),`readback:${generation}`);
      result.ref.from.action=published.ref.from.action;
      if (!falseObservation) result.ref.from.slot = `observe-${hash(String(++observationAttempt)).slice(0,32)}`;
      for (const candidate of candidates) observedPins.add(`${generation}:${candidate.machine}`);
      return result;
    },
    async syncIntent() {return savedSync;},
    async delivery(d:Driver,backups:readonly BackupProof[]) {
      if (savedDelivery && newSyncAfterReopen) {
        const next = await control.input(machines[0],"db:sync",1,backups.map(item=>item.candidate));
        await d.effect(machines[0],"db:sync",next,1);
        return savedDelivery;
      }
      if (savedDelivery) {log.push("reopen-delivery"); return savedDelivery;}
      log.push("delivery");
      if (backups.length !== machines.length) throw Error("missing-backup");
      if (requirePinProof && backups.some(item=>!item.observation || !item.publication)) throw Error("missing-observation");
      const input = await control.input(machines[0],"db:sync",0,backups.map(item=>item.candidate));
      if (unsafeDelivery) await d.effect(machines[0],"db:apply",input,0);
      if (boxSync) {
        const boxInput = await control.input(machines[1],"db:sync",0,backups.map(item=>item.candidate));
        await d.effect(machines[1],"db:sync",boxInput,0);
      }
      await d.effect(machines[0],"db:sync",input,0);
      if (extraSync) {
        const next = await control.input(machines[0],"db:sync",1,backups.map(item=>item.candidate));
        await d.effect(machines[0],"db:sync",next,1);
      }
      for (let sample=0;sample<2;sample++) for (const machine of machines) {
        const streams = await control.input(machine,"db:streams",sample,[]);
        await d.effect(machine,"db:streams",streams,sample);
      }
      if (noDeliveryProof) return undefined as unknown as Pin;
      const proof = pin(machines[0],artifact("delivery.json",{backups}),"delivery-observation");
      proof.ref.from.slot = `observe-${"b".repeat(32)}`;
      savedDelivery = proof;
      return proof;
    },
    async compareInventory(machine:string,_first:Pin,_second:Pin) {
      log.push(`coverage:${machine}`); if (changeCut) driver.cut.scope = hash("different-scope"); if (badCoverage) throw Error("coverage-changed");
    },
    async compareBackups(machine:string,_first:Pin,_second:Pin,_a:BackupProof,_b:BackupProof) {
      log.push(`members:${machine}`);
    },
    async scopeDocument() {return wrongScope ? Buffer.from("{}") : scopeBytes;},
    projectScope(value:unknown) {
      const parsed = value as typeof scopeDocument;
      return {cohort:parsed.cohort.map(row=>row.id),limits:parsed.limits} satisfies ScopeProjection;
    },
    async planScope() {
      const backups:Record<string,{a:Pin["ref"];b:Pin["ref"]}> = {};
      for (const machine of machines) {
        const a = producerPins.get(`${machine}:db:backup-a`), b = producerPins.get(`${machine}:db:backup-b`);
        if (!a || !b || !observedPins.has(`A:${machine}`) || !observedPins.has(`B:${machine}`)) throw Error("unverified-backup");
        backups[machine] = {a:a.ref,b:b.ref};
      }
      return {cohort:approvedMachines,limits,backups};
    },
    async completed() { return completed; },
    async verifyPlan() { log.push("verify-plan"); },
    async recover() { log.push("recover"); },
  };
  return {driver,control,log,abandoned,copied,failCoverage:()=>{badCoverage=true;},failB:()=>{missingB=true;},
    stale:()=>{stale=true;},interruptTransfer:()=>{interrupted=true;},resumeTransfer:()=>{interrupted=false;},falseObservation:()=>{falseObservation=true;},
    noDeliveryProof:()=>{noDeliveryProof=true;},changeCut:()=>{changeCut=true;},wrongScope:()=>{wrongScope=true;},emptyPlan:()=>{emptyPlan=true;},extraPart:()=>{extraPart=true;},unsafeDelivery:()=>{unsafeDelivery=true;},requirePinProof:()=>{requirePinProof=true;},extraSync:()=>{extraSync=true;},boxSync:()=>{boxSync=true;},newSyncAfterReopen:()=>{newSyncAfterReopen=true;},strictOrigins:()=>{strictOrigins=true;},requireProducerTransfer:()=>{requireProducerTransfer=true;}};
}

it('uses the post-settlement inventory for backup A and both later comparisons',async()=>{
  const f=fixture(), backed=new Map<string,Pin>(), input=f.control.input;
  f.control.input=async (target,verb,sample,refs,scope)=>{
    if(verb==='db:backup-a') backed.set(target,refs[0]!);
    return input(target,verb,sample,refs,scope);
  };
  let inventories=0,backups=0;
  f.control.compareInventory=async (machine,first)=>{
    expect(first).toEqual(backed.get(machine));
    expect(first.ref.artifact.name).toBe('settle-0.json');
    inventories++;
  };
  f.control.compareBackups=async (machine,first)=>{
    expect(first).toEqual(backed.get(machine));backups++;
  };
  await prepareLedger(f.driver,f.control);
  expect(inventories).toBe(machines.length);expect(backups).toBe(machines.length);
});

it('keeps the later discovered inventory as the baseline when settlement happens first',async()=>{
  const f=fixture(), backed=new Map<string,Pin>(), input=f.control.input;
  Object.assign(f.driver.run.spec,{version:3,retirement:1});
  f.control.preCold=f.control.cold;
  f.control.retire=async ()=>{};
  f.control.input=async (target,verb,sample,refs,scope)=>{
    if(verb==='db:backup-a') backed.set(target,refs[0]!);
    return input(target,verb,sample,refs,scope);
  };
  let comparisons=0;
  f.control.compareInventory=async (machine,first)=>{
    expect(first).toEqual(backed.get(machine));expect(first.ref.artifact.name).toBe('inventory-0.json');comparisons++;
  };
  f.control.compareBackups=async (machine,first)=>{expect(first).toEqual(backed.get(machine));};
  await prepareLedger(f.driver,f.control);
  expect(comparisons).toBe(machines.length);
});

it("journal trial requires its providers and cannot run in apply mode",async()=>{
  const f=fixture(), provider={act:async()=>({name:'claim.json',sha256:hash('claim'),bytes:1}),observe:async()=>{throw Error('unused');}};
  const providers=new Map((['db:settle','db:list','db:inventory','db:backup-a','db:sync','db:streams','db:backup-b','db:collect','db:plan'] as const).map(verb=>[verb,provider] as const));
  const ports={legacy:{preflight:async()=>provider.act(),fence:async()=>provider.act(),restoreShim:async()=>provider.act()},providers,
    preparation:{...f.control,async inputDocument(){return {};},async verifyPins(){}},delivery:{} as import('../deploy-ledger-delivery').DeliveryPorts};
  expect(()=>bindJournalTrial({...ports,providers:new Map()})).toThrow('trial-bindings-unavailable');
  const missingList=new Map(providers);missingList.delete('db:list');
  expect(()=>bindJournalTrial({...ports,providers:missingList})).toThrow('trial-bindings-unavailable');
  const migration=bindJournalTrial(ports), driver={...f.driver,cut:{...f.driver.cut,mode:'apply' as const}} as import('../deploy-driver-types').Driver;
  await expect(migration.prepare(driver)).rejects.toThrow('migration-mode-mismatch');
  await expect(migration.convert(driver,{} as Pin['ref'])).rejects.toThrow('trial-only');
});

it("journal bindings transfer each exact producer before pinning one backup set",async()=>{
  const f=fixture(), calls:string[]=[], refs=machines.map((machine,i)=>({machine,ref:{artifact:{name:'same.json',bytes:1,sha256:hash('same')},from:{run,action:hash(`source-${i}`),slot:'act'}}}));
  let document:unknown;
  const d={...f.driver,
    async cold(){return f.control.cold(machines[0]);},
    async inputs(_machine:string,verb:string,value:unknown){calls.push(`inputs:${verb}`);document=value;return {artifact:{name:'inputs.json',bytes:1,sha256:hash('input')},from:{run,action:hash('input'),slot:'inputs'}};},
    async transfer(from:string,_to:string,ref:Pin['ref']){calls.push(`transfer:${from}`);return {...ref,from:{...ref.from,action:hash(`copy:${ref.from.action}`),slot:'in'}};},
    async hubAct(verb:string){calls.push(verb);return {artifact:{name:'pin.json',bytes:1,sha256:hash('pin')},from:{run,action:hash('pin'),slot:'act'}};},
    async observe(_machine:string,ref:Pin['ref']){calls.push('observe');return {...ref,from:{...ref.from,slot:`observe-${'a'.repeat(32)}`}};},
  } as unknown as import('../deploy-driver-types').Driver;
  const bound=bindJournalPreparation(d,{...f.control,async inputDocument(){return {};},async verifyPins(_d,generation,candidates,published,observed){
    calls.push(`verify:${generation}`);expect(candidates).toEqual(refs);expect(observed.ref.from.action).toBe(published.ref.from.action);
  }});
  const publication=await bound.pinBackups('A',refs);
  const observation=await bound.observePins('A',refs,publication);
  expect(observation.ref.from.slot).toMatch(/^observe-/);
  const backups=(document as {backups:{machine:string;ref:Pin['ref']}[]}).backups;
  expect(backups.map(row=>row.machine)).toEqual(machines);
  expect(new Set(backups.map(row=>row.ref.from.action)).size).toBe(machines.length);
  expect(calls.filter(item=>item.startsWith('transfer:'))).toHaveLength(7);
  expect(calls.slice(-4)).toEqual(['inputs:pin:backup-a','pin:backup-a','observe','verify:A']);
});

describe("first cold plan", () => {
  it('settles globals, lists, settles stores, retires, and only then inventories',async()=>{
    const f=fixture();
    f.driver.run.spec={...f.driver.run.spec,version:3,cut:f.driver.cut,retirement:1,cutPin:{attempt:run,sha256:hash('cut'),bytes:1},generations:{}};
    await expect(prepareLedger(f.driver,f.control)).rejects.toThrow();
    expect(f.log.some(e=>e.startsWith('db:settle:'))).toBe(false);
    await expect(prepareLedger(f.driver,{...f.control,async retire(){}})).rejects.toThrow();
    expect(f.log.some(e=>e.startsWith('db:settle:'))).toBe(false);
    await prepareLedger(f.driver,{...f.control,async preCold(machine){f.log.push(`pre-cold:${machine}`);return f.control.cold(machine);},async retire(machine){f.log.push(`retire:${machine}`);}});
    const positions=(prefix:string)=>f.log.map((v,i)=>v.startsWith(prefix)?i:-1).filter(i=>i>=0);
    const global=positions('db:settle:').filter(i=>f.log[i].endsWith(':0'));
    const lists=positions('db:list:'), stores=positions('db:settle:').filter(i=>f.log[i].endsWith(':1'));
    const retired=positions('retire:'),inventory=positions('db:inventory:').filter(i=>f.log[i].endsWith(':0'));
    for (const phase of [global,lists,stores,retired,inventory]) expect(phase).toHaveLength(machines.length);
    expect(Math.max(...global)).toBeLessThan(Math.min(...lists));
    expect(Math.max(...lists)).toBeLessThan(Math.min(...stores));
    expect(Math.max(...stores)).toBeLessThan(Math.min(...retired));
    expect(Math.max(...retired)).toBeLessThan(Math.min(...inventory));
    expect(Math.max(...inventory)).toBeLessThan(f.log.findIndex(e=>e.startsWith('db:backup-a:')));
  });
  it("settles every inventoried site before any A backup",async()=>{
    const f=fixture();await prepareLedger(f.driver,f.control);
    const inventory=f.log.map((v,i)=>v.startsWith('db:inventory:')&&v.endsWith(':0')?i:-1).filter(i=>i>=0);
    const settle=f.log.map((v,i)=>v.startsWith('db:settle:')?i:-1).filter(i=>i>=0);
    const backup=f.log.findIndex(v=>v.startsWith('db:backup-a:'));
    expect(settle).toHaveLength(machines.length);expect(Math.min(...settle)).toBeGreaterThan(Math.max(...inventory));
    expect(backup).toBeGreaterThan(Math.max(...settle));
  });
  it("never syncs before the last independent A pin readback",async () => {
    const f = fixture();
    const result = await prepareLedger(f.driver,f.control);
    expect(result.artifact.name).toBe("summary.json");
    expect(result.from).toMatchObject({run,slot:"act"});
    const sync = f.log.findIndex(x=>x.startsWith("db:sync:"));
    expect(sync).toBeGreaterThan(f.log.indexOf("readback:A"));
    expect(f.log.filter(x=>x.startsWith("pin:A"))).toHaveLength(1);
    expect(f.log.filter(x=>x.startsWith("readback:A"))).toHaveLength(1);
    expect(f.log.filter(x=>x.startsWith("db:plan:"))).toHaveLength(1);
    expect(f.log.findIndex(x=>x.startsWith("transfer:"))).toBeGreaterThan(f.log.findIndex(x=>x.startsWith(`db:collect:${machines[7]}:`)));
  });
  it("does not collect if B readback is missing or coverage changes",async () => {
    for (const fault of ["B","coverage"] as const) {
      const f = fixture(); if (fault === "B") f.failB(); else f.failCoverage();
      await expect(prepareLedger(f.driver,f.control)).rejects.toThrow();
      expect(f.log.some(x=>x.startsWith("db:collect:"))).toBe(false);
      if (fault === "coverage") expect(f.log.some(x=>x.startsWith("db:backup-b:"))).toBe(false);
    }
  });
  it("passes the independent A readbacks into delivery",async () => {
    const f = fixture(); f.requirePinProof();
    await expect(prepareLedger(f.driver,f.control)).resolves.toMatchObject({artifact:{name:"summary.json"},from:{run,slot:"act"}});
  });
  it("hands an incomplete backup to the pre-intent recovery owner",async () => {
    const f = fixture(); f.failB();
    await expect(prepareLedger(f.driver,f.control)).rejects.toThrow();
    expect(f.log).toContain("recover");
    expect(f.log.some(x=>x.startsWith("db:collect:"))).toBe(false);
  });
  it("does not sync when a pin readback is only another act receipt",async () => {
    const f = fixture(); f.falseObservation();
    await expect(prepareLedger(f.driver,f.control)).rejects.toThrow();
    expect(f.log).not.toContain("delivery");
  });
  it("accepts planner scope hashing independent of approved cohort order",async () => {
    const f = fixture(true);
    await expect(prepareLedger(f.driver,f.control)).resolves.toMatchObject({artifact:{name:"summary.json"},from:{run,slot:"act"}});
  });
  it("refuses an approved scope whose bytes do not match the cut",async () => {
    const f = fixture(); f.wrongScope();
    await expect(prepareLedger(f.driver,f.control)).rejects.toThrow();
    expect(f.log.some(x=>x.startsWith("db:inventory:"))).toBe(false);
  });
  it("refuses before B if the approved cut changes during an observation",async () => {
    const f = fixture(); f.changeCut();
    await expect(prepareLedger(f.driver,f.control)).rejects.toThrow();
    expect(f.log.some(x=>x.startsWith("db:backup-b:"))).toBe(false);
  });
  it("cannot schedule conversion through the delivery adapter",async () => {
    const f = fixture(); f.unsafeDelivery();
    await expect(prepareLedger(f.driver,f.control)).rejects.toThrow("preparation-held");
    expect(f.log.some(x=>x.startsWith("db:backup-b:"))).toBe(false);
  });
  it("rejects a second sync action or a sync started from a box",async () => {
    for (const fault of ["extra","box"] as const) {
      const f = fixture(); if (fault === "extra") f.extraSync(); else f.boxSync();
      await expect(prepareLedger(f.driver,f.control)).rejects.toThrow("preparation-held");
      expect(f.log.some(x=>x.startsWith("db:backup-b:"))).toBe(false);
    }
  });
  it("does not take B when delivery has no durable observation",async () => {
    const f = fixture(); f.noDeliveryProof();
    await expect(prepareLedger(f.driver,f.control)).rejects.toThrow();
    expect(f.log.some(x=>x.startsWith("db:backup-b:"))).toBe(false);
  });
  it("holds stale cold evidence and a partial transfer without planning",async () => {
    const stale = fixture(); stale.stale();
    await expect(prepareLedger(stale.driver,stale.control)).rejects.toThrow();
    expect(stale.log.some(x=>x.startsWith("db:inventory:"))).toBe(false);
    const partial = fixture(); partial.interruptTransfer();
    await expect(prepareLedger(partial.driver,partial.control)).rejects.toThrow();
    expect(partial.log.some(x=>x.startsWith("db:plan:"))).toBe(false);
  });
  it("reopens after a partial transfer without repeating sync or backups",async () => {
    const f = fixture(); f.interruptTransfer();
    await expect(prepareLedger(f.driver,f.control)).rejects.toThrow("partial-transfer");
    f.resumeTransfer();
    f.log.length = 0;
    await expect(prepareLedger(f.driver,f.control)).resolves.toMatchObject({artifact:{name:"summary.json"},from:{run,slot:"act"}});
    expect(f.log.some(x=>x.startsWith("db:sync:"))).toBe(false);
    expect(f.log.some(x=>x.startsWith("db:backup-a:") || x.startsWith("db:backup-b:"))).toBe(false);
    expect(f.log).toContain("reopen-delivery");
    expect(f.abandoned).toHaveLength(1);
    expect(f.copied).not.toContain(f.abandoned[0]);
  });
  it("does not grant a new sync action after reopening",async () => {
    const f = fixture(); f.interruptTransfer();
    await expect(prepareLedger(f.driver,f.control)).rejects.toThrow("partial-transfer");
    f.resumeTransfer(); f.newSyncAfterReopen(); f.log.length = 0;
    await expect(prepareLedger(f.driver,f.control)).rejects.toThrow("preparation-held");
    expect(f.log.some(x=>x.startsWith("db:sync:"))).toBe(false);
  });
  it("transfers each part using its explicit producer action",async () => {
    const f = fixture(); f.requireProducerTransfer();
    await expect(prepareLedger(f.driver,f.control)).resolves.toMatchObject({artifact:{name:"summary.json"},from:{run,slot:"act"}});
  });
  it("carries each original producer and its exact hub copy to planning",async () => {
    const f = fixture(); f.strictOrigins();
    await expect(prepareLedger(f.driver,f.control)).resolves.toMatchObject({artifact:{name:"summary.json"},from:{run,slot:"act"}});
  });
  it("refuses a plan with an extra unaccounted part",async () => {
    const f = fixture(); f.extraPart();
    await expect(prepareLedger(f.driver,f.control)).rejects.toThrow();
  });
  it("does not return an empty plan as a successful first plan",async () => {
    const f = fixture(); f.emptyPlan();
    await expect(prepareLedger(f.driver,f.control)).rejects.toThrow();
  });
  it("returns the first plan on reopen without scheduling more trial work",async () => {
    const f = fixture();
    const first = await prepareLedger(f.driver,f.control);
    f.log.length = 0;
    expect(await prepareLedger(f.driver,f.control)).toEqual(first);
    expect(f.log.filter(x=>x.startsWith("db:") || x.startsWith("reopen:") || x.startsWith("transfer:") || x === "delivery")).toEqual([]);
  });
});

function providerFixture(verb:string,role:"act"|"observe" = "act") {
  const log:string[] = [];
  const art = {name:"inventory.json",sha256:hash("inventory"),bytes:9};
  const from = {run,action:hash("producer"),slot:"act"};
  const ref = {artifact:art,from};
  const site:Site = {root:"/synthetic",agentDir:"/synthetic/agent",runDir:"/synthetic/runs",role:"hub",machine:machines[0]};
  const request = {run,target:site.machine,action:hash("action"),verb,step:"prepare",role,ordinal:0,nonce:"00000000-0000-4000-8000-000000000101",intentAt:10} as unknown as Request;
  let input:unknown = verb === "db:inventory" ? {version:1,verb,pass:"before"} : {version:1,verb};
  let isQuiet = true, restartersSafe = true;
  const inventory = {sources:{version:1 as const,machine:site.machine,globalRoot:"/synthetic",projects:[],repos:[],transcriptRoots:[],additional:[]},stores:[],state:[],replyBytes:1024,digest:hash("inventory")};
  const cold:PrepPorts["cold"] = async () => { log.push("cold"); return {census:{valid:true,strictness:"migration",unknown:isQuiet ? 0 : 1,homes:[],turns:[],busy:[],writers:art},restarters:restartersSafe ? {ok:true,strictness:"migration"} : {ok:false,reason:"unsafe",strictness:"migration"}}; };
  const ports:PrepPorts = {
    readInputs<T>(_site:Site,_q:Request,parse:(v:unknown)=>T):T { return parse(input); },
    cold,
    async discover() { log.push("discover"); return inventory; },
    async inventoryEvidence() { log.push("inventory-result"); return art; },
    async readInventory() { log.push("read-inventory"); return inventory; },
    async backup() { log.push("backup"); return art; },
    backupPorts:{cold,async pin(_site,_generation,digest) {return digest;}},
    async verify() { log.push("verify-backup"); },
    async backupResult() { return {artifact:art,from:{run,action:request.action,slot:"act"}}; },
    async syncAction() { log.push("sync"); return art; },
    async streams() { log.push("streams"); return art; },
    async collect() { log.push("collect"); return art; },
    async plan() { throw Error("unused"); },
    planIO:{async materialize() {throw Error("unused");},async verifyB() {throw Error("unused");},plan() {throw Error("unused");},confirm() {throw Error("unused");}},
    async planScope() { throw Error("unused"); },
    async readParts() { throw Error("unused"); },
    async writePlan() { throw Error("unused"); },
    async observe(_site:Site,q:Request,nonce:string) { log.push("observe"); return {action:q.action,target:q.target,at:11,job:nonce,digest:hash("observed"),facts:{}}; },
  };
  return {site,request,ports,inventory,ref,log,setInput:(v:unknown)=>{input=v;},stale:()=>{isQuiet=false;},failRestarters:()=>{restartersSafe=false;}};
}

it('holds post-sync sidecars without opening a store',()=>{
  const root=mkdtempSync(join(process.env.TMPDIR!,'post-sync-'));onTestFinished(()=>rmSync(root,{recursive:true,force:true}));
  const db=join(root,'store.db');writeFileSync(db,'contents',{mode:0o600});
  let opened=0;const deps={holders:()=>new Map(),open:()=>{opened++;throw Error('must-not-open');}};
  expect(()=>checkPostSyncSettlement([db],deps)).not.toThrow();
  writeFileSync(`${db}-wal`,'',{mode:0o600});writeFileSync(`${db}-shm`,'',{mode:0o600});
  expect(()=>checkPostSyncSettlement([db],deps)).toThrow('preparation-held');
  unlinkSync(`${db}-wal`);unlinkSync(`${db}-shm`);writeFileSync(join(root,'STORE.DB-wal'),'',{mode:0o600});
  expect(()=>checkPostSyncSettlement([db],deps)).toThrow('preparation-held');expect(opened).toBe(0);
});

it('reads the exact successful same-parent list and global writer census from the journal',()=>{
  const root=mkdtempSync(join(process.env.TMPDIR!,'preparation-evidence-'));onTestFinished(()=>rmSync(root,{recursive:true,force:true}));
  const site:Site={root,runDir:join(root,'runs'),agentDir:root,role:'hub',machine:machines[0]};
  const spec={run},specSha256=hash(canonicalJson(spec)),parent=hash('parent'),q={run,parent,target:site.machine,specSha256} as Request;
  const former={machine:site.machine,stores:[join(root,'spider.db')],state:[join(root,'roam','journal.db')],transcripts:[]};
  const list={version:1,machine:site.machine,root,stores:[join(root,'project.db')],absent:[join(root,'missing.db')]};
  const produce=(verb:string,sample:number,name:string,value:unknown)=>{
    const action=hash(`${verb}:${sample}`),slot=join(site.runDir,run,action,'act');mkdirSync(slot,{recursive:true,mode:0o700});
    const bytes=Buffer.from(canonicalJson(value));writeFileSync(join(slot,name),bytes,{mode:0o600});
    const ref={from:{run,action,slot:'act'},artifact:{name,sha256:hash(bytes),bytes:bytes.length}};
    return {action,parent,target:site.machine,verb,sample,result:{outcome:'success',pin:{machine:site.machine,ref},observation:{from:{run,action,slot:`observe-${'a'.repeat(32)}`},artifact:{name:'observation.json',sha256:hash('observation'),bytes:11}}}};
  };
  const global=produce('db:settle',0,'settlement.json',{version:1,digest:hash('settle'),clean:[],settled:[],held:[],formerWriters:former});
  const listed=produce('db:list',0,'store-list.json',list),state={spec,specSha256,children:[global,listed]} as unknown as import('../fleet-migration').MigrationState;
  expect(readJournaledWriterCensus(site,q,state)).toEqual(former);
  expect(readJournaledSettlementList(site,q,listed.result.pin.ref,state)).toEqual(list);
  expect(()=>readJournaledSettlementList(site,{...q,parent:hash('other')},listed.result.pin.ref,state)).toThrow();
  writeFileSync(join(site.runDir,run,listed.action,'act','store-list.json'),'changed');
  expect(()=>readJournaledSettlementList(site,q,listed.result.pin.ref,state)).toThrow();
});

it('refuses backup if a retired file changed after the inventory',async()=>{
  const f=providerFixture('db:backup-a'),root=mkdtempSync(join(process.env.TMPDIR!,'retired-backup-'));
  onTestFinished(()=>rmSync(root,{recursive:true,force:true}));const file=join(root,'retired.db');writeFileSync(file,'original',{mode:0o600});
  const info=statSync(file,{bigint:true}),retired={run,action:hash('retire'),auditSha256:hash('audit'),counts:{absent:0,stub:1,legacy:0,staleBinding:0,orphanBinding:0},
    entries:[{kind:'stub-store' as const,path:file,dev:String(info.dev),ino:String(info.ino),sha256:hash('original')}]};
  const inventory={...f.inventory,state:[file],retired};
  const settlement={deps:{holders:()=>new Map()},async exclusion(){}};
  const ports=bindPreparationPorts({...f.ports,settlement,approvedScope:async()=>{throw Error('unused');},planBinding:async()=>{throw Error('unused');}});
  writeFileSync(file,'changed');
  await expect(ports.backup(f.site,inventory,'A',f.ports.backupPorts,{run,action:hash('backup'),slot:'act'})).rejects.toThrow();
  expect(f.log).not.toContain('backup');
});

describe("joined preparation ports", () => {
  it('publishes the canonical settlement result only once in the action slot',async()=>{
    const root=mkdtempSync(join(process.env.TMPDIR!,'settlement-receipt-'));onTestFinished(()=>rmSync(root,{recursive:true,force:true}));
    const runDir=join(root,'runs'),action=hash('settlement'),slot=join(runDir,run,action,'act');mkdirSync(slot,{recursive:true,mode:0o700});
    const site:Site={root,runDir,agentDir:root,role:'hub',machine:machines[0]};
    const result={version:1 as const,digest:hash('plan'),settled:[],held:[],clean:[]};
    const at={run,action,slot:'act'}, ref=await publishSettlement(site,at,result), data=readFileSync(join(slot,'settlement.json'));
    expect(data.toString()).toBe(canonicalJson(result));expect(ref).toEqual({name:'settlement.json',bytes:data.length,sha256:hash(data)});
    await expect(publishSettlement(site,at,result)).rejects.toThrow();
  });
  it("refuses collection without fresh quiet and restarter proof",async () => {
    const f = providerFixture("db:collect"), b = {...f.ref,from:{...f.ref.from,action:hash("backup-b")}};
    const settlement={deps:{holders:()=>new Map()},async exclusion(){},async publish(){return f.ref.artifact;}};
    const scope:PlanScope = {cohort:[f.site.machine],limits:{[f.site.machine]:{partBytes:100,planBytes:100}},backups:{[f.site.machine]:{a:f.ref,b}}};
    const joined = bindPreparationPorts({...f.ports,settlement,approvedScope:async()=>{throw Error("unbound enrollment");},planBinding:async()=>{throw Error("unbound record");}});
    f.stale();
    await expect(joined.collect(f.site,f.inventory,`ledger-${run}`,"first",{run,action:hash("collect"),slot:"act"},scope)).rejects.toThrow("migration-quiet-required");
    await expect(joined.plan(f.site,[],100,f.ports.planIO,{run,action:hash("plan"),slot:"act"},scope)).rejects.toThrow("migration-quiet-required");
    expect(f.log).not.toContain("collect");
    await expect(joined.discover(f.site)).rejects.toThrow("unbound enrollment");
    await expect(joined.planScope(f.site,f.request)).rejects.toThrow("unbound record");
    expect(f.log).not.toContain("discover");
    const other = providerFixture("db:collect"); other.failRestarters();
    const blocked = bindPreparationPorts({...other.ports,settlement,approvedScope:async()=>{throw Error("unbound enrollment");},planBinding:async()=>{throw Error("unbound record");}});
    await expect(blocked.collect(other.site,other.inventory,`ledger-${run}`,"first",{run,action:hash("collect"),slot:"act"},scope)).rejects.toThrow("migration-restarters-required");
  });
});

describe("first-plan providers", () => {
  it('routes q-hub global, list and stores input shapes to the corresponding ports',async()=>{
    const f=providerFixture('db:settle'), calls:string[]=[];
    const ports={...f.ports,
      async preCheck(){calls.push('pre');},
      async listStores(){calls.push('list');return f.ref.artifact;},
      async settleScoped(_site:Site,_q:Request,input:{scope:string}){calls.push(input.scope);return f.ref.artifact;},
    };
    let providers=preparationProviders(ports);
    f.setInput({version:1,verb:'db:settle',scope:'global'});f.request.ordinal=9;
    await providers.get('db:settle')!.act(f.site,f.request);
    f.setInput({version:1,verb:'db:settle',scope:'stores',input:f.ref});f.request.ordinal=15;
    await providers.get('db:settle')!.act(f.site,f.request);
    f.setInput({version:1,verb:'db:list'});f.request.ordinal=14;f.request.verb='db:list' as Request['verb'];
    providers=preparationProviders(ports);
    await providers.get('db:list' as never)!.act(f.site,f.request);
    expect(calls).toEqual(['pre','global','pre','stores','pre','list']);expect(f.log).not.toContain('cold');
    f.request.ordinal=9;
    await expect(providers.get('db:list' as never)!.act(f.site,f.request)).rejects.toThrow();
  });
  it('rechecks the settled store without requiring sidecars removed by SQLite',async()=>{
    const f=providerFixture('db:settle'),root=mkdtempSync(join(process.env.TMPDIR!,'settle-readback-'));
    onTestFinished(()=>rmSync(root,{recursive:true,force:true}));
    const path=join(root,'store.db');
    execFileSync(process.execPath,['-e',`const db=require('better-sqlite3')(process.argv[1]);
      db.pragma('journal_mode=WAL');db.exec('CREATE TABLE data(v)');db.pragma('wal_checkpoint(TRUNCATE)');process.exit(0)`,path]);
    const sidecars=[path+'-wal',path+'-shm'];
    for(const file of [path,...sidecars])chmodSync(file,0o600);
    const state=[...sidecars,join(root,'other.db-wal')];writeFileSync(state[2],'',{mode:0o600});
    const original=await f.ports.readInventory(f.site,f.ref),seen:string[][]=[];
    const published:{value?:typeof original}={};
    const settledArtifact={name:'inventory.json',sha256:hash('post-settle'),bytes:42};
    const settle=bindColdSettler(f.ports.cold,{deps:{holders:()=>new Map()},async exclusion(_,inventory){
      seen.push([...inventory.state]);expect(inventory.state.every(path=>existsSync(path))).toBe(true);
    },async publish(){return f.ref.artifact;},async publishInventory(_,inventory){published.value=inventory;return settledArtifact;}});
    expect(await settle(f.site,{...original,stores:[path],state},f.ref.from)).toEqual(settledArtifact);
    expect(seen).toEqual([state,[state[2]]]);
    const {digest,...body}=published.value!;
    expect(body.state).toEqual([state[2]]);expect(digest).toBe(hash(canonicalJson(body)));
    expect(original.state).toEqual([]);
  });
  it('publishes the authenticated reconciled inventory under the settling action',async()=>{
    const f=providerFixture('db:settle'),root=mkdtempSync(join(process.env.TMPDIR!,'settled-inventory-'));
    onTestFinished(()=>rmSync(root,{recursive:true,force:true}));
    const db=join(root,'spider.db'),other=join(root,'other.db-wal');
    execFileSync(process.execPath,['-e',`const db=require('better-sqlite3')(process.argv[1]);
      db.pragma('journal_mode=WAL');db.exec('CREATE TABLE data(v)');db.pragma('wal_checkpoint(TRUNCATE)');process.exit(0)`,db]);
    for(const file of [db,db+'-shm',db+'-wal'])chmodSync(file,0o600);
    writeFileSync(other,'other',{mode:0o600});
    const site:Site={...f.site,root,agentDir:root,runDir:join(root,'runs')},at=f.ref.from;
    const slot=join(site.runDir,at.run,at.action,at.slot);mkdirSync(slot,{recursive:true,mode:0o700});
    const body={sources:{version:1 as const,machine:site.machine,globalRoot:root,projects:[],repos:[],transcriptRoots:[],additional:[]},
      stores:[db],state:[other,db+'-shm',db+'-wal'].sort(),replyBytes:1024};
    const inventory={...body,digest:hash(canonicalJson(body))};
    const settle=bindColdSettler(f.ports.cold,{deps:{holders:()=>new Map()},async exclusion(_,view){
      expect(view.state.every(path=>existsSync(path))).toBe(true);
    }});
    const output=await settle(site,inventory,at),bytes=readFileSync(join(slot,output.name)),saved=JSON.parse(bytes.toString());
    expect(output).toEqual({name:'inventory.json',sha256:hash(bytes),bytes:bytes.length});
    expect(saved.state).toEqual([other]);
    const {digest,...rest}=saved;expect(digest).toBe(hash(canonicalJson(rest)));
    expect(existsSync(join(slot,'settlement.json'))).toBe(true);
    expect(inventory.state).toEqual(body.state);
  });
  it('settles only after fresh quiet and writer exclusion',async()=>{
    const f=providerFixture('db:settle');f.setInput({version:1,verb:'db:settle',inventory:f.ref});
    const settlement={deps:{holders:()=>{f.log.push('holders');return new Map();}},
      async exclusion(){f.log.push('exclusion');},async publish(){f.log.push('publish');return f.ref.artifact;},
      async publishInventory(){return f.ref.artifact;}};
    const ports=bindPreparationPorts({...f.ports,settlement,approvedScope:async()=>{throw Error('unused');},planBinding:async()=>{throw Error('unused');}});
    const provider=preparationProviders(ports).get('db:settle')!;
    await expect(provider.act(f.site,f.request)).resolves.toEqual(f.ref.artifact);
    expect(f.log.indexOf('exclusion')).toBeLessThan(f.log.indexOf('holders'));
    expect(f.log.indexOf('publish')).toBeGreaterThan(f.log.indexOf('holders'));
    f.log.length=0;f.stale();await expect(provider.act(f.site,f.request)).rejects.toThrow();
    expect(f.log).not.toContain('holders');expect(f.log).not.toContain('publish');
  });
  it("registers exactly the seven trial verbs and no conversion provider", () => {
    const f = providerFixture("db:inventory");
    expect([...preparationProviders(f.ports).keys()].sort()).toEqual(["db:backup-a","db:backup-b","db:collect","db:inventory","db:plan","db:streams","db:sync"]);
  });
  it("requires fresh migration evidence before reading a source",async () => {
    const f = providerFixture("db:inventory");
    const provider = preparationProviders(f.ports).get("db:inventory") as Provider;
    await expect(provider.act(f.site,f.request)).resolves.toEqual(f.ref.artifact);
    expect(f.log).toEqual(["cold","discover","inventory-result"]);
    f.log.length = 0; f.stale();
    await expect(provider.act(f.site,f.request)).rejects.toThrow("migration-quiet-required");
    expect(f.log).toEqual(["cold"]);
  });
  it("holds if the migration restarter evidence is unsafe",async () => {
    const f = providerFixture("db:inventory"); f.failRestarters();
    const provider = preparationProviders(f.ports).get("db:inventory") as Provider;
    await expect(provider.act(f.site,f.request)).rejects.toThrow("migration-restarters-required");
    expect(f.log).not.toContain("discover");
  });
  it("uses the authenticated inventory pass, not the global child ordinal",async () => {
    const f = providerFixture("db:inventory");
    f.request.ordinal = 42;
    f.setInput({version:1,verb:"db:inventory",pass:"before"});
    const provider = preparationProviders(f.ports).get("db:inventory") as Provider;
    await expect(provider.act(f.site,f.request)).resolves.toEqual(f.ref.artifact);
  });
  it("rechecks the saved backup on observe without running backup again",async () => {
    const f = providerFixture("db:backup-a","observe");
    f.setInput({version:1,verb:"db:backup-a",inventory:f.ref});
    f.ports.readInventory=async()=>{f.log.push("read-inventory");return {...f.inventory,stores:["/other/project.db"]};};
    f.ports.verify=async(_site,_ref,paths)=>{expect(paths).toContain("/other/project.db"); f.log.push("verify-backup");};
    const provider = preparationProviders(f.ports).get("db:backup-a") as Provider;
    const result = await provider.observe(f.site,f.request,f.request.nonce);
    expect(result.action).toBe(f.request.action);
    expect(f.log).toEqual(["cold","read-inventory","verify-backup","cold","observe"]);
    expect(f.log).not.toContain("backup");
  });
  it("routes backup, sync and stream work through their explicit producers",async () => {
    for (const verb of ["db:backup-a","db:backup-b","db:sync","db:streams"] as const) {
      const f = providerFixture(verb);
      f.setInput(verb === "db:sync" ? {version:1,verb,index:f.ref} : verb === "db:backup-b" ?
        {version:1,verb,inventory:f.ref,previous:f.ref,delivery:f.ref} : {version:1,verb,inventory:f.ref});
      const provider = preparationProviders(f.ports).get(verb) as Provider;
      await expect(provider.act(f.site,f.request)).resolves.toEqual(f.ref.artifact);
      expect(f.log[0]).toBe("cold");
      expect(f.log).toContain(verb === "db:sync" ? "sync" : verb === "db:streams" ? "streams" : "backup");
    }
  });
  it("collects and plans only with the approved per-machine limits",async () => {
    const c = providerFixture("db:collect");
    const b = {artifact:c.ref.artifact,from:{...c.ref.from,action:hash("backup-b")}};
    const scope:PlanScope = {cohort:[c.site.machine],limits:{[c.site.machine]:{partBytes:100,planBytes:100}},backups:{[c.site.machine]:{a:c.ref,b}}};
    c.ports.planScope = async()=>scope;
    c.setInput({version:1,verb:"db:collect",inventory:c.ref,cohort:`ledger-${run}`});
    await expect((preparationProviders(c.ports).get("db:collect") as Provider).act(c.site,c.request)).resolves.toEqual(c.ref.artifact);
    expect(c.log).toContain("collect");
    const f = providerFixture("db:plan");
    f.ports.planScope = async()=>scope;
    f.ports.readParts = async()=>[{machine:f.site.machine,ref:f.ref}];
    f.ports.plan = async(_site,parts,limit,_io,_at,planScope)=> {
      expect(parts).toHaveLength(1); expect(limit).toBe(100); expect(planScope).toEqual(scope);
      return {cohort:`ledger-${run}`,manifest:f.ref.artifact,plan:f.ref.artifact,confirm:hash("confirm"),parts:[f.ref.artifact],release,limit,scopeSha256:hash("scope"),backups:{[f.site.machine]:{a:f.ref.artifact.sha256,b:b.artifact.sha256}}};
    };
    f.ports.writePlan = async()=>f.ref.artifact;
    f.setInput({version:1,verb:"db:plan",partsSha256:f.ref.artifact.sha256,limit:100});
    const provider = preparationProviders(f.ports).get("db:plan") as Provider;
    await expect(provider.act(f.site,f.request)).resolves.toEqual(f.ref.artifact);
    f.setInput({version:1,verb:"db:plan",partsSha256:f.ref.artifact.sha256,limit:101});
    await expect(provider.act(f.site,f.request)).rejects.toThrow();
  });
  it("derives collection scope from the run record rather than a scope-file input",async () => {
    const f = providerFixture("db:collect");
    const b = {artifact:f.ref.artifact,from:{...f.ref.from,action:hash("backup-b")}};
    const scope:PlanScope = {cohort:[f.site.machine],limits:{[f.site.machine]:{partBytes:100,planBytes:100}},backups:{[f.site.machine]:{a:f.ref,b}}};
    f.ports.planScope = async()=>scope;
    f.setInput({version:1,verb:"db:collect",inventory:f.ref,cohort:`ledger-${run}`});
    await expect((preparationProviders(f.ports).get("db:collect") as Provider).act(f.site,f.request)).resolves.toEqual(f.ref.artifact);
  });
  it("rejects a backup producer reused by a different cohort member",async () => {
    const f = providerFixture("db:collect"), peer = machines[1];
    const b = {artifact:f.ref.artifact,from:{...f.ref.from,action:hash("backup-b")}};
    const otherB = {artifact:f.ref.artifact,from:{...f.ref.from,action:hash("other-b")}};
    const scope:PlanScope = {cohort:[f.site.machine,peer],limits:{[f.site.machine]:{partBytes:100,planBytes:100},[peer]:{partBytes:100,planBytes:100}},
      backups:{[f.site.machine]:{a:f.ref,b},[peer]:{a:f.ref,b:otherB}}};
    f.ports.planScope = async()=>scope;
    f.setInput({version:1,verb:"db:collect",inventory:f.ref,cohort:`ledger-${run}`});
    await expect((preparationProviders(f.ports).get("db:collect") as Provider).act(f.site,f.request)).rejects.toThrow();
    expect(f.log).not.toContain("collect");
  });
  it("holds if the approved plan limit changes while parts are read",async () => {
    const f = providerFixture("db:plan");
    const other = {artifact:f.ref.artifact,from:{...f.ref.from,action:hash("backup-b")}};
    const scope:PlanScope = {cohort:[f.site.machine],limits:{[f.site.machine]:{partBytes:100,planBytes:100}},backups:{[f.site.machine]:{a:f.ref,b:other}}};
    f.ports.planScope = async()=>scope;
    f.ports.readParts = async()=> {scope.limits[f.site.machine].planBytes = 1; return [{machine:f.site.machine,ref:f.ref}];};
    f.ports.plan = async()=> {f.log.push("plan"); throw Error("should-not-plan");};
    f.setInput({version:1,verb:"db:plan",partsSha256:f.ref.artifact.sha256,limit:100});
    const provider = preparationProviders(f.ports).get("db:plan") as Provider;
    await expect(provider.act(f.site,f.request)).rejects.toThrow();
    expect(f.log).not.toContain("plan");
  });
  it("rejects unexpected input keys before touching a source",async () => {
    const f = providerFixture("db:inventory");
    f.setInput({version:1,verb:"db:inventory",pass:"before",ignored:true});
    const provider = preparationProviders(f.ports).get("db:inventory") as Provider;
    await expect(provider.act(f.site,f.request)).rejects.toThrow();
    expect(f.log).not.toContain("discover");
  });
});


it('journal inputs carry a target-local delivery observation for inventory and backup B',async()=>{
  const f=fixture(),hub=machines[0],peer=machines[1];
  const delivery={machine:hub,ref:{from:{run,action:hash('sync'),slot:`observe-${'1'.repeat(32)}`},
    artifact:{name:'delivery.json',bytes:1,sha256:hash('proof')}}};
  const local={...delivery.ref,from:{run,action:hash('copy'),slot:'in'}};
  const documents:unknown[]=[];
  const d={...f.driver,async transfer(from:string,to:string,ref:Pin['ref']){
    expect([from,to,ref]).toEqual([hub,peer,delivery.ref]);return local;
  },async inputs(_target:string,_verb:string,value:unknown){documents.push(value);return local;}} as unknown as import('../deploy-driver').Driver;
  const bound=bindJournalPreparation(d,{...f.control,async inputDocument(){throw Error('unexpected');},async verifyPins(){}});
  const item=(name:string)=>({machine:peer,ref:{from:{run,action:hash(name),slot:'act'},artifact:{name,bytes:1,sha256:hash(name)}}});
  const inventory=item('inventory.json'),backup=item('backup.json');
  await bound.input(hub,'db:inventory',1,[delivery]);
  await bound.input(peer,'db:inventory',1,[delivery]);
  await bound.input(peer,'db:backup-b',0,[inventory,backup,delivery]);
  expect(documents).toEqual([{version:1,verb:'db:inventory',pass:'after',delivery:delivery.ref},
    {version:1,verb:'db:inventory',pass:'after',delivery:local},
    {version:1,verb:'db:backup-b',inventory:inventory.ref,previous:backup.ref,delivery:local}]);
  await expect(bound.input(peer,'db:inventory',1,[{...delivery,machine:peer}])).rejects.toThrow();
});


it('binds a plan to the complete ordered journal index, not a single unverified file',()=>{
  const f=providerFixture('db:plan');
  const value={version:1,verb:'db:plan',partsSha256:hash('pairs'),limit:100};
  expect(parsePreparationInputs(value)).toEqual(value);
  expect(()=>parsePreparationInputs({...value,partsSha256:'invalid'})).toThrow();
  expect(()=>parsePreparationInputs({version:1,verb:'db:plan',parts:f.ref,limit:100})).toThrow();
});
