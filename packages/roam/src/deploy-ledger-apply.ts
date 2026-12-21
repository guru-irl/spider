import { createHash } from "node:crypto";
import { verifyHomeEvidence } from "./ledger-upgrade-check";
import type { MachineId } from "@spider/db-core/roam/types";
import type { CheckedFile, HomeProof } from "@spider/db-core/roam/upgrade-contracts";
import { requireMigrationRestarters, type InhibitionJournal as Ref, type RestarterCheck } from "./deploy-inhibit";
import { requireMigrationQuiet, type CensusResult } from "./deploy-roster";
import { canonicalJson, type Artifact, type Provider, type Request, type Site } from "./deploy-wire";
import type { Digest, FleetRun } from "./fleet-record";
import { createCommitApply, ForwardOnly, type ApplyIntent, type ApplyRecord } from "./deploy-ledger-intent";
import { homeProofKey } from "./deploy-ledger-order";
import type { At, Cut, Driver, Inputs, WriteVerb } from "./deploy-migration";
import { migrationOrdinal } from "./fleet-migration";
import type { LedgerPlan } from "./deploy-ledger-plan";
import { createOrderedLocal, type LocalCut, type LocalPorts, type Unit } from "./deploy-ledger-local";
export type { Driver } from "./deploy-migration";
type Repeat = {plan:LedgerPlan; units:readonly Unit[]};
type ColdResult = {census:CensusResult; restarters:RestarterCheck};
type FileState = {file:string; machine:MachineId} & ({state:"untouched"|"unknown"}|{state:"committed"; schema:number; backup:Artifact});
type Job = {unit:Unit} & (
  {verb:"db:apply"; proof?:Ref} | {verb:"db:export"; key:string} |
  {verb:"db:proof"; proofs:readonly Ref[]; completed:readonly {unit:string;machine:MachineId;ref:Ref}[]} | {verb:"db:committed";proof?:Ref}
);
export type ApplyPorts = {
  record:ApplyRecord;
  // Reclose admission first. Only contain positively identified successors, never a transaction.
  contain(d:Driver):Promise<void>;
  settle(d:Driver):Promise<{run:FleetRun; state:"settled"|"in-flight"|"unknown"}>;
  requireTrial(d:Driver):Promise<Ref>;
  repeatLedger(d:Driver,pin:Ref):Promise<Repeat>;
  reopenSealed(d:Driver,pin:Ref,intent:ApplyIntent):Promise<Repeat>;
  confirmCut(run:FleetRun,plan:Digest):Promise<Ref>;
  checked(plan:LedgerPlan):Promise<readonly CheckedFile[]>;
  cold(machine:MachineId):Promise<ColdResult>;
  // B07 reconstructs committed bindings and verifies the actual product backup on every sample.
  observe(d:Driver,repeat:Repeat):Promise<readonly FileState[]>;
  verifyBackupSet(machine:MachineId,untouched:readonly string[]):Promise<void>;
  verifyRetired(plan:LedgerPlan):Promise<void>;
  // Check exact answer or same-cut renewal, reservation, owners, staged pins and continuous exclusion.
  authorize(d:Driver,plan:LedgerPlan,answer:Ref):Promise<void>;
  // Materialize canonical inputs only. Use the saved unit ID and settled prior attempt to
  // allocate a fresh continuation sample. No intent or grant here.
  prepare(d:Driver,plan:LedgerPlan,job:Job):Promise<{input:Ref; sample:number; parent:Digest}>;
  dispatchRecorded(run:FleetRun,intent:ApplyIntent):Promise<void>;
  proof(bytes:Buffer):HomeProof;
  verifyCommitted(unit:Unit,ref:Ref):Promise<void>;
};

function requireCut(ok:unknown):asserts ok {
  if (!ok) throw Error("ledger-apply-held");
}

const fileKey = (machine:MachineId,file:string) => canonicalJson([machine,file]);

