import { isMachineId } from "./machine-id";
import { isSessionId } from "./session-id";
import type { PresenceRecord } from "@spider/herdr/sessions/presence";
import type { Db } from "@spider/db-core";
import type { CoreIdentity, TerminalIdentity } from "@spider/herdr/contracts";
import { createTerminalRegistry, jsonFiles, readPrivateJson, type TerminalAssociation } from "@spider/herdr/sessions/registry";
import { invokeCli, observeCoreIdentity } from "@spider/herdr/client/hc";
import { localProcessTree, type SessionProcessTree } from "./relocate/local-process";
import { localBootId, inspectIdLock, listIdLockOwners, listPendingIdLocks, type IdLockObservation } from "@spider/herdr/sessions/id-lock";
import { createProcessPresence } from "@spider/herdr/sessions/presence";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { createHash } from "node:crypto";
import { lstat, readFile, readdir, readlink, realpath, stat } from "node:fs/promises";
import { execFile } from "node:child_process";
import { isDeepStrictEqual, promisify } from "node:util";
import { readLocalIdentity } from "./runtime";
import { observeJobs } from "./maintenance-jobs";
import { localHerdrConnection, probeLocalProcess } from "./relocate/local";
import { openDiagnosticSnapshot } from "./diagnostic-snapshot";
import { listStoreLinks, readStoreLink } from "@spider/db-core/roam/store-links";
import { inspectIntentReservations } from "./intent";
import { scanBackgroundScratch } from "./relocate/local-writers";
import type { SessionId as RoamSessionId } from "./relocate/types";
import type { Home } from "./fleet-record";
import type { Job, Session, Site } from "./deploy-wire";

