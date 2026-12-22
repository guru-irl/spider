import { readMigrationRun } from "./deploy-hub-reader";
import { parseBuildId } from "../../../scripts/build-id.mjs";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, open, readdir, realpath, unlink } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import type { MachineId } from "@spider/db-core/roam/types";
import { withProcessLock, writePrivateJson } from "@spider/herdr/sessions/registry";
import { isMachineId } from "./machine-id";
import { isSessionId } from "./session-id";
import { localBootId } from "@spider/herdr/sessions/id-lock";
import { uptime } from "node:os";
import type { MigrationSpec } from "./fleet-migration";
import type { Release } from "./deploy-release";
import { actionId, canonicalJson, deployPhases, isPhase, strictFleetJson, type Phase } from "./deploy-wire";
import { verifyRestoreReceipt } from "./fleet-restore-receipt";

export type RunId = string;
export type Digest = string;
export type Ms = number;
export type Owner = {pid:number;birth:string};
export type Step = Phase;
export type Reason = typeof reasons[number];
export type Home = {sessionId:string;machine:MachineId;epoch:number|null;owner:Owner|null;role:"ordinary"|"router"|"controller";build:string|null};
export type FleetSpec = CompatibleSpec | MigrationSpec;
export type CompatibleSpec = Pick<Release,"readyAt"|"archiveSha256"|"releaseSha256"|"schema"> & {
  build:readonly [string,string];
  version:2; run:RunId; hub:MachineId; runtime:string; workers:Readonly<Record<MachineId,Digest>>;
  bootstrap:Readonly<Record<MachineId,{run:RunId;action:Digest;slot:"in"}>>; drainBudgetMs:120000;
  machines:readonly MachineId[]; homes:readonly Home[]; rosterSha256:Digest; scopeSha256:Digest;
  authoritySha256:Digest; settings:Readonly<Record<MachineId,Digest>>;
};
export type Effect = {target:MachineId;action:Digest;step:Step;session?:string};
type Abort = Effect & {kind:"abort";reason:"busy"|"explicit-failure";affected:readonly string[];digest:Digest;restore:{action:Digest;receiptSha256:Digest}};
type Result = Effect & ({kind:"unpublished"}|{kind:"success";digest:Digest;receiptSha256?:Digest}|{kind:"failed"|"hold"|"observe";reason:Reason});
type RestoreIntent = Effect & {kind:"restore-intent";step:"resume";failed:Digest;inputsSha256:Digest};
export type FleetEvent = (Effect & {kind:"intent";inputsSha256?:Digest|null}) | RestoreIntent | Result | Abort;
export type Entry = {intent:Effect;inputsSha256?:Digest|null;restoreOf?:Digest;intentAt:Ms;revision:number;ordinal:number;nonce:string;result:Result|null;resultAt?:Ms};
export type TargetState = {target:MachineId;history:readonly Entry[];abort?:Abort;next:Step|"observe"|"hold"|"done"|"cancelled"|"restored"};
type Terminal = "completed"|"restored"|"cancelled";
export type FleetRun = {
  directory:string;spec:FleetSpec;specSha256:Digest;revision:number;deadline:Ms;lastAt:Ms;
  targets:readonly TargetState[];next:readonly TargetState["next"][];outcome:"active"|"blocked"|Terminal;
  sleepMs:number;unknownMs:number;
};
type Clock = {at:Ms;mono:Ms;up:Ms;boot:string};
type Change = FleetEvent | {kind:"close";outcome:Terminal};
type Row = Clock & {event:Change;nonce?:string};
type Stored = {spec:CompatibleSpec;specSha256:Digest;revision:number;start:Clock;journal:Row[]};
type Target = Omit<TargetState,"history"> & {history:Entry[]};
const RECORD_BYTES = 1024 * 1024;
const MAX_ATTEMPTS = 3;
export const reasons = ["missing-reply","unknown-effect","explicit-failure","receipt-invalid","evidence-conflict","observation-missing","stale","owner-drift","build-mismatch","settings-mismatch","health-failed","busy","clock-uncertain","reservation-lost","node-unavailable","incompatible","not-authorized","unavailable"] as const;
const uuid = (x:unknown):x is string => typeof x === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(x);
const digest = (x:unknown):x is Digest => typeof x === "string" && /^[0-9a-f]{64}$/.test(x);
const text = (x:unknown):x is string => typeof x === "string" && x.length > 0 && x.length <= 256 && !/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/.test(x);
const uint = (x:unknown):x is number => Number.isSafeInteger(x) && !Object.is(x,-0) && (x as number) >= 0;
const object = (x:unknown):x is Record<string,unknown> => !!x && typeof x === "object" && !Array.isArray(x);
const keys = (x:Record<string,unknown>,...names:string[]) => Object.keys(x).length === names.length && names.every(k => Object.hasOwn(x,k));
const equal = (a:unknown,b:unknown) => canonicalJson(a) === canonicalJson(b);
const hash = (x:unknown) => createHash("sha256").update(canonicalJson(x)).digest("hex");
export function phases(_spec:FleetSpec):readonly Phase[] {return deployPhases;}