function coverage(d:Driver, {plan,units}:Repeat, files:readonly CheckedFile[]) {
  requireCut(plan.release===d.cut.release && units.length && files.length);
  const owners = new Set(files.map(f=>fileKey(f.machine,f.inventory.file.path)));
  const instances = new Set(files.map(f=>f.inventory.file.instance));
  const ids = new Set<string>(), producers = new Map<string,Unit>();
  requireCut(owners.size===files.length && instances.size===files.length && files.every(file=>file.manifest===plan.confirm && file.release===plan.release));
  for (const unit of units) {
    requireCut(unit.id && !ids.has(unit.id) && d.sites.includes(unit.machine) && Array.isArray(unit.files) && unit.files.length &&
      Array.isArray(unit.requires) && Array.isArray(unit.proofs) && Array.isArray(unit.exports) &&
      new Set(unit.requires).size===unit.requires.length && new Set(unit.proofs).size===unit.proofs.length && new Set(unit.exports).size===unit.exports.length);
    for (const file of unit.files) {
      const key = fileKey(unit.machine,file);
      requireCut(owners.has(key));
      owners.delete(key);
    }
    for (const id of unit.requires) requireCut(ids.has(id));
    for (const key of unit.proofs) {
      const producer = producers.get(key);
      requireCut(producer && unit.requires.includes(producer.id));
    }
    ids.add(unit.id);
    for (const key of unit.exports) {
      requireCut(key && !producers.has(key));
      producers.set(key,unit);
    }
  }
  requireCut(!owners.size);
  return producers;
}

async function quiet(p:ApplyPorts,d:Driver) {
  for (const site of d.sites) {
    const {census,restarters} = await p.cold(site);
    requireMigrationQuiet(census);
    requireMigrationRestarters(restarters);
  }
}

// Observe independently of the write window. Neither a claim nor a missing
// reply is evidence that a file is still at B or already committed.
async function scan(p:ApplyPorts,d:Driver,r:Repeat) {
  await quiet(p,d);
  const rows = await p.observe(d,r);
  const byFile = new Map(rows.map(row=>[fileKey(row.machine,row.file),row]));
  if (rows.length!==byFile.size || rows.some(row=>row.state==="unknown")) throw new ForwardOnly();
  const pending = new Set<string>();
  for (const unit of r.units) {
    // Units run serially. A partial unit is valid; a later commit beyond it isn't.
    const earlierPending = pending.size>0;
    for (const file of unit.files) {
      const key = fileKey(unit.machine,file), row = byFile.get(key);
      if (!row || row.machine!==unit.machine) throw new ForwardOnly();
      byFile.delete(key);
      if (row.state==="untouched") pending.add(key);
      else if (earlierPending || row.state!=="committed" || row.schema!==15 ||
          !Number.isSafeInteger(row.backup?.bytes) || row.backup.bytes<=0 || !/^[a-f0-9]{64}$/.test(row.backup.sha256)) {
        throw new ForwardOnly();
      }
    }
  }
  if (byFile.size) throw new ForwardOnly();
  for (const site of d.sites) {
    const untouched = r.units.filter(u=>u.machine===site).flatMap(u=>u.files.filter(f=>pending.has(fileKey(site,f))));
    await p.verifyBackupSet(site,untouched);
  }
  await p.verifyRetired(r.plan);
  return pending;
}

async function verifiedProof(p:ApplyPorts,d:Driver,files:readonly CheckedFile[],ref:Ref,key:string) {
  const bytes = await d.read(d.run.spec.hub,ref), a = ref.artifact;
  requireCut(bytes.length===a.bytes && createHash("sha256").update(bytes).digest("hex")===a.sha256);
  const proof = p.proof(bytes);
  requireCut(homeProofKey(files,proof)===key);
  return proof;
}

