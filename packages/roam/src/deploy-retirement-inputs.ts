import { createHash } from "node:crypto";
import { isAbsolute, resolve, sep } from "node:path";
import type { MachineId } from "@spider/db-core/roam/types";
import { canonicalJson, isArtifact, strictFleetJson } from "./deploy-wire";
import { disposableTables, type DisposableCounts, type DisposableTable, type StoreCounts, parseScopeDocument, type RetireScope, type ScopeDocument } from "./deploy-cut-approval";
import type { MigrationSpec } from "./fleet-migration";
import type { InhibitionJournal as Ref } from "./deploy-inhibit-types";

export type RetirementSpec = Pick<MigrationSpec,"run"|"machines"> & {cut:Pick<MigrationSpec["cut"],"scope">};
/** The reader resolves a full target-local origin, never an artifact name alone. */
export type RetirementAuthority = {
  scope(spec:RetirementSpec):ScopeDocument;
  read(spec:RetirementSpec,target:MachineId,ref:Ref):Buffer;
};
export type RetirementInput = {mode:"skip"} | {mode:"retire";expect:Ref;protect:Ref;approved:RetireScope};
/** Orphans require separate operator action; stale bindings use the holder proof at retirement. */
export function retirementCountsEligible(counts:RetireScope["counts"]):boolean {
  return counts.orphanBinding===0;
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

export type DisposableStore = {path:string;sha256:string;counts:StoreCounts};
export type DisposableEntry = {kind:"disposable-registration";table:DisposableTable;id:number;rowDigest:string;paths:string[];stores:DisposableStore[]};
export function withinDisposable(prefixes:readonly string[],file:string):boolean {
  return prefixes.some(prefix=>file===prefix || file.startsWith(prefix+sep));
}
export function validateDisposable(entry:unknown,prefixes:readonly string[]):asserts entry is DisposableEntry {
  const inScope=(p:unknown)=>typeof p==="string" && p.length<=4096 && isAbsolute(p) && resolve(p)===p &&
    !/[\u0000-\u001f\u007f]/.test(p) && withinDisposable(prefixes,p);
  const digest=(v:unknown)=>typeof v==="string" && /^[a-f0-9]{64}$/.test(v);
  insist(shape(entry,["kind","table","id","rowDigest","paths","stores"]) && entry.kind==="disposable-registration" &&
    disposableTables.some(t=>t===entry.table) && Number.isSafeInteger(entry.id) && digest(entry.rowDigest) &&
    Array.isArray(entry.paths) && entry.paths.length && entry.paths.every(inScope) && Array.isArray(entry.stores));
  for (const store of entry.stores) insist(shape(store,["path","sha256","counts"]) && inScope(store.path) && digest(store.sha256) &&
    shape(store.counts,["openTodos","todos","decisions","runs","sessions"]) &&
    Object.values(store.counts).every(n=>typeof n==="number" && Number.isSafeInteger(n) && n>=0) && Number(store.counts.openTodos)<=Number(store.counts.todos));
}
/** Selection and replay count each physical path once, even when routes share it. */
export function retirementCounts(entries:readonly unknown[],prefixes:readonly string[]=[]):RetireScope["counts"] {
  const counts={absent:0,stub:0,legacy:0,staleBinding:0,orphanBinding:0};
  const kinds={"absent-registration":"absent","stub-store":"stub","legacy-store":"legacy","stale-binding":"staleBinding","orphan-binding":"orphanBinding"} as const;
  const extra:DisposableCounts={disposable:0,tables:{},content:{stores:0,openTodos:0,todos:0,decisions:0,runs:0,sessions:0}};
  const files=new Map<string,DisposableStore>(), rows=new Set<string>();
  for (const entry of entries) {
    insist(obj(entry) && typeof entry.kind==="string");
    if (entry.kind!=="disposable-registration") {
      insist(Object.hasOwn(kinds,entry.kind));counts[kinds[entry.kind as keyof typeof kinds]]++;continue;
    }
    validateDisposable(entry,prefixes);
    const key=`${entry.table}:${entry.id}`;
    insist(!rows.has(key));rows.add(key);
    extra.disposable++;
    extra.tables[entry.table]=(extra.tables[entry.table] ?? 0)+1;
    for (const store of entry.stores) {
      const previous=files.get(store.path);
      if (previous) {insist(canonicalJson(previous)===canonicalJson(store));continue;}
      files.set(store.path,store);extra.content.stores++;
      for (const key of Object.keys(store.counts) as (keyof StoreCounts)[]) extra.content[key]+=store.counts[key];
    }
  }
  return prefixes.length ? {...counts,...extra} : counts;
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
  insist(retirementCountsEligible(approved.counts));
  insist(shape(value,["version","verb","mode","expect","protect"]) && value.version===1 && value.verb==="catalog:retire" && value.mode==="retire" &&
    validRef(value.expect,spec.run,"in") && validRef(value.protect,spec.run,"in") &&
    value.expect.artifact.sha256===approved.expectSha256 && value.protect.artifact.sha256===approved.protectSha256);
  const expectBytes=read(auth,spec,target,value.expect,4*1024*1024);
  read(auth,spec,target,value.protect,4*1024*1024);
  const entries:unknown=strictFleetJson(expectBytes);
  insist(Array.isArray(entries) && entries.length>0 && entries.length<=10000 && expectBytes.equals(Buffer.from(canonicalJson(entries))));
  const counts=retirementCounts(entries,approved.disposablePrefixes);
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
