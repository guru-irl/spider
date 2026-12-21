import { isSessionId } from "./session-id";
import { beforeLoaderFence, inertNotice } from "./deploy-legacy-shim";
import {parseActionSpec} from "./deploy-ledger-grant";
import { effectDigest } from "./fleet-evidence";
import { createHash } from "node:crypto";
import { accessSync, closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync, realpathSync, statfsSync, statSync } from "node:fs";
import { userInfo } from "node:os";
import { delimiter, dirname, isAbsolute, join, posix, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { SCHEMA_VERSION } from "@spider/db-core";
import type { MachineId } from "@spider/db-core/roam/types";
import type { Peer } from "./contracts";
import { workerFor, workerPins, presenceBuild, isReleaseBuild, type FleetRun, type FleetSpec, type Home } from "./fleet-record";
import { privateBytes, privateDirectory, publishEvidence } from "./fleet-observe";
import type { PreconditionSource, Preconditions, SitePreconditions } from "./fleet-step";
import { actionId, artifactPath, canonicalJson, encodeRequest, parseReceipt, parseRequest, strictFleetJson, type Artifact, type Check, type Job, type Provider, type Request, type Roster, type Site, type Stage } from "./deploy-wire";
import { journalStep, readInputs } from "./deploy-action";
import { deployEnv, readRoute } from "./deploy-owner";
import type { Approval, Release } from "./deploy-release";
import { openDeployRoute, type DeployRoute } from "./deploy-route";
import { ddFlags, ddHelp, syncVersion } from "./transport";
import { gunzipSync } from "node:zlib";
import { readBounded } from "../../../scripts/release/deploy-manifest.mjs";
import { readPlatforms, stageInput, stageProvider, stage, type Stage as PreparedStage, type StageTarget, type PlatformIndex } from "./deploy-stage";
import { captureRoster } from "./deploy-roster";
import { capturePriorTree, verifyPriorTree } from "./deploy-prior-tree";
import { parsePauseInputs, type PauseBindings } from "./deploy-pause";
import { restarters, inhibited, type InhibitionJournal, type PinnedCoreRoute } from "./deploy-inhibit";
import { createDeployManagerPorts, createManagerJobs } from "./maintenance-jobs";
import { supervisorServiceDefinition } from "./relocate/service-install";
import { hubServiceDefinition, hubServiceLabel, legacyHubServiceDefinition } from "./launchd";
import { readMovePolicy } from "./relocate/move-policy";
import { readPendingMoves } from "./pending-moves";
import { openDiagnosticSnapshot } from "./diagnostic-snapshot";
import { loadHerdrConfig } from "./host-config";
import { readLocalRoamIdentity } from "./local-identity";
import { probeTransfer, type ProbeFileRoute } from "./preflight-transfer";
import { probeLaunch, type LaunchInput, type LaunchCheck } from "./preflight-launch";
import { runPreflight, readPreflight, type Binding, type PreflightPorts } from "./preflight";

const hash = (bytes:Buffer|string) => createHash("sha256").update(bytes).digest("hex");
const digest = (s:unknown):s is string => typeof s === "string" && /^[0-9a-f]{64}$/.test(s);
const uint = (n:number) => Number.isSafeInteger(n) && n >= 0;
const MB = 1024 * 1024;
function requireProof(ok:unknown,reason="evidence-conflict"):asserts ok { if (!ok) throw Error(reason); }

/** Use this before opening the run, not an archive digest or a hash of the live CLI. */
export async function approvedWorkers(run:string,release:Release,approval:Approval,tgz:string,platforms:ReadonlyMap<MachineId,string>):Promise<Pick<FleetSpec,"workers"|"bootstrap">> {
  const index = await readPlatforms(tgz), machines = [approval.hub,...approval.peers.map(p=>p.uuid)];
  requireProof(approval.archiveSha256 === release.archiveSha256 && approval.manifestSha256 === index.manifestSha256 &&
    machines.length === platforms.size && new Set(machines).size === machines.length);
  const byPlatform = new Map<string,string>();
  const workers = Object.fromEntries(machines.map(machine=>{
    const id = platforms.get(machine);
    requireProof(id && id.startsWith(machine === approval.hub ? "darwin-" : "linux-"),"dependency-unavailable");
    const sha = byPlatform.get(id) ?? stageInput(release,index,tgz,id,approval.platformsSha256).sha256;
    byPlatform.set(id,sha);
    return [machine,sha];
  }));
  return workerPins(run,workers);
}

export async function checkBoxTools(route:DeployRoute,peer:Peer):Promise<void> {
  const sync = await route.runShort(peer,syncVersion);
  const match = /^sync \(GNU coreutils\) (\d+)\.(\d+)(?:\.\d+)?(?:\n|$)/.exec(sync.stdout.toString());
  requireProof(!sync.hcError && sync.exit === 0 && sync.signal === null && match &&
    (+match[1] > 8 || +match[1] === 8 && +match[2] >= 24),"sync-unavailable");
  const help = await route.runShort(peer,ddHelp);
  requireProof(!help.hcError && help.exit === 0 && help.signal === null && /^\s+excl\s/m.test(help.stdout.toString()),"dd-unavailable");
  const dd = await route.runShort(peer,ddFlags);
  requireProof(!dd.hcError && dd.exit === 0 && dd.signal === null && !dd.stdout.length,"dd-unavailable");
}

type Volume = {device:string;free:number;bytes:number;floor:number};
export function checkSpace(volumes:readonly Volume[]):void {
  const grouped = new Map<string,Volume>();
  requireProof(volumes.length,"space-unavailable");
  for (const v of volumes) {
    requireProof(v.device && [v.free,v.bytes,v.floor].every(uint) && v.floor > 0,"space-unavailable");
    const prior = grouped.get(v.device);
    const total = prior ? {device:v.device,free:Math.min(v.free,prior.free),bytes:v.bytes+prior.bytes,floor:Math.max(v.floor,prior.floor)} : v;
    requireProof(uint(total.bytes) && total.free-total.bytes >= total.floor,"space-unavailable");
    grouped.set(v.device,total);
  }
}

export function serviceNode(path:string,node:string):void {
  for (const dir of path.split(delimiter)) {
    requireProof(isAbsolute(dir),"node-unavailable");
    const candidate = join(dir,"node");
    try { accessSync(candidate,constants.X_OK); if (!statSync(candidate).isFile()) continue; }
    catch { continue; }
    requireProof(realpathSync(candidate) === node,"node-unavailable");
    return;
  }
  throw Error("node-unavailable");
}

type Compatibility = {schema:number;activeBuild:string;activeSha256:string;pendingMoves:number;abi:string;pi:string;markerAware:boolean;successor:boolean};
export function checkCompatibility(actual:Compatibility,wanted:{schema:number;build:string;cliSha256:string;abi:string;pi:string;compatibility:PlatformIndex["compatibility"]}):void {
  requireProof(actual.pendingMoves === 0,"pending-move");
  requireProof(actual.schema === wanted.schema && actual.abi === wanted.abi && actual.pi === wanted.pi && actual.markerAware === true && actual.successor === false,"incompatible");
  const pair = (hub:string,box:string,hubCliSha256:string,boxCliSha256:string) => wanted.compatibility.some(p=>
    p.hub === hub && p.box === box && p.hubCliSha256 === hubCliSha256 && p.boxCliSha256 === boxCliSha256 && p.result === "pass");
  requireProof(isReleaseBuild(actual.activeBuild) && isReleaseBuild(wanted.build) &&
    pair(actual.activeBuild,wanted.build,actual.activeSha256,wanted.cliSha256) &&
    pair(wanted.build,actual.activeBuild,wanted.cliSha256,actual.activeSha256),"build-incompatible");
}

async function jobs(site:Site) { return createManagerJobs(createDeployManagerPorts(site)).observeJobs(site.root); }
export async function requireInactiveSupervisor(site:Site,read:(site:Site)=>Promise<Job[]> = jobs):Promise<void> {
  requireProof(site.role === "box");
  const rows = await read(site);
  requireProof(rows.length && rows.every(j=>(j.mode === "supervisor" || j.mode === "supervisor-v0") &&
    j.active === false && j.pid === null && j.birth === null),"job-drift");
}

/** The install job calls this at the last boundary before switching the pointer. */
export async function beforePublish(site:Site,prior:Artifact,from:Stage["manifest"]["from"],journal:InhibitionJournal,route:PinnedCoreRoute,at:Stage["manifest"]["from"]):Promise<void> {
  const check = await inhibited(site,prior,from,journal,route,at,"compatible");
  requireProof(check.ok && check.strictness === "compatible","job-drift");
  if (site.role === "box") await requireInactiveSupervisor(site);
}

/** Private, freshly observed site facts. Stage times measure the probe, not delivery of its reply. */
export type SiteReadiness = {
  machine:MachineId;specSha256:string;workerSha256:string;settingsSha256:string;authoritySha256:string;scopeSha256:string;
  at:number;revision:number;stage:{at:number;expiresAt:number;digest:string}|null;homes:readonly Home[];busy:Roster["busy"];
  compatible:boolean;reason?:"node-unavailable";reserved:boolean;
} & ({loaderCapability:string} | {inhibited:boolean;routerHandoff:boolean;reloadDrain:boolean});
const check = (pass:boolean,reason:string):Check => pass === true ? {ok:true} : {ok:false,reason};
export async function collectPreconditions(run:FleetRun,now:number,read:(machine:MachineId)=>Promise<SiteReadiness|undefined>):Promise<Preconditions> {
  const {spec,targets} = run, homes:Home[] = [], sites = new Map<MachineId,SitePreconditions>();
  const initial = !targets.some(t=>t.history.some(e=>e.intent.step === "pause" && e.result?.kind === "success"));
  const rows = await Promise.all(spec.machines.map(async machine=>{
    try { return await read(machine); } catch { return undefined; }
  }));
  let expiresAt = Number.MAX_SAFE_INTEGER;
  let ready = true, reserved = true, authorized = true, refusal = "incompatible";
  for (const [i,machine] of spec.machines.entries()) {
    const row = rows[i], target = targets.find(t=>t.target === machine);
    const stage = target?.history.find(e=>e.intent.step === "stage" && e.result?.kind === "success");
    const pending = target?.history.at(-1);
    const beforePause = target?.next === "pause" || pending?.intent.step === "pause" && !pending.result;
    const needsStage = initial && !!stage || beforePause;
    const expectedHomes = spec.homes.filter(h=>h.machine === machine);
    if (!target || !row || row.machine !== machine || row.specSha256 !== run.specSha256 || row.revision !== run.revision ||
        row.workerSha256 !== workerFor(run,machine) || row.settingsSha256 !== spec.settings[machine] || row.scopeSha256 !== spec.scopeSha256 ||
        !uint(row.at) || row.at > now || now-row.at > 120000 || row.at < (target.history.at(-1)?.resultAt ?? spec.readyAt) ||
        !Array.isArray(row.homes) || row.homes.some(h=>!h || h.machine !== machine) ||
        (initial || beforePause) && (row.homes.length !== expectedHomes.length || expectedHomes.some(h=>!row.homes.some(current=>isDeepStrictEqual(current,h)))) ||
        !Array.isArray(row.busy) || row.busy.some(b=>!b || !uint(b.ageMs) || !["turn","child","write"].includes(b.kind) || !isSessionId(b.session)) ||
        "loaderCapability" in row && !beforeLoaderFence(spec,target,row.loaderCapability) ||
        row.compatible !== true || row.reserved !== true || row.authoritySha256 !== spec.authoritySha256 ||
        needsStage && (!row.stage || !stage || stage.result?.kind !== "success" || row.stage.digest !== stage.result.digest ||
          !uint(row.stage.at) || row.stage.at < stage.intentAt || row.stage.at > row.at || now-row.stage.at > 120000 ||
          !uint(row.stage.expiresAt) || row.stage.expiresAt <= now || row.stage.expiresAt-row.stage.at > 120000)) {
      if (initial) {
        ready = false;
        if (row?.reason === "node-unavailable" && row.machine === machine && row.specSha256 === run.specSha256 && row.revision === run.revision) refusal = row.reason;
        if (row && row.reserved !== true) reserved = false;
        if (row && row.authoritySha256 !== spec.authoritySha256) authorized = false;
      }
      continue;
    }
    homes.push(...row.homes);
    const expiry = Math.min(row.at+120001,needsStage && row.stage ? row.stage.expiresAt : Number.MAX_SAFE_INTEGER);
    if (initial) expiresAt = Math.min(expiresAt,expiry);
    if ("loaderCapability" in row) sites.set(machine,{at:row.at,expiresAt:expiry,loaderCapability:row.loaderCapability});
    else sites.set(machine,{at:row.at,expiresAt:expiry,inhibition:check(row.inhibited,"unavailable"),routerHandoff:check(row.routerHandoff,"busy"),reloadDrain:check(row.reloadDrain,"busy")});
  }
  if (initial && !ready) sites.clear();
  return {expiresAt,census:{homes},sites,reservation:check(reserved,"reservation-lost"),authority:check(authorized,"not-authorized"),compatibility:check(ready,refusal)};
}

export function recordReadiness(run:FleetRun,row:SiteReadiness):void {
  requireProof(run.spec.machines.includes(row.machine) && row.specSha256 === run.specSha256 && row.revision === run.revision && uint(row.at));
  const dir = join(run.directory,"checks",`${run.revision}`,row.machine);
  for (const path of [dirname(dirname(dir)),dirname(dir),dir]) privateDirectory(path);
  publishEvidence(join(dir,`${row.at}.json`),Buffer.from(canonicalJson(row)));
}
function latestReadiness(run:FleetRun,machine:MachineId) {
  const dir = join(run.directory,"checks",`${run.revision}`,machine);
  const named = lstatSync(dir,{throwIfNoEntry:false});
  if (!named) return undefined;
  requireProof(named.isDirectory() && named.uid === process.getuid?.() && (named.mode & 0o7777) === 0o700 && realpathSync(dir) === dir);
  const names = readdirSync(dir);
  if (!names.length) return undefined;
  requireProof(names.every(name=>/^\d+\.json$/.test(name)));
  const latest = names.sort((a,b)=>parseInt(b)-parseInt(a))[0];
  const bytes = privateBytes(join(dir,latest),MB), row = strictFleetJson(bytes) as SiteReadiness;
  requireProof(`${row.at}.json` === latest && bytes.equals(Buffer.from(canonicalJson(row))) &&
    row.specSha256 === run.specSha256 && row.machine === machine && row.revision === run.revision);
  return row;
}
export const preconditions:PreconditionSource = (run,now)=>collectPreconditions(run,now,async machine=>latestReadiness(run,machine));

/** Only the driver can journal a new attempt. Never revive an expired observation by editing its time. */
export function refreshingPreconditions(observe:(run:FleetRun,machine:MachineId,previous?:SiteReadiness)=>Promise<SiteReadiness>,clock:()=>number=Date.now):PreconditionSource {
  return async (run,now)=>{
    const rows = new Map<MachineId,SiteReadiness>();
    await Promise.allSettled(run.targets.map(async target=>{
      const machine = target.target, prior = latestReadiness(run,machine), last = target.history.at(-1);
      const beforePause = !target.history.some(e=>e.intent.step === "pause" && e.result?.kind === "success");
      const staged = target.history.some(e=>e.intent.step === "stage" && e.result?.kind === "success");
      const expired = beforePause && staged && (!prior?.stage || now >= prior.stage.expiresAt || now-prior.stage.at > 120000);
      if (!prior || now-prior.at > 120000 || expired || prior.at < (last?.resultAt ?? last?.intentAt ?? run.spec.readyAt)) {
        const fresh = await observe(run,machine,prior);
        requireProof(fresh.machine === machine && fresh.at >= now && (!prior || fresh.at > prior.at));
        if (expired) requireProof(fresh.stage && fresh.stage.at >= now);
        recordReadiness(run,fresh);
        rows.set(machine,fresh);
      } else rows.set(machine,prior);
    }));
    const end = clock();
    requireProof(uint(end) && end >= now,"clock-uncertain");
    return collectPreconditions(run,end,async machine=>rows.get(machine));
  };
}

/** Inputs are pinned by the original grant. Never accept a remote package path or command. */
export type PreflightInputs = {
  activeCli:string; archivePath:string; activeSha256:string; pi:string; loader:string; loaderSha256:string;
  route:PinnedCoreRoute; peerCores:Record<MachineId,string>; policySha256:string; configSha256:string;
  roster:Record<MachineId,string>; compatibility:PlatformIndex["compatibility"]; successor:boolean;
};
function exact(value:unknown,keys:string):boolean {
  return !!value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).sort().join() === keys;
}
const absolute = (path:unknown):path is string => typeof path === "string" && isAbsolute(path) && resolve(path) === path && !/[\x00-\x1f\x7f]/.test(path);
const core = (id:unknown) => typeof id === "string" && /^[a-z0-9][a-z0-9.:_-]{0,255}$/i.test(id);
export function parsePreflightInputs(value:unknown):PreflightInputs {
  requireProof(exact(value,"activeCli,activeSha256,archivePath,compatibility,configSha256,loader,loaderSha256,peerCores,pi,policySha256,roster,route,successor"));
  const v = value as PreflightInputs;
  requireProof(exact(v.route,"coreId,socket") && core(v.route.coreId) && [v.route.socket,v.activeCli,v.loader,v.archivePath].every(absolute) &&
    [v.activeSha256,v.loaderSha256,v.configSha256,v.policySha256].every(digest) && typeof v.pi === "string" && /^\d+\.\d+\.\d+$/.test(v.pi) &&
    v.successor === false && v.roster && typeof v.roster === "object" && !Array.isArray(v.roster) && Object.values(v.roster).every(digest) &&
    v.peerCores && typeof v.peerCores === "object" && !Array.isArray(v.peerCores) && Object.values(v.peerCores).every(core) &&
    Array.isArray(v.compatibility) && v.compatibility.length <= 128 && v.compatibility.every(pair=>
      exact(pair,"box,boxCliSha256,hub,hubCliSha256,result") && isReleaseBuild(pair.box) && isReleaseBuild(pair.hub) &&
      digest(pair.hubCliSha256) && digest(pair.boxCliSha256) && pair.result === "pass"));
  return v;
}

