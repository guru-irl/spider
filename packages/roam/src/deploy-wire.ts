import {namedRestarterHold,timerHold,type RestarterHold,type TimerHold} from './deploy-restarter-check';
import { isThinkingLevel, type ThinkingLevel } from "@spider/db-core/thinking";
import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { isMachineId } from "./machine-id";
import { isSessionId } from "./session-id";
import type { MachineId } from "@spider/db-core/roam/types";
import type { Digest, Home } from "./fleet-record";
import type { Observation } from "./fleet-observe";
import type { Check, Job } from "./maintenance-jobs";
import type { Peer } from "./contracts";
import type { DeployRoute } from "./deploy-route-types";
export type { Job, Check } from "./maintenance-jobs";
export type IO = { out(text:string):void; err(text:string):void };
export type Site = { root:string; agentDir:string; machine:MachineId; role:"hub"|"box"; runDir:string };
export type Artifact = { name:string; sha256:Digest; bytes:number };
export type Placement = {space:string|null;tab:string|null};
export type Session = {
  home:Home; kind:"managed"|"resident"; launcher:"herdr-pane"|"herdr-shell-child";
  uid:number; createdAt:number; boot:string; core:string; terminal:string; cwd:string; file:string;
  provider:string; model:string; thinking:ThinkingLevel;
  placement?:Placement;
};
export type Roster = { sessions:readonly Session[]; jobs:readonly Job[]; external:Artifact; writers:Artifact;
  busy:readonly {session:string;kind:"turn"|"child"|"write";ageMs:number}[] };
export const deployPhases = ["preflight","stage","pause","stop","install","verify","resume","health","restart","adoption","finish"] as const;
export type Phase = typeof deployPhases[number];
export type TrialPreparationInput =
  | {version:1;verb:'db:settle';scope:'global'}
  | {version:1;verb:'db:list'}
  | {version:1;verb:'db:settle';scope:'stores';input:Stage['manifest']};
export const prepareVerbs = ["catalog:retire","db:settle","db:list","db:inventory","db:backup-a","db:sync","db:streams","db:backup-b","db:collect","db:plan","db:distribute"] as const;
export const convertVerbs = ["db:inventory","db:repeat","db:preflight","db:apply","db:export","db:proof","db:committed"] as const;
export const pinVerbs = ["pin:backup-a","pin:backup-b"] as const;
export type DbVerb = typeof prepareVerbs[number] | typeof convertVerbs[number];
export type ChildVerb = DbVerb | typeof pinVerbs[number];
export type Verb = Phase | ChildVerb;
export type Step = Phase | "prepare" | "convert";
export type Role = "act"|"observe";
export type Request = {
  version:1; run:string; target:MachineId; action:Digest; parent:string; ordinal:number; revision:number; intentAt:number;
  step:Step; verb:Verb; role:Role; nonce:string; specSha256:Digest; workerSha256:Digest; inputsSha256:Digest|null; input:Artifact; session?:string;
};
export type ProviderArtifact = Artifact & {artifacts?:readonly Artifact[]};
export type ProviderObservation = Observation & {artifacts?:readonly Artifact[]};
export type Provider = { act(site:Site,q:Request):Promise<ProviderArtifact>; observe(site:Site,q:Request,nonce:string):Promise<ProviderObservation> };
export type WireReceipt = {
  version:1; run:string; action:Digest; role:Role; nonce:string; machine:MachineId; boot:string; workerSha256:Digest;
  outcome:"success"|"failed"|"unknown"; effectSha256?:Digest; artifacts:readonly Artifact[];
};
export type JobState = {state:"receipt";receipt:WireReceipt} | {state:"in-flight";started:{pid:number;birth:string}} |
  {state:"absent"} | {state:"unknown";reason:string};
export type Stage = {archiveSha256:Digest;workerSha256:Digest;node:{path:string;sha256:Digest};
  manifest:{artifact:Artifact;from:{run:string;action:Digest;slot:string}}};
