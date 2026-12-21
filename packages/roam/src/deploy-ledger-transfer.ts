import type { Pin } from './deploy-migration';
export type { Pin } from './deploy-migration';
import { createHash } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { MachineId } from "@spider/db-core/roam/types";
import type { InhibitionJournal } from "./deploy-inhibit";
import type { DeployRoute } from "./deploy-route-types";
import { artifactPath, canonicalJson, strictFleetJson, type Artifact, type Site } from "./deploy-wire";
import type { Digest } from "./fleet-record";
import type { MigrationRequest } from "./deploy-ledger-driver";
import { privateBytes, privateDirectory } from "./fleet-observe";

export type TransferPorts = {
  hub:Site;
  sites:ReadonlyMap<MachineId,Site>;
  route(machine:MachineId):Pick<DeployRoute,"transfer">;
  /** Authenticate the original producer and current route, scope and reservation. */
  authorize(source:Pin,to:MachineId):Promise<void>;
  /** Atomically reserve unused actions with the intent, or return the saved result. */
  intent(source:Pin,to:MachineId):Promise<{kind:"new";stageAction:Digest;targetAction:Digest}|{kind:"pending"}|{kind:"complete";stageAction:Digest;targetAction:Digest;result:Pin}>;
  /** Journal and reserve a fresh hub action for this readback. */
  readbackAction(source:Pin,to:MachineId):Promise<Digest>;
  commit(source:Pin,to:MachineId,result:Pin):Promise<void>;
};

export type IndexPorts = {
  readInputs<T>(site:Site,q:MigrationRequest,parse:(value:unknown)=>T):T;
  authorize(pin:Pin):Promise<void>;
};
const record = (value:unknown):value is Record<string,unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const exact = (value:unknown,keys:readonly string[]):value is Record<string,unknown> => record(value) && Object.keys(value).length === keys.length && keys.every(k=>Object.hasOwn(value,k));
function parseReference(value:unknown):InhibitionJournal {
  if (!exact(value,["artifact","from"]) || !exact(value.artifact,["name","sha256","bytes"]) || !exact(value.from,["run","action","slot"]) ||
      typeof value.artifact.name !== "string" || typeof value.artifact.sha256 !== "string" || typeof value.artifact.bytes !== "number" ||
      typeof value.from.run !== "string" || typeof value.from.action !== "string" || typeof value.from.slot !== "string") throw Error("index-invalid");
  return {artifact:{name:value.artifact.name,sha256:value.artifact.sha256,bytes:value.artifact.bytes},from:{run:value.from.run,action:value.from.action,slot:value.from.slot}};
}
/** The input document contains only a small index; large files are authenticated separately. */
export async function inspectEvidenceIndex(site:Site,q:MigrationRequest,p:IndexPorts,limits:{entries:number;partBytes:number;totalBytes:number},expectedKind:string):Promise<readonly Pin[]> {
  site=structuredClone(site); q=structuredClone(q); limits={...limits};
  if (q.target !== site.machine || (q.role !== "act" && q.role !== "observe") || !digest(q.inputsSha256) ||
      typeof expectedKind !== "string" || !/^[a-z0-9:-]{1,32}$/.test(expectedKind)) throw Error("evidence-origin");
  if (!Number.isSafeInteger(limits.entries) || limits.entries < 1 || limits.entries > 4096 ||
      !Number.isSafeInteger(limits.partBytes) || limits.partBytes < 0 || limits.partBytes > MAX_EVIDENCE ||
      !Number.isSafeInteger(limits.totalBytes) || limits.totalBytes < 0 || limits.totalBytes > MAX_EVIDENCE) throw Error("index-limit");
  const reference=p.readInputs(structuredClone(site),structuredClone(q),value=>{
    if (!exact(value,["version","kind","index"]) || value.version !== 1 || value.kind !== expectedKind) throw Error("index-invalid");
    return parseReference(value.index);
  });
  const index:Pin={machine:site.machine,ref:reference};
  if (reference.from.run !== q.run) throw Error("evidence-origin");
  await p.authorize(structuredClone(index));
  const path=await materializeEvidence(site,index,1024*1024);
  const bytes=privateBytes(path,1024*1024);
  if (bytes.length !== reference.artifact.bytes || createHash("sha256").update(bytes).digest("hex") !== reference.artifact.sha256) throw Error("evidence-mismatch");
  const raw=strictFleetJson(bytes);
  if (!exact(raw,["version","entries"]) || raw.version !== 1 || !Array.isArray(raw.entries) || raw.entries.length > limits.entries ||
      !bytes.equals(Buffer.from(canonicalJson(raw)))) throw Error("index-invalid");
  let total=0;
  const seen=new Set<string>(), pins:Pin[]=[];
  for (const row of raw.entries) {
    if (!exact(row,["machine","ref"]) || row.machine !== site.machine) throw Error("evidence-origin");
    const pin:Pin={machine:site.machine,ref:parseReference(row.ref)};
    if (pin.ref.from.run !== q.run) throw Error("evidence-origin");
    validatePin(site,pin,limits.partBytes);
    total+=pin.ref.artifact.bytes;
    const key=canonicalJson([pin.machine,pin.ref.from,pin.ref.artifact.name]);
    if (!Number.isSafeInteger(total) || total > limits.totalBytes || seen.has(key)) throw Error("index-limit");
    seen.add(key); pins.push(pin);
  }
  for (const pin of pins) {
    await p.authorize(structuredClone(pin));
    await materializeEvidence(site,pin,limits.partBytes);
  }
  return pins;
}