/** Bootstrap has its own action before the spec-consuming jobs. */
export function workerPins(run:RunId,workers:FleetSpec["workers"]):Pick<FleetSpec,"workers"|"bootstrap"> {
  const bootstrap = Object.fromEntries(Object.entries(workers).map(([machine,sha]) =>
    [machine,{run,action:actionId(run,machine,"stage",sha,0),slot:"in" as const}]));
  return {workers,bootstrap};
}
export function workerFor(run:Pick<FleetRun,"spec">,machine:MachineId):Digest {
  const {workers,machines} = run.spec;
  if (!machines.includes(machine) || !object(workers) || !Object.hasOwn(workers,machine) || !digest(workers[machine])) throw Error("record-invalid");
  return workers[machine];
}
function validBuild(value:unknown):value is FleetSpec["build"] {
  if (!Array.isArray(value) || value.length !== 2 || !value.every(text)) return false;
  const [marker,commit] = value, id = parseBuildId(marker);
  return !!id && !id.dirty && id.sha !== "unknown" && marker === `SPIDER_BUILD_ID=${id.sha}@${id.builtAt} v${id.version}` &&
    /^SPIDER_BUILD_COMMIT=[a-f0-9]{40}$/.test(commit) && commit.startsWith(`SPIDER_BUILD_COMMIT=${id.sha}`);
}
export function buildLines(build:string):FleetSpec["build"] {
  const lines = build.split("\n");
  if (!validBuild(lines)) throw Error("record-invalid");
  return lines;
}
export function isReleaseBuild(value:unknown):value is string {
  return typeof value === "string" && validBuild(value.split("\n"));
}
export function presenceBuild(build:FleetSpec["build"]|string):string {
  const lines = typeof build === "string" ? buildLines(build) : build;
  if (!validBuild(lines)) throw Error("record-invalid");
  return lines[0].slice("SPIDER_BUILD_ID=".length);
}
function validSpec(s:unknown):s is CompatibleSpec {
  if (!object(s) || !keys(s,"version","run","readyAt","hub","archiveSha256","releaseSha256","schema","runtime","workers","bootstrap","build","machines","homes","scopeSha256","authoritySha256","settings","rosterSha256","drainBudgetMs") ||
    s.version !== 2 || !uuid(s.run) || !uint(s.readyAt) || !Number.isSafeInteger(s.readyAt + 600000) || s.drainBudgetMs !== 120000 ||
    ![s.archiveSha256,s.releaseSha256,s.rosterSha256,s.scopeSha256,s.authoritySha256].every(digest) ||
    !uint(s.schema) || !text(s.runtime) || !validBuild(s.build) || !Array.isArray(s.machines) || s.machines.length > 256 || !s.machines.every(isMachineId) ||
    !isMachineId(s.hub) || !s.machines.includes(s.hub) || new Set(s.machines).size !== s.machines.length ||
    !object(s.workers) || !keys(s.workers,...s.machines) || !Object.values(s.workers).every(digest) ||
    !object(s.bootstrap) || !equal(s.bootstrap,workerPins(s.run,s.workers as FleetSpec["workers"]).bootstrap) ||
    !Array.isArray(s.homes) || s.homes.length > 4096 || !object(s.settings) || !keys(s.settings,...s.machines) || !Object.values(s.settings).every(digest)) return false;
  const ids = new Set<string>(), owners = new Set<string>();
  let saved = false;
  for (const h of s.homes) {
    if (!object(h) || !keys(h,"sessionId","machine","epoch","owner","role","build") || !isSessionId(h.sessionId) || ids.has(h.sessionId) ||
      !isMachineId(h.machine) || !s.machines.includes(h.machine) || !(h.epoch === null || uint(h.epoch)) ||
      !(h.build === null || text(h.build)) || !object(h.owner) || !keys(h.owner,"pid","birth") || !uint(h.owner.pid) || !h.owner.pid || !text(h.owner.birth)) return false;
    if (h.role === "controller") {
      if (saved || h.machine !== s.hub) return false;
      saved = true;
    } else if (h.role !== "ordinary" && h.role !== "router") return false;
    const key = `${h.machine}:${h.owner.pid}`;
    if (owners.has(key)) return false;
    owners.add(key); ids.add(h.sessionId);
  }
  // Reserve three intent/result pairs and one reconciliation per operation.
  // A normal run has at least as many operations as a restricted restore.
  const operations = s.machines.length * deployPhases.length + 2 * ids.size;
  return Buffer.byteLength(JSON.stringify(s)) + operations * (MAX_ATTEMPTS*2+1) * 448 +
    s.machines.length * 512 + ids.size * 40 + 1024 <= RECORD_BYTES;
}
function validEvent(e:unknown):e is FleetEvent {
  if (!object(e) || !isMachineId(e.target) || !digest(e.action) || !isPhase(e.step)) return false;
  const base = ["kind","target","action","step"];
  if (Object.hasOwn(e,"session")) { if (!isSessionId(e.session)) return false; base.push("session"); }
  switch (e.kind) {
    case "intent": return keys(e,...base) || keys(e,...base,"inputsSha256") && (e.inputsSha256 === null || digest(e.inputsSha256));
    case "restore-intent": return e.step === "resume" && !Object.hasOwn(e,"session") && keys(e,...base,"failed","inputsSha256") && digest(e.failed) && digest(e.inputsSha256);
    case "unpublished": return keys(e,...base);
    case "success": return (keys(e,...base,"digest") || keys(e,...base,"digest","receiptSha256") && digest(e.receiptSha256)) && digest(e.digest);
    case "abort": return keys(e,...base,"reason","affected","digest","restore") && (e.reason === "busy" || e.reason === "explicit-failure") &&
      object(e.restore) && keys(e.restore,"action","receiptSha256") && digest(e.restore.action) && digest(e.restore.receiptSha256) &&
      digest(e.digest) && Array.isArray(e.affected) && e.affected.every(isSessionId) && new Set(e.affected).size === e.affected.length;
    case "failed": return keys(e,...base,"reason") && (e.reason === "explicit-failure" || (e.step === "pause" && e.reason === "busy"));
    case "hold": case "observe": return keys(e,...base,"reason") && reasons.includes(e.reason as Reason);
    default: return false;
  }
}