// Only project fields consumed by launch. The stage provider owns the manifest codec.
type Manifest = {archiveSha256:string;releaseSha256:string;platform:PlatformIndex["platforms"][number];files:NonNullable<LaunchInput["expectedDeps"]>};
function context(site:Site,q:Request) {
  requireProof(q.target === site.machine && (q.step === "preflight" || q.step === "stage") && q.input.name === "spec.json");
  const bytes = privateBytes(artifactPath(site,q.run,q.action,"in","spec.json"),MB);
  requireProof(hash(bytes) === q.specSha256 && q.input.sha256 === q.specSha256 && bytes.length === q.input.bytes);
  const spec = parseActionSpec(bytes,q), machine = site.machine;
  requireProof(spec.run === q.run && workerFor({spec},machine) === q.workerSha256 && (site.role === "hub") === (machine === spec.hub));
  const from = spec.bootstrap[machine];
  requireProof(from.run === q.run && from.slot === "in" && from.action === actionId(q.run,machine,"stage",q.workerSha256,0) && from.action !== q.action);
  const manifest = privateBytes(artifactPath(site,from.run,from.action,from.slot,"tree.json"),4*MB);
  requireProof(hash(manifest) === q.workerSha256);
  const tree = strictFleetJson(manifest) as Manifest;
  const inputs = readInputs(site,q,parsePreflightInputs);
  requireProof(tree.archiveSha256 === spec.archiveSha256 && tree.releaseSha256 === spec.releaseSha256 &&
    tree.platform.os === (site.role === "hub" ? "darwin" : "linux") &&
    exact(inputs.roster,[...spec.machines].sort().join()) && hash(canonicalJson(inputs.roster)) === spec.rosterSha256);
  const config = readLocalRoamIdentity(site.root);
  const peers = spec.machines.filter(m=>m !== spec.hub).sort();
  requireProof(config.enabled && config.machineId === machine && config.role === site.role && config.hubMachineId === spec.hub &&
    hash(canonicalJson(config)) === inputs.configSha256 && exact(inputs.peerCores,peers.join()) &&
    isDeepStrictEqual(config.peers.map(p=>p.machineId).sort(),site.role === "hub" ? peers : []) &&
    (site.role === "hub" || inputs.peerCores[machine] === inputs.route.coreId),"not-authorized");
  const stageDir = join(site.root,"roam/deploy/staged",tree.archiveSha256,"package");
  if (site.role === "hub") {
    const location = artifactPath(site,from.run,from.action,"in","location.json");
    if (lstatSync(location,{throwIfNoEntry:false})) {
      const pin = strictFleetJson(privateBytes(location,8192)) as {packageDir:string};
      requireProof(exact(pin,"packageDir") && pin.packageDir === stageDir);
    }
  }
  requireProof(site.role === "hub" || inputs.archivePath === join(dirname(stageDir),"package.tgz"));
  const bootstrap:Request = {...q,action:from.action,ordinal:0,step:"stage",verb:"stage",inputsSha256:null,
    input:{name:"tree.json",sha256:q.workerSha256,bytes:manifest.length}};
  return {spec,inputs,config,tree,stageDir,bootstrap};
}
type Context = ReturnType<typeof context>;

