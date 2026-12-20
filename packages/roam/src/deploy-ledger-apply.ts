import { createHash } from "node:crypto";
import { verifyHomeEvidence } from "./ledger-upgrade-check";
import type { MachineId } from "@spider/db-core/roam/types";
import type { CheckedFile, HomeProof } from "@spider/db-core/roam/upgrade-contracts";
import { requireMigrationRestarters, type InhibitionJournal as Ref, type RestarterCheck } from "./deploy-inhibit";
import { requireMigrationQuiet, type CensusResult } from "./deploy-roster";
import { canonicalJson, type Artifact, type Provider, type Request, type Site, type Stage } from "./deploy-wire";
import type { Digest, FleetRun } from "./fleet-record";
import { createCommitApply, ForwardOnly, type ApplyIntent, type ApplyRecord } from "./deploy-ledger-intent";

type Cut = {id:"ledger-v15"; mode:"trial"|"apply"; attempt:string; approval:Digest; scope:Digest; release:Digest;
  old:Readonly<Record<MachineId,Digest>>; helper:Digest; policy:Digest; window:{start:number;end:number}; environment:"isolated"|"live"};
type WriteVerb = "db:apply"|"db:export"|"db:proof"|"db:committed";
type DbVerb = WriteVerb | "db:inventory"|"db:backup-a"|"db:sync"|"db:streams"|"db:backup-b"|"db:collect"|"db:plan"|"db:distribute"|"db:repeat"|"db:preflight";
export type Driver = {run:FleetRun; cut:Cut; sites:readonly MachineId[];
  effect(target:MachineId,verb:DbVerb,input:Artifact,ordinal:number):Promise<Artifact>;
  read(target:MachineId,ref:Artifact):Promise<Buffer>; transfer(from:MachineId,to:MachineId,ref:Artifact):Promise<Artifact>; check():Promise<void>};
type Unit = {id:string; machine:MachineId; pass:"base"|"repo"; files:readonly string[]; requires:readonly string[]; exports:readonly string[]};
type LedgerPlan = {cohort:string; manifest:Artifact; plan:Artifact; confirm:Digest; parts:readonly Artifact[]; release:Digest; limit:number};
type Repeat = {plan:LedgerPlan; units:readonly Unit[]};
type ColdResult = {census:CensusResult; restarters:RestarterCheck};
type FileState = {file:string; machine:MachineId} & ({state:"untouched"|"unknown"}|{state:"committed"; schema:number; backup:Artifact});
type Job = {unit:Unit} & (
  {verb:"db:apply"; proof?:Artifact} | {verb:"db:export"; key:string} |
  {verb:"db:proof"; proofs:readonly Artifact[]} | {verb:"db:committed"}
);
export type ApplyPorts = {
  record:ApplyRecord;
  // Reclose admission first. Only contain positively identified successors, never a transaction.
  contain(d:Driver):Promise<void>;
  settle(d:Driver):Promise<{run:FleetRun; state:"settled"|"in-flight"|"unknown"}>;
  requireTrial(d:Driver):Promise<Artifact>;
  repeatLedger(d:Driver,pin:Artifact):Promise<Repeat>;
  reopenSealed(d:Driver,pin:Artifact,intent:ApplyIntent):Promise<Repeat>;
  confirmCut(run:FleetRun,plan:Digest):Promise<Artifact>;
  locate(machine:MachineId,artifact:Artifact):Ref;
  checked(plan:LedgerPlan):Promise<readonly CheckedFile[]>;
  cold(machine:MachineId):Promise<ColdResult>;
  // B07 reconstructs committed bindings and verifies the actual product backup on every sample.
  observe(d:Driver,repeat:Repeat):Promise<readonly FileState[]>;
  verifyBackupSet(machine:MachineId,untouched:readonly string[]):Promise<void>;
  verifyRetired(plan:LedgerPlan):Promise<void>;
  // Check exact answer or same-cut renewal, reservation, owners, staged pins and continuous exclusion.
  authorize(d:Driver,plan:LedgerPlan,answer:Ref):Promise<void>;
  // Materialize canonical inputs only. Use the saved unit ID and settled prior attempt to
  // allocate a fresh continuation ordinal. No intent or grant here.
  prepare(d:Driver,plan:LedgerPlan,job:Job):Promise<{input:Artifact; ordinal:number; parent:Digest}>;
  dispatchRecorded(run:FleetRun,intent:ApplyIntent):Promise<void>;
  proof(bytes:Buffer):HomeProof;
  exportKey(proof:HomeProof):string;
  verifyCommitted(unit:Unit,artifact:Artifact):Promise<void>;
};