// The same itinerary drives scheduling, admission under lock, and journal replay.
type Unit = Pick<Effect,"step"|"session">;
function itinerary(spec:FleetSpec,t:TargetState):Unit[] {
  const homes = spec.homes.filter(h => h.machine === t.target && (!t.abort || t.abort.affected.includes(h.sessionId)));
  const ordered = homes.sort((a,b) => Number(a.role === "controller") - Number(b.role === "controller"));
  const all = phases(spec);
  const plan:Unit[] = all.slice(t.abort ? all.indexOf("resume") : 0,all.indexOf("restart")).map(step => ({step}));
  for (const {sessionId:session} of ordered) plan.push({step:"restart",session},{step:"adoption",session});
  if (!t.abort && !homes.length) plan.push({step:"restart"},{step:"adoption"});
  plan.push({step:"finish"});
  return plan;
}
function progress(spec:FleetSpec,t:TargetState):Unit|Exclude<TargetState["next"],Step> {
  const start = t.abort ? t.history.findIndex(e => e.intent.action === t.abort!.action)+1 : 0;
  const plan = itinerary(spec,t);
  let position = 0, attempts = 0;
  for (const entry of t.history.slice(start)) {
    if (t.abort && entry.restoreOf === t.abort.action && entry.result?.kind === "hold") continue;
    const unit = plan[position];
    if (!unit || entry.intent.target !== t.target || unit.step !== entry.intent.step || unit.session !== entry.intent.session) return "hold";
    if (!entry.result || entry.result.kind === "observe") return "observe";
    if (entry.result.kind === "unpublished") {
      if (++attempts >= MAX_ATTEMPTS) return "hold";
    } else if (entry.result.kind === "success") { position++; attempts = 0; }
    else return "hold";
  }
  return plan[position] ?? (!t.abort ? "done" : t.abort.reason === "busy" ? "cancelled":"restored");
}
function accounted(site:TargetState):boolean {
  if (site.next !== "hold") return ["done","cancelled","restored"].includes(site.next);
  const last = site.history.at(-1);
  // A failed pause or stop still needs an abort and restoration before the hub can pause.
  return !!site.abort || last?.result?.kind !== "failed" || (last.intent.step !== "pause" && last.intent.step !== "stop");
}
export function eligible(spec:FleetSpec,targets:readonly TargetState[],t:TargetState):Unit|undefined {
  if (spec.version !== 2) return;
  const unit = progress(spec,t);
  if (typeof unit === "string" || unit.step !== t.next) return;
  const allPassed = (step:Step) => targets.every(site => site.history.some(e => e.intent.step === step && e.result?.kind === "success"));
  if (unit.step !== "preflight" && !allPassed("preflight")) return;
  if (unit.step !== "preflight" && unit.step !== "stage") {
    if (!allPassed("stage")) return;
    if (t.target === spec.hub && targets.some(site => site !== t && !accounted(site))) return;
  }
  return unit;
}
function matches(intent:Effect,event:FleetEvent):boolean {
  return intent.target === event.target && intent.step === event.step && intent.action === event.action && intent.session === event.session;
}
function apply(directory:string,state:Stored,targets:Target[],row:Row,revision:number):void {
  const e = row.event;
  if (!validEvent(e)) throw Error("transition-invalid");
  const t = targets.find(site => site.target === e.target);
  if (!t) throw Error("transition-invalid");
  const last = t.history.at(-1);
  if (e.kind === "intent") {
    const unit = eligible(state.spec,targets,t), ordinal = t.history.length;
    if (!unit || e.step !== unit.step || e.session !== unit.session || !row.nonce ||
      e.action !== actionId(state.spec.run,e.target,e.step,state.specSha256,ordinal)) throw Error("transition-invalid");
    const {kind:_,inputsSha256,...intent} = e;
    t.history.push({intent,...(inputsSha256 ? {inputsSha256} : {}),ordinal,nonce:row.nonce,intentAt:row.at,revision,result:null});
  } else if (e.kind === "restore-intent") {
    const failed = t.history.find(entry=>entry.intent.action===e.failed), ordinal=t.history.length;
    const attempts=t.history.filter(entry=>entry.restoreOf===e.failed);
    if (t.abort || !failed || failed.result?.kind!=="failed" || !["pause","stop"].includes(failed.intent.step) ||
        t.history.some(entry=>entry.intent.step==="install") ||
        targets.some(target=>target.history.some(entry=>!entry.result || entry.result.kind==="observe" ||
          entry.result.kind==="hold" && !(target===t && entry.restoreOf===e.failed))) ||
        t.history.some(entry=>entry!==failed && !entry.restoreOf && entry.revision>failed.revision) ||
        attempts.some(entry=>entry.result?.kind!=="hold") || !row.nonce ||
        e.action!==actionId(state.spec.run,e.target,"resume",state.specSha256,ordinal)) throw Error("transition-invalid");
    t.history.push({intent:{target:e.target,action:e.action,step:"resume"},inputsSha256:e.inputsSha256,restoreOf:e.failed,
      ordinal,nonce:row.nonce,intentAt:row.at,revision,result:null});
  } else if (e.kind === "abort") {
    const failed=t.history.find(entry=>entry.intent.action===e.action), restored=last;
    if (t.abort || !failed || !matches(failed.intent,e) || !restored || restored.restoreOf!==failed.intent.action ||
        restored.intent.action!==e.restore.action || restored.result?.kind!=="success" ||
        restored.result.receiptSha256!==e.restore.receiptSha256 || restored.result.digest!==e.digest ||
        (e.step!=="pause" && e.step!=="stop") || (e.reason==="busy" && e.step!=="pause") ||
        failed.result?.kind!=="failed" || failed.result.reason!==e.reason ||
        (e.step==="pause" && e.affected.length>0) || e.affected.some(id=>!state.spec.homes.some(h=>h.machine===t.target && h.sessionId===id)) ||
        t.history.some(entry=>entry.intent.step==="install")) throw Error("transition-invalid");
    t.abort=e;
  } else {
    if (!last || !matches(last.intent,e)) throw Error("receipt-conflict");
    if (last.result && (last.result.kind !== "observe" || e.kind === "unpublished" || e.kind === "observe")) throw Error("receipt-conflict");
    if (e.kind==="success") {
      if (last.restoreOf) {
        if (!e.receiptSha256 || !verifyRestoreReceipt(directory,state.spec,state.specSha256,t,last,e,row.at)) throw Error("receipt-conflict");
      } else if (e.receiptSha256) throw Error("receipt-conflict");
    }
    last.result = e; last.resultAt = row.at;
  }
  const next = progress(state.spec,t);
  t.next = typeof next === "string" ? next : next.step;
}