export type VerifyStage = (route:DeployRoute,peer:Peer,site:Site,stage:Stage)=>Promise<Check>;
export const jobExit = {success:0,failed:10,unknown:11,invalid:12} as const;
const limit = 65536;
const uuid = (v:unknown):v is string => typeof v === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(v);
const digest = (v:unknown):v is Digest => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
const uint = (v:unknown):v is number => Number.isSafeInteger(v) && !Object.is(v,-0) && (v as number) >= 0;
const text = (v:unknown,max=256):v is string => typeof v === "string" && v.length > 0 && v.length <= max && !/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/.test(v);
const path = (v:unknown):v is string => text(v,4096) && isAbsolute(v) && resolve(v) === v;
const filename = (v:unknown):v is string => typeof v === "string" && /^[a-z0-9-]{1,32}(\.[a-z0-9]{1,8})?$/.test(v);
const slotName = (v:unknown):v is string => typeof v === "string" && (v === "in" || v === "inputs" || v === "act" || /^observe-[a-f0-9]{32}$/.test(v));
export const isPhase = (v:unknown):v is Phase => deployPhases.some(p => p === v);
export const isVerb = (v:unknown):v is Verb => isPhase(v) || [...prepareVerbs,...convertVerbs,...pinVerbs].some(p => p === v);
function shape(v:unknown,fields:string,optional?:string):v is Record<string,unknown> {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const required = fields.split(" ");
  return required.every(k => Object.hasOwn(v,k)) && Object.keys(v).every(k => required.includes(k) || k === optional);
}
function check(ok:unknown):asserts ok { if (!ok) throw Error("invalid-input"); }
export function isArtifact(v:unknown):v is Artifact {
  return shape(v,"name sha256 bytes") && filename(v.name) && digest(v.sha256) && uint(v.bytes);
}
export function parseSession(value:unknown):Session {
  check(shape(value,"home kind launcher uid createdAt boot core terminal cwd file provider model thinking","placement"));
  if (Object.hasOwn(value,"placement")) check(shape(value.placement,"space tab") &&
    [value.placement.space,value.placement.tab].every(v => v === null || text(v,256)));
  const {home:h,kind,launcher,uid,createdAt,boot,core,terminal,cwd,file,provider,model,thinking} = value;
  check(shape(h,"sessionId machine epoch owner role build") && isSessionId(h.sessionId) && isMachineId(h.machine) &&
    (h.role === "ordinary" || h.role === "router" || h.role === "controller") && (h.build === null || text(h.build)) &&
    shape(h.owner,"pid birth") && uint(h.owner.pid) && h.owner.pid > 0 && text(h.owner.birth));
  check(kind === "managed" ? uint(h.epoch) : kind === "resident" && h.epoch === null);
  check((launcher === "herdr-pane" || launcher === "herdr-shell-child") && uint(uid) && uint(createdAt) && text(boot) && path(cwd) && path(file));
  check([core,terminal].every(v => text(v,64) && /^[A-Za-z0-9_-]+$/.test(v)) &&
    [provider,model].every(v => text(v,128) && /^[A-Za-z0-9._/:-]+$/.test(v)) &&
    text(thinking) && isThinkingLevel(thinking));
  return value as Session;
}

