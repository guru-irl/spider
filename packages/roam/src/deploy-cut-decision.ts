import {type SyncHelpers, validHelpers} from './deploy-sync-helpers';
import { createHash, randomUUID } from "node:crypto";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { MachineId } from "@spider/db-core/roam/types";
import type { Digest, FleetRun } from "./fleet-record";
import { artifactPath, canonicalJson, strictFleetJson, type Artifact, type Site, type Stage } from "./deploy-wire";
import { privateBytes, publishEvidence } from "./fleet-observe";
import { isMachineId } from "./machine-id";
import { isSessionId } from "./session-id";

export type ScopeDocument = {machines:readonly {id:MachineId;core:string;build:Digest}[];controller:string;router:string;command:Digest;helper:SyncHelpers;helperManifestSha256:Digest;successor:Digest|null;policy:Digest;release:Digest;environment:"live"|"isolated"};
export type CutIdentity = {approval:Digest;scope:Digest;sites:readonly MachineId[];cohort:string;release:Digest;plan:Digest;windowStart:number;expires:number};
export type CommittedCut = CutIdentity & {backup:Digest;repeat:Digest};
export type CutBinding = CutIdentity & {scopeDocument:ScopeDocument;run:string;revision:number;mode:"trial"|"apply";stage:"before-repeat"|"repeated";repeat:Digest|null;backup:Digest;holds:number;firstApply:Artifact|null;committed:CommittedCut|null};
export type CutRequest = {version:1;kind:"ledger-final-plan";challenge:string;binding:CutBinding};
export const CUT_REQUEST_LIMIT:number = 1024 * 1024;
export type CutDecisionPorts = {
  now():number;
  current(run:FleetRun,plan:Digest):Promise<CutBinding>;
  issue(bytes:Buffer):Promise<Artifact>;
  request(run:FleetRun,plan:Digest):Promise<Buffer>;
  answer(run:FleetRun,plan:Digest):Promise<Buffer>;
  // Atomically recheck current binding and the two saved byte strings, consume
  // the challenge once, and publish the answer as an action artifact.
  consume(run:FleetRun,binding:CutBinding,request:Buffer,answer:Buffer):Promise<Artifact>;
};
export type FileCutDecisionPorts = {
  site:Site;at:Stage["manifest"]["from"];now():number;
  current(run:FleetRun,plan:Digest):Promise<CutBinding>;
  // This must acquire the same lock used to advance the durable fleet record.
  locked<T>(run:FleetRun,work:()=>Promise<T>):Promise<T>;
};
export function fileCutDecisionPorts(p:FileCutDecisionPorts):CutDecisionPorts {
  const {site,at} = p;
  if (site.role !== "hub" || at.slot !== "act") throw Error("invalid-input");
  const path = (name:string) => artifactPath(site,at.run,at.action,at.slot,name);
  const checkedRun = (run:FleetRun) => {
    if (run.spec.run !== at.run || run.spec.hub !== site.machine || run.directory !== join(site.runDir,at.run)) throw Error("invalid-input");
  };
  return {
    now:() => p.now(),current:(run,plan) => p.current(run,plan),
    async issue(bytes) {
      const request = parseCutRequest(bytes);
      if (request.binding.run !== at.run || !request.binding.sites.includes(site.machine)) throw Error("invalid-input");
      publishEvidence(path("cut-request.json"),bytes);
      return {name:"cut-request.json",bytes:bytes.length,sha256:hash(bytes)};
    },
    async request(run) {checkedRun(run); return privateBytes(path("cut-request.json"),CUT_REQUEST_LIMIT);},
    async answer(run) {checkedRun(run); return privateBytes(path("cut-answer.json"),65536);},
    async consume(run,expected,request,answer) {
      checkedRun(run);
      return p.locked(run,async () => {
        const savedRequest = privateBytes(path("cut-request.json"),CUT_REQUEST_LIMIT), savedAnswer = privateBytes(path("cut-answer.json"),65536);
        if (!savedRequest.equals(request) || !savedAnswer.equals(answer)) throw Error("stale-decision");
        const parsed = parseCutRequest(savedRequest), current = await p.current(run,expected.plan);
        requireCurrent(run,expected.plan,current,p.now());
        if (canonicalJson(parsed.binding) !== canonicalJson(expected) || canonicalJson(current) !== canonicalJson(expected) ||
            !savedAnswer.equals(encodePlanAnswer(savedRequest,"approve"))) throw Error("stale-decision");
        const marker = Buffer.from(canonicalJson({version:1,challenge:parsed.challenge,requestSha256:hash(savedRequest),answerSha256:hash(savedAnswer)}));
        publishEvidence(path("cut-used.json"),marker);
        return {name:"cut-answer.json",bytes:savedAnswer.length,sha256:hash(savedAnswer)};
      });
    },
  };
}
const hash = (bytes:Buffer) => createHash("sha256").update(bytes).digest("hex");
const digest = (v:unknown):v is Digest => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
const uint = (v:unknown):v is number => Number.isSafeInteger(v) && !Object.is(v,-0) && typeof v === "number" && v >= 0;
const object = (v:unknown):v is Record<string,unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const shape = (v:unknown,keys:readonly string[]):v is Record<string,unknown> => object(v) && Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v,k));
const idKeys = ["approval","scope","sites","cohort","release","plan","windowStart","expires"] as const;
function identity(v:unknown):v is CutIdentity {
  return shape(v,idKeys) && digest(v.approval) && digest(v.scope) && typeof v.cohort === "string" && /^ledger-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(v.cohort) && digest(v.release) && digest(v.plan) &&
    Array.isArray(v.sites) && v.sites.length > 0 && v.sites.length <= 256 && v.sites.every(isMachineId) &&
    new Set(v.sites).size === v.sites.length && uint(v.windowStart) && uint(v.expires) && v.expires > v.windowStart;
}
const text = (v:unknown):v is string => typeof v === "string" && v.length > 0 && v.length <= 256 && !/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/.test(v);
function scopeDocument(v:unknown):v is ScopeDocument {
  return shape(v,["machines","controller","router","command","helper","helperManifestSha256","successor","policy","release","environment"]) &&
    Array.isArray(v.machines) && v.machines.length > 0 && v.machines.length <= 256 &&
    v.machines.every(m => shape(m,["id","core","build"]) && isMachineId(m.id) && text(m.core) && digest(m.build)) &&
    new Set(v.machines.map(m => m.id)).size === v.machines.length && isSessionId(v.controller) && isSessionId(v.router) &&
    digest(v.command) && digest(v.helperManifestSha256) && validHelpers(v.helper,v.machines.map(m=>m.id)) && (v.successor === null || digest(v.successor)) && digest(v.policy) && digest(v.release) &&
    (v.environment === "live" || v.environment === "isolated");
}
function validArtifact(v:unknown):v is Artifact {
  return shape(v,["name","sha256","bytes"]) && typeof v.name === "string" && /^[a-z0-9-]{1,32}(\.[a-z0-9]{1,8})?$/.test(v.name) && digest(v.sha256) && uint(v.bytes);
}
function binding(v:unknown):v is CutBinding {
  if (!shape(v,[...idKeys,"scopeDocument","run","revision","mode","stage","repeat","backup","holds","firstApply","committed"]) ||
      typeof v.run !== "string" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(v.run) ||
      !uint(v.revision) || v.mode !== "apply" || v.stage !== "repeated" || !digest(v.repeat) || !digest(v.backup) || v.holds !== 0 ||
      !(v.firstApply === null || validArtifact(v.firstApply))) return false;
  const base = Object.fromEntries(idKeys.map(k => [k,v[k]]));
  if (!identity(base) || !scopeDocument(v.scopeDocument) || hash(Buffer.from(canonicalJson(v.scopeDocument))) !== base.scope ||
      v.scopeDocument.release !== base.release || v.scopeDocument.machines.length !== base.sites.length ||
      v.scopeDocument.machines.some(m => !base.sites.includes(m.id))) return false;
  if (v.firstApply === null) return v.committed === null;
  if (!shape(v.committed,[...idKeys,"backup","repeat"]) || !digest(v.committed.backup) || !digest(v.committed.repeat) ||
      v.committed.backup !== v.backup || v.committed.repeat !== v.repeat) return false;
  const committed = Object.fromEntries(idKeys.map(k => [k,v.committed && (v.committed as Record<string,unknown>)[k]]));
  if (!identity(committed)) return false;
  return committed.approval === base.approval && committed.scope === base.scope && committed.cohort === base.cohort && committed.release === base.release &&
    committed.plan === base.plan && committed.windowStart === base.windowStart &&
    canonicalJson(committed.sites) === canonicalJson(base.sites) && (base.expires as number) >= committed.expires;
}
function decode(bytes:Buffer):unknown {
  if (!Buffer.isBuffer(bytes) || bytes.length > CUT_REQUEST_LIMIT) throw Error("invalid-decision");
  const value = strictFleetJson(bytes);
  if (!bytes.equals(Buffer.from(canonicalJson(value)))) throw Error("invalid-decision");
  return value;
}
export function parseCutRequest(bytes:Buffer):CutRequest {
  const v = decode(bytes);
  if (!shape(v,["version","kind","challenge","binding"]) || v.version !== 1 || v.kind !== "ledger-final-plan" ||
      typeof v.challenge !== "string" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(v.challenge) || !binding(v.binding)) throw Error("invalid-decision");
  return {version:1,kind:"ledger-final-plan",challenge:v.challenge,binding:v.binding};
}
export function encodePlanAnswer(request:Buffer,choice:"approve"|"decline"):Buffer {
  const parsed = parseCutRequest(request);
  if (choice !== "approve" && choice !== "decline") throw Error("invalid-decision");
  return Buffer.from(canonicalJson({version:1,kind:"ledger-final-plan-answer",challenge:parsed.challenge,
    revision:parsed.binding.revision,requestSha256:hash(request),choice}));
}
export type PlanDecisionFiles = {request:string;answer:string;current():CutBinding|Promise<CutBinding>};
/** Both entry points verify the same request before presenting it and immediately before publishing an answer. */
export async function openPlanDecision(files:PlanDecisionFiles,now:()=>number):Promise<{
  binding:CutBinding;
  save(choice:"approve"|"decline",closed?:()=>boolean):Promise<boolean>;
}> {
  if (!isAbsolute(files.request) || resolve(files.request) !== files.request ||
      !isAbsolute(files.answer) || resolve(files.answer) !== files.answer ||
      dirname(files.request) !== dirname(files.answer) || files.request === files.answer) throw Error("invalid-input");
  const request = privateBytes(files.request,CUT_REQUEST_LIMIT), {binding} = parseCutRequest(request);
  const verify = async () => {
    const current = await files.current(), at = now();
    if (!privateBytes(files.request,CUT_REQUEST_LIMIT).equals(request) || canonicalJson(current) !== canonicalJson(binding) ||
        !Number.isSafeInteger(at) || at < current.windowStart || at >= current.expires) throw Error("stale-decision");
  };
  await verify();
  return {binding, async save(choice:"approve"|"decline",closed?:()=>boolean) {
    await verify();
    if (closed?.()) return false;
    publishEvidence(files.answer,encodePlanAnswer(request,choice));
    return true;
  }};
}
function requireCurrent(run:FleetRun,plan:Digest,current:CutBinding,now:number):void {
  if (!binding(current) || !uint(now) || !digest(plan) || run.spec.schema !== 15 || current.run !== run.spec.run || current.revision !== run.revision ||
      current.plan !== plan || current.cohort !== `ledger-${run.spec.run}` || current.release !== run.spec.releaseSha256 || now < current.windowStart || now >= current.expires ||
      current.sites.length !== run.spec.machines.length || current.sites.some(m => !run.spec.machines.includes(m))) throw Error("stale-decision");
}
function matchesArtifact(ref:Artifact,bytes:Buffer):boolean {return validArtifact(ref) && ref.bytes === bytes.length && ref.sha256 === hash(bytes);}
export function createCutDecision(p:CutDecisionPorts):{
  requestCut(run:FleetRun,plan:Digest):Promise<Artifact>;
  confirmCut(run:FleetRun,plan:Digest):Promise<Artifact>;
} {
  return {
    async requestCut(run,plan) {
      const current = await p.current(run,plan);
      requireCurrent(run,plan,current,p.now());
      const bytes = Buffer.from(canonicalJson({version:1,kind:"ledger-final-plan",challenge:randomUUID(),binding:current}));
      parseCutRequest(bytes);
      const saved = await p.issue(bytes);
      if (!matchesArtifact(saved,bytes)) throw Error("invalid-decision-artifact");
      return saved;
    },
    async confirmCut(run,plan) {
      const request = await p.request(run,plan), parsed = parseCutRequest(request);
      const current = await p.current(run,plan);
      requireCurrent(run,plan,current,p.now());
      if (canonicalJson(parsed.binding) !== canonicalJson(current)) throw Error("stale-decision");
      const answer = await p.answer(run,plan);
      if (!Buffer.isBuffer(answer) || answer.length > 65536 || !answer.equals(encodePlanAnswer(request,"approve"))) throw Error("not-approved");
      const after = await p.current(run,plan);
      requireCurrent(run,plan,after,p.now());
      if (canonicalJson(parsed.binding) !== canonicalJson(after)) throw Error("stale-decision");
      // The persistence port must repeat the check under the same lock as the
      // one-use claim; B10 rechecks the resulting evidence before its intent.
      const result = await p.consume(run,parsed.binding,request,answer);
      if (!matchesArtifact(result,answer)) throw Error("invalid-decision-artifact");
      return result;
    },
  };
}
