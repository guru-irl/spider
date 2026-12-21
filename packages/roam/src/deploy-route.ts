import {childLaunch} from './deploy-hub-launch';
import { launchLocalTrial } from './deploy-job';
import { trialAction, trialArgv, trialLimit, deliveryLimit, parseTrialInput, parseTrialOutput, parseTrialRequest, trialNonce,
  type TrialInputs, type TrialOutputs, type TrialVerb, type TrialRequest } from './deploy-wire';
type TrialRead={kind:'trial';control:TrialRequest;stage:Stage};
import { stageSite } from "./deploy-hub-stage";
import { localBootId } from "@spider/herdr/sessions/id-lock";
import type { MachineId } from "@spider/db-core/roam/types";
import { isMachineId } from "./machine-id";
import { openDeployment, type OwnerDeployment } from "./deploy-compose";
import { recordIO } from "./fleet-record";
import { privateBytes, privateDirectory, publishEvidence } from "./fleet-observe";
import { launchLocalSnapshot } from "./deploy-job";
import { verifyLocalStage, verifyStage } from "./deploy-stage";
import { snapshotLimit, validSnapshots, verifySnapshotHold, verifySnapshotBytes, type SnapshotRef, type SnapshotMap, type SnapshotFacts } from "./deploy-snapshot";
import { artifactPath, canonicalJson, encodeSnapshot, parseSnapshot, snapshotAction, snapshotArgv, type SnapshotRequest } from "./deploy-wire";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { constants as fsConstants, lstatSync } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { dirname, posix } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { Peer } from "./contracts";
import { encodeRequest, jobArgv, jobExit, parseReceipt, parseRequest, strictFleetJson, type Artifact, type JobState, type Request, type Site, type Stage, type VerifyStage } from "./deploy-wire";
import type { Digest } from "./fleet-record";
import type { ProbeFileRoute } from "./preflight-transfer";
import { toolCheck, openStagingChannel, type StagingChannel, openDeployChannel, type DeployChannel, type TransportOptions } from "./transport";
import type { ExecResult } from "@spider/herdr/client/bytes";

export interface DeployRoute {
  runShort(peer:Peer,argv:readonly string[],stdin?:Buffer):Promise<ExecResult>;
  startJob(site:Site,q:Request,stage:Stage,verify:VerifyStage):Promise<JobState>;
  readReceipt(site:Site,q:Request,slot:string):Promise<JobState>;
  /** The spec and optional provider inputs each have an exclusive slot. */
  transfer(direction:"put"|"get",run:string,action:Digest,slot:string,ref:Artifact,file:string,limit:number):Promise<void>;
  probe():Promise<ProbeFileRoute>;
  confirmProbeAbsent(path:string):Promise<boolean>;
}

const publishing = new Set<string>();
const dispatchKey = (root:string,run:string,machine:string,action:string,slot:string) => JSON.stringify([root,run,machine,action,slot]);
const digest = (x:string) => /^[a-f0-9]{64}$/.test(x);
const absolute = (x:string) => typeof x === "string" && x.length > 1 && x.length <= 4096 && posix.isAbsolute(x) &&
  posix.normalize(x) === x && !/[\u0000-\u001f\u007f]/.test(x);