export function createLedgerApply(p:ApplyPorts):(d:Driver,pin:Ref)=>Promise<void> {
  const commitApply = createCommitApply(p.record);
  return async function convertLedger(d:Driver,pin:Ref):Promise<void> {
    requireCut(d.cut.mode==="apply" && d.cut.id==="ledger-v15");
    let forward = true;
    try {
      const hub = d.run.spec.hub;
      const machines = new Set(d.sites);
      requireCut(machines.has(hub) && machines.size===d.sites.length && machines.size===d.run.spec.machines.length &&
        d.run.spec.machines.every(m=>machines.has(m)));
      const initial = p.record.inspect(d.run);
      const settled = await p.settle(d);
      requireCut(settled.state==="settled" && settled.run.specSha256===d.run.specSha256);
      const state = p.record.inspect(settled.run);
      requireCut(initial.kind!=="ambiguous" && initial.kind!=="trial" && state.kind!=="ambiguous" && state.kind!=="trial" &&
        (initial.kind==="clear" || canonicalJson(initial)===canonicalJson(state)));
      forward = state.kind==="latched";
      let latch = state.kind==="latched" ? state.intent : null;
      await p.requireTrial(d);
      await quiet(p,d);
      const r = latch ? await p.reopenSealed(d,pin,latch) : await p.repeatLedger(d,pin);
      const {plan,units} = r;
      const files = await p.checked(plan);
      const producers = coverage(d,r,files);
      if (latch) requireCut(latch.plan===plan.confirm && latch.unit===units[0].id &&
        latch.child.verb==="db:apply" && latch.child.step==="convert" && latch.child.target===units[0].machine &&
        latch.firstApply.artifact.sha256===latch.child.inputsSha256 && latch.firstApply.from.run===d.run.spec.run && latch.answer.from.run===d.run.spec.run);
      const pending = await scan(p,d,r);
      if (!latch && pending.size!==files.length) throw new ForwardOnly();
      async function settledRun() {
        const next = await p.settle(d);
        const seen = p.record.inspect(next.run);
        const expected = latch ? {kind:"latched",intent:latch} : {kind:"clear"};
        if (next.state!=="settled" || next.run.specSha256!==d.run.specSha256 ||
            canonicalJson(seen)!==canonicalJson(expected)) throw new ForwardOnly();
        return next.run;
      }
      async function unchanged() {
        const observed = await scan(p,d,r);
        if (observed.size!==pending.size || ![...observed].every(f=>pending.has(f))) throw new ForwardOnly();
      }
      const current = await settledRun();
      const answer = latch?.answer ?? await p.confirmCut(current,plan.confirm);
      requireCut(answer.from.run===current.spec.run);
      async function guard() {
        await quiet(p,d);
        await d.check();
        await p.authorize(d,plan,answer);
      }
      async function effect(job:Exclude<Job,{verb:"db:apply"}>) {
        await guard();
        const {input,sample} = await p.prepare(d,plan,job);
        await guard();
        return d.effect(job.unit.machine,job.verb,input,sample);
      }
      async function copy(from:MachineId,to:MachineId,a:Ref) {
        if (from===to) return a;
        await guard();
        const result = await d.transfer(from,to,a);
        requireCut(result.artifact.sha256===a.artifact.sha256 && result.artifact.bytes===a.artifact.bytes);
        return result;
      }
      const exports = new Map<string,Ref>(), committed = new Map<string,Ref>();
      const byId = new Map(units.map(unit=>[unit.id,unit]));
      async function exported(source:Unit,key:string){
        let ref=exports.get(key);
        if(!ref){
          const produced=await effect({unit:source,verb:'db:export',key});
          ref=await copy(source.machine,hub,produced);
          exports.set(key,ref);
        }
        return ref;
      }
      async function dependencies(unit:Unit) {
        const proofs:Ref[] = [], homes:HomeProof[] = [];
        const completed:{unit:string;machine:MachineId;ref:Ref}[] = [];
        for (const id of unit.requires) {
          const source = byId.get(id), receipt = committed.get(id);
          requireCut(source && receipt && source.files.every(f=>!pending.has(fileKey(source.machine,f))));
          completed.push({unit:id,machine:source.machine,ref:await copy(source.machine,unit.machine,receipt)});
        }
        for (const key of unit.proofs) {
          const source = producers.get(key);
          requireCut(source && source.files.every(f=>!pending.has(fileKey(source.machine,f))));
          const ref=await exported(source,key);
          homes.push(await verifiedProof(p,d,files,ref,key));
          proofs.push(await copy(hub,unit.machine,ref));
        }
        verifyHomeEvidence(files,homes);
        return completed.length ? effect({unit,verb:"db:proof",proofs,completed}) : undefined;
      }
      for (const unit of units) {
        const proof = await dependencies(unit);
        if (unit.files.some(f=>pending.has(fileKey(unit.machine,f)))) {
          await guard();
          const {input,sample,parent} = await p.prepare(d,plan,{unit,verb:"db:apply",proof});
          await unchanged();
          await guard();
          if (!latch) {
            const intent:ApplyIntent = {unit:unit.id,plan:plan.confirm,answer,firstApply:input,
              child:{parent,ordinal:migrationOrdinal("convert","db:apply",sample),target:unit.machine,inputsSha256:input.artifact.sha256,step:"convert",verb:"db:apply"}};
            // Once the append starts, even an exception can mean a durable write.
            forward = true;
            const saved = await commitApply(await settledRun(),intent);
            latch = intent;
            await unchanged();
            await guard();
            await p.dispatchRecorded(saved,intent);
          } else await d.effect(unit.machine,"db:apply",input,sample);
          await settledRun();
          for (const f of unit.files) pending.delete(fileKey(unit.machine,f));
          await unchanged();
        }
        const receipt = await effect({unit,verb:"db:committed",proof});
        await p.verifyCommitted(unit,receipt);
        committed.set(unit.id,receipt);
      }
      // A home with no dependent unit still determines the result that
      // every holder must acknowledge. Never infer it from the ack itself.
      for(const [key,source] of producers)if(!exports.has(key)){
        await verifiedProof(p,d,files,await exported(source,key),key);
      }
      await settledRun();
      requireCut(latch && !(await scan(p,d,r)).size);
      await guard();
    } catch (error) {
      if (!forward && !(error instanceof ForwardOnly)) throw error;
      try { await p.contain(d); }
      catch { throw new ForwardOnly(Error('ledger-containment-unverified')); }
      throw new ForwardOnly(error);
    }
  };
}

