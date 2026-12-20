import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, open, realpath, unlink } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import type { MachineId } from "@spider/db-core/roam/types";
import { readPrivateJson, withProcessLock, writePrivateJson } from "@spider/herdr/sessions/registry";
import { isMachineId } from "./machine-id";
import { strictFleetJson } from "./fleet-observe";

export type RunId = string;
export type Digest = string;
export type Ms = number;
export type Owner = {pid:number;birth:string};
export type Step = "preflight"|"backup"|"delivery"|"pause"|"stop"|"install"|"verify"|"resume"|"adoption";
export type Reason = "missing-reply"|"unknown-effect"|"explicit-failure"|"receipt-invalid"|"evidence-conflict"|"observation-missing"|"stale"|"owner-drift"|"build-mismatch"|"settings-mismatch"|"health-failed"|"deadline"|"clock-uncertain"|"reservation-lost"|"incompatible"|"not-authorized"|"unavailable";
export type Home = {sessionId:string;machine:MachineId;epoch:number;owner:Owner|null;role:"ordinary"|"router"|"controller";build:string|null};
export type FleetSpec = {version:1;run:RunId;readyAt:Ms;releaseSha256:Digest;schema:number;runtime:string;build:string;machines:readonly MachineId[];homes:readonly Home[];scopeSha256:Digest;authoritySha256:Digest;settings:Readonly<Record<MachineId,Digest>>};
export type Effect = {target:MachineId;action:RunId;step:Step;session?:string};
export type FleetEvent = Effect & ({kind:"intent"}|{kind:"unpublished"}|{kind:"success";digest:Digest}|{kind:"failed"|"hold"|"observe";reason:Reason});
export type Entry = {intent:Effect;intentAt:Ms;revision:number;result:Exclude<FleetEvent,{kind:"intent"}>|null};
export type TargetState = {target:MachineId;history:readonly Entry[];next:Step|"observe"|"hold"|"done"};
export type FleetRun = {directory:string;spec:FleetSpec;specSha256:Digest;revision:number;deadline:Ms;lastAt:Ms;targets:readonly TargetState[];next:readonly TargetState["next"][]};
type Stored = Omit<FleetRun,"directory"|"deadline"|"next"|"targets"> & {targets:{target:MachineId;history:Entry[]}[]};
const RECORD_BYTES = 1024 * 1024;
const MAX_UNPUBLISHED_ATTEMPTS = 3;
const steps: Step[] = ["preflight","backup","delivery","pause","stop","install","verify","resume","adoption"];
const reasons: Reason[] = ["missing-reply","unknown-effect","explicit-failure","receipt-invalid","evidence-conflict","observation-missing","stale","owner-drift","build-mismatch","settings-mismatch","health-failed","deadline","clock-uncertain","reservation-lost","incompatible","not-authorized","unavailable"];
const uuid = (x:unknown): x is string => typeof x === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(x);
const digest = (x:unknown): x is string => typeof x === "string" && /^[0-9a-f]{64}$/.test(x);
const text = (x:unknown): x is string => typeof x === "string" && x.length > 0 && x.length <= 256 && !x.includes("\0");
const uint = (x:unknown): x is number => Number.isSafeInteger(x) && (x as number) >= 0;
const object = (x:unknown): x is Record<string,unknown> => !!x && typeof x === "object" && !Array.isArray(x);
const keys = (x:Record<string,unknown>, names:string[]) => Object.keys(x).sort().join(",") === names.sort().join(",");
const equal = (a:unknown,b:unknown) => canonical(a) === canonical(b);
function canonical(x:unknown):string {
  if (Array.isArray(x)) return `[${x.map(canonical).join(",")}]`;
  if (object(x)) return `{${Object.keys(x).sort().map(k => `${JSON.stringify(k)}:${canonical(x[k])}`).join(",")}}`;
  return JSON.stringify(x);
}
const hash = (x:unknown) => createHash("sha256").update(canonical(x)).digest("hex");
function validSpec(s:unknown): s is FleetSpec {
  if (!object(s) || !keys(s,["version","run","readyAt","releaseSha256","schema","runtime","build","machines","homes","scopeSha256","authoritySha256","settings"]) || s.version !== 1 || !uuid(s.run) || !uint(s.readyAt) || !Number.isSafeInteger(s.readyAt + 600000) || !digest(s.releaseSha256) || !uint(s.schema) || !text(s.runtime) || !text(s.build) || !digest(s.scopeSha256) || !digest(s.authoritySha256) || !Array.isArray(s.machines) || !s.machines.length || s.machines.length > 256 || !s.machines.every(isMachineId) || new Set(s.machines).size !== s.machines.length || !Array.isArray(s.homes) || s.homes.length > 4096 || !object(s.settings)) return false;
  if (!equal(Object.keys(s.settings).sort(),[...s.machines].sort()) || !Object.values(s.settings).every(digest)) return false;
  const ids = new Set<string>();
  for (const h of s.homes) {
    if (!object(h) || !keys(h,["sessionId","machine","epoch","owner","role","build"]) || !uuid(h.sessionId) || ids.has(h.sessionId) || !isMachineId(h.machine) || !s.machines.includes(h.machine) || !uint(h.epoch) || !["ordinary","router","controller"].includes(h.role as string) || !(h.build === null || text(h.build))) return false;
    if (h.owner !== null && (!object(h.owner) || !keys(h.owner,["pid","birth"]) || !uint(h.owner.pid) || h.owner.pid === 0 || !text(h.owner.birth))) return false;
    ids.add(h.sessionId);
  }
  return true;
}
// Reserve a full-size entry for each allowed unpublished attempt as well as
// each success, using maximum-width integers and one adoption per home.
function completedRecordFits(spec:FleetSpec):boolean {
  const max = Number.MAX_SAFE_INTEGER;
  const targets = spec.machines.map(target => {
    const entry = (step:Step, session?:string):Entry => {
      const intent:Effect = {target,action:spec.run,step,...(session ? {session} : {})};
      return {intent,intentAt:max,revision:max,result:{...intent,kind:"success",digest:spec.releaseSha256}};
    };
    const homes = spec.homes.filter(h => h.machine === target);
    const completed = [...steps.slice(0,-1).map(step => entry(step)),...(homes.length ? homes.map(h => entry("adoption",h.sessionId)) : [entry("adoption")])];
    return {target,history:completed.flatMap(e => Array(MAX_UNPUBLISHED_ATTEMPTS + 1).fill(e))};
  });
  return Buffer.byteLength(JSON.stringify({spec,specSha256:spec.releaseSha256,revision:max,lastAt:max,targets})) <= RECORD_BYTES;
}
function validEffect(e:unknown): e is Effect {
  return object(e) && keys(e, ["target","action","step",...(Object.hasOwn(e,"session") ? ["session"] : [])]) && isMachineId(e.target) && uuid(e.action) && steps.includes(e.step as Step) && (!Object.hasOwn(e,"session") || uuid(e.session));
}
function validEvent(e:unknown): e is FleetEvent {
  if (!object(e)) return false;
  const {kind,digest: d,reason,...effect} = e;
  return validEffect(effect) && ((kind === "intent" || kind === "unpublished") ? !Object.hasOwn(e,"digest") && !Object.hasOwn(e,"reason") : kind === "success" ? digest(d) && !Object.hasOwn(e,"reason") : ["failed","hold","observe"].includes(kind as string) && reasons.includes(reason as Reason) && !Object.hasOwn(e,"digest"));
}
function next(target:Stored["targets"][number], spec:FleetSpec, ignoreAttemptCap = false):TargetState["next"] {
  const last = target.history.at(-1);
  if (!last) return "preflight";
  if (!last.result || last.result.kind === "observe") return "observe";
  if (last.result.kind === "unpublished") {
    if (ignoreAttemptCap) return last.intent.step;
    const attempts = target.history.filter(e => e.intent.step === last.intent.step && e.intent.session === last.intent.session && e.result?.kind === "unpublished").length;
    return attempts >= MAX_UNPUBLISHED_ATTEMPTS ? "hold" : last.intent.step;
  }
  if (last.result.kind !== "success") return "hold";
  if (last.intent.step !== "adoption") return steps[steps.indexOf(last.intent.step) + 1];
  const done = new Set(target.history.filter(e => e.intent.step === "adoption" && e.result?.kind === "success").map(e => e.intent.session));
  return spec.homes.some(h => h.machine === target.target && !done.has(h.sessionId)) ? "adoption" : "done";
}
async function directory(path:string, writable = false):Promise<string> {
  if (!isAbsolute(path) || resolve(path) !== await realpath(path).catch(() => "")) throw Error("record-invalid");
  const st = await lstat(path).catch(() => { throw Error("record-invalid"); });
  if (!st.isDirectory() || st.isSymbolicLink() || (process.platform !== "win32" && (writable ? (st.mode & 0o7777) !== 0o700 : (st.mode & 0o7077) !== 0 || (st.mode & 0o500) !== 0o500)) || (typeof process.getuid === "function" && st.uid !== process.getuid())) throw Error("record-invalid");
  return path;
}
async function load(dir:string):Promise<Stored> {
  let parsed:unknown;
  await readPrivateJson(join(dir,"fleet.json"), async handle => {
    const st = await handle.stat();
    if (!st.isFile() || st.size > RECORD_BYTES || st.nlink !== 1 || (typeof process.getuid === "function" && st.uid !== process.getuid())) throw Error("record-invalid");
    const bytes = Buffer.alloc(st.size + 1); let pos = 0;
    while (pos < bytes.length) { const result = await handle.read(bytes, pos, bytes.length - pos, pos); if (!result.bytesRead) break; pos += result.bytesRead; }
    if (pos !== st.size) throw Error("record-invalid");
    const end = await handle.stat();
    if (end.size !== st.size || end.mtimeMs !== st.mtimeMs || end.ctimeMs !== st.ctimeMs) throw Error("record-invalid");
    try { parsed = strictFleetJson(bytes.subarray(0, pos)); } catch { throw Error("record-invalid"); }
  }, RECORD_BYTES).catch(error => {
    if (error instanceof SyntaxError || error instanceof Error && error.message === "record-invalid" || object(error) && ["invalid-state-file","unsafe-state-path"].includes(String(error.code))) throw Error("record-invalid");
    throw Error("unavailable");
  });
  const raw = parsed;
  if (!object(raw) || !keys(raw,["spec","specSha256","revision","lastAt","targets"]) || !validSpec(raw.spec) || raw.specSha256 !== hash(raw.spec) || !uint(raw.revision) || !uint(raw.lastAt) || raw.lastAt < raw.spec.readyAt || !Array.isArray(raw.targets) || raw.targets.length !== raw.spec.machines.length) throw Error("record-invalid");
  const actions = new Set<string>(), revisions = new Set<number>();
  for (const [i,t] of raw.targets.entries()) {
    if (!object(t) || !keys(t,["target","history"]) || t.target !== raw.spec.machines[i] || !Array.isArray(t.history) || t.history.length > 10000) throw Error("record-invalid");
    const prior: Entry[] = [];
    for (const e of t.history) {
      if (!object(e) || !keys(e,["intent","intentAt","revision","result"]) || !validEffect(e.intent) || e.intent.target !== t.target || actions.has(e.intent.action) || !uint(e.intentAt) || e.intentAt < raw.spec.readyAt || e.intentAt >= raw.spec.readyAt + 600000 || e.intentAt > raw.lastAt || !uint(e.revision) || e.revision < 1 || e.revision > raw.revision || revisions.has(e.revision)) throw Error("record-invalid");
      if (e.result !== null && (!validEvent(e.result) || e.result.kind === "intent" || !equal(e.intent, Object.fromEntries(Object.entries(e.result).filter(([k]) => !["kind","digest","reason"].includes(k)))))) throw Error("record-invalid");
      // Histories written before the attempt cap may already exceed it.
      if (next({target:t.target as string,history:prior},raw.spec,true) !== e.intent.step || (prior.length && (e.revision <= prior[prior.length-1].revision || e.intentAt < prior[prior.length-1].intentAt))) throw Error("record-invalid");
      const effect = e.intent, homes = raw.spec.homes.filter(h => h.machine === t.target);
      if (effect.step === "adoption" ? (homes.length ? !effect.session || !homes.some(h => h.sessionId === effect.session) : effect.session !== undefined) || prior.some(p => p.intent.step === "adoption" && p.intent.session === effect.session && p.result?.kind !== "unpublished") : effect.session !== undefined) throw Error("record-invalid");
      prior.push(e as Entry); actions.add(e.intent.action); revisions.add(e.revision);
    }
  }
  return raw as Stored;
}
function view(dir:string, state:Stored):FleetRun {
  const uncertain = Date.now() < state.lastAt || Date.now() >= state.spec.readyAt + 600000;
  const targets = state.targets.map(t => ({...t,next: uncertain && next(t,state.spec) !== "done" && next(t,state.spec) !== "hold" ? "observe" as const : next(t,state.spec)}));
  return {...state,directory:dir,deadline:state.spec.readyAt + 600000,targets,next:targets.map(t => t.next)};
}
async function locked<T>(dir:string,work:()=>Promise<T>):Promise<T> {
  try {
    const before = await lstat(dir);
    return await withProcessLock(dir,"fleet-record",async () => {
      await directory(dir,true);
      const after = await lstat(dir);
      if (before.dev !== after.dev || before.ino !== after.ino) throw Error("record-invalid");
      return work();
    });
  } catch (error) {
    if (object(error) && error.code === "lock-occupied") throw Error("writer-busy");
    if (error instanceof Error && ["record-invalid","spec-changed","revision-conflict","receipt-conflict","transition-invalid","unavailable"].includes(error.message)) throw error;
    throw Error("unavailable");
  }
}
// The observer hashes these exact canonical bytes; never replace an existing seal.
async function sealSpec(dir:string, spec:FleetSpec):Promise<void> {
  const bytes = Buffer.from(canonical(spec));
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
    const sealed = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const st = await sealed.stat();
      if (!st.isFile() || st.nlink !== 1 || st.size !== bytes.length || (process.platform !== "win32" && (st.mode & 0o7777) !== 0o600) || (typeof process.getuid === "function" && st.uid !== process.getuid())) throw Error("record-invalid");
      if (!(await sealed.readFile()).equals(bytes)) throw Error("spec-changed");
    } finally { await sealed.close(); }
    const parent = await open(dir, constants.O_RDONLY);
    try { await parent.sync(); } finally { await parent.close(); }
  } finally { if (created) await unlink(temp).catch(() => {}); }
}
export async function openRun(path:string,spec?:FleetSpec):Promise<FleetRun> {
  const dir = await directory(path, spec !== undefined);
  if (spec === undefined) return view(dir,await load(dir));
  if (!validSpec(spec)) throw Error("record-invalid");
  return locked(dir, async () => {
    let state:Stored;
    try { state = await load(dir); }
    catch (error) {
      const st = await lstat(join(dir,"fleet.json")).catch(e => { if (e.code === "ENOENT") return null; throw e; });
      if (st) throw error;
      if (Date.now() < spec.readyAt || Date.now() >= spec.readyAt + 600000) throw Error("transition-invalid");
      if (!completedRecordFits(spec)) throw Error("record-invalid");
      state = {spec,specSha256:hash(spec),revision:0,lastAt:spec.readyAt,targets:spec.machines.map(target => ({target,history:[]}))};
      await sealSpec(dir,spec);
      await writePrivateJson(join(dir,"fleet.json"),state,undefined,RECORD_BYTES);
    }
    if (state.specSha256 !== hash(spec)) throw Error("spec-changed");
    await sealSpec(dir,spec);
    return view(dir,state);
  });
}
export async function transition(path:string,expectedRevision:number,event:FleetEvent):Promise<FleetRun> {
  const dir = await directory(path,true);
  if (!uint(expectedRevision) || !validEvent(event)) throw Error("transition-invalid");
  return locked(dir,async () => {
    const state = await load(dir), target = state.targets.find(t => t.target === event.target);
    if (!target) throw Error("transition-invalid");
    const entry = target.history.find(e => e.intent.action === event.action);
    if (event.kind !== "intent" && entry?.result && equal(entry.result,event)) return view(dir,state);
    if (state.revision !== expectedRevision) throw Error("revision-conflict");
    const now = Date.now();
    if (event.kind === "intent") {
      if (now < state.lastAt || now >= state.spec.readyAt + 600000 || state.targets.some(t => t.history.some(e => e.intent.action === event.action)) || next(target,state.spec) !== event.step) throw Error("transition-invalid");
      const homes = state.spec.homes.filter(h => h.machine === event.target);
      if (event.step === "adoption" && ((homes.length ? !event.session || !homes.some(h => h.sessionId === event.session) : event.session !== undefined) || target.history.some(e => e.intent.step === "adoption" && e.intent.session === event.session && e.result?.kind === "success"))) throw Error("transition-invalid");
      if (event.step !== "adoption" && event.session !== undefined) throw Error("transition-invalid");
      const {kind:_,...intent} = event;
      target.history.push({intent,intentAt:now,revision:state.revision+1,result:null});
    } else {
      if (!entry || target.history.at(-1) !== entry || (entry.result && (entry.result.kind !== "observe" || event.kind === "unpublished"))) throw Error("receipt-conflict");
      const {kind:_,digest: _digest,reason: _reason,...effect} = event as FleetEvent & {digest?:string;reason?:string};
      if (!equal(entry.intent,effect)) throw Error("receipt-conflict");
      entry.result = event;
    }
    state.revision++; state.lastAt = Math.max(state.lastAt,now);
    await writePrivateJson(join(dir,"fleet.json"),state,undefined,RECORD_BYTES);
    return view(dir,state);
  });
}