export function canonicalJson(value:unknown):string {
  if (Array.isArray(value)) return `[${Array.from(value,canonicalJson).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value).sort().map(k =>
    `${JSON.stringify(k)}:${canonicalJson((value as Record<string,unknown>)[k])}`).join(",")}}`;
  check(value === null || typeof value === "boolean" || typeof value === "string" || (Number.isSafeInteger(value) && !Object.is(value,-0)));
  return JSON.stringify(value);
}
export function actionId(parent:string,machine:MachineId,verb:Verb,inputSha256:Digest,ordinal:number):Digest {
  check((uuid(parent) || digest(parent)) && isMachineId(machine) && isVerb(verb) && digest(inputSha256) && uint(ordinal));
  return createHash("sha256").update(canonicalJson({parent,machine,verb,inputSha256,ordinal})).digest("hex");
}
function envelope(v:Record<string,unknown>) {
  return v.version === 1 && uuid(v.run) && digest(v.action) && (v.role === "act" || v.role === "observe") && isMachineId(v.nonce) && digest(v.workerSha256);
}
function request(v:unknown):Request {
  check(shape(v,"version run target action parent ordinal revision intentAt step verb role nonce specSha256 workerSha256 inputsSha256 input","session") && envelope(v));
  check(isMachineId(v.target) && (v.parent === v.run || digest(v.parent)) && typeof v.parent === "string" && uint(v.ordinal) && uint(v.revision) && uint(v.intentAt));
  const compatible = isPhase(v.step) && v.verb === v.step;
  const child = v.parent !== v.run && !Object.hasOwn(v,"session") && (v.step === "prepare"
    ? [...prepareVerbs,...pinVerbs].some(verb => verb === v.verb)
    : v.step === "convert" && convertVerbs.some(verb => verb === v.verb));
  check((compatible || child) && isVerb(v.verb) && digest(v.specSha256) && (v.inputsSha256 === null || digest(v.inputsSha256)) && isArtifact(v.input) && (!Object.hasOwn(v,"session") || isSessionId(v.session)));
  check(v.action === actionId(v.parent,v.target,v.verb,v.input.sha256,v.ordinal));
  return v as Request;
}
function receipt(v:unknown):WireReceipt {
  check(shape(v,"version run action role nonce machine boot workerSha256 outcome artifacts","effectSha256") && envelope(v));
  check(isMachineId(v.machine) && text(v.boot) && Array.isArray(v.artifacts) && v.artifacts.length <= 512 && v.artifacts.every(isArtifact));
  check(new Set(v.artifacts.map(a => a.name)).size === v.artifacts.length);
  check(v.outcome === "success" ? digest(v.effectSha256) : (v.outcome === "failed" || v.outcome === "unknown") && !Object.hasOwn(v,"effectSha256"));
  return v as WireReceipt;
}
function encode(value:Request|WireReceipt,end:string):Buffer {
  const bytes = Buffer.from(canonicalJson(value)+end);
  check(bytes.length <= limit);
  return bytes;
}
function decode<T extends Request|WireReceipt>(bytes:Buffer,validate:(v:unknown)=>T,end:string):T {
  try {
    check(Buffer.isBuffer(bytes) && bytes.length <= limit);
    const value = validate(strictFleetJson(bytes));
    check(bytes.equals(encode(value,end)));
    return value;
  } catch { throw Error("invalid-input"); }
}
export function encodeRequest(q:Request):Buffer {return encode(request(q),"");}
export function parseRequest(bytes:Buffer):Request {return decode(bytes,request,"");}
export function encodeReceipt(r:WireReceipt):Buffer {return encode(receipt(r),"\n");}
export function parseReceipt(bytes:Buffer):WireReceipt {return decode(bytes,receipt,"\n");}
export function jobArgv(node:string,entry:string,q:Request,root:string,slot:string):readonly string[] {
  check(path(node) && !node.includes("=") && path(entry) && !entry.includes("=") && path(root));
  const requestSha256 = createHash("sha256").update(encodeRequest(q)).digest("hex");
  check(slot === (q.role === "act" ? "act" : `observe-${q.nonce.replaceAll("-","")}`));
  return [node,entry,"roam","deploy-job","--role",q.role,"--run",q.run,"--action",q.action,"--root",root,"--request",requestSha256,"--slot",slot];
}
export function artifactPath(site:Site,run:string,action:Digest,slot:string,name:string):string {
  check(path(site.runDir) && uuid(run) && digest(action) && slotName(slot) && filename(name) && (slot !== "inputs" || name === "inputs.json"));
  let ancestor = site.runDir;
  while (!lstatSync(ancestor,{throwIfNoEntry:false})) {
    const up = dirname(ancestor);
    check(up !== ancestor);
    ancestor = up;
  }
  check(realpathSync(ancestor) === ancestor);
  let current = site.runDir;
  const parts = ["",run,action,slot,name];
  for (let i=0;i<parts.length;i++) {
    current = join(current,parts[i]);
    const st = lstatSync(current,{throwIfNoEntry:false});
    if (!st) continue;
    check(realpathSync(current) === current && (!process.getuid || st.uid === process.getuid()));
    check(i === parts.length-1 ? st.isFile() && st.nlink === 1 && (st.mode & 0o7777) === 0o600 : st.isDirectory() && (st.mode & 0o7777) === 0o700);
  }
  return current;
}

