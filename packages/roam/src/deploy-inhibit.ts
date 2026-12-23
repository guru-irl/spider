import { namedRestarterHold } from "./deploy-restarter-check";
import type { RestorePhase, RestarterStrictness, InhibitResult, RestarterCheck } from "./deploy-restarter-check";
export { namedRestarterHold, type RestorePhase, type RestarterStrictness, type InhibitResult, type RestarterCheck, requireMigrationRestarters } from "./deploy-restarter-check";
import type { PinnedCoreRoute, Location, InhibitionJournal } from "./deploy-inhibit-types";
export type { PinnedCoreRoute, InhibitionJournal } from "./deploy-inhibit-types";
import { serviceMode, type Managed } from "./deploy-inhibit-managers";
import { compatibleControl, registryId, type CompatibleSources, type TerminalPorts } from "./deploy-inhibit-compatible";
import { inspectIdLock } from "@spider/herdr/sessions/id-lock";
import { createProcessPresence } from "@spider/herdr/sessions/presence";
import { createTerminalRegistry } from "@spider/herdr/sessions/registry";
import { probeLocalProcess } from "./relocate/local";
import { localProcessTree } from "./relocate/local-process";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, readdirSync, readlinkSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { createConnection } from "node:net";
import { artifactPath, canonicalJson, strictFleetJson, type Artifact, type Site, type Stage } from "./deploy-wire";
import { hasServicePermit, readAdmission, readServicePermit, withDeployAdmission } from "./deploy-admission";
import { maintenanceEnrolled } from "./maintenance";
import { isMachineId } from "./machine-id";
import { isSessionId } from "./session-id";
import { createDeployManagerPorts, createManagerJobs, type Check, type Job, type ManagerCommandPorts } from "./maintenance-jobs";
import type { ReplacementsRef } from "./deploy-replacements";
export type { ReplacementsRef } from "./deploy-replacements";