const MAX_EVIDENCE = 256 * 1024 * 1024;
const CHUNK = 4 * 1024 * 1024;
const digest = (v:string) => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
const sameArtifact = (a:Artifact,b:Artifact) => a.name === b.name && a.sha256 === b.sha256 && a.bytes === b.bytes;
function checkedLimit(ref:Artifact,limit:number) {
  if (!Number.isSafeInteger(limit) || limit < 0 || limit > MAX_EVIDENCE || !exact(ref,["name","sha256","bytes"]) ||
      typeof ref.name !== "string" || !digest(ref.sha256) || !Number.isSafeInteger(ref.bytes) || ref.bytes < 0 || ref.bytes > limit) throw Error("evidence-limit");
}
function siteFor(ports:TransferPorts,machine:MachineId):Site {
  const site=ports.sites.get(machine);
  if (!site || site.machine !== machine || (machine === ports.hub.machine ? site.role !== "hub" || ports.hub.role !== "hub" ||
      site.root !== ports.hub.root || site.runDir !== ports.hub.runDir || site.runDir !== join(site.root,"roam","deploy","runs") : site.role !== "box")) throw Error("evidence-site");
  return site;
}
export function requireEvidencePin(machine:MachineId,pin:Pin,limit:number):void {
  if (!exact(pin,["machine","ref"]) || pin.machine !== machine || !exact(pin.ref,["artifact","from"]) ||
      !exact(pin.ref.from,["run","action","slot"])) throw Error("evidence-origin");
  const {artifact,from}=pin.ref;
  checkedLimit(artifact,limit);
  if (!/^[a-z0-9-]{1,32}(\.[a-z0-9]{1,8})?$/.test(artifact.name) ||
      !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(from.run) || !digest(from.action) ||
      !(from.slot === "in" || (from.slot === "inputs" && artifact.name === "inputs.json") || from.slot === "act" || /^observe-[a-f0-9]{32}$/.test(from.slot))) throw Error("evidence-origin");
}
function validatePin(site:Site,pin:Pin,limit:number):string {
  requireEvidencePin(site.machine,pin,limit);
  return artifactPath(site,pin.ref.from.run,pin.ref.from.action,pin.ref.from.slot,pin.ref.artifact.name);
}
function stable(a:Stats,b:Stats) {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs &&
    a.mode === b.mode && a.nlink === b.nlink && a.uid === b.uid;
}