// Installed files need not be private evidence files. They may be root-owned, but never writable by others.
function installed(file:string,maximum:number):Buffer {
  requireProof(absolute(file) && realpathSync(file) === file);
  const fd = openSync(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd,{bigint:true});
    requireProof(before.isFile() && before.nlink === 1n && (before.mode & 0o022n) === 0n && before.size <= BigInt(maximum) &&
      (before.uid === 0n || Number(before.uid) === process.getuid?.()));
    const bytes = readFileSync(fd), after = fstatSync(fd,{bigint:true}), named = lstatSync(file,{bigint:true});
    requireProof(bytes.length === Number(before.size) && before.ctimeNs === after.ctimeNs && before.mtimeNs === after.mtimeNs &&
      after.ino === named.ino && after.dev === named.dev && after.ctimeNs === named.ctimeNs && realpathSync(file) === file);
    return bytes;
  } finally { closeSync(fd); }
}
export function piPackage(executable:string):{root:string;version:string;entry:string} {
  requireProof(absolute(executable),"pi-unavailable");
  accessSync(executable,constants.X_OK);
  const path = realpathSync(executable);
  installed(path,64*MB);
  for (let dir = dirname(path), i=0;i<5;i++,dir=dirname(dir)) {
    const file = join(dir,"package.json");
    if (!lstatSync(file,{throwIfNoEntry:false})) continue;
    const pkg = strictFleetJson(installed(file,MB)) as {name:string;version:string;bin:{pi:string}};
    requireProof([posix.join("@earendil-works","pi-coding-agent"),posix.join("@mariozechner","pi-coding-agent")].includes(pkg.name) &&
      resolve(dir,pkg.bin.pi) === path,"pi-unavailable");
    return {root:dir,version:pkg.version,entry:path};
  }
  throw Error("pi-unavailable");
}
function serviceEnvironment(site:Site,directory:string,job:Job) {
  const v0 = job.mode.endsWith("-v0");
  const definition = site.role === "box" ? supervisorServiceDefinition(directory,site.root,v0) :
    job.label === hubServiceLabel(site.root,v0 ? "v0" : undefined) ? hubServiceDefinition(site.root,directory,v0 ? "v0" : undefined) : legacyHubServiceDefinition(site.root,directory);
  requireProof(definition && hash(definition.text) === job.definitionSha256,"job-drift");
  const read = (name:"PATH"|"SPIDER_ROAM_PI") => {
    const pattern = site.role === "box" ? new RegExp(`^Environment="${name}=([^"\\\\]+)"$`,"gm") :
      new RegExp(`<key>${name}</key>\\s*<string>([^<]+)</string>`,"g");
    const values = [...definition.text.matchAll(pattern)];
    requireProof(values.length === 1,name === "PATH" ? "node-unavailable" : "pi-unavailable");
    return site.role === "box" ? values[0][1].replaceAll("%%","%") : values[0][1].replaceAll("&lt;","<").replaceAll("&gt;",">").replaceAll("&quot;",'"').replaceAll("&apos;","'").replaceAll("&amp;","&");
  };
  return {path:job.active ? job.path : read("PATH"),pi:read("SPIDER_ROAM_PI")};
}
/** Derive the Pi entry from the exact service definitions enrolled in the snapshot. */
export function servicePi(site:Site,jobs:readonly Job[],pin:string):string {
  const {directory}=createDeployManagerPorts(site);
  const entries=jobs.map(job=>{
    const pkg=piPackage(serviceEnvironment(site,directory,job).pi);
    requireProof(pkg.version===pin,'pi-unavailable');
    return pkg.entry;
  });
  requireProof(new Set(entries).size===1,'pi-unavailable');
  return entries[0];
}
async function serviceJobs(site:Site,pin:string):Promise<Job[]> {
  const manager = createDeployManagerPorts(site), rows = await createManagerJobs(manager).observeJobs(site.root);
  requireProof(rows.length,"job-unverified");
  return rows.map(job=>{
    const {path,pi} = serviceEnvironment(site,manager.directory,job);
    serviceNode(path,job.node);
    requireProof(job.node === process.execPath,"node-unavailable");
    requireProof(piPackage(pi).version === pin,"pi-unavailable");
    return {...job,path};
  }).sort((a,b)=>a.mode.localeCompare(b.mode) || a.label.localeCompare(b.label));
}
function launchInputs(site:Site,c:Context,path:string):LaunchInput {
  const {inputs,tree,stageDir} = c, {platform,files} = tree;
  return {role:site.role,node:process.execPath,path,activeCli:inputs.activeCli,stageDir,depsRoot:join(stageDir,"node_modules"),
    archivePath:inputs.archivePath,archiveSha256:tree.archiveSha256,
    deployPin:{nodeSha256:platform.nodeSha256,nodeVersion:platform.node,abi:platform.abi,activeSha256:inputs.activeSha256},
    expectedFiles:files.filter(row=>!row.path.startsWith("node_modules/")),
    expectedDeps:files.filter(row=>row.path.startsWith("node_modules/")).map(row=>({...row,path:row.path.slice(13)}))};
}

