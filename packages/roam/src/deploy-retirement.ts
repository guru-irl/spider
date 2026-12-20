import { createHash } from "node:crypto";
import type { MachineId } from "@spider/db-core/roam/types";
import { artifactPath, canonicalJson, encodeRequest, isArtifact, parseRequest, strictFleetJson, type Artifact, type Provider, type Request, type Site } from "./deploy-wire";
import { privateBytes, publishEvidence } from "./fleet-observe";
import { effectDigest } from "./fleet-evidence";
import { readAdmission } from "./deploy-admission";
import { RETIRE_AUDIT_LIMIT, retireStores, verifyRetireAudit, type RetireAuthorization } from "./store-retire";
import { validMigrationSpec } from "./fleet-migration";
import { parseScopeDocument, type RetireScope, type ScopeDocument } from "./deploy-cut-approval";
import type { MigrationSpec } from "./fleet-migration";
import type { InhibitionJournal as Ref } from "./deploy-inhibit";
import type { Driver } from "./deploy-driver";

export type RetirementSpec = Pick<MigrationSpec,"run"|"machines"> & {cut:Pick<MigrationSpec["cut"],"scope">};
/** The reader resolves a full target-local origin, never an artifact name alone. */
export type RetirementAuthority = {
  scope(spec:RetirementSpec):ScopeDocument;
  read(spec:RetirementSpec,target:MachineId,ref:Ref):Buffer;
};
export type RetirementInput = {mode:"skip"} | {mode:"retire";expect:Ref;protect:Ref;approved:RetireScope};
export type RetireStepInputs = {expect:Ref;protect:Ref}|null;
export type RetirementAudit = {sha256:string;bytes:number;parts:readonly Artifact[]};
/** Verify the exact artifacts captured from the act and a separate fresh observation. */
export function verifyRetirementEvidence(q:Request,input:RetirementInput,expectBytes:Buffer|null,claim:Buffer,resultBytes:Buffer,
  parts:readonly {artifact:Artifact;bytes:Buffer}[],facts:Readonly<Record<string,unknown>>):RetirementResult {
  const request=parseRequest(encodeRequest(q));
  insist(request.role==="act" && request.step==="prepare" && request.verb==="catalog:retire" && request.inputsSha256!==null &&
    Buffer.isBuffer(claim) && claim.length<=1048576 && Buffer.isBuffer(resultBytes) && resultBytes.length<=1048576 && Array.isArray(parts));
  const value:unknown=strictFleetJson(resultBytes);
  insist(resultBytes.equals(Buffer.from(canonicalJson(value))));
  const skipped=shape(value,["version","run","action","inputsSha256","mode"]) && value.mode==="skip";
  const retired=shape(value,["version","run","action","inputsSha256","mode","planSha256","audit","counts"]) && value.mode==="retire";
  insist((skipped || retired) && value.version===1 && value.run===q.run && value.action===q.action && value.inputsSha256===q.inputsSha256 && value.mode===input.mode);
  if (input.mode==="skip") insist(skipped && expectBytes===null && parts.length===0);
  else {
    insist(retired && Buffer.isBuffer(expectBytes) && expectBytes.length===input.expect.artifact.bytes && hash(expectBytes)===input.approved.expectSha256 &&
      input.expect.artifact.sha256===input.approved.expectSha256 && input.protect.artifact.sha256===input.approved.protectSha256 &&
      canonicalJson(value.counts)===canonicalJson(input.approved.counts) && typeof value.planSha256==="string" && /^[a-f0-9]{64}$/.test(value.planSha256) &&
      shape(value.audit,["sha256","bytes","parts"]) && typeof value.audit.sha256==="string" && /^[a-f0-9]{64}$/.test(value.audit.sha256) &&
      Number.isSafeInteger(value.audit.bytes) && (value.audit.bytes as number)>0 && (value.audit.bytes as number)<=RETIRE_AUDIT_LIMIT && Array.isArray(value.audit.parts) &&
      value.audit.parts.length===Math.ceil((value.audit.bytes as number)/partLimit) && parts.length===value.audit.parts.length);
    const length=value.audit.bytes as number, auditParts=value.audit.parts;
    const chunks=parts.map((part,index)=>{
      const name=length<=partLimit?"retire-audit.json":`retire-audit-${index}.bin`;
      insist(isArtifact(part.artifact) && canonicalJson(part.artifact)===canonicalJson(auditParts[index]) && part.artifact.name===name &&
        part.artifact.bytes===Math.min(partLimit,length-index*partLimit) && Buffer.isBuffer(part.bytes) && part.bytes.length===part.artifact.bytes && hash(part.bytes)===part.artifact.sha256);
      return part.bytes;
    });
    const auditBytes=Buffer.concat(chunks), audit:unknown=strictFleetJson(auditBytes), entries:unknown=strictFleetJson(expectBytes);
    insist(auditBytes.length===length && hash(auditBytes)===value.audit.sha256 && auditBytes.equals(Buffer.from(canonicalJson(audit))) &&
      expectBytes.equals(Buffer.from(canonicalJson(entries))) && shape(audit,["version","state","digest","plan","binding","post"]) && audit.version===1 && audit.state==="prepared" &&
      audit.digest===value.planSha256 && obj(audit.plan) && hash(canonicalJson(audit.plan))===value.planSha256 && canonicalJson(audit.plan.entries)===canonicalJson(entries) &&
      obj(audit.plan.protection) && audit.plan.protection.sha256===input.approved.protectSha256 &&
      canonicalJson(audit.binding)===canonicalJson({run:q.run,action:q.action,inputsSha256:q.inputsSha256,expectSha256:input.approved.expectSha256,protectSha256:input.approved.protectSha256}));
  }
  const result=value as RetirementResult, artifact={name:"retirement.json",sha256:hash(resultBytes),bytes:resultBytes.length}, expected=resultFacts(q,artifact);
  insist(canonicalJson(facts)===canonicalJson(expected) && claim.equals(Buffer.from(canonicalJson(expected)+"\n")) && hash(claim)===effectDigest(expected));
  return structuredClone(result);
}
const partLimit=1048576;
export function bindRetireAudit(site:Site,q:Request):RetirementAudit {
  insist(q.role==="act" && site.machine===q.target);
  const data=privateBytes(artifactPath(site,q.run,q.action,"act","retire-audit.json"),RETIRE_AUDIT_LIMIT), parts:Artifact[]=[];
  insist(data.length>0);
  if (data.length<=partLimit) parts.push({name:"retire-audit.json",sha256:hash(data),bytes:data.length});
  else for (let offset=0,index=0;offset<data.length;offset+=partLimit,index++) {
    const chunk=data.subarray(offset,Math.min(offset+partLimit,data.length));
    parts.push(save(site,q,`retire-audit-${index}.bin`,chunk));
  }
  return {sha256:hash(data),bytes:data.length,parts};
}
export function readRetireAudit(site:Site,q:Request,audit:RetirementAudit):Buffer {
  insist(site.machine===q.target && shape(audit,["sha256","bytes","parts"]) && typeof audit.sha256==="string" && /^[a-f0-9]{64}$/.test(audit.sha256) &&
    Number.isSafeInteger(audit.bytes) && audit.bytes>0 && audit.bytes<=RETIRE_AUDIT_LIMIT && Array.isArray(audit.parts) &&
    audit.parts.length===Math.ceil(audit.bytes/partLimit));
  const parts=audit.parts.map((part,index)=>{
    const expectedName=audit.bytes<=partLimit?"retire-audit.json":`retire-audit-${index}.bin`;
    const expectedBytes=Math.min(partLimit,audit.bytes-index*partLimit);
    insist(isArtifact(part) && part.name===expectedName && part.bytes===expectedBytes);
    const bytes=privateBytes(artifactPath(site,q.run,q.action,"act",part.name),partLimit);
    insist(bytes.length===part.bytes && hash(bytes)===part.sha256);
    return bytes;
  });
  const data=Buffer.concat(parts);
  insist(data.length===audit.bytes && hash(data)===audit.sha256 &&
    privateBytes(artifactPath(site,q.run,q.action,"act","retire-audit.json"),RETIRE_AUDIT_LIMIT).equals(data));
  return data;
}
export type RetirementProviderPorts = {
  scope(site:Site,q:Request):Promise<ScopeDocument>;
  exclusion(site:Site,q:Request):Promise<void>;
  now():number;
};

