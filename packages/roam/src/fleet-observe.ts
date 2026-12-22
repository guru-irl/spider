import { workerFor, type FleetSpec } from "./fleet-record";
import { validMigrationSpec } from "./fleet-migration";
import { strictFleetJson, isPhase, canonicalJson, encodeRequest, parseRequest, type Request } from "./deploy-wire";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, fsyncSync, mkdirSync, readdirSync, writeFileSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { MachineId } from "@spider/db-core/roam/types";
import { isMachineId } from "./machine-id";
import { isSessionId } from "./session-id";

export type Observation = { action: string; target: MachineId; at: number; job: string; digest: string; facts: Readonly<Record<string, unknown>> };
export type ManagedReadback = { read(target: MachineId, id: string, intentAt: number): Promise<{job: string; bytes: Buffer; sha256: string; spec: {sha256: string; releaseSha256: string; roster: readonly MachineId[]}}> };
const uuid = (x: unknown): x is string => typeof x === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(x);
const digest = (x: unknown): x is string => typeof x === "string" && /^[0-9a-f]{64}$/.test(x);
const integer = (x: unknown): x is number => Number.isSafeInteger(x) && (x as number) >= 0;
const text = (x: unknown): x is string => typeof x === "string" && x.length > 0 && x.length <= 4096;
const hash = (x: string | Buffer) => createHash("sha256").update(x).digest("hex");
function fail(code: string): never { throw new Error(code); }
const obj = (x: unknown): x is Record<string, unknown> => x !== null && typeof x === "object" && !Array.isArray(x);
const shape = (x: unknown, required: string[], optional: string[] = []): x is Record<string, unknown> =>
  obj(x) && required.every(k => Object.hasOwn(x, k)) && Object.keys(x).every(k => required.includes(k) || optional.includes(k));
/** Parse bounded JSON without losing duplicate object members or invalid UTF-8. */
export { strictFleetJson } from "./deploy-wire";
function parse(bytes: Buffer): unknown {
  try { return strictFleetJson(bytes); }
  catch { return fail("evidence-conflict"); }
}
function directory(path: string) {
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink() || realpathSync(path) !== path ||
      (process.getuid && stat.uid !== process.getuid()) || (stat.mode & 0o7777) !== 0o700) fail("evidence-conflict");
  return stat;
}
export function privateBytes(path: string, maximum: number): Buffer {
  const parent = directory(dirname(path));
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const s = fstatSync(fd);
    if (!s.isFile() || s.nlink !== 1 || (process.getuid && s.uid !== process.getuid()) ||
        (s.mode & 0o7777) !== 0o600 || !integer(s.size) || s.size > maximum) fail("evidence-conflict");
    const buf = Buffer.alloc(s.size + 1); let pos = 0;
    while (pos < buf.length) { const n = readSync(fd, buf, pos, buf.length - pos, pos); if (!n) break; pos += n; }
    const end = fstatSync(fd);
    const named = lstatSync(path), after = directory(dirname(path));
    if (parent.dev !== after.dev || parent.ino !== after.ino || named.dev !== end.dev || named.ino !== end.ino || end.nlink !== 1 || pos !== s.size || end.size !== s.size || end.mtimeMs !== s.mtimeMs || end.ctimeMs !== s.ctimeMs) fail("evidence-conflict");
    return buf.subarray(0, pos);
  } finally { closeSync(fd); }
}
function reason(error: unknown): never {
  if (error instanceof Error && ["observation-missing", "evidence-conflict", "stale"].includes(error.message)) throw error;
  if (obj(error) && error.code === "ENOENT") fail("observation-missing");
  if (obj(error) && ["ELOOP", "ENOTDIR"].includes(error.code as string) || error instanceof Error && error.message === "invalid-input") fail("evidence-conflict");
  fail("unavailable");
}