/** Settle even operations whose client-side deadline expired before their reply. */
async function reserveProbe(route:DeployRoute,peer:Peer) {
  const raw = await route.probe(), pending:Promise<unknown>[] = [];
  const track = <T>(result:Promise<T>)=>{ pending.push(result); return result; };
  const probe:ProbeFileRoute = {resolve:()=>track(raw.resolve()),put:(file,data)=>track(raw.put(file,data)),
    read:(file,limit)=>track(raw.read(file,limit)),remove:file=>track(raw.remove(file))};
  return {route:probe,scratchRoot:join(peer.globalRoot,"roam/preflight"),async settle(){
    const results = await Promise.allSettled(pending);
    requireProof(results.every(r=>r.status === "fulfilled"),"cleanup-unproved");
  }};
}
function portsFor(site:Site,q:Request,c:Context):PreflightPorts {
  const {inputs,config,spec} = c, routes = new Map<ProbeFileRoute,DeployRoute>();
  const env = deployEnv(site);
  return {
    root:site.root,now:Date.now,
    async window(run,sha){
      requireProof(run === q.nonce && sha === spec.archiveSha256);
      const observedAt = Date.now();
      return {observedAt,expiresAt:observedAt+120000,releaseSha256:spec.releaseSha256};
    },
    async launchInputs(path,sha,role){
      requireProof(path === inputs.archivePath && sha === spec.archiveSha256 && role === site.role && env.PATH);
      const [service] = await serviceJobs(site,inputs.pi);
      return {service:launchInputs(site,c,service.path),detached:launchInputs(site,c,env.PATH)};
    },
    observeJobs:()=>serviceJobs(site,inputs.pi),launch:probeLaunch,transfer:probeTransfer,
    async reserve(peer,slot){
      requireProof(site.role === "hub" && slot.run === q.nonce && peer.machineId === slot.machine &&
        config.peers.some(p=>isDeepStrictEqual(p,peer)) && isDeepStrictEqual(inputs.route,await readRoute(site.root,q.run)));
      const route = await peerRoute(site,q,c,peer);
      await checkBoxTools(route,peer);
      const reserved = await reserveProbe(route,peer);
      routes.set(reserved.route,route);
      return reserved;
    },
    async confirmAbsent(probe,path){ return check(await routes.get(probe)?.confirmProbeAbsent(path) === true,"cleanup-unproved"); }
  };
}
export function preflightPorts(site:Site,q:Request):PreflightPorts {
  requireProof(q.role === "act" && q.step === "stage");
  return portsFor(site,q,context(site,q));
}


