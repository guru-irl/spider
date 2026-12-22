import { isSessionId } from './session-id';
import type {RetainedCut} from './deploy-cut-approval';
import {readSpent,requireLaunchable,spentDigest,type SpentApproval} from './deploy-spent';
import { trustedDirectory } from "./trusted-directory";
import { execFile, execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants, lstatSync, realpathSync } from "node:fs";
import { copyFile, link, lstat, mkdir, open, readdir, realpath, rename, unlink } from "node:fs/promises";
import { promisify } from "node:util";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { userInfo } from "node:os";
import { assertTestConfigPath } from "@spider/db-core";
import { withProcessLock, writePrivateJson } from "@spider/herdr/sessions/registry";
import { observeCoreIdentity } from "@spider/herdr/client/hc";
import { selectedSocket } from "@spider/herdr/client/parse";
import { processStartTime } from "../../subagents/src/process-identity";
import { isReleaseBuild, readFleetRecordAny } from "./fleet-record";
import { roamingCliEntry } from "./package-layout";
import { launchctlBinary } from "./service-manager";
import { loadHerdrConfig } from "./host-config";
import { readLocalRoamIdentity } from "./local-identity";
import { serviceHold, brokerHold, canonicalJson, strictFleetJson, type Site } from "./deploy-wire";
import type { Approval, Release } from "./deploy-release";

