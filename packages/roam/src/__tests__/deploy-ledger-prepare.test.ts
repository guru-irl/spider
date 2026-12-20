import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { canonicalJson, type Artifact, type Provider, type Request, type Site } from "../deploy-wire";
import { bindPreparationPorts, prepareLedger, preparationProviders, type Driver, type PrepareBindings, type PrepPorts, type Pin, type BackupProof, type PlanScope, type ScopeProjection, type CompletedPlan } from "../deploy-ledger-prepare";
import type { FleetRun } from "../fleet-record";

const hash = (value:string | Buffer) => createHash("sha256").update(value).digest("hex");
const machines = Array.from({length:8},(_,i) => `00000000-0000-4000-8000-${String(i+1).padStart(12,"0")}`);
const run = "00000000-0000-4000-8000-000000000100";
const release = hash("release");
const sameArtifact = (a:Artifact,b:Artifact) => canonicalJson(a) === canonicalJson(b);

type Command = {target:string;verb:string;ordinal:number;refs:readonly Pin[];scope?:PlanScope};

function fixture(reverseScope = false) {
  const log:string[] = [], bytes = new Map<string,Buffer>(), inputs = new Map<string,Command>();
  const origins = new Map<string,Pin>(), outputs = new Map<string,Artifact>(), publications = new Map<string,Pin>(), producerPins = new Map<string,Pin>(), observedPins = new Set<string>();
  const abandoned:string[] = [], copied:string[] = [];
  let transferAttempt = 0, observationAttempt = 0, savedDelivery:Pin|null = null;
  let savedSync:{target:string;input:Artifact;ordinal:number}|null = null;
  let badCoverage = false, missingB = false, stale = false, interrupted = false, falseObservation = false, noDeliveryProof = false, changeCut = false, wrongScope = false, emptyPlan = false, extraPart = false, unsafeDelivery = false, requirePinProof = false, extraSync = false, boxSync = false, newSyncAfterReopen = false, strictOrigins = false, requireProducerTransfer = false;
  const limits = Object.fromEntries(machines.map(m=>[m,{partBytes:128*1024*1024,planBytes:1024*1024}]));
  const old = Object.fromEntries(machines.map(m=>[m,hash(`old:${m}`)]));
  const approvedMachines = reverseScope ? [...machines].reverse() : machines;
  const scopeDocument = {cohort:approvedMachines.map(id=>({id,core:`core-${machines.indexOf(id)}`})),limits,release,old,helper:hash("helper"),policy:hash("policy"),window:{start:0,end:1}};
  const scopeBytes = Buffer.from(canonicalJson(scopeDocument));
  let completed:CompletedPlan|null = null;
  const key = (machine:string,a:Artifact) => `${machine}/${a.sha256}`;
  function artifact(name:string,value:unknown):Artifact {
    const body = Buffer.from(canonicalJson(value));
    const result = {name,sha256:hash(body),bytes:body.length};
    bytes.set(result.sha256,body);
    return result;
  }
  function pin(machine:string,a:Artifact,label:string):Pin {
    const result = {machine,ref:{artifact:a,from:{run,action:hash(label),slot:"act"}}};
    origins.set(key(machine,a),result);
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
    cut:{id:"ledger-v15",mode:"trial",release,scope:hash(scopeBytes),attempt:run,approval:hash("approval"),old,helper:hash("helper"),policy:hash("policy"),window:{start:0,end:1},environment:"isolated"}, sites:machines,
    async check() { log.push("check"); },
    async read(_machine:string,ref:Artifact) { const result = bytes.get(ref.sha256); if (!result) throw Error("missing"); return result; },
    async transfer(from:string,to:string,ref:Artifact) {
      if (requireProducerTransfer) throw Error("artifact-only-transfer");
      const source = origins.get(key(from,ref));
      if (!source) throw Error("missing-source");
      return copyPart(source,to).ref.artifact;
    },
    async effect(target:string,verb:string,input:Artifact,ordinal:number) {
      const command = inputs.get(input.sha256);
      if (!command || command.target !== target || command.verb !== verb || command.ordinal !== ordinal) throw Error("wrong-input");
      const id = `${target}:${verb}:${ordinal}:${input.sha256}`;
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
      outputs.set(id,result);
      const origin = pin(target,result,id);
      if (verb === "db:backup-a" || verb === "db:backup-b") producerPins.set(`${target}:${verb}`,origin);
      if (verb === "db:plan") {
        if (!command.scope) throw Error("missing-scope");
        completed = {summary:result,parts:command.refs.filter((_,i)=>i%2 === 0),scope:command.scope};
      }
      return result;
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
      const ref = artifact("inputs.json",command); inputs.set(ref.sha256,command); return ref;
    },
    locate(machine:string,ref:Artifact) { const result = origins.get(key(machine,ref)); if (!result) throw Error("missing-origin"); return result; },
    async transfer(source:Pin,target:string) {return copyPart(source,target);},
    async pinBackup(machine:string,generation:string,candidate:Pin) {
      const id = `${generation}:${machine}`, prior = publications.get(id);
      if (prior) {log.push(`reopen-pin:${id}`); return prior;}
      log.push(`pin:${id}`);
      const saved = pin(machines[0],artifact("pin.json",{machine,generation,candidate}),`pin:${id}`);
      publications.set(id,saved);
      return saved;
    },
    async observePin(machine:string,generation:string,candidate:Pin,published:Pin) {
      log.push(`readback:${generation}:${machine}`);
      if (missingB && generation === "B" && machine === machines[7]) throw Error("missing-pin");
      const result = pin(machines[0],artifact("readback.json",{machine,generation,candidate,published}),`readback:${generation}:${machine}`);
      if (!falseObservation) result.ref.from.slot = `observe-${hash(String(++observationAttempt)).slice(0,32)}`;
      observedPins.add(`${generation}:${machine}`);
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

describe("first cold plan", () => {
  it("never syncs before the last independent A pin readback",async () => {
    const f = fixture();
    const result = await prepareLedger(f.driver,f.control);
    expect(result.name).toBe("summary.json");
    const sync = f.log.findIndex(x=>x.startsWith("db:sync:"));
    expect(sync).toBeGreaterThan(f.log.indexOf(`readback:A:${machines[7]}`));
    expect(f.log.filter(x=>x.startsWith("readback:A:"))).toHaveLength(8);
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
    await expect(prepareLedger(f.driver,f.control)).resolves.toMatchObject({name:"summary.json"});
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
    await expect(prepareLedger(f.driver,f.control)).resolves.toMatchObject({name:"summary.json"});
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
    await expect(prepareLedger(f.driver,f.control)).resolves.toMatchObject({name:"summary.json"});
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
    await expect(prepareLedger(f.driver,f.control)).resolves.toMatchObject({name:"summary.json"});
  });
  it("carries each original producer and its exact hub copy to planning",async () => {
    const f = fixture(); f.strictOrigins();
    await expect(prepareLedger(f.driver,f.control)).resolves.toMatchObject({name:"summary.json"});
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

describe("joined preparation ports", () => {
  it("refuses collection without fresh quiet and restarter proof",async () => {
    const f = providerFixture("db:collect"), b = {...f.ref,from:{...f.ref.from,action:hash("backup-b")}};
    const scope:PlanScope = {cohort:[f.site.machine],limits:{[f.site.machine]:{partBytes:100,planBytes:100}},backups:{[f.site.machine]:{a:f.ref,b}}};
    const joined = bindPreparationPorts({...f.ports,approvedScope:async()=>{throw Error("unbound enrollment");},planBinding:async()=>{throw Error("unbound record");}});
    f.stale();
    await expect(joined.collect(f.site,f.inventory,`ledger-${run}`,"first",{run,action:hash("collect"),slot:"act"},scope)).rejects.toThrow("migration-quiet-required");
    await expect(joined.plan(f.site,[],100,f.ports.planIO,{run,action:hash("plan"),slot:"act"},scope)).rejects.toThrow("migration-quiet-required");
    expect(f.log).not.toContain("collect");
    await expect(joined.discover(f.site)).rejects.toThrow("unbound enrollment");
    await expect(joined.planScope(f.site,f.request)).rejects.toThrow("unbound record");
    expect(f.log).not.toContain("discover");
    const other = providerFixture("db:collect"); other.failRestarters();
    const blocked = bindPreparationPorts({...other.ports,approvedScope:async()=>{throw Error("unbound enrollment");},planBinding:async()=>{throw Error("unbound record");}});
    await expect(blocked.collect(other.site,other.inventory,`ledger-${run}`,"first",{run,action:hash("collect"),slot:"act"},scope)).rejects.toThrow("migration-restarters-required");
  });
});

describe("first-plan providers", () => {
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
    f.setInput({version:1,verb:"db:plan",parts:f.ref,limit:100});
    const provider = preparationProviders(f.ports).get("db:plan") as Provider;
    await expect(provider.act(f.site,f.request)).resolves.toEqual(f.ref.artifact);
    f.setInput({version:1,verb:"db:plan",parts:f.ref,limit:101});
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
    f.setInput({version:1,verb:"db:plan",parts:f.ref,limit:100});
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