function requireCut(ok:unknown):asserts ok {
  if (!ok) throw Error("ledger-apply-held");
}

function coverage(d:Driver, {plan,units}:Repeat, files:readonly CheckedFile[]) {
  requireCut(plan.release===d.cut.release && units.length && files.length);
  const owners = new Map(files.map(f=>[f.inventory.file.instance,f.machine]));
  const ids = new Set<string>(), producers = new Map<string,Unit>();
  requireCut(owners.size===files.length);
  for (const unit of units) {
    requireCut(unit.id && !ids.has(unit.id) && d.sites.includes(unit.machine) && unit.files.length);
    ids.add(unit.id);
    for (const file of unit.files) {
      requireCut(owners.get(file)===unit.machine);
      owners.delete(file);
    }
    for (const key of unit.requires) requireCut(producers.has(key));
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
  const byFile = new Map(rows.map(row=>[row.file,row]));
  if (rows.length!==byFile.size || rows.some(row=>row.state==="unknown")) throw new ForwardOnly();
  const pending = new Set<string>();
  for (const unit of r.units) {
    // Units run serially. A partial unit is valid; a later commit beyond it isn't.
    const earlierPending = pending.size>0;
    for (const file of unit.files) {
      const row = byFile.get(file);
      if (!row || row.machine!==unit.machine) throw new ForwardOnly();
      byFile.delete(file);
      if (row.state==="untouched") pending.add(file);
      else if (earlierPending || row.state!=="committed" || row.schema!==15 ||
          !Number.isSafeInteger(row.backup?.bytes) || row.backup.bytes<=0 || !/^[a-f0-9]{64}$/.test(row.backup.sha256)) {
        throw new ForwardOnly();
      }
    }
  }
  if (byFile.size) throw new ForwardOnly();
  for (const site of d.sites) {
    const untouched = r.units.filter(u=>u.machine===site).flatMap(u=>u.files.filter(f=>pending.has(f)));
    await p.verifyBackupSet(site,untouched);
  }
  await p.verifyRetired(r.plan);
  return pending;
}

async function verifiedProof(p:ApplyPorts,d:Driver,files:readonly CheckedFile[],a:Artifact,key:string) {
  const bytes = await d.read(d.run.spec.hub,a);
  requireCut(bytes.length===a.bytes && createHash("sha256").update(bytes).digest("hex")===a.sha256);
  const proof = p.proof(bytes);
  verifyHomeEvidence(files,[proof]);
  requireCut(p.exportKey(proof)===key);
  return proof;
}

export function createLedgerApply(p:ApplyPorts):(d:Driver,pin:Artifact)=>Promise<void> {
  const commitApply = createCommitApply(p.record);
  return async function convertLedger(d:Driver,pin:Artifact):Promise<void> {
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
        latch.firstApply.sha256===latch.child.inputsSha256 && latch.answer.from.run===d.run.spec.run);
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
      const answer = latch?.answer ?? p.locate(hub,await p.confirmCut(current,plan.confirm));
      requireCut(answer.from.run===current.spec.run);
      async function guard() {
        await quiet(p,d);
        await d.check();
        await p.authorize(d,plan,answer);
      }
      async function effect(job:Exclude<Job,{verb:"db:apply"}>) {
        await guard();
        const {input,ordinal} = await p.prepare(d,plan,job);
        await guard();
        return d.effect(job.unit.machine,job.verb,input,ordinal);
      }
      async function copy(from:MachineId,to:MachineId,a:Artifact) {
        if (from===to) return a;
        await guard();
        const result = await d.transfer(from,to,a);
        requireCut(result.sha256===a.sha256 && result.bytes===a.bytes);
        return result;
      }
      const exports = new Map<string,Artifact>();
      async function dependencies(unit:Unit) {
        const proofs:Artifact[] = [], homes:HomeProof[] = [];
        for (const key of new Set(unit.requires)) {
          const source = producers.get(key);
          requireCut(source && source.files.every(f=>!pending.has(f)));
          let ref = exports.get(key);
          if (!ref) {
            const produced = await effect({unit:source,verb:"db:export",key});
            ref = await copy(source.machine,hub,produced);
            exports.set(key,ref);
          }
          homes.push(await verifiedProof(p,d,files,ref,key));
          proofs.push(await copy(hub,unit.machine,ref));
        }
        verifyHomeEvidence(files,homes);
        return proofs.length ? effect({unit,verb:"db:proof",proofs}) : undefined;
      }
      for (const unit of units) {
        if (unit.files.some(f=>pending.has(f))) {
          const proof = await dependencies(unit);
          await guard();
          const {input,ordinal,parent} = await p.prepare(d,plan,{unit,verb:"db:apply",proof});
          await unchanged();
          await guard();
          if (!latch) {
            const intent:ApplyIntent = {unit:unit.id,plan:plan.confirm,answer,firstApply:input,
              child:{parent,ordinal,target:unit.machine,inputsSha256:input.sha256,step:"convert",verb:"db:apply"}};
            // Once the append starts, even an exception can mean a durable write.
            forward = true;
            const saved = await commitApply(current,intent);
            latch = intent;
            await unchanged();
            await guard();
            await p.dispatchRecorded(saved,intent);
          } else await d.effect(unit.machine,"db:apply",input,ordinal);
          await settledRun();
          for (const f of unit.files) pending.delete(f);
          await unchanged();
        }
        await p.verifyCommitted(unit,await effect({unit,verb:"db:committed"}));
      }
      await settledRun();
      requireCut(latch && !(await scan(p,d,r)).size);
      await guard();
    } catch (error) {
      if (!forward && !(error instanceof ForwardOnly)) throw error;
      try { await p.contain(d); } finally { throw new ForwardOnly(); }
    }
  };
}