const success = (r:ExecResult) => r.exit === 0 && r.signal === null && !r.hcError;
async function checked(channel:Pick<DeployChannel,"runShort">,argv:readonly string[]):Promise<Buffer> {
  const result = await channel.runShort(argv);
  if (!success(result)) throw Error("route-unavailable");
  return result.stdout;
}
async function requireOwned(channel:Pick<DeployChannel,"runShort">,path:string,kind:"directory"|"file",bytes?:number,maximum?:number):Promise<string> {
  const text = (await checked(channel,["/usr/bin/stat","-c","%u:%f:%h:%s:%d:%i","--","/proc/self/.",path])).toString("utf8");
  const rows = text.trimEnd().split("\n"), parse = (row:string) => /^(\d+):([a-f0-9]+):(\d+):(\d+):(\d+):(\d+)$/.exec(row);
  const self = rows.length === 2 ? parse(rows[0]) : null, item = rows.length === 2 ? parse(rows[1]) : null;
  if (!self || !item || self[1] !== item[1]) throw Error("unsafe-path");
  const mode = Number.parseInt(item[2],16), type = mode & 0o170000;
  if (kind === "directory" ? type !== 0o040000 || (mode & 0o7777) !== 0o700 :
      type !== 0o100000 || (mode & 0o7777) !== 0o600 || item[3] !== "1" || !Number.isSafeInteger(Number(item[4])) ||
      (bytes !== undefined && Number(item[4]) !== bytes) || (maximum !== undefined && Number(item[4]) > maximum)) throw Error("unsafe-path");
  return [item[1],item[2],item[3],item[5],item[6]].join(":");
}
async function mkdir(channel:DeployChannel,path:string,exclusive:boolean):Promise<boolean> {
  const result = await channel.runShort(["/bin/mkdir","-m","700",path]);
  if (!success(result) && exclusive) throw Error("slot-exists");
  await requireOwned(channel,path,"directory");
  return success(result);
}
async function readOwned(channel:DeployChannel,path:string,maximum:number):Promise<Buffer|null> {
  const probe = await channel.runShort(["/usr/bin/stat","-c","%u:%f:%h:%s:%d:%i","--","/proc/self/.",path]);
  if (!success(probe)) {
    if (probe.exit !== 1 || probe.signal !== null || probe.hcError || await channel.read(path,maximum) !== null) throw Error("unsafe-path");
    return null;
  }
  const identity = await requireOwned(channel,path,"file",undefined,maximum);
  const first = await channel.read(path,maximum);
  if (first === null || await requireOwned(channel,path,"file",first.length) !== identity) throw Error("unsafe-path");
  const second = await channel.read(path,maximum);
  if (second === null || !first.equals(second) || await requireOwned(channel,path,"file",first.length) !== identity) throw Error("unsafe-path");
  return first;
}
async function nodePathIdentity(channel:Pick<DeployChannel,"runShort">,path:string,executable = true):Promise<string> {
  const components = path.slice(1).split("/"), paths = ["/"];
  let current = "";
  for (const component of components) { current += `/${component}`; paths.push(current); }
  const snapshot:string[] = [];
  for (let i=0;i<paths.length;i++) {
    const output = (await checked(channel,["/usr/bin/stat","-c","%u:%f:%h:%s:%d:%i","--","/proc/self/.",paths[i]])).toString("utf8");
    const rows = output.trimEnd().split("\n"), parse = (row:string) => /^(\d+):([a-f0-9]+):(\d+):(\d+):(\d+):(\d+)$/.exec(row);
    const self = rows.length === 2 ? parse(rows[0]) : null, item = rows.length === 2 ? parse(rows[1]) : null;
    if (!self || !item || (item[1] !== self[1] && item[1] !== "0")) throw Error("unsafe-node");
    const mode = Number.parseInt(item[2],16), type = mode & 0o170000, leaf = executable && i === paths.length-1;
    if ((mode & 0o022) !== 0 || (leaf ? type !== 0o100000 || (mode & 0o111) === 0 || item[3] !== "1" : type !== 0o040000)) throw Error("unsafe-node");
    snapshot.push(item.slice(1).join(":"));
  }
  return snapshot.join("|");
}
async function verifyHash(channel:Pick<DeployChannel,"runShort">,path:string,expected:string):Promise<void> {
  const out = await checked(channel,["/usr/bin/sha256sum","-z","--",path]);
  if (!out.equals(Buffer.from(`${expected}  ${path}\0`))) throw Error("digest-mismatch");
}
async function reserveSlot(channel:DeployChannel,site:Site,run:string,action:string,slot:string):Promise<{runDir:string;actionDir:string;slotDir:string;rootIdentity:string}> {
  if (!absolute(site.root) || site.runDir !== posix.join(site.root,"roam","deploy","runs")) throw Error("unsafe-path");
  const rootIdentity = await nodePathIdentity(channel,site.root,false);
  await requireOwned(channel,site.root,"directory");
  let dir = site.root;
  for (const component of site.runDir.slice(site.root.length+1).split("/")) {
    const parent = dir; dir = posix.join(dir,component);
    if (await mkdir(channel,dir,false)) await checked(channel,["/bin/sync",dir,parent]);
  }
  const runDir = posix.join(site.runDir,run), actionDir = posix.join(runDir,action), slotDir = posix.join(actionDir,slot);
  if (await mkdir(channel,runDir,false)) await checked(channel,["/bin/sync",runDir,site.runDir]);
  const newAction = await mkdir(channel,actionDir,false);
  await mkdir(channel,slotDir,true);
  if (!newAction) await checked(channel,["/bin/sync",actionDir,runDir]);
  if (await nodePathIdentity(channel,site.root,false) !== rootIdentity) throw Error("unsafe-path");
  return {runDir,actionDir,slotDir,rootIdentity};
}
async function publishRequest(channel:DeployChannel,site:Site,q:Pick<Request,"run"|"action">,slot:string,bytes:Buffer):Promise<string> {
  const {runDir,actionDir,slotDir,rootIdentity} = await reserveSlot(channel,site,q.run,q.action,slot);
  const file = posix.join(slotDir,"request.json");
  await channel.write(file,bytes);
  await checked(channel,["/bin/chmod","600",file]);
  await checked(channel,["/bin/sync",file,slotDir,actionDir,runDir,site.runDir]);
  const identity = await requireOwned(channel,file,"file",bytes.length);
  await verifyHash(channel,file,createHash("sha256").update(bytes).digest("hex"));
  if (await requireOwned(channel,file,"file",bytes.length) !== identity || await nodePathIdentity(channel,site.root,false) !== rootIdentity) throw Error("unsafe-path");
  return rootIdentity;
}