export type RetirementResult = {version:1;run:string;action:string;inputsSha256:string;mode:"skip"} |
  {version:1;run:string;action:string;inputsSha256:string;mode:"retire";planSha256:string;audit:RetirementAudit;counts:RetireScope["counts"]};
function save(site:Site,q:Request,name:string,data:Buffer):Artifact {
  insist(data.length<=1048576);
  publishEvidence(artifactPath(site,q.run,q.action,"act",name),data);
  return {name,sha256:hash(data),bytes:data.length};
}
function resultFacts(q:Request,artifact:Artifact) {
  return {run:q.run,parent:q.parent,step:q.step,verb:q.verb,revision:q.revision,ordinal:q.ordinal,
    inputsSha256:q.inputsSha256,outputSha256:artifact.sha256,specSha256:q.specSha256};
}
function auditAuthorization(site:Site,q:Request,approved:RetireScope):RetireAuthorization {
  insist(q.inputsSha256);
  return {site,run:q.run,action:q.action,inputsSha256:q.inputsSha256,expectSha256:approved.expectSha256,protectSha256:approved.protectSha256};
}

/** Bind the provider only with retained-scope and fresh writer-exclusion ports. */
export function retirementProvider(ports:RetirementProviderPorts):Provider {
  insist(ports && typeof ports.scope==="function" && typeof ports.exclusion==="function" && typeof ports.now==="function");
  async function check(site:Site,q:Request) {
    const request=parseRequest(encodeRequest(q)), siteSeal=canonicalJson(site);
    insist(request.target===site.machine && request.step==="prepare" && request.verb==="catalog:retire" && request.inputsSha256!==null && request.input.name==="spec.json");
    const specBytes=privateBytes(artifactPath(site,q.run,q.action,"in",q.input.name),q.input.bytes), spec:unknown=strictFleetJson(specBytes);
    insist(specBytes.length===q.input.bytes && hash(specBytes)===q.specSha256 && q.input.sha256===q.specSha256 &&
      specBytes.equals(Buffer.from(canonicalJson(spec))) && validMigrationSpec(spec) && spec.retirement===1 && spec.run===q.run && spec.machines.includes(site.machine) &&
      spec.workers[site.machine]===q.workerSha256 && (spec.hub===site.machine)===(site.role==="hub"));
    const admission=await readAdmission(site.root);
    insist(admission.state==="valid" && admission.mode==="closed" && admission.run===q.run && admission.generation===spec.generations[site.machine]);
    const scope=parseScopeDocument(await ports.scope({...site},structuredClone(q))), scopeSeal=canonicalJson(scope);
    const authority:RetirementAuthority={scope:()=>scope,read:(_spec,target,ref)=>{
      insist(target===site.machine && ref.from.run===q.run);
      return privateBytes(artifactPath(site,ref.from.run,ref.from.action,ref.from.slot,ref.artifact.name),ref.artifact.bytes);
    }};
    const raw=privateBytes(artifactPath(site,q.run,q.action,"inputs","inputs.json"),1048576);
    const document:Ref={artifact:{name:"inputs.json",sha256:hash(raw),bytes:raw.length},from:{run:q.run,action:q.action,slot:"inputs"}};
    insist(document.artifact.sha256===q.inputsSha256);
    const input=verifyRetirementInputs(spec,site.machine,document,authority);
    const unchanged=async()=>{
      insist(canonicalJson(site)===siteSeal && canonicalJson(q)===canonicalJson(request) && canonicalJson(await ports.scope({...site},structuredClone(q)))===scopeSeal &&
        canonicalJson(await readAdmission(site.root))===canonicalJson(admission));
      const again=verifyRetirementInputs(spec,site.machine,document,authority);
      insist(canonicalJson(again)===canonicalJson(input));
    };
    return {input,unchanged};
  }
  async function exclude(site:Site,q:Request,unchanged:()=>Promise<void>) {
    await ports.exclusion({...site},structuredClone(q));await unchanged();
  }
  return {
    async act(site,q) {
      insist(q.role==="act");
      const {input,unchanged}=await check(site,q);
      await exclude(site,q,unchanged);
      let result:RetirementResult, extras:Artifact[]=[];
      if (input.mode==="skip") {
        await exclude(site,q,unchanged);
        result={version:1,run:q.run,action:q.action,inputsSha256:q.inputsSha256!,mode:"skip"};
      }
      else {
        const authorization=auditAuthorization(site,q,input.approved);
        const options={root:site.root,expectFile:artifactPath(site,input.expect.from.run,input.expect.from.action,input.expect.from.slot,input.expect.artifact.name),
          protectFile:artifactPath(site,input.protect.from.run,input.protect.from.action,input.protect.from.slot,input.protect.artifact.name),authorization};
        const preview=await retireStores(options);
        await exclude(site,q,unchanged);
        const done=await retireStores({...options,confirm:preview.digest,beforeCommit:()=>exclude(site,q,unchanged)});
        insist(done.audit===artifactPath(site,q.run,q.action,"act","retire-audit.json") && verifyRetireAudit(site.root,authorization)==="committed");
        await exclude(site,q,unchanged);
        const audit=bindRetireAudit(site,q);
        result={version:1,run:q.run,action:q.action,inputsSha256:q.inputsSha256!,mode:"retire",planSha256:done.digest,audit,counts:input.approved.counts};
        extras=[...audit.parts];
      }
      await unchanged();
      const output=save(site,q,"retirement.json",Buffer.from(canonicalJson(result))), facts=resultFacts(q,output);
      const claim=save(site,q,"claim.json",Buffer.from(canonicalJson(facts)+"\n"));
      insist(claim.sha256===effectDigest(facts));
      return {...claim,artifacts:[output,...extras]};
    },
    async observe(site,q,nonce) {
      insist(q.role==="observe" && q.nonce===nonce);
      const {input,unchanged}=await check(site,q);
      await exclude(site,q,unchanged);
      let data:Buffer;
      try {data=privateBytes(artifactPath(site,q.run,q.action,"act","retirement.json"),1048576);}
      catch (error) {if ((error as NodeJS.ErrnoException).code==="ENOENT") throw Error("unknown-effect");throw error;}
      const value:unknown=strictFleetJson(data);
      insist(data.equals(Buffer.from(canonicalJson(value))));
      const common=shape(value,["version","run","action","inputsSha256","mode"]) && value.mode==="skip";
      const retired=shape(value,["version","run","action","inputsSha256","mode","planSha256","audit","counts"]) && value.mode==="retire";
      insist((common || retired) && value.version===1 && value.run===q.run && value.action===q.action && value.inputsSha256===q.inputsSha256 && value.mode===input.mode);
      if (input.mode==="retire") {
        insist(retired && obj(value.audit) && typeof value.planSha256==="string" && /^[a-f0-9]{64}$/.test(value.planSha256) &&
          canonicalJson(value.counts)===canonicalJson(input.approved.counts));
        const auditBytes=readRetireAudit(site,q,value.audit as RetirementAudit), audit:unknown=strictFleetJson(auditBytes);
        insist(obj(audit) && audit.digest===value.planSha256 &&
          verifyRetireAudit(site.root,auditAuthorization(site,q,input.approved))==="committed");
      }
      await exclude(site,q,unchanged);
      const artifact={name:"retirement.json",sha256:hash(data),bytes:data.length}, facts=resultFacts(q,artifact);
      return {action:q.action,target:site.machine,at:ports.now(),job:nonce,digest:effectDigest(facts),facts};
    },
  };
}
/** Call after the cohort stop and writer exclusion, before database settlement. */
export async function retireStep(site:MachineId,run:Driver,inputs:RetireStepInputs):Promise<Ref> {
  const doc=inputs===null ? {version:1,verb:"catalog:retire",mode:"skip"} :
    {version:1,verb:"catalog:retire",mode:"retire",expect:structuredClone(inputs.expect),protect:structuredClone(inputs.protect)};
  const input=await run.inputs(site,"catalog:retire",doc);
  return run.effect(site,"catalog:retire",input);
}
const hash=(bytes:Buffer|string)=>createHash("sha256").update(bytes).digest("hex");
const obj=(v:unknown):v is Record<string,unknown>=>!!v && typeof v==="object" && !Array.isArray(v);
const shape=(v:unknown,keys:readonly string[]):v is Record<string,unknown>=>obj(v) && Object.keys(v).length===keys.length && keys.every(k=>Object.hasOwn(v,k));
function insist(ok:unknown):asserts ok {if (!ok) throw Error("retirement-unverified");}
function validRef(value:unknown,run:string,slot:string):value is Ref {
  return shape(value,["artifact","from"]) && isArtifact(value.artifact) && shape(value.from,["run","action","slot"]) &&
    value.from.run===run && typeof value.from.action==="string" && /^[a-f0-9]{64}$/.test(value.from.action) && value.from.slot===slot;
}
function read(auth:RetirementAuthority,spec:RetirementSpec,target:MachineId,ref:Ref,limit:number):Buffer {
  insist(ref.artifact.bytes<=limit);
  const saved=canonicalJson(ref), result=auth.read(structuredClone(spec),target,structuredClone(ref));
  insist(Buffer.isBuffer(result) && result.length===ref.artifact.bytes && hash(result)===ref.artifact.sha256 && canonicalJson(ref)===saved);
  return Buffer.from(result);
}