let boot:Promise<string>|undefined;
async function sample():Promise<Clock> {
  const id = await (boot ??= localBootId());
  return {at:Date.now(),mono:Number(process.hrtime.bigint()/1_000_000n),up:Math.floor(uptime()*1000),boot:uuid(id.toLowerCase()) ? id.toLowerCase() : ""};
}
function validClock(c:unknown):c is Clock {
  return object(c) && uint(c.at) && uint(c.mono) && uint(c.up) && (c.boot === "" || uuid(c.boot));
}
function mayClose(targets:TargetState[],outcome:Terminal):boolean {
  if (outcome === "completed") return targets.every(t => t.next === "done");
  if (outcome === "cancelled" && targets.every(t => t.history.every(e => ["preflight","stage"].includes(e.intent.step) &&
    (e.result?.kind === "success" || e.result?.kind === "failed" || e.result?.kind === "unpublished")))) return true;
  if (!targets.every(t => ["done","cancelled","restored"].includes(t.next))) return false;
  if (targets.some(t => t.next === "cancelled")) return outcome === "cancelled";
  return outcome === "restored" && targets.some(t => t.next === "restored");
}
function replay(directory:string,state:Stored):FleetRun {
  const {spec,specSha256,revision,start,journal} = state;
  const targets:Target[] = spec.machines.map(target => ({target,history:[],next:"preflight"}));
  let previous = start, sleepMs = 0, unknownMs = start.at - spec.readyAt;
  let outcome:FleetRun["outcome"] = "active";
  const nonces = new Set<string>();
  for (const [index,row] of journal.entries()) {
    if (!object(row) || !validClock(row) || !object(row.event) || row.at < previous.at ||
      !keys(row,"event","at","mono","up","boot",...(["intent","restore-intent"].includes(row.event.kind) ? ["nonce"] : []))) throw Error("record-invalid");
    const wall = row.at - previous.at, active = row.mono - previous.mono;
    if (!row.boot || previous.boot !== row.boot || active < 0 || row.up < previous.up) unknownMs += wall;
    else if (wall - active > 1000) {
      // Uptime corroborates elapsed time across suspend. A wall adjustment alone cannot.
      if (Math.abs(row.up - previous.up - wall) <= 1000) sleepMs += wall - active;
      else unknownMs += wall - active;
    }
    previous = row;
    if (row.event.kind === "close") {
      if (index+1 !== revision || !keys(row.event,"kind","outcome") || !mayClose(targets,row.event.outcome)) throw Error("transition-invalid");
      outcome = row.event.outcome;
    } else {
      if (row.event.kind === "intent" || row.event.kind === "restore-intent") {
        if (!isMachineId(row.nonce) || nonces.has(row.nonce)) throw Error("record-invalid");
        nonces.add(row.nonce);
      }
      apply(directory,state,targets,row,index+1);
    }
  }
  if (outcome === "active" && targets.some(t => t.next === "hold")) outcome = "blocked";
  return {directory,spec,specSha256,revision,lastAt:previous.at,deadline:spec.readyAt+600000,targets,next:targets.map(t => t.next),outcome,sleepMs,unknownMs};
}
async function directory(path:string, writable = false):Promise<string> {
  if (!isAbsolute(path) || path !== resolve(path) || path !== await realpath(path).catch(() => "")) throw Error("record-invalid");
  const st = await lstat(path).catch(() => { throw Error("record-invalid"); });
  if (!st.isDirectory() || st.isSymbolicLink() || (process.platform !== "win32" && (writable ? (st.mode & 0o7777) !== 0o700 : (st.mode & 0o7077) !== 0 || (st.mode & 0o500) !== 0o500)) || (typeof process.getuid === "function" && st.uid !== process.getuid())) throw Error("record-invalid");
  return path;
}
async function locked<T>(dir:string,work:()=>Promise<T>):Promise<T> {
  try {
    const before = await lstat(dir);
    return await withProcessLock(dir,"fleet-record",async () => {
      await directory(dir,true);
      const after = await lstat(dir);
      if (before.dev !== after.dev || before.ino !== after.ino) throw Error("record-invalid");
      const result = await work();
      const end = await lstat(dir);
      if (end.dev !== before.dev || end.ino !== before.ino || await realpath(dir) !== dir) throw Error("record-invalid");
      return result;
    });
  } catch (error) {
    if (object(error) && error.code === "lock-occupied") throw Error("writer-busy");
    if (error instanceof Error && ["record-invalid","spec-changed","revision-conflict","receipt-conflict","transition-invalid","unavailable"].includes(error.message)) throw error;
    throw Error("unavailable");
  }
}
// A crash after link but before unlink leaves both private names for one seal.
async function recoverSeal(dir:string):Promise<void> {
  const file = join(dir,"spec.json");
  const seal = await lstat(file).catch(error => { if (error.code !== "ENOENT") throw error; });
  if (!seal || seal.nlink !== 2 || !seal.isFile() || (seal.mode & 0o7777) !== 0o600 ||
      (process.getuid && seal.uid !== process.getuid())) return;
  for (const name of await readdir(dir)) {
    if (!name.startsWith(".spec-") || !isMachineId(name.slice(6))) continue;
    const temp = join(dir,name), st = await lstat(temp);
    if (st.dev !== seal.dev || st.ino !== seal.ino) continue;
    await unlink(temp);
    const parent = await open(dir, constants.O_RDONLY | constants.O_NOFOLLOW);
    try { await parent.sync(); } finally { await parent.close(); }
    return;
  }
}
// The observer hashes these exact canonical bytes; never replace an existing seal.
async function sealSpec(dir:string, spec:FleetSpec):Promise<void> {
  const bytes = Buffer.from(canonicalJson(spec));
  if (bytes.length > RECORD_BYTES) throw Error("record-invalid");
  const file = join(dir,"spec.json"), temp = join(dir,`.spec-${randomUUID()}`);
  let created = false;
  try {
    const handle = await open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    created = true;
    try { await handle.writeFile(bytes); await handle.sync(); } finally { await handle.close(); }
    try { await link(temp,file); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    await unlink(temp); created = false;
    if (!(await readBounded(file)).equals(bytes)) throw Error("spec-changed");
    const parent = await open(dir, constants.O_RDONLY | constants.O_NOFOLLOW);
    try { await parent.sync(); } finally { await parent.close(); }
  } finally { if (created) await unlink(temp).catch(() => {}); }
}
async function readBounded(file:string,limit:number=RECORD_BYTES):Promise<Buffer> {
  const handle = await open(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try {
    const st = await handle.stat();
    if (!st.isFile() || st.nlink !== 1 || st.size > limit || (process.getuid && st.uid !== process.getuid()) ||
      (process.platform !== "win32" && (st.mode & 0o7777) !== 0o600)) throw Error("record-invalid");
    const bytes = Buffer.alloc(st.size+1);
    let pos = 0;
    while (pos < bytes.length) {
      const {bytesRead} = await handle.read(bytes,pos,bytes.length-pos,pos);
      if (!bytesRead) break;
      pos += bytesRead;
    }
    const end = await lstat(file);
    if (st.size !== pos || st.dev !== end.dev || st.ino !== end.ino || st.ctimeMs !== end.ctimeMs || st.mtimeMs !== end.mtimeMs ||
      end.size !== pos || await realpath(file) !== file) throw Error("record-invalid");
    return bytes.subarray(0,pos);
  } finally { await handle.close(); }
}
async function load(dir:string):Promise<{state:Stored;run:FleetRun}> {
  try {
    const raw = strictFleetJson(await readBounded(join(dir,"fleet.json")));
    if (!object(raw) || !keys(raw,"spec","specSha256","revision","start","journal") || !validSpec(raw.spec) ||
        raw.specSha256 !== hash(raw.spec) || !Array.isArray(raw.journal) || raw.revision !== raw.journal.length ||
        !object(raw.start) || !keys(raw.start,"at","boot","mono","up") || !validClock(raw.start) || raw.start.at < raw.spec.readyAt ||
        !(await readBounded(join(dir,"spec.json"))).equals(Buffer.from(canonicalJson(raw.spec)))) throw Error("record-invalid");
    const state = raw as Stored;
    return {state,run:replay(dir,state)};
  } catch { throw Error("record-invalid"); }
}
/** Select the replay codec from the independent seal, never from a mutable journal row. */
export async function readFleetRecordAny(path:string):Promise<{v:2;run:FleetRun}|{v:3;run:import('./fleet-migration').MigrationState}> {
  try {
    const dir=await directory(path),seal=strictFleetJson(await readBounded(join(dir,'spec.json')));
    if (object(seal) && seal.version===2) return {v:2,run:await openRun(dir)};
    if (object(seal) && seal.version===3) {
      return {v:3,run:await readMigrationRun(dir,seal)};
    }
  } catch {throw Error('record-invalid');}
  throw Error('record-invalid');
}
export async function openRun(path:string,spec?:FleetSpec):Promise<FleetRun> {
  const dir = await directory(path,spec !== undefined);
  if (spec === undefined) return (await load(dir)).run;
  if (!validSpec(spec)) throw Error("record-invalid");
  const pinned = structuredClone(spec), specSha256 = hash(pinned);
  return locked(dir,async () => {
    await recoverSeal(dir);
    const exists = await lstat(join(dir,"fleet.json")).catch(e => {if (e.code === "ENOENT") return null; throw e;});
    if (exists) {
      const {run} = await load(dir);
      if (run.specSha256 !== specSha256) throw Error("spec-changed");
      return run;
    }
    const start = await sample();
    if (start.at < pinned.readyAt) throw Error("transition-invalid");
    const state:Stored = {spec:pinned,specSha256,revision:0,start,journal:[]};
    await sealSpec(dir,pinned);
    await writePrivateJson(join(dir,"fleet.json"),state,undefined,RECORD_BYTES);
    return replay(dir,state);
  });
}
async function append(path:string,expectedRevision:number,change:Change,expectedSpec?:Digest):Promise<FleetRun> {
  const event = structuredClone(change);
  const dir = await directory(path,true);
  return locked(dir,async () => {
    const {state,run} = await load(dir);
    if (expectedSpec && run.specSha256 !== expectedSpec) throw Error("spec-changed");
    if (event.kind === "close" && run.outcome === event.outcome) return run;
    if (event.kind !== "intent" && event.kind !== "restore-intent" && event.kind !== "close" && state.journal.some(row => row.event.kind === event.kind && equal(row.event,event))) return run;
    if (expectedRevision !== state.revision) throw Error("revision-conflict");
    if (run.outcome !== "active" && run.outcome !== "blocked") throw Error("transition-invalid");
    const clock = await sample();
    if (clock.at < run.lastAt) throw Error("transition-invalid");
    state.journal.push({...clock,event,...(event.kind === "intent" || event.kind === "restore-intent" ? {nonce:randomUUID()} : {})});
    state.revision++;
    const next = replay(dir,state);
    await writePrivateJson(join(dir,"fleet.json"),state,undefined,RECORD_BYTES);
    return next;
  });
}
export async function transition(path:string,expectedRevision:number,event:FleetEvent):Promise<FleetRun> {
  if (!uint(expectedRevision) || !validEvent(event)) throw Error("transition-invalid");
  return append(path,expectedRevision,event);
}
export async function closeRun(run:FleetRun,outcome:"completed"|"restored"|"cancelled"):Promise<FleetRun> {
  if (!["completed","restored","cancelled"].includes(outcome)) throw Error("transition-invalid");
  return append(run.directory,run.revision,{kind:"close",outcome},run.specSha256);
}

// Both record formats use the same exclusive seal, clock, file checks and writer lock.
export const recordIO: {
  directory:typeof directory; locked:typeof locked; recoverSeal:typeof recoverSeal; sealSpec:typeof sealSpec;
  readBounded:typeof readBounded; sample:typeof sample; validClock:typeof validClock; validSpec:typeof validSpec; validEvent:typeof validEvent;
} = { directory, locked, recoverSeal, sealSpec, readBounded, sample, validClock, validSpec, validEvent };