export function strictFleetJson(bytes: Buffer): unknown {
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) throw new SyntaxError("BOM");
  const source = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  const result: unknown = JSON.parse(source);
  let i = 0;
  const space = () => { while (i < source.length && /[\t\n\r ]/.test(source[i])) i++; };
  const string = (): string => {
    const start = i++;
    while (i < source.length) {
      if (source[i] === "\\") { i += 2; continue; }
      if (source[i++] === '"') return JSON.parse(source.slice(start, i)) as string;
    }
    throw new SyntaxError("string");
  };
  const value = (): void => {
    space();
    if (source[i] === '"') { string(); return; }
    if (source[i] === "{") {
      i++; space(); const keys = new Set<string>();
      if (source[i] === "}") { i++; return; }
      while (true) {
        space(); const key = string();
        if (keys.has(key)) throw new SyntaxError("duplicate key");
        keys.add(key); space(); i++; value(); space();
        if (source[i++] === "}") return;
      }
    }
    if (source[i] === "[") {
      i++; space(); if (source[i] === "]") { i++; return; }
      while (true) { value(); space(); if (source[i++] === "]") return; }
    }
    while (i < source.length && !/[\t\n\r ,\]}]/.test(source[i])) i++;
  };
  value();
  return result;
}

// A snapshot uses the observation transport but never enters the spec-authorized provider registry.
export type SnapshotRequest = Pick<Request,"version"|"run"|"target"|"action"|"nonce"|"workerSha256"> & {
  stageReceiptSha256:Digest; policySha256:Digest; policy:string; trial?:TrialRef;
  role:"observe"; kind:"snapshot"; cutSha256:Digest; approvalSha256:Digest; stage:Stage; controller:string; core:string;
};
export function snapshotAction(run:string,target:MachineId):Digest {
  check(isMachineId(run) && isMachineId(target));
  return createHash("sha256").update(canonicalJson({run,target,action:"snapshot"})).digest("hex");
}
export function encodeSnapshot(q:SnapshotRequest):Buffer {
  check(shape(q,"version run target action nonce workerSha256 role kind cutSha256 approvalSha256 stage controller core stageReceiptSha256 policySha256 policy","trial") && envelope(q) &&
    (!Object.hasOwn(q,'trial') || trialRef(q.trial) && q.trial.from.run!==q.run && q.trial.from.slot==='act' && q.trial.artifact.name==='trial.json') &&
    digest(q.stageReceiptSha256) && digest(q.policySha256) && typeof q.policy==='string' && Buffer.byteLength(q.policy)>0 && Buffer.byteLength(q.policy)<=65536 &&
    q.kind==="snapshot" && q.role==="observe" && isSessionId(q.controller) && typeof q.core==="string" && /^[a-z0-9][a-z0-9_.:-]{0,255}$/i.test(q.core) && digest(q.cutSha256) && digest(q.approvalSha256) &&
    q.action===snapshotAction(q.run,q.target));
  const s=q.stage;
  check(shape(s,"archiveSha256 workerSha256 node manifest") && digest(s.archiveSha256) && s.workerSha256===q.workerSha256 &&
    shape(s.node,"path sha256") && path(s.node.path) && !s.node.path.includes("=") && digest(s.node.sha256) &&
    shape(s.manifest,"artifact from") && isArtifact(s.manifest.artifact) && s.manifest.artifact.name==="tree.json" &&
    s.manifest.artifact.sha256===q.workerSha256 && s.manifest.artifact.bytes>0 && s.manifest.artifact.bytes<=4194304 &&
    shape(s.manifest.from,"run action slot") && s.manifest.from.run===q.run && s.manifest.from.slot==="in" &&
    s.manifest.from.action===actionId(q.run,q.target,"stage",q.workerSha256,0));
  const bytes=Buffer.from(canonicalJson(q));
  check(bytes.length<=limit);
  return bytes;
}
export function parseSnapshot(bytes:Buffer):SnapshotRequest {
  check(bytes.length<=limit);
  const q=strictFleetJson(bytes) as SnapshotRequest;
  check(encodeSnapshot(q).equals(bytes));
  return q;
}
export function snapshotArgv(root:string,q:SnapshotRequest):readonly string[] {
  check(path(root) && !root.includes("="));
  const sha=createHash("sha256").update(encodeSnapshot(q)).digest("hex");
  return [q.stage.node.path,join(root,"roam/deploy/staged",q.stage.archiveSha256,"package/dist/roam/cli.mjs"),
    "roam","deploy-job","--role","observe","--run",q.run,"--action",q.action,"--root",root,"--request",sha,"--slot",`observe-${q.nonce.replaceAll("-","")}`];
}