/** Authenticate a document before publishing it. */
export function verifyRetirementDocument(spec:RetirementSpec,target:MachineId,value:unknown,auth:RetirementAuthority):RetirementInput {
  insist(auth && typeof auth.scope==="function" && typeof auth.read==="function" && spec.machines.includes(target));
  const saved=canonicalJson(spec), valueSeal=canonicalJson(value), scope=parseScopeDocument(structuredClone(auth.scope(structuredClone(spec))));
  insist(hash(canonicalJson(scope))===spec.cut.scope && canonicalJson(scope.cohort.map(row=>row.id).sort())===canonicalJson([...spec.machines].sort()));
  const approved=scope.retire?.[target];
  if (!approved) {
    insist(shape(value,["version","verb","mode"]) && value.version===1 && value.verb==="catalog:retire" && value.mode==="skip");
    insist(canonicalJson(spec)===saved && canonicalJson(value)===valueSeal && canonicalJson(auth.scope(structuredClone(spec)))===canonicalJson(scope));
    return {mode:"skip"};
  }
  // No complete session-to-transcript index exists; binding candidates must be held before approval.
  insist(approved.counts.staleBinding===0 && approved.counts.orphanBinding===0);
  insist(shape(value,["version","verb","mode","expect","protect"]) && value.version===1 && value.verb==="catalog:retire" && value.mode==="retire" &&
    validRef(value.expect,spec.run,"in") && validRef(value.protect,spec.run,"in") &&
    value.expect.artifact.sha256===approved.expectSha256 && value.protect.artifact.sha256===approved.protectSha256);
  const expectBytes=read(auth,spec,target,value.expect,4*1024*1024);
  read(auth,spec,target,value.protect,4*1024*1024);
  const entries:unknown=strictFleetJson(expectBytes);
  insist(Array.isArray(entries) && entries.length>0 && entries.length<=10000 && expectBytes.equals(Buffer.from(canonicalJson(entries))));
  const counts={absent:0,stub:0,legacy:0,staleBinding:0,orphanBinding:0};
  const kinds={"absent-registration":"absent","stub-store":"stub","legacy-store":"legacy","stale-binding":"staleBinding","orphan-binding":"orphanBinding"} as const;
  for (const entry of entries) {
    insist(obj(entry) && typeof entry.kind==="string" && Object.hasOwn(kinds,entry.kind));
    counts[kinds[entry.kind as keyof typeof kinds]]++;
  }
  insist(canonicalJson(counts)===canonicalJson(approved.counts) && canonicalJson(spec)===saved && canonicalJson(value)===valueSeal &&
    canonicalJson(auth.scope(structuredClone(spec)))===canonicalJson(scope));
  return {mode:"retire",expect:structuredClone(value.expect),protect:structuredClone(value.protect),approved:structuredClone(approved)};
}

/** Recheck the retained cut and every referenced byte at intent and replay. */
export function verifyRetirementInputs(spec:RetirementSpec,target:MachineId,document:Ref,auth:RetirementAuthority):RetirementInput {
  insist(auth && validRef(document,spec.run,"inputs"));
  const raw=read(auth,spec,target,document,1048576), value:unknown=strictFleetJson(raw);
  insist(raw.equals(Buffer.from(canonicalJson(value))));
  return verifyRetirementDocument(spec,target,value,auth);
}