/** Resolve only the latest independently pinned job. */
export function managedReadback(directoryPath: string): ManagedReadback {
  return { async read(target, id, intentAt) {
    try {
      if (!isAbsolute(directoryPath) || resolve(directoryPath) !== directoryPath || !isMachineId(target) || !digest(id) || !integer(intentAt)) fail("evidence-conflict");
      return currentRead(directoryPath,id,target,intentAt);
    } catch (error) { return reason(error); }
  } };
}
const fields = ["releaseSha256", "settingsSha256", "filesSha256", "shimSha256", "pointerSha256", "launchSha256", "archiveSha256", "workerSha256", "rosterSha256", "selectionSha256"];
function validOwner(x: unknown): boolean { return x === null || (shape(x, ["pid", "birth"]) && integer(x.pid) && x.pid > 0 && text(x.birth)); }
function validHome(x: unknown, machines: readonly MachineId[]): boolean {
  return shape(x, ["sessionId", "machine", "epoch", "owner", "role", "build"]) && isSessionId(x.sessionId) &&
    typeof x.machine === "string" && machines.includes(x.machine) && (x.epoch === null || integer(x.epoch)) && validOwner(x.owner) &&
    ["ordinary", "router", "controller"].includes(x.role as string) && (x.build === null || text(x.build));
}
export function validJob(x: unknown): x is import("./maintenance-jobs").Job {
  if (!shape(x, ["mode", "label", "definitionSha256", "node", "path", "active", "pid", "birth"])) return false;
  return ["hub", "hub-v0", "supervisor", "supervisor-v0"].includes(x.mode as string) && text(x.label) &&
    digest(x.definitionSha256) && text(x.node) && (text(x.path) || x.active === false && x.path === "") &&
    (x.active === false ? x.pid === null && x.birth === null : x.active === true && integer(x.pid) && x.pid > 0 && text(x.birth));
}
function facts(input: unknown, spec: {sha256: string; roster: readonly MachineId[]}): Record<string, unknown> {
  if (!shape(input, ["run", "step", "revision"], [...fields, "native", "health", "censusAt", "homes", "jobs", "generation", "compatible", "quiet", "restored"]) ||
      !uuid(input.run) || !isPhase(input.step) || !integer(input.revision)) fail("evidence-conflict");
  for (const field of fields) if (Object.hasOwn(input, field) && !digest(input[field])) fail("evidence-conflict");
  if (Object.hasOwn(input, "native") && (!shape(input.native, ["ok", "launchSha256"]) || typeof input.native.ok !== "boolean" || !digest(input.native.launchSha256))) fail("evidence-conflict");
  if (Object.hasOwn(input, "health") && (!shape(input.health, ["doctor", "sync", "status"]) ||
      !["ok", "warn", "fail"].includes(input.health.doctor as string) || !["ok", "fail"].includes(input.health.sync as string) || !["ok", "fail"].includes(input.health.status as string))) fail("evidence-conflict");
  if (Object.hasOwn(input, "censusAt") && !integer(input.censusAt)) fail("evidence-conflict");
  if (Object.hasOwn(input, "homes") && (!Array.isArray(input.homes) || !input.homes.every(x => validHome(x, spec.roster)))) fail("evidence-conflict");
  if (Object.hasOwn(input, "jobs") && (!Array.isArray(input.jobs) || !input.jobs.every(validJob))) fail("evidence-conflict");
  if (Object.hasOwn(input,"generation") && !integer(input.generation)) fail("evidence-conflict");
  for (const k of ["compatible","quiet","restored"]) if (Object.hasOwn(input,k) && typeof input[k] !== "boolean") fail("evidence-conflict");
  return { ...input, specSha256: spec.sha256 };
}
export async function observeAction(target: MachineId, action: string, intentAt: number, source: ManagedReadback): Promise<Observation> {
  try {
    if (!isMachineId(target) || !digest(action) || !integer(intentAt)) fail("evidence-conflict");
    const result = await source.read(target, action, intentAt);
    const spec = result.spec;
    if (!spec || !digest(spec.sha256) || !digest(spec.releaseSha256) || !Array.isArray(spec.roster) ||
        !spec.roster.every(isMachineId) || new Set(spec.roster).size !== spec.roster.length || !spec.roster.includes(target) || !text(result.job) ||
        !Buffer.isBuffer(result.bytes) || result.bytes.length > 1024 * 1024 || !digest(result.sha256) || hash(result.bytes) !== result.sha256) fail("evidence-conflict");
    const at = "received" in result ? result.received : Date.now();
    if (!integer(at) || at < intentAt) fail("stale");
    const normalized = facts(parse(result.bytes), spec);
    return { target, action, at, job: result.job, facts: normalized, digest: hash(canonicalJson(normalized) + "\n") };
  } catch (error) { return reason(error); }
}