function settings(site:Site) { return hash(privateBytes(join(site.agentDir,"settings.json"),4*MB)); }
function volume(path:string,bytes:number,floor:number):Volume {
  const stat = statfsSync(path);
  return {device:String(statSync(path).dev),free:stat.bavail*stat.bsize,bytes,floor};
}
function liveBuild(c:Context) {
  const {inputs} = c, pkg = dirname(dirname(dirname(inputs.activeCli)));
  requireProof(inputs.activeCli === join(pkg,"dist/roam/cli.mjs") && hash(installed(inputs.activeCli,128*MB)) === inputs.activeSha256,"build-mismatch");
  const header = installed(join(pkg,"dist/extension.js"),256*MB).subarray(0,16384).toString();
  const markers = [...header.matchAll(/^\/\/ (SPIDER_BUILD_ID=[^\r\n]+)$/gm)];
  const commits = [...header.matchAll(/^\/\/ (SPIDER_BUILD_COMMIT=[^\r\n]+)$/gm)];
  requireProof(markers.length === 1 && commits.length === 1 && installed(join(pkg,"dist/extension.js.ready"),4096).toString().trim() === markers[0][1],"build-mismatch");
  return `${markers[0][1]}\n${commits[0][1]}`;
}
function checkLive(site:Site,c:Context) {
  const {inputs,spec,tree,config} = c, activeBuild = liveBuild(c);
  const policy = readMovePolicy(site.root,userInfo().homedir);
  requireProof(policy.sha256 === inputs.policySha256 && settings(site) === spec.settings[site.machine],"settings-mismatch");
  const size = tree.files.reduce((n,row)=>n+row.size,0), floor = policy.policy.freeBytesFloor;
  requireProof(uint(size) && size <= config.limits.stagingBytes,"space-unavailable");
  checkSpace([volume(dirname(c.stageDir),size,floor),volume(dirname(dirname(dirname(inputs.activeCli))),size,floor)]);
  const file = join(site.root,"spider.db"), before = lstatSync(file), db = openDiagnosticSnapshot(file);
  requireProof(db,"schema-unavailable");
  let schema:number;
  try { schema = Number(db.pragma("user_version")); } finally { db.close(); }
  const cli = tree.files.find(row=>row.path === "dist/roam/cli.mjs");
  requireProof(cli && schema === SCHEMA_VERSION && process.versions.node === tree.platform.node && process.arch === tree.platform.arch && process.platform === tree.platform.os,"incompatible");
  checkCompatibility({schema,activeBuild,activeSha256:inputs.activeSha256,pendingMoves:readPendingMoves(file)?.length ?? -1,
    abi:process.versions.modules,pi:inputs.pi,markerAware:hash(installed(inputs.loader,MB)) === inputs.loaderSha256,successor:inputs.successor},
    {schema:spec.schema,build:spec.build.join("\n"),cliSha256:cli.sha256,abi:tree.platform.abi,pi:inputs.pi,compatibility:inputs.compatibility});
  const after = lstatSync(file);
  requireProof(before.ino === after.ino && before.dev === after.dev,"schema-unavailable");
  return activeBuild;
}
function artifact(site:Site,q:Request,name:string,bytes:Buffer):Artifact {
  const slot = q.role === "act" ? "act" : `observe-${q.nonce.replaceAll("-","")}`;
  publishEvidence(artifactPath(site,q.run,q.action,slot,name),bytes);
  return {name,sha256:hash(bytes),bytes:bytes.length};
}
export function sessionDigest(sessions:Roster["sessions"]):string {
  return hash(canonicalJson([...sessions].sort((a,b)=>a.home.sessionId.localeCompare(b.home.sessionId))));
}
async function inspectSite(site:Site,q:Request,c:Context) {
  const {spec,inputs} = c;
  // Diagnose the service PATH before consulting inventory or attempting any transfer.
  const observed = await serviceJobs(site,inputs.pi);
  const env = deployEnv(site);
  serviceNode(env.PATH ?? "",process.execPath);
  const active = checkLive(site,c);
  const at = {run:q.run,action:q.action,slot:q.role === "act" ? "act" : `observe-${q.nonce.replaceAll("-","")}`};
  const {strictness,...external} = await restarters(site,inputs.route,at,"compatible");
  requireProof(strictness === "compatible");
  const controller = site.role === "hub" ? spec.homes.find(h=>h.role === "controller")?.sessionId ?? null : null;
  const roster = await captureRoster(site,external,at,at,controller,"compatible");
  const homes = spec.homes.filter(h=>h.machine === site.machine);
  requireProof(roster.strictness === "compatible" && sessionDigest(roster.sessions) === inputs.roster[site.machine] &&
    roster.sessions.length === homes.length && roster.sessions.every(s=>s.home.build === presenceBuild(active) && homes.some(h=>isDeepStrictEqual(s.home,h))),"owner-drift");
  requireProof(isDeepStrictEqual(observed,await serviceJobs(site,inputs.pi)),"job-drift");
  const savedRoster = artifact(site,q,"roster.json",Buffer.from(canonicalJson(roster)));
  if (site.role === "hub") {
    requireProof(isDeepStrictEqual(inputs.route,await readRoute(site.root,q.run)));
    await Promise.all(c.config.peers.map(async peer=>checkBoxTools(await peerRoute(site,q,c,peer),peer)));
  }
  return [external,roster.writers,savedRoster];
}
function peerRoute(site:Site,q:Request,c:Context,peer:Peer) {
  const {config,inputs} = c;
  const options = {binary:loadHerdrConfig(site.root).core.binary,env:deployEnv(site),enrolled:config.peers,policy:config};
  return openDeployRoute(options,peer,
    {local:inputs.route.coreId,remote:inputs.peerCores[peer.machineId]},{root:site.root,run:q.run,probeRun:q.nonce});
}

