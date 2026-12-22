import {streamDigests,type StreamDigests} from './deploy-v14-streams';
import {validHelpers} from './deploy-sync-helpers';
import type { At, Pin, Ref, Cut, Driver, Cold } from './deploy-migration';
export type { At, Pin, Cut, Driver } from './deploy-migration';
import { checkRetiredInventory, type Inventory } from './deploy-ledger-sources';
export type { Inventory } from './deploy-ledger-sources';
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { closeSync, constants, fsyncSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { checkDelivery, evidenceDigest, originalChanges, type DeliveryHistory } from "@spider/db-core/roam/upgrade-evidence";
import { isRoamUuid, storeScope } from "@spider/db-core/roam/codec";
import type { MachineId } from "@spider/db-core/roam/types";
import { databaseBytes, parseSourceList } from "./ledger-upgrade-inventory";
import type { Digest } from "./fleet-record";
import { artifactPath, canonicalJson, strictFleetJson, type Artifact, type Site } from "./deploy-wire";
import { requireMigrationRestarters, type RestarterCheck } from "./deploy-inhibit";
import { requireMigrationQuiet, type CensusResult } from "./deploy-roster";

export type SyncRow = {machine:string;startedAt:number;finishedAt:number;code:number;reason:string};
export type StreamSample = {version:1;machine:MachineId;inventory:Digest;capturedAt:number;unassigned:readonly string[];stores:readonly {digests:StreamDigests;key:string;stream:string;head:number;changes:Record<string,unknown>[];receipts:Record<string,unknown>[];cursors:readonly {sender:MachineId;stream:string;through:number}[]}[]};
export type DeliverySite = {machine:MachineId;core:string;old:Digest;inventory:Pin;inventoryDigest:Digest;backup:Pin;backupObservation:Pin;ageLimitMs:number;common:readonly string[]};
export type StatusWindow = SyncRow & Pick<DeliverySite,'common'>;
export type DeliveryContext = {hub:MachineId;scope:Digest;backupA:Ref;sites:readonly DeliverySite[];configured:readonly {machine:MachineId;core:string}[];pending:{map:number;launch:number;operation:number;move:number};grant:{helper:Digest;peers:readonly MachineId[];exclusive:boolean}};
export type ExitProof = {drained:boolean;revoked:boolean;hubGone:boolean;peersGone:readonly MachineId[]};
export type SyncStatus = {machine:MachineId;connected:boolean;lastSyncAt:number;observedAt:number;backlog:number|null};
type Side=StreamDigests & {machine:MachineId;stream:string;head:number;originalsSha256:string};
export type DeliveryVerdict={peer:MachineId;cutSha256:string;delivered:true;stores:{key:string;hub:Side;peer:Side;gaps:ReturnType<typeof checkDelivery>}[]};
export type DeliveryProof = {version:1;verdicts:DeliveryVerdict[];context:DeliveryContext;cohortChecks:readonly Pin[];provisions:readonly Pin[];sync:Pin;windows:readonly SyncRow[];samples:readonly [readonly Pin[],readonly Pin[]];status:Pin;exits:readonly Pin[]};
export type DeliveryPorts = {
  context(d:Driver):Promise<DeliveryContext>;
  cohort(d:Driver):Promise<Pin>;
  provision(d:Driver,machine:MachineId):Promise<Pin>;
  fresh(d:Driver,machine:MachineId):Promise<{census:CensusResult;restarters:RestarterCheck}>;
  cold(site:Site,at:At):Promise<{census:CensusResult;restarters:RestarterCheck}>;
  readPin(d:Driver,pin:Pin):Promise<Buffer>;
  statuses(d:Driver,windows:readonly SyncRow[]):Promise<{rows:readonly SyncStatus[];ref:Pin}>;
  syncRows(d:Driver):Promise<readonly SyncRow[]>;
  prior(d:Driver):Promise<"unpublished"|"existing"|"unknown">;
  settle(d:Driver):Promise<"gone"|"in-flight"|"unknown">;
  close(d:Driver):Promise<void>;
  gone(d:Driver,cohort:readonly MachineId[]):Promise<{proof:ExitProof;ref:Pin}>;
  publish(d:Driver,proof:DeliveryProof):Promise<Ref>;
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
function parseInventory(value:unknown,machine:MachineId,run:string):Inventory {
  hold((shape(value,"sources stores state replyBytes digest") || shape(value,"sources stores state replyBytes digest retired")) && Array.isArray(value.stores) && value.stores.length>0 && value.stores.length<=20000 &&
    value.stores.every(x => text(x) && isAbsolute(x) && resolve(x)===x) && unique(value.stores) && Array.isArray(value.state) &&
    value.state.every(x => text(x) && isAbsolute(x) && resolve(x)===x) && unique(value.state) && natural(value.replyBytes) && value.replyBytes>0 && digest(value.digest));
  const sources=parseSourceList(value.sources);
  hold(sources.machine===machine && equal(sources,value.sources));
  const body={sources,stores:value.stores as string[],state:value.state as string[],replyBytes:value.replyBytes,
    ...(Object.hasOwn(value,"retired")?{retired:value.retired as NonNullable<Inventory["retired"]>}:{})};
  hold(value.digest===sha(canonicalJson(body)));
  const result={...body,digest:value.digest};
  checkRetiredInventory(result,run);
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
    sameSet(c.grant.peers,peers.map(s => s.machine)) && c.grant.exclusive===true && validHelpers(d.cut.helper,d.sites) && c.grant.helper===d.cut.helper[c.hub]?.sha256 && digest(c.grant.helper));
  hold(c.pending.map===0 && c.pending.launch===0 && c.pending.operation===0 && c.pending.move===0);
  validArtifact(c.backupA.artifact); checkedBytes(c.backupA.artifact,await d.read(c.hub,c.backupA));
  for (const s of c.sites) {
    hold(hasShape(s,"machine core old inventory inventoryDigest backup backupObservation ageLimitMs common") && isRoamUuid(s.machine) && text(s.core) && /^[A-Za-z0-9_-]{1,64}$/.test(s.core) && digest(s.old) && s.old===d.cut.old[s.machine] && digest(s.inventoryDigest) &&
      natural(s.ageLimitMs) && s.ageLimitMs>0 && s.backup.machine===s.machine && isArray(s.common) && unique(s.common));
    hold(s.inventory.machine===s.machine);
    const inventory=parseInventory(decode(await readPin(p,d,s.inventory)),s.machine,d.run.spec.run);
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
function history(machine:string,store:StreamSample["stores"][number]):DeliveryHistory {
  return {machine,stream:store.stream,storeKey:store.key,scope:storeScope(store.key),head:store.head,tables:{
    roam_changes:{rows:store.changes},roam_receipts:{rows:store.receipts},
    roam_cursors:{rows:store.cursors.map(c=>({peer_machine:c.sender,peer_stream:c.stream,last_seq:c.through}))},
  }};
}
function parseSample(value:unknown):StreamSample {
  hold(shape(value,"version machine inventory capturedAt unassigned stores") && value.version===1 && isRoamUuid(value.machine) &&
    digest(value.inventory) && natural(value.capturedAt) && Array.isArray(value.unassigned) && value.unassigned.every(x => text(x) && isAbsolute(x) && resolve(x)===x) &&
    unique(value.unassigned) && value.unassigned.length<=20000 && Array.isArray(value.stores) && value.stores.length<=20000);
  const stores:StreamSample["stores"][number][]=[];
  for (const raw of value.stores) {
    hold(shape(raw,"key stream head cursors changes receipts digests") && text(raw.key) && isRoamUuid(raw.stream) && natural(raw.head) && Array.isArray(raw.cursors) && raw.cursors.length<=20000);
    hold(Array.isArray(raw.changes) && raw.changes.length===raw.head && raw.changes.every(record) &&
      Array.isArray(raw.receipts) && raw.receipts.every(record));
    const cursors:StreamSample["stores"][number]["cursors"][number][]=[];
    for (const cursor of raw.cursors) {
      hold(shape(cursor,"sender stream through") && isRoamUuid(cursor.sender) && isRoamUuid(cursor.stream) && natural(cursor.through));
      cursors.push({sender:cursor.sender,stream:cursor.stream,through:cursor.through});
    }
    hold(unique(cursors.map(x => `${x.sender}:${x.stream}`)));
    const store={key:raw.key,stream:raw.stream,head:raw.head,changes:raw.changes,receipts:raw.receipts,
      cursors:cursors.sort((a,b)=>order(`${a.sender}:${a.stream}`,`${b.sender}:${b.stream}`))};
    const digests=streamDigests(value.machine,store);
    hold(equal(raw.digests,digests));
    stores.push({...store,digests});
  }
  hold(unique(stores.map(s => s.key)));
  for (const store of stores) originalChanges(history(value.machine,store));
  return {version:1,machine:value.machine,inventory:value.inventory,capturedAt:value.capturedAt,unassigned:[...value.unassigned].sort(order),stores:stores.sort((a,b) => order(a.key,b.key))};
}
function checkStatuses(c:DeliveryContext,windows:readonly SyncRow[],statuses:readonly SyncStatus[],now:number):void {
  hold(natural(now) && Array.isArray(statuses) && sameSet(statuses.map(s => s.machine),windows.map(w => w.machine)));
  for (const row of windows) {
    const status=statuses.find(s => s.machine===row.machine)!, site=c.sites.find(s => s.machine===row.machine)!;
    hold(shape(status,"machine connected lastSyncAt observedAt backlog") && status.connected===true && natural(status.lastSyncAt) && status.lastSyncAt>=row.startedAt && status.lastSyncAt<=row.finishedAt &&
      natural(status.observedAt) && status.observedAt>=Math.max(...windows.map(w => w.finishedAt)) && status.observedAt<=now && now-status.observedAt<=site.ageLimitMs && status.backlog===0);
  }
}
export async function finalSync(d:Driver,backupA:Ref):Promise<Ref> {
  try { return await runFinalSync(d,backupA); } catch { throw Error("delivery-held"); }
}
async function runFinalSync(d:Driver,backupA:Ref):Promise<Ref> {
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
  let result:Ref, cleanupExit:Pin|undefined;
  await d.check(); hold(await p.prior(d)==="unpublished");
  await d.check();
  const secondCohort=await cohort(p,d,c);
  hold(firstCohort.config===secondCohort.config && !equal(firstCohort.pin.ref.from,secondCohort.pin.ref.from));
  await d.check();
  // A lost reply is not permission to close a still-running handler.
  try { result=await d.effect(c.hub,"db:sync",backupA,0); }
  finally { hold(await p.settle(d)==="gone"); await p.close(d); cleanupExit=await exited(p,d,c); await freshAll(p,d,machines); }
  const raw=await d.read(c.hub,result); checkedBytes(result.artifact,raw);
  const sync:Pin={machine:c.hub,ref:result};
  hold((await readPin(p,d,sync)).equals(raw));
  const windows=parseWindows(decode(raw),peers);
  const samples:[Pin[],Pin[]]=[[],[]];
  for (let pass=0;pass<2;pass++) for (const site of c.sites) {
    await freshAll(p,d,machines); await d.check();
    const produced=await d.effect(site.machine,"db:streams",site.inventory.ref,pass);
    const pin:Pin={machine:site.machine,ref:produced};
    samples[pass].push(pin);
  }
  const verified=await verify(peers,windows,samples,d,c);
  hold(cleanupExit);
  const exits=[cleanupExit,verified.before,verified.after];
  hold(unique(exits.map(ref => `${ref.machine}:${ref.ref.from.run}:${ref.ref.from.action}:${ref.ref.from.slot}`)));
  const proof:DeliveryProof={version:1,verdicts:verified.verdicts,context:c,cohortChecks:[firstCohort.pin,secondCohort.pin],provisions,sync,windows,samples,status:verified.status,exits};
  await d.check();
  const resultProof=await p.publish(d,proof), expected=Buffer.from(canonicalJson(proof));
  hold(resultProof.artifact.name==="delivery.json");
  const published=await d.read(c.hub,resultProof); checkedBytes(resultProof.artifact,published); hold(published.equals(expected));
  await exited(p,d,c); await freshAll(p,d,machines); await d.check();
  return resultProof;
}
export async function verifyDelivery(peers:readonly MachineId[],windows:readonly SyncRow[],samples:readonly [readonly Pin[],readonly Pin[]],d:Driver):Promise<void> {
  try { await verify(peers,windows,samples,d); } catch { throw Error("delivery-held"); }
}
async function verify(peers:readonly MachineId[],windows:readonly SyncRow[],samples:readonly [readonly Pin[],readonly Pin[]],d:Driver,expected?:DeliveryContext):Promise<{before:Pin;after:Pin;status:Pin;verdicts:DeliveryVerdict[]}> {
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
  const files=new Map<string,Set<string>>();
  for (const site of c.sites) {
    const inventory=parseInventory(decode(await readPin(p,d,site.inventory)),site.machine,d.run.spec.run);
    files.set(site.machine,new Set(inventory.stores));
  }
  const readings:Map<string,StreamSample>[]=[];
  const refs=new Set<string>();
  for (const group of samples) {
    hold(Array.isArray(group) && sameSet(group.map(pin => pin.machine),machines));
    const values=new Map<string,StreamSample>();
    for (const pin of group) {
      const origin=`${pin.machine}:${pin.ref.from.run}:${pin.ref.from.action}:${pin.ref.from.slot}`;
      hold(!refs.has(origin)); refs.add(origin);
      hold(pin.ref.from.slot==="act" && pin.ref.artifact.name==="streams.json");
      const sample=parseSample(decode(await readPin(p,d,pin)));
      const site=c.sites.find(s => s.machine===pin.machine)!;
      hold(sample.machine===pin.machine && sample.inventory===site.inventoryDigest && sample.capturedAt>=Math.max(...checked.map(w => w.finishedAt)) &&
        sample.capturedAt<=p.now() && p.now()-sample.capturedAt<=site.ageLimitMs);
      const listed=files.get(pin.machine)!;
      hold(sample.stores.length+sample.unassigned.length===listed.size && sample.unassigned.every(file=>listed.has(file)));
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
  const verdicts=deliveryVerdicts(d.cut,c,first);
  hold(equal(verdicts,deliveryVerdicts(d.cut,c,second)));
  const after=await exited(p,d,c); await freshAll(p,d,machines); await d.check();
  return {before,after,status:status.ref,verdicts};
}

/** Only empty bilateral gap sets can authorize the next inventory and backup B. */
function deliveryVerdicts(cut:Cut,c:DeliveryContext,reading:Map<string,StreamSample>):DeliveryVerdict[]{
  const cutSha256=sha(canonicalJson(cut));
  const sources=new Map(reading.get(c.hub)!.stores.map(store=>[store.key,store]));
  function side(machine:MachineId,store:StreamSample['stores'][number],rows:DeliveryHistory):Side {
    return {machine,stream:store.stream,head:store.head,...store.digests,originalsSha256:evidenceDigest(originalChanges(rows))};
  }
  return c.sites.filter(site=>site.machine!==c.hub).map(site=>{
    const peer=site.machine,targets=new Map(reading.get(peer)!.stores.map(store=>[store.key,store]));
    const common=[...sources.keys()].filter(key=>targets.has(key));
    hold(sameSet(common,site.common) && common.includes('global'));
    const stores=common.map(key=>{
      const source=sources.get(key)!,target=targets.get(key)!;
      const received=target.cursors.find(x=>x.sender===c.hub && x.stream===source.stream);
      const returned=source.cursors.find(x=>x.sender===peer && x.stream===target.stream);
      hold(received && received.through===source.head && returned && returned.through===target.head);
      const a=history(c.hub,source),b=history(peer,target),gaps=checkDelivery(a,b);
      hold(gaps.length===0);
      return {key,hub:side(c.hub,source,a),peer:side(peer,target,b),gaps};
    });
    return {peer,cutSha256,delivered:true,stores};
  });
}

/** Recompute from receipted bytes, not the producer's boolean. */
export function checkDeliveryVerdicts(cut:Cut,proof:DeliveryProof,samples:readonly Buffer[]):void {
  const reading=new Map<string,StreamSample>();
  for(const bytes of samples){
    const sample=parseSample(decode(bytes));
    hold(!reading.has(sample.machine) && sample.inventory===proof.context.sites.find(s=>s.machine===sample.machine)?.inventoryDigest);
    reading.set(sample.machine,sample);
  }
  hold(sameSet([...reading.keys()],Object.keys(cut.old)) && sameSet(proof.context.sites.map(s=>s.machine),Object.keys(cut.old)) &&
    equal(proof.verdicts,deliveryVerdicts(cut,proof.context,reading)));
}
async function privateCopies<T>(site:Site,inventory:Inventory,at:At,cold:Cold,read:(copies:readonly string[])=>T){
    hold(at.slot==='act' || /^observe-[a-f0-9]{32}$/.test(at.slot));
    checkCold(await cold(site,at));
    const dir=dirname(artifactPath(site,at.run,at.action,at.slot,"streams.json"));
    const temp=mkdtempSync(join(dir,".streams-"));
    try {
      // SQLite opens only private copies. The two independent jobs must agree.
      const copies=inventory.stores.map((file,index)=>{
        const copy=join(temp,`${index}.db`);
        writeFileSync(copy,databaseBytes(file,256*1024*1024),{flag:"wx",mode:0o600});
        return copy;
      });
      const value=read(copies);
      checkCold(await cold(site,at));
      return value;
    } finally { rmSync(temp,{recursive:true}); }
}
export async function observeStatuses(site:Site,inventory:Inventory,at:At,cold:Cold,windows:readonly SyncRow[],peers:readonly Pick<DeliverySite,'machine'|'common'>[],
  read:(copies:readonly string[],windows:readonly StatusWindow[])=>SyncStatus[]):Promise<SyncStatus[]>{
  const machines=peers.map(p=>p.machine),checked=parseWindows(windows,machines),input=parseInventory(inventory,site.machine,at.run);
  hold(site.role==='hub' && peers.length>0);
  const scoped=checked.map(w=>({...w,common:peers.find(p=>p.machine===w.machine)!.common}));
  const rows=await privateCopies(site,input,at,cold,files=>read(files,scoped));
  hold(sameSet(rows.map(r=>r.machine),machines));
  for(const w of checked){
    const row=rows.find(r=>r.machine===w.machine);
    hold(row && row.connected===true && natural(row.backlog) && natural(row.lastSyncAt) && row.lastSyncAt>=w.startedAt &&
      row.lastSyncAt<=w.finishedAt && natural(row.observedAt) && row.observedAt>=w.finishedAt && row.observedAt<=Date.now());
  }
  return rows;
}
export async function observeStreams(site:Site,inventory:Inventory,at:At,cold:Cold,
  read:(copies:readonly string[])=>unknown,now:()=>number=Date.now):Promise<Artifact> {
  try {
    inventory=parseInventory(inventory,site.machine,at.run);
    const rows=await privateCopies(site,inventory,at,cold,read);
    hold(Array.isArray(rows) && rows.length===inventory.stores.length);
    const sample=parseSample({version:1,machine:site.machine,inventory:inventory.digest,capturedAt:now(),
      stores:rows.filter(row=>row!==null),unassigned:inventory.stores.filter((_,i)=>rows[i]===null)});
    return saveSample(site,at,sample);
  } catch { throw Error('delivery-held'); }
}
function saveSample(site:Site,at:At,sample:StreamSample):Artifact {
  const data=Buffer.from(canonicalJson(sample)); hold(data.length<=64*1024*1024);
  const file=artifactPath(site,at.run,at.action,at.slot,"streams.json"), fd=openSync(file,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
  try { let offset=0; while (offset<data.length) {const n=writeSync(fd,data,offset,data.length-offset);hold(n>0);offset+=n;} fsyncSync(fd); } finally {closeSync(fd);}
  const dir=openSync(dirname(file),constants.O_RDONLY); try {fsyncSync(dir);} finally {closeSync(dir);}
  const artifact={name:"streams.json",sha256:sha(data),bytes:data.length}; checkedBytes(artifact,readFileSync(artifactPath(site,at.run,at.action,at.slot,artifact.name)));
  return artifact;
}