export type WriteInputs = {unit:string;plan:Ref;key:string|null;proof:Ref|null;exports:readonly Ref[];completed:readonly Ref[]};
export type WritePorts = {
  // Resolve the saved child and its exact inputs from the record, not the request body.
  bind(site:Site,q:Request):Promise<{cut:Cut;plan:LedgerPlan;unit:Unit;inputs:WriteInputs;intent:ApplyIntent}>;
  cold(site:Site,at:At):Promise<ColdResult>;
  authorize(site:Site,q:Request):Promise<void>;
  checkLocal(c:LocalCut,unit:Unit):Promise<Artifact>;
  applyUnit(c:LocalCut,u:Unit):Promise<Artifact>;
  observeUnit(c:LocalCut,u:Unit):Promise<Artifact>;
  exportHome(c:LocalCut,u:Unit,key:string):Promise<Artifact>;
  readHomes(c:LocalCut,refs:readonly Ref[]):Promise<readonly HomeProof[]>;
  // Reopen the exact independently observed db:committed producers in the authenticated run.
  readCompleted(c:LocalCut,refs:readonly Ref[],required:readonly string[]):Promise<readonly string[]>;
  writeProof(c:LocalCut,homes:readonly HomeProof[],completed:readonly string[]):Promise<Artifact>;
  checked:ApplyPorts["checked"];
};
export function bindLocalWritePorts(input:Omit<WritePorts,"checkLocal"|"applyUnit"|"observeUnit">,
  local:Omit<LocalPorts,"order"|"cold">):WritePorts {
  const operations = createOrderedLocal({...local,cold:input.cold});
  return {...input,...operations};
}