/** Hash the same open file whose identity is checked before and after reading. */
export async function materializeEvidence(site:Site,pin:Pin,limit:number):Promise<string> {
  site=structuredClone(site); pin=structuredClone(pin);
  if (site.runDir !== join(site.root,"roam","deploy","runs")) throw Error("evidence-site");
  const file=validatePin(site,pin,limit), ref=pin.ref.artifact;
  const fd=await open(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try {
    const before=await fd.stat();
    if (!before.isFile() || before.nlink !== 1 || (before.mode & 0o7777) !== 0o600 || before.size !== ref.bytes ||
        typeof process.getuid === "function" && before.uid !== process.getuid() || await realpath(file) !== file) throw Error("evidence-identity");
    const hash=createHash("sha256"), buffer=Buffer.allocUnsafe(Math.min(CHUNK,Math.max(1,ref.bytes)));
    let offset=0;
    while (offset < ref.bytes) {
      const {bytesRead}=await fd.read(buffer,0,Math.min(buffer.length,ref.bytes-offset),offset);
      if (!bytesRead) throw Error("evidence-short");
      hash.update(buffer.subarray(0,bytesRead)); offset+=bytesRead;
    }
    const end=await fd.stat(), named=await lstat(file);
    if (hash.digest("hex") !== ref.sha256 || !stable(before,end) || !stable(end,named) ||
        validatePin(site,pin,limit) !== file || await realpath(file) !== file) throw Error("evidence-mismatch");
    return file;
  } finally { await fd.close(); }
}

async function reserveHub(site:Site,run:string,action:string,name:string):Promise<string> {
  const file=artifactPath(site,run,action,"in",name), dir=dirname(file);
  privateDirectory(dirname(dir),true);
  privateDirectory(dir,true);
  return file;
}
async function copyLocal(source:string,destination:string,ref:Artifact):Promise<void> {
  const input=await open(source,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try {
    const before=await input.stat();
    const output=await open(destination,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
    try {
      const hash=createHash("sha256"), chunk=Buffer.allocUnsafe(Math.min(CHUNK,Math.max(1,ref.bytes)));
      let offset=0;
      while (offset < ref.bytes) {
        const {bytesRead}=await input.read(chunk,0,Math.min(chunk.length,ref.bytes-offset),offset);
        if (!bytesRead) throw Error("evidence-short");
        hash.update(chunk.subarray(0,bytesRead));
        let written=0;
        while (written < bytesRead) {
          const part=await output.write(chunk,written,bytesRead-written,offset+written);
          if (!part.bytesWritten) throw Error("evidence-short");
          written+=part.bytesWritten;
        }
        offset+=bytesRead;
      }
      if (hash.digest("hex") !== ref.sha256 || !stable(before,await input.stat()) || !stable(before,await lstat(source))) throw Error("evidence-mismatch");
      await output.sync();
    } finally { await output.close(); }
  } finally { await input.close(); }
  const dir=await open(dirname(destination),constants.O_RDONLY|constants.O_NOFOLLOW);
  try { await dir.sync(); } finally { await dir.close(); }
}

/** A failed or interrupted copy leaves its reserved slots occupied. */
export function createEvidenceTransfer(ports:TransferPorts):(source:Pin,to:MachineId)=>Promise<Pin> {
  return async (input,to) => {
    const source=structuredClone(input), sourceSite=structuredClone(siteFor(ports,source.machine)), target=structuredClone(siteFor(ports,to)), hub=structuredClone(siteFor(ports,ports.hub.machine));
    const ref=source.ref.artifact, from=source.ref.from;
    requireEvidencePin(sourceSite.machine,source,MAX_EVIDENCE);
    if (source.machine === to) throw Error("evidence-origin");
    await ports.authorize(structuredClone(source),to);
    const reservation=structuredClone(await ports.intent(structuredClone(source),to));
    let result:Pin;
    if (reservation.kind === "pending") throw Error("transfer-pending");
    if (reservation.kind === "complete") {
      const {stageAction,targetAction}=reservation;
      if (!digest(stageAction) || !digest(targetAction) || stageAction === targetAction || stageAction === from.action || targetAction === from.action) throw Error("transfer-action");
      result=structuredClone(reservation.result);
      if (result.ref.from.action !== (to === hub.machine ? stageAction : targetAction)) throw Error("transfer-result");
    } else if (reservation.kind === "new") {
      const {stageAction,targetAction}=reservation;
      if (!digest(stageAction) || !digest(targetAction) || stageAction === targetAction || stageAction === from.action || targetAction === from.action) throw Error("transfer-action");
      const local=await reserveHub(hub,from.run,stageAction,ref.name);
      await ports.authorize(structuredClone(source),to);
      if (source.machine === hub.machine) {
        const inputFile=await materializeEvidence(sourceSite,source,MAX_EVIDENCE);
        await copyLocal(inputFile,local,ref);
        await materializeEvidence(sourceSite,source,MAX_EVIDENCE);
      } else {
        await ports.route(source.machine).transfer("get",from.run,from.action,from.slot,structuredClone(ref),local,MAX_EVIDENCE);
      }
      const stage:Pin={machine:hub.machine,ref:{artifact:ref,from:{run:from.run,action:stageAction,slot:"in"}}};
      await materializeEvidence(hub,stage,MAX_EVIDENCE);
      if (to === hub.machine) result=stage;
      else {
        await ports.authorize(structuredClone(source),to);
        await ports.route(to).transfer("put",from.run,targetAction,"in",structuredClone(ref),local,MAX_EVIDENCE);
        result={machine:to,ref:{artifact:ref,from:{run:from.run,action:targetAction,slot:"in"}}};
      }
    } else throw Error("transfer-state");
    if (result.machine !== to || result.ref.from.run !== from.run || result.ref.from.slot !== "in" ||
        result.ref.from.action === from.action || !sameArtifact(result.ref.artifact,ref)) throw Error("transfer-result");
    requireEvidencePin(target.machine,result,MAX_EVIDENCE);
    await ports.authorize(structuredClone(source),to);
    if (to === hub.machine) await materializeEvidence(hub,result,MAX_EVIDENCE);
    else {
      const action=await ports.readbackAction(structuredClone(source),to);
      if (!digest(action) || action === from.action || action === result.ref.from.action) throw Error("transfer-action");
      const file=await reserveHub(hub,from.run,action,ref.name);
      await ports.route(to).transfer("get",from.run,result.ref.from.action,"in",structuredClone(ref),file,MAX_EVIDENCE);
      await materializeEvidence(hub,{machine:hub.machine,ref:{artifact:ref,from:{run:from.run,action,slot:"in"}}},MAX_EVIDENCE);
    }
    await ports.authorize(structuredClone(source),to);
    if (reservation.kind === "new") await ports.commit(structuredClone(source),to,structuredClone(result));
    return result;
  };
}