/** Bind every launch to the complete package inventory and both locked native modules. */
function verifiedLaunch(input:LaunchInput,native:PlatformIndex["platforms"][number]["native"],evidence:readonly LaunchCheck[],count:number):boolean {
  if (!input.deployPin || !input.expectedFiles || !input.expectedDeps || native.length !== 2 || evidence.length !== count || count < 2) return false;
  const files = input.expectedFiles.map(({path,sha256})=>({path,sha256}));
  const dependencies = new Map(input.expectedDeps.map(row=>[row.path,row]));
  return evidence.every(result=>{
    if (!result.ok || !isDeepStrictEqual(result.files,files) || !Array.isArray(result.deps) || !isDeepStrictEqual(result,evidence[0])) return false;
    const loaded = new Map(result.deps.map(row=>[row.path,row]));
    return loaded.size === result.deps.length && result.deps.every(row=>{
      const pin = dependencies.get(row.path);
      return pin && pin.sha256 === row.sha256 && pin.size === row.size;
    }) && native.every(pin=>{
      const row = loaded.get(pin.path.slice(13));
      return pin.path.startsWith("node_modules/") && row?.version === pin.version && row.sha256 === pin.sha256 && row.size === pin.size;
    });
  });
}

/** Probe the sealed data-only copy under both launch paths. The caller
 * checks the installed executable tree against this same manifest on both
 * sides of the probe. Never load native modules from a partially moved tree. */
export async function installedLaunch(site:Site,stage:Stage,stageDir:string,root:string,pi:string,detachedPath:string):Promise<boolean>{
  const {artifact,from}=stage.manifest;
  const bytes=privateBytes(artifactPath(site,from.run,from.action,from.slot,artifact.name),4*MB);
  requireProof(bytes.length===artifact.bytes && hash(bytes)===stage.workerSha256 && artifact.sha256===stage.workerSha256);
  const {platform,files,archiveSha256}=strictFleetJson(bytes) as Manifest;
  requireProof(archiveSha256===stage.archiveSha256 && platform.nodeSha256===stage.node.sha256 && platform.os===process.platform);
  const activeCli=join(root,'dist/roam/cli.mjs'),activeSha256=files.find(row=>row.path==='dist/roam/cli.mjs')?.sha256;
  requireProof(activeSha256);
  const jobs=await serviceJobs(site,pi);
  requireProof(jobs.length===1);
  const input:LaunchInput={role:site.role,node:stage.node.path,stageDir,depsRoot:join(stageDir,'node_modules'),activeCli,archiveSha256,
    path:jobs[0].path,deployPin:{nodeSha256:platform.nodeSha256,nodeVersion:platform.node,abi:platform.abi,activeSha256},
    expectedFiles:files.filter(row=>!row.path.startsWith('node_modules/')),
    expectedDeps:files.filter(row=>row.path.startsWith('node_modules/')).map(row=>({...row,path:row.path.slice(13)}))};
  return verifiedLaunch(input,platform.native,[await probeLaunch(input),await probeLaunch({...input,path:detachedPath})],2);
}

function attempt(site:Site,q:Request) {
  if (q.role === "act") return q.nonce;
  const act = parseRequest(privateBytes(artifactPath(site,q.run,q.action,"act","request.json"),65536));
  requireProof(act.role === "act" && act.nonce !== q.nonce && isDeepStrictEqual({...act,role:"observe",nonce:q.nonce},q));
  return act.nonce;
}
async function proveLaunch(site:Site,q:Request,c:Context) {
  const run = attempt(site,q), machine = site.machine;
  const dir = join(site.root,"roam/preflight",run,machine), request = join(dir,"request.json");
  if (q.role === "act") {
    privateDirectory(dirname(dirname(dir)));
    privateDirectory(dirname(dir),true);
    privateDirectory(dir,true);
    publishEvidence(request,Buffer.from(canonicalJson({version:1,run,release:{path:c.inputs.archivePath,sha256:c.spec.archiveSha256}})));
    let reason = "unavailable";
    const code = await runPreflight(["--request",request],{out:()=>{},err:text=>{reason=JSON.parse(text).reason;}},portsFor(site,q,c));
    requireProof(code === 0,reason);
  }
  const proofPath = join(dir,"proof.json"), data = privateBytes(proofPath,256*1024);
  const {observedAt,expiresAt} = strictFleetJson(data) as Binding;
  requireProof(observedAt >= q.intentAt && expiresAt === observedAt+120000,"stale");
  const binding:Binding = {version:1,run,machine,releaseSha256:c.spec.releaseSha256,observedAt,expiresAt,
    rosterSha256:hash(JSON.stringify([machine,...c.config.peers.map(peer=>peer.machineId).sort()]))};
  const live = await serviceJobs(site,c.inputs.pi);
  const proof = await readPreflight(proofPath,binding,async (_path,_binding,probe)=>{
    const {evidence} = probe as {evidence:LaunchCheck[]};
    return verifiedLaunch(launchInputs(site,c,live[0].path),c.tree.platform.native,evidence,live.length+1);
  });
  requireProof(proof.stageSha256 === c.spec.archiveSha256 && isDeepStrictEqual(proof.jobs,live) && privateBytes(proofPath,data.length).equals(data));
  const bytes = Buffer.from(canonicalJson({run:q.run,action:q.action,workerSha256:q.workerSha256,proof}));
  if (q.role === "act") return artifact(site,q,"proof.json",bytes);
  requireProof(privateBytes(artifactPath(site,q.run,q.action,"act","proof.json"),bytes.length).equals(bytes));
  return {name:"proof.json",sha256:hash(bytes),bytes:bytes.length};
}