export function createApplyProviders(p:WritePorts):(read:Inputs)=>ReadonlyMap<WriteVerb,Provider> {
  return function applyProviders(read) {
    function provider(verb:WriteVerb):Provider {
      async function execute(site:Site,q:Request,slot:string):Promise<Artifact> {
        const step:string=q.step, action:string=q.verb;
        requireCut(step==="convert" && action===verb && q.target===site.machine);
        const at = {run:q.run,action:q.action,slot};
        async function fence() {
          const {census,restarters} = await p.cold(site,at);
          requireMigrationQuiet(census);
          requireMigrationRestarters(restarters);
          if (q.role==="act") await p.authorize(site,q);
        }
        const {cut,plan,unit,inputs,intent} = await p.bind(site,q);
        requireCut(cut.id==="ledger-v15" && cut.mode==="apply" && cut.release===plan.release &&
          Array.isArray(unit.requires) && Array.isArray(unit.proofs) && new Set(unit.requires).size===unit.requires.length &&
          new Set(unit.proofs).size===unit.proofs.length &&
          intent.plan===plan.confirm && intent.answer.from.run===q.run && unit.machine===site.machine &&
          inputs.unit===unit.id && inputs.plan.from.run===q.run && inputs.plan.artifact.sha256===plan.plan.sha256);
        read(site,q,value=>{
          const bytes = canonicalJson(value);
          requireCut(bytes===canonicalJson(inputs) && "inputsSha256" in q &&
            createHash("sha256").update(bytes).digest("hex")===q.inputsSha256);
          return inputs;
        });
        const c:LocalCut = {site,plan,at};
        const keys = [...new Set(unit.requires)];
        if (inputs.proof) {
          requireCut((verb==="db:apply" || verb==="db:committed") && keys.length && inputs.proof.from.run===q.run);
          c.proof = inputs.proof;
        }
        if (verb!=="db:export") requireCut(inputs.key===null);
        if (verb!=="db:proof") requireCut(!inputs.exports.length && !inputs.completed.length);
        await fence();
        switch (verb) {
          case "db:apply":
            requireCut(!keys.length || c.proof);
            if (q.role==="observe") return p.observeUnit(c,unit);
            await p.checkLocal(c,unit);
            await fence();
            return p.applyUnit(c,unit);
          case "db:committed":
            requireCut(!keys.length || c.proof);
            return p.observeUnit(c,unit);
          case "db:export":
            requireCut(inputs.key && unit.exports.includes(inputs.key));
            return p.exportHome(c,unit,inputs.key);
          case "db:proof": {
            requireCut(keys.length && inputs.completed.length===keys.length && inputs.completed.every(ref=>ref.from.run===q.run) &&
              new Set(inputs.completed.map(ref=>ref.from.action)).size===inputs.completed.length &&
              inputs.exports.length===unit.proofs.length && inputs.exports.every(ref=>ref.from.run===q.run));
            const completed = await p.readCompleted(c,inputs.completed,keys), homes = await p.readHomes(c,inputs.exports);
            requireCut(completed.length===keys.length && new Set(completed).size===keys.length && keys.every(id=>completed.includes(id)));
            const files = await p.checked(plan);
            verifyHomeEvidence(files,homes);
            requireCut(homes.length===unit.proofs.length && homes.every((home,i)=>homeProofKey(files,home)===unit.proofs[i]));
            return p.writeProof(c,homes,completed);
          }
        }
      }
      return {
        async act(site,q) {
          requireCut(q.role==="act");
          return execute(site,q,"act");
        },
        async observe(site,q,nonce) {
          requireCut(q.role==="observe" && q.nonce===nonce);
          const result = await execute(site,q,`observe-${nonce.replaceAll("-","")}`);
          return {action:q.action,target:q.target,job:nonce,at:Date.now(),digest:result.sha256,facts:{verb,result,outputSha256:result.sha256}};
        }
      };
    }
    const verbs:readonly WriteVerb[] = ["db:apply","db:export","db:proof","db:committed"];
    return new Map(verbs.map(verb=>[verb,provider(verb)]));
  };
}