type At = Stage["manifest"]["from"];
type Inputs = <T>(site:Site,q:Request,parse:(v:unknown)=>T)=>T;
type LocalCut = {site:Site;plan:LedgerPlan;proof?:Ref;at:At};
type WriteInputs = {unit:string;plan:Ref;key:string|null;proof:Ref|null;exports:readonly Ref[]};
export type WritePorts = {
  // Resolve the saved child and its exact inputs from the record, not the request body.
  bind(site:Site,q:Request):Promise<{cut:Cut;plan:LedgerPlan;unit:Unit;inputs:WriteInputs;intent:ApplyIntent}>;
  cold(site:Site,at:At):Promise<ColdResult>;
  authorize(site:Site,q:Request):Promise<void>;
  checkLocal(c:LocalCut):Promise<Artifact>;
  applyUnit(c:LocalCut,u:Unit):Promise<Artifact>;
  observeUnit(c:LocalCut,u:Unit):Promise<Artifact>;
  exportHome(c:LocalCut,u:Unit,key:string):Promise<Artifact>;
  readHomes(c:LocalCut,refs:readonly Ref[]):Promise<readonly HomeProof[]>;
  writeProof(c:LocalCut,homes:readonly HomeProof[]):Promise<Artifact>;
  checked:ApplyPorts["checked"];
  exportKey:ApplyPorts["exportKey"];
};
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
          requireCut(verb==="db:apply" && keys.length && inputs.proof.from.run===q.run);
          c.proof = inputs.proof;
        }
        if (verb!=="db:export") requireCut(inputs.key===null);
        if (verb!=="db:proof") requireCut(!inputs.exports.length);
        await fence();
        switch (verb) {
          case "db:apply":
            requireCut(!keys.length || c.proof);
            if (q.role==="observe") return p.observeUnit(c,unit);
            await p.checkLocal(c);
            await fence();
            return p.applyUnit(c,unit);
          case "db:committed": return p.observeUnit(c,unit);
          case "db:export":
            requireCut(inputs.key && unit.exports.includes(inputs.key));
            return p.exportHome(c,unit,inputs.key);
          case "db:proof": {
            requireCut(keys.length && inputs.exports.length===keys.length && inputs.exports.every(ref=>ref.from.run===q.run));
            const homes = await p.readHomes(c,inputs.exports);
            verifyHomeEvidence(await p.checked(plan),homes);
            requireCut(homes.length===keys.length && homes.every((home,i)=>p.exportKey(home)===keys[i]));
            return p.writeProof(c,homes);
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
          return {action:q.action,target:q.target,job:nonce,at:Date.now(),digest:result.sha256,facts:{verb,result}};
        }
      };
    }
    const verbs:readonly WriteVerb[] = ["db:apply","db:export","db:proof","db:committed"];
    return new Map(verbs.map(verb=>[verb,provider(verb)]));
  };
}