async function localParent(file:string):Promise<string> {
  if (!absolute(file)) throw Error("unsafe-path");
  const parent = dirname(file), stat = await lstat(parent);
  if (await realpath(parent) !== parent || !stat.isDirectory() || stat.isSymbolicLink() ||
      (stat.mode & 0o7777) !== 0o700 || typeof process.getuid === "function" && stat.uid !== process.getuid()) throw Error("unsafe-path");
  return parent;
}
async function syncLocalDirectory(dir:string):Promise<void> {
  const fd = await open(dir,fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  try { await fd.sync(); } finally { await fd.close(); }
}

export async function openDeployRoute(opts:TransportOptions,inputPeer:Peer,inputPin:{local:string;remote:string},
  inputOwner:{root:string;run:string;probeRun?:string}):Promise<DeployRoute> {
  const peer = Object.freeze({...inputPeer}), pin = Object.freeze({...inputPin}), owner = Object.freeze({...inputOwner});
  const channel = await openDeployChannel(opts,peer,pin,owner);
  const route:DeployRoute & {readReceipt(site:Site,q:SnapshotRequest|TrialRead,slot:string):Promise<JobState>} = {
    async runShort(target,argv,stdin) {
      if (!isDeepStrictEqual(target,peer) || stdin !== undefined ||
          !(toolCheck(argv) || argv[0] === "/usr/bin/stat" || argv[0] === "/usr/bin/sha256sum" || argv[0] === "/bin/dd" && argv[1]?.startsWith("if=")))
        throw Error("route-unavailable");
      return channel.runShort(argv);
    },
    async startJob(site,q,stage,verify) {
      let held:string|undefined;
      try {
        site = {...site}; stage = structuredClone(stage);
        if (site.role !== "box" || site.machine !== peer.machineId || site.root !== peer.globalRoot ||
            site.runDir !== posix.join(site.root,"roam","deploy","runs") || q.target !== site.machine ||
            q.run !== owner.run || stage.workerSha256 !== q.workerSha256 || !digest(stage.archiveSha256) ||
            !digest(stage.node.sha256) || !absolute(stage.node.path)) return {state:"unknown",reason:"stage-unverified"};
        const bytes = encodeRequest(q), request = parseRequest(bytes);
        const slot = request.role === "act" ? "act" : `observe-${request.nonce.replaceAll("-","")}`;
        const key = dispatchKey(owner.root,request.run,request.target,request.action,slot);
        if (publishing.has(key)) return {state:"unknown",reason:"pending"};
        publishing.add(key); held = key;
        const revoked = posix.join(owner.root,"roam","deploy","runs",request.run,`${request.action}.revoked`);
        if (lstatSync(revoked,{throwIfNoEntry:false})) return {state:"unknown",reason:"pending"};
        if (request.inputsSha256 !== null) {
          const dir = posix.join(site.runDir,request.run,request.action,"inputs"), file = posix.join(dir,"inputs.json");
          await requireOwned(channel,dir,"directory");
          const before = await requireOwned(channel,file,"file",undefined,1048576);
          await verifyHash(channel,file,request.inputsSha256);
          if (before !== await requireOwned(channel,file,"file",undefined,1048576)) throw Error("unsafe-path");
        }
        const rootIdentity = await publishRequest(channel,site,request,slot,bytes);
        const launch=request.step==='prepare' && request.parent!==request.run?childLaunch(owner.root,request):null;
        launch?.arm();
        if (!(await verify(route,peer,{...site},structuredClone(stage))).ok) return {state:"unknown",reason:"stage-unverified"};
        const nodeBefore = await nodePathIdentity(channel,stage.node.path);
        await verifyHash(channel,stage.node.path,stage.node.sha256);
        if (await nodePathIdentity(channel,stage.node.path) !== nodeBefore || await nodePathIdentity(channel,site.root,false) !== rootIdentity) throw Error("unsafe-node");
        const entry = posix.join(site.root,"roam","deploy","staged",stage.archiveSha256,"package","dist","roam","cli.mjs");
        if (lstatSync(revoked,{throwIfNoEntry:false})) return {state:"unknown",reason:"pending"};
        launch?.send();
        await channel.run(["/usr/bin/env","-i",...jobArgv(stage.node.path,entry,request,site.root,slot)],request.action);
        return {state:"unknown",reason:"pending"};
      } catch { return {state:"unknown",reason:"unavailable"}; }
      finally { if (held) publishing.delete(held); }
    },
    async readReceipt(site,q:Request|SnapshotRequest|TrialRead,slot) {
      try {
        site = {...site};
        const bytes = 'kind' in q ? q.kind==='trial'?Buffer.from(canonicalJson(q.control)):encodeSnapshot(q) : encodeRequest(q);
        const request = 'kind' in q ? q.kind==='trial'?{...parseTrialRequest(bytes),target:site.machine,role:'act' as const,
          nonce:trialNonce(q.control),workerSha256:q.stage.workerSha256}:parseSnapshot(bytes):parseRequest(bytes);
        const expectedSlot = request.role === "act" ? "act" : `observe-${request.nonce.replaceAll("-","")}`;
        if (slot !== expectedSlot || site.role !== "box" || site.machine !== peer.machineId || site.root !== peer.globalRoot ||
            request.target !== site.machine || request.run !== owner.run || !absolute(site.root) ||
            site.runDir !== posix.join(site.root,"roam","deploy","runs")) throw Error("invalid-input");
        const key = dispatchKey(owner.root,request.run,request.target,request.action,slot);
        if (publishing.has(key)) return {state:"unknown",reason:"pending"};
        const rootIdentity = await nodePathIdentity(channel,site.root,false);
        const checkRoot = async () => {if (await nodePathIdentity(channel,site.root,false) !== rootIdentity) throw Error("unsafe-path");};
        const absent = async ():Promise<JobState> => {await checkRoot(); return publishing.has(key) ? {state:"unknown",reason:"pending"} : {state:"absent"};};
        const requestPath = posix.join(site.runDir,request.run,request.action,slot,"request.json");
        let parent = site.root;
        await requireOwned(channel,parent,"directory");
        for (const component of site.runDir.slice(site.root.length+1).split("/")) {
          parent = posix.join(parent,component); await requireOwned(channel,parent,"directory");
        }
        for (const component of [request.run,request.action,slot]) {
          parent = posix.join(parent,component);
          const info = await channel.runShort(["/usr/bin/stat","-c","%u:%f:%h:%s:%d:%i","--","/proc/self/.",parent]);
          if (!success(info)) {
            if (info.exit !== 1 || info.signal !== null || info.hcError || await channel.read(requestPath,65_536) !== null) throw Error("unsafe-path");
            return await absent();
          }
          await requireOwned(channel,parent,"directory");
        }
        const persisted = await readOwned(channel,requestPath,65_536);
        if (persisted === null) return await absent();
        try { if ("slot" in request) parseTrialRequest(persisted); else if ("kind" in request) parseSnapshot(persisted); else parseRequest(persisted); } catch { return await absent(); }
        if (!persisted.equals(bytes)) throw Error("request-mismatch");
        const startedBytes = await readOwned(channel,posix.join(parent,"started.json"),4096);
        if (startedBytes === null) return {state:"unknown",reason:"pending"};
        const started = strictFleetJson(startedBytes);
        if (!started || typeof started !== "object" || Array.isArray(started) || Object.keys(started).sort().join() !== "birth,pid") throw Error("invalid-start");
        const {pid,birth} = started as {pid:unknown;birth:unknown};
        if (!Number.isSafeInteger(pid) || (pid as number) <= 0 || typeof birth !== "string" || !/^linux:[0-9]+$/.test(birth)) throw Error("invalid-start");
        const receiptBytes = await readOwned(channel,posix.join(parent,"receipt.json"),65_536);
        if (receiptBytes === null) {
          const live = await channel.running(pid as number,birth); await checkRoot();
          return live ? {state:"in-flight",started:{pid:pid as number,birth}} : {state:"unknown",reason:"pending"};
        }
        const receipt = parseReceipt(receiptBytes);
        if (receipt.run !== request.run || receipt.action !== request.action || receipt.role !== request.role || receipt.nonce !== request.nonce ||
            receipt.machine !== request.target || receipt.workerSha256 !== request.workerSha256 || receipt.boot !== channel.boot()) throw Error("receipt-mismatch");
        const terminal = await channel.terminal(request.action,slot);
        if (!terminal || terminal.signal !== null || terminal.exit !== jobExit[receipt.outcome] || receipt.outcome === "unknown") throw Error("receipt-mismatch");
        await checkRoot();
        return {state:"receipt",receipt};
      } catch { return {state:"unknown",reason:"unavailable"}; }
    },
    async transfer(direction,run,action,slot,ref,file,limit) {
      ref = {...ref};
      if ((direction !== "put" && direction !== "get") || (direction === "put" && slot !== "in" && slot !== "inputs") || run !== owner.run || !digest(action) ||
          !(slot === "in" || slot === "inputs" && ref.name === "inputs.json" || slot === "act" || /^observe-[a-f0-9]{32}$/.test(slot)) ||
          !ref || !/^[a-z0-9-]{1,32}(\.[a-z0-9]{1,8})?$/.test(ref.name) || !digest(ref.sha256) ||
          !Number.isSafeInteger(ref.bytes) || ref.bytes < 0 || !Number.isSafeInteger(limit) || limit < 0 || ref.bytes > limit ||
          limit > 2_147_483_647) throw Error("invalid-input");
      const site:Site = {root:peer.globalRoot,agentDir:peer.agentDir ?? peer.globalRoot,machine:peer.machineId,role:"box",
        runDir:posix.join(peer.globalRoot,"roam","deploy","runs")};
      const parent = await localParent(file), remoteDir = posix.join(site.runDir,run,action,slot), target = posix.join(remoteDir,ref.name);
      const max = 4*1024*1024;
      if (direction === "put") {
        const source = await open(file,fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
        try {
          const initial = await source.stat();
          if (!initial.isFile() || initial.nlink !== 1 || (initial.mode & 0o7777) !== 0o600 || initial.size !== ref.bytes ||
              typeof process.getuid === "function" && initial.uid !== process.getuid() || await realpath(file) !== file) throw Error("unsafe-path");
          const {runDir,actionDir,slotDir,rootIdentity} = await reserveSlot(channel,site,run,action,slot);
          await channel.write(target,Buffer.alloc(0));
          await checked(channel,["/bin/chmod","600",target]);
          const hash = createHash("sha256"), identity = await requireOwned(channel,target,"file",0);
          for (let offset=0;offset<ref.bytes;) {
            const length = Math.min(max,ref.bytes-offset), chunk = Buffer.alloc(length);
            let read = 0;
            while (read < length) {
              const result = await source.read(chunk,read,length-read,offset+read);
              if (!result.bytesRead) throw Error("transfer-short");
              read += result.bytesRead;
            }
            hash.update(chunk);
            if (await requireOwned(channel,target,"file",offset) !== identity) throw Error("unsafe-path");
            const result = await channel.runShort(["/bin/dd",`of=${target}`,"oflag=append","conv=notrunc","bs=1M"],chunk);
            if (!success(result)) throw Error("transfer-unknown");
            if (await requireOwned(channel,target,"file",offset+length) !== identity) throw Error("unsafe-path");
            offset += length;
          }
          if (hash.digest("hex") !== ref.sha256) throw Error("digest-mismatch");
          const after = await source.stat(), now = await lstat(file);
          if (!now.isFile() || now.isSymbolicLink() || now.dev !== initial.dev || now.ino !== initial.ino ||
              after.dev !== initial.dev || after.ino !== initial.ino || after.size !== initial.size || after.mtimeMs !== initial.mtimeMs ||
              await realpath(file) !== file || await localParent(file) !== parent) throw Error("unsafe-path");
          await checked(channel,["/bin/sync",target,slotDir,actionDir,runDir,site.runDir]);
          if (await requireOwned(channel,target,"file",ref.bytes) !== identity) throw Error("unsafe-path");
          await verifyHash(channel,target,ref.sha256);
          if (await requireOwned(channel,target,"file",ref.bytes) !== identity || await nodePathIdentity(channel,site.root,false) !== rootIdentity) throw Error("unsafe-path");
        } finally { await source.close(); }
      } else {
        const rootIdentity = await nodePathIdentity(channel,site.root,false);
        await requireOwned(channel,site.root,"directory");
        let current = site.root;
        for (const component of [...site.runDir.slice(site.root.length+1).split("/"),run,action,slot]) {
          current = posix.join(current,component); await requireOwned(channel,current,"directory");
        }
        const identity = await requireOwned(channel,target,"file",ref.bytes);
        await verifyHash(channel,target,ref.sha256);
        if (await requireOwned(channel,target,"file",ref.bytes) !== identity) throw Error("unsafe-path");
        const output = await open(file,fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW,0o600);
        try {
          const hash = createHash("sha256");
          for (let offset=0;offset<ref.bytes;) {
            const length = Math.min(max,ref.bytes-offset);
            const result = await channel.runShort(["/bin/dd",`if=${target}`,"iflag=skip_bytes,count_bytes",`skip=${offset}`,`count=${length}`,"bs=1M"]);
            if (!success(result) || result.stdout.length !== length) throw Error("transfer-short");
            hash.update(result.stdout);
            let written = 0;
            while (written < length) {
              const part = await output.write(result.stdout,written,length-written,offset+written);
              if (!part.bytesWritten) throw Error("transfer-short");
              written += part.bytesWritten;
            }
            if (await requireOwned(channel,target,"file",ref.bytes) !== identity) throw Error("unsafe-path");
            offset += length;
          }
          if (hash.digest("hex") !== ref.sha256) throw Error("digest-mismatch");
          await verifyHash(channel,target,ref.sha256);
          if (await requireOwned(channel,target,"file",ref.bytes) !== identity || await nodePathIdentity(channel,site.root,false) !== rootIdentity) throw Error("unsafe-path");
          const stat = await output.stat(), saved = await lstat(file);
          if (!stat.isFile() || !saved.isFile() || saved.isSymbolicLink() || stat.nlink !== 1 || stat.size !== ref.bytes ||
              (stat.mode & 0o7777) !== 0o600 || stat.dev !== saved.dev || stat.ino !== saved.ino || await localParent(file) !== parent) throw Error("unsafe-path");
          await output.sync();
        } finally { await output.close(); }
        await syncLocalDirectory(parent);
      }
    },
    async confirmProbeAbsent(path) {
      const root = peer.globalRoot, slot = posix.join(root,"roam","preflight",owner.probeRun ?? owner.run,peer.machineId);
      if (path !== posix.join(slot,"nonce") || !absolute(root)) return false;
      try {
        const identity = await nodePathIdentity(channel,root,false);
        await requireOwned(channel,root,"directory");
        let current = root;
        for (const component of ["roam","preflight",owner.probeRun ?? owner.run,peer.machineId]) {
          current = posix.join(current,component); await requireOwned(channel,current,"directory");
        }
        const absent = await channel.statAbsent(path);
        return absent && await nodePathIdentity(channel,root,false) === identity;
      } catch { return false; }
    },
    async probe() {
      const root = peer.globalRoot, roam = posix.join(root,"roam"), scratch = posix.join(roam,"preflight"),
        runDir = posix.join(scratch,owner.probeRun ?? owner.run), slotDir = posix.join(runDir,peer.machineId), nonce = posix.join(slotDir,"nonce");
      if (!absolute(root)) throw Error("unsafe-path");
      const rootIdentity = await nodePathIdentity(channel,root,false);
      const checkRoot = async () => {if (await nodePathIdentity(channel,root,false) !== rootIdentity) throw Error("unsafe-path");};
      await requireOwned(channel,root,"directory");
      for (const [dir,parent] of [[roam,root],[scratch,roam],[runDir,scratch]] as const) {
        if (await mkdir(channel,dir,false)) await checked(channel,["/bin/sync",dir,parent]);
      }
      await mkdir(channel,slotDir,true);
      await checkRoot();
      let attempted = false, removed = false, nonceHash:string|undefined;
      return {
        async resolve() { return channel.identity(); },
        async put(path,bytes) {
          if (path !== nonce || attempted || !Buffer.isBuffer(bytes) || bytes.length !== 32) throw Error("invalid-input");
          await checkRoot();
          attempted = true;
          const input = Buffer.from(bytes);
          nonceHash = createHash("sha256").update(input).digest("hex");
          await channel.write(path,input);
          await checked(channel,["/bin/chmod","600",path]);
          await checked(channel,["/bin/sync",path,slotDir,runDir]);
          await requireOwned(channel,path,"file",input.length);
          await verifyHash(channel,path,nonceHash);
          await checkRoot();
        },
        async read(path,maxBytes) {
          if (path !== nonce || !attempted || removed || !Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 33) throw Error("invalid-input");
          await checkRoot();
          const identity = await requireOwned(channel,path,"file",32);
          const result = await channel.runShort(["/bin/dd",`if=${path}`,"iflag=skip_bytes,count_bytes","skip=0",`count=${maxBytes}`,"bs=1M"]);
          if (!success(result) || result.stdout.length > maxBytes) throw Error("transfer-unknown");
          if (await requireOwned(channel,path,"file",32) !== identity) throw Error("unsafe-path");
          await checkRoot();
          return result.stdout;
        },
        async remove(path) {
          if (path !== nonce || !attempted) throw Error("invalid-input");
          await checkRoot();
          if (removed) {const absent = await channel.statAbsent(path); await checkRoot(); return absent;}
          await requireOwned(channel,slotDir,"directory");
          const identity = await requireOwned(channel,path,"file",32);
          if (!nonceHash) throw Error("invalid-input");
          await verifyHash(channel,path,nonceHash);
          if (await requireOwned(channel,path,"file",32) !== identity) throw Error("unsafe-path");
          await checked(channel,["/bin/rm","--",path]);
          await checked(channel,["/bin/sync",slotDir]);
          await checkRoot();
          removed = true;
          const absent = await channel.statAbsent(path);
          await checkRoot();
          return absent;
        },
      };
    },
  };
  snapshotChannels.set(route,{channel,peer,pin,owner,read:(site,q,slot)=>route.readReceipt(site,q,slot)});
  return route;
}

const channels = new WeakMap<DeployRoute, { channel: StagingChannel; machine: string; run: string }>();
export async function openStagingRoute(opts: TransportOptions, peer: Peer, pin: { local: string; remote: string }, owner: { root: string; run: string }): Promise<DeployRoute> {
  peer = { ...peer }; pin = { ...pin }; owner = { ...owner };
  if (!absolute(peer.node) || peer.node.includes("=")) throw Error("unsafe-node");
  const route = await openDeployRoute(opts, peer, pin, owner);
  channels.set(route, { channel: await openStagingChannel(opts, peer, pin, owner), machine: peer.machineId, run: owner.run });
  return route;
}
export function stageChannel(route: DeployRoute, site: Site): StagingChannel {
  const binding = channels.get(route);
  if (!binding || site.role !== "box" || site.machine !== binding.machine || binding.channel.base !== `${site.root}/roam/deploy/staged`) throw Error("stage-unverified");
  return binding.channel;
}
export async function publishStage(channel: StagingChannel, archive: Buffer, pack: Buffer,
  tree: readonly { path: string; size: number; sha256: string }[]): Promise<{ transferMs: number; preparationMs: number }> {
  const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
  archive = Buffer.from(archive); pack = Buffer.from(pack); tree = tree.map(row => ({ ...row }));
  const sha = hash(archive), deps = hash(pack), tmp = `${channel.base}/.tmp-${sha}-${randomBytes(16).toString("hex")}`;
  const start = performance.now(); await channel.reserve(tmp);
  await channel.put(tmp, "package.tgz", archive, sha); await channel.put(tmp, "locked.deps", pack, deps);
  const transferred = performance.now();
  for (const [name, sum] of [["package.tgz", sha], ["locked.deps", deps]] as const) {
    await channel.unpack(tmp, name, sum, tree.filter(row => row.path.startsWith("node_modules/") === (name === "locked.deps")).map(row => row.path));
  }
  await channel.verify(tmp, tree, deps, true);
  await channel.publish(tmp);
  return { transferMs: Math.ceil(transferred - start), preparationMs: Math.ceil(performance.now() - transferred) };
}

export async function readStageManifest(route: DeployRoute, peer: Peer, site: Site, stage: Stage): Promise<Buffer> {
  const { artifact, from } = stage.manifest;
  if (channels.get(route)?.run !== from.run || site.machine !== peer.machineId || site.root !== peer.globalRoot || site.role !== "box" || site.runDir !== `${site.root}/roam/deploy/runs` ||
    !absolute(site.root) || !digest(stage.archiveSha256) || !digest(stage.workerSha256) || stage.node.path !== peer.node ||
    !digest(stage.node.sha256) || !absolute(stage.node.path) || stage.node.path.includes("=") || artifact.name !== "tree.json" || artifact.sha256 !== stage.workerSha256 ||
    !Number.isSafeInteger(artifact.bytes) || artifact.bytes < 1 || artifact.bytes > 4 * 1024 * 1024 || from.slot !== "in" ||
    !digest(from.action) || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(from.run)) throw Error("stage-unverified");
  const channel = { runShort: (args: readonly string[]) => route.runShort(peer, args) };
  const before = await nodePathIdentity(channel, site.root, false);
  let dir = site.root;
  await requireOwned(channel, dir, "directory");
  for (const name of ["roam", "deploy", "runs", from.run, from.action, from.slot]) {
    dir = posix.join(dir, name); await requireOwned(channel, dir, "directory");
  }
  const file = posix.join(dir, artifact.name), id = await requireOwned(channel, file, "file", artifact.bytes);
  const bytes = await checked(channel, ["/bin/dd", `if=${file}`, "iflag=skip_bytes,count_bytes", "skip=0", `count=${artifact.bytes}`, "bs=1M"]);
  if (bytes.length !== artifact.bytes || createHash("sha256").update(bytes).digest("hex") !== artifact.sha256 ||
    await requireOwned(channel, file, "file", artifact.bytes) !== id || await nodePathIdentity(channel, site.root, false) !== before) throw Error("stage-unverified");
  return bytes;
}

const snapshotChannels=new WeakMap<DeployRoute,{
  read(site:Site,q:SnapshotRequest|TrialRead,slot:string):Promise<JobState>;
  channel:DeployChannel;peer:Peer;pin:{local:string;remote:string};owner:{root:string;run:string};
}>();
const sha256=(bytes:Buffer|string)=>createHash("sha256").update(bytes).digest("hex");

/** Only the active owner can dispatch. A durable intent without a receipt grants settlement, never a second launch. */
export async function snapshotSite(root:string,run:string,target:MachineId,mode:"start"|"settle"):Promise<SnapshotRef> {
  if (!isMachineId(run) || !isMachineId(target) || !absolute(root) || (mode!=="start" && mode!=="settle")) throw Error("snapshot-invalid");
  const owner=await openDeployment(root,run);
  return (await snapshotEvidence(owner,root,run,target,mode)).ref;
}

/** Spec creation is settlement only. Never infer a missing site's inputs from the other sites. */
export async function snapshotInputs(root:string,run:string):Promise<{snapshots:SnapshotMap;facts:Record<MachineId,SnapshotFacts>}> {
  const owner=await openDeployment(root,run);
  if (!owner.retained) throw Error("snapshot-authority");
  const machines=owner.retained.scope.cohort.map(m=>m.id);
  const snapshots:SnapshotMap={}, facts:Record<MachineId,SnapshotFacts>={};
  for (const id of machines) {
    const saved=await snapshotEvidence(owner,root,run,id,"settle");
    snapshots[id]=saved.ref;
    facts[id]=saved.facts;
  }
  if (!validSnapshots(snapshots,run,[...owner.sites.keys()])) throw Error("snapshot-invalid");
  return {snapshots,facts};
}

async function snapshotEvidence(owner:OwnerDeployment,root:string,run:string,target:MachineId,mode:"start"|"settle") {
  const {approval,retained,pins,sites}=owner, member=sites.get(target);
  if (!retained || !member || approval.attempt!==run || retained.cut.attempt!==run || retained.cut.approval!==sha256(canonicalJson(approval)) ||
      retained.archive!==approval.archiveSha256 || !retained.scope.cohort.some(m=>m.id===target && m.core===member.core) ||
      member.ctx.stage.workerSha256!==pins.workers[target] || member.ctx.stage.archiveSha256!==approval.archiveSha256 ||
      !isDeepStrictEqual(member.ctx.stage.manifest.from,pins.bootstrap[target])) throw Error("snapshot-authority");
  const {route,ctx:{site,stage}}=member, local=target===approval.hub;
  const remote=route && snapshotChannels.get(route);
  if (site.machine!==target || site.runDir!==posix.join(site.root,"roam/deploy/runs") || (local ?
      site.role!=="hub" || site.root!==root || route!==null : !remote || site.role!=="box" || remote.owner.root!==root || remote.owner.run!==run ||
      remote.peer.machineId!==target || remote.peer.globalRoot!==site.root || remote.peer.node!==stage.node.path || remote.pin.remote!==member.core ||
      remote.pin.local!==sites.get(approval.hub)?.core)) throw Error("snapshot-authority");
  const dir=posix.join(root,"roam/deploy/runs",run), intent=posix.join(dir,`snapshot-${target}.json`);
  const cutFile=posix.join(dir,"cut.json"), cutSha256=sha256(privateBytes(cutFile,snapshotLimit));
  const marker=posix.join(root,"roam/deploy/approval-attempts",`${run}.json`);
  const consumed=Buffer.from(canonicalJson({version:1,attempt:run,archiveSha256:approval.archiveSha256}));
  if (!privateBytes(marker,4096).equals(consumed)) throw Error("snapshot-authority");
  const saved=strictFleetJson(privateBytes(posix.join(dir,"cut-pin.json"),snapshotLimit)) as {pin:{sha256:string;attempt:string}};
  if (saved.pin.sha256!==cutSha256 || saved.pin.attempt!==run) throw Error("snapshot-authority");
  const approved=await stageSite(root,owner,target,'settle');
  const nonce=mode==="start" ? randomUUID() : parseSnapshot(privateBytes(intent,65536)).nonce;
  if ((retained.cut.mode==='apply')!==!!owner.apply) throw Error('snapshot-authority');
  const q:SnapshotRequest={...(owner.apply?{trial:owner.apply.trial.receipt}:{}),stageReceiptSha256:approved.ref.receipt.sha256,policySha256:retained.cut.policy,policy:approved.policyDocument,version:1,role:"observe",kind:"snapshot",target,run,nonce,action:snapshotAction(run,target),cutSha256,
    approvalSha256:retained.cut.approval,controller:approval.controller,core:member.core,workerSha256:stage.workerSha256,stage};
  const bytes=encodeSnapshot(q),argv=snapshotArgv(site.root,q),slot=`observe-${nonce.replaceAll("-","")}`;
  const file=(name:string)=>artifactPath(site,run,q.action,slot,name);
  if (mode==="start") await recordIO.locked(dir,async()=>{
    const guard=()=>{
      if (lstatSync(posix.join(dir,"spec.json"),{throwIfNoEntry:false})) throw Error("spec-changed");
      if (!privateBytes(marker,4096).equals(consumed) || sha256(privateBytes(cutFile,snapshotLimit))!==cutSha256) throw Error("unavailable");
      const now=Date.now();
      if (now<retained.cut.window.start || now>=retained.cut.window.end) throw Error("unavailable");
    };
    guard();
    publishEvidence(intent,bytes);
    if (remote && route) {
      const {channel,peer}=remote;
      const rootId=await publishRequest(channel,site,q,slot,bytes);
      if (!(await verifyStage(route,peer,site,stage)).ok) throw Error("unavailable");
      const node=await nodePathIdentity(channel,stage.node.path);
      await verifyHash(channel,stage.node.path,stage.node.sha256);
      if (await nodePathIdentity(channel,stage.node.path)!==node || await nodePathIdentity(channel,site.root,false)!==rootId) throw Error("unavailable");
      guard();
      await channel.run(["/usr/bin/env","-i",...argv],q.action);
    } else {
      if (!(await verifyLocalStage(site,stage)).ok) throw Error("unavailable");
      const request=file("request.json");
      privateDirectory(dirname(dirname(request)),true);privateDirectory(dirname(request),true);
      publishEvidence(request,bytes);
      guard();
      await launchLocalSnapshot(site,q);
    }
  });
  if (!privateBytes(intent,65536).equals(bytes)) throw Error("snapshot-conflict");
  let receipt;
  if (remote) {
    const state=await remote.read(site,q,slot);
    if (state.state!=="receipt") throw Error("snapshot-pending");
    receipt=state.receipt;
  } else {
    if (!privateBytes(file("request.json"),65536).equals(bytes)) throw Error("snapshot-conflict");
    if (!lstatSync(file("exit.json"),{throwIfNoEntry:false})) throw Error("snapshot-pending");
    const started=strictFleetJson(privateBytes(file("started.json"),4096)) as {pid:number;birth:string};
    const exit=strictFleetJson(privateBytes(file("exit.json"),1024));
    const raw=privateBytes(file("receipt.json"),65536);
    receipt=parseReceipt(raw);
    if (!Number.isSafeInteger(started.pid) || started.pid<1 || !started.birth || receipt.boot!==await localBootId() ||
        !isDeepStrictEqual(exit,{pid:started.pid,exit:jobExit[receipt.outcome],digest:sha256(raw)})) throw Error("snapshot-conflict");
  }
  const ref:SnapshotRef={artifact:receipt.artifacts[0],from:{run,action:"snapshot",slot}};
  const held=receipt.outcome==='failed' && receipt.artifacts.length===1 && ref.artifact.name==='snapshot-hold.json' && ref.artifact.bytes<=4096;
  if (!held && (receipt.outcome!=="success" || !validSnapshots({[target]:ref},run,[target]))) throw Error("snapshot-conflict");
  let path:string;
  if (route) {
    path=posix.join(dir,`snapshot-${target}-${nonce}.json`);
    if (!lstatSync(path,{throwIfNoEntry:false})) await route.transfer("get",run,q.action,slot,ref.artifact,path,snapshotLimit);
  } else path=file(ref.artifact.name);
  if (!lstatSync(path,{throwIfNoEntry:false})) throw Error('snapshot-missing');
  if(held)verifySnapshotHold(q,receipt,privateBytes(path,4096));
  const facts=verifySnapshotBytes(q,receipt,privateBytes(path,snapshotLimit),root);
  if (facts.installed.treeSha256!==retained.cut.old[target]) throw Error("snapshot-installed");
  return {ref,facts};
}

/** A control action is an A08 act, with its own action-ID domain and a closed request codec. */
export async function trialControl<V extends TrialVerb>(owner:OwnerDeployment,target:MachineId,verb:V,input:TrialInputs[V]):Promise<TrialOutputs[V]> {
  const {approval,retained,sites}=owner,member=sites.get(target),hub=sites.get(approval.hub)?.ctx.site,run=approval.attempt;
  if (!hub || !member || !retained || (retained.cut.mode!=='trial' && owner.apply?.migration.mode!=='apply') || retained.cut.attempt!==run || retained.cut.approval!==sha256(canonicalJson(approval)) ||
      !retained.scope.cohort.some(m=>m.id===target && m.core===member.core)) throw Error('trial-authority');
  const {ctx:{site,stage},route}=member,remote=route && snapshotChannels.get(route);
  if (site.machine!==target || stage.archiveSha256!==approval.archiveSha256 || stage.workerSha256!==owner.pins.workers[target] ||
      (target===hub.machine?route!==null || site.role!=='hub':!remote || remote.owner.root!==hub.root || remote.owner.run!==run ||
      remote.peer.machineId!==target || remote.peer.globalRoot!==site.root || remote.peer.node!==stage.node.path || remote.pin.remote!==member.core ||
      remote.pin.local!==sites.get(hub.machine)?.core)) throw Error('trial-route');
  const data=Buffer.from(canonicalJson(input)),inputsSha256=sha256(data);
  parseTrialInput(verb,data);
  const action=trialAction(run,target,verb,inputsSha256),q:TrialRequest={run,action,slot:'act',verb,inputsSha256};
  const bytes=Buffer.from(canonicalJson(q)),dir=posix.join(hub.runDir,run),outbox=posix.join(dir,'trial-outbox');
  const intent=posix.join(outbox,`${action}.json`),source=posix.join(outbox,`${action}.inputs`);
  const file=(name:string)=>artifactPath(site,run,action,'act',name);
  privateDirectory(outbox);
  if (!lstatSync(intent,{throwIfNoEntry:false})) {
    if (!lstatSync(source,{throwIfNoEntry:false})) publishEvidence(source,data);
    if (!privateBytes(source,deliveryLimit).equals(data)) throw Error('trial-input-conflict');
    publishEvidence(intent,bytes);
    if (remote && route) {
      const {channel,peer}=remote;
      const ref={name:'inputs.json',sha256:inputsSha256,bytes:data.length};
      await route.transfer('put',run,action,'inputs',ref,source,verb==='deliver'?deliveryLimit:trialLimit);
      const identity=await publishRequest(channel,site,q,'act',bytes);
      if (!(await verifyStage(route,peer,site,stage)).ok) throw Error('trial-stage');
      const node=await nodePathIdentity(channel,stage.node.path);
      await verifyHash(channel,stage.node.path,stage.node.sha256);
      if (await nodePathIdentity(channel,stage.node.path)!==node || await nodePathIdentity(channel,site.root,false)!==identity) throw Error('trial-route');
      await channel.run(['/usr/bin/env','-i',...trialArgv(site.root,q,stage)],action);
    } else {
      if (!(await verifyLocalStage(site,stage)).ok) throw Error('trial-stage');
      const request=file('request.json'),base=dirname(dirname(request));
      privateDirectory(base,true);privateDirectory(posix.join(base,'inputs'),true);privateDirectory(dirname(request),true);
      publishEvidence(artifactPath(site,run,action,'inputs','inputs.json'),data);publishEvidence(request,bytes);
      launchLocalTrial(site,q,stage);
    }
  }
  if (!privateBytes(intent,4096).equals(bytes) || !privateBytes(source,deliveryLimit).equals(data)) throw Error('trial-input-conflict');
  let receipt;
  if (remote) {
    const state=await remote.read(site,{kind:'trial',control:q,stage},'act');
    if (state.state!=='receipt') throw Error('trial-pending');
    receipt=state.receipt;
  } else {
    if (!privateBytes(file('request.json'),4096).equals(bytes) || !lstatSync(file('exit.json'),{throwIfNoEntry:false})) throw Error('trial-pending');
    const started=strictFleetJson(privateBytes(file('started.json'),4096)) as {pid:number;birth:string};
    const raw=privateBytes(file('receipt.json'),65536),exit=strictFleetJson(privateBytes(file('exit.json'),1024));
    receipt=parseReceipt(raw);
    if (!Number.isSafeInteger(started.pid) || started.pid<1 || !started.birth || receipt.boot!==await localBootId() ||
        !isDeepStrictEqual(exit,{pid:started.pid,exit:jobExit[receipt.outcome],digest:sha256(raw)})) throw Error('trial-exit');
  }
  const ref=receipt.artifacts[0];
  if (receipt.outcome!=='success' || receipt.role!=='act' || receipt.run!==run || receipt.machine!==target || receipt.action!==action ||
      receipt.workerSha256!==stage.workerSha256 || receipt.nonce!==trialNonce(q) || receipt.artifacts.length!==1 || ref.name!=='trial-result.json' ||
      ref.sha256!==receipt.effectSha256 || ref.bytes>trialLimit) throw Error('trial-receipt');
  const path=route?posix.join(outbox,`${action}.result`):file(ref.name);
  if (route && !lstatSync(path,{throwIfNoEntry:false})) await route.transfer('get',run,action,'act',ref,path,trialLimit);
  const result=privateBytes(path,trialLimit);
  if (result.length!==ref.bytes || sha256(result)!==ref.sha256) throw Error('trial-output');
  return parseTrialOutput(verb,result);
}

export type ChildProbeSnapshot=import('./deploy-action').ChildProbeSnapshot;
export type HubChildProbe=import('./deploy-action').ChildProbe;
export type LocalChildProbe=typeof import('./deploy-action').localChildProbe;
export function childProbe(route:DeployRoute|null,root:string,local?:LocalChildProbe):HubChildProbe {
  if(!route && local) return local(async(site,q)=>{
    if(site.root!==root || site.role!=='hub' || q.target!==site.machine) throw Error('child-probe-route');
    return childLaunch(root,q).retire();
  });
  return {async read(site:Site,q:Request):Promise<ChildProbeSnapshot> {
    if(!route) throw Error('child-port-unavailable');
    const remote=snapshotChannels.get(route),slot=q.role==='act'?'act':`observe-${q.nonce.replaceAll('-','')}`;
    if (!remote || site.role!=='box' || q.target!==site.machine || remote.owner.root!==root || remote.owner.run!==q.run ||
        remote.peer.globalRoot!==site.root || remote.peer.machineId!==site.machine || site.runDir!==posix.join(site.root,'roam/deploy/runs'))
      throw Error('child-probe-route');
    const expected=encodeRequest(q);
    const read=(name:string,max:number)=>readOwned(remote.channel,artifactPath(site,q.run,q.action,slot,name),max);
    const request=await read('request.json',65536),started=await read('started.json',4096),receipt=await read('receipt.json',65536);
    const boot=remote.channel.boot();
    let processState:ChildProbeSnapshot['process']=null,exit:number|null=null;
    if (started) {
      const {pid,birth}=strictFleetJson(started) as {pid:number;birth:string};
      if (!Number.isSafeInteger(pid) || pid<1 || typeof birth!=='string' || !/^linux:[0-9]+$/.test(birth)) throw Error('child-started-invalid');
      processState=await remote.channel.running(pid,birth)?'live':'dead';
      const terminal=await remote.channel.terminal(q.action,slot);
      if(terminal && (!receipt || terminal.signal!==null || !Number.isSafeInteger(terminal.exit) || processState!=='dead' ||
          !(await read('started.json',4096))?.equals(started) || !(await read('receipt.json',65536))?.equals(receipt))) throw Error('child-exit-invalid');
      exit=terminal?.exit??null;
    }
    const key=dispatchKey(root,q.run,q.target,q.action,slot);
    const dispatching=publishing.has(key);
    const launch=dispatching?'dispatching':request && !started && !receipt && request.equals(expected)?
      childLaunch(root,q).retire():'possible';
    return {request,started,receipt,process:processState,exit,boot,launch};
  }};
}

/** Keep both read channels pinned when interposing the journal delivery barrier. */
export function beforeTrialJob(route:DeployRoute,before:(...args:Parameters<DeployRoute['startJob']>)=>Promise<void>):DeployRoute {
  const wrapped:DeployRoute={...route,async startJob(...args){await before(...args);return route.startJob(...args);}};
  const stage=channels.get(route),snapshot=snapshotChannels.get(route);
  if(stage) channels.set(wrapped,stage);
  if(snapshot) snapshotChannels.set(wrapped,snapshot);
  return wrapped;
}