/** The bootstrap provider checks the tree in its own slot. Only the outer job publishes the claim. */
export type StageProofRef = {artifact:Artifact;from:{run:string;action:string;slot:string}};
export function pauseProof(run:FleetRun,q:Request,stage:StageProofRef):StageProofRef {
  q = parseRequest(encodeRequest(q));
  requireProof(q.step === "pause" && q.role === "act" && q.run === run.spec.run && q.parent === q.run &&
    q.specSha256 === run.specSha256 && q.workerSha256 === workerFor(run,q.target) && stage.from.run === q.run &&
    stage.from.slot === "act" && stage.artifact.name === "proof.json");
  const history = run.targets.find(row=>row.target === q.target)?.history.filter(row=>row.intent.step === "stage" && row.intent.action === stage.from.action);
  requireProof(history?.length === 1);
  const entry = history[0], result = entry.result;
  requireProof(result?.kind === "success");
  const saved = parseRequest(privateBytes(join(run.directory,"outbox",`${stage.from.action}.json`),65536));
  requireProof(saved.role === "act" && saved.step === "stage" && saved.run === q.run && saved.parent === q.run && saved.target === q.target &&
    saved.action === stage.from.action && saved.nonce === entry.nonce && saved.revision === entry.revision && saved.ordinal === entry.ordinal &&
    saved.intentAt === entry.intentAt && saved.workerSha256 === q.workerSha256 && saved.specSha256 === q.specSha256 &&
    saved.inputsSha256 === (entry.inputsSha256 ?? null));
  const base = join(run.directory,"evidence",saved.action,"act"), wire = privateBytes(join(base,"_receipt"),65536), receipt = parseReceipt(wire);
  const outcome = strictFleetJson(privateBytes(join(run.directory,"inbox",`${saved.action}.outcome`),1024)) as {digest?:unknown};
  requireProof(outcome.digest === hash(wire) && receipt.outcome === "success" && receipt.run === saved.run && receipt.action === saved.action &&
    receipt.role === "act" && receipt.nonce === saved.nonce && receipt.machine === saved.target && receipt.workerSha256 === saved.workerSha256 &&
    receipt.effectSha256 === result.digest && receipt.artifacts.some(ref=>isDeepStrictEqual(ref,stage.artifact)));
  const claimRef = receipt.artifacts.find(ref=>ref.name === "claim.json"), claim = privateBytes(join(base,"claim.json"),MB);
  requireProof(claimRef && claim.length === claimRef.bytes && hash(claim) === claimRef.sha256 && hash(claim) === receipt.effectSha256);
  const facts = strictFleetJson(claim) as Record<string,unknown>;
  requireProof(facts.run === q.run && facts.step === "stage" && facts.revision === saved.revision && facts.specSha256 === q.specSha256 &&
    facts.archiveSha256 === run.spec.archiveSha256 && facts.workerSha256 === saved.workerSha256 && facts.launchSha256 === stage.artifact.sha256);
  const bytes = privateBytes(join(base,stage.artifact.name),MB);
  requireProof(bytes.length === stage.artifact.bytes && hash(bytes) === stage.artifact.sha256);
  const wrapper = strictFleetJson(bytes) as {run:string;action:string;workerSha256:string;proof:import("./preflight").PreflightProof};
  requireProof(exact(wrapper,"action,proof,run,workerSha256") && bytes.equals(Buffer.from(canonicalJson(wrapper))) &&
    wrapper.run === q.run && wrapper.action === saved.action && wrapper.workerSha256 === saved.workerSha256);
  const proof = wrapper.proof;
  requireProof(proof && proof.version === 1 && proof.run === saved.nonce && proof.machine === q.target && proof.releaseSha256 === run.spec.releaseSha256 &&
    proof.stageSha256 === run.spec.archiveSha256 && proof.mode === "compatible" && proof.result === "pass" && Number.isSafeInteger(proof.observedAt) &&
    proof.observedAt >= saved.intentAt && proof.expiresAt === proof.observedAt + 120000 && proof.expiresAt > Date.now());
  if (run.spec.version===3) {
    const matching=receipt.artifacts.filter(a=>a.name==='legacy-capability.json');
    requireProof(matching.length===1);
    const [artifact]=matching,data=privateBytes(join(base,artifact.name),MB);
    requireProof(data.length===artifact.bytes && hash(data)===artifact.sha256);
    const capability=strictFleetJson(data) as {version:number;run:string;machine:string;cut:string;stage:Artifact;release:Release};
    requireProof(data.toString()===canonicalJson(capability) && capability.version===1 && capability.run===q.run &&
      capability.machine===q.target && capability.cut===hash(canonicalJson(run.spec.cut)) && isDeepStrictEqual(capability.stage,stage.artifact) &&
      capability.release.releaseSha256===run.spec.releaseSha256 && capability.release.archiveSha256===run.spec.archiveSha256);
    return {from:structuredClone(stage.from),artifact};
  }
  return structuredClone(stage);
}

export function pauseStageRequest(site:Site,q:Request,stage:StageProofRef):Request {
  q = parseRequest(encodeRequest(q));
  requireProof(q.step === "pause" && q.role === "act" && q.target === site.machine && stage.from.run === q.run &&
    stage.from.slot === "act" && stage.artifact.name === "proof.json");
  const original = parseRequest(privateBytes(artifactPath(site,q.run,stage.from.action,"act","request.json"),65536));
  requireProof(original.role === "act" && original.step === "stage" && original.run === q.run && original.target === q.target &&
    original.action === stage.from.action && original.specSha256 === q.specSha256 && original.workerSha256 === q.workerSha256 && original.nonce !== q.nonce);
  return {...original,role:"observe",nonce:q.nonce};
}
export type PauseBindingDependencies = Omit<PauseBindings,"readInputs"|"verifyStage"|"verifyProbe"|"adapters">;
export function createProductionPauseBindings(site:Site,q:Request,deps:PauseBindingDependencies):PauseBindings {
  site = {...site}; q = parseRequest(encodeRequest(q));
  requireProof(q.step === "pause" && q.role === "act" && q.target === site.machine && deps.workerSha256 === q.workerSha256);
  return {...deps,readInputs,verifyStage:verifyPauseStage,
    async verifyProbe(file,expected) {
      try {
        const inputs = readInputs(site,q,parsePauseInputs), from = inputs.stage.from;
        const original = parseRequest(privateBytes(artifactPath(site,q.run,from.action,"act","request.json"),65536));
        if (expected.run !== original.nonce || expected.machine !== site.machine ||
            file !== join(site.root,"roam/preflight",original.nonce,site.machine,"proof.json")) return false;
        return isDeepStrictEqual(await verifyPauseStage(site,q),inputs.stage.artifact);
      } catch {return false;}
    }};
}
export async function verifyPauseStage(site:Site,q:Request):Promise<Artifact> {
  const inputs = readInputs(site,q,parsePauseInputs);
  return verifyStage(site,pauseStageRequest(site,q,inputs.stage));
}

