import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { closeSync, constants, fsyncSync, openSync, readFileSync, writeSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { openSqliteRaw } from "@spider/db-core";
import { isRoamUuid, storeScope } from "@spider/db-core/roam/codec";
import type { MachineId } from "@spider/db-core/roam/types";
import { databaseBytes, parseSourceList, type SourceList } from "./ledger-upgrade-inventory";
import type { FleetRun, Digest } from "./fleet-record";
import { artifactPath, canonicalJson, strictFleetJson, type Artifact, type Site, type Stage } from "./deploy-wire";
import { requireMigrationRestarters, type InhibitionJournal, type RestarterCheck } from "./deploy-inhibit";
import { requireMigrationQuiet, type CensusResult } from "./deploy-roster";

export type At = Stage["manifest"]["from"];
export type Pin = {machine:MachineId;ref:InhibitionJournal};
export type Inventory = {sources:SourceList;stores:readonly string[];state:readonly string[];replyBytes:number;digest:Digest};
export type Cut = {id:"ledger-v15";mode:"trial"|"apply";attempt:string;approval:Digest;scope:Digest;release:Digest;old:Readonly<Record<MachineId,Digest>>;helper:Digest;policy:Digest;window:{start:number;end:number};environment:"isolated"|"live"};
export type Driver = {run:FleetRun;cut:Cut;sites:readonly MachineId[];effect(target:MachineId,verb:"db:inventory"|"db:backup-a"|"db:sync"|"db:streams"|"db:backup-b"|"db:collect"|"db:plan"|"db:distribute"|"db:repeat"|"db:preflight"|"db:apply"|"db:export"|"db:proof"|"db:committed",input:Artifact,ordinal:number):Promise<Artifact>;read(target:MachineId,ref:Artifact):Promise<Buffer>;transfer(from:MachineId,to:MachineId,ref:Artifact):Promise<Artifact>;check():Promise<void>};
export type SyncRow = {machine:string;startedAt:number;finishedAt:number;code:number;reason:string};
export type StreamSample = {version:1;machine:MachineId;inventory:Digest;capturedAt:number;unassigned:readonly string[];stores:readonly {key:string;stream:string;head:number;cursors:readonly {sender:MachineId;stream:string;through:number}[]}[]};
export type DeliverySite = {machine:MachineId;core:string;old:Digest;inventory:Pin;inventoryDigest:Digest;backup:Pin;backupObservation:Pin;ageLimitMs:number;common:readonly string[];expectedOperations:readonly string[]};
export type DeliveryContext = {hub:MachineId;scope:Digest;backupA:Artifact;sites:readonly DeliverySite[];configured:readonly {machine:MachineId;core:string}[];pending:{map:number;launch:number;operation:number;move:number};grant:{helper:Digest;peers:readonly MachineId[];exclusive:boolean}};
export type ExitProof = {drained:boolean;revoked:boolean;hubGone:boolean;peersGone:readonly MachineId[]};
export type SyncStatus = {machine:MachineId;connected:boolean;lastSyncAt:number;observedAt:number;backlog:number|null;operations:readonly {id:string;code:number}[];expectedOperations:readonly string[]};
export type DeliveryProof = {version:1;context:DeliveryContext;cohortChecks:readonly Pin[];provisions:readonly Pin[];sync:Pin;windows:readonly SyncRow[];samples:readonly [readonly Pin[],readonly Pin[]];status:Pin;exits:readonly Pin[]};
export type DeliveryPorts = {
  context(d:Driver):Promise<DeliveryContext>;
  cohort(d:Driver):Promise<Pin>;
  provision(d:Driver,machine:MachineId):Promise<Pin>;
  fresh(d:Driver,machine:MachineId):Promise<{census:CensusResult;restarters:RestarterCheck}>;
  cold(site:Site,at:At):Promise<{census:CensusResult;restarters:RestarterCheck}>;
  pin(d:Driver,machine:MachineId,artifact:Artifact):Promise<Pin>;
  readPin(d:Driver,pin:Pin):Promise<Buffer>;
  statuses(d:Driver,windows:readonly SyncRow[]):Promise<{rows:readonly SyncStatus[];ref:Pin}>;
  syncRows(d:Driver):Promise<readonly SyncRow[]>;
  prior(d:Driver):Promise<"unpublished"|"existing"|"unknown">;
  settle(d:Driver):Promise<"gone"|"in-flight"|"unknown">;
  close(d:Driver):Promise<void>;
  gone(d:Driver,cohort:readonly MachineId[]):Promise<{proof:ExitProof;ref:Pin}>;
  publish(d:Driver,proof:DeliveryProof):Promise<Artifact>;
  now():number;
};
const bindings = new AsyncLocalStorage<DeliveryPorts>();
export function withDeliveryPorts<T>(ports:DeliveryPorts,work:()=>Promise<T>):Promise<T> { return bindings.run(ports,work); }
function ports():DeliveryPorts { const value=bindings.getStore(); if (!value) throw Error("delivery-unbound"); return value; }
function hold(value:unknown):asserts value { if (!value) throw Error("delivery-held"); }
const sha = (data:Buffer|string) => createHash("sha256").update(data).digest("hex");
const natural = (n:unknown):n is number => Number.isSafeInteger(n) && !Object.is(n,-0) && (n as number)>=0;
const digest = (s:unknown):s is string => typeof s === "string" && /^[a-f0-9]{64}$/.test(s);
const text = (s:unknown):s is string => typeof s === "string" && s.length>0 && s.length<=4096 && !/[\x00-\x1f\x7f]/.test(s);
const record = (v:unknown):v is Record<string,unknown> => !!v && typeof v === "object" && !Array.isArray(v);
function shape(v:unknown,keys:string):v is Record<string,unknown> { const names=keys.split(" "); return record(v) && Object.keys(v).length===names.length && names.every(k => Object.hasOwn(v,k)); }
function hasShape(v:unknown,keys:string):boolean { return shape(v,keys); }
function isArray(v:unknown):boolean { return Array.isArray(v); }
const order = (a:string,b:string) => a<b ? -1 : a>b ? 1 : 0;
function unique(values:readonly string[]):boolean { return new Set(values).size===values.length; }
function sameSet(a:readonly string[],b:readonly string[]):boolean { const wanted=new Set(b); return unique(a) && wanted.size===b.length && a.length===b.length && a.every(x => wanted.has(x)); }
function equal(a:unknown,b:unknown):boolean { return canonicalJson(a)===canonicalJson(b); }
function validArtifact(a:Artifact):void { hold(shape(a,"name sha256 bytes") && text(a.name) && /^[a-z0-9-]{1,32}(\.[a-z0-9]{1,8})?$/.test(a.name) && digest(a.sha256) && natural(a.bytes) && a.bytes<=64*1024*1024); }
function checkedBytes(a:Artifact,data:Buffer):void { validArtifact(a); hold(Buffer.isBuffer(data) && data.length===a.bytes && sha(data)===a.sha256); }
function decode(data:Buffer):unknown {
  const value=strictFleetJson(data);
  const canonical=Buffer.from(canonicalJson(value));
  hold(data.equals(canonical) || data.equals(Buffer.concat([canonical,Buffer.from("\n")])));
  return value;
}
function parseInventory(value:unknown,machine:MachineId):Inventory {
  hold(shape(value,"sources stores state replyBytes digest") && Array.isArray(value.stores) && value.stores.length>0 && value.stores.length<=20000 &&
    value.stores.every(x => text(x) && isAbsolute(x) && resolve(x)===x) && unique(value.stores) && Array.isArray(value.state) &&
    value.state.every(x => text(x) && isAbsolute(x) && resolve(x)===x) && unique(value.state) && natural(value.replyBytes) && value.replyBytes>0 && digest(value.digest));
  const sources=parseSourceList(value.sources);
  hold(sources.machine===machine && equal(sources,value.sources));
  const result={sources,stores:value.stores as string[],state:value.state as string[],replyBytes:value.replyBytes,digest:value.digest};
  hold(result.digest===sha(canonicalJson({sources:result.sources,stores:result.stores,state:result.state,replyBytes:result.replyBytes})));
  return result;
}
function checkCold(value:{census:CensusResult;restarters:RestarterCheck}):void {
  requireMigrationQuiet(value.census); requireMigrationRestarters(value.restarters);
}
async function freshAll(p:DeliveryPorts,d:Driver,sites:readonly MachineId[]):Promise<void> {
  for (const machine of sites) { await d.check(); checkCold(await p.fresh(d,machine)); }
}
async function readPin(p:DeliveryPorts,d:Driver,pin:Pin):Promise<Buffer> {
  hold(shape(pin,"machine ref") && isRoamUuid(pin.machine) && shape(pin.ref,"artifact from") && shape(pin.ref.from,"run action slot") && pin.ref.from.run===d.run.spec.run && digest(pin.ref.from.action) &&
    (pin.ref.from.slot==="act" || /^observe-[a-f0-9]{32}$/.test(pin.ref.from.slot)));
  const data=await p.readPin(d,pin); checkedBytes(pin.ref.artifact,data); return data;
}
async function context(p:DeliveryPorts,d:Driver):Promise<DeliveryContext> {
  const c=structuredClone(await p.context(d));
  hold(hasShape(c,"hub scope backupA sites configured pending grant") && isRoamUuid(c.hub) && digest(c.scope) && c.scope===d.cut.scope && isArray(c.sites) && c.sites.length>=2 && c.sites.length<=256 &&
    isArray(c.configured) && c.configured.every(x => hasShape(x,"machine core")) && hasShape(c.pending,"map launch operation move") && hasShape(c.grant,"helper peers exclusive") &&
    sameSet(c.sites.map(s => s.machine),d.sites) && sameSet(Object.keys(d.cut.old),d.sites) && c.sites.some(s => s.machine===c.hub));
  const peers=c.sites.filter(s => s.machine!==c.hub);
  hold(c.configured.length===peers.length && unique(c.configured.map(x => x.machine)) && peers.every(s =>
    c.configured.some(x => x.machine===s.machine && x.core===s.core)) &&
    sameSet(c.grant.peers,peers.map(s => s.machine)) && c.grant.exclusive===true && c.grant.helper===d.cut.helper && digest(c.grant.helper));
  hold(c.pending.map===0 && c.pending.launch===0 && c.pending.operation===0 && c.pending.move===0);
  validArtifact(c.backupA); checkedBytes(c.backupA,await d.read(c.hub,c.backupA));
  for (const s of c.sites) {
    hold(hasShape(s,"machine core old inventory inventoryDigest backup backupObservation ageLimitMs common expectedOperations") && isRoamUuid(s.machine) && text(s.core) && /^[A-Za-z0-9_-]{1,64}$/.test(s.core) && digest(s.old) && s.old===d.cut.old[s.machine] && digest(s.inventoryDigest) &&
      natural(s.ageLimitMs) && s.ageLimitMs>0 && s.backup.machine===s.machine && isArray(s.common) && unique(s.common) &&
      isArray(s.expectedOperations) && s.expectedOperations.every(text) && unique(s.expectedOperations) && (s.machine===c.hub || s.expectedOperations.length>0));
    hold(s.inventory.machine===s.machine);
    const inventory=parseInventory(decode(await readPin(p,d,s.inventory)),s.machine);
    hold(inventory.digest===s.inventoryDigest);
    await readPin(p,d,s.backup);
    hold(s.backupObservation && s.backupObservation.machine===c.hub && /^observe-[a-f0-9]{32}$/.test(s.backupObservation.ref.from.slot));
    hold(equal(decode(await readPin(p,d,s.backupObservation)),{version:1,machine:s.machine,backup:s.backup.ref,verified:true}));
    for (const key of s.common) storeScope(key);
    if (s.machine!==c.hub) hold(s.common.includes("global"));
  }
  return c;
}
async function cohort(p:DeliveryPorts,d:Driver,c:DeliveryContext):Promise<{pin:Pin;config:Digest}> {
  const pin=await p.cohort(d);
  hold(pin.machine===c.hub && /^observe-[a-f0-9]{32}$/.test(pin.ref.from.slot));
  const value=decode(await readPin(p,d,pin));
  hold(shape(value,"version scope hub configSha256 approved ok") && value.version===1 && value.scope===c.scope && value.hub===c.hub &&
    digest(value.configSha256) && value.ok===true && Array.isArray(value.approved) && value.approved.every(x => shape(x,"machine core") && isRoamUuid(x.machine) && text(x.core)));
  hold(sameSet(value.approved.map(x => `${x.machine}:${x.core}`),c.sites.map(s => `${s.machine}:${s.core}`)));
  return {pin,config:value.configSha256};
}
function parseWindows(value:unknown,peers:readonly MachineId[]):SyncRow[] {
  hold(Array.isArray(value) && value.length===peers.length);
  const rows:SyncRow[]=[];
  for (const row of value) {
    hold(shape(row,"machine startedAt finishedAt code reason") && isRoamUuid(row.machine) && natural(row.startedAt) && natural(row.finishedAt) &&
      row.finishedAt>=row.startedAt && row.code===0 && text(row.reason));
    rows.push({machine:row.machine,startedAt:row.startedAt,finishedAt:row.finishedAt,code:row.code,reason:row.reason});
  }
  hold(sameSet(rows.map(r => r.machine),peers)); return rows;
}
async function exited(p:DeliveryPorts,d:Driver,c:DeliveryContext):Promise<Pin> {
  const observed=await p.gone(d,c.sites.map(s => s.machine)), {proof,ref}=observed;
  hold(ref.machine===c.hub && /^observe-[a-f0-9]{32}$/.test(ref.ref.from.slot));
  hold(shape(proof,"drained revoked hubGone peersGone") && equal(decode(await readPin(p,d,ref)),proof) && proof.drained===true && proof.revoked===true && proof.hubGone===true &&
    sameSet(proof.peersGone,c.sites.filter(s => s.machine!==c.hub).map(s => s.machine)));
  return ref;
}
function parseSample(value:unknown):StreamSample {
  hold(shape(value,"version machine inventory capturedAt unassigned stores") && value.version===1 && isRoamUuid(value.machine) &&
    digest(value.inventory) && natural(value.capturedAt) && Array.isArray(value.unassigned) && value.unassigned.every(x => text(x) && isAbsolute(x) && resolve(x)===x) &&
    unique(value.unassigned) && value.unassigned.length<=20000 && Array.isArray(value.stores) && value.stores.length<=20000);
  const stores:StreamSample["stores"][number][]=[];
  for (const raw of value.stores) {
    hold(shape(raw,"key stream head cursors") && text(raw.key) && isRoamUuid(raw.stream) && natural(raw.head) && Array.isArray(raw.cursors) && raw.cursors.length<=20000);
    storeScope(raw.key);
    const cursors:StreamSample["stores"][number]["cursors"][number][]=[];
    for (const cursor of raw.cursors) {
      hold(shape(cursor,"sender stream through") && isRoamUuid(cursor.sender) && isRoamUuid(cursor.stream) && natural(cursor.through));
      cursors.push({sender:cursor.sender,stream:cursor.stream,through:cursor.through});
    }
    hold(unique(cursors.map(x => `${x.sender}:${x.stream}`)));
    stores.push({key:raw.key,stream:raw.stream,head:raw.head,cursors:cursors.sort((a,b) => order(`${a.sender}:${a.stream}`,`${b.sender}:${b.stream}`))});
  }
  hold(unique(stores.map(s => s.key)));
  return {version:1,machine:value.machine,inventory:value.inventory,capturedAt:value.capturedAt,unassigned:[...value.unassigned].sort(order),stores:stores.sort((a,b) => order(a.key,b.key))};
}
function checkStatuses(c:DeliveryContext,windows:readonly SyncRow[],statuses:readonly SyncStatus[],now:number):void {
  hold(natural(now) && Array.isArray(statuses) && sameSet(statuses.map(s => s.machine),windows.map(w => w.machine)));
  for (const row of windows) {
    const status=statuses.find(s => s.machine===row.machine)!, site=c.sites.find(s => s.machine===row.machine)!;
    hold(shape(status,"machine connected lastSyncAt observedAt backlog operations expectedOperations") && status.connected===true && natural(status.lastSyncAt) && status.lastSyncAt>=row.startedAt && status.lastSyncAt<=row.finishedAt &&
      natural(status.observedAt) && status.observedAt>=Math.max(...windows.map(w => w.finishedAt)) && status.observedAt<=now && now-status.observedAt<=site.ageLimitMs && status.backlog===0 &&
      Array.isArray(status.operations) && Array.isArray(status.expectedOperations) && status.expectedOperations.length>0 &&
      status.operations.every(op => shape(op,"id code") && text(op.id) && op.code===0) && sameSet(status.expectedOperations,site.expectedOperations) &&
      sameSet(status.operations.map(op => op.id),site.expectedOperations));
  }
}
export async function finalSync(d:Driver,backupA:Artifact):Promise<Artifact> {
  try { return await runFinalSync(d,backupA); } catch { throw Error("delivery-held"); }
}
async function runFinalSync(d:Driver,backupA:Artifact):Promise<Artifact> {
  const p=ports(), c=await context(p,d), machines=c.sites.map(s => s.machine), peers=machines.filter(m => m!==c.hub);
  hold(equal(backupA,c.backupA));
  await freshAll(p,d,machines);
  const firstCohort=await cohort(p,d,c);
  const provisions:Pin[]=[];
  for (const machine of machines) {
    await d.check();
    const pin=await p.provision(d,machine);
    hold(pin.machine===machine && /^observe-[a-f0-9]{32}$/.test(pin.ref.from.slot));
    hold(equal(decode(await readPin(p,d,pin)),{version:1,machine,clear:true}));
    provisions.push(pin);
  }
  let result:Artifact, cleanupExit:Pin|undefined;
  await d.check(); hold(await p.prior(d)==="unpublished");
  await d.check();
  const secondCohort=await cohort(p,d,c);
  hold(firstCohort.config===secondCohort.config && !equal(firstCohort.pin.ref.from,secondCohort.pin.ref.from));
  await d.check();
  // A lost reply is not permission to close a still-running handler.
  try { result=await d.effect(c.hub,"db:sync",backupA,0); }
  finally { hold(await p.settle(d)==="gone"); await p.close(d); cleanupExit=await exited(p,d,c); await freshAll(p,d,machines); }
  const raw=await d.read(c.hub,result); checkedBytes(result,raw);
  const sync=await p.pin(d,c.hub,result);
  hold(sync.machine===c.hub && equal(sync.ref.artifact,result));
  hold((await readPin(p,d,sync)).equals(raw));
  const windows=parseWindows(decode(raw),peers);
  const samples:[Pin[],Pin[]]=[[],[]];
  for (let pass=0;pass<2;pass++) for (const site of c.sites) {
    await freshAll(p,d,machines); await d.check();
    const produced=await d.effect(site.machine,"db:streams",site.inventory.ref.artifact,pass);
    const pin=await p.pin(d,site.machine,produced);
    hold(pin.machine===site.machine && equal(pin.ref.artifact,produced));
    samples[pass].push(pin);
  }
  const verified=await verify(peers,windows,samples,d,c);
  hold(cleanupExit);
  const exits=[cleanupExit,verified.before,verified.after];
  hold(unique(exits.map(ref => `${ref.machine}:${ref.ref.from.run}:${ref.ref.from.action}:${ref.ref.from.slot}`)));
  const proof:DeliveryProof={version:1,context:c,cohortChecks:[firstCohort.pin,secondCohort.pin],provisions,sync,windows,samples,status:verified.status,exits};
  await d.check();
  const resultProof=await p.publish(d,proof), expected=Buffer.from(canonicalJson(proof));
  hold(resultProof.name==="delivery.json");
  const published=await d.read(c.hub,resultProof); checkedBytes(resultProof,published); hold(published.equals(expected));
  await exited(p,d,c); await freshAll(p,d,machines); await d.check();
  return resultProof;
}
export async function verifyDelivery(peers:readonly MachineId[],windows:readonly SyncRow[],samples:readonly [readonly Pin[],readonly Pin[]],d:Driver):Promise<void> {
  try { await verify(peers,windows,samples,d); } catch { throw Error("delivery-held"); }
}
async function verify(peers:readonly MachineId[],windows:readonly SyncRow[],samples:readonly [readonly Pin[],readonly Pin[]],d:Driver,expected?:DeliveryContext):Promise<{before:Pin;after:Pin;status:Pin}> {
  const p=ports(), c=await context(p,d), machines=c.sites.map(s => s.machine);
  if (expected) hold(equal(c,expected));
  hold(sameSet(peers,machines.filter(m => m!==c.hub)));
  const checked=parseWindows(windows,peers), recorded=parseWindows(await p.syncRows(d),peers);
  hold(equal(checked,recorded));
  const before=await exited(p,d,c); await freshAll(p,d,machines);
  const status=await p.statuses(d,checked);
  hold(status.ref.machine===c.hub && /^observe-[a-f0-9]{32}$/.test(status.ref.ref.from.slot));
  hold(equal(decode(await readPin(p,d,status.ref)),status.rows));
  checkStatuses(c,checked,status.rows,p.now());
  hold(Array.isArray(samples) && samples.length===2);
  const readings:Map<string,StreamSample>[]=[];
  const refs=new Set<string>();
  for (const group of samples) {
    hold(Array.isArray(group) && sameSet(group.map(pin => pin.machine),machines));
    const values=new Map<string,StreamSample>();
    for (const pin of group) {
      const origin=`${pin.machine}:${pin.ref.from.run}:${pin.ref.from.action}:${pin.ref.from.slot}`;
      hold(!refs.has(origin)); refs.add(origin);
      const sample=parseSample(decode(await readPin(p,d,pin)));
      const site=c.sites.find(s => s.machine===pin.machine)!;
      hold(sample.machine===pin.machine && sample.inventory===site.inventoryDigest && sample.capturedAt>=Math.max(...checked.map(w => w.finishedAt)) &&
        sample.capturedAt<=p.now() && p.now()-sample.capturedAt<=site.ageLimitMs);
      values.set(pin.machine,sample);
    }
    readings.push(values);
  }
  const first=readings[0],second=readings[1];
  const latestFirst=Math.max(...[...first.values()].map(s => s.capturedAt));
  for (const machine of machines) {
    const a=first.get(machine)!,b=second.get(machine)!;
    hold(b.capturedAt>latestFirst && equal(a.stores,b.stores) && equal(a.unassigned,b.unassigned));
  }
  for (const peer of peers) {
    const site=c.sites.find(s => s.machine===peer)!;
    for (const reading of readings) {
      const a=reading.get(c.hub)!,b=reading.get(peer)!;
      const sources=new Map(a.stores.map(store => [store.key,store])), targets=new Map(b.stores.map(store => [store.key,store]));
      const common=[...sources.keys()].filter(key => targets.has(key));
      hold(sameSet(common,site.common));
      for (const key of site.common) {
        const source=sources.get(key)!, target=targets.get(key)!;
        // A missing cursor is not evidence of a zero head.
        const received=target.cursors.find(x => x.sender===c.hub && x.stream===source.stream);
        const returned=source.cursors.find(x => x.sender===peer && x.stream===target.stream);
        hold(received && received.through===source.head && returned && returned.through===target.head);
      }
    }
  }
  const after=await exited(p,d,c); await freshAll(p,d,machines); await d.check();
  return {before,after,status:status.ref};
}
export async function observeStreams(site:Site,inventory:Inventory,at:At):Promise<Artifact> {
  try { return await readStreams(site,inventory,at); } catch { throw Error("delivery-held"); }
}
async function readStreams(site:Site,inventory:Inventory,at:At):Promise<Artifact> {
  hold(at.slot==="act" || /^observe-[a-f0-9]{32}$/.test(at.slot));
  const p=ports(); checkCold(await p.cold(site,at));
  inventory=parseInventory(inventory,site.machine);
  const stores:StreamSample["stores"][number][]=[],unassigned:string[]=[];
  for (const file of inventory.stores) {
    hold(text(file) && isAbsolute(file) && resolve(file)===file);
    const image=databaseBytes(file,256*1024*1024);
    hold(image.length>=100 && image.subarray(0,16).toString("binary")==="SQLite format 3\0");
    if (image[18]===2 && image[19]===2) { image[18]=1; image[19]=1; }
    else hold(image[18]===1 && image[19]===1);
    const db=openSqliteRaw(image,{readonly:true});
    try {
      const tables=db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('roam_meta','roam_changes','roam_cursors')").all() as {name:string}[];
      if (!tables.length) {unassigned.push(file);continue;}
      hold(tables.length===3);
      const meta=db.prepare("SELECT machine_id AS machine,stream_id AS stream,store_key AS key FROM roam_meta WHERE id=1").get() as {machine:string;stream:string;key:string|null}|undefined;
      hold(meta && meta.machine===site.machine && isRoamUuid(meta.stream));
      if (meta.key===null) {unassigned.push(file);continue;}
      storeScope(meta.key);
      const head=db.prepare("SELECT coalesce(max(seq),0) AS head FROM roam_changes").get() as {head:number}; hold(natural(head.head));
      const cursors=db.prepare("SELECT peer_machine AS sender,peer_stream AS stream,last_seq AS through FROM roam_cursors ORDER BY peer_machine,peer_stream LIMIT 20001").all() as {sender:string;stream:string;through:number}[];
      hold(cursors.length<=20000);
      stores.push({key:meta.key,stream:meta.stream,head:head.head,cursors});
    } finally { db.close(); }
  }
  const sample=parseSample({version:1,machine:site.machine,inventory:inventory.digest,capturedAt:p.now(),stores,unassigned});
  checkCold(await p.cold(site,at));
  const data=Buffer.from(canonicalJson(sample)); hold(data.length<=64*1024*1024);
  const file=artifactPath(site,at.run,at.action,at.slot,"streams.json"), fd=openSync(file,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
  try { let offset=0; while (offset<data.length) {const n=writeSync(fd,data,offset,data.length-offset);hold(n>0);offset+=n;} fsyncSync(fd); } finally {closeSync(fd);}
  const dir=openSync(dirname(file),constants.O_RDONLY); try {fsyncSync(dir);} finally {closeSync(dir);}
  const artifact={name:"streams.json",sha256:sha(data),bytes:data.length}; checkedBytes(artifact,readFileSync(artifactPath(site,at.run,at.action,at.slot,artifact.name)));
  return artifact;
}