export const trialVerbs=['activate','services','contain','refresh','revoke','roster','settle','dispatch','attest','deliver','recover-manager'] as const;
export type TrialVerb=typeof trialVerbs[number];
export type TrialRequest={run:string;action:Digest;slot:'act';verb:TrialVerb;inputsSha256:Digest};
export type TrialHead={seq:number;prev:Digest|null;digest:Digest};
type TrialPin=import('./fleet-pin-types').Pin;
type TrialRef=TrialPin['ref'];
export type TrialInputs={
  activate:{head:Digest;root:Digest};
  services:{head:Digest;root:Digest;operation:'start'|'verify';nonce:string};
  contain:{head:Digest;root:Digest;nonce:string};
  deliver:{head:TrialHead;approved:string;log:string};
  refresh:{head:Digest} & ({kind:'permit';pin:TrialPin}|{kind:'cold'|'interrupted-pause';action:Digest;nonce:string}|{kind:'readiness';nonce:string}|{kind:'conversion';nonce:string}|{kind:'ledger';nonce:string}|{kind:'backup'|'handler'|'cohort'|'sync-status';source:TrialPin;nonce:string});
  revoke:{head:Digest;unchanged?:Digest};
  roster:{head:Digest};
  settle:{head:Digest;root:Digest};
  dispatch:{head:Digest;root:Digest;operation:import('./deploy-restore-operation').RestoreOperation};
  attest:{head:Digest;root:Digest;receipt:TrialRef;data:string};
  'recover-manager':{head:Digest;nonce:string};
};
export type TrialOutputs={
  activate:TrialPin;
  services:TrialInputs['services'] & {run:string;machine:MachineId;generation:number;start:import('./deploy-manager-transition').RestrictedStart};
  contain:TrialInputs['contain'] & {run:string;machine:MachineId;generation:number};
  deliver:{head:Digest};
  refresh:{kind:'cold-hold';reason:RestarterHold}|{kind:'permit'|'readiness'|'backup'|'conversion'|'ledger'|'handler'|'cohort'|'sync-status'|'interrupted-pause';pin:TrialPin}|{kind:'cold';pin:TrialPin;observation:TrialRef;expiresAt:number};
  revoke:{revoked:true};
  roster:{sessions:readonly Session[]};
  settle:{pending:number;syncRevoked:boolean;launchesRevoked:boolean};
  dispatch:TrialPin;
  attest:{kind:'proof';role:'restored';pin:TrialPin;observation:TrialRef;expiresAt:number};
  'recover-manager':{status:'none'|'pending'|'recovered'}|{status:'held';reason:'manager-recovery-after-latch'|'manager-recovery-unproven'|'keep-recovery-unavailable'|TimerHold};
};
export type TrialHandlers={ [V in TrialVerb]:(site:Site,q:TrialRequest,input:TrialInputs[V])=>Promise<TrialOutputs[V]> };
export const trialLimit=1048576;
export const deliveryLimit:number=32*trialLimit;
function trialObject(bytes:Buffer,max:number) {
  check(bytes.length>0 && bytes.length<=max);
  const value=strictFleetJson(bytes);
  check(value && typeof value==='object' && !Array.isArray(value) && bytes.equals(Buffer.from(canonicalJson(value))));
  return value as Record<string,unknown>;
}
export function parseTrialRequest(bytes:Buffer):TrialRequest {
  const q=trialObject(bytes,4096);
  check(shape(q,'run action slot verb inputsSha256') && isMachineId(q.run) && digest(q.action) && q.slot==='act' &&
    trialVerbs.some(v=>v===q.verb) && digest(q.inputsSha256));
  return q as TrialRequest;
}
function trialRef(v:unknown):v is TrialRef {
  return shape(v,'from artifact') && isArtifact(v.artifact) && v.artifact.bytes>0 && v.artifact.bytes<=2147483647 &&
    shape(v.from,'run action slot') && isMachineId(v.from.run) && digest(v.from.action) && slotName(v.from.slot);
}
function trialPin(v:unknown):v is TrialPin {return shape(v,'machine ref') && isMachineId(v.machine) && trialRef(v.ref);}
export function isTrialHead(v:unknown):v is TrialHead {
  return shape(v,'seq prev digest') && uint(v.seq) && (v.seq===0?v.prev===null:digest(v.prev)) && digest(v.digest);
}
function trialOperation(v:unknown) {
  if (shape(v,'step')) return v.step==='resume';
  if (shape(v,'step row')) return v.step==='restart' && !!parseSession(v.row);
  if (shape(v,'step launches')) return v.step==='verify' && Array.isArray(v.launches) && v.launches.length<=1024 && v.launches.every(trialPin);
  return shape(v,'step proof') && v.step==='finish' && trialPin(v.proof);
}
export function parseTrialInput<V extends TrialVerb>(verb:V,bytes:Buffer):TrialInputs[V] {
  const v=trialObject(bytes,verb==='deliver'?deliveryLimit:trialLimit);
  if (verb!=='deliver') check(digest(v.head));
  switch(verb) {
    case 'deliver':check(shape(v,'head approved log') && isTrialHead(v.head) && typeof v.approved==='string' && Buffer.byteLength(v.approved)<=trialLimit &&
      typeof v.log==='string' && Buffer.byteLength(v.log)<=8*trialLimit);break;
    case 'refresh':check(shape(v,'head kind pin') && v.kind==='permit' && trialPin(v.pin) ||
      shape(v,'head kind nonce') && (v.kind==='readiness'||v.kind==='conversion'||v.kind==='ledger') && isMachineId(v.nonce) ||
      shape(v,'head kind action nonce') && (v.kind==='cold'||v.kind==='interrupted-pause') && digest(v.action) && isMachineId(v.nonce) ||
      shape(v,'head kind source nonce') && (v.kind==='backup'||v.kind==='handler'||v.kind==='cohort'||v.kind==='sync-status') && trialPin(v.source) && isMachineId(v.nonce));break;
    case 'revoke':check(shape(v,'head','unchanged') && (!Object.hasOwn(v,'unchanged') || digest(v.unchanged)));break;
    case 'roster':check(shape(v,'head'));break;
    case 'recover-manager':check(shape(v,'head nonce') && isMachineId(v.nonce));break;
    case 'services':check(shape(v,'head root operation nonce') && digest(v.root) && (v.operation==='start'||v.operation==='verify') && isMachineId(v.nonce));break;
    case 'contain':check(shape(v,'head root nonce') && digest(v.root) && isMachineId(v.nonce));break;
    case 'activate':case 'settle':check(shape(v,'head root') && digest(v.root));break;
    case 'dispatch':check(shape(v,'head root operation') && digest(v.root) && trialOperation(v.operation));break;
    case 'attest':check(shape(v,'head root receipt data') && digest(v.root) && trialRef(v.receipt) && typeof v.data==='string' && Buffer.byteLength(v.data)===v.receipt.artifact.bytes);break;
    default:throw Error('invalid-input');
  }
  return v as TrialInputs[V];
}
const brokerHolds=['v14-broker-birth','v14-broker-duplicate','v14-broker-hash','v14-broker-outside-tree','v14-broker-owner',
  'v14-broker-protocol','v14-broker-silent','v14-broker-socket','v14-broker-unverified'] as const;