function syncDirectory(path:string) {
  const fd = openSync(path,constants.O_DIRECTORY|constants.O_RDONLY|constants.O_NOFOLLOW);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}
export function privateDirectory(path:string,exclusive=false):void {
  directory(dirname(path));
  if (exclusive || !lstatSync(path,{throwIfNoEntry:false})) mkdirSync(path,{mode:0o700});
  directory(path);
  syncDirectory(dirname(path));
}
export function publishEvidence(path:string,bytes:Buffer):void {
  const parent = directory(dirname(path));
  const fd = openSync(path,constants.O_WRONLY|constants.O_EXCL|constants.O_CREAT|constants.O_NOFOLLOW,0o600);
  try {
    writeFileSync(fd,bytes); fsyncSync(fd);
    const st = fstatSync(fd), named = lstatSync(path), after = directory(dirname(path));
    if (parent.dev !== after.dev || parent.ino !== after.ino || st.dev !== named.dev || st.ino !== named.ino ||
        !privateBytes(path,bytes.length).equals(bytes)) fail("evidence-conflict");
    syncDirectory(dirname(path));
  } finally { closeSync(fd); }
}

// The ordinal, not a file timestamp, invalidates every earlier attempt, even
// if the newest process never returns. Never reuse a partial publication.
function attempts(dir:string,id:string) {
  if (!digest(id)) fail("evidence-conflict");
  const path = join(dir,"observations",id);
  directory(dir); directory(dirname(path)); directory(path);
  const count = readdirSync(path).filter(n=>/^\d+\.pin$/.test(n)).length;
  return {path,count};
}
export async function pinReadback(dir:string,q:Request):Promise<string> {
  const requested = Date.now();
  parseRequest(encodeRequest(q));
  if (q.role !== "act" || requested < q.intentAt || hash(privateBytes(join(dir,"spec.json"),1048576)) !== q.specSha256) fail("evidence-conflict");
  privateDirectory(join(dir,"observations"));
  privateDirectory(join(dir,"observations",q.action));
  const {path,count} = attempts(dir,q.action), nonce = randomUUID();
  publishEvidence(join(path,`${count+1}.pin`),Buffer.from(canonicalJson({q,requested,nonce})));
  return nonce;
}
function pin(dir:string,id:string) {
  const {path,count} = attempts(dir,id);
  if (!count) fail("observation-missing");
  const saved = parse(privateBytes(join(path,`${count}.pin`),131072));
  if (!shape(saved,["q","requested","nonce"]) || !integer(saved.requested) || !uuid(saved.nonce)) fail("evidence-conflict");
  let q:Request;
  try { q = parseRequest(Buffer.from(canonicalJson(saved.q))); } catch { return fail("evidence-conflict"); }
  if (lstatSync(join(path,`${saved.nonce}.absent`),{throwIfNoEntry:false})) fail("observation-missing");
  if (q.action !== id || q.role !== "act" || q.nonce === saved.nonce || saved.requested < q.intentAt) fail("evidence-conflict");
  return {q,path,nonce:saved.nonce,requested:saved.requested};
}
function decodeCapture(bytes:Buffer,p:ReturnType<typeof pin>,received:number,checkedAt=Date.now()) {
  if (bytes.length > 1048576 || !integer(received) || !integer(checkedAt) || received < p.requested || received > checkedAt || checkedAt-p.requested > 120000) fail("stale");
  const value = parse(bytes);
  if (!shape(value,["request","boot","facts"]) || !text(value.boot) || !obj(value.facts) || !bytes.equals(Buffer.from(canonicalJson(value))) ||
      canonicalJson(value.request) !== encodeRequest({...p.q,role:"observe",nonce:p.nonce}).toString() ||
      value.facts.run !== p.q.run || value.facts.revision !== p.q.revision || value.facts.step !== p.q.step) fail("evidence-conflict");
  const data = {...value.facts};
  // A remote census supplies its age at sampling, never a foreign wall clock.
  if (Object.hasOwn(data,"censusAt")) fail("evidence-conflict");
  if (Object.hasOwn(data,"censusAgeMs")) {
    if (!integer(data.censusAgeMs) || data.censusAgeMs > p.requested || checkedAt-p.requested+data.censusAgeMs > 120000) fail("stale");
    data.censusAt = p.requested-data.censusAgeMs; delete data.censusAgeMs;
  }
  return {boot:value.boot,data};
}
function currentRead(dir:string,id:string,target:MachineId,intentAt:number,checkedAt=Date.now()) {
  const p = pin(dir,id), q = p.q;
  const specBytes = privateBytes(join(dir,"spec.json"),1048576), spec = parse(specBytes);
  if (q.target !== target || q.intentAt !== intentAt || hash(specBytes) !== q.specSha256 || !obj(spec) || spec.run !== q.run ||
      (spec.version !== 2 && (!validMigrationSpec(spec) || (spec.cut.mode === "trial" && !["preflight","stage","pause","stop"].includes(q.step)))) ||
      !digest(spec.releaseSha256) || !Array.isArray(spec.machines) || !spec.machines.includes(target) || !spec.machines.every(isMachineId) || !obj(spec.workers) || !digest(spec.workers[target]) ||
      workerFor({spec:spec as FleetSpec},target) !== q.workerSha256) fail("evidence-conflict");
  const raw = privateBytes(join(p.path,`${p.nonce}.capture`),1048576);
  const end = parse(privateBytes(join(p.path,`${p.nonce}.end`),1024));
  if (!shape(end,["received","sha256"]) || !integer(end.received) || end.sha256 !== hash(raw)) fail("evidence-conflict");
  const {boot,data} = decodeCapture(raw,p,end.received,checkedAt), bytes = Buffer.from(canonicalJson(data));
  return {job:p.nonce,bytes,sha256:hash(bytes),received:end.received,boot,q,
    spec:{sha256:q.specSha256,releaseSha256:spec.releaseSha256,roster:spec.machines}};
}
export function matchesReadback(dir:string,q:Request,observation:Observation,boot:string,checkedAt:number=Date.now()):boolean {
  const r = currentRead(dir,q.action,q.target,q.intentAt,checkedAt);
  return r.boot === boot && r.job === observation.job && r.received === observation.at && encodeRequest(q).equals(encodeRequest(r.q)) &&
    canonicalJson(facts(parse(r.bytes),r.spec)) === canonicalJson(observation.facts);
}
/** Reconstruct a captured observation at its original verification time. */
export function capturedObservation(dir:string,q:Request,checkedAt:number):Observation {
  const r=currentRead(dir,q.action,q.target,q.intentAt,checkedAt), normalized=facts(parse(r.bytes),r.spec);
  return {target:q.target,action:q.action,at:r.received,job:r.job,facts:normalized,digest:hash(canonicalJson(normalized)+"\n")};
}
export async function captureReadback(dir:string,q:Request,nonce:string,bytes:Buffer):Promise<Observation> {
  const p = pin(dir,q.action), received = Date.now();
  if (nonce !== p.nonce || !encodeRequest(p.q).equals(encodeRequest(q))) fail("evidence-conflict");
  decodeCapture(bytes,p,received);
  publishEvidence(join(p.path,`${nonce}.capture`),bytes);
  publishEvidence(join(p.path,`${nonce}.end`),Buffer.from(canonicalJson({received,sha256:hash(bytes)})));
  const observed = await observeAction(q.target,q.action,q.intentAt,managedReadback(dir));
  if (observed.job !== nonce) fail("evidence-conflict");
  return observed;
}

/** Recheck a detached observation without publishing another request. */
export function pendingReadback(dir:string,q:Request):string|null {
  if (!digest(q.action)) fail("evidence-conflict");
  if (!lstatSync(join(dir,"observations",q.action),{throwIfNoEntry:false})) return null;
  let p:ReturnType<typeof pin>;
  try { p = pin(dir,q.action); } catch (error) {
    if (error instanceof Error && error.message === "observation-missing") return null;
    throw error;
  }
  if (!encodeRequest(p.q).equals(encodeRequest(q))) fail("evidence-conflict");
  return Date.now() >= p.requested && Date.now()-p.requested <= 120000 &&
    !lstatSync(join(p.path,`${p.nonce}.capture`),{throwIfNoEntry:false}) ? p.nonce : null;
}