const fixtureKeys = ["SPIDER_TEST_FIXTURE_CHECKOUT", "SPIDER_TEST_ROAM_LAUNCHCTL", "SPIDER_TEST_ROAM_SYSTEMCTL"] as const;
const ACTIVE_BYTES = 1024*1024;
function confined(base:string, path:string):boolean {
  const rel = relative(base, path);
  return !!rel && !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`);
}
function existing(path:string):string {
  if (!isAbsolute(path) || resolve(path) !== path || realpathSync(path) !== path) throw Error("unsafe-deploy-environment");
  return path;
}
export function deployEnv(site:Site):Readonly<NodeJS.ProcessEnv> {
  const root = existing(site.root), fixture = process.env.SPIDER_TEST_FIXTURE_CHECKOUT;
  let overrides:NodeJS.ProcessEnv = {};
  if (fixtureKeys.some(key => process.env[key] !== undefined)) {
    if (!fixture || !fixtureKeys.every(key => !!process.env[key])) throw Error("unsafe-deploy-environment");
    const checkout = existing(fixture), scratch = existing(join(checkout, ".spider", "scratch"));
    if (!confined(scratch, root)) throw Error("unsafe-deploy-environment");
    assertTestConfigPath(root);
    for (const key of fixtureKeys.slice(1)) {
      const file = existing(process.env[key]!);
      assertTestConfigPath(file);
      const stat = lstatSync(file);
      if (!confined(scratch, file) || !stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() || !(stat.mode & 0o111)) throw Error("unsafe-deploy-environment");
    }
    overrides = {SPIDER_TEST_FIXTURE_CHECKOUT:checkout,SPIDER_TEST_ROAM_LAUNCHCTL:process.env.SPIDER_TEST_ROAM_LAUNCHCTL!,
      SPIDER_TEST_ROAM_SYSTEMCTL:process.env.SPIDER_TEST_ROAM_SYSTEMCTL!};
  }
  const local = readLocalRoamIdentity(root,assertTestConfigPath);
  if (site.machine !== local.machineId || site.role !== local.role) throw Error("site-not-local");
  return Object.freeze({...fixedDeployEnv(),...overrides});
}

/** Offline Pi inspections get the deploy search path, never caller overrides. */
export function fixedDeployEnv():Readonly<NodeJS.ProcessEnv> {
  const home = existing(userInfo().homedir), nodeDir = dirname(process.execPath);
  if (!isAbsolute(nodeDir) || nodeDir.includes(delimiter) || /[\u0000-\u001f\u007f]/.test(nodeDir) || /[\u0000-\u001f\u007f]/.test(home)) throw Error("unsafe-deploy-environment");
  if (!trustedNode(process.execPath)) throw Error("unsafe-deploy-environment");
  const paths = [nodeDir,"/usr/bin","/bin",...(process.platform === "darwin" ? ["/usr/sbin","/sbin"] : [])];
  return Object.freeze({HOME:home,PATH:[...new Set(paths)].join(delimiter),LANG:process.platform === "darwin" ? "en_US.UTF-8" : "C.UTF-8"});
}

const uuid = (value:unknown):value is string => typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
const object = (value:unknown):value is Record<string,unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const keys = (value:Record<string,unknown>,required:readonly string[],optional:readonly string[] = []) => required.every(key => Object.hasOwn(value,key)) && Object.keys(value).every(key => required.includes(key) || optional.includes(key));
const text = (value:unknown):value is string => typeof value === "string" && value.length > 0 && value.length <= 256 && !/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/.test(value);
const uint = (value:unknown):value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && !Object.is(value,-0);

async function directory(path:string):Promise<void> {
  const stat = await lstat(path);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid?.() || (stat.mode & 0o7777) !== 0o700 || await realpath(path) !== path) throw Error("unsafe-deploy-directory");
}

async function privateBytes(path:string,maximum = 65536):Promise<Buffer> {
  for (let attempt = 0; attempt < 3; attempt++) {
    await directory(dirname(path));
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const before = await file.stat();
      if (!before.isFile() || before.nlink > 1 || before.uid !== process.getuid?.() || (before.mode & 0o7777) !== 0o600 || before.size > maximum) throw Error("unsafe-deploy-pointer");
      // Atomic publication can retire the previous pointer between open and fstat.
      // Close that descriptor without reading it. Never retry a changed read.
      if (before.nlink === 0) continue;
      const bytes = await file.readFile();
      const after = await file.stat(), current = await lstat(path);
      if (bytes.length !== before.size || before.ino !== after.ino || before.dev !== after.dev || before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ino !== current.ino || before.dev !== current.dev ||
          after.nlink !== 1 || current.nlink !== 1 || after.mode !== before.mode || current.mode !== before.mode || after.uid !== before.uid || current.uid !== before.uid) throw Error("deploy-pointer-changed");
      await directory(dirname(path));
      return bytes;
    } finally { await file.close(); }
  }
  throw Error("deploy-pointer-replaced");
}
async function pointer(path:string,maximum = 65536):Promise<unknown> {
  return strictFleetJson(await privateBytes(path,maximum));
}

export async function bindOwner(root:string, run:string):Promise<void> {
  if (!isAbsolute(root) || resolve(root) !== root || !uuid(run) || await realpath(root) !== root) throw Error("owner-binding-invalid");
  const base = join(root,"roam","deploy"), runs = join(base,"runs"), dir = join(runs,run);
  for (const path of [root,join(root,"roam"),base,runs,dir]) await directory(path);
  if (await realpath(process.cwd()) !== dir) throw Error("owner-binding-invalid");
  const raw = await pointer(join(base,"active.json"),ACTIVE_BYTES);
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || (raw as {run?:unknown}).run !== run || (raw as {version?:unknown}).version !== 1) throw Error("owner-binding-invalid");
  for (const path of [root,join(root,"roam"),base,runs,dir]) await directory(path);
}

type Start = {release:Release;approval:Approval};
type Route = {socket:string;coreId:string};
type Active = {version:1;run:string;spentSha256?:string;inputSha256:string;input:Start;route:Route;phase:"reserved"|"starting";startedAt:number;launch?:string};
type Ack = {version:1;run:string;launch:string;pid:number;birth:string};
type RouteHold = {version:1;run:string;launch:string;reason:"route-unavailable"};
const hash = (bytes:string|Buffer) => createHash("sha256").update(bytes).digest("hex");
const exec = promisify(execFile);
const sleep = (ms:number) => new Promise<void>(resolveSleep => setTimeout(resolveSleep,ms));
const label = (run:string) => `com.spider.deploy.${run}`;
const runPath = (root:string,run:string) => join(root,"roam","deploy","runs",run);
const cliPath = (root:string,run:string) => join(runPath(root,run),"operator","dist","roam","cli.mjs");
const quote = (arg:string) => /^[A-Za-z0-9_./-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`;
const command = (node:string,cli:string,run:string) => [node,cli,"roam","deploy","--resume",run].map(quote).join(" ");
const xml = (text:string) => text.replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;").replaceAll('"',"&quot;").replaceAll("'","&apos;");

async function syncDir(dir:string):Promise<void> {
  const handle = await open(dir,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
  try { await handle.sync(); } finally { await handle.close(); }
}
async function ensureDir(dir:string):Promise<void> {
  try { await mkdir(dir,{mode:0o700}); await syncDir(dirname(dir)); }
  catch (error) {if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;}
  await directory(dir);
}
async function exclusive(file:string, bytes:Buffer):Promise<void> {
  const temp = `${file}.${randomUUID()}.new`, h = await open(temp,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
  try { await h.writeFile(bytes); await h.sync(); } finally { await h.close(); }
  try { await link(temp,file); } finally { await unlink(temp); }
  await syncDir(dirname(file));
}
async function repairExclusive(file:string):Promise<void> {
  let handle;
  try {handle = await open(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);}
  catch (error) {if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error;}
  try {
    const before = await handle.stat();
    if (!before.isFile() || before.uid !== process.getuid?.() || (before.mode & 0o7777) !== 0o600 || before.nlink < 1) throw Error("unsafe-deploy-pointer");
    if (before.nlink === 1) return;
    const dir = dirname(file), prefix = `${basename(file)}.`, aliases:string[] = [];
    await directory(dir);
    for (const name of await readdir(dir)) {
      if (!name.startsWith(prefix) || !name.endsWith(".new") || !uuid(name.slice(prefix.length,-4))) continue;
      const path = join(dir,name), stat = await lstat(path);
      if (stat.dev === before.dev && stat.ino === before.ino && stat.isFile() && stat.uid === before.uid) aliases.push(path);
    }
    if (aliases.length !== before.nlink-1) throw Error("unsafe-deploy-pointer");
    const current = await lstat(file);
    if (current.dev !== before.dev || current.ino !== before.ino) throw Error("deploy-pointer-changed");
    for (const path of aliases) {
      const stat = await lstat(path);
      if (stat.dev !== before.dev || stat.ino !== before.ino) throw Error("deploy-pointer-changed");
      await unlink(path);
    }
    await syncDir(dir);
    const after = await handle.stat(), final = await lstat(file);
    if (after.nlink !== 1 || after.dev !== final.dev || after.ino !== final.ino || after.ino !== before.ino || after.dev !== before.dev) throw Error("deploy-pointer-changed");
  } finally {await handle.close();}
}
function validInput(input:unknown):input is Start {
  if (!object(input) || !keys(input,["release","approval"]) || !object(input.release) || !object(input.approval)) return false;
  const r = input.release, a = input.approval;
  const digest = (v:unknown) => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
  if (!keys(r,["archiveSha256","releaseSha256","build","pi","lockSha256","readyAt","schema"]) ||
      !keys(a,["version","attempt","archiveSha256","manifestSha256","platformsSha256","hub","peers","controller"]) ||
      ![r.archiveSha256,r.releaseSha256,r.lockSha256,a.archiveSha256,a.manifestSha256,a.platformsSha256].every(digest) ||
      a.version !== 1 || !uuid(a.attempt) || !uuid(a.hub) || r.archiveSha256 !== a.archiveSha256 ||
      !uint(r.readyAt) || !uint(r.schema) || !isReleaseBuild(r.build) || !text(r.pi) || !isSessionId(a.controller) || !Array.isArray(a.peers) || a.peers.length > 255) return false;
  const seen = new Set<string>();
  for (const peer of a.peers) {
    if (!object(peer) || !keys(peer,["uuid","core"]) || !uuid(peer.uuid) || peer.uuid === a.hub || seen.has(peer.uuid) ||
        typeof peer.core !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/.test(peer.core)) return false;
    seen.add(peer.uuid);
  }
  return true;
}
function activeValue(raw:unknown):Active {
  if (!object(raw) || !keys(raw,["version","run","inputSha256","input","route","phase","startedAt"],["launch","spentSha256"])) throw Error("active-invalid");
  const a = raw as Active;
  if (a.version !== 1 || !uuid(a.run) || !validInput(a.input) || !object(a.route) || !keys(a.route,["socket","coreId"]) || typeof a.route.socket !== "string" || !isAbsolute(a.route.socket) ||
      resolve(a.route.socket) !== a.route.socket || !text(a.route.coreId) || typeof a.inputSha256 !== "string" || !/^[a-f0-9]{64}$/.test(a.inputSha256) ||
      (a.spentSha256!==undefined && (typeof a.spentSha256!=="string" || !/^[a-f0-9]{64}$/.test(a.spentSha256))) ||
      hash(canonicalJson({input:a.input,route:a.route,...(a.spentSha256?{spentSha256:a.spentSha256}:{})})) !== a.inputSha256 || !["reserved","starting"].includes(a.phase) ||
      (a.launch !== undefined && !uuid(a.launch)) || (a.phase === "starting" && !uuid(a.launch)) || !uint(a.startedAt)) throw Error("active-invalid");
  return a;
}
async function readActive(root:string):Promise<Active|null> {
  try { return activeValue(await pointer(join(root,"roam","deploy","active.json"),ACTIVE_BYTES)); }
  catch (error) {if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error;}
}
type SpentRun=Start & {spent:SpentApproval;retained:RetainedCut};
/** Never take the launcher's approval lock or consult a pending approval.
 * Its exclusive spend and the retained cut are already durable before spawn. */
async function ownerSpend(root:string,active:Active):Promise<SpentRun> {
  const {approval,release}=active.input;
  if(!active.spentSha256 || active.run!==approval.attempt)throw Error('approval-required');
  requireLaunchable(root,active.run);
  const {retainedRunCut}=await import('./deploy-approve');
  const retained=retainedRunCut(root,approval),spent=readSpent(root,approval,retained);
  if(spentDigest(spent)!==active.spentSha256 || spent.releaseSha256!==release.releaseSha256 ||
      !retained.scope.cohort.some(row=>row.id===approval.hub && row.core===active.route.coreId))throw Error('approval-scope-mismatch');
  return {approval,release,spent,retained};
}
export async function readSpentRun(root:string,run:string):Promise<SpentRun> {
  const active=await readActive(root);
  if(!active || active.run!==run || active.input.approval.attempt!==run)throw Error('owner-binding-invalid');
  return ownerSpend(root,active);
}
export async function readOwnerInput(root:string,run:string):Promise<SpentRun> {
  await bindOwner(root,run);
  const active=await readActive(root);
  if (!active || active.phase!=="starting" || active.run!==run || active.input.approval.attempt!==run) throw Error("owner-binding-invalid");
  return ownerSpend(root,active);
}
export async function readRoute(root:string,run:string):Promise<{socket:string;coreId:string}> {
  if (!isAbsolute(root) || resolve(root) !== root || !uuid(run) || await realpath(root) !== root) throw Error("route-unavailable");
  const active = await readActive(root);
  if (!active || active.run !== run) throw Error("route-unavailable");
  return {...active.route};
}
function localSite(root:string):Site {
  const local = readLocalRoamIdentity(root,assertTestConfigPath);
  return {root,agentDir:loadHerdrConfig(root).agentDirectory,machine:local.machineId as Site["machine"],role:local.role,runDir:join(root,"roam","deploy","runs")};
}
function siteFor(root:string,a:Pick<Active,"input">):Site {
  return {...localSite(root),machine:a.input.approval.hub as Site["machine"],role:"hub"};
}
const birthProbe = `const {execFileSync}=require('node:child_process');
const env={HOME:process.env.HOME,PATH:process.env.PATH,LANG:process.env.LANG};
const raw=execFileSync('/bin/ps',['-p',process.argv[1],'-o','lstart='],{env,encoding:'utf8',timeout:1000,maxBuffer:65536}).trim();
const d=new Date(raw), n=d.getTime();if(!Number.isFinite(n))process.exit(1);
const fields=x=>[x.getFullYear(),x.getMonth(),x.getDate(),x.getHours(),x.getMinutes(),x.getSeconds()].join(',');
const wall=Date.UTC(d.getFullYear(),d.getMonth(),d.getDate(),d.getHours(),d.getMinutes(),d.getSeconds()), offsets=new Set();
for(let i=-96;i<=96;i++)offsets.add(new Date(n+i*1800000).getTimezoneOffset());
const candidates=[...offsets].map(x=>wall+x*60000).filter(x=>fields(new Date(x))===fields(d));
if(candidates.length!==1||candidates[0]!==n)process.exit(1);
const days=['Sun','Mon','Tue','Wed','Thu','Fri','Sat'],months=['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
const pad=x=>String(x).padStart(2,'0');
process.stdout.write('posix:'+days[d.getUTCDay()]+' '+months[d.getUTCMonth()]+' '+String(d.getUTCDate()).padStart(2,' ')+' '+pad(d.getUTCHours())+':'+pad(d.getUTCMinutes())+':'+pad(d.getUTCSeconds())+' '+d.getUTCFullYear());`;
function ownerBirth(pid:number,env:Readonly<NodeJS.ProcessEnv>):string|null {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  if (process.platform !== "darwin") return processStartTime(pid);
  try {
    const birth = execFileSync(process.execPath,["-e",birthProbe,String(pid)],{env,encoding:"utf8",timeout:2000,maxBuffer:65536}).trim();
    return birth || null;
  } catch {return null;}
}
function lockOptions(env:Readonly<NodeJS.ProcessEnv>,timeoutMs?:number) {
  const startIdentity = ownerBirth(process.pid,env);
  if (!startIdentity) throw Error("owner-unverified");
  return {identity:{pid:process.pid,startIdentity},reclaimReusedOwner:true,...(timeoutMs === undefined ? {} : {timeoutMs}),
    probe:async (pid:number):Promise<{kind:"absent"}|{kind:"unknown"}|{kind:"live";startIdentity:string}> => {
      if (pid === process.pid) return {kind:"live",startIdentity};
      try {process.kill(pid,0);} catch (error) {return {kind:(error as NodeJS.ErrnoException).code === "ESRCH" ? "absent" : "unknown"};}
      const birth = ownerBirth(pid,env);
      return birth ? {kind:"live",startIdentity:birth} : {kind:"unknown"};
    }};
}
async function coreAt(root:string,site:Site,socket:string):Promise<Route> {
  if (!isAbsolute(socket) || resolve(socket) !== socket || await realpath(socket) !== socket) throw Error("route-unavailable");
  const before = await lstat(socket);
  if (!before.isSocket() || before.uid !== process.getuid?.()) throw Error("route-unavailable");
  const binary = loadHerdrConfig(root).core.binary;
  const identity = await observeCoreIdentity(binary,{...deployEnv(site),HC_SOCKET:socket},{timeoutMs:10000});
  const after = await lstat(socket);
  if (before.dev !== after.dev || before.ino !== after.ino || await realpath(socket) !== socket || !identity.coreId || identity.coreId.length > 256 || /[\u0000-\u001f\u007f]/.test(identity.coreId)) throw Error("route-unavailable");
  return {socket,coreId:identity.coreId};
}
async function cloneTree(source:string,dest:string,root:string,parents:Set<string>,skipModules = false):Promise<void> {
  const actual = await realpath(source);
  if (actual !== root && !confined(root,actual)) throw Error("operator-source-invalid");
  const info = await lstat(actual);
  if (info.uid !== process.getuid?.() || (info.mode & 0o022) || (actual === root && !trustedDirectory(dirname(root)))) throw Error("operator-source-invalid");
  if (info.isDirectory()) {
    if (parents.has(actual)) throw Error("operator-source-cycle");
    await mkdir(dest,{mode:0o700});
    const next = new Set(parents); next.add(actual);
    for (const name of (await readdir(actual)).sort()) {
      if (skipModules && actual === root && name === "node_modules") continue;
      await cloneTree(join(actual,name),join(dest,name),root,next,skipModules);
    }
    const after = await lstat(actual);
    if (info.dev !== after.dev || info.ino !== after.ino || info.mtimeMs !== after.mtimeMs || info.ctimeMs !== after.ctimeMs) throw Error("operator-source-changed");
    await syncDir(dest); return;
  }
  if (!info.isFile() || info.size > 256*1024*1024) throw Error("operator-source-invalid");
  const input = await open(actual,constants.O_RDONLY|constants.O_NOFOLLOW);
  try {
    const before = await input.stat(), bytes = await input.readFile(), after = await input.stat(), current = await lstat(actual);
    if (before.ctimeMs !== info.ctimeMs || after.ctimeMs !== info.ctimeMs || before.dev !== info.dev || before.ino !== info.ino || bytes.length !== info.size || before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ino !== current.ino || before.dev !== current.dev) throw Error("operator-source-changed");
    await copyFile(actual,dest,constants.COPYFILE_EXCL|constants.COPYFILE_FICLONE);
    const out = await open(dest,constants.O_RDONLY|constants.O_NOFOLLOW);
    try {
      await out.chmod(0o600); const cloned = await out.readFile(), stat = await out.stat();
      if (!stat.isFile() || stat.nlink !== 1 || cloned.length !== bytes.length || hash(cloned) !== hash(bytes)) throw Error("operator-copy-mismatch");
      await out.sync();
    } finally { await out.close(); }
    const last = await input.stat();
    if (last.size !== after.size || last.mtimeMs !== after.mtimeMs) throw Error("operator-source-changed");
  } finally { await input.close(); }
}
type OperatorPin = {version:1;sha256:string;node:string;nodeSha256:string};
async function treeDigest(root:string):Promise<string> {
  const digest = createHash("sha256"); let count = 0;
  async function visit(path:string):Promise<void> {
    if (++count > 200000) throw Error("operator-too-large");
    const stat = await lstat(path), name = relative(root,path);
    if (stat.uid !== process.getuid?.() || stat.isSymbolicLink()) throw Error("operator-invalid");
    if (stat.isDirectory()) {
      if ((stat.mode & 0o7777) !== 0o700 || await realpath(path) !== path) throw Error("operator-invalid");
      digest.update(canonicalJson({name,kind:"directory"})+"\n");
      for (const entry of (await readdir(path)).sort()) await visit(join(path,entry));
      const after = await lstat(path);
      if (stat.dev !== after.dev || stat.ino !== after.ino || stat.mtimeMs !== after.mtimeMs) throw Error("operator-changed");
    } else {
      if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o7777) !== 0o600 || stat.size > 256*1024*1024) throw Error("operator-invalid");
      const file = await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);
      try {
        const bytes = await file.readFile(), after = await file.stat(), current = await lstat(path);
        if (bytes.length !== stat.size || stat.dev !== after.dev || stat.ino !== after.ino || stat.mtimeMs !== after.mtimeMs || stat.ino !== current.ino || stat.dev !== current.dev) throw Error("operator-changed");
        digest.update(canonicalJson({name,kind:"file",size:bytes.length,sha256:hash(bytes)})+"\n");
      } finally {await file.close();}
    }
  }
  await visit(root); return digest.digest("hex");
}
function trustedNode(node:string):boolean {
  if (!trustedDirectory(dirname(node))) return false;
  const stat=lstatSync(node);
  return stat.isFile() && (stat.uid===0 || stat.uid===process.getuid?.()) && !(stat.mode & 0o022) && !!(stat.mode & 0o111);
}
async function nodeDigest(node:string):Promise<string> {
  if (!trustedNode(node) || !isAbsolute(node) || resolve(node) !== node || await realpath(node) !== node) throw Error("node-invalid");
  const file = await open(node,constants.O_RDONLY|constants.O_NOFOLLOW);
  try {
    const before = await file.stat();
    if (!before.isFile() || before.size > 256*1024*1024 || !(before.mode & 0o111)) throw Error("node-invalid");
    const bytes = await file.readFile(), after = await file.stat(), current = await lstat(node);
    if (before.size !== bytes.length || before.ino !== after.ino || before.dev !== after.dev || before.mtimeMs !== after.mtimeMs || before.ino !== current.ino || before.dev !== current.dev) throw Error("node-changed");
    return hash(bytes);
  } finally { await file.close(); }
}
async function operatorPin(dir:string):Promise<OperatorPin> {
  const pin = await pointer(join(dir,"operator-pin.json")) as OperatorPin;
  if (!pin || pin.version !== 1 || typeof pin.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(pin.sha256) ||
      typeof pin.node !== "string" || typeof pin.nodeSha256 !== "string" || !/^[a-f0-9]{64}$/.test(pin.nodeSha256)) throw Error("operator-pin-invalid");
  return pin;
}
async function verifyOperator(dir:string):Promise<OperatorPin> {
  const pin = await operatorPin(dir);
  if (await treeDigest(join(dir,"operator")) !== pin.sha256 || await nodeDigest(pin.node) !== pin.nodeSha256) throw Error("operator-changed");
  return pin;
}
async function dependencyRoot(from:string,name:string):Promise<string|null> {
  if (!/^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/i.test(name) || name.includes("..")) throw Error("operator-dependency-invalid");
  const ancestors = new Set<string>();
  for (let dir = resolve(from);;) {
    if (basename(dir) !== "node_modules") ancestors.add(join(dir,"node_modules"));
    const parent = dirname(dir); if (parent === dir) break; dir = parent;
  }
  // Walk the ancestor node_modules directories in order. require.resolve.paths
  // returns null for names that are also Node builtins, such as "buffer".
  for (const base of ancestors) {
    const candidate = join(base,...name.split("/"));
    let stat;
    try {stat = await lstat(candidate);} catch (error) {if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; throw error;}
    if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid?.() || await realpath(candidate) !== candidate) throw Error("operator-dependency-invalid");
    return candidate;
  }
  return null;
}
async function copyDependencies(source:string,staging:string):Promise<void> {
  const root = await pointer(join(staging,"package.json"),1024*1024);
  if (!object(root)) throw Error("operator-dependency-invalid");
  const declared = root.dependencies === undefined ? {} : root.dependencies;
  if (!object(declared)) throw Error("operator-dependency-invalid");
  let count = 0;
  async function copy(name:string,from:string,destination:string,ancestors:Map<string,string>,optional:boolean):Promise<void> {
    if (++count > 2048) throw Error("operator-dependency-limit");
    const src = await dependencyRoot(from,name);
    if (!src) {if (optional) return; throw Error("operator-dependency-missing");}
    if (ancestors.get(name) === src) return;
    const modules = join(destination,"node_modules"); await ensureDir(modules);
    const parts = name.split("/");
    if (parts.length === 2) await ensureDir(join(modules,parts[0]));
    const target = join(modules,...parts);
    await cloneTree(src,target,src,new Set(),true);
    const manifest = await pointer(join(target,"package.json"),1024*1024);
    if (!object(manifest) || manifest.name !== name || !text(manifest.version)) throw Error("operator-dependency-invalid");
    const required = manifest.dependencies === undefined ? {} : manifest.dependencies;
    const optionalDeps = manifest.optionalDependencies === undefined ? {} : manifest.optionalDependencies;
    if (!object(required) || !object(optionalDeps)) throw Error("operator-dependency-invalid");
    const next = new Map(ancestors); next.set(name,src);
    const names = [...new Set([...Object.keys(required),...Object.keys(optionalDeps)])].sort();
    for (const dependency of names) {
      const spec = Object.hasOwn(optionalDeps,dependency) ? optionalDeps[dependency] : required[dependency];
      if (typeof spec !== "string") throw Error("operator-dependency-invalid");
      await copy(dependency,src,target,next,Object.hasOwn(optionalDeps,dependency));
    }
  }
  const binding=join(dirname(dirname(dirname(staging))),"approval-bindings",`${basename(dirname(staging))}.json`);
  if (lstatSync(binding,{throwIfNoEntry:false})) {
    const saved=await pointer(binding,1048576);
    if (object(saved) && saved.operation==='migration') {
      const peers=root.peerDependencies,names=root.deployScreenPeers;
      if (!object(peers) || !Array.isArray(names) || names.length!==1 || typeof names[0]!=="string" || !Object.hasOwn(peers,names[0]))
        throw Error('operator-screen-missing');
      await copy(names[0],source,staging,new Map(),false);
    }
  }
  for (const name of ["better-sqlite3","sqlite-vec"]) if (Object.hasOwn(declared,name)) await copy(name,source,staging,new Map(),false);
}
async function copyOperator(dir:string):Promise<void> {
  const entry = await realpath(roamingCliEntry(new URL(import.meta.url))), source = dirname(dirname(dirname(entry)));
  if (entry !== join(source,"dist","roam","cli.mjs")) throw Error("operator-source-invalid");
  const staging = join(dir,`operator-${randomUUID()}.new`);
  await mkdir(staging,{mode:0o700});
  for (const part of ["package.json","dist","scripts"]) {
    const src = join(source,part);
    try { await lstat(src); } catch (error) {if ((error as NodeJS.ErrnoException).code === "ENOENT" && part === "scripts") continue; throw error;}
    await cloneTree(src,join(staging,part),source,new Set());
  }
  await copyDependencies(source,staging);
  await syncDir(staging);
  const node = await realpath(process.execPath);
  const pin:OperatorPin = {version:1,sha256:await treeDigest(staging),node,nodeSha256:await nodeDigest(node)};
  await exclusive(join(dir,"operator-pin.json"),Buffer.from(canonicalJson(pin)));
  await rename(staging,join(dir,"operator")); await syncDir(dir);
}
async function manager(root:string,a:Active,args:readonly string[]):Promise<string> {
  const env = deployEnv(siteFor(root,a));
  const {stdout} = await exec(launchctlBinary(),[...args],{env,timeout:15000,maxBuffer:8*1024*1024,encoding:"utf8"});
  return stdout;
}
async function managerPid(root:string,a:Active):Promise<number|null> {
  const domain = `gui/${process.getuid!()}/${label(a.run)}`;
  let output:string;
  try {output = await manager(root,a,["print",domain]);} catch {return null;}
  if (!output.includes(`${domain} = {`) || !/\bstate\s*=\s*running\b/.test(output)) return null;
  const matches = [...output.matchAll(/\bpid\s*=\s*([1-9][0-9]*)/g)];
  return matches.length === 1 && Number.isSafeInteger(Number(matches[0][1])) ? Number(matches[0][1]) : null;
}
async function getAck(dir:string):Promise<Ack|null> {
  try {
    const value = await pointer(join(dir,"owner.json")) as Ack;
    if (!value || value.version !== 1 || !uuid(value.run) || typeof value.launch !== "string" || !uuid(value.launch) || !Number.isSafeInteger(value.pid) || value.pid <= 0 || typeof value.birth !== "string" || !value.birth) throw Error("owner-invalid");
    return value;
  } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
}
async function logOwner(dir:string,message:string):Promise<void> {
  const path = join(dir,"owner.log"), file = await open(path,constants.O_WRONLY|constants.O_APPEND|constants.O_NOFOLLOW);
  try {
    const stat = await file.stat();
    const limit = 1024*1024;
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() || (stat.mode & 0o7777) !== 0o600 || stat.size > limit) throw Error("owner-log-invalid");
    const bytes = Buffer.from(message).subarray(0,limit-stat.size);
    if (bytes.length) { await file.writeFile(bytes); await file.sync(); }
    const after = await file.stat(), current = await lstat(path);
    if (after.size > limit || after.dev !== current.dev || after.ino !== current.ino) throw Error("owner-log-invalid");
  } finally {await file.close();}
}
async function verifyOwner(root:string,a:Active):Promise<boolean> {
  const ack = await getAck(runPath(root,a.run));
  if (!ack || ack.run !== a.run || ack.launch !== a.launch) return false;
  const pid = await managerPid(root,a);
  return pid === ack.pid && ownerBirth(pid,deployEnv(siteFor(root,a))) === ack.birth;
}
function missingFromDomain(output:string,domain:string,job:string):boolean {
  if (!output.includes(`${domain} = {`) || !/\bservices\s*=\s*\{/.test(output) || output.includes(job)) return false;
  let depth = 0;
  for (const char of output) {
    if (char === "{") depth++;
    if (char === "}" && --depth < 0) return false;
  }
  return depth === 0;
}
async function retireExitedOwner(root:string,a:Active):Promise<void> {
  const domain = `gui/${process.getuid!()}`, job = label(a.run), target = `${domain}/${job}`;
  let registered = true, output:string;
  try {output = await manager(root,a,["print",target]);}
  catch {
    registered = false;
    const listing = await manager(root,a,["print",domain]);
    if (!missingFromDomain(listing,domain,job)) throw Error("owner-unverified");
    output = "";
  }
  if (registered && (!output.includes(`${target} = {`) || !/^\s*state[ \t]*=[ \t]*(?:exited|not running)[ \t]*$/m.test(output) || /\bpid\s*=/.test(output))) throw Error("owner-unverified");
  const ack = await getAck(runPath(root,a.run));
  if (ack) {
    if (ack.run !== a.run) throw Error("owner-invalid");
    let absent = false;
    try {
      process.kill(ack.pid,0);
      const current = ownerBirth(ack.pid,deployEnv(siteFor(root,a)));
      absent = !!current && current !== ack.birth;
    } catch (error) { absent = (error as NodeJS.ErrnoException).code === "ESRCH"; }
    if (!absent) throw Error("owner-unverified");
  }
  if (registered) await manager(root,a,["bootout",target]);
}
export const ownerStartupTimeoutMs = 15_000;
async function awaitOwner(root:string,a:Active):Promise<void> {
  const end = Date.now()+ownerStartupTimeoutMs;
  while (Date.now() < end) {
    if (await verifyOwner(root,a)) return;
    const ack = await getAck(runPath(root,a.run));
    if (ack?.run === a.run && ack.launch === a.launch && await terminalOutcome(root,a)) return;
    try {
      const hold = await pointer(join(runPath(root,a.run),"route-hold.json")) as RouteHold;
      if (hold?.version === 1 && hold.run === a.run && hold.launch === a.launch && hold.reason === "route-unavailable") throw Error("route-unavailable");
    } catch (error) {if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;}
    await sleep(100);
  }
  throw Error("owner-unverified");
}
function definition(root:string,a:Active,node:string):string {
  const args = ["/usr/bin/env","-i",node,cliPath(root,a.run),"roam","deploy","--own",a.run,"--root",root];
  const strings = args.map(value => `<string>${xml(value)}</string>`).join("");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict><key>Label</key><string>${label(a.run)}</string><key>ProgramArguments</key><array>${strings}</array><key>WorkingDirectory</key><string>${xml(runPath(root,a.run))}</string><key>RunAtLoad</key><true/><key>KeepAlive</key><false/><key>StandardOutPath</key><string>/dev/null</string><key>StandardErrorPath</key><string>/dev/null</string><key>Umask</key><integer>63</integer></dict></plist>\n`;
}
async function prepare(root:string,a:Active):Promise<void> {
  const dir = runPath(root,a.run);
  await ensureDir(dir);
  for (const name of ["operator-pin.json","owner.plist","owner.log"]) await repairExclusive(join(dir,name));
  try {await lstat(join(dir,"operator"));} catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    let pin:OperatorPin|null = null;
    try {pin = await operatorPin(dir);} catch (pinError) {if ((pinError as NodeJS.ErrnoException).code !== "ENOENT") throw pinError;}
    if (pin) {
      const names = (await readdir(dir)).filter(name => /^operator-[a-f0-9-]{36}\.new$/.test(name));
      const matches:string[] = [];
      for (const name of names) if (await treeDigest(join(dir,name)) === pin.sha256) matches.push(name);
      if (!matches.length) throw Error("operator-unavailable");
      await rename(join(dir,matches.sort()[0]),join(dir,"operator")); await syncDir(dir);
    } else await copyOperator(dir);
  }
  const pin = await verifyOperator(dir), node = pin.node;
  deployEnv(siteFor(root,a));
  const plist = join(dir,"owner.plist");
  try {await exclusive(plist,Buffer.from(definition(root,a,node)));}
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    if (!(await privateBytes(plist,128*1024)).equals(Buffer.from(definition(root,a,node)))) throw Error("owner-definition-changed");
  }
  try {await exclusive(join(dir,"owner.log"),Buffer.alloc(0));} catch (error) {if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;}
}
// A rejected observation is terminal only before the first spec or journal.
// Pending work, including a lost reply, must still settle on the original run.
const refusal=/^(?:snapshot-(?!pending$)[a-zA-Z-]{1,48}|trial-enrollment-[a-z-]+|trial-policy-invalid|stage-(?:receipt|conflict|invalid|unverified|worker|path|checks-conflict)|build-incompatible|space-unavailable)$/;
function preSpec(dir:string):boolean {
  return ['spec.json','fleet.json'].every(name=>!lstatSync(join(dir,name),{throwIfNoEntry:false}));
}
export async function blockedTrial(root:string,run:string,approval?:Approval):Promise<string|null>{
  if(!uuid(run)) throw Error('run-unavailable');
  const dir=runPath(root,run),file=join(dir,'blocked.json');
  if(!lstatSync(file,{throwIfNoEntry:false})) return null;
  const active=await readActive(root),record=await pointer(file,4096);
  if(!preSpec(dir) || !active || active.run!==run || (await ownerSpend(root,active)).spent.operation!=='trial' ||
     approval && canonicalJson(active.input.approval)!==canonicalJson(approval) ||
     !object(record) || !keys(record,['version','run','approvalSha256','reason']) || record.version!==1 || record.run!==run ||
     record.approvalSha256!==hash(canonicalJson(active.input.approval)) || typeof record.reason!=='string' || !refusal.test(record.reason))
    throw Error('trial-block-invalid');
  return record.reason;
}
export async function blockTrial(root:string,approval:Approval,error:unknown):Promise<void>{
  const run=approval.attempt,dir=runPath(root,run);
  if(!(error instanceof Error) || !refusal.test(error.message) || !preSpec(dir)) throw error;
  const active=await readActive(root);
  if(!active || active.run!==run || active.phase!=='starting' || canonicalJson(active.input.approval)!==canonicalJson(approval) ||
      await ownerOperation(root,run)!=='trial') throw error;
  await exclusive(join(dir,'blocked.json'),Buffer.from(canonicalJson({version:1,run,approvalSha256:hash(canonicalJson(approval)),reason:error.message})));
  if(await blockedTrial(root,run,approval)!==error.message) throw error;
}

type Terminal = "blocked"|"apply-restored"|"trial-restored"|"trial-complete"|"completed"|"restored"|"cancelled";
/** A reservation never started an owner if its launch lock is free and it
 * never wrote fleet.json. A failed operator copy leaves exactly this state, and
 * a fresh attempt may replace it. A live launcher holds the lock, so it waits. */
async function abandoned(root:string,a:Active):Promise<boolean> {
  if (a.phase !== "reserved") return false;
  try {
    return await withProcessLock(join(root,"roam","deploy"),`launch:${a.run}`,async () => {
      const now = await readActive(root);
      if (!now || now.run !== a.run || now.phase !== "reserved") return false;
      try {await lstat(join(runPath(root,a.run),"fleet.json")); return false;}
      catch (error) {if ((error as NodeJS.ErrnoException).code === "ENOENT") return true; throw error;}
    },lockOptions(deployEnv(localSite(root)),1000));
  } catch (error) {if ((error as {code?:string}).code === "lock-occupied") return false; throw error;}
}
async function terminalOutcome(root:string,a:Active):Promise<Terminal|null> {
  if(await blockedTrial(root,a.run,a.input.approval)) return "blocked";
  const fleet = join(runPath(root,a.run),"fleet.json");
  try {await lstat(fleet);} catch (error) {if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error;}
  const {run:state} = await readFleetRecordAny(runPath(root,a.run)), spec = state.spec, release = a.input.release, approval = a.input.approval;
  const machines = new Set([approval.hub,...approval.peers.map(peer => peer.uuid)]);
  if (spec.run !== a.run || spec.hub !== approval.hub || spec.readyAt !== release.readyAt || spec.archiveSha256 !== release.archiveSha256 ||
      spec.releaseSha256 !== release.releaseSha256 || spec.schema !== release.schema || spec.build.join("\n") !== release.build ||
      spec.machines.length !== machines.size || spec.machines.some(machine => !machines.has(machine))) throw Error("active-invalid");
  if (spec.version===3 && (spec.cut.approval!==hash(canonicalJson(approval)) || spec.cut.attempt!==a.run)) throw Error('active-invalid');
  return state.outcome === 'apply-restored' || state.outcome === 'trial-restored' || state.outcome === 'trial-complete' || state.outcome === "completed" || state.outcome === "restored" || state.outcome === "cancelled" ? state.outcome : null;
}
/** Called only while holding claim, after authenticating both retained cut
 * files. Any additional state, even an incomplete owner setup, needs recovery. */
export async function unclaimedLaunch(root:string,attempt:string):Promise<boolean> {
  const base=join(root,'roam/deploy'),dir=runPath(root,attempt);
  await directory(base);await directory(dir);
  const names=await readdir(base);
  if(names.some(name=>name.startsWith('active.json.')))return false;
  if(names.includes('active.json')){
    const active=activeValue(await pointer(join(base,'active.json'),ACTIVE_BYTES));
    if(active.run===attempt || active.input.approval.attempt!==active.run || !await terminalOutcome(root,active) && !await abandoned(root,active))return false;
  }
  return (await readdir(dir)).sort().join() === 'cut-pin.json,cut.json';
}
export async function planCommand(root:string,run:string):Promise<string> {
  if (!uuid(run)) throw Error('operator-unverified');
  const {node}=await verifyOperator(runPath(root,run));
  return [node,cliPath(root,run),'roam','deploy','--approve-plan',run].map(quote).join(' ');
}
export async function requireSavedOperator(root:string,run:string,entry:'cli'|'screen'='cli'):Promise<void> {
  const expected=entry==='cli'?cliPath(root,run):join(runPath(root,run),'operator/dist/herdr/deploy-cut-screen.mjs');
  if (!uuid(run) || process.argv[1]!==expected) throw Error('operator-unverified');
  const pin=await verifyOperator(runPath(root,run));
  if (await realpath(process.execPath)!==pin.node) throw Error('node-changed');
}
export async function ownerOperation(root:string,run:string):Promise<'trial'|'compatible'|'migration'> {
  return (await readSpentRun(root,run)).spent.operation;
}
async function launchRoute(root:string,input:Start) {
  if (!validInput(input)) throw Error('input-invalid');
  const socket=selectedSocket(process.env);
  if (process.env.HC_TERMINAL_SOCKET && process.env.HC_TERMINAL_SOCKET!==socket) throw Error('route-unavailable');
  try{return await coreAt(root,siteFor(root,{input}),socket);}
  catch{throw Error('route-unavailable');}
}
/** Called under the approval lock after caching and before writing the one-use marker. */
export async function checkLaunch(root:string,input:Start,expected?:Route):Promise<void> {
  const active=await readActive(root);
  if (active && !(await terminalOutcome(root,active)) && !(await abandoned(root,active))) throw Error('active-run-exists');
  const route=await launchRoute(root,input);
  if(expected && canonicalJson(route)!==canonicalJson(expected))throw Error("route-unavailable");
}
export async function launchDeploy(root:string,input:{release:Release;approval:Approval}|{resume:string},spentSha256?:string):Promise<{run:string;cli:string}> {
  if (!isAbsolute(root) || resolve(root) !== root || await realpath(root) !== root) throw Error("unsafe-deploy-directory");
  await directory(root);
  const base = join(root,"roam","deploy");
  await ensureDir(join(root,"roam")); await ensureDir(base); await ensureDir(join(base,"runs"));
  assertTestConfigPath(base);
  let requested:Route|undefined;
  if (!("resume" in input)) {
    requested = await launchRoute(root,input);
  }
  const lockEnv = deployEnv(localSite(root));
  const selected = await withProcessLock(base,"claim",async () => {
    requireLaunchable(root,'resume' in input?input.resume:input.approval.attempt);
    await repairExclusive(join(base,"active.json"));
    let a = await readActive(root);
    if (a && a.run !== a.input.approval.attempt) throw Error("approval-run-conflict");
    const outcome = a ? await terminalOutcome(root,a) : null;
    if ("resume" in input) {
      if (!uuid(input.resume) || !a || a.run !== input.resume) throw Error("run-unavailable");
      if (outcome) return {a,terminal:true};
    } else {
      if (!validInput(input)) throw Error("input-invalid");
      const route = requested!;
      const spend=spentSha256===undefined?{}:{spentSha256};
      const inputSha256 = hash(canonicalJson({input,route,...spend}));
      if (a && a.inputSha256 === inputSha256 && outcome === "completed") return {a,terminal:true};
      if (a && a.inputSha256 === inputSha256 && outcome) throw Error("approval-consumed");
      if (a && a.inputSha256 !== inputSha256) {
        if (!outcome && !(await abandoned(root,a)) || a.input.approval.attempt === input.approval.attempt) throw Error("active-run-exists");
        a = null;
      }
      if (!a) {
        a = {version:1,run:input.approval.attempt,...spend,inputSha256,input:structuredClone(input),route,phase:"reserved",startedAt:Date.now()};
        const file = join(base,"active.json");
        try {await exclusive(file,Buffer.from(canonicalJson(a)));}
        catch (error) {if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; await writePrivateJson(file,a);}
      }
    }
    if (!a) throw Error("run-unavailable");
    return {a,terminal:false};
  },lockOptions(lockEnv));
  const current = selected.terminal ? selected : await withProcessLock(base,`launch:${selected.a.run}`,async () => {
    let a = await readActive(root);
    if (!a || a.run !== selected.a.run || a.inputSha256 !== selected.a.inputSha256) throw Error("run-unavailable");
    const outcome = await terminalOutcome(root,a);
    if (outcome) {
      if (!("resume" in input) && outcome !== "completed") throw Error("approval-consumed");
      return {a,terminal:true};
    }
    const dir = runPath(root,a.run);
    if (a.phase === "starting") {
      if (await verifyOwner(root,a)) return {a,terminal:false};
      const ack = await getAck(dir), pid = await managerPid(root,a);
      if (pid !== null) {
        if (ack && ack.launch === a.launch && (ack.run !== a.run || ack.pid !== pid || ownerBirth(pid,lockEnv) !== ack.birth)) throw Error("owner-unverified");
        return {a,terminal:false};
      }
      await retireExitedOwner(root,a);
      a = {...a,phase:"reserved"};
      await writePrivateJson(join(base,"active.json"),a);
    }
    await prepare(root,a);
    a = {...a,phase:"starting",launch:randomUUID()}; await writePrivateJson(join(base,"active.json"),a);
    await manager(root,a,["bootstrap",`gui/${process.getuid!()}`,join(dir,"owner.plist")]);
    return {a,terminal:false};
  },lockOptions(lockEnv,600000));
  if (!current.terminal) await awaitOwner(root,current.a);
  const pin = await verifyOperator(runPath(root,current.a.run));
  return {run:current.a.run,cli:command(pin.node,cliPath(root,current.a.run),current.a.run)};
}
export async function ownDeploy(root:string,run:string,drive:(dir:string)=>Promise<void>):Promise<void> {
  await bindOwner(root,run);
  const base = join(root,"roam","deploy"), dir = runPath(root,run);
  const initial = await readActive(root);
  if (!initial || initial.run !== run || initial.phase !== "starting") throw Error("owner-binding-invalid");
  const env = deployEnv(siteFor(root,initial));
  for (const key of Object.keys(process.env)) if (!Object.hasOwn(env,key)) delete process.env[key];
  for (const [key,value] of Object.entries(env)) if (value !== undefined) process.env[key] = value;
  await withProcessLock(base,"owner",async () => {
    await bindOwner(root,run);
    const a = await readActive(root);
    if (!a || a.run !== run || a.phase !== "starting") throw Error("owner-binding-invalid");
    if(await blockedTrial(root,run,a.input.approval)) return;
    const pin = await verifyOperator(dir);
    if (await realpath(process.execPath) !== pin.node) throw Error("node-changed");
    const birth = ownerBirth(process.pid,env);
    if (!birth || await managerPid(root,a) !== process.pid) throw Error("owner-unverified");
    try {
      const route = await coreAt(root,siteFor(root,a),a.route.socket);
      if (route.coreId !== a.route.coreId) throw Error("route-unavailable");
    } catch {
      await writePrivateJson(join(dir,"route-hold.json"),{version:1,run,launch:a.launch!,reason:"route-unavailable"} satisfies RouteHold);
      await logOwner(dir,"route held\n");
      return;
    }
    if(a.spentSha256)await ownerSpend(root,a);
    await logOwner(dir,"owner started\n");
    await writePrivateJson(join(dir,"owner.json"),{version:1,run,launch:a.launch!,pid:process.pid,birth} satisfies Ack);
    try { await drive(dir); await logOwner(dir,"owner finished\n"); }
    catch (error) {await logOwner(dir,error instanceof Error && (brokerHold(error.message)||serviceHold(error.message))?`owner stopped: ${error.message}\n`:"owner stopped\n"); throw error;}
  },lockOptions(env,600000));
}