export function brokerHold(reason:unknown):reason is typeof brokerHolds[number]{return brokerHolds.some(r=>r===reason);}
const serviceHolds=['restricted-service-exited','restricted-service-replaced','restricted-service-conflict','restricted-service-unsettled',
  'restricted-service-start-failed','restricted-service-unverified'] as const;
export function serviceHold(reason:unknown):reason is typeof serviceHolds[number]|RestarterHold{return namedRestarterHold(reason)||serviceHolds.some(r=>r===reason);}
export function parseTrialResponse<V extends TrialVerb>(verb:V,bytes:Buffer):TrialOutputs[V]|{kind:'broker-hold';reason:typeof brokerHolds[number]}|{kind:'service-hold';reason:typeof serviceHolds[number]|RestarterHold} {
  const v=trialObject(bytes,trialLimit);
  if(verb==='services' && shape(v,'kind reason') && v.kind==='service-hold' && serviceHold(v.reason))return {kind:'service-hold',reason:v.reason};
  if((verb==='dispatch'||verb==='attest') && shape(v,'kind reason') && v.kind==='broker-hold' && brokerHold(v.reason))
    return {kind:'broker-hold',reason:v.reason};
  switch(verb) {
    case 'deliver':check(shape(v,'head') && digest(v.head));break;
    case 'refresh':check(shape(v,'kind reason') && v.kind==='cold-hold' && namedRestarterHold(v.reason) ||
      shape(v,'kind pin') && (v.kind==='permit'||v.kind==='backup'||v.kind==='readiness'||v.kind==='conversion'||v.kind==='ledger'||v.kind==='handler'||v.kind==='cohort'||v.kind==='sync-status'||v.kind==='interrupted-pause') && trialPin(v.pin) ||
      shape(v,'kind pin observation expiresAt') && v.kind==='cold' && trialPin(v.pin) && trialRef(v.observation) && uint(v.expiresAt));break;
    case 'revoke':check(shape(v,'revoked') && v.revoked===true);break;
    case 'roster':check(shape(v,'sessions') && Array.isArray(v.sessions) && v.sessions.length<=1024 && v.sessions.every(s=>!!parseSession(s)));break;
    case 'recover-manager':check(shape(v,'status') && (v.status==='none'||v.status==='pending'||v.status==='recovered') ||
      shape(v,'status reason') && v.status==='held' && (v.reason==='manager-recovery-after-latch'||v.reason==='manager-recovery-unproven'||v.reason==='keep-recovery-unavailable'||timerHold(v.reason)));break;
    case 'settle':check(shape(v,'pending syncRevoked launchesRevoked') && uint(v.pending) && typeof v.syncRevoked==='boolean' && typeof v.launchesRevoked==='boolean');break;
    case 'services':check(shape(v,'head root operation nonce run machine generation start') && digest(v.head) && digest(v.root) &&
      (v.operation==='start'||v.operation==='verify') && isMachineId(v.nonce) && isMachineId(v.run) && isMachineId(v.machine) && uint(v.generation) &&
      shape(v.start,'version grantSha256 pid birth') && v.start.version===1 && digest(v.start.grantSha256) && uint(v.start.pid) && v.start.pid>0 &&
      typeof v.start.birth==='string' && v.start.birth.length>0 && v.start.birth.length<=256 && !/[\x00-\x1f\x7f]/.test(v.start.birth));break;
    case 'contain':check(shape(v,'head root nonce run machine generation') && digest(v.head) && digest(v.root) &&
      isMachineId(v.nonce) && isMachineId(v.run) && isMachineId(v.machine) && uint(v.generation));break;
    case 'activate':case 'dispatch':check(trialPin(v));break;
    case 'attest':check(shape(v,'kind role pin observation expiresAt') && v.kind==='proof' && v.role==='restored' && trialPin(v.pin) && trialRef(v.observation) && uint(v.expiresAt));break;
    default:throw Error('invalid-input');
  }
  return v as TrialOutputs[V];
}
export function parseTrialOutput<V extends TrialVerb>(verb:V,bytes:Buffer):TrialOutputs[V] {
  const value=parseTrialResponse(verb,bytes);
  if('kind' in value && (value.kind==='broker-hold'||value.kind==='service-hold'))throw Error(value.reason);
  return value as TrialOutputs[V];
}
export function trialNonce(q:TrialRequest):string {
  const h=createHash('sha256').update(canonicalJson(q)).digest('hex');
  return `${h.slice(0,8)}-${h.slice(8,12)}-4${h.slice(13,16)}-8${h.slice(17,20)}-${h.slice(20,32)}`;
}
export function trialArgv(root:string,q:TrialRequest,stage:Stage):readonly string[] {
  const bytes=Buffer.from(canonicalJson(q));parseTrialRequest(bytes);
  check(path(root) && path(stage.node.path) && !stage.node.path.includes('=') && digest(stage.archiveSha256));
  return [stage.node.path,join(root,'roam/deploy/staged',stage.archiveSha256,'package/dist/roam/cli.mjs'),'roam','deploy-job',
    '--role','act','--run',q.run,'--action',q.action,'--root',root,'--request',createHash('sha256').update(bytes).digest('hex'),'--slot',q.slot];
}

export function trialAction(run:string,target:MachineId,verb:TrialVerb,inputsSha256:Digest):Digest {
  check(isMachineId(run) && isMachineId(target) && trialVerbs.some(v=>v===verb) && digest(inputsSha256));
  return createHash('sha256').update(canonicalJson({kind:'trial',run,target,verb,inputsSha256})).digest('hex');
}
