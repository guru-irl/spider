import type { Mode, Cut } from './deploy-cut-types';
export type { Mode, Cut } from './deploy-cut-types';
import {type SyncHelpers, validHelpers} from './deploy-sync-helpers';
import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fsyncSync, linkSync, lstatSync, openSync, realpathSync, unlinkSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { withProcessLock } from "@spider/herdr/sessions/registry";
import type { MachineId } from "@spider/db-core/roam/types";
import type { Digest } from "./fleet-record";
import { readApproval, type Approval } from "./deploy-release";
import type { InhibitionJournal as Ref } from "./deploy-inhibit-types";
import { privateBytes, privateDirectory, publishEvidence } from "./fleet-observe";
import { canonicalJson, strictFleetJson } from "./deploy-wire";
import { isMachineId } from "./machine-id";
import { isSessionId } from "./session-id";

export type Window = { start:number; end:number };

export type Limits = Readonly<Record<MachineId,{partBytes:number;planBytes:number}>>;
export const disposableTables = ["projects","session_bindings","roam_store_links","roam_folder_associations",
  "roam_workspace_maps","roam_repo_maps","run_routes"] as const;
export type DisposableTable = typeof disposableTables[number];
export type StoreCounts = {openTodos:number;todos:number;decisions:number;runs:number;sessions:number};
type KindCounts = {absent:number;stub:number;legacy:number;staleBinding:number;orphanBinding:number};
export type DisposableCounts = {disposable:number;tables:Partial<Record<DisposableTable,number>>;content:StoreCounts & {stores:number}};
export type RetireScope = {expectSha256:Digest;protectSha256:Digest;disposablePrefixes?:readonly string[];
  counts:KindCounts & (DisposableCounts | {disposable?:never})};