export async function verifyStage(site:Site,q:Request):Promise<Artifact> {
  requireProof(q.step === "stage");
  const c = context(site,q), {bootstrap} = c;
  const path = artifactPath(site,q.run,bootstrap.action,"act","stage.json");
  if (q.role === "act" && !lstatSync(dirname(path),{throwIfNoEntry:false})) {
    privateDirectory(dirname(path),true);
    const result = await stageProvider.act(site,bootstrap);
    requireProof(result.name === "stage.json" && hash(privateBytes(path,result.bytes)) === result.sha256);
  }
  const verified = await stageProvider.observe(site,{...bootstrap,role:"observe"},q.nonce);
  requireProof(verified.action === bootstrap.action && verified.target === q.target && verified.job === q.nonce &&
    verified.facts.releaseSha256 === c.spec.releaseSha256 && verified.facts.filesSha256 === q.workerSha256);
  const prior = strictFleetJson(privateBytes(path,65536)) as Record<string,unknown>;
  requireProof(prior.specSha256 === q.specSha256 && prior.run === q.run && prior.step === "stage" &&
    prior.filesSha256 === q.workerSha256 && prior.releaseSha256 === c.spec.releaseSha256);
  return proveLaunch(site,q,c);
}
export type TrialInspection = (site:Site,q:Request,inputs:PreflightInputs)=>Promise<Artifact[]>;
async function facts(site:Site,q:Request,inspect?:TrialInspection,legacySha?:string) {
  const c = context(site,q), {spec} = c;
  if (spec.version===3 && !inspect) throw Error("trial-inspection-unavailable");
  const artifacts = inspect ? await inspect(site,q,c.inputs) : await inspectSite(site,q,c);
  const common = {run:q.run,step:q.step,revision:q.revision,specSha256:q.specSha256,settingsSha256:spec.settings[q.target]};
  if (q.step === "preflight") return {facts:{...common,rosterSha256:spec.rosterSha256,compatible:true},artifacts};
  const at = {run:q.run,action:q.action,slot:"act"};
  const shim=spec.version===3 && c.inputs.loaderSha256===hash(inertNotice(q.run)) ? {mode:"inert" as const,run:q.run} : undefined;
  if(legacySha!==undefined)requireProof(spec.version===3 && spec.cut.old[site.machine]===legacySha);
  if (q.role === "act") artifacts.push(await capturePriorTree(site,at,shim,legacySha));
  else {
    const bytes = privateBytes(artifactPath(site,q.run,q.action,"act","prior-tree.json"),MB);
    await verifyPriorTree(site,at,{name:"prior-tree.json",bytes:bytes.length,sha256:hash(bytes)},shim,legacySha);
  }
  const proof = q.role === "act" ? await journalStep(site,q,0,q.workerSha256,()=>verifyStage(site,q)) : await verifyStage(site,q);
  if (q.role === "act") artifacts.push(proof);
  requireProof(settings(site) === common.settingsSha256,"settings-mismatch");
  return {facts:{...common,archiveSha256:spec.archiveSha256,workerSha256:q.workerSha256,launchSha256:proof.sha256},artifacts};
}
export function createPreflightProvider(inspect?:TrialInspection,legacySha?:string):Provider {
  return {
  async act(site,q){
    requireProof(q.role === "act");
    const result = await facts(site,q,inspect,legacySha);
    return {...artifact(site,q,"claim.json",Buffer.from(canonicalJson(result.facts)+"\n")),artifacts:result.artifacts};
  },
  async observe(site,q,nonce){
    requireProof(q.role === "observe" && q.nonce === nonce);
    const current = await facts(site,q,inspect,legacySha);
    return {action:q.action,target:q.target,at:Date.now(),job:nonce,digest:effectDigest(current.facts),facts:current.facts,artifacts:current.artifacts};
  }
  };
}
export const preflightProvider:Provider = createPreflightProvider();

export async function transferSpace(site:Site,activeCli:string,amounts:{transfer:number;unpacked:number;floor:number},remote?:StageTarget["remote"]):Promise<number> {
  const {floor,transfer,unpacked} = amounts;
  requireProof([transfer,unpacked,floor].every(uint) && !!remote === (site.role === "box"),"space-unavailable");
  async function measure(path:string,bytes:number):Promise<Volume> {
    if (!remote) return volume(path,bytes,floor);
    const {route,peer} = remote;
    requireProof(peer.machineId === site.machine && peer.cli === activeCli && peer.globalRoot === site.root);
    const result = await route.runShort(peer,["/usr/bin/stat","-f","-c","%i:%a:%S","--",path]);
    const fields = /^([a-fA-F0-9]+):(\d+):(\d+)\n$/.exec(result.stdout.toString());
    requireProof(!result.hcError && result.exit === 0 && result.signal === null && fields,"space-unavailable");
    return {device:fields[1],free:Number(fields[2])*Number(fields[3]),bytes,floor};
  }
  const [staging,publish] = await Promise.all([measure(site.root,transfer+2*unpacked),measure(activeCli,unpacked)]);
  checkSpace([staging,publish]);
  return staging.free;
}

/** Called after the bootstrap intent and before granting any spec-consuming action. */
export async function stageSite(site:Site,spec:FleetSpec,release:Release,index:PlatformIndex,archive:string,at:Omit<StageTarget,"freeBytes">):Promise<PreparedStage> {
  const from = spec.bootstrap[site.machine], sha = workerFor({spec},site.machine);
  requireProof(from.run === at.run && from.action === at.action && from.slot === at.slot &&
    spec.archiveSha256 === release.archiveSha256 && spec.releaseSha256 === release.releaseSha256 && spec.build.join("\n") === release.build &&
    spec.readyAt === release.readyAt && spec.schema === release.schema && stageInput(release,index,archive,at.platform,at.platformsSha256).sha256 === sha);
  if (at.remote) await checkBoxTools(at.remote.route,at.remote.peer);
  const pack = index.platforms.find(p=>`${p.os}-${p.arch}-${p.abi}` === at.platform);
  requireProof(pack,"dependency-unavailable");
  function size(file:string,pin:string,maximum:number) {
    const bytes = readBounded(file,256*MB);
    requireProof(hash(bytes) === pin,"dependency-unavailable");
    return {transfer:bytes.length,unpacked:gunzipSync(bytes,{maxOutputLength:maximum}).length};
  }
  const a = size(archive,spec.archiveSha256,512*MB), d = size(`${archive}.${at.platform}.deps`,pack.sha256,256*MB);
  const freeBytes = await transferSpace(site,at.activeCli,{transfer:a.transfer+d.transfer,unpacked:a.unpacked+d.unpacked,floor:at.safetyBytes},at.remote);
  const result = await stage(site,release,index,archive,{...at,freeBytes});
  requireProof(result.worker.workerSha256 === sha && isDeepStrictEqual(result.worker.manifest.from,from));
  return result;
}
