import {validHelpers} from './deploy-sync-helpers';
import { installGuardedWrapper, type WrapperGrant } from './deploy-site-wrapper';
import { createHash } from "node:crypto";
import { closeSync, constants, fchmodSync, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { captureLegacyShim, existingLegacyFence, installLegacyFence, legacyFenceOriginal, observeLegacyFence, saveLegacyFence, type ShimSnapshot } from "./deploy-legacy-shim";
import { artifactPath, canonicalJson, parseSession, strictFleetJson, type Artifact, type Check, type Request, type Session, type Site, type Stage } from "./deploy-wire";
import type { Release } from "./deploy-release";
import { parseSourceList } from "./ledger-upgrade-inventory";
import type { Cut } from "./deploy-migration";
import type { Inventory } from "./deploy-ledger-sources";
import { readSelection } from "./deploy-roster";
import { formatBuildId, parseBuildId } from "../../../scripts/build-id.mjs";

export type SpaceKind = "backupA"|"backupB"|"validation"|"staging"|"collector"|"migration";
export type SpaceVolume = {device:string;free:number;safety:number;reserve:Record<SpaceKind,number>};
export function calculateLegacySpace(volumes:readonly SpaceVolume[]):readonly {device:string;bytes:number}[] {
  const fail = ():never => { throw Error("legacy-space-unverified"); };
  const kinds:readonly SpaceKind[] = ["backupA","backupB","validation","staging","collector","migration"];
  if (!Array.isArray(volumes) || volumes.length === 0 || volumes.length > 1024) return fail();
  const seen = new Set<string>(), totals = new Map(kinds.map(kind => [kind,0]));
  const result = volumes.map(volume => {
    if (!volume || typeof volume.device !== "string" || !volume.device || volume.device.length > 128 || /[\x00-\x1f\x7f]/.test(volume.device) ||
      seen.has(volume.device) || !Number.isSafeInteger(volume.free) || volume.free < 0 || !Number.isSafeInteger(volume.safety) || volume.safety < 1 ||
      !volume.reserve || Object.keys(volume.reserve).sort().join(",") !== [...kinds].sort().join(",")) return fail();
    seen.add(volume.device);
    let bytes = volume.safety;
    for (const kind of kinds) {
      const amount = volume.reserve[kind];
      if (!Number.isSafeInteger(amount) || amount < 0 || !Number.isSafeInteger(bytes + amount) || !Number.isSafeInteger(totals.get(kind)! + amount)) return fail();
      bytes += amount; totals.set(kind,totals.get(kind)! + amount);
    }
    if (bytes > volume.free) return fail();
    return {device:volume.device,bytes};
  });
  if (kinds.some(kind => totals.get(kind) === 0)) return fail();
  return result.sort((a,b) => a.device < b.device ? -1 : a.device > b.device ? 1 : 0);
}
type At = Stage["manifest"]["from"];
export type LegacyProbe = {scope:string;policy:string;build:LegacyBuildEvidence;loaders:LoaderEvidence;space:readonly SpaceVolume[];
  reservations:readonly {device:string;bytes:number;verified:boolean}[];oldSchema:number;newSchema:number;stageRequest:Request;stage:Artifact;
  readiness:Artifact;
  wrapper:{approved:string;observed:string};};
export type LegacyPorts = {cut:Cut;preStop?:import('./deploy-trial-authority').PreStopScope;inventory?(site:Site):Promise<Inventory>;
  active(site:Site):Promise<{revision:string;build:string;tree:string;loaders:readonly string[]}>;
  blocked(site:Site):Promise<Check>;verifyStage(site:Site,q:Request):Promise<Artifact>;
  wrapper?(site:Site,q:Request):Promise<WrapperGrant>;
  probe?(site:Site,release:Release,at:At):Promise<LegacyProbe>;
  readInputs?<T>(site:Site,q:Request,parse:(value:unknown)=>T):T};
type Reference = {artifact:Artifact;from:At};
type Capability = {version:1;run:string;machine:string;cut:string;release:Release;inventory:string|null;
  shim:{path:string;dev:string;ino:string;mode:number;sha256:string};stage:Artifact;wrapper:string;readiness:string};
const capLimit = 1024 * 1024;
const sha256 = (bytes:Buffer) => createHash("sha256").update(bytes).digest("hex");
const digest = (value:unknown):value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
function hold(value:unknown):asserts value { if (!value) throw Error("legacy-capability-unverified"); }
function shape(value:unknown,keys:string):value is Record<string,unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).sort().join(",") === keys;
}
function validArtifact(value:unknown):value is Artifact {
  return shape(value,"bytes,name,sha256") && typeof value.name === "string" && /^[a-z0-9-]{1,32}(\.[a-z0-9]{1,8})?$/.test(value.name) &&
    digest(value.sha256) && Number.isSafeInteger(value.bytes) && (value.bytes as number) >= 0 && (value.bytes as number) <= capLimit;
}
function sameArtifact(a:Artifact,b:Artifact):boolean { return a.name === b.name && a.sha256 === b.sha256 && a.bytes === b.bytes; }
function readArtifact(site:Site,from:At,ref:Artifact):Buffer {
  hold(validArtifact(ref));
  const path = artifactPath(site,from.run,from.action,from.slot,ref.name), fd = openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd,{bigint:true});
    hold(before.isFile() && before.nlink === 1n && process.getuid !== undefined && before.uid === BigInt(process.getuid()) &&
      (before.mode & 0o7777n) === 0o600n && before.size === BigInt(ref.bytes));
    const bytes = readFileSync(fd), after = fstatSync(fd,{bigint:true}), named = lstatSync(path,{bigint:true});
    hold(bytes.length === ref.bytes && before.dev === after.dev && before.ino === after.ino && before.size === after.size &&
      before.ctimeNs === after.ctimeNs && before.dev === named.dev && before.ino === named.ino && before.ctimeNs === named.ctimeNs && sha256(bytes) === ref.sha256);
    return bytes;
  } finally { closeSync(fd); }
}
function writeArtifact(site:Site,at:At,name:string,value:unknown):Artifact {
  hold(at.slot === "act");
  const bytes = Buffer.from(canonicalJson(value)); hold(bytes.length <= capLimit);
  const path = artifactPath(site,at.run,at.action,at.slot,name), fd = openSync(path,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
  try { fchmodSync(fd,0o600); writeFileSync(fd,bytes); fsyncSync(fd); } finally { closeSync(fd); }
  const dir = openSync(dirname(path),constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
  try { fsyncSync(dir); } finally { closeSync(dir); }
  const ref = {name,sha256:sha256(bytes),bytes:bytes.length};
  hold(readArtifact(site,at,ref).equals(bytes));
  return ref;
}
function reference(value:unknown):Reference {
  hold(shape(value,"artifact,from") && validArtifact(value.artifact) && shape(value.from,"action,run,slot") &&
    typeof value.from.run === "string" && digest(value.from.action) && value.from.slot === "act");
  return {artifact:value.artifact,from:{run:value.from.run,action:value.from.action,slot:value.from.slot}};
}
function inputs(site:Site,q:Request,p:LegacyPorts,key:"capability"|"journal"):Reference {
  hold(q.role === "act" && q.target === site.machine && "inputsSha256" in q && digest(q.inputsSha256) && p.readInputs);
  return p.readInputs(site,q,value => {
    hold(shape(value,key));
    const ref = reference(value[key]); hold(ref.from.run === q.run);
    return ref;
  });
}
function parseCapability(bytes:Buffer):Capability {
  const value = strictFleetJson(bytes);
  hold(shape(value,"cut,inventory,machine,readiness,release,run,shim,stage,version,wrapper") && value.version === 1 &&
    typeof value.run === "string" && typeof value.machine === "string" && digest(value.cut) && (value.inventory===null || digest(value.inventory)) &&
    digest(value.wrapper) && digest(value.readiness) && validArtifact(value.stage) &&
    shape(value.shim,"dev,ino,mode,path,sha256") && typeof value.shim.path === "string" && typeof value.shim.dev === "string" && /^\d+$/.test(value.shim.dev) &&
    typeof value.shim.ino === "string" && /^\d+$/.test(value.shim.ino) && Number.isInteger(value.shim.mode) && digest(value.shim.sha256) &&
    shape(value.release,"archiveSha256,build,lockSha256,pi,readyAt,releaseSha256,schema") &&
    digest(value.release.archiveSha256) && digest(value.release.releaseSha256) && digest(value.release.lockSha256) &&
    typeof value.release.build === "string" && typeof value.release.pi === "string" && Number.isSafeInteger(value.release.readyAt) && value.release.schema === 15 &&
    Buffer.from(canonicalJson(value)).equals(bytes));
  return value as Capability;
}
async function qualify(site:Site,release:Release,p:LegacyPorts,at:At):Promise<Capability> {
  hold(at.slot === "act" && p.probe && p.cut.id === "ledger-v15" && (p.cut.mode === "trial" || p.cut.mode === "apply") &&
    digest(p.cut.scope) && digest(p.cut.policy) && digest(p.cut.helperManifestSha256) && validHelpers(p.cut.helper,Object.keys(p.cut.old)) && digest(p.cut.release) && digest(p.cut.old[site.machine]) &&
    release.schema === 15 && release.releaseSha256 === p.cut.release);
  const [active,blocked,proof] = await Promise.all([p.active(site),p.blocked(site),p.probe(site,release,at)]);
  let inventory:string|null=null;
  if (p.cut.mode==='apply' && p.preStop) {
    const {authority,reobserve}=p.preStop;
    const writers=await reobserve();
    hold(writers.machine===site.machine && authority.snapshot.from.run===at.run && digest(authority.rosterSha256) &&
      sha256(Buffer.from(canonicalJson(writers)))===authority.formerWritersSha256);
  } else if (p.cut.mode==='apply') {
    hold(p.inventory);
    const checked=await p.inventory(site),sources=parseSourceList(checked.sources);
    hold(sources.machine===site.machine && sources.globalRoot===site.root && Array.isArray(checked.stores) && Array.isArray(checked.state) &&
      Number.isSafeInteger(checked.replyBytes) && checked.replyBytes>0 && digest(checked.digest));
    inventory=checked.digest;
  }
  hold(blocked.ok === true &&
    proof.scope === p.cut.scope && proof.policy === p.cut.policy && proof.oldSchema === 14 && proof.newSchema === 15 &&
    proof.build.machine === site.machine && proof.build.approved.tree === p.cut.old[site.machine] && proof.build.approved.helper === p.cut.helper[site.machine]?.sha256 &&
    active.tree === proof.build.installed.tree && active.revision === proof.build.installed.revision && active.build === proof.build.installed.marker &&
    active.loaders.length === proof.loaders.active.length && active.loaders.every((path,index) => path === proof.loaders.active[index]));
  assertLegacyBuildEvidence(proof.build);
  const snapshot = assertLegacyLoaderEvidence(proof.loaders), budget = calculateLegacySpace(proof.space);
  hold(Array.isArray(proof.reservations) && proof.reservations.length === budget.length && budget.every(item =>
    proof.reservations.filter(row => row.device === item.device && row.bytes === item.bytes && row.verified === true).length === 1));
  const {readiness,wrapper,stageRequest,stage} = proof;
  hold(validArtifact(readiness) && readiness.name === "receipt.json" && wrapper && digest(wrapper.approved) && wrapper.approved === wrapper.observed &&
    stageRequest && stageRequest.run === at.run &&
    stageRequest.target === site.machine && stageRequest.role === "act" && validArtifact(stage));
  const checked = await p.verifyStage(site,stageRequest); hold(validArtifact(checked) && sameArtifact(checked,stage));
  return {version:1,run:at.run,machine:site.machine,cut:sha256(Buffer.from(canonicalJson(p.cut))),release,inventory,
    shim:{path:snapshot.path,dev:snapshot.dev,ino:snapshot.ino,mode:snapshot.mode,sha256:snapshot.sha256},stage,wrapper:wrapper.approved,readiness:readiness.sha256};
}
export async function ledgerCapability(site:Site,release:Release,p:LegacyPorts,at:At):Promise<Artifact> {
  return writeArtifact(site,at,"legacy-capability.json",await qualify(site,release,p,at));
}
export async function fenceLegacy(site:Site,q:Request,p:LegacyPorts,recheck?:()=>Promise<void>):Promise<Artifact> {
  hold(recheck);
  const ref = inputs(site,q,p,"capability"), prior = parseCapability(readArtifact(site,ref.from,ref.artifact));
  hold(ref.artifact.name === "legacy-capability.json" && prior.run === q.run && prior.machine === site.machine && prior.cut === sha256(Buffer.from(canonicalJson(p.cut))));
  const at:At = {run:q.run,action:q.action,slot:"act"};
  const existing=existingLegacyFence(site,at,prior.shim);
  if(existing){
    const state=observeLegacyFence(site,at,existing);
    if(state==='after'){
      await recheck();
      hold(observeLegacyFence(site,at,existing)==='after');
      return existing;
    }
    hold(state==='before');
  }
  const fresh = await qualify(site,prior.release,p,at);
  hold(canonicalJson(fresh) === canonicalJson(prior));
  const snapshot = captureLegacyShim(prior.shim.path);
  hold(snapshot.dev === prior.shim.dev && snapshot.ino === prior.shim.ino && snapshot.mode === prior.shim.mode && snapshot.sha256 === prior.shim.sha256);
  const journal = saveLegacyFence(site,at,snapshot);
  await installLegacyFence(site,at,journal,async () => { const checked = await qualify(site,prior.release,p,at); hold(canonicalJson(checked) === canonicalJson(prior)); await recheck(); });
  return journal;
}
export async function restoreShim(site:Site,q:Request,p:LegacyPorts):Promise<Artifact> {
  if (!p.wrapper) throw Error("legacy-wrapper-unavailable");
  hold(q.target===site.machine && q.role==='act' && q.step==='resume' && (p.cut.mode==='trial' || p.cut.mode==='apply') && p.cut.attempt===q.run);
  const grant=await p.wrapper(site,q), {capability:ref,journal}=grant;
  hold(ref.from.run===q.run && ref.from.slot==='act' && ref.artifact.name==='legacy-capability.json' && journal.from.run===q.run);
  const prior=parseCapability(readArtifact(site,ref.from,ref.artifact));
  hold(prior.run===q.run && prior.machine===site.machine && prior.release.releaseSha256===p.cut.release &&
    prior.cut===sha256(Buffer.from(canonicalJson(p.cut))) && prior.wrapper!==prior.shim.sha256);
  const saved=legacyFenceOriginal(site,journal.from,journal.artifact);
  hold(saved.path===prior.shim.path && saved.sha256===prior.shim.sha256 && saved.ino===prior.shim.ino && saved.dev===prior.shim.dev && saved.mode===prior.shim.mode);
  const proof=await installGuardedWrapper(site,grant,prior.shim.path,prior.wrapper);
  const at:At={run:q.run,action:q.action,slot:'act'},name='guarded-wrapper.json';
  try { return writeArtifact(site,at,name,proof); }
  catch(error) {
    if((error as NodeJS.ErrnoException).code!=='EEXIST') throw error;
    const bytes=Buffer.from(canonicalJson(proof)),ref={name,sha256:sha256(bytes),bytes:bytes.length};
    hold(readArtifact(site,at,ref).equals(bytes));
    return ref;
  }
}
export type LegacyHooks = {preflight:(site:Site,release:Release,at:At)=>Promise<Artifact>;
  fence:(site:Site,q:Request,recheck?:()=>Promise<void>)=>Promise<Artifact>;restoreShim:(site:Site,q:Request)=>Promise<Artifact>};
export function legacyHooks(p:LegacyPorts):LegacyHooks { return {preflight:(site:Site,release:Release,at:At) => ledgerCapability(site,release,p,at),
  fence:(site:Site,q:Request,recheck) => fenceLegacy(site,q,p,recheck),restoreShim:(site:Site,q:Request) => restoreShim(site,q,p)}; }
export type LoaderRoute = { kind:"implicit"|"explicit"|"package"|"recovery"; complete:boolean; paths:readonly string[] };
export type LoaderEvidence = { routes:readonly LoaderRoute[]; active:readonly string[]; blocked:{input:boolean;automatic:boolean;reload:boolean} };
export type LegacyBuildEvidence = {
  machine:string;
  approved:{revision:string;tree:string;marker:string;bundle:string;executable:string;helper:string};
  installed:{revision:string;tree:string;marker:string;bundle:string;helper:string};
  census:{complete:boolean;unknown:number;owners:readonly {session:string;pid:number;birth:string;uid:number;boot:string;build:string;bundle:string;executable:string;selection?:Pick<Session,"provider"|"model"|"thinking">}[]};
  sessions:readonly Session[];
};
export function assertLegacyBuildEvidence(evidence:LegacyBuildEvidence):void {
  const fail = ():never => { throw Error("legacy-build-unverified"); };
  const {approved,installed,census,sessions,machine} = evidence;
  const digest = (value:string) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
  if (!approved || !installed || !census || !Array.isArray(sessions) || !Array.isArray(census.owners) ||
    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(machine) || !/^[a-f0-9]{40}$/.test(approved.revision) ||
    ![approved.tree,approved.bundle,approved.executable,approved.helper].every(digest) ||
    installed.revision !== approved.revision || installed.tree !== approved.tree || installed.marker !== approved.marker ||
    installed.bundle !== approved.bundle || installed.helper !== approved.helper || census.complete !== true || census.unknown !== 0 ||
    sessions.length > 10000 || census.owners.length !== sessions.length) return fail();
  const lines = approved.marker.split("\n"), marker = parseBuildId(lines[0]);
  if (lines.length !== 2 || !marker || marker.dirty || marker.sha === "unknown" || formatBuildId(marker) !== lines[0] ||
    !approved.revision.startsWith(marker.sha) || lines[1] !== `SPIDER_BUILD_COMMIT=${approved.revision}`) return fail();
  const label = `${marker.sha}@${marker.builtAt} v${marker.version}`, seen = new Set<string>(), processes = new Set<string>();
  for (const raw of sessions) {
    const session = parseSession(raw), id = session.home.sessionId;
    if (session.home.machine !== machine || session.home.build !== label || !session.home.owner || seen.has(id)) return fail();
    seen.add(id);
    const matches = census.owners.filter(owner => owner.session === id);
    if (matches.length !== 1) return fail();
    const owner = matches[0], key = `${owner.pid}:${owner.birth}`;
    if (processes.has(key) || owner.pid !== session.home.owner.pid || owner.birth !== session.home.owner.birth ||
      owner.uid !== session.uid || owner.boot !== session.boot || owner.build !== label || owner.bundle !== approved.bundle ||
      owner.executable !== approved.executable) return fail();
    processes.add(key);
    const selected = readSelection(session.file,owner.selection);
    if (selected.provider !== session.provider || selected.model !== session.model || selected.thinking !== session.thinking ||
      owner.selection && (owner.selection.provider !== selected.provider || owner.selection.model !== selected.model || owner.selection.thinking !== selected.thinking)) return fail();
  }
}

// This checks supplied observations; it is not a substitute for their live collection.
export function assertLegacyLoaderEvidence(evidence:LoaderEvidence):ShimSnapshot {
  const fail = ():never => { throw Error("legacy-loader-unverified"); };
  if (!evidence || !Array.isArray(evidence.routes) || evidence.routes.length !== 4 || !Array.isArray(evidence.active) || evidence.active.length !== 1 ||
    !evidence.blocked || evidence.blocked.input !== true || evidence.blocked.automatic !== true || evidence.blocked.reload !== true) return fail();
  const kinds = new Set(["implicit","explicit","package","recovery"]), seen = new Set<string>();
  const sole = evidence.active[0];
  if (typeof sole !== "string") return fail();
  const first = captureLegacyShim(sole);
  let covered = false;
  for (const route of evidence.routes) {
    if (!route || !kinds.has(route.kind) || seen.has(route.kind) || route.complete !== true || !Array.isArray(route.paths) || route.paths.length > 1024) return fail();
    seen.add(route.kind);
    for (const path of route.paths) {
      if (typeof path !== "string" || path !== sole) return fail();
      const current = captureLegacyShim(path);
      if (current.dev !== first.dev || current.ino !== first.ino || current.sha256 !== first.sha256 || current.mode !== first.mode) return fail();
      covered = true;
    }
  }
  const last = captureLegacyShim(sole);
  if (!covered || seen.size !== 4 || last.dev !== first.dev || last.ino !== first.ino || last.sha256 !== first.sha256 || last.mode !== first.mode) return fail();
  return last;
}