export type RestarterRecord = {
  id:string; label:string; kind:"service"|"timer"|"terminal"|"cron"|"watchdog";
  definition:string; identity:string; owned:boolean; session:string|null;
  enabled:boolean; loaded:boolean; active:boolean; masked:boolean; queued:boolean; recovery:boolean;
  pid:number|null; birth:string|null;
};
export type CoreEpoch = {pid:number;birth:string;startedAt:number};
export type RestarterInventory = {machine:string; boot:string; core:{id:string;socket:string;epoch?:CoreEpoch}; owner:{label:string;pid:number;birth:string}|null; unknown:readonly string[]; entries:readonly RestarterRecord[]};
export async function callPinnedCore(socket:string, coreId:string, method:"events.subscribe"|"server.status", params:Record<string,unknown>):Promise<unknown> {
  if ((method !== "events.subscribe" && method !== "server.status") || !params || typeof params !== "object" || Array.isArray(params) || Object.keys(params).length !== 0) throw Error("core-unverified");
  return coreRequest(socket,coreId,method,params);
}
export function terminalKeep(socket:string,coreId:string,terminal:string,keep:boolean):Promise<unknown> {
  return coreRequest(socket,coreId,'terminal.keep',{terminal,keep});
}
export function replayTerminal(socket:string,coreId:string,record:import('./deploy-terminal-record').TerminalDefinition):Promise<unknown> {
  const {argv,cwd,labels,keep,restart_env:env}=record;
  return coreRequest(socket,coreId,'terminal.run',{argv,cwd,labels,keep,env,no_parent:true,no_notify:true,outlive_parent:true});
}
async function coreRequest(socket:string, coreId:string, method:"events.subscribe"|"server.status"|"terminal.keep"|"terminal.run", params:Record<string,unknown>, beforeSend?:()=>void):Promise<unknown> {
  const terminal = method === "terminal.keep";
  if (!isAbsolute(socket) || resolve(socket) !== socket || realpathSync(socket) !== socket || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/.test(coreId) || !params || typeof params !== "object" || Array.isArray(params) ||
      terminal && (!exactKeys(params,["terminal","keep"]) || typeof params.terminal !== "string" || !registryId(params.terminal) || typeof params.keep !== "boolean") ||
      !terminal && method!=="terminal.run" && Object.keys(params).length !== 0) throw Error("core-unverified");
  privateDirectory(dirname(socket));
  const before = lstatSync(socket);
  if (!before.isSocket() || before.isSymbolicLink() || before.uid !== process.getuid?.()) throw Error("core-unverified");
  const sameSocket = () => {
    privateDirectory(dirname(socket));
    const after = lstatSync(socket);
    return after.isSocket() && after.uid === before.uid && after.dev === before.dev && after.ino === before.ino && realpathSync(socket) === socket;
  };
  return new Promise((resolveResult,reject) => {
    const connection = createConnection({path:socket});
    let completed = false, stage = 0;
    let pending:Buffer = Buffer.alloc(0);
    let deadline:ReturnType<typeof setTimeout>;
    const finish = (error?:Error, result?:unknown) => {
      if (completed) return;
      completed = true; clearTimeout(deadline); connection.destroy();
      if (error) reject(error); else resolveResult(result);
    };
    deadline = setTimeout(() => finish(Error("core-unavailable")),5000);
    connection.on("error",() => finish(Error("core-unavailable")));
    connection.on("end",() => finish(Error("core-unavailable")));
    connection.on("connect",() => {
      try {
        if (!sameSocket()) return finish(Error("core-drift"));
        connection.write(JSON.stringify({jsonrpc:"2.0",id:1,method:"hello",params:{generation:1,framed:false,features:[]}})+"\n");
      } catch { finish(Error("core-unavailable")); }
    });
    connection.on("data",(chunk:Buffer) => {
      try {
        pending = Buffer.concat([pending,chunk]);
        if (pending.length > 1024*1024) return finish(Error("core-reply-too-large"));
        while (!completed) {
          const end = pending.indexOf(10);
          if (end < 0) return;
          const bytes = pending.subarray(0,end); pending = pending.subarray(end+1);
          const reply = strictFleetJson(bytes) as {jsonrpc?:unknown;id?:unknown;result?:unknown;error?:unknown};
          if (!reply || reply.jsonrpc !== "2.0" || reply.id !== stage+1 || Object.hasOwn(reply,"error") || !Object.hasOwn(reply,"result")) return finish(Error("core-reply-invalid" + (reply && Object.hasOwn(reply,"error") ? `: ${JSON.stringify(reply.error).slice(0,300)}` : "")));
          if (stage === 0) {
            const hello = reply.result as {generation?:unknown;core?:{id?:unknown};methods?:unknown;framed?:unknown};
            if (!hello || hello.generation !== 1 || hello.core?.id !== coreId || !Array.isArray(hello.methods) || !hello.methods.includes(method) || hello.framed !== false || !sameSocket()) return finish(Error("core-drift"));
            stage = 1;
            beforeSend?.();
            connection.write(JSON.stringify({jsonrpc:"2.0",id:2,method,params})+"\n");
          } else {
            if (!sameSocket()) return finish(Error("core-drift"));
            return finish(undefined,reply.result);
          }
        }
      } catch { finish(Error("core-reply-invalid")); }
    });
  });
}
export type TerminalBinding = {session:string|null; address:string; core:string; createdAt:number; pid:number; birth:string};
export function terminalRestarters(core:string, snapshot:unknown, bindings:readonly TerminalBinding[]):RestarterRecord[] {
  if (!shortText(core) || !snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) throw Error("terminal-unverified");
  const value = snapshot as {seq?:unknown;channel?:unknown;terminals?:unknown};
  if (!Number.isSafeInteger(value.seq) || (value.seq as number) < 0 || value.channel !== null || !Array.isArray(value.terminals) || value.terminals.length > 4096) throw Error("terminal-unverified");
  const byAddress = new Map<string,TerminalBinding>();
  for (const binding of bindings) {
    if (binding.session !== null && !isSessionId(binding.session) || !registryId(binding.address) || binding.core !== core || !Number.isSafeInteger(binding.createdAt) || binding.createdAt < 1 ||
        !Number.isSafeInteger(binding.pid) || binding.pid < 1 || !shortText(binding.birth) || byAddress.has(binding.address)) throw Error("terminal-unverified");
    byAddress.set(binding.address,binding);
  }
  const rows:RestarterRecord[] = [], seen = new Set<string>();
  for (const raw of value.terminals) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw Error("terminal-unverified");
    const t = raw as Record<string,unknown>, address = t.address;
    if (typeof address !== "string") throw Error("terminal-unverified");
    if (address.includes("/")) continue;
    if (!registryId(address) || seen.has(address)) throw Error("terminal-unverified");
    seen.add(address);
    if ((t.state !== "live" && t.state !== "finished") || typeof t.keep !== "boolean" || !Number.isSafeInteger(t.created_ms) || (t.created_ms as number) < 1 ||
        !t.labels || typeof t.labels !== "object" || Array.isArray(t.labels) || Object.values(t.labels).some(item => typeof item !== "string") ||
        !Array.isArray(t.argv) || !t.argv.every(item => typeof item === "string" && item.length <= 4096 && !item.includes("\0")) ||
        typeof t.cwd !== "string" || !isAbsolute(t.cwd) || resolve(t.cwd) !== t.cwd || !shortText(t.identity)) throw Error("terminal-unverified");
    const binding = byAddress.get(address), labels = t.labels as Record<string,string>;
    if (!binding && (t.state !== "live" || !t.keep)) continue;
    const owned = !!binding && t.state === "live" && t.pid === binding.pid && t.created_ms === binding.createdAt && (binding.session === null || !labels["spider.session"] || labels["spider.session"] === binding.session);
    const session = owned ? binding!.session : isSessionId(labels["spider.session"]) ? labels["spider.session"] : null;
    rows.push({id:address,label:address,kind:"terminal",definition:canonicalJson({address,argv:t.argv,cwd:t.cwd,createdAt:t.created_ms}),
      identity:canonicalJson({core,address,createdAt:t.created_ms}),owned,session,enabled:t.keep,loaded:true,active:t.state === "live",masked:false,
      queued:t.state === "live" && (t.pid === null || t.reason === "spawn_pending"),recovery:t.keep,pid:owned ? binding!.pid : null,birth:owned ? binding!.birth : null});
  }
  if (bindings.some(binding => !seen.has(binding.address))) throw Error("terminal-unverified");
  return rows.sort((a,b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}
export function createTerminalKeepRestarter(core:string, bindings:readonly TerminalBinding[], client:{snapshot():Promise<unknown>;setKeep(address:string,keep:boolean):Promise<void>;sync(address:string,createdAt:number,keep:boolean):Promise<void>}):{capture():Promise<RestarterRecord[]>;inhibit(prior:RestarterRecord):Promise<void>;restore(prior:RestarterRecord):Promise<void>} {
  const bound = structuredClone(bindings);
  const capture = async () => terminalRestarters(core,await client.snapshot(),bound);
  const inspect = async (prior:RestarterRecord) => {
    if (!exactKeys(prior,["id","label","kind","definition","identity","owned","session","enabled","loaded","active","masked","queued","recovery","pid","birth"]) ||
        prior.kind !== "terminal" || prior.owned !== true || prior.active !== true || prior.loaded !== true || prior.masked !== false || prior.queued !== false ||
        typeof prior.enabled !== "boolean" || typeof prior.recovery !== "boolean" || prior.enabled !== prior.recovery) throw Error("terminal-unverified");
    const binding = bound.find(row => row.address === prior.id);
    if (!binding || binding.core !== core || binding.pid !== prior.pid || binding.birth !== prior.birth || binding.session !== prior.session) throw Error("terminal-unverified");
    const row = (await capture()).find(value => value.id === prior.id);
    if (!row || row.enabled !== row.recovery || canonicalJson({...row,enabled:prior.enabled,recovery:prior.recovery}) !== canonicalJson(prior)) throw Error("terminal-drift");
    return {row,binding};
  };
  const set = async (prior:RestarterRecord, keep:boolean, requirePrior:boolean) => {
    const {row,binding} = await inspect(prior);
    if (requirePrior && canonicalJson(row) !== canonicalJson(prior)) throw Error("terminal-drift");
    if (row.enabled !== keep) await client.setKeep(binding.address,keep);
    const after = await inspect(prior);
    if (after.row.enabled !== keep) throw Error("terminal-drift");
    await client.sync(binding.address,binding.createdAt,keep);
    if ((await inspect(prior)).row.enabled !== keep) throw Error("terminal-drift");
  };
  return {capture, inhibit:prior => set(prior,false,true), restore:prior => set(prior,prior.enabled,false)};
}
export function createPinnedTerminalKeepClient(route:{socket:string;coreId:string}, manager:ManagerCommandPorts):{snapshot():Promise<unknown>;setKeep(address:string,keep:boolean):Promise<void>;sync(address:string,createdAt:number,keep:boolean):Promise<void>} {
  return pinnedKeepClient(route,manager);
}
function pinnedKeepClient(route:PinnedCoreRoute,manager:ManagerCommandPorts) {
  const pinned = {...route}, probe = createCoreProbe(pinned,manager);
  const directory = () => proveCoreDirectory(pinned,probe);
  return {
    async snapshot():Promise<unknown> {
      const before = await directory(), result = await callPinnedCore(pinned.socket,pinned.coreId,"events.subscribe",{});
      if (await directory() !== before) throw Error("core-drift");
      return result;
    },
    async setKeep(address:string,keep:boolean,guard?:(directory:string)=>void):Promise<void> {
      const before = await directory();
      await coreRequest(pinned.socket,pinned.coreId,"terminal.keep",{terminal:address,keep},()=>guard?.(before));
      if (await directory() !== before) throw Error("core-drift");
    },
    async sync(address:string,createdAt:number,keep:boolean):Promise<void> {
      const before = await directory();
      syncTerminalKeep(before,address,createdAt,keep);
      if (await directory() !== before) throw Error("core-drift");
    },
  };
}
export async function proveDeployOwner(site:Site, run:string, ports:{uid:number; run(argv:readonly string[]):Promise<{code:number;stdout:Buffer;stderr:Buffer}>; birth(pid:number):Promise<string|null>}):Promise<{label:string;pid:number;birth:string;route:{socket:string;coreId:string}}> {
  if (site.role !== "hub" || !uuid.test(run) || ports.uid !== process.getuid?.() || !isAbsolute(site.root) || resolve(site.root) !== site.root) throw Error("owner-unverified");
  const deploy = join(site.root,"roam","deploy"), ownerDir = join(deploy,"runs",run);
  for (const dir of [site.root,join(site.root,"roam"),deploy,join(deploy,"runs"),ownerDir]) privateDirectory(dir);
  const activeFile = join(deploy,"active.json"), ownerFile = join(ownerDir,"owner.json");
  const activeBytes = privateJsonBytes(activeFile,1024*1024), ownerBytes = privateJsonBytes(ownerFile,65536);
  const active = strictFleetJson(activeBytes) as {version?:unknown;run?:unknown;launch?:unknown;phase?:unknown;startedAt?:unknown;inputSha256?:unknown;input?:unknown;route?:unknown};
  const ack = strictFleetJson(ownerBytes) as {version?:unknown;run?:unknown;launch?:unknown;pid?:unknown;birth?:unknown};
  if (!exactKeys(active,["version","run","launch","phase","startedAt","inputSha256","input","route"]) || active.version !== 1 || active.run !== run || active.phase !== "starting" ||
      typeof active.launch !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(active.launch) ||
      !Number.isSafeInteger(active.startedAt) || (active.startedAt as number) < 0 || !active.input || typeof active.input !== "object" || Array.isArray(active.input) ||
      typeof active.inputSha256 !== "string" || !digest.test(active.inputSha256) || createHash("sha256").update(canonicalJson({input:active.input,route:active.route})).digest("hex") !== active.inputSha256 ||
      !exactKeys(active.route,["socket","coreId"]) || !exactKeys(ack,["version","run","launch","pid","birth"]) || ack.version !== 1 || ack.run !== run || ack.launch !== active.launch ||
      !Number.isSafeInteger(ack.pid) || (ack.pid as number) < 1 || !shortText(ack.birth)) throw Error("owner-unverified");
  const route = active.route as {socket:unknown;coreId:unknown};
  if (typeof route.socket !== "string" || !isAbsolute(route.socket) || resolve(route.socket) !== route.socket || typeof route.coreId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/.test(route.coreId)) throw Error("owner-unverified");
  const pid = ack.pid as number, birth = ack.birth as string, label = `com.spider.deploy.${run}`, domain = `gui/${ports.uid}/${label}`;
  const check = async () => {
    const result = await ports.run(["/bin/launchctl","print",domain]);
    const output = result.stdout.toString("utf8"), pids = [...output.matchAll(/\bpid\s*=\s*([1-9][0-9]*)/g)];
    return result.code === 0 && result.stdout.length <= 8*1024*1024 && output.includes(`${domain} = {`) && /\bstate\s*=\s*running\b/.test(output) && pids.length === 1 && Number(pids[0][1]) === pid && await ports.birth(pid) === birth;
  };
  if (!await check() || !privateJsonBytes(activeFile,1024*1024).equals(activeBytes) || !privateJsonBytes(ownerFile,65536).equals(ownerBytes) || !await check()) throw Error("owner-unverified");
  return {label,pid,birth,route:{socket:route.socket,coreId:route.coreId}};
}
export function parseCoreLockDescriptors(output:Buffer, pid:number):{path:string;dev:bigint;ino:bigint}[] {
  if (!Buffer.isBuffer(output) || output.length > 128*1024 || !Number.isSafeInteger(pid) || pid < 1 || !/\0\n*$/.test(output.toString("utf8"))) throw Error("core-unverified");
  const text = new TextDecoder("utf-8",{fatal:true}).decode(output), rows:{path:string;dev:bigint;ino:bigint}[] = [];
  let processSeen = false, file:{path?:string;dev?:string;ino?:string}|null = null;
  const finish = () => {
    if (!file?.path?.endsWith("/core.lock")) return;
    if (!isAbsolute(file.path) || resolve(file.path) !== file.path || /[\u0000-\u001f\u007f]/.test(file.path) || file.dev === undefined || file.ino === undefined ||
        !/^(?:0x[0-9a-fA-F]+|[0-9]+)$/.test(file.dev) || !/^(?:0x[0-9a-fA-F]+|[0-9]+)$/.test(file.ino)) throw Error("core-unverified");
    rows.push({path:file.path,dev:BigInt(file.dev),ino:BigInt(file.ino)});
  };
  for (const raw of text.split("\0")) {
    const field = raw.replace(/^\n+/,"");
    if (!field) continue;
    const key = field[0], value = field.slice(1);
    if (key === "p") {
      finish(); file = null;
      if (processSeen || !/^[1-9][0-9]*$/.test(value) || Number(value) !== pid) throw Error("core-unverified");
      processSeen = true;
    } else if (key === "f") {
      if (!processSeen || !value) throw Error("core-unverified");
      finish(); file = {};
    } else if (key === "n" || key === "D" || key === "i") {
      if (!file) throw Error("core-unverified");
      if (key === "n") { if (file.path !== undefined) throw Error("core-unverified"); file.path = value; }
      else {
        if (key === "D") { if (file.dev !== undefined) throw Error("core-unverified"); file.dev = value; }
        else { if (file.ino !== undefined) throw Error("core-unverified"); file.ino = value; }
      }
    } else throw Error("core-unverified");
  }
  finish();
  if (!processSeen) throw Error("core-unverified");
  return rows;
}
export function createCoreProbe(route:{socket:string;coreId:string}, manager:import("./maintenance-jobs").ManagerCommandPorts):{status():Promise<unknown>;birth(pid:number):Promise<string|null>;descriptors(pid:number):Promise<readonly {path:string;dev:bigint;ino:bigint}[]>} {
  if (!route || !isAbsolute(route.socket) || resolve(route.socket) !== route.socket || !shortText(route.coreId) || manager.uid !== process.getuid?.()) throw Error("core-unverified");
  const checkPid = async (pid:number) => {
    if (!Number.isSafeInteger(pid) || pid < 1) throw Error("core-unverified");
    if (manager.platform === "linux") {
      const st = lstatSync(`/proc/${pid}`);
      if (!st.isDirectory() || st.uid !== manager.uid) throw Error("core-unverified");
    } else {
      const result = await manager.run(["/bin/ps","-p",String(pid),"-o","uid="]);
      if (result.code !== 0 || result.stderr.length || result.stdout.toString("utf8").trim() !== String(manager.uid)) throw Error("core-unverified");
    }
  };
  return {
    status:() => callPinnedCore(route.socket,route.coreId,"server.status",{}),
    async birth(pid) {
      try {
        await checkPid(pid);
        if (manager.platform === "linux") {
          const text = readFileSync(`/proc/${pid}/stat`,"utf8"), end = text.lastIndexOf(")");
          if (end < 0 || text.length > 65536) return null;
          const fields = text.slice(end+2).trim().split(/\s+/);
          return fields[0] !== "Z" && /^[0-9]+$/.test(fields[19] ?? "") ? `linux:${fields[19]}` : null;
        }
        const result = await manager.run(["/bin/ps","-p",String(pid),"-o","lstart="]), value = result.stdout.toString("utf8").trim();
        return result.code === 0 && !result.stderr.length && shortText(value) ? `posix:${value}` : null;
      } catch { return null; }
    },
    async descriptors(pid) {
      await checkPid(pid);
      if (manager.platform === "darwin") {
        const result = await manager.run(["/usr/sbin/lsof","-nP","-a","-p",String(pid),"-F0pfinD"]);
        if (result.code !== 0 || result.stderr.length) throw Error("core-unverified");
        return parseCoreLockDescriptors(result.stdout,pid);
      }
      const directory = `/proc/${pid}/fd`, names = readdirSync(directory);
      if (names.length > 4096 || names.some(name => !/^[0-9]+$/.test(name))) throw Error("core-unverified");
      const rows:{path:string;dev:bigint;ino:bigint}[] = [];
      for (const name of names) {
        const fd = join(directory,name);
        let path:string;
        try { path = readlinkSync(fd); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; throw error; }
        if (!path.endsWith("/core.lock")) continue;
        const st = statSync(fd,{bigint:true});
        if (!st.isFile() || st.uid !== BigInt(manager.uid)) throw Error("core-unverified");
        rows.push({path,dev:st.dev,ino:st.ino});
      }
      return rows;
    },
  };
}
export async function proveCoreDirectory(route:{socket:string;coreId:string}, ports:{status():Promise<unknown>;birth(pid:number):Promise<string|null>;descriptors(pid:number):Promise<readonly {path:string;dev:bigint;ino:bigint}[]>}):Promise<string> {
  if (!route || !isAbsolute(route.socket) || resolve(route.socket) !== route.socket || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/.test(route.coreId)) throw Error("core-unverified");
  const first = await ports.status() as {core?:{id?:unknown};pid?:unknown};
  if (!first || first.core?.id !== route.coreId || !Number.isSafeInteger(first.pid) || (first.pid as number) < 1) throw Error("core-unverified");
  const pid = first.pid as number, birth = await ports.birth(pid);
  if (!shortText(birth)) throw Error("core-unverified");
  const select = (rows:readonly {path:string;dev:bigint;ino:bigint}[]) => {
    const matches = rows.filter(row => typeof row.path === "string" && row.path.endsWith("/core.lock"));
    if (matches.length !== 1 || typeof matches[0].dev !== "bigint" || typeof matches[0].ino !== "bigint") throw Error("core-unverified");
    return matches[0];
  };
  const held = select(await ports.descriptors(pid)), stateDir = dirname(held.path);
  if (!isAbsolute(held.path) || resolve(held.path) !== held.path || realpathSync(held.path) !== held.path) throw Error("core-unverified");
  privateDirectory(stateDir);
  const readLock = () => {
    const fd = openSync(held.path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    try {
      const before = fstatSync(fd,{bigint:true});
      if (!before.isFile() || before.uid !== BigInt(process.getuid?.() ?? -1) || before.nlink !== 1n || (before.mode & 0o7000n) !== 0n || before.size > 4096n || before.dev !== held.dev || before.ino !== held.ino) throw Error("core-unverified");
      const bytes = readFileSync(fd), after = fstatSync(fd,{bigint:true}), named = lstatSync(held.path,{bigint:true});
      if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size || before.mtimeNs !== after.mtimeNs ||
          named.dev !== before.dev || named.ino !== before.ino || named.uid !== before.uid || named.nlink !== 1n || bytes.toString("utf8") !== route.socket) throw Error("core-unverified");
      return bytes;
    } finally { closeSync(fd); }
  };
  // Herdr creates core.json 0644 (0664 under a 002 umask). The verified 0700
  // state directory keeps other users out, so require owner and one link only.
  const lock = readLock(), identityFile = join(stateDir,"core.json"), identity = privateJsonBytes(identityFile,65536,true);
  const core = strictFleetJson(identity) as {id?:unknown};
  if (!core || core.id !== route.coreId) throw Error("core-unverified");
  const later = await ports.status() as {core?:{id?:unknown};pid?:unknown}, again = select(await ports.descriptors(pid));
  if (!later || later.core?.id !== route.coreId || later.pid !== pid || await ports.birth(pid) !== birth || again.path !== held.path || again.dev !== held.dev || again.ino !== held.ino ||
      !readLock().equals(lock) || !privateJsonBytes(identityFile,65536,true).equals(identity)) throw Error("core-unverified");
  return stateDir;
}
export function syncTerminalKeep(stateDir:string, address:string, createdAt:number, keep:boolean):void {
  const id = registryId(address);
  if (!isAbsolute(stateDir) || resolve(stateDir) !== stateDir || !Number.isSafeInteger(createdAt) || createdAt < 1 || typeof keep !== "boolean") throw Error("terminal-unverified");
  privateDirectory(stateDir);
  const file = join(stateDir,"terminals.json"), before = privateJsonBytes(file,8*1024*1024,true);
  const value = strictFleetJson(before) as {next_id?:unknown;terminals?:unknown};
  if (!value || !Number.isSafeInteger(value.next_id) || (value.next_id as number) <= id || !value.terminals || typeof value.terminals !== "object" || Array.isArray(value.terminals) ||
      !Object.hasOwn(value.terminals,id)) throw Error("terminal-unverified");
  const terminal = (value.terminals as Record<string,unknown>)[id] as {address?:unknown;created_ms?:unknown;keep?:unknown};
  if (!terminal || terminal.address !== address || terminal.created_ms !== createdAt || terminal.keep !== keep) throw Error("terminal-unverified");
  const registry = openSync(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try {
    const opened = fstatSync(registry,{bigint:true}), named = lstatSync(file,{bigint:true});
    if (!opened.isFile() || opened.uid !== BigInt(process.getuid?.() ?? -1) || opened.nlink !== 1n || (opened.mode & 0o7000n) !== 0n ||
        opened.dev !== named.dev || opened.ino !== named.ino || !readFileSync(registry).equals(before)) throw Error("terminal-drift");
    fsyncSync(registry);
    const after = fstatSync(registry,{bigint:true}), path = lstatSync(file,{bigint:true});
    if (opened.dev !== after.dev || opened.ino !== after.ino || opened.size !== after.size || opened.mtimeNs !== after.mtimeNs || opened.ctimeNs !== after.ctimeNs ||
        path.dev !== opened.dev || path.ino !== opened.ino || path.uid !== opened.uid || path.mode !== opened.mode || path.nlink !== 1n) throw Error("terminal-drift");
  } finally { closeSync(registry); }
  const directory = openSync(stateDir,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
  try {
    const opened = fstatSync(directory), named = lstatSync(stateDir);
    if (!opened.isDirectory() || opened.uid !== process.getuid?.() || opened.dev !== named.dev || opened.ino !== named.ino || (opened.mode & 0o7777) !== 0o700) throw Error("terminal-unverified");
    fsyncSync(directory);
  } finally { closeSync(directory); }
  if (!privateJsonBytes(file,8*1024*1024,true).equals(before)) throw Error("terminal-drift");
}
export async function inspectManagerRestarters(root:string, jobs:readonly import("./maintenance-jobs").Job[], manager:import("./maintenance-jobs").ManagerCommandPorts):Promise<RestarterRecord[]> {
  if (!isAbsolute(root) || resolve(root) !== root || realpathSync(root) !== root || !isAbsolute(manager.directory) || resolve(manager.directory) !== manager.directory ||
      realpathSync(manager.directory) !== manager.directory || manager.uid !== process.getuid?.() || !Array.isArray(jobs) || jobs.length > 32) throw Error("manager-unverified");
  const run = async (argv:readonly string[]) => {
    const result = await manager.run(argv);
    if (!Buffer.isBuffer(result.stdout) || !Buffer.isBuffer(result.stderr) || result.stdout.length > 128*1024 || result.stderr.length > 128*1024) throw Error("manager-unverified");
    return {...result,out:new TextDecoder("utf-8",{fatal:true}).decode(result.stdout),err:new TextDecoder("utf-8",{fatal:true}).decode(result.stderr)};
  };
  const disabled = new Map<string,boolean>();
  if (manager.platform === "darwin" && jobs.length) {
    const result = await run(["/bin/launchctl","print-disabled",`gui/${manager.uid}`]);
    if (result.code !== 0 || !/^\s*disabled services = \{\s*$/m.test(result.out) || !/^\s*}\s*$/m.test(result.out)) throw Error("manager-unverified");
    for (const line of result.out.split(/\r?\n/)) {
      if (!line.trim() || /^\s*disabled services = \{\s*$/.test(line) || /^\s*}\s*$/.test(line)) continue;
      const match = /^\s*"([A-Za-z0-9][A-Za-z0-9_.@:-]{0,254})"\s*=>\s*(enabled|disabled)\s*$/.exec(line);
      if (!match || disabled.has(match[1])) throw Error("manager-unverified");
      disabled.set(match[1],match[2] === "disabled");
    }
  }
  const rows:RestarterRecord[] = [], seen = new Set<string>();
  for (const job of jobs) {
    if (!job || !/^[A-Za-z0-9][A-Za-z0-9_.@:-]{0,254}$/.test(job.label) || seen.has(job.label) || !digest.test(job.definitionSha256) ||
        manager.platform === "linux" && !["supervisor","supervisor-v0"].includes(job.mode) || manager.platform === "darwin" && !["hub","hub-v0"].includes(job.mode)) throw Error("manager-unverified");
    seen.add(job.label);
    const file = join(manager.directory,manager.platform === "darwin" ? `${job.label}.plist` : job.label);
    const fd = openSync(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    let definition:string;
    try {
      const before = fstatSync(fd,{bigint:true});
      if (!before.isFile() || before.uid !== BigInt(manager.uid) || before.nlink !== 1n || (before.mode & 0o022n) !== 0n || before.size > 65536n) throw Error("manager-unverified");
      const bytes = readFileSync(fd), after = fstatSync(fd,{bigint:true}), named = lstatSync(file,{bigint:true});
      if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs ||
          named.dev !== before.dev || named.ino !== before.ino || createHash("sha256").update(bytes).digest("hex") !== job.definitionSha256) throw Error("manager-unverified");
      definition = new TextDecoder("utf-8",{fatal:true}).decode(bytes);
    } finally { closeSync(fd); }
    let enabled:boolean, loaded:boolean, active:boolean, masked = false, queued = false, recovery:boolean;
    if (manager.platform === "linux") {
      const result = await run(["/usr/bin/systemctl","--user","show",job.label,"--property=Id,UnitFileState,LoadState,ActiveState,MainPID,Job,Restart","--all"]);
      if (result.code !== 0) throw Error("manager-unverified");
      const fields:Record<string,string> = Object.create(null);
      for (const line of result.out.trimEnd().split("\n")) {
        const at = line.indexOf("=");
        if (at < 1 || Object.hasOwn(fields,line.slice(0,at))) throw Error("manager-unverified");
        fields[line.slice(0,at)] = line.slice(at+1);
      }
      if (fields.Id !== job.label || !["enabled","disabled","masked"].includes(fields.UnitFileState) || !["loaded","masked"].includes(fields.LoadState) ||
          !["active","inactive","failed"].includes(fields.ActiveState) || !/^(?:0|[1-9][0-9]*)$/.test(fields.MainPID ?? "") || fields.Job === undefined ||
          !["no","always","on-success","on-failure","on-abnormal","on-watchdog","on-abort"].includes(fields.Restart)) throw Error("manager-unverified");
      active = fields.ActiveState === "active"; loaded = fields.LoadState === "loaded"; enabled = fields.UnitFileState === "enabled"; masked = fields.UnitFileState === "masked";
      queued = fields.Job !== ""; recovery = (loaded || active) && fields.Restart !== "no";
      if (active !== job.active || Number(fields.MainPID) !== (job.pid ?? 0)) throw Error("manager-unverified");
    } else {
      if (!disabled.has(job.label)) throw Error("manager-unverified");
      enabled = !disabled.get(job.label)!;
      const result = await run(["/bin/launchctl","print",`gui/${manager.uid}/${job.label}`]);
      if (result.code === 113 && /could not find (?:the |specified )?service\b|\bnot loaded\b|\bno such process\b/i.test(result.err)) { loaded = false; active = false; }
      else {
        if (result.code !== 0) throw Error("manager-unverified");
        const states = [...result.out.matchAll(/^\tstate = (.*)$/gm)], pids = [...result.out.matchAll(/^\tpid = ([1-9][0-9]*)$/gm)];
        if (states.length !== 1 || !["running","waiting","not running"].includes(states[0][1])) throw Error("manager-unverified");
        loaded = true; active = states[0][1] === "running";
        if (active && (pids.length !== 1 || Number(pids[0][1]) !== job.pid) || !active && pids.length) throw Error("manager-unverified");
      }
      const keep = [...definition.matchAll(/<key>KeepAlive<\/key>\s*<(true|false)\s*\/>/g)];
      if (keep.length !== 1 || active !== job.active) throw Error("manager-unverified");
      recovery = loaded && keep[0][1] === "true";
    }
    rows.push({id:`${manager.platform}:${job.label}`,label:job.label,kind:"service",definition,identity:`${job.mode}:${job.definitionSha256}`,owned:true,session:null,
      enabled,loaded,active,masked,queued,recovery,pid:job.pid,birth:job.birth});
  }
  return rows.sort((a,b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}
export function createServiceRestarter(root:string, manager:ManagerCommandPorts, jobs:()=>Promise<readonly Job[]>):{capture():Promise<RestarterRecord[]>;inhibit(prior:RestarterRecord):Promise<void>;restore(prior:RestarterRecord):Promise<void>} {
  const capture = async () => inspectManagerRestarters(root,await jobs(),manager);
  const identity = (row:RestarterRecord) => ({id:row.id,label:row.label,kind:row.kind,definition:row.definition,identity:row.identity,owned:row.owned,session:row.session,masked:row.masked});
  const change = async (prior:RestarterRecord, restoring:boolean) => {
    if (!exactKeys(prior,["id","label","kind","definition","identity","owned","session","enabled","loaded","active","masked","queued","recovery","pid","birth"]) ||
        prior.kind !== "service" || prior.owned !== true || prior.session !== null || typeof prior.label !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.@:-]{0,254}$/.test(prior.label) ||
        prior.id !== `${manager.platform}:${prior.label}` || typeof prior.definition !== "string" || !shortText(prior.identity) ||
        ![prior.enabled,prior.loaded,prior.active,prior.masked,prior.queued,prior.recovery].every(value => typeof value === "boolean") ||
        (prior.active ? !Number.isSafeInteger(prior.pid) || (prior.pid ?? 0) < 1 || !shortText(prior.birth) : prior.pid !== null || prior.birth !== null) ||
        prior.queued || prior.recovery || prior.masked && prior.enabled) throw Error("manager-unverified");
    const before = (await capture()).find(row => row.id === prior.id);
    if (!before || canonicalJson(identity(before)) !== canonicalJson(identity(prior)) || before.queued || before.recovery || before.loaded !== prior.loaded ||
        before.active !== prior.active || manager.platform === "darwin" && before.loaded || !restoring && canonicalJson(before) !== canonicalJson(prior)) throw Error("manager-drift");
    const enabled = restoring ? prior.enabled : false;
    if (before.enabled === enabled) return;
    if (restoring && before.enabled) throw Error("manager-drift");
    const verb = enabled ? "enable" : "disable";
    const argv = manager.platform === "linux" ? ["/usr/bin/systemctl","--user",verb,prior.label] : ["/bin/launchctl",verb,`gui/${manager.uid}/${prior.label}`];
    const result = await manager.run(argv);
    if (result.code !== 0 || !Buffer.isBuffer(result.stdout) || !Buffer.isBuffer(result.stderr) || result.stdout.length > 128*1024 || result.stderr.length > 128*1024) throw Error("manager-unavailable");
    const after = (await capture()).find(row => row.id === prior.id);
    if (!after || canonicalJson(identity(after)) !== canonicalJson(identity(before)) || after.enabled !== enabled || after.loaded !== before.loaded || after.active !== before.active ||
        after.pid !== before.pid || after.birth !== before.birth || after.queued || after.recovery) throw Error("manager-drift");
  };
  return {capture, inhibit:prior => change(prior,false), restore:prior => change(prior,true)};
}
export function createSystemdTimerRestarter(manager:ManagerCommandPorts, target:{label:string;service:string;path:string}):{capture():Promise<RestarterRecord>;inhibit(prior:RestarterRecord):Promise<void>;restore(prior:RestarterRecord):Promise<void>} {
  if (manager.platform !== "linux" || manager.uid !== process.getuid?.() || !isAbsolute(manager.directory) || resolve(manager.directory) !== manager.directory ||
      realpathSync(manager.directory) !== manager.directory || !/^[A-Za-z0-9][A-Za-z0-9_.@:-]{0,247}\.timer$/.test(target.label) ||
      !/^[A-Za-z0-9][A-Za-z0-9_.@:-]{0,245}\.service$/.test(target.service) || target.path !== join(manager.directory,target.label)) throw Error("timer-unverified");
  const directory = () => {
    const info = lstatSync(manager.directory,{bigint:true});
    if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== BigInt(manager.uid) || (info.mode & 0o022n) !== 0n || realpathSync(manager.directory) !== manager.directory) throw Error("timer-unverified");
    return info;
  };
  const definition = () => {
    const fd = openSync(target.path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    try {
      const before = fstatSync(fd,{bigint:true});
      if (!before.isFile() || before.uid !== BigInt(manager.uid) || before.nlink !== 1n || (before.mode & 0o022n) !== 0n || before.size > 65536n) throw Error("timer-unverified");
      const bytes = readFileSync(fd), after = fstatSync(fd,{bigint:true}), named = lstatSync(target.path,{bigint:true});
      if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs ||
          named.dev !== before.dev || named.ino !== before.ino || named.nlink !== 1n || named.mode !== before.mode || named.uid !== before.uid) throw Error("timer-unverified");
      const text = new TextDecoder("utf-8",{fatal:true}).decode(bytes);
      if (text.includes("\0") || !Buffer.from(text).equals(bytes)) throw Error("timer-unverified");
      return {text,dev:before.dev,ino:before.ino,size:before.size,mtime:before.mtimeNs,ctime:before.ctimeNs};
    } finally { closeSync(fd); }
  };
  const capture = async ():Promise<RestarterRecord> => {
    const first = directory(), original = definition(), text = original.text;
    const result = await manager.run(["/usr/bin/systemctl","--user","show",target.label,"--property=Id,UnitFileState,LoadState,ActiveState,FragmentPath,DropInPaths,NeedDaemonReload,Transient,Job,Unit","--all"]);
    if (result.code !== 0 || !Buffer.isBuffer(result.stdout) || !Buffer.isBuffer(result.stderr) || result.stdout.length > 128*1024 || result.stderr.length > 4096) throw Error("timer-unverified");
    const fields:Record<string,string> = Object.create(null);
    for (const line of new TextDecoder("utf-8",{fatal:true}).decode(result.stdout).trimEnd().split("\n")) {
      const pos = line.indexOf("=");
      if (pos < 1 || Object.hasOwn(fields,line.slice(0,pos))) throw Error("timer-unverified");
      fields[line.slice(0,pos)] = line.slice(pos+1);
    }
    if (!exactKeys(fields,["Id","UnitFileState","LoadState","ActiveState","FragmentPath","DropInPaths","NeedDaemonReload","Transient","Job","Unit"]) ||
        fields.Id !== target.label || fields.Unit !== target.service || fields.FragmentPath !== target.path || fields.DropInPaths !== "" || fields.NeedDaemonReload !== "no" || fields.Transient !== "no" ||
        !["enabled","disabled","masked"].includes(fields.UnitFileState) || !["loaded","masked"].includes(fields.LoadState) || !["active","inactive","failed"].includes(fields.ActiveState)) throw Error("timer-unverified");
    const later = definition();
    if (original.text !== later.text || original.dev !== later.dev || original.ino !== later.ino || original.size !== later.size || original.mtime !== later.mtime || original.ctime !== later.ctime) throw Error("timer-unverified");
    const last = directory();
    if (first.dev !== last.dev || first.ino !== last.ino || first.mode !== last.mode || first.uid !== last.uid) throw Error("timer-unverified");
    const enabled = fields.UnitFileState === "enabled", active = fields.ActiveState === "active", masked = fields.UnitFileState === "masked";
    return {id:`linux-timer:${target.label}`,label:target.label,kind:"timer",definition:text,identity:`systemd-timer:${target.service}:${createHash("sha256").update(text).digest("hex")}`,
      owned:true,session:null,enabled,loaded:fields.LoadState === "loaded",active,masked,queued:fields.Job !== "",recovery:enabled || active,pid:null,birth:null};
  };
  const stable = (row:RestarterRecord) => ({id:row.id,label:row.label,kind:row.kind,definition:row.definition,identity:row.identity,owned:row.owned,session:row.session,loaded:row.loaded,masked:row.masked,pid:row.pid,birth:row.birth});
  const checkPrior = (prior:RestarterRecord) => {
    if (!exactKeys(prior,["id","label","kind","definition","identity","owned","session","enabled","loaded","active","masked","queued","recovery","pid","birth"]) ||
        prior.kind !== "timer" || prior.id !== `linux-timer:${target.label}` || prior.label !== target.label || prior.owned !== true || prior.session !== null || prior.pid !== null || prior.birth !== null ||
        ![prior.enabled,prior.loaded,prior.active,prior.masked,prior.queued,prior.recovery].every(value => typeof value === "boolean") || prior.queued || prior.masked && prior.enabled || prior.recovery !== (prior.enabled || prior.active)) throw Error("timer-unverified");
  };
  const command = async (verb:"enable"|"disable"|"stop") => {
    const result = await manager.run(["/usr/bin/systemctl","--user",verb,target.label]);
    if (result.code !== 0 || !Buffer.isBuffer(result.stdout) || !Buffer.isBuffer(result.stderr) || result.stdout.length > 128*1024 || result.stderr.length > 128*1024) throw Error("timer-unavailable");
  };
  return {
    capture,
    async inhibit(prior) {
      checkPrior(prior);
      let current = await capture();
      if (canonicalJson(current) !== canonicalJson(prior)) throw Error("timer-drift");
      if (current.enabled) {
        await command("disable");
        const after = await capture();
        if (canonicalJson(stable(after)) !== canonicalJson(stable(current)) || after.enabled || after.active !== current.active || after.queued) throw Error("timer-drift");
        current = after;
      }
      if (current.active) {
        await command("stop");
        const after = await capture();
        if (canonicalJson(stable(after)) !== canonicalJson(stable(current)) || after.enabled || after.active || after.queued) throw Error("timer-drift");
      }
    },
    async restore(prior) {
      checkPrior(prior);
      const before = await capture();
      if (canonicalJson(stable(before)) !== canonicalJson(stable(prior)) || before.queued || before.active || before.enabled && !prior.enabled) throw Error("timer-drift");
      if (before.enabled === prior.enabled) return;
      await command("enable");
      const after = await capture();
      if (canonicalJson(stable(after)) !== canonicalJson(stable(prior)) || after.enabled !== prior.enabled || after.active || after.queued) throw Error("timer-drift");
    },
  };
}
export type CrontabState = {kind:"absent"}|{kind:"present";content:string};
export function createCrontabRestarter(manager:ManagerCommandPorts):{capture():Promise<CrontabState>;inhibit(prior:CrontabState):Promise<void>;restore(prior:CrontabState):Promise<void>} {
  const valid = (value:unknown):value is CrontabState => {
    if (exactKeys(value,["kind"]) && (value as CrontabState).kind === "absent") return true;
    if (!exactKeys(value,["kind","content"])) return false;
    const row = value as {kind:unknown;content:unknown};
    return row.kind === "present" && typeof row.content === "string" && !row.content.includes("\0") && Buffer.byteLength(row.content) <= 65536 && new TextDecoder("utf-8",{fatal:true}).decode(Buffer.from(row.content)) === row.content;
  };
  const capture = async ():Promise<CrontabState> => {
    const result = await manager.run(["/usr/bin/crontab","-l"]);
    if (!Number.isSafeInteger(result.code) || !Buffer.isBuffer(result.stdout) || !Buffer.isBuffer(result.stderr) || result.stdout.length > 65536 || result.stderr.length > 4096) throw Error("crontab-unavailable");
    const decode = new TextDecoder("utf-8",{fatal:true}), out = decode.decode(result.stdout), err = decode.decode(result.stderr).trim();
    if (result.code === 1 && out === "" && /^(?:crontab:\s*)?no crontab for [^\r\n]+$/i.test(err)) return {kind:"absent"};
    if (result.code !== 0 || err || out.includes("\0") || !Buffer.from(out).equals(result.stdout)) throw Error("crontab-unavailable");
    return {kind:"present",content:out};
  };
  const effect = async (argv:readonly string[],input?:Buffer) => {
    const result = await manager.run(argv,input);
    if (result.code !== 0 || !Buffer.isBuffer(result.stdout) || !Buffer.isBuffer(result.stderr) || result.stdout.length || result.stderr.length) throw Error("crontab-unavailable");
  };
  return {
    capture,
    async inhibit(prior) {
      if (!valid(prior) || canonicalJson(await capture()) !== canonicalJson(prior)) throw Error("crontab-drift");
      if (prior.kind === "absent") return;
      await effect(["/usr/bin/crontab","-r"]);
      if ((await capture()).kind !== "absent") throw Error("crontab-drift");
    },
    async restore(prior) {
      if (!valid(prior)) throw Error("crontab-invalid");
      const current = await capture();
      if (canonicalJson(current) === canonicalJson(prior)) return;
      if (prior.kind !== "present" || current.kind !== "absent") throw Error("crontab-drift");
      await effect(["/usr/bin/crontab","-"],Buffer.from(prior.content));
      if (canonicalJson(await capture()) !== canonicalJson(prior)) throw Error("crontab-drift");
    },
  };
}
export async function inspectCrontab(manager:import("./maintenance-jobs").ManagerCommandPorts):Promise<readonly string[]> {
  try {
    const result = await manager.run(["/usr/bin/crontab","-l"]);
    if (!Buffer.isBuffer(result.stdout) || !Buffer.isBuffer(result.stderr) || result.stdout.length > 128*1024 || result.stderr.length > 4096) return ["crontab-unavailable"];
    const decode = new TextDecoder("utf-8",{fatal:true}), out = decode.decode(result.stdout), err = decode.decode(result.stderr).trim();
    if (result.code === 1 && out === "" && /^(?:crontab:\s*)?no crontab for [^\r\n]+$/i.test(err)) return [];
    if (result.code !== 0 || err || out.includes("\0")) return ["crontab-unavailable"];
    return out.split(/\r?\n/).some(line => line.trim() && !line.trimStart().startsWith("#")) ? ["crontab-active"] : [];
  } catch { return ["crontab-unavailable"]; }
}
export function pinnedPanes(site:Site,route:PinnedCoreRoute,boot:()=>Promise<string>,
  client:ReturnType<typeof pinnedKeepClient>,probe:ReturnType<typeof createCoreProbe>):TerminalPorts {
  const registryAt = (dir:string) => strictFleetJson(privateJsonBytes(join(dir,"terminals.json"),8*1024*1024,true)) as {
    terminals:Record<string,Record<string,unknown>>;holder_pids:Record<string,number>;
  };
  const attached = async (instance:string,pid:number) => {
    const status = await probe.status() as {core:{id:string};holders:{instance:string;pid:number;terminals:number}[]};
    return status.core.id===route.coreId && Array.isArray(status.holders) && status.holders.length<=4096 &&
      status.holders.some(h=>h.instance===instance && h.pid===pid && h.terminals>0) && !!await probe.birth(pid);
  };
  return {
    ...client,
    async roster() {
      // Use the pinned core only. A full census also queries the service being stopped.
      const root = join(site.root,"herdr"), bindings = [];
      const records = await createProcessPresence(root).list(), currentBoot = await boot();
      const associations = await createTerminalRegistry(root).list((_file,error)=>{throw error;});
      if (records.length>4096 || associations.length>4096) throw Error("terminal-unverified");
      const current = await this.snapshot();
      for (const record of records) {
        if (record.kind!=="top-level") continue;
        const owner = await probeLocalProcess(record.pid);
        if (owner.kind==="absent" || owner.kind==="live" && owner.startIdentity!==record.startIdentity) continue;
        const session = record.sessionId, address = record.hcAddress;
        if (owner.kind!=="live" || !owner.pi || !session || !address || !record.sessionFile) throw Error("terminal-unverified");
        const matches = associations.filter(a=>a.owner.sessionId===session && a.owner.terminal.address===address);
        const association = matches[0], terminal = association?.owner.terminal;
        if (matches.length!==1 || terminal.coreId!==route.coreId || terminal.socket!==route.socket || association.environment.agentDirectory!==site.agentDir ||
            association.owner.sessionFile!==record.sessionFile) throw Error("terminal-unverified");
        const pane = current.find(t=>t.address===address);
        if (!pane?.live || !pane.holder || !pane.pid) throw Error("terminal-unverified");
        const birth = await probe.birth(pane.pid);
        if (!birth || await probe.birth(record.pid)!==owner.startIdentity) throw Error("terminal-unverified");
        if (pane.pid!==record.pid) {
          const tree = await localProcessTree(pane.pid,{verifyAncestry:true,targetPid:record.pid});
          if (!tree.descendants.some(m=>m.pid===record.pid && m.startIdentity===owner.startIdentity && m.ancestryVerified!==false)) throw Error("terminal-unverified");
        }
        const lock = await inspectIdLock(root,session);
        if (!lock || lock.pendingOperationId!==null || lock.bootId!==currentBoot || lock.identity.pid!==record.pid || lock.identity.startIdentity!==owner.startIdentity ||
            await probe.birth(pane.pid)!==birth || await probe.birth(record.pid)!==owner.startIdentity) throw Error("terminal-unverified");
        bindings.push({address,createdAt:pane.createdAt,pid:pane.pid,birth,session,ownerPid:record.pid,ownerBirth:owner.startIdentity});
      }
      return bindings;
    },
    async snapshot() {
      const dir = await proveCoreDirectory(route,probe);
      const raw = await client.snapshot() as {seq:number;channel:null;terminals:Record<string,unknown>[]};
      if (!Number.isSafeInteger(raw.seq) || raw.seq<0 || raw.channel!==null || !Array.isArray(raw.terminals) || raw.terminals.length>4096) throw Error("terminal-unverified");
      const registry = registryAt(dir);
      const holders = new Map<string,boolean>(), rows:Awaited<ReturnType<TerminalPorts["snapshot"]>>=[];
      for (const row of raw.terminals) {
        const id = row.address;
        if (typeof id!=="string") throw Error("terminal-unverified");
        if (id.includes("/")) continue;
        if (!registryId(id) || (row.state!=="live" && row.state!=="finished") || typeof row.keep!=="boolean" || typeof row.created_ms!=="number" ||
            row.pid!==null && typeof row.pid!=="number") throw Error("terminal-unverified");
        const saved = registry.terminals[registryId(id)], key = saved?.holder;
        if (!saved || saved.address!==id || saved.created_ms!==row.created_ms || saved.pid!==row.pid || saved.state!==row.state || saved.keep!==row.keep) throw Error("terminal-drift");
        if (typeof key==="string" && !holders.has(key)) holders.set(key,await attached(key,registry.holder_pids?.[key] as number));
        rows.push({address:id,createdAt:row.created_ms,pid:row.pid,live:row.state==="live",keep:row.keep,holder:typeof key==="string" && holders.get(key)===true && !row.reason});
      }
      if (Object.values(registry.terminals).some(t=>t.state==="live" && !rows.some(r=>r.address===t.address))) throw Error("terminal-drift");
      return rows;
    },
    async setKeep(address,keep,expected) {
      const dir = await proveCoreDirectory(route,probe), id = registryId(address);
      const registry = registryAt(dir), key = registry.terminals[id]?.holder;
      if (typeof key!=="string" || !key || !await attached(key,registry.holder_pids[key]) ||
          await probe.birth(expected.pid)!==expected.birth || !keep && await probe.birth(expected.ownerPid)!==expected.ownerBirth) throw Error("terminal-unverified");
      // The core can finish an orphan on keep-off. Recheck attachment after hello, just before sending.
      await client.setKeep(address,keep,before=>{
        if (before!==dir) throw Error("core-drift");
        const current = registryAt(dir), t = current.terminals[id];
        if (!t || t.address!==address || t.created_ms!==expected.createdAt || t.pid!==expected.pid || t.state!=="live" || t.reason ||
            t.keep!==(!keep) || t.holder!==key || current.holder_pids[key]!==registry.holder_pids[key]) throw Error("terminal-drift");
      });
    },
  };
}
export function createPlatformRestarterPorts(site:Site, route:{socket:string;coreId:string}, sources:CompatibleSources):RestarterPorts {
  if (!isMachineId(site.machine) || !isAbsolute(site.root) || resolve(site.root) !== site.root || !isAbsolute(route.socket) || resolve(route.socket) !== route.socket || !shortText(route.coreId)) throw Error("restarter-unverified");
  const bound = canonicalJson(site), manager = sources.manager;
  return {
    compatible(target,protectedJobs) {
      if (canonicalJson(target)!==bound) throw Error("restarter-unverified");
      return compatibleControl(site,route,{
        ...sources,
        // Deferred recovery may reload idle jobs, never a missing manager.
        manager:protectedJobs ? {...manager,run(argv,input,timeout) {
          const start = manager.platform==="linux" ? argv[2]==="start" : argv[1]==="bootstrap";
          if (start && protectedJobs.has(basename(argv[3],".plist"))) throw Error("restarter-drift");
          return manager.run(argv,input,timeout);
        }} : manager,
        terminals:sources.terminals ?? pinnedPanes(site,route,()=>sources.boot(),pinnedKeepClient(route,manager),createCoreProbe(route,manager)),
        owner:sources.owner ?? (async run=>{
          const proof = await proveDeployOwner(site,run,{uid:manager.uid,run:argv=>manager.run(argv),birth:pid=>createCoreProbe(route,manager).birth(pid)});
          if (proof.route.socket!==route.socket || proof.route.coreId!==route.coreId) throw Error("owner-unverified");
          return {label:proof.label,pid:proof.pid,birth:proof.birth};
        }),
        config() {
          const file = join(site.root,"roam","deploy","restarters.json");
          try { lstatSync(file); } catch (error) { if ((error as NodeJS.ErrnoException).code==="ENOENT") return null; throw error; }
          return privateJsonBytes(file,65536);
        },
        write:writeArtifact,bytes:readArtifactBytes,
        generation:(site,ref,from,journal)=>readJournal(site,ref,from,journal,true),
      });
    },
    async inventory(target,run) {
      if (canonicalJson(target) !== bound || !uuid.test(run)) throw Error("restarter-unverified");
      const unknown = ["core-unverified","herdr-terminal-keep","other-restarter-kinds"], entries:RestarterRecord[] = [];
      let boot = "unavailable", owner:RestarterInventory["owner"] = null;
      try { boot = await sources.boot(); if (!shortText(boot)) throw Error("boot-unavailable"); } catch { boot = "unavailable"; unknown.push("boot-unavailable"); }
      try {
        const jobs = await createManagerJobs(manager).observeJobs(site.root);
        entries.push(...await inspectManagerRestarters(site.root,jobs,manager));
        if (jobs.length) unknown.push("manager-inhibition");
      } catch { unknown.push("manager-unavailable"); }
      unknown.push(...await inspectCrontab(manager));
      if (site.role === "hub") {
        try {
          const proof = await proveDeployOwner(site,run,{uid:manager.uid,run:argv => manager.run(argv),birth:pid => createCoreProbe(route,manager).birth(pid)});
          if (proof.route.socket !== route.socket || proof.route.coreId !== route.coreId) throw Error("owner-unverified");
          owner = {label:proof.label,pid:proof.pid,birth:proof.birth};
        } catch { unknown.push("deploy-owner-unverified"); }
      }
      return {machine:site.machine,boot,core:{id:route.coreId,socket:route.socket},owner,unknown:[...new Set(unknown)].sort(),entries};
    },
    async inhibit() { throw Error("restarter-unknown"); },
    async restore() { throw Error("restarter-unknown"); },
  };
}
function localRestarterControl(site:Site, route:PinnedCoreRoute) {
  const manager = createDeployManagerPorts(site);
  const boot = async () => {
    let value:string;
    if (manager.platform === "linux") value = readFileSync("/proc/sys/kernel/random/boot_id","utf8").trim();
    else {
      const result = await manager.run(["/usr/sbin/sysctl","-n","kern.bootsessionuuid"]);
      if (result.code !== 0 || result.stderr.length || result.stdout.length > 1024) throw Error("boot-unavailable");
      value = result.stdout.toString("utf8").trim();
    }
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value)) throw Error("boot-unavailable");
    return value;
  };
  return createRestarterControl(createPlatformRestarterPorts(site,route,{manager,boot}));
}
export type RestarterSnapshot = Artifact & {strictness:RestarterStrictness};
function strictMode(strict:RestarterStrictness) {
  if (strict!=="compatible" && strict!=="migration") throw Error("invalid-strictness");
  return strict;
}
export async function restarters(site:Site,route:PinnedCoreRoute,at:Location,strict:RestarterStrictness):Promise<RestarterSnapshot> {
  return localRestarterControl(site,route).restarters(site,at,strict);
}
export async function inhibit(site:Site,prior:Artifact,from:Location,route:PinnedCoreRoute,at:Location,strict:RestarterStrictness):Promise<InhibitResult> {
  try { return await localRestarterControl(site,route).inhibit(site,prior,from,at,strict); }
  catch { return {strictness:strictMode(strict),check:{ok:false,reason:"observe"},journal:null}; }
}
export async function inhibited(site:Site,prior:Artifact,from:Location,journal:InhibitionJournal|null,route:PinnedCoreRoute,at:Location,strict:RestarterStrictness):Promise<RestarterCheck> {
  try { return await localRestarterControl(site,route).inhibited(site,prior,from,journal,at,strict); }
  catch { return {strictness:strictMode(strict),ok:false,reason:"observe"}; }
}
export async function restoreExternal(site:Site,prior:Artifact,from:Location,journal:InhibitionJournal|null,verified:boolean,route:PinnedCoreRoute,at:Location,strict:RestarterStrictness,terminals?:Record<string,string>,replacements?:ReplacementsRef|null,phase?:RestorePhase):Promise<RestarterCheck> {
  try { return await localRestarterControl(site,route).restoreExternal(site,prior,from,journal,verified,at,strict,terminals,replacements,phase); }
  catch { return {strictness:strictMode(strict),ok:false,reason:"observe"}; }
}
export function createRestarterControl(ports:RestarterPorts) {
  const migration = migrationControl(ports);
  function compatible(site:Site,protectedJobs?:ReadonlySet<string>) {
    if (!ports.compatible) throw Error("restarter-unknown");
    return ports.compatible(site,protectedJobs);
  }
  // The wire Artifact stays a three-field reference; the producer grade is bound by its bytes.
  const reference = ({name,sha256,bytes}:Artifact):Artifact => ({name,sha256,bytes});
  return {
    async restarters(site:Site,at:Location,strict:RestarterStrictness):Promise<RestarterSnapshot> {
      const strictness = strictMode(strict);
      const ref = strict==="migration" ? await migration.restarters(site,at) : await compatible(site).restarters(at);
      return {...ref,strictness};
    },
    async inhibit(site:Site,prior:Artifact,from:Location,at:Location,strict:RestarterStrictness):Promise<InhibitResult> {
      const strictness = strictMode(strict);
      try {
        const result = strict==="migration" ? await migration.inhibit(site,reference(prior),from,at) : await compatible(site).inhibit(reference(prior),from,at);
        return {...result,strictness};
      } catch { return {strictness,check:{ok:false,reason:"observe"},journal:null}; }
    },
    async inhibited(site:Site,prior:Artifact,from:Location,journal:InhibitionJournal|null,at:Location,strict:RestarterStrictness):Promise<RestarterCheck> {
      const strictness = strictMode(strict);
      try {
        const result = strict==="migration" ? await migration.inhibited(site,reference(prior),from,journal,at) : await compatible(site).inhibited(reference(prior),from,journal,at);
        return {...result,strictness};
      } catch { return {strictness,ok:false,reason:"observe"}; }
    },
    async restoreExternal(site:Site,prior:Artifact,from:Location,journal:InhibitionJournal|null,verified:boolean,at:Location,strict:RestarterStrictness,terminals:Record<string,string>={},replacements?:ReplacementsRef|null,phase?:RestorePhase):Promise<RestarterCheck> {
      const strictness = strictMode(strict);
      try {
        if (strict === "migration" && replacements != null) throw Error("restarter-unverified");
        let protectedJobs:ReadonlySet<string>|undefined;
        if (phase!==undefined) {
          const state=await readAdmission(site.root);
          if (state.state!=="valid" || state.run!==from.run || !journal ||
              !(phase==="services" && state.mode==="services" && verified===false || phase==="deferred" && state.mode==="normal" && verified===true))
            return {strictness,ok:false,reason:"not-authorized"};
          if (strict==="compatible" && phase==="deferred") {
            const saved=strictFleetJson(readArtifactBytes(site,from,prior)) as {inventory:{entries:Managed[]}};
            protectedJobs=new Set(saved.inventory.entries.filter(row=>row.active && serviceMode(row.id)).map(row=>row.id));
          }
        }
        const result = strict==="migration" ? await migration.restoreExternal(site,reference(prior),from,journal,verified,at,phase) :
          await compatible(site,protectedJobs).restoreExternal(reference(prior),from,journal,verified,at,terminals,replacements);
        return {...result,strictness};
      } catch { return {strictness,ok:false,reason:"observe"}; }
    },
  };
}
export interface RestarterPorts {
  exactTimerState?: boolean;
  compatible?(site:Site,protectedJobs?:ReadonlySet<string>):ReturnType<typeof compatibleControl>;
  inventory(site:Site, run:string):Promise<RestarterInventory>;
  inhibit(site:Site, prior:RestarterRecord):Promise<void>;
  restore(site:Site, prior:RestarterRecord):Promise<void>;
}
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const digest = /^[0-9a-f]{64}$/;
const filename = /^[a-z0-9-]{1,32}(\.[a-z0-9]{1,8})?$/;
const shortText = (value:unknown):value is string => typeof value === "string" && value.length > 0 && value.length <= 512 && !/[\u0000-\u001f\u007f-\u009f]/.test(value);
const exactKeys = (value:unknown, keys:readonly string[]) => !!value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).sort().join(",") === [...keys].sort().join(",");
function privateDirectory(path:string):void {
  const st = lstatSync(path);
  if (!st.isDirectory() || st.isSymbolicLink() || st.uid !== process.getuid?.() || (st.mode & 0o7777) !== 0o700 || realpathSync(path) !== path) throw Error("unsafe-artifact");
}
function privateJsonBytes(path:string, maximum:number, parentGuards = false):Buffer {
  privateDirectory(dirname(path));
  const fd = openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd,{bigint:true});
    if (!before.isFile() || before.uid !== BigInt(process.getuid?.() ?? -1) || before.nlink !== 1n ||
        (parentGuards ? (before.mode & 0o7000n) !== 0n : (before.mode & 0o7777n) !== 0o600n) || before.size > BigInt(maximum)) throw Error("unsafe-private-file");
    const bytes = readFileSync(fd), after = fstatSync(fd,{bigint:true}), named = lstatSync(path,{bigint:true});
    if (BigInt(bytes.length) !== before.size || before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs ||
        named.dev !== before.dev || named.ino !== before.ino || named.nlink !== 1n || named.mode !== before.mode || named.uid !== before.uid) throw Error("unsafe-private-file");
    privateDirectory(dirname(path));
    return bytes;
  } finally { closeSync(fd); }
}
function writeArtifact(site:Site, at:Stage["manifest"]["from"], name:string, data:unknown):Artifact {
  const path = artifactPath(site,at.run,at.action,at.slot,name), bytes = Buffer.from(canonicalJson(data));
  privateDirectory(dirname(path));
  if (bytes.length > 1024*1024) throw Error("artifact-too-large");
  const fd = openSync(path,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
  try { writeFileSync(fd,bytes); fsyncSync(fd); } finally { closeSync(fd); }
  const directory = openSync(dirname(path),constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
  try { fsyncSync(directory); } finally { closeSync(directory); }
  const verify = openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try {
    const before = fstatSync(verify), actual = readFileSync(verify), after = fstatSync(verify), named = lstatSync(path);
    if (!before.isFile() || before.uid !== process.getuid?.() || before.nlink !== 1 || (before.mode & 0o7777) !== 0o600 || before.dev !== named.dev || before.ino !== named.ino ||
        before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size || before.mtimeMs !== after.mtimeMs || !actual.equals(bytes)) throw Error("artifact-changed");
    privateDirectory(dirname(path));
  } finally { closeSync(verify); }
  return {name,sha256:createHash("sha256").update(bytes).digest("hex"),bytes:bytes.length};
}
function validCore(core:RestarterInventory['core']) {
  if(exactKeys(core,["id","socket"]))return true;
  const epoch=core?.epoch;
  return exactKeys(core,["id","socket","epoch"]) && epoch && exactKeys(epoch,["pid","birth","startedAt"]) &&
    Number.isSafeInteger(epoch.pid) && epoch.pid>0 && shortText(epoch.birth) && Number.isFinite(epoch.startedAt) && epoch.startedAt>0;
}
function failedObservation(error:unknown):Check {
  return {ok:false,reason:error instanceof Error && namedRestarterHold(error.message)?error.message:'observe'};
}
export function checkCoreEpoch(saved:RestarterInventory['core'],actual:RestarterInventory['core']):void {
  if(saved.epoch && canonicalJson(saved)!==canonicalJson(actual))throw Error('herdr-core-restarted');
}
/** The proof is stable across stops: finished panes must still match the original off switch. */
export function shellExclusion(inventory:RestarterInventory):{core:RestarterInventory['core'];keepOffSha256:string}{
  const {core,entries}=inventory;
  if(!validCore(core) || !core.epoch)throw Error('core-unverified');
  const panes=entries.filter(r=>r.kind==='terminal').map(({id,session,identity})=>({id,session,identity,keep:false}));
  return {core,keepOffSha256:createHash('sha256').update(canonicalJson(panes)).digest('hex')};
}
function validateInventory(site:Site, run:string, value:RestarterInventory):RestarterInventory {
  if (!exactKeys(value,["machine","boot","core","owner","unknown","entries"]) || !isMachineId(site.machine) || value.machine !== site.machine || !shortText(value.boot) ||
      !validCore(value.core) || !shortText(value.core.id) || !isAbsolute(value.core.socket) || resolve(value.core.socket) !== value.core.socket ||
      !Array.isArray(value.unknown) || value.unknown.length > 1024 || value.unknown.some(item => typeof item !== "string" || !/^[a-z0-9][a-z0-9-]{0,127}$/.test(item)) || new Set(value.unknown).size !== value.unknown.length ||
      !Array.isArray(value.entries) || value.entries.length > 2048) throw Error("restarter-unverified");
  if (value.owner && (!exactKeys(value.owner,["label","pid","birth"]) || site.role !== "hub" || value.owner.label !== `com.spider.deploy.${run}` || !Number.isSafeInteger(value.owner.pid) || value.owner.pid < 1 || !shortText(value.owner.birth))) throw Error("restarter-unverified");
  if (site.role === "hub" && !value.owner && !value.unknown.includes("deploy-owner-unverified")) throw Error("restarter-unverified");
  const ids = new Set<string>(), entries:RestarterRecord[] = [], unknown = new Set(value.unknown);
  for (const row of value.entries) {
    if (!exactKeys(row,["id","label","kind","definition","identity","owned","session","enabled","loaded","active","masked","queued","recovery","pid","birth"]) ||
        !shortText(row.id) || ids.has(row.id) || !shortText(row.kind)) throw Error("restarter-unverified");
    ids.add(row.id);
    if (!["service","timer","terminal","cron","watchdog"].includes(row.kind)) { unknown.add("unsupported-restarter-kind"); continue; }
    if (!shortText(row.label) || !/^[A-Za-z0-9][A-Za-z0-9_.@:-]{0,254}$/.test(row.label) ||
        typeof row.definition !== "string" || row.definition.length > 65536 || row.definition.includes("\0") ||
        !shortText(row.identity) || typeof row.owned !== "boolean" || !row.owned && row.kind !== "terminal" ||
        (row.kind === "terminal" ? row.session !== null && !isSessionId(row.session) : row.session !== null) ||
        ![row.enabled,row.loaded,row.active,row.masked,row.queued,row.recovery].every(item => typeof item === "boolean") ||
        (row.pid === null) !== (row.birth === null) || row.pid !== null && (!Number.isSafeInteger(row.pid) || row.pid < 1 || !shortText(row.birth))) throw Error("restarter-unverified");
    entries.push(row);
  }
  return {...value,unknown:[...unknown].sort(),entries:entries.sort((a,b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)};
}
function readArtifactBytes(site:Site, from:Location, ref:Artifact):Buffer {
  if (!ref || !filename.test(ref.name) || !digest.test(ref.sha256) || !Number.isSafeInteger(ref.bytes) || ref.bytes < 0 || ref.bytes > 1024*1024) throw Error("artifact-invalid");
  const path = artifactPath(site,from.run,from.action,from.slot,ref.name);
  privateDirectory(dirname(path));
  const fd = openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd,{bigint:true});
    if (!before.isFile() || before.uid !== BigInt(process.getuid?.() ?? -1) || before.nlink !== 1n || (before.mode & 0o7777n) !== 0o600n || before.size !== BigInt(ref.bytes)) throw Error("artifact-invalid");
    const bytes = readFileSync(fd), after = fstatSync(fd,{bigint:true}), named = lstatSync(path,{bigint:true});
    if (bytes.length !== ref.bytes || createHash("sha256").update(bytes).digest("hex") !== ref.sha256 || before.dev !== after.dev || before.ino !== after.ino ||
        before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs || named.dev !== before.dev || named.ino !== before.ino || named.nlink !== 1n || named.mode !== before.mode || named.uid !== before.uid) throw Error("artifact-changed");
    privateDirectory(dirname(path));
    return bytes;
  } finally { closeSync(fd); }
}
export {readArtifact as readRestarterInventory};
function readArtifact(site:Site,from:Location,ref:Artifact):RestarterInventory {
  const bytes = readArtifactBytes(site,from,ref);
  const value = strictFleetJson(bytes) as {version?:unknown;source?:unknown;inventory?:unknown};
  if (!value || Object.keys(value).sort().join(",") !== "inventory,source,version" || value.version !== 1 || canonicalJson(value.source) !== canonicalJson(from) || canonicalJson(value) !== bytes.toString("utf8")) throw Error("artifact-invalid");
  return validateInventory(site,from.run,value.inventory as RestarterInventory);
}
function readJournal(site:Site, prior:Artifact, from:Stage["manifest"]["from"], journal:InhibitionJournal|null, required:boolean):number|null {
  if (journal === null) {
    if (required) throw Error("journal-missing");
    return null;
  }
  if (!exactKeys(journal,["artifact","from"]) || !exactKeys(journal.artifact,["name","sha256","bytes"]) || journal.artifact.name !== "journal.json" ||
      !digest.test(journal.artifact.sha256) || !Number.isSafeInteger(journal.artifact.bytes) || journal.artifact.bytes < 0 || journal.artifact.bytes > 1024*1024 ||
      !exactKeys(journal.from,["run","action","slot"]) || journal.from.run !== from.run) throw Error("journal-invalid");
  const bytes = privateJsonBytes(artifactPath(site,journal.from.run,journal.from.action,journal.from.slot,journal.artifact.name),1024*1024);
  if (bytes.length !== journal.artifact.bytes || createHash("sha256").update(bytes).digest("hex") !== journal.artifact.sha256) throw Error("journal-invalid");
  const value = strictFleetJson(bytes) as {version?:unknown;source?:unknown;prior?:unknown;generation?:unknown};
  if (!exactKeys(value,["version","source","prior","generation"]) || value.version !== 1 || canonicalJson(value.source) !== canonicalJson(journal.from) ||
      canonicalJson(value.prior) !== canonicalJson({artifact:prior,from}) || !Number.isSafeInteger(value.generation) || (value.generation as number) < 0 ||
      canonicalJson(value) !== bytes.toString("utf8")) throw Error("journal-invalid");
  return value.generation as number;
}
function sameScope(prior:RestarterInventory, current:RestarterInventory):boolean {
  if (prior.machine !== current.machine || prior.boot !== current.boot || canonicalJson(prior.core) !== canonicalJson(current.core) || canonicalJson(prior.owner) !== canonicalJson(current.owner) || canonicalJson(prior.unknown) !== canonicalJson(current.unknown) || prior.entries.length !== current.entries.length) return false;
  return prior.entries.every((a,index) => {
    const b = current.entries[index];
    return a.id === b.id && a.label === b.label && a.kind === b.kind && a.definition === b.definition && a.identity === b.identity && a.owned === b.owned && a.session === b.session;
  });
}
function sameRestored(a:RestarterRecord, b:RestarterRecord, exactTimerState = false):boolean {
  return a.enabled === b.enabled && a.loaded === b.loaded && (a.kind === "timer" && !exactTimerState || a.active === b.active && a.recovery === b.recovery) && a.masked === b.masked && !a.queued && !b.queued;
}
function ownerEntry(inventory:RestarterInventory, row:RestarterRecord):boolean {
  return !!inventory.owner && row.label === inventory.owner.label && row.kind === "service" && row.pid === inventory.owner.pid && row.birth === inventory.owner.birth;
}
export function ledgerTimer(row:RestarterRecord):boolean {
  return row.kind==='timer' && row.id===`timer:${row.label}` && row.label.endsWith('.timer');
}
function switchIntent(site:Site,at:Location,generation:number,index:number,row:RestarterRecord,verb:'inhibit'|'restore',resume:boolean){
  const {run,action,slot}=at,name=`${verb}-${index}.json`;
  const claim={version:1,run,generation,id:row.id,definition:row.definition};
  if(!resume){writeArtifact(site,at,name,claim);return;}
  // Only the original, still-open timer intent can authorize the second effect.
  const receipt=`${verb==='inhibit'?'inhibited':'restored'}-${index}.json`;
  try {
    const bytes=privateJsonBytes(artifactPath(site,run,action,slot,name),1048576);
    if(bytes.equals(Buffer.from(canonicalJson(claim))) && !lstatSync(artifactPath(site,run,action,slot,receipt),{throwIfNoEntry:false}))return;
  } catch { /* Missing or invalid intent. */ }
  throw Error(`timer-drift:${row.label}`);
}
function safeInhibited(row:RestarterRecord):boolean {
  return !row.enabled && !row.recovery && !row.queued && (row.kind !== "timer" || !row.active);
}
/** Reopen only an authenticated switch prefix under the original closed
 * generation. A timer can be interrupted between disable and stop. */
function interruptedSwitches(site:Site,at:Location,generation:number,prior:InhibitionJournal,
    saved:RestarterInventory,current:RestarterInventory):{journal:Artifact;pending?:number} {
  const {run}=at;
  const file=(name:string)=>artifactPath(site,run,at.action,at.slot,name);
  const exists=(name:string)=>!!lstatSync(file(name),{throwIfNoEntry:false});
  const verify=(name:string,value:unknown)=>{
    const bytes=privateJsonBytes(file(name),1048576);
    if(!bytes.equals(Buffer.from(canonicalJson(value))))throw Error('journal-invalid');
    return {name,bytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')};
  };
  if(!saved.core.epoch || at.slot!=='act' || exists('inhibit.json') || exists('ledger-permit.json') || exists('claim.json'))throw Error('journal-invalid');
  for(const [index,row] of saved.entries.entries()){
    if(ledgerTimer(row) && (!current.entries[index] || canonicalJson(row)!==canonicalJson(current.entries[index])) && !exists(`inhibit-${index}.json`))
      throw Error(`timer-drift:${row.label}`);
  }
  const journal=verify('journal.json',{version:1,source:at,prior,generation});
  const expected=structuredClone(saved),completed:{index:number;id:string}[]=[];
  let pending:number|undefined;
  for(const [index,row] of expected.entries.entries()){
    if(safeInhibited(row))continue;
    const live=current.entries[index],intent=`inhibit-${index}.json`;
    const timer=ledgerTimer(row);
    if(!row.owned || !live || !exists(intent) || !timer &&
        (row.kind!=='terminal' || !row.session || !row.id.startsWith('keep:') || live.enabled))break;
    verify(intent,{version:1,run,generation,id:row.id,definition:row.definition});
    if(timer && !safeInhibited(live)){
      if(exists(`inhibited-${index}.json`) || live.active!==row.active || live.enabled && !row.enabled)throw Error(`timer-drift:${row.label}`);
      row.enabled=live.enabled;
      row.recovery=row.enabled || row.active;
      pending=index;
      break;
    }
    if(timer)row.active=false;
    row.enabled=row.recovery=false;
    completed.push({index,id:row.id});
  }
  if(!completed.length && pending===undefined || canonicalJson(expected)!==canonicalJson(current))throw Error('journal-invalid');
  for(const {index,id} of completed){
    const name=`inhibited-${index}.json`,receipt={version:1,run,generation,id};
    if(exists(name))verify(name,receipt);
    else if(pending===undefined && index===completed.at(-1)?.index)writeArtifact(site,at,name,receipt);
    else throw Error('journal-invalid');
  }
  return {journal,pending};
}
function migrationControl(ports:RestarterPorts): {
  restarters(site:Site, at:Stage["manifest"]["from"]):Promise<Artifact>;
  inhibit(site:Site, prior:Artifact, from:Stage["manifest"]["from"], at:Stage["manifest"]["from"]):Promise<Omit<InhibitResult,"strictness">>;
  inhibited(site:Site, prior:Artifact, from:Stage["manifest"]["from"], journal:InhibitionJournal|null, at:Stage["manifest"]["from"]):Promise<Check>;
  restoreExternal(site:Site, prior:Artifact, from:Stage["manifest"]["from"], journal:InhibitionJournal|null, verified:boolean, at:Stage["manifest"]["from"],phase?:RestorePhase):Promise<Check>;
} {
  return {
    async restarters(site,at) {
      if (!maintenanceEnrolled(site.root)) throw Error("not-enrolled");
      const inventory = validateInventory(site,at.run,await ports.inventory(site,at.run));
      const again = validateInventory(site,at.run,await ports.inventory(site,at.run));
      if (canonicalJson(inventory) !== canonicalJson(again)) throw Error("restarter-drift");
      return writeArtifact(site,at,"external.json",{version:1,source:at,inventory});
    },
    async inhibit(site,ref,from,at) {
      let journal:Artifact|null = null;
      const result = (check:Check):Omit<InhibitResult,"strictness"> => ({check,journal});
      try {
        if (from.run !== at.run) return result({ok:false,reason:"restarter-unverified"});
        privateDirectory(dirname(artifactPath(site,at.run,at.action,at.slot,"inhibit.json")));
        const saved = readArtifact(site,from,ref);
        if (saved.unknown.length) return result({ok:false,reason:"restarter-unknown"});
        let current = validateInventory(site,from.run,await ports.inventory(site,from.run));
        checkCoreEpoch(saved.core,current.core);
        if (saved.entries.some(row => row.queued)) return result({ok:false,reason:"restarter-drift"});
        const initial = await readAdmission(site.root);
        if (initial.state !== "valid" || initial.mode !== "closed" || initial.run !== from.run) return result({ok:false,reason:"not-authorized"});
        const held = saved.entries.filter(row => row.kind === "terminal" && !row.owned).map(row => row.id);
        if (held.length) {
          writeArtifact(site,at,"held.json",{version:1,run:from.run,terminals:held});
          return result({ok:false,reason:"terminal-unowned"});
        }
        const generation = initial.generation;
        let intent:Artifact|null = null;
        let pending:number|undefined;
        if(canonicalJson(saved)!==canonicalJson(current) || ports.exactTimerState && saved.entries.some(ledgerTimer) &&
            lstatSync(artifactPath(site,at.run,at.action,at.slot,'journal.json'),{throwIfNoEntry:false})){
          if(!saved.core.epoch)return result({ok:false,reason:'restarter-drift'});
          const prefix=await withDeployAdmission(site.root,async()=>{
            const fresh=validateInventory(site,from.run,await ports.inventory(site,from.run));
            if(canonicalJson(current)!==canonicalJson(fresh) || canonicalJson(initial)!==canonicalJson(await readAdmission(site.root)))throw Error('restarter-drift');
            return interruptedSwitches(site,at,generation,{artifact:ref,from},saved,fresh);
          });
          pending=prefix.pending;
          journal=intent=prefix.journal;
        }
        for (const [index,row] of saved.entries.entries()) {
          const before = current.entries[index];
          if (ownerEntry(saved,row) || safeInhibited(before)) continue;
          const outcome = await withDeployAdmission(site.root,async () => {
            const fence = await readAdmission(site.root);
            if (fence.state !== "valid" || fence.mode !== "closed" || fence.run !== from.run || fence.generation !== generation) return "not-authorized";
            const fresh = validateInventory(site,from.run,await ports.inventory(site,from.run));
            if (canonicalJson(fresh) !== canonicalJson(current)) return "restarter-drift";
            if (!intent) intent = writeArtifact(site,at,"journal.json",{version:1,source:at,prior:{artifact:ref,from},generation});
            switchIntent(site,at,generation,index,row,'inhibit',index===pending);
            const finalFence = await readAdmission(site.root);
            if (finalFence.state !== "valid" || finalFence.mode !== "closed" || finalFence.run !== from.run || finalFence.generation !== generation) return "not-authorized";
            journal = intent;
            await ports.inhibit(site,index===pending?before:row);
            const after = validateInventory(site,from.run,await ports.inventory(site,from.run)), actual = after.entries[index];
            const afterFence = await readAdmission(site.root);
            if (afterFence.state !== "valid" || afterFence.mode !== "closed" || afterFence.run !== from.run || afterFence.generation !== generation) return "not-authorized";
            if (!sameScope(saved,after) || !safeInhibited(actual) || row.masked && !actual.masked ||
                row.kind === "service" && (before.active !== actual.active || before.pid !== actual.pid || before.birth !== actual.birth)) return "observe";
            writeArtifact(site,at,`inhibited-${index}.json`,{version:1,run:from.run,generation,id:row.id});
            current = after;
            return "ok";
          });
          if (outcome !== "ok") return result({ok:false,reason:outcome});
        }
        if (current.entries.some(row => !ownerEntry(saved,row) && !safeInhibited(row))) return result({ok:false,reason:"restarter-drift"});
        writeArtifact(site,at,"inhibit.json",{version:1,run:from.run,generation,prior:ref.sha256});
        return result({ok:true});
      } catch (error) { return result(failedObservation(error)); }
    },
    async inhibited(site,ref,from,journal,at) {
      try {
        if (from.run !== at.run) return {ok:false,reason:"restarter-unverified"};
        const saved = readArtifact(site,from,ref), generation = readJournal(site,ref,from,journal,saved.entries.length>0), fence = await readAdmission(site.root);
        if (saved.unknown.length) return {ok:false,reason:"restarter-unknown"};
        if (fence.state !== "valid" || fence.mode !== "closed" || fence.run !== from.run || generation !== null && fence.generation !== generation) return {ok:false,reason:"not-authorized"};
        const current = validateInventory(site,from.run,await ports.inventory(site,from.run));
        checkCoreEpoch(saved.core,current.core);
        if (!sameScope(saved,current) || current.entries.some(row => !ownerEntry(saved,row) && !safeInhibited(row))) return {ok:false,reason:"restarter-drift"};
        const after = await readAdmission(site.root);
        if (after.state !== "valid" || after.mode !== "closed" || after.run !== from.run || after.generation !== fence.generation) return {ok:false,reason:"not-authorized"};
        writeArtifact(site,at,"inhibited.json",{version:1,run:from.run,generation:fence.generation,prior:ref.sha256,
          ...(current.core.epoch?shellExclusion(current):{})});
        return {ok:true};
      } catch (error) { return failedObservation(error); }
    },
    async restoreExternal(site,ref,from,journal,verified,at,phase) {
      try {
        if (from.run !== at.run) return {ok:false,reason:"restarter-unverified"};
        const saved = readArtifact(site,from,ref), savedGeneration = readJournal(site,ref,from,journal,saved.entries.length>0);
        if (saved.unknown.length) return {ok:false,reason:"restarter-unknown"};
        if (!maintenanceEnrolled(site.root)) return {ok:false,reason:"not-authorized"};
        const initial = await readAdmission(site.root);
        if (initial.state !== "valid" || initial.run !== from.run || savedGeneration !== null && initial.generation !== savedGeneration) return {ok:false,reason:"not-authorized"};
        const generation = initial.generation;
        const validFence = async () => {
          if (!maintenanceEnrolled(site.root)) return false;
          const state = await readAdmission(site.root);
          return state.state === "valid" && state.mode === initial.mode && state.run === initial.run && state.generation === generation;
        };
        const mayRestore = async (row:RestarterRecord) => {
          if (!await validFence()) return false;
          if (row.kind === "terminal" || row.kind === "timer" || row.kind === "cron" || row.kind === "service" && !row.active) return initial.mode === "normal" && verified === true;
          if (row.kind !== "service" || (initial.mode !== "services" && initial.mode !== "roster") || initial.run !== from.run || !await hasServicePermit(site.root,from.run,generation,row.label)) return false;
          const permit = readServicePermit(site.root,row.label);
          if (!permit) return false;
          const definitionSha256 = createHash("sha256").update(row.definition).digest("hex");
          return permit.definitionSha256 === definitionSha256 && row.identity === `${permit.mode}:${definitionSha256}`;
        };
        let current = validateInventory(site,from.run,await ports.inventory(site,from.run));
        checkCoreEpoch(saved.core,current.core);
        if (!sameScope(saved,current) || saved.entries.some(row => row.queued) || current.entries.some(row => row.queued)) return {ok:false,reason:"restarter-drift"};
        if (phase && initial.mode!==(phase==="services"?"services":"normal")) return {ok:false,reason:"not-authorized"};
        const ordered = saved.entries.map((row,index) => ({row,index})).sort((a,b) => Number(b.row.kind === "service" && b.row.active) - Number(a.row.kind === "service" && a.row.active));
        for (const {row,index} of ordered) {
          const before = current.entries[index];
          const deferred = row.kind === "terminal" || row.kind === "timer" || row.kind === "cron" || row.kind === "service" && !row.active;
          if (phase==="services" && deferred) {
            if (!safeInhibited(before)) return {ok:false,reason:"restarter-drift"};
            continue;
          }
          if (phase==="deferred" && !deferred) {
            if (!sameRestored(row,before,ports.exactTimerState)) return {ok:false,reason:"restarter-drift"};
            continue;
          }
          if (phase==="services" && !ownerEntry(saved,row) && !await mayRestore(row)) return {ok:false,reason:"not-authorized"};
          if (deferred && (initial.mode !== "normal" || verified !== true)) return {ok:false,reason:"not-authorized"};
          if (sameRestored(row,before,ports.exactTimerState)) continue;
          const outcome = await withDeployAdmission(site.root,async () => {
            if (!await mayRestore(row)) return "not-authorized";
            const fresh = validateInventory(site,from.run,await ports.inventory(site,from.run));
            if (!sameScope(saved,fresh) || !sameRestored(before,fresh.entries[index],ports.exactTimerState) || before.active !== fresh.entries[index].active || before.recovery !== fresh.entries[index].recovery ||
                before.pid !== fresh.entries[index].pid || before.birth !== fresh.entries[index].birth) return "restarter-drift";
            const partial=!!ports.exactTimerState && ledgerTimer(row) && before.enabled;
            if(partial && (!row.enabled || !row.active || before.active))throw Error(`timer-drift:${row.label}`);
            switchIntent(site,at,generation,index,row,'restore',partial);
            if (!await mayRestore(row)) return "not-authorized";
            await ports.restore(site,row);
            const after = validateInventory(site,from.run,await ports.inventory(site,from.run));
            const actual = after.entries[index];
            if (!sameScope(saved,after) || !sameRestored(row,actual,ports.exactTimerState) ||
                (row.kind === "timer" && !ports.exactTimerState || row.kind === "service" && !row.active) && (actual.active !== before.active || actual.pid !== before.pid || actual.birth !== before.birth)) return "observe";
            writeArtifact(site,at,`restored-${index}.json`,{version:1,run:from.run,generation,id:row.id});
            current = after;
            return "ok";
          });
          if (outcome !== "ok") return {ok:false,reason:outcome};
        }
        if (!await validFence()) return {ok:false,reason:"not-authorized"};
        writeArtifact(site,at,"restore.json",{version:1,run:from.run,generation,prior:ref.sha256});
        return {ok:true};
      } catch (error) { return failedObservation(error); }
    },
  };
}