export type RetireScopes = Readonly<Partial<Record<MachineId,RetireScope>>>;
export type Scope = {machines:readonly {id:MachineId;core:string;build:Digest}[];controller:string;router:string;command:Digest;helper:SyncHelpers;helperManifestSha256:Digest;successor:Digest|null;policy:Digest;release:Digest;environment:"live"|"isolated";limits:Limits;retire?:RetireScopes};
export type ScopeDocument = {cohort:readonly {id:MachineId;core:string}[];limits:Limits;release:Digest;old:Readonly<Record<MachineId,Digest>>;helper:SyncHelpers;helperManifestSha256:Digest;policy:Digest;window:Window;retire?:RetireScopes};
export type Context = {controller:string;router:string;command:Digest;successor:Digest|null};
export type CutPin = {attempt:string;sha256:Digest;bytes:number};
export type ApprovalBinding = {approval:Approval;release:Digest;operation:"trial"|"migration"|"compatible";scope:Digest;context:Digest;environment:"live"|"isolated";used:boolean};
// withApproval holds A23's approval lock and authenticates the answered choice.
// The two hashes must be explicitly approved, not derived after the answer.
export type CutPorts = {withApproval<T>(root:string,a:Approval,fn:(binding:ApprovalBinding)=>Promise<T>):Promise<T>;checkSuccessor(scope:Scope):Promise<void>};
export type BackupProducer = {machine:MachineId;verb:"db:backup-a"|"db:backup-b";action:Digest;ref:Ref};
export type PlanScope = {cohort:readonly MachineId[];limits:Limits;backups:Readonly<Record<MachineId,{a:Ref;b:Ref}>>;retire?:RetireScopes};
// Both methods are backed by the authenticated run journal and independent readback.
export type PlanPorts = {producers():Promise<readonly BackupProducer[]>;verify(machine:MachineId,verb:BackupProducer["verb"],ref:Ref):Promise<void>};
export type RetainedCut = {cut:Cut;scope:ScopeDocument;context:Context;archive:Digest};
export type TrialEvidence = RetainedCut & {receipt:Ref};
// trial validates B09t's terminal live/isolated evidence before returning it.
export type LaunchPorts = {now():number;assertConsumed(root:string,a:Approval,cut:Cut):Promise<void>;trial(root:string,a:Approval,cut:Cut):Promise<TrialEvidence>;checkSuccessor(context:Context,scope:ScopeDocument):Promise<void>};
type Document = {version:1;approval:Approval;scope:ScopeDocument;context:Context;cut:Cut};
const maximum = 1024 * 1024;
const digest = (v:unknown):v is Digest => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
const uint = (v:unknown):v is number => Number.isSafeInteger(v) && !Object.is(v,-0) && (v as number) >= 0;
const obj = (v:unknown):v is Record<string,unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const shape = (v:unknown,keys:readonly string[]):v is Record<string,unknown> => obj(v) && Object.keys(v).length === keys.length && keys.every(k=>Object.hasOwn(v,k));
const equal = (a:unknown,b:unknown) => canonicalJson(a) === canonicalJson(b);
const hash = (v:unknown) => createHash("sha256").update(canonicalJson(v)).digest("hex");
const order = (a:string,b:string) => a < b ? -1 : a > b ? 1 : 0;
function insist(ok:unknown):asserts ok {if (!ok) throw Error("cut-unverified");}
function validWindow(w:unknown):w is Window {
  return shape(w,["start","end"]) && uint(w.start) && uint(w.end) && w.start < w.end;
}
function validContext(c:unknown):c is Context {
  return shape(c,["controller","router","command","successor"]) && isSessionId(c.controller) && isSessionId(c.router) && digest(c.command) && (c.successor === null || digest(c.successor));
}
export function validDisposablePrefixes(value:unknown):value is readonly string[] {
  return Array.isArray(value) && value.length>0 && value.every((p,i)=>typeof p==="string" && p.length<=4096 &&
    isAbsolute(p) && resolve(p)===p && dirname(p)!==p && !/[\u0000-\u001f\u007f]/.test(p) && (!i || value[i-1]<p));
}
export function validRetireCounts(value:unknown):value is RetireScope["counts"] {
  const kinds=["absent","stub","legacy","staleBinding","orphanBinding"];
  if (shape(value,kinds)) return Object.values(value).every(uint);
  if (!shape(value,[...kinds,"disposable","tables","content"]) || !kinds.every(k=>uint(value[k])) ||
      !uint(value.disposable) || !obj(value.tables) || !shape(value.content,["stores","openTodos","todos","decisions","runs","sessions"])) return false;
  const sizes=Object.entries(value.tables), content=value.content;
  return sizes.every(([k,n])=>disposableTables.some(t=>k===t) && uint(n) && n>0) &&
    sizes.reduce((sum,[,n])=>sum+Number(n),0)===value.disposable && Object.values(content).every(uint) &&
    Number(content.openTodos)<=Number(content.todos);
}
export function validRetireScopes(value:unknown,ids:readonly string[]):value is RetireScopes {
  if (!obj(value) || Object.keys(value).some(id=>!ids.includes(id))) return false;
  return Object.values(value).every(row=>{
    if (!obj(row) || !validRetireCounts(row.counts) || !digest(row.expectSha256) || !digest(row.protectSha256)) return false;
    const fields=["expectSha256","protectSha256","counts"];
    return row.counts.disposable===undefined ? shape(row,fields) :
      shape(row,[...fields,"disposablePrefixes"]) && validDisposablePrefixes(row.disposablePrefixes);
  });
}
function validScope(s:unknown):s is ScopeDocument {
  if (!(shape(s,["cohort","limits","release","old","helper","helperManifestSha256","policy","window"]) || shape(s,["cohort","limits","release","old","helper","helperManifestSha256","policy","window","retire"])) || !Array.isArray(s.cohort) || !s.cohort.length || s.cohort.length > 256 ||
      !obj(s.limits) || !obj(s.old) || !digest(s.release) || !digest(s.helperManifestSha256) || !validHelpers(s.helper,Object.keys(s.old)) || !digest(s.policy) || !validWindow(s.window)) return false;
  if (!s.cohort.every(m=>shape(m,["id","core"]) && isMachineId(m.id) && typeof m.core === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/.test(m.core))) return false;
  const ids = s.cohort.map(m=>m.id as string);
  if (new Set(ids).size !== ids.length || !equal(ids,[...ids].sort(order)) || !equal(Object.keys(s.limits).sort(order),ids) || !equal(Object.keys(s.old).sort(order),ids) ||
      Object.hasOwn(s,"retire") && !validRetireScopes(s.retire,ids)) return false;
  return ids.every(id=>digest((s.old as Record<string,unknown>)[id]) && shape((s.limits as Record<string,unknown>)[id],["partBytes","planBytes"]) &&
    uint(((s.limits as Record<string,Record<string,unknown>>)[id]).partBytes) && ((s.limits as Record<string,Record<string,number>>)[id]).partBytes > 0 &&
    uint(((s.limits as Record<string,Record<string,unknown>>)[id]).planBytes) && ((s.limits as Record<string,Record<string,number>>)[id]).planBytes > 0);
}
export function parseScopeDocument(value:unknown):ScopeDocument {
  insist(validScope(value));
  return value;
}
export function parseCutContext(value:unknown):Context {
  insist(validContext(value));
  return value;
}
function makeScope(scope:Scope,window:Window):{scope:ScopeDocument;context:Context} {
  insist((shape(scope,["machines","controller","router","command","helper","helperManifestSha256","successor","policy","release","environment","limits"]) ||
    shape(scope,["machines","controller","router","command","helper","helperManifestSha256","successor","policy","release","environment","limits","retire"])) && Array.isArray(scope.machines));
  insist(scope.machines.every(m=>shape(m,["id","core","build"]) && digest(m.build)));
  const machines = [...scope.machines].sort((a,b)=>order(a.id,b.id));
  const value:ScopeDocument = {cohort:machines.map(({id,core})=>({id,core})),limits:structuredClone(scope.limits),release:scope.release,
    old:Object.fromEntries(machines.map(({id,build})=>[id,build])),helper:structuredClone(scope.helper),helperManifestSha256:scope.helperManifestSha256,policy:scope.policy,window:structuredClone(window),
    ...(Object.hasOwn(scope,"retire") ? {retire:structuredClone(scope.retire)} : {})};
  const context = {controller:scope.controller,router:scope.router,command:scope.command,successor:scope.successor};
  insist(validScope(value) && validContext(context) && (scope.environment === "live" || scope.environment === "isolated"));
  return {scope:value,context};
}
export function matchesApproval(a:Approval,s:ScopeDocument,c:Context):boolean {
  if (!a || !isMachineId(a.attempt) || !isMachineId(a.hub) || !Array.isArray(a.peers) || c.controller !== a.controller) return false;
  const ids=s.cohort.map(m=>m.id);
  if (!ids.includes(a.hub) || !equal(ids,[a.hub,...a.peers.map(p=>p.uuid)].sort(order))) return false;
  return a.peers.every(p=>s.cohort.some(m=>m.id === p.uuid && m.core === p.core));
}
function validCut(c:unknown,s:ScopeDocument,a:Approval):c is Cut {
  return shape(c,["id","mode","attempt","approval","scope","release","old","helper","helperManifestSha256","policy","window","environment"]) &&
    c.id === "ledger-v15" && (c.mode === "trial" || c.mode === "apply") && c.attempt === a.attempt && c.approval === hash(a) &&
    c.scope === hash(s) && c.release === s.release && equal(c.old,s.old) && equal(c.helper,s.helper) && c.helperManifestSha256===s.helperManifestSha256 && c.policy === s.policy &&
    equal(c.window,s.window) && (c.environment === "live" || c.environment === "isolated");
}
function parse(bytes:Buffer,a:Approval,pin:CutPin):Document {
  insist(shape(pin,["attempt","sha256","bytes"]) && isMachineId(pin.attempt) && pin.attempt === a.attempt && digest(pin.sha256) &&
    uint(pin.bytes) && pin.bytes > 0 && pin.bytes <= maximum && bytes.length === pin.bytes && createHash("sha256").update(bytes).digest("hex") === pin.sha256);
  const value:unknown = strictFleetJson(bytes);
  insist(shape(value,["version","approval","scope","context","cut"]) && value.version === 1 && equal(value.approval,a) &&
    validScope(value.scope) && validContext(value.context) && matchesApproval(a,value.scope,value.context) && validCut(value.cut,value.scope,a) &&
    bytes.equals(Buffer.from(canonicalJson(value))));
  return value as Document;
}
function privateDir(dir:string):void {
  const st=lstatSync(dir);
  insist(st.isDirectory() && !st.isSymbolicLink() && realpathSync(dir) === dir && (!process.getuid || st.uid === process.getuid()) && (st.mode & 0o7777) === 0o700);
}
function basePath(root:string):string {
  insist(isAbsolute(root) && resolve(root) === root);
  const dirs=[root,join(root,"roam"),join(root,"roam","deploy")];
  dirs.forEach(privateDir);return dirs[2];
}
function runPath(root:string,run:string):string {
  insist(isMachineId(run));const base=basePath(root),runs=join(base,"runs"),dir=join(runs,run);
  privateDir(runs);privateDir(dir);return dir;
}
async function currentApproval(root:string,a:Approval):Promise<void> {
  insist(a && digest(a.archiveSha256) && equal(await readApproval(root,a.archiveSha256),a));
}
function readDocument(file:string,a:Approval,pin:CutPin):Document {
  return parse(privateBytes(file,maximum),a,pin);
}
function readClaim(base:string,a:Approval,pin:CutPin):void {
  const dir=join(base,"cut-claims");privateDir(dir);
  const bytes=privateBytes(join(dir,`${a.attempt}.json`),4096),value:unknown=strictFleetJson(bytes);
  insist(shape(value,["version","approval","pin"]) && value.version === 1 && value.approval === hash(a) && equal(value.pin,pin) &&
    bytes.equals(Buffer.from(canonicalJson(value))));
}
function publishWhole(file:string,bytes:Buffer):void {
  const dir=dirname(file),temporary=join(dir,`${randomUUID()}.new`);
  privateDir(dir);publishEvidence(temporary,bytes);
  try {linkSync(temporary,file);} finally {unlinkSync(temporary);}
  const fd=openSync(dir,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
  try {fsyncSync(fd);} finally {closeSync(fd);}
  insist(privateBytes(file,bytes.length).equals(bytes));
}

export function describeCutScope(input:Scope,window:Window):{scope:ScopeDocument;context:Context;environment:"live"|"isolated";scopeSha256:Digest;contextSha256:Digest} {
  const {scope,context}=makeScope(input,window);
  return {scope,context,environment:input.environment,scopeSha256:hash(scope),contextSha256:hash(context)};
}

export async function bindCut(root:string,a:Approval,input:Scope,window:Window,mode:Mode="trial",ports?:CutPorts):Promise<CutPin> {
  insist(ports && (mode === "trial" || mode === "apply"));
  const savedA=structuredClone(a), savedInput=structuredClone(input), savedWindow=structuredClone(window);
  const {scope,context,scopeSha256,contextSha256}=describeCutScope(savedInput,savedWindow);
  insist(matchesApproval(savedA,scope,context));
  await currentApproval(root,savedA);
  const base=basePath(root);
  return ports.withApproval(root,savedA,async binding=>withProcessLock(base,"claim",async()=>{
    await currentApproval(root,savedA);
    const authorized=()=>binding && equal(binding.approval,savedA) && binding.used === false && binding.release === scope.release &&
      binding.operation === (mode === "trial" ? "trial" : "migration") && binding.scope === scopeSha256 &&
      binding.context === contextSha256 && binding.environment === savedInput.environment;
    insist(equal(a,savedA) && equal(input,savedInput) && equal(window,savedWindow) && authorized());
    if (context.successor !== null) await ports.checkSuccessor(structuredClone(savedInput));
    await currentApproval(root,savedA);
    insist(equal(a,savedA) && equal(input,savedInput) && equal(window,savedWindow) && authorized());
    const cut:Cut={id:"ledger-v15",mode,attempt:savedA.attempt,approval:hash(savedA),scope:hash(scope),release:scope.release,old:scope.old,
      helper:structuredClone(scope.helper),helperManifestSha256:scope.helperManifestSha256,policy:scope.policy,window:scope.window,environment:savedInput.environment};
    const document:Document={version:1,approval:savedA,scope,context,cut},bytes=Buffer.from(canonicalJson(document));
    insist(bytes.length <= maximum);privateDirectory(join(base,"cuts"));privateDirectory(join(base,"cut-claims"));
    const file=join(base,"cuts",`${savedA.attempt}.json`);
    publishWhole(file,bytes);
    const pin={attempt:savedA.attempt,sha256:createHash("sha256").update(bytes).digest("hex"),bytes:bytes.length};
    readDocument(file,savedA,pin);
    publishWhole(join(base,"cut-claims",`${savedA.attempt}.json`),Buffer.from(canonicalJson({version:1,approval:hash(savedA),pin})));
    readClaim(base,savedA,pin);return pin;
  }));
}
export async function readCut(root:string,a:Approval,pin:CutPin):Promise<Cut> {
  const approval=structuredClone(a),boundPin=structuredClone(pin);
  await currentApproval(root,approval);const base=basePath(root);privateDir(join(base,"cuts"));
  insist(equal(a,approval) && equal(pin,boundPin) && isMachineId(boundPin?.attempt) && boundPin.attempt === approval.attempt);
  readClaim(base,approval,boundPin);
  return readDocument(join(base,"cuts",`${boundPin.attempt}.json`),approval,boundPin).cut;
}
export async function retainCut(root:string,a:Approval,pin:CutPin,run:string):Promise<void> {
  const approval=structuredClone(a),boundPin=structuredClone(pin);
  await readCut(root,approval,boundPin);
  insist(equal(a,approval) && equal(pin,boundPin));
  const base=basePath(root),dir=runPath(root,run),bytes=privateBytes(join(base,"cuts",`${boundPin.attempt}.json`),maximum);
  parse(bytes,approval,boundPin);publishWhole(join(dir,"cut.json"),bytes);readDocument(join(dir,"cut.json"),approval,boundPin);
}
export function readRetainedCut(root:string,a:Approval,pin:CutPin,run:string,cut:Cut):RetainedCut {
  const document=readDocument(join(runPath(root,run),"cut.json"),a,pin);
  insist(equal(document.cut,cut));
  return {cut:document.cut,scope:document.scope,context:document.context,archive:a.archiveSha256};
}
function validRef(ref:unknown,run:string,action:string):ref is Ref {
  return shape(ref,["artifact","from"]) && shape(ref.artifact,["name","sha256","bytes"]) &&
    typeof ref.artifact.name === "string" && /^[a-z0-9-]{1,32}(\.[a-z0-9]{1,8})?$/.test(ref.artifact.name) && digest(ref.artifact.sha256) && uint(ref.artifact.bytes) &&
    shape(ref.from,["run","action","slot"]) && ref.from.run === run && ref.from.action === action && ref.from.slot === "act";
}
export async function planScope(root:string,a:Approval,pin:CutPin,run:string,cut:Cut,ports:PlanPorts):Promise<PlanScope> {
  const document=readRetainedCut(root,a,pin,run,cut);
  insist(ports && typeof ports.producers === "function" && typeof ports.verify === "function");
  const original=await ports.producers();insist(Array.isArray(original));
  const rows=structuredClone(original),serialized=canonicalJson(rows),machines=document.scope.cohort.map(m=>m.id),backups:Record<string,{a:Ref;b:Ref}>={};
  insist(rows.length === machines.length*2 && rows.every(r=>shape(r,["machine","verb","action","ref"]) && digest(r.action)) &&
    new Set(rows.map(r=>r.action)).size === rows.length);
  for (const machine of machines) {
    const aRows=rows.filter(r=>r.machine === machine && r.verb === "db:backup-a"),bRows=rows.filter(r=>r.machine === machine && r.verb === "db:backup-b");
    insist(aRows.length === 1 && bRows.length === 1);
    const [first,second]=[aRows[0],bRows[0]];
    insist(digest(first.action) && digest(second.action) && first.action !== second.action && validRef(first.ref,run,first.action) && validRef(second.ref,run,second.action));
    await ports.verify(machine,first.verb,structuredClone(first.ref));
    await ports.verify(machine,second.verb,structuredClone(second.ref));
    insist(canonicalJson(original) === serialized);
    backups[machine]={a:first.ref,b:second.ref};
  }
  insist(equal(readRetainedCut(root,a,pin,run,cut),document));
  return {cohort:machines,limits:structuredClone(document.scope.limits),backups,
    ...(Object.hasOwn(document.scope,"retire") ? {retire:structuredClone(document.scope.retire)} : {})};
}
function withoutWindow(scope:ScopeDocument):Omit<ScopeDocument,"window"> {
  const {window:_,...rest}=scope;return rest;
}
// Called from A23's consumed-attempt callback, before its launch effect.
export async function checkCutForLaunch(root:string,a:Approval,pin:CutPin,ports:LaunchPorts):Promise<Cut> {
  const approval=structuredClone(a),boundPin=structuredClone(pin);
  const cut=await readCut(root,approval,boundPin),base=basePath(root),file=join(base,"cuts",`${boundPin.attempt}.json`),document=readDocument(file,approval,boundPin);
  await ports.assertConsumed(root,structuredClone(approval),structuredClone(cut));
  const now=ports.now();insist(uint(now) && now >= cut.window.start && now < cut.window.end);
  if (document.context.successor !== null) await ports.checkSuccessor(structuredClone(document.context),structuredClone(document.scope));
  if (cut.mode === "apply") {
    const trial=await ports.trial(root,structuredClone(approval),structuredClone(cut));
    insist(trial && trial.receipt && trial.receipt.from && isMachineId(trial.receipt.from.run) && digest(trial.receipt.from.action) &&
      validRef(trial.receipt,trial.receipt.from.run,trial.receipt.from.action) && trial.receipt.artifact.name === "trial.json" &&
      validScope(trial.scope) && validContext(trial.context) && trial.cut && trial.cut.mode === "trial" && isMachineId(trial.cut.attempt) &&
      trial.cut.attempt !== cut.attempt && digest(trial.cut.approval) && trial.cut.approval !== cut.approval && trial.archive === approval.archiveSha256 &&
      trial.cut.id === "ledger-v15" && trial.cut.scope === hash(trial.scope) && trial.cut.release === trial.scope.release &&
      equal(trial.cut.old,trial.scope.old) && equal(trial.cut.helper,trial.scope.helper) && trial.cut.helperManifestSha256===trial.scope.helperManifestSha256 && trial.cut.policy === trial.scope.policy &&
      equal(trial.cut.window,trial.scope.window) && trial.cut.environment === cut.environment && trial.cut.window.end <= cut.window.start &&
      equal(withoutWindow(trial.scope),withoutWindow(document.scope)) && equal(trial.context,document.context));
  }
  insist(equal(a,approval) && equal(pin,boundPin));
  await currentApproval(root,approval);
  insist(equal(a,approval) && equal(pin,boundPin) && equal(readDocument(file,approval,boundPin),document));
  readClaim(base,approval,boundPin);
  const later=ports.now();insist(uint(later) && later >= now && later < cut.window.end);return cut;
}
