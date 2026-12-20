import { createHash } from "node:crypto";
import type { MachineId } from "@spider/db-core/roam/types";
import { canonicalJson } from "./deploy-wire";
import type { Artifact, Request } from "./deploy-wire";
import type { Digest, FleetRun } from "./fleet-record";
import { requireEvidencePin, type Pin } from "./deploy-ledger-transfer";

export type Mode = "trial"|"apply";
export type Cut = {id:"ledger-v15";mode:Mode;attempt:string;approval:Digest;scope:Digest;release:Digest;old:Readonly<Record<MachineId,Digest>>;helper:Digest;policy:Digest;window:{start:number;end:number};environment:"isolated"|"live"};
export type PrepareVerb = "db:inventory"|"db:backup-a"|"db:sync"|"db:streams"|"db:backup-b"|"db:collect"|"db:plan"|"db:distribute"|"db:repeat"|"db:preflight";
export type WriteVerb = "db:apply"|"db:export"|"db:proof"|"db:committed";
export type DbVerb = PrepareVerb|WriteVerb;
export type Child = {parent:Digest;step:"prepare"|"convert";verb:DbVerb;target:MachineId;ordinal:number;inputsSha256:Digest};
export type MigrationRequest = Omit<Request,"step"|"verb"> & {step:Child["step"];verb:DbVerb;inputsSha256:Digest};
export type Settlement = {primary:Pin;artifacts:readonly Artifact[];observation:Pin;nonce:string};
export type DriverPorts = {
  /** Reopen the authoritative run, active parent and immutable plan. */
  active(run:FleetRun,cut:Cut):Promise<{parent:Digest;step:Child["step"];planned:readonly Child[]}>;
  actionId(parent:Digest,target:MachineId,verb:DbVerb,inputSha256:Digest,ordinal:number):Digest;
  /** Validate through the single joined request codec. */
  validateRequest(q:MigrationRequest):void;
  workerFor(run:FleetRun,target:MachineId):Digest;
  verifyInputs(pin:Pin):Promise<void>;
  /** Check policy, input origin, scope, reservation, route, generation and stage. */
  authorize(child:Child,input:Pin):Promise<void>;
  /** Recheck authorization and plan under the journal lock; sync intent and inputs. */
  intent(child:Child,input:Pin):Promise<{request:MigrationRequest;created:boolean}>;
  /** Recheck revocation and occupancy at the actual one-shot launch boundary. */
  dispatch(q:MigrationRequest):Promise<void>;
  /** Settle the original request, verify its explicit receipt and fresh readback, and fold all returned references. */
  settle(q:MigrationRequest):Promise<Settlement>;
  /** Resolve exactly one recorded producer or transfer result; never search by digest. */
  locate(machine:MachineId,a:Artifact):Pin;
  copy(source:Pin,to:MachineId):Promise<Pin>;
  read(pin:Pin,limit:number):Promise<Buffer>;
  check():Promise<void>;
};
export type Driver = {run:FleetRun;cut:Cut;sites:readonly MachineId[];effect(target:MachineId,verb:DbVerb,input:Artifact,ordinal:number):Promise<Artifact>;read(target:MachineId,ref:Artifact):Promise<Buffer>;transfer(from:MachineId,to:MachineId,ref:Artifact):Promise<Artifact>;check():Promise<void>};
const digest = (v:string) => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
const uuid = (v:string) => typeof v === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(v);
const uint = (v:number) => Number.isSafeInteger(v) && v >= 0 && !Object.is(v,-0);
const validArtifact = (a:Artifact) => !!a && typeof a === "object" && !Array.isArray(a) && Object.keys(a).length === 3 &&
  ["name","sha256","bytes"].every(k=>Object.hasOwn(a,k)) && typeof a.name === "string" && /^[a-z0-9-]{1,32}(\.[a-z0-9]{1,8})?$/.test(a.name) && digest(a.sha256) && uint(a.bytes);
const equalArtifact = (a:Artifact,b:Artifact) => validArtifact(a) && validArtifact(b) && a.name === b.name && a.sha256 === b.sha256 && a.bytes === b.bytes;
const childKey = (a:Child,b:Child) => a.parent === b.parent && a.verb === b.verb && a.target === b.target && a.ordinal === b.ordinal;
const equalChild = (a:Child,b:Child) => childKey(a,b) && a.step === b.step && a.inputsSha256 === b.inputsSha256;
const prepare = new Set<DbVerb>(["db:inventory","db:backup-a","db:sync","db:streams","db:backup-b","db:collect","db:plan","db:distribute"]);
const convert = new Set<DbVerb>(["db:inventory","db:repeat","db:preflight","db:apply","db:export","db:proof","db:committed"]);
const trial = new Set<DbVerb>(["db:inventory","db:backup-a","db:sync","db:streams","db:backup-b","db:collect","db:plan"]);
const pending=new Set<string>();