export type RosterProcess = {
  presence:PresenceRecord;
  lock:IdLockObservation|null;
  process:{kind:"live";pid:number;birth:string;uid:number;pi:boolean;executable:string}|{kind:"absent"|"unknown"};
  terminal:{id:string;address:string;core:string;createdAt:number;pid:number;birth:string;cwd:string;placement?:import('./deploy-wire').Placement;members:readonly {pid:number;birth:string}[]}|null;
  home:Home|null;
};
export type ProcessCandidate = {pid:number;birth:string|null;uid:number|null;kind:"pi"|"broker"|"supervisor"};
type CandidateRow = Pick<ProcessCandidate,"pid"|"kind">;
export function parseProcessCandidates(output:string):CandidateRow[] {
  const result:CandidateRow[] = [], seen = new Set<number>();
  const lines = output.split("\n").filter(line => line.trim());
  if (!lines.length) throw Error("process-table-unavailable");
  for (const line of lines) {
    const match = /^\s*(\d+)\s+(\S+)(?:\s+(.*))?\s*$/.exec(line);
    if (!match) throw Error("process-table-invalid");
    const pid = Number(match[1]), command = match[2], args = match[3] ?? "";
    if (!Number.isSafeInteger(pid) || pid <= 0 || seen.has(pid)) throw Error("process-table-invalid");
    seen.add(pid);
    const pi = /(?:^|[/\\])pi(?:-coding-agent)?(?:\.exe)?$/.test(command) || /[/\\]pi-coding-agent[/\\]dist[/\\](?:bundle[/\\])?cli\.m?js(?=\s|["']|$)/.test(args);
    const supervisor = /(?:^|[/\\])subagent-supervisor\.mjs(?=\s|["']|$)/.test(args);
    const broker = /[/\\]intercom[/\\]broker\.mjs(?=\s|["']|$)/.test(args);
    if (Number(pi)+Number(supervisor)+Number(broker) > 1) throw Error("process-table-ambiguous");
    if (pi) result.push({pid,kind:"pi"});
    else if (supervisor) result.push({pid,kind:"supervisor"});
    else if (broker) result.push({pid,kind:"broker"});
  }
  return result;
}
function candidateDifference(rows:CandidateRow[],other:CandidateRow[]) {
  const kinds = new Map(other.map(row => [row.pid,row.kind]));
  const sample:CandidateRow[] = [];
  let count = 0;
  for (const {pid,kind} of rows) {
    if (kinds.get(pid) === kind) continue;
    count++;
    if (sample.length < 8) sample.push({pid,kind});
  }
  return {count,sample};
}
export type CandidateSources = {table(uid:number):Promise<string>;probe:OwnerProbe;uidOf(pid:number):Promise<number|null>;now?():number};
export async function readRelevantProcesses(uid:number,ports:CandidateSources):Promise<ProcessCandidate[]> {
  const now = ports.now ?? (() => performance.now()), deadline = now()+2000;
  const readTable = async () => parseProcessCandidates(await ports.table(uid)).sort((a,b) => a.pid-b.pid);
  // Charge the first scan to the retry budget, but never time out a stable first scan.
  let changed:Error|undefined;
  const checkBudget = () => { if (changed && now() >= deadline) throw changed; };
  for (let attempt = 1; ; attempt++) {
    checkBudget();
    const first = await readTable();
    const candidates:ProcessCandidate[] = [];
    for (const item of first) {
      checkBudget();
      try {
        const [before,owner] = await Promise.all([ports.probe(item.pid),ports.uidOf(item.pid)]);
        checkBudget();
        const after = await ports.probe(item.pid);
        const birth = before.kind === "live" && after.kind === "live" && before.startIdentity === after.startIdentity ? before.startIdentity : null;
        candidates.push({...item,birth,uid:owner});
      } catch (error) {
        if (changed && error === changed) throw error;
        candidates.push({...item,birth:null,uid:null});
      }
    }
    checkBudget();
    const last = await readTable();
    if (isDeepStrictEqual(first,last)) {
      checkBudget();
      return candidates;
    }
    const diagnostics = {added:candidateDifference(last,first),removed:candidateDifference(first,last)};
    // Reporters that omit custom fields still print the cause.
    const cause = Error(JSON.stringify(diagnostics));
    changed = Object.assign(Error("process-table-changed",{cause}),{diagnostics});
    if (attempt === 3) throw changed;
  }
}
export function parseLsofHolders(output:string):{pid:number;path:string}[] {
  if (output && !/\0\n*$/.test(output)) throw Error("holder-output-invalid");
  const rows:{pid:number;path:string}[] = [];
  let pid:number|undefined;
  for (const raw of output.split("\0")) {
    const field = raw.replace(/^\n+/,"");
    if (!field) continue;
    if (field.startsWith("p")) {
      if (!/^p\d+$/.test(field) || !Number.isSafeInteger(Number(field.slice(1))) || Number(field.slice(1)) <= 0) throw Error("holder-output-invalid");
      pid = Number(field.slice(1));
    } else if (field.startsWith("n")) {
      if (pid === undefined || field.length === 1) throw Error("holder-output-invalid");
      rows.push({pid,path:field.slice(1)});
    } else if (!field.startsWith("f")) throw Error("holder-output-invalid");
  }
  return rows;
}
type ProcDescriptors={rows:{pid:number;path:string}[];exited:{pid:number;birth:string}[];unknown:number[]};
class UnreadableHolders extends Error {
  constructor(readonly pids:number[]){super('holder-unavailable');}
}

async function procIdentity(directory:string,pid:number):Promise<{birth:string;zombie:boolean}|null>{
  let stat:string;
  try {stat=await readFile(join(directory,'stat'),'utf8');}
  catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return null;throw error;}
  // comm can include spaces, newlines and parentheses. Field 22 is the
  // kernel start tick, the same identity used by processStartIdentity.
  const end=stat.lastIndexOf(') '),fields=stat.slice(end+2).trimEnd().split(/\s+/);
  if(!stat.startsWith(`${pid} (`) || end<0 || !/^[A-Za-z]$/.test(fields[0]) || !/^\d+$/.test(fields[19]))throw Error('holder-stat-invalid');
  return {birth:`linux:${fields[19]}`,zombie:fields[0]==='Z'};
}

// Never use descriptor evidence to declare an owner absent. The owner
// census has its own boot, PID and birth checks.
async function scanProcPid(directory:string,pid:number,uid:number,result:ProcDescriptors):Promise<void>{
  let info;
  try {info=await lstat(directory);}
  catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return;throw error;}
  if(info.uid!==uid)return;
  const first=await procIdentity(directory,pid);
  if(!first){
    try {await lstat(directory);}
    catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return;throw error;}
    throw Error('holder-stat-invalid');
  }
  const exited={pid,birth:first.birth};
  if(first.zombie){result.exited.push(exited);return;}
  const fd=join(directory,'fd'),start=result.rows.length;
  async function ended(error:unknown):Promise<boolean>{
    const code=(error as NodeJS.ErrnoException).code;
    if(code!=='EACCES' && code!=='ENOENT')throw error;
    const now=await procIdentity(directory,pid);
    if(now && now.birth!==exited.birth)throw Error('holder-drift');
    if(now && !now.zombie)return false;
    result.rows.length=start;
    result.exited.push(exited);
    return true;
  }
  let descriptors:string[];
  try {descriptors=await readdir(fd);}
  catch(error){if(await ended(error))return;throw error;}
  for(const descriptor of descriptors){
    if(!/^\d+$/.test(descriptor))throw Error('holder-row-invalid');
    try {result.rows.push({pid,path:await readlink(join(fd,descriptor))});}
    catch(error){
      if(await ended(error))return;
      // An individual descriptor can close while its process lives.
      if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;
    }
    if(result.rows.length>250000)throw Error('holder-output-too-large');
  }
}

export async function readProcDescriptors(root:string,uid:number):Promise<ProcDescriptors> {
  if (!isAbsolute(root) || resolve(root) !== root || !Number.isSafeInteger(uid) || uid < 0) throw Error('holder-path-invalid');
  const rootInfo=await lstat(root);
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) throw Error('holder-path-invalid');
  const result:ProcDescriptors={rows:[],exited:[],unknown:[]};
  for(const name of (await readdir(root)).filter(value=>/^\d+$/.test(value))){
    const pid=Number(name);
    if(!Number.isSafeInteger(pid) || pid<=0)throw Error('holder-row-invalid');
    const start=result.rows.length;
    try {await scanProcPid(join(root,name),pid,uid,result);}
    catch(error){
      if(result.rows.length>250000)throw error;
      result.rows.length=start;
      result.unknown.push(pid);
    }
  }
  return result;
}
export type DatabaseHolder = {pid:number;birth:string;path:string};
export type HolderSources = {scan(uid:number):Promise<readonly {pid:number;path:string}[]>;probe:OwnerProbe;uidOf(pid:number):Promise<number|null>};
export async function readDatabaseHolders(uid:number,files:readonly string[],roots:readonly string[],ports:HolderSources):Promise<{pid:number;birth:string;path:string}[]> {
  if (![...files,...roots].every(path => isAbsolute(path) && resolve(path) === path)) throw Error("holder-path-invalid");
  const watched = new Set(files.flatMap(file => [file,`${file}-wal`,`${file}-shm`]));
  const inside = (root:string,path:string) => { const part = relative(root,path); return part !== ".." && !part.startsWith(`..${sep}`) && !isAbsolute(part); };
  const select = (rows:readonly {pid:number;path:string}[]) => {
    const found = new Map<string,{pid:number;path:string}>();
    for (const row of rows) {
      if (!Number.isSafeInteger(row.pid) || row.pid <= 0 || typeof row.path !== "string") throw Error("holder-row-invalid");
      const deleted = row.path.endsWith(" (deleted)");
      const path = deleted ? row.path.slice(0,-10) : row.path;
      if (!isAbsolute(path) || !(watched.has(path) || /\.db(?:-wal|-shm)?$/.test(path) && roots.some(root => inside(root,path)))) continue;
      if (deleted) throw Error("holder-deleted");
      found.set(JSON.stringify([row.pid,path]),{pid:row.pid,path});
    }
    return [...found.values()].sort((a,b) => a.pid-b.pid || a.path.localeCompare(b.path));
  };
  const first = select(await ports.scan(uid)), births = new Map<number,string>();
  for (const {pid} of first) if (!births.has(pid)) {
    const [state,owner] = await Promise.all([ports.probe(pid),ports.uidOf(pid)]);
    if (state.kind !== "live" || !state.startIdentity || owner !== uid) throw Error("holder-unavailable");
    births.set(pid,state.startIdentity);
  }
  const last = select(await ports.scan(uid));
  if (!isDeepStrictEqual(first,last)) throw Error("holder-drift");
  for (const [pid,birth] of births) {
    const [state,owner] = await Promise.all([ports.probe(pid),ports.uidOf(pid)]);
    if (state.kind !== "live" || state.startIdentity !== birth || owner !== uid) throw Error("holder-drift");
  }
  return first.map(item => ({...item,birth:births.get(item.pid)!}));
}
export type UnknownWriter = {kind:string;session?:string;pid?:number;birth?:string;id?:string};
export type ProcessSnapshot = {boot:string;uid:number;rows:readonly RosterProcess[];jobs:readonly Job[];busy:readonly {session:string;kind:"child"|"write";ageMs:number}[];details:readonly ActivityDetail[];auxiliaries:readonly ProcessCandidate[];holders:readonly DatabaseHolder[];unknown:number;unknownWriters?:readonly UnknownWriter[];rosterProblems?:readonly UnknownWriter[];absent:readonly {pid:number;birth:string}[]};
export async function ownerAbsences(saved:readonly Session[], boot:string, probe:(pid:number)=>Promise<{kind:"absent"}|{kind:"unknown"}|{kind:"live";startIdentity:string;pi:boolean}>):Promise<{pid:number;birth:string}[]> {
  const absent:{pid:number;birth:string}[] = [], seen = new Set<number>();
  for (const session of saved) {
    const owner = session.home.owner;
    if (!owner || !boot || session.boot !== boot) continue;
    if (seen.has(owner.pid)) throw Error("duplicate-owner");
    seen.add(owner.pid);
    let state:Awaited<ReturnType<typeof probe>>;
    try { state = await probe(owner.pid); } catch { continue; }
    if (state.kind === "absent" || state.kind === "live" && !!state.startIdentity && state.startIdentity !== owner.birth) absent.push(owner);
  }
  return absent;
}
export type TerminalSources = {uid():number|undefined;associations(root:string):Promise<TerminalAssociation[]>;core(terminal:TerminalIdentity):Promise<CoreIdentity>;get(terminal:TerminalIdentity):Promise<unknown>;
  probe:OwnerProbe;uidOf(pid:number):Promise<number|null>;cwd(pid:number):Promise<string|null>;tree(pid:number,target:number):Promise<SessionProcessTree>};
export type ScratchSources = {now():number;scan(session:string,scratch:string):Promise<{blockers:readonly {id:string}[];complete:boolean}>;mtime(file:string):Promise<number|null>};
export async function readScratchActivity(session:string,scratch:string,ports:ScratchSources):Promise<{busy:{session:string;kind:"write";ageMs:number}[];unknown:number;details:{session:string;kind:"write";id:string;ageMs:number}[]}> {
  const busy:{session:string;kind:"write";ageMs:number}[] = [], details:{session:string;kind:"write";id:string;ageMs:number}[] = [];
  let unknown = 0;
  try {
    if (!isAbsolute(scratch) || resolve(scratch) !== scratch) throw Error("scratch-path-invalid");
    const now = ports.now(), result = await ports.scan(session,scratch);
    if (!Number.isSafeInteger(now) || now < 0 || !result.complete) unknown++;
    for (const blocker of result.blockers) {
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(blocker.id)) { unknown++; continue; }
      const modified = await ports.mtime(join(scratch,"bg",blocker.id,"job.json"));
      if (modified === null || !Number.isFinite(modified) || modified < 0 || modified > now) { unknown++; continue; }
      const ageMs = Math.floor(now-modified);
      busy.push({session,kind:"write",ageMs}); details.push({session,kind:"write",id:blocker.id,ageMs});
    }
    return {busy,unknown,details};
  } catch { return {busy,unknown:unknown+1,details}; }
}
export async function readScratchActivities(session:string,roots:readonly string[],ports:ScratchSources):Promise<Awaited<ReturnType<typeof readScratchActivity>>> {
  const result:Awaited<ReturnType<typeof readScratchActivity>> = {busy:[],unknown:0,details:[]};
  for (const root of new Set(roots)) {
    const activity = await readScratchActivity(session,root,ports);
    result.busy.push(...activity.busy); result.unknown += activity.unknown; result.details.push(...activity.details);
  }
  return result;
}
export async function readRunActivity(session:string,files:readonly string[],ports:{machine?:string;now():number;open(file:string):Db|undefined;probe:OwnerProbe}):Promise<Awaited<ReturnType<typeof readScratchActivity>>> {
  const result:Awaited<ReturnType<typeof readScratchActivity>> = {busy:[],unknown:0,details:[]}, now = ports.now();
  if (!Number.isSafeInteger(now) || now < 0) return {...result,unknown:1};
  for (const file of new Set(files)) {
    try {
      if (!isAbsolute(file) || resolve(file) !== file) throw Error("run-path-invalid");
      const db = ports.open(file);
      if (!db) throw Error("run-store-unavailable");
      try {
        if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='runs'").get()) continue;
        const columns = new Set((db.prepare("PRAGMA table_info(runs)").all() as {name:string}[]).map(column => column.name));
        const pid = columns.has("pid") ? "pid" : "NULL", birth = columns.has("pid_start_time") ? "pid_start_time" : "NULL";
        const origin = columns.has("origin_machine") ? "origin_machine" : "NULL";
        const filterForeign = columns.has("origin_machine") && isMachineId(ports.machine);
        if (filterForeign) {
          for (const row of db.prepare("SELECT DISTINCT origin_machine AS origin FROM runs WHERE session_id=? AND origin_machine IS NOT NULL AND origin_machine COLLATE BINARY != ?").iterate(session,ports.machine) as Iterable<{origin:unknown}>) {
            if (!isMachineId(row.origin)) { result.unknown++; break; }
          }
        }
        const query = `SELECT ${origin} AS origin,id,status,started_at,${pid} AS pid,${birth} AS birth FROM runs WHERE session_id=?${filterForeign ? " AND (origin_machine IS NULL OR origin_machine COLLATE BINARY = ?)" : ""} LIMIT 10001`;
        const rows = (filterForeign ? db.prepare(query).all(session,ports.machine) : db.prepare(query).all(session)) as {origin:unknown;id:unknown;status:unknown;started_at:unknown;pid:unknown;birth:unknown}[];
        if (rows.length > 10000) { result.unknown++; continue; }
        for (const row of rows) {
          if (row.origin !== null && row.origin !== ports.machine) {
            if (!isMachineId(ports.machine) || !isMachineId(row.origin)) result.unknown++;
            continue;
          }
          if (typeof row.status === "string" && ["done","failed","cancelled"].includes(row.status)) {
            if (row.pid == null) continue;
            if (typeof row.pid !== "number" || !Number.isSafeInteger(row.pid) || row.pid <= 0) { result.unknown++; continue; }
            try {
              const before = await ports.probe(row.pid), after = await ports.probe(row.pid);
              if (before.kind === "absent" && after.kind === "absent") continue;
              if (before.kind === "live" && after.kind === "live" && before.startIdentity === after.startIdentity && typeof row.birth === "string" && row.birth && before.startIdentity !== row.birth) continue;
            } catch { /* Unknown process evidence is a hold. */ }
            result.unknown++; continue;
          }
          if (typeof row.status !== "string" || !["queued","running","paused","waiting"].includes(row.status) || typeof row.id !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(row.id) || !Number.isSafeInteger(row.started_at) || (row.started_at as number) < 0 || (row.started_at as number) > now) { result.unknown++; continue; }
          const ageMs = now-(row.started_at as number);
          result.busy.push({session,kind:"write",ageMs}); result.details.push({session,kind:"write",id:row.id,ageMs});
        }
      } finally { db.close(); }
    } catch { result.unknown++; }
  }
  return result;
}
type ActivityProbe = (pid:number)=>Promise<{kind:"absent"}|{kind:"unknown"}|{kind:"live";startIdentity:string;pi:boolean;startedAt?:number}>;
export type ActivityDetail = {session:string;pid:number;birth:string;kind:"child";ageMs:number}|{session:string;id:string;kind:"write";ageMs:number};
export type TreeSources = {uid():number|undefined;now():number;uidOf(pid:number):Promise<number|null>;tree(pid:number):Promise<SessionProcessTree>;probe:ActivityProbe};
export async function readTreeActivity(session:string, owner:{pid:number;birth:string}, ports:TreeSources):Promise<{busy:{session:string;kind:"child";ageMs:number}[];unknown:number;details:ActivityDetail[]}> {
  const busy:{session:string;kind:"child";ageMs:number}[] = [], details:ActivityDetail[] = [];
  let unknown = 0;
  try {
    const uid = ports.uid(), now = ports.now();
    if (uid === undefined || !Number.isSafeInteger(now) || now < 0) throw Error("unavailable");
    const first = await ports.probe(owner.pid);
    if (first.kind !== "live" || first.startIdentity !== owner.birth || await ports.uidOf(owner.pid) !== uid) throw Error("unavailable");
    const tree = await ports.tree(owner.pid);
    for (const child of tree.descendants) {
      try {
        const state = await ports.probe(child.pid);
        if (state.kind === "absent" || state.kind === "live" && state.startIdentity !== child.startIdentity) continue;
        if (state.kind !== "live" || child.ancestryVerified === false || await ports.uidOf(child.pid) !== uid || !Number.isSafeInteger(state.startedAt) || state.startedAt! < 0 || state.startedAt! > now) { unknown++; continue; }
        const after = await ports.probe(child.pid);
        if (after.kind !== "live" || after.startIdentity !== child.startIdentity) { unknown++; continue; }
        const ageMs = now-state.startedAt!;
        busy.push({session,kind:"child",ageMs});
        details.push({session,pid:child.pid,birth:child.startIdentity,kind:"child",ageMs});
      } catch { unknown++; }
    }
    const last = await ports.probe(owner.pid);
    if (last.kind !== "live" || last.startIdentity !== owner.birth || await ports.uidOf(owner.pid) !== uid) throw Error("unavailable");
    return {busy,unknown,details};
  } catch { return {busy:[],unknown:unknown+1,details:[]}; }
}
export function terminalPlacement(value:unknown):import('./deploy-wire').Placement|null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const labels = value as Record<string,unknown>, space = labels['herdr.space'] ?? null, tab = labels['herdr.tab'] ?? null;
    if (![space,tab].every(v => v === null || typeof v === 'string' && v.length > 0 && v.length <= 256 && !/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/.test(v))) return null;
    return {space:space as string|null,tab:tab as string|null};
}
export async function readObservedTerminal(site:Site, record:PresenceRecord, ports:TerminalSources):Promise<RosterProcess["terminal"]> {
  if (!record.sessionId || !record.sessionFile || !record.hcAddress) return null;
  const uid = ports.uid();
  if (uid === undefined) return null;
  const mappings = (await ports.associations(join(site.root,"herdr"))).filter(item => item.owner.sessionId === record.sessionId && item.owner.terminal.address === record.hcAddress);
  if (mappings.length !== 1) return null;
  const mapping = mappings[0], terminal = mapping.owner.terminal;
  if (mapping.owner.sessionFile !== record.sessionFile || mapping.environment.agentDirectory !== site.agentDir) return null;
  const sameCore = (value:CoreIdentity) => value.coreId === terminal.coreId && value.socket === terminal.socket && value.sessionNamespace === terminal.sessionNamespace;
  if (!sameCore(await ports.core(terminal))) return null;
  const raw = await ports.get(terminal);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const detail = raw as Record<string,unknown>, pid = detail.pid, createdAt = detail.created_ms, identity = detail.identity;
  const savedPlacement = terminalPlacement(detail.labels);
  if (!savedPlacement) return null;
  if (detail.address !== terminal.address || detail.state !== "live" || typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0 ||
      typeof createdAt !== "number" || !Number.isSafeInteger(createdAt) || createdAt <= 0 || typeof identity !== "string" || !identity) return null;
  const [shell,owner,shellUid,ownerUid,cwd] = await Promise.all([ports.probe(pid),ports.probe(record.pid),ports.uidOf(pid),ports.uidOf(record.pid),ports.cwd(record.pid)]);
  if (shell.kind !== "live" || owner.kind !== "live" || !owner.pi || owner.startIdentity !== record.startIdentity || shellUid !== uid || ownerUid !== uid || !cwd || cwd !== mapping.owner.cwd) return null;
  const tree = pid === record.pid ? {descendants:[],groups:[]} : await ports.tree(pid,record.pid);
  const members = tree.descendants.filter(item => item.pid === record.pid && item.startIdentity === record.startIdentity && item.ancestryVerified !== false)
    .map(item => ({pid:item.pid,birth:item.startIdentity}));
  const [lastCore,lastRaw,lastShell,lastOwner,lastCwd,lastShellUid,lastOwnerUid,lastMappings] = await Promise.all([ports.core(terminal),ports.get(terminal),ports.probe(pid),ports.probe(record.pid),ports.cwd(record.pid),ports.uidOf(pid),ports.uidOf(record.pid),ports.associations(join(site.root,"herdr"))]);
  if (!sameCore(lastCore) || !lastRaw || typeof lastRaw !== "object" || Array.isArray(lastRaw) || lastShell.kind !== "live" || lastShell.startIdentity !== shell.startIdentity ||
      lastOwner.kind !== "live" || !lastOwner.pi || lastOwner.startIdentity !== record.startIdentity || lastCwd !== cwd || lastShellUid !== uid || lastOwnerUid !== uid) return null;
  const last = lastRaw as Record<string,unknown>;
  const matching = lastMappings.filter(item => item.owner.sessionId === record.sessionId && item.owner.terminal.address === record.hcAddress);
  if (matching.length !== 1 || !isDeepStrictEqual(mapping,matching[0]) || last.address !== terminal.address || last.state !== "live" || last.pid !== pid || last.created_ms !== createdAt || last.identity !== identity || !isDeepStrictEqual(terminalPlacement(last.labels),savedPlacement)) return null;
  return {id:terminal.terminalId,address:terminal.address,core:terminal.coreId,createdAt,pid,birth:shell.startIdentity,cwd,placement:savedPlacement,members};
}
export function readScratchRoots(site:Site,preStopStores?:readonly string[]):string[] {
  const roots = new Set<string>();
  const add = (path:unknown) => {
    if (typeof path !== "string" || !isAbsolute(path) || resolve(path) !== path) throw Error("scratch-path-invalid");
    roots.add(path);
  };
  add(join(site.root,"scratch"));
  // Before settlement we cannot open the catalog. Private stores and
  // their runtime directories share the same store-key digest.
  if(preStopStores){
    for(const file of preStopStores){
      add(join(dirname(file),'scratch'));
      if(dirname(file)===join(site.root,'roam','stores') && /^[a-f0-9]{64}\.db$/.test(basename(file)))
        add(join(site.root,'roam','state',basename(file,'.db'),'agent-tmp'));
    }
    return [...roots].sort();
  }
  const db = openDiagnosticSnapshot(join(site.root,"spider.db"));
  if (!db) throw Error("scratch-catalog-unavailable");
  try {
    for (const link of listStoreLinks(db)) {
      const verified = readStoreLink(db,link.key);
      if (!verified || !isAbsolute(verified.file) || resolve(verified.file) !== verified.file) throw Error("scratch-path-invalid");
      if (!verified.key.startsWith("worktree:")) continue;
      if (verified.storage === "private") {
        const key = createHash("sha256").update(verified.key).digest("hex");
        add(join(site.root,"roam","state",key,"agent-tmp"));
      } else add(join(dirname(verified.file),"scratch"));
    }
    const has = (table:string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
    if (has("projects")) for (const row of db.prepare("SELECT db_path FROM projects").all() as {db_path:unknown}[]) {
      if (typeof row.db_path !== "string" || !isAbsolute(row.db_path) || resolve(row.db_path) !== row.db_path) throw Error("scratch-path-invalid");
      add(join(dirname(row.db_path),"scratch"));
    }
    for (const table of ["roam_folder_associations","roam_workspace_maps"]) if (has(table)) {
      for (const row of db.prepare(`SELECT path FROM ${table}`).all() as {path:unknown}[]) {
        if (typeof row.path !== "string" || !isAbsolute(row.path) || resolve(row.path) !== row.path) throw Error("scratch-path-invalid");
        add(join(row.path,".spider","scratch"));
      }
    }
    return [...roots].sort();
  } finally { db.close(); }
}
export function readWatchedPaths(site:Site,rows:readonly RosterProcess[]):{files:string[];roots:string[]} {
  const files = new Set<string>([join(site.root,"spider.db")]), roots = new Set<string>([site.root,site.agentDir]);
  const addRoot = (value:unknown) => {
    if (typeof value !== "string" || !isAbsolute(value) || resolve(value) !== value) throw Error("holder-path-invalid");
    roots.add(value); files.add(join(value,".spider","project.db"));
  };
  for (const row of rows) if (row.terminal) addRoot(row.terminal.cwd);
  const db = openDiagnosticSnapshot(join(site.root,"spider.db"));
  if (!db) throw Error("holder-catalog-unavailable");
  try {
    for (const link of listStoreLinks(db)) {
      const verified = readStoreLink(db,link.key);
      if (!verified || !isAbsolute(verified.file) || resolve(verified.file) !== verified.file) throw Error("holder-path-invalid");
      files.add(verified.file);
    }
    const has = (table:string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
    if (has("projects")) for (const row of db.prepare("SELECT db_path FROM projects").all() as {db_path:unknown}[]) {
      if (typeof row.db_path !== "string" || !isAbsolute(row.db_path) || resolve(row.db_path) !== row.db_path) throw Error("holder-path-invalid");
      files.add(row.db_path);
    }
    if (has("roam_folder_associations")) for (const row of db.prepare("SELECT path,git_common_dir FROM roam_folder_associations").all() as {path:unknown;git_common_dir:unknown}[]) {
      addRoot(row.path);
      if (row.git_common_dir !== null) {
        if (typeof row.git_common_dir !== "string" || !isAbsolute(row.git_common_dir) || resolve(row.git_common_dir) !== row.git_common_dir) throw Error("holder-path-invalid");
        files.add(join(row.git_common_dir,"spider","repo.db"));
      }
    }
    if (has("roam_workspace_maps")) for (const row of db.prepare("SELECT path FROM roam_workspace_maps").all() as {path:unknown}[]) addRoot(row.path);
    return {files:[...files].sort(),roots:[...roots].sort()};
  } finally { db.close(); }
}
/** An absent row means resident. A move or a foreign home is not absence. */
export function observedHome(site:Site,sessionId:string):Pick<Home,'sessionId'|'machine'|'epoch'>|null {
  const db = openDiagnosticSnapshot(join(site.root,"spider.db"));
  if (!db) throw Error("home-unavailable");
  try {
    const row = db.prepare("SELECT machine_id,epoch,state,destination FROM session_homes WHERE session_id=?").get(sessionId) as {machine_id:unknown;epoch:unknown;state:unknown;destination:unknown}|undefined;
    if (row && (row.state !== "running" || row.destination !== null || row.machine_id !== site.machine || !Number.isSafeInteger(row.epoch) || (row.epoch as number) < 1)) return null;
    return {sessionId,machine:site.machine,epoch:row ? row.epoch as number : null};
  } finally { db.close(); }
}
export async function readObservedHome(site:Site, record:PresenceRecord):Promise<Home|null> {
  if (!record.sessionId) return null;
  const home=observedHome(site,record.sessionId);
  if(!home)return null;
  const build = record.build ? `${record.build.sha}@${record.build.builtAt} v${record.build.version}` : null;
  return {...home,owner:{pid:record.pid,birth:record.startIdentity},role:"ordinary",build};
}
type OwnerProbe = (pid:number)=>Promise<{kind:"absent"}|{kind:"unknown"}|{kind:"live";startIdentity:string;pi:boolean}>;
export type FeedWriterSources = {list(root:string):Promise<readonly {session:string;pid:number;birth:string;generation:string}[]>;probe:OwnerProbe;uidOf(pid:number):Promise<number|null>};
export async function readFeedWriterRecords(root:string,uid:number):Promise<Awaited<ReturnType<FeedWriterSources["list"]>>> {
  const files = await jsonFiles(join(root,"feed-writers"));
  const rows = [];
  for (const file of files) {
    const session = basename(file,".json");
    const value = await readPrivateJson(file,async handle => {
      const info = await handle.stat();
      if (info.nlink !== 1 || info.uid !== uid || (info.mode & 0o7777) !== 0o600) throw Error("feed-writer-invalid");
    },4096) as {pid?:unknown;startIdentity?:unknown;generation?:unknown}|null;
    if (!value || typeof value.pid !== "number" || typeof value.startIdentity !== "string" || typeof value.generation !== "string") throw Error("feed-writer-invalid");
    rows.push({session,pid:value.pid,birth:value.startIdentity,generation:value.generation});
  }
  return rows;
}
export async function readFeedWriters(root:string,uid:number,ports:FeedWriterSources,report?:(writer:UnknownWriter)=>void):Promise<number> {
  if (!isAbsolute(root) || resolve(root) !== root || !Number.isSafeInteger(uid) || uid < 0) throw Error("feed-path-invalid");
  const list = async () => {
    const rows = [...await ports.list(root)].sort((a,b) => a.session.localeCompare(b.session));
    const seen = new Set<string>();
    for (const row of rows) {
      if (!isSessionId(row.session) || seen.has(row.session) || !Number.isSafeInteger(row.pid) || row.pid <= 0 || !row.birth || !row.generation) throw Error("feed-writer-invalid");
      seen.add(row.session);
    }
    return rows;
  };
  const first = await list();
  let unknown = 0;
  for (const row of first) {
    try {
      const before = await ports.probe(row.pid), after = await ports.probe(row.pid);
      if (before.kind === "absent" && after.kind === "absent") continue;
      if (before.kind !== "live" || after.kind !== "live" || before.startIdentity !== after.startIdentity || await ports.uidOf(row.pid) !== uid) { unknown++; report?.({kind:'feed',session:row.session,pid:row.pid,birth:row.birth}); continue; }
      if (before.startIdentity === row.birth) { unknown++; report?.({kind:'feed',session:row.session,pid:row.pid,birth:row.birth}); }
    } catch { unknown++; report?.({kind:'feed',session:row.session,pid:row.pid,birth:row.birth}); }
  }
  if (!isDeepStrictEqual(first,await list())) throw Error("feed-writer-drift");
  return unknown;
}
type LockOwner = {sessionId:string;identity:{pid:number;startIdentity:string};bootId:string};
export type KnownProcessSources = {identity(root:string):{machineId:string;role:string}|Promise<{machineId:string;role:string}>;boot():Promise<string>;uid():number|undefined;jobs(root:string):Promise<Job[]>;probe:OwnerProbe;
  presence(root:string):Promise<PresenceRecord[]>;locks(root:string):Promise<LockOwner[]>;pending(root:string):Promise<{sessionId:string;operationId:string}[]>;candidates(uid:number):Promise<ProcessCandidate[]>;feed(root:string,uid:number):Promise<number|{unknown:number;writers:UnknownWriter[]}>;inspect(root:string,id:string):Promise<IdLockObservation|null>;uidOf(pid:number):Promise<number|null>;executable(pid:number):Promise<string|null>;
  terminal(site:Site,record:PresenceRecord):Promise<RosterProcess["terminal"]>;home(site:Site,record:PresenceRecord):Promise<Home|null>;
  activity(record:PresenceRecord):Promise<{busy:{session:string;kind:"child"|"write";ageMs:number}[];unknown:number;details:ActivityDetail[]}>;
  detached(session:Session):Promise<{busy:{session:string;kind:"child"|"write";ageMs:number}[];unknown:number;details:ActivityDetail[]}>;holders(site:Site,rows:readonly RosterProcess[]):Promise<DatabaseHolder[]>};
function sameOwnerPresence(before:PresenceRecord, after:PresenceRecord):boolean {
  const {turn:a,...first} = before, {turn:b,...second} = after;
  return isDeepStrictEqual(first,second) && (a === undefined && b === undefined || !!a && !!b && a.active === b.active && a.seq === b.seq && a.since === b.since);
}
export async function observeKnownProcesses(site:Site, saved:readonly Session[], sources:KnownProcessSources):Promise<ProcessSnapshot> {
  const [identity,boot,jobs] = await Promise.all([sources.identity(site.root),sources.boot(),sources.jobs(site.root)]);
  const uid = sources.uid();
  if (identity.machineId !== site.machine || identity.role !== site.role || !boot || uid === undefined || !Number.isSafeInteger(uid) || uid < 0) throw Error("unavailable");
  const root = join(site.root,"herdr");
  const [absent,records,locks,pending,candidates,feed] = await Promise.all([ownerAbsences(saved,boot,sources.probe),sources.presence(root),sources.locks(root),sources.pending(site.root),sources.candidates(uid),sources.feed(root,uid)]);
  const feedCount = typeof feed === 'number' ? feed : feed.unknown;
  if (!Number.isSafeInteger(feedCount) || feedCount < 0 || typeof feed !== 'number' && !Array.isArray(feed.writers)) throw Error("feed-unavailable");
  const rows:RosterProcess[] = [], busy:ProcessSnapshot["busy"][number][] = [], details:ActivityDetail[] = [], seenSessions = new Set<string>(), seenPids = new Set<number>();
  const unknownWriters:UnknownWriter[] = [{kind:'inventory-incomplete'},...(typeof feed === 'number' ? [] : feed.writers),...pending.map(item => ({kind:'pending',session:item.sessionId,id:item.operationId}))], rosterProblems:UnknownWriter[] = [];
  let unknown = 1 + feedCount + new Set(pending.map(item => JSON.stringify([item.sessionId,item.operationId]))).size; // Independent writers are not yet fully inventoried.
  for (const presence of records) {
    const uncertain = () => {
      unknown++;
      const writer = {kind:'presence',pid:presence.pid,birth:presence.startIdentity,...(presence.sessionId ? {session:presence.sessionId} : {})};
      unknownWriters.push(writer);
      if (presence.kind === 'top-level') rosterProblems.push(writer);
    };
    let state:Awaited<ReturnType<OwnerProbe>>;
    try { state = await sources.probe(presence.pid); } catch { uncertain(); continue; }
    if (state.kind === "absent" || state.kind === "live" && state.startIdentity !== presence.startIdentity) continue;
    if (state.kind !== "live" || !state.pi || presence.kind !== "top-level" || !presence.sessionId || seenSessions.has(presence.sessionId) || seenPids.has(presence.pid)) { uncertain(); continue; }
    seenSessions.add(presence.sessionId); seenPids.add(presence.pid);
    try {
      const lock = await sources.inspect(root,presence.sessionId), ownerUid = await sources.uidOf(presence.pid);
      if (!lock || lock.bootId !== boot || lock.pendingOperationId !== null || lock.identity.pid !== presence.pid || lock.identity.startIdentity !== presence.startIdentity || ownerUid !== uid ||
          locks.filter(item => item.sessionId === presence.sessionId && item.bootId === boot && item.identity.pid === presence.pid && item.identity.startIdentity === presence.startIdentity).length !== 1) { uncertain(); continue; }
      const [terminal,home,activity,executable] = await Promise.all([sources.terminal(site,presence),sources.home(site,presence),sources.activity(presence),sources.executable(presence.pid)]);
      if (!executable || !isAbsolute(executable) || resolve(executable) !== executable) throw Error("executable-unavailable");
      const [after,afterUid,afterLock,afterRecords,afterExecutable] = await Promise.all([sources.probe(presence.pid),sources.uidOf(presence.pid),sources.inspect(root,presence.sessionId),sources.presence(root),sources.executable(presence.pid)]);
      const matching = afterRecords.filter(item => item.pid === presence.pid && item.startIdentity === presence.startIdentity);
      if (after.kind !== "live" || !after.pi || after.startIdentity !== presence.startIdentity || afterUid !== uid || afterExecutable !== executable || !isDeepStrictEqual(lock,afterLock) || matching.length !== 1 || !sameOwnerPresence(presence,matching[0])) { uncertain(); continue; }
      if (!Number.isSafeInteger(activity.unknown) || activity.unknown < 0) { uncertain(); continue; }
      if (activity.unknown) unknownWriters.push({kind:'activity',session:presence.sessionId,pid:presence.pid,birth:presence.startIdentity});
      unknown += activity.unknown; busy.push(...activity.busy); details.push(...activity.details);
      rows.push({presence:matching[0],lock,process:{kind:"live",pid:presence.pid,birth:presence.startIdentity,uid,pi:true,executable},terminal,home});
    } catch { uncertain(); }
  }
  for (const session of saved) {
    const owner = session.home.owner;
    if (!owner || rows.some(row => row.presence.sessionId === session.home.sessionId) || !absent.some(item => item.pid === owner.pid && item.birth === owner.birth)) continue;
    try {
      const activity = await sources.detached(session);
      if (!Number.isSafeInteger(activity.unknown) || activity.unknown < 0) throw Error("activity-unavailable");
      if (activity.unknown) unknownWriters.push({kind:'activity',session:session.home.sessionId});
      unknown += activity.unknown; busy.push(...activity.busy); details.push(...activity.details);
    } catch { unknown++; unknownWriters.push({kind:'activity',session:session.home.sessionId}); }
  }
  for (const lock of locks) if (!records.some(record => record.sessionId === lock.sessionId && record.pid === lock.identity.pid && record.startIdentity === lock.identity.startIdentity)) {
    try {
      const state = await sources.probe(lock.identity.pid);
      if (state.kind === "unknown" || state.kind === "live" && state.startIdentity === lock.identity.startIdentity) { unknown++; unknownWriters.push({kind:'lock',session:lock.sessionId,pid:lock.identity.pid,birth:lock.identity.startIdentity}); }
    } catch { unknown++; unknownWriters.push({kind:'lock',session:lock.sessionId,pid:lock.identity.pid,birth:lock.identity.startIdentity}); }
  }
  const auxiliaries:ProcessCandidate[] = [], seenCandidates = new Set<number>();
  for (const candidate of candidates) {
    const known = rows.some(row => row.process.kind === 'live' && row.process.pid === candidate.pid && row.process.birth === candidate.birth) || details.some(detail => detail.kind === 'child' && detail.pid === candidate.pid && detail.birth === candidate.birth);
    if (!known || candidate.kind === 'broker') unknownWriters.push({kind:candidate.kind,pid:candidate.pid,...(candidate.birth ? {birth:candidate.birth} : {})});
    if (!Number.isSafeInteger(candidate.pid) || candidate.pid <= 0 || seenCandidates.has(candidate.pid) || candidate.uid !== uid || !candidate.birth) { unknown++; continue; }
    seenCandidates.add(candidate.pid);
    if (candidate.kind === "pi") {
      if (!rows.some(row => row.process.kind === "live" && row.process.pid === candidate.pid && row.process.birth === candidate.birth) && !details.some(detail => detail.kind === "child" && detail.pid === candidate.pid && detail.birth === candidate.birth)) unknown++;
    } else if (candidate.kind === "supervisor") {
      if (!details.some(detail => detail.kind === "child" && detail.pid === candidate.pid && detail.birth === candidate.birth)) unknown++;
      auxiliaries.push(candidate);
    } else if (candidate.kind === "broker") {
      // A live Pi does not establish that it owns this broker.
      unknown++;
      auxiliaries.push(candidate);
    } else unknown++;
  }
  let holders:DatabaseHolder[];
  try {holders=await sources.holders(site,rows);}
  catch(error){
    holders=[];
    const issues=error instanceof UnreadableHolders ? error.pids.map(pid=>({kind:'holder-unavailable',pid})) : [{kind:'holder-unavailable'}];
    unknown+=issues.length;unknownWriters.push(...issues);
  }
  const unowned=new Set<string>();
  for (const holder of holders) {
    const known = rows.some(row => row.process.kind === "live" && row.process.pid === holder.pid && row.process.birth === holder.birth) ||
      details.some(detail => detail.kind === "child" && detail.pid === holder.pid && detail.birth === holder.birth) ||
      jobs.some(job => job.active && job.pid === holder.pid && job.birth === holder.birth) ||
      auxiliaries.some(candidate => candidate.pid === holder.pid && candidate.birth === holder.birth);
    if (!known) { unowned.add(JSON.stringify([holder.pid,holder.birth])); unknownWriters.push({kind:'holder',pid:holder.pid,birth:holder.birth}); }
  }
  unknown += unowned.size;
  return {boot,uid,jobs,rows,busy,details,auxiliaries,holders,unknown,unknownWriters,rosterProblems,absent};
}
const execute = promisify(execFile);
async function localUid(pid:number):Promise<number|null> {
  try {
    const {stdout} = await execute("/bin/ps",["-p",String(pid),"-o","uid="],{encoding:"utf8",timeout:1000,env:{PATH:"/usr/bin:/bin",LC_ALL:"C"}});
    const value = stdout.trim(); return /^\d+$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : null;
  } catch { return null; }
}
async function localCwd(pid:number):Promise<string|null> {
  if (process.platform === "linux") {
    try { const cwd = await readlink(`/proc/${pid}/cwd`); return cwd.endsWith(" (deleted)") ? null : cwd; } catch { return null; }
  }
  if (process.platform !== "darwin") return null;
  try {
    const {stdout} = await execute("/usr/sbin/lsof",["-nP","-a","-p",String(pid),"-d","cwd","-F0n"],{encoding:"utf8",timeout:3000,maxBuffer:65536,env:{PATH:"/usr/bin:/bin",LC_ALL:"C"}});
    const values = stdout.split("\0").map(field => field.replace(/^\n+/,"")).filter(field => field.startsWith("n")).map(field => field.slice(1));
    return values.length === 1 ? values[0] : null;
  } catch { return null; }
}
async function localExecutable(pid:number):Promise<string|null> {
  try {
    let candidate:string;
    if (process.platform === "linux") candidate = await readlink(`/proc/${pid}/exe`);
    else if (process.platform === "darwin") {
      const {stdout,stderr} = await execute("/usr/sbin/lsof",["-nP","-a","-p",String(pid),"-d","txt","-F0pn"],{encoding:"utf8",timeout:5000,maxBuffer:4*1024*1024,env:{PATH:"/usr/bin:/bin",LC_ALL:"C"}});
      if (stderr.trim()) return null;
      const paths = [...new Set(parseLsofHolders(stdout).filter(row => row.pid === pid && ["node","nodejs","pi"].includes(basename(row.path))).map(row => row.path))];
      if (paths.length !== 1) return null;
      candidate = paths[0];
    } else return null;
    if (!isAbsolute(candidate) || candidate.endsWith(" (deleted)")) return null;
    const path = await realpath(candidate), info = await stat(path);
    return info.isFile() && isAbsolute(path) && resolve(path) === path ? path : null;
  } catch { return null; }
}
type PreStopScope=import('./deploy-stop-types').PreStopScope;
async function localHolders(site:Site,rows:readonly RosterProcess[],basis?:PreStopScope):Promise<DatabaseHolder[]> {
  const uid = process.getuid?.();
  if (uid === undefined) throw Error("holder-unavailable");
  const watched = basis?{files:[...basis.former.stores,join(site.root,'roam','journal.db')],roots:basis.roots}:readWatchedPaths(site,rows);
  return readDatabaseHolders(uid,watched.files,watched.roots,{probe:probeLocalProcess,uidOf:localUid,async scan(owner) {
    if (process.platform === 'linux') {
      const scan=await readProcDescriptors('/proc',owner);
      if(scan.unknown.length)throw new UnreadableHolders(scan.unknown);
      return scan.rows;
    }
    if (process.platform !== "darwin") throw Error("holder-unavailable");
    const {stdout,stderr} = await execute("/usr/sbin/lsof",["-nP","-u",String(owner),"-F0pn"],{encoding:"utf8",timeout:15000,maxBuffer:32*1024*1024,env:{PATH:"/usr/bin:/bin",LC_ALL:"C"}});
    if (stderr.trim()) throw Error("holder-unavailable");
    return parseLsofHolders(stdout);
  }});
}
async function localTerminal(site:Site, record:PresenceRecord):Promise<RosterProcess["terminal"]> {
  const {binary,env} = localHerdrConnection(site.root);
  const targetEnv = (terminal:TerminalIdentity):NodeJS.ProcessEnv => ({...env,HC_SOCKET:terminal.socket,HC_SESSION:terminal.sessionNamespace,PI_CODING_AGENT_DIR:site.agentDir});
  return readObservedTerminal(site,record,{
    uid:() => process.getuid?.(),associations:root => createTerminalRegistry(root).list((_file,error) => { throw error; }),
    core:terminal => observeCoreIdentity(binary,targetEnv(terminal),{timeoutMs:5000}),
    get:terminal => invokeCli(binary,["get",terminal.address,"--json"],targetEnv(terminal),1024*1024,undefined,{timeoutMs:5000}),
    probe:probeLocalProcess,uidOf:localUid,cwd:localCwd,tree:(pid,target) => localProcessTree(pid,{verifyAncestry:true,targetPid:target}),
  });
}
async function localRecordedActivity(site:Site,session:string,basis?:PreStopScope) {
  const roots=readScratchRoots(site,basis?.former.stores);
  const [scratch,runs] = await Promise.all([
    readScratchActivities(session,roots,{now:Date.now,
      scan:(id,path) => scanBackgroundScratch(id as RoamSessionId,path,{strict:true}),
      async mtime(file) { try { const stat = await lstat(file); return stat.isFile() && !stat.isSymbolicLink() && (!process.getuid || stat.uid === process.getuid()) ? stat.mtimeMs : null; } catch { return null; } },
    }),
    basis?null:readRunActivity(session,readWatchedPaths(site,[]).files,{machine:site.machine,now:Date.now,open:openDiagnosticSnapshot,probe:probeLocalProcess}),
  ]);
  if(!runs)return scratch;
  return {busy:[...scratch.busy,...runs.busy],unknown:scratch.unknown+runs.unknown,details:[...scratch.details,...runs.details]};
}
export function observeProcesses(site:Site,saved:readonly Session[]=[]):Promise<ProcessSnapshot>{
  return observePhysicalProcesses(site,saved);
}
export function observeTrialProcesses(site:Site,saved:readonly Session[],basis:PreStopScope):Promise<ProcessSnapshot>{
  return observePhysicalProcesses(site,saved,basis);
}
async function observePhysicalProcesses(site:Site,saved:readonly Session[],basis?:PreStopScope):Promise<ProcessSnapshot> {
  return observeKnownProcesses(site,saved,{identity:readLocalIdentity,boot:localBootId,uid:() => process.getuid?.(),jobs:observeJobs,probe:probeLocalProcess,
    presence:root => createProcessPresence(root).list(),locks:listIdLockOwners,inspect:inspectIdLock,uidOf:localUid,executable:localExecutable,terminal:localTerminal,
    async home(target,record){
      if(!basis)return readObservedHome(target,record);
      const session=saved.find(s=>s.home.sessionId===record.sessionId),owner=session?.home.owner;
      if(!session || !owner || owner.pid!==record.pid || owner.birth!==record.startIdentity || session.file!==record.sessionFile)return null;
      const build=record.build?`${record.build.sha}@${record.build.builtAt} v${record.build.version}`:null;
      return {...session.home,build};
    },
    async feed(root,uid) {
      const writers:UnknownWriter[] = [];
      const unknown = await readFeedWriters(root,uid,{probe:probeLocalProcess,uidOf:localUid,list:base => readFeedWriterRecords(base,uid)},writer => writers.push(writer));
      return {unknown,writers};
    },
    async pending(root) { const [locks,reservations] = await Promise.all([listPendingIdLocks(join(root,"herdr")),inspectIntentReservations(root, "discovery")]); return [...locks,...reservations]; },
    candidates:uid => readRelevantProcesses(uid,{probe:probeLocalProcess,uidOf:localUid,async table(owner) {
      const {stdout} = await execute("/bin/ps",["-ww","-U",String(owner),"-o","pid=,comm=,args="],{encoding:"utf8",timeout:5000,maxBuffer:8*1024*1024,env:{PATH:"/usr/bin:/bin",LC_ALL:"C"}});
      return stdout;
    }}),
    holders:(target,rows)=>localHolders(target,rows,basis),
    detached:session => localRecordedActivity(site,session.home.sessionId,basis),
    async activity(record) {
      const session = record.sessionId!;
      const [tree,recorded] = await Promise.all([
        readTreeActivity(session,{pid:record.pid,birth:record.startIdentity},{uid:() => process.getuid?.(),now:Date.now,uidOf:localUid,
          tree:pid => localProcessTree(pid,{verifyAncestry:true}),probe:pid => probeLocalProcess(pid,true)}),
        localRecordedActivity(site,session,basis),
      ]);
      return {busy:[...tree.busy,...recorded.busy],unknown:tree.unknown+recorded.unknown,details:[...tree.details,...recorded.details]};
    }});
}
