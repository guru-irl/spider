import { createHash, randomBytes } from "node:crypto";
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
async function publishRequest(channel:DeployChannel,site:Site,q:Request,slot:string,bytes:Buffer):Promise<string> {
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
  const route:DeployRoute = {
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
        if (!(await verify(route,peer,{...site},structuredClone(stage))).ok) return {state:"unknown",reason:"stage-unverified"};
        const nodeBefore = await nodePathIdentity(channel,stage.node.path);
        await verifyHash(channel,stage.node.path,stage.node.sha256);
        if (await nodePathIdentity(channel,stage.node.path) !== nodeBefore || await nodePathIdentity(channel,site.root,false) !== rootIdentity) throw Error("unsafe-node");
        const entry = posix.join(site.root,"roam","deploy","staged",stage.archiveSha256,"package","dist","roam","cli.mjs");
        if (lstatSync(revoked,{throwIfNoEntry:false})) return {state:"unknown",reason:"pending"};
        await channel.run(["/usr/bin/env","-i",...jobArgv(stage.node.path,entry,request,site.root,slot)],request.action);
        return {state:"unknown",reason:"pending"};
      } catch { return {state:"unknown",reason:"unavailable"}; }
      finally { if (held) publishing.delete(held); }
    },
    async readReceipt(site,q,slot) {
      try {
        site = {...site};
        const bytes = encodeRequest(q), request = parseRequest(bytes);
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
        try { parseRequest(persisted); } catch { return await absent(); }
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