/** Ports must reopen the authenticated journal; intent validates and appends under its lock. */
export function createDriver(initial:FleetRun,approved:Cut,p:DriverPorts):Driver {
  const run=structuredClone(initial), cut=structuredClone(approved), sites=[...run.spec.machines];
  if (!uuid(run.spec.run) || !digest(run.specSha256) || new Set(sites).size !== sites.length || !sites.includes(run.spec.hub) ||
      cut.id !== "ledger-v15" || (cut.mode !== "trial" && cut.mode !== "apply")) throw Error("driver-invalid");
  function locate(machine:MachineId,artifact:Artifact):Pin {
    if (!sites.includes(machine) || !validArtifact(artifact)) throw Error("evidence-origin");
    const pin=structuredClone(p.locate(machine,structuredClone(artifact)));
    requireEvidencePin(machine,pin,256*1024*1024);
    if (!pin || pin.machine !== machine || !pin.ref || !pin.ref.from || pin.ref.from.run !== run.spec.run ||
        !digest(pin.ref.from.action) || !(pin.ref.from.slot === "in" || pin.ref.from.slot === "act" || /^observe-[a-f0-9]{32}$/.test(pin.ref.from.slot)) ||
        !equalArtifact(pin.ref.artifact,artifact)) throw Error("evidence-origin");
    return pin;
  }
  return {
    run:structuredClone(run),cut:structuredClone(cut),sites:[...sites],
    async effect(target,verb,input,ordinal) {
      input=structuredClone(input);
      if (run.outcome !== "active" || !sites.includes(target) || !validArtifact(input) || !uint(ordinal) || input.bytes > 1024*1024) throw Error("child-invalid");
      const key=canonicalJson([run.spec.run,target,verb,ordinal]);
      if (pending.has(key)) throw Error("child-pending");
      pending.add(key);
      try {
        await p.check();
        const pin=locate(target,input);
        await p.verifyInputs(structuredClone(pin));
        const active=structuredClone(await p.active(structuredClone(run),structuredClone(cut)));
        const child:Child={parent:active.parent,step:active.step,verb,target,ordinal,inputsSha256:input.sha256};
        const matches=active.planned.filter(row=>childKey(row,child));
        if (!digest(child.parent) || (child.step === "prepare" ? !prepare.has(verb) : child.step === "convert" ? !convert.has(verb) : true) ||
            cut.mode === "trial" && (child.step !== "prepare" || !trial.has(verb)) || matches.length !== 1 || !equalChild(matches[0],child)) throw Error("child-not-planned");
        await p.authorize(structuredClone(child),structuredClone(pin));
        const grant=await p.intent(structuredClone(child),structuredClone(pin));
        const q=structuredClone(grant.request), specBytes=Buffer.from(canonicalJson(run.spec));
        p.validateRequest(structuredClone(q));
        const expected=p.actionId(child.parent,target,verb,run.specSha256,ordinal);
        if (typeof grant.created !== "boolean" || q.version !== 1 || q.run !== run.spec.run || q.target !== target || q.parent !== child.parent || q.step !== child.step || q.verb !== verb ||
            q.ordinal !== ordinal || q.role !== "act" || !uuid(q.nonce) || !uint(q.revision) || !uint(q.intentAt) || q.inputsSha256 !== child.inputsSha256 ||
            q.specSha256 !== run.specSha256 || !validArtifact(q.input) || q.input.name !== "spec.json" || q.input.sha256 !== run.specSha256 ||
            q.input.bytes !== specBytes.length || createHash("sha256").update(specBytes).digest("hex") !== run.specSha256 ||
            q.action !== expected || !digest(expected) || !digest(q.workerSha256) || q.workerSha256 !== p.workerFor(structuredClone(run),target)) throw Error("child-grant");
        if (grant.created) {
          await p.check(); await p.authorize(structuredClone(child),structuredClone(pin));
          // A missing reply says nothing about whether the original act ran.
          try { await p.dispatch(structuredClone(q)); } catch { /* settle the same action */ }
        }
        const settled=structuredClone(await p.settle(structuredClone(q)));
        try {
          requireEvidencePin(target,settled.primary,256*1024*1024);
          requireEvidencePin(target,settled.observation,1024*1024);
        } catch { throw Error("child-unsettled"); }
        if (!settled || !settled.primary || settled.primary.machine !== target || settled.primary.ref.from.run !== q.run ||
            settled.primary.ref.from.action !== q.action || settled.primary.ref.from.slot !== "act" || !validArtifact(settled.primary.ref.artifact) ||
            !Array.isArray(settled.artifacts) || settled.artifacts.length > 512 || !settled.artifacts.every(validArtifact) ||
            new Set(settled.artifacts.map(a=>a.name)).size !== settled.artifacts.length ||
            settled.artifacts.filter(a=>equalArtifact(a,settled.primary.ref.artifact)).length !== 1 ||
            !uuid(settled.nonce) || settled.nonce === q.nonce || !settled.observation || settled.observation.machine !== target ||
            settled.observation.ref.from.run !== q.run || settled.observation.ref.from.action !== q.action ||
            settled.observation.ref.from.slot !== `observe-${settled.nonce.replaceAll("-","")}` || !validArtifact(settled.observation.ref.artifact)) throw Error("child-unsettled");
        return structuredClone(settled.primary.ref.artifact);
      } finally { pending.delete(key); }
    },
    async read(target,artifact) {
      artifact=structuredClone(artifact);
      await p.check();
      const pin=locate(target,artifact);
      if (artifact.bytes > 1024*1024) throw Error("control-limit");
      const bytes=await p.read(structuredClone(pin),1024*1024);
      if (!Buffer.isBuffer(bytes) || bytes.length !== artifact.bytes || createHash("sha256").update(bytes).digest("hex") !== artifact.sha256) throw Error("evidence-mismatch");
      return Buffer.from(bytes);
    },
    async transfer(from,to,artifact) {
      artifact=structuredClone(artifact);
      await p.check();
      if (!sites.includes(to) || from === to) throw Error("evidence-origin");
      const pin=locate(from,artifact), result=await p.copy(structuredClone(pin),to);
      requireEvidencePin(to,result,256*1024*1024);
      if (!result || result.machine !== to || result.ref.from.run !== run.spec.run || result.ref.from.slot !== "in" ||
          !digest(result.ref.from.action) || result.ref.from.action === pin.ref.from.action || !equalArtifact(result.ref.artifact,artifact)) throw Error("transfer-result");
      return structuredClone(result.ref.artifact);
    },
    async check() { await p.check(); },
  };
}
