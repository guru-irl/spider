import {macLaunchRoot} from './deploy-mac-pointer';
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { parseBuildId, readEmbeddedBoxPiPin } from "../../../scripts/build-id.mjs";
import { artifactPath, canonicalJson, strictFleetJson, type Artifact, type Check, type Provider, type Request, type Site, type Stage } from "./deploy-wire";
import type { Release } from "./deploy-release";
import { privateBytes, publishEvidence, type Observation } from "./fleet-observe";
import { releaseDigest } from "./ledger-upgrade";
import type { Home } from "./fleet-record";
import { readInputs } from "./deploy-action";
import { phaseFence } from "./deploy-phase-fence";
import { publishedMarkerPath, readPublishedRecord, type ShimExpectation } from "./deploy-publication-record";
import { verifyLocalApprovedCopy, verifyLocalPublishedStage } from "./deploy-stage";
import { parseReleaseManifest } from "./deploy-release";

type Location = {run:string;action:string;slot:string};
type Reference = {artifact:Artifact;from:Location};
type Pin = {path:string;sha256:string};
export type InstalledInputs = {
  version:1; generation:number; archiveSha256:string; workerSha256:string; releaseSha256:string; build:string; piVersion:string;
  homes:readonly Home[]; installedRoot:string; manifest:Reference; releaseManifest:Reference; pointer:Pin; shim:Pin; launcher:Pin; service:Pin; settings:Pin; node:Pin; cli:{path:string};
};
export type InstalledPorts = {
  readInputs<T>(site:Site,q:Request,parse:(value:unknown)=>T):T;
  parseManifest(bytes:Buffer):Release;
  verifyReleaseTree(site:Site,stage:Stage,pkg:string):Promise<Check>;
  verifyHubBinding(site:Site,input:InstalledInputs,record:Buffer):Promise<boolean>;
  verifyPublication(site:Site,input:InstalledInputs):Promise<boolean>;
  verifyLaunchBinding(site:Site,input:InstalledInputs):Promise<boolean>;
  offline(site:Site,q:Request,input:InstalledInputs):Promise<{homes:readonly Home[];censusAt:number}>;
  native(site:Site,root:string,input:InstalledInputs):Promise<boolean>;
  fence(site:Site,q:Request,generation:number):Promise<boolean>;
};
const sha = (bytes:string|Buffer) => createHash("sha256").update(bytes).digest("hex");
const digest = (v:unknown):v is string => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
const uint = (v:unknown):v is number => Number.isSafeInteger(v) && !Object.is(v,-0) && (v as number) >= 0;
const object = (v:unknown):v is Record<string,unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const keys = (v:Record<string,unknown>,fields:string) => Object.keys(v).sort().join(",") === fields.split(" ").sort().join(",");
const path = (v:unknown):v is string => typeof v === "string" && isAbsolute(v) && resolve(v) === v && !/[\u0000-\u001f\u007f]/.test(v);
function assert(value:unknown):asserts value { if (!value) throw Error("install-unverified"); }
function pin(v:unknown):v is Pin { return object(v) && keys(v,"path sha256") && path(v.path) && digest(v.sha256); }
function ref(v:unknown):v is Reference {
  if (!object(v) || !keys(v,"artifact from") || !object(v.artifact) || !keys(v.artifact,"name sha256 bytes") ||
      typeof v.artifact.name !== "string" || !/^[a-z0-9-]{1,32}(\.[a-z0-9]{1,8})?$/.test(v.artifact.name) || !digest(v.artifact.sha256) ||
      !uint(v.artifact.bytes) || v.artifact.bytes > 4*1024*1024 || !object(v.from) || !keys(v.from,"run action slot")) return false;
  return typeof v.from.run === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(v.from.run) && digest(v.from.action) &&
    typeof v.from.slot === "string" && /^(?:in|inputs|act|observe-[a-f0-9]{32})$/.test(v.from.slot);
}
function validHome(v:unknown):v is Home {
  return object(v) && keys(v,"sessionId machine epoch owner role build") && typeof v.sessionId === "string" && /^[a-f0-9-]{36}$/.test(v.sessionId) &&
    typeof v.machine === "string" && /^[a-f0-9-]{36}$/.test(v.machine) && (v.epoch === null || uint(v.epoch)) &&
    object(v.owner) && keys(v.owner,"pid birth") && uint(v.owner.pid) && v.owner.pid > 0 && typeof v.owner.birth === "string" && !!v.owner.birth &&
    (v.role === "ordinary" || v.role === "router" || v.role === "controller") && (v.build === null || typeof v.build === "string" && !!v.build);
}
export function parseInstalledInputs(value:unknown):InstalledInputs {
  assert(object(value) && keys(value,"version generation archiveSha256 workerSha256 releaseSha256 build piVersion homes installedRoot manifest releaseManifest pointer shim launcher service settings node cli"));
  assert(value.version === 1 && uint(value.generation) && digest(value.archiveSha256) && digest(value.workerSha256) && digest(value.releaseSha256) &&
    typeof value.build === "string" && value.build.length <= 512 && typeof value.piVersion === "string" && /^\d+\.\d+\.\d+$/.test(value.piVersion) &&
    Array.isArray(value.homes) && value.homes.length <= 4096 && value.homes.every(validHome) && new Set(value.homes.map(h => h.sessionId)).size === value.homes.length &&
    path(value.installedRoot) && ref(value.manifest) && ref(value.releaseManifest) && [value.pointer,value.shim,value.launcher,value.service,value.settings,value.node].every(pin) &&
    object(value.cli) && keys(value.cli,"path") && path(value.cli.path));
  assert(value.manifest.artifact.sha256 === value.workerSha256);
  return value as InstalledInputs;
}
function safeRead(file:string,maximum:number):Buffer {
  assert(path(file) && realpathSync(file) === file);
  const parent = lstatSync(dirname(file),{bigint:true});
  assert(parent.isDirectory() && parent.uid === BigInt(process.getuid?.() ?? -1) && !(parent.mode & 0o022n));
  const fd = openSync(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd,{bigint:true});
    assert(before.isFile() && before.nlink === 1n && before.uid === BigInt(process.getuid?.() ?? -1) && !(before.mode & 0o022n) && before.size <= BigInt(maximum));
    const data = readFileSync(fd), after = fstatSync(fd,{bigint:true}), named = lstatSync(file,{bigint:true}), dir = lstatSync(dirname(file),{bigint:true});
    assert(before.size === BigInt(data.length) && before.size === after.size && before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs &&
      before.dev === named.dev && before.ino === named.ino && named.nlink === 1n && parent.dev === dir.dev && parent.ino === dir.ino && realpathSync(file) === file);
    return data;
  } finally { closeSync(fd); }
}
function pinnedFile(p:Pin):Buffer {
  const bytes = safeRead(p.path,256*1024*1024);
  assert(sha(bytes) === p.sha256);
  return bytes;
}
function referencedBytes(site:Site,q:Request,ref:Reference):Buffer {
  assert(ref.from.run === q.run);
  const {artifact,from} = ref;
  const bytes = privateBytes(artifactPath(site,from.run,from.action,from.slot,artifact.name),4*1024*1024);
  assert(bytes.length === artifact.bytes && sha(bytes) === artifact.sha256);
  return bytes;
}
function sameHomes(actual:readonly Home[],expected:readonly Home[],site:Site):boolean {
  if (actual.length !== expected.length || new Set(actual.map(home => home.sessionId)).size !== actual.length) return false;
  return expected.every(old => old.machine === site.machine && actual.some(now => now.sessionId === old.sessionId && now.machine === old.machine &&
    now.epoch === old.epoch && now.role === old.role && now.build === old.build && now.owner === null));
}
async function sample(site:Site,q:Request,ports:InstalledPorts) {
  assert((q.step === "install" || q.step === "verify") && q.verb === q.step && q.target === site.machine);
  const began = Date.now(), input = ports.readInputs(site,q,parseInstalledInputs);
  assert(input.manifest.from.run === q.run && input.workerSha256 === q.workerSha256 &&
    input.settings.path === join(site.agentDir,"settings.json") && input.shim.path === join(site.agentDir,"extensions","spider.ts") &&
    (site.role !== "box" || input.pointer.path === join(site.root,"roam","active-release.json")) && await ports.fence(site,q,input.generation));
  const pointer = pinnedFile(input.pointer);
  assert((site.role === "box" ? strictFleetJson(pointer) === input.installedRoot : await ports.verifyHubBinding(site,input,pointer)) &&
    realpathSync(input.installedRoot) === input.installedRoot && await ports.verifyPublication(site,input));
  referencedBytes(site,q,input.manifest);
  const manifestBytes = referencedBytes(site,q,input.releaseManifest), release = ports.parseManifest(manifestBytes);
  assert(release.archiveSha256 === input.archiveSha256 && release.releaseSha256 === input.releaseSha256 && release.build === input.build && release.pi === input.piVersion);
  const stage:Stage = {archiveSha256:input.archiveSha256,workerSha256:input.workerSha256,node:input.node,manifest:input.manifest};
  assert((await ports.verifyReleaseTree(site,stage,input.installedRoot)).ok && await ports.verifyLaunchBinding(site,input));
  const shim = pinnedFile(input.shim), launcher = pinnedFile(input.launcher), service = pinnedFile(input.service), settings = pinnedFile(input.settings);
  const expectedCli = join(input.installedRoot,"dist/roam/cli.mjs");
  const launchCli=site.role==='hub'?join(macLaunchRoot(input.installedRoot),'dist/roam/cli.mjs'):expectedCli;
  const cliMatches = () => {
    const cli = lstatSync(input.cli.path);
    return realpathSync(input.cli.path) === expectedCli && (cli.isSymbolicLink()
      ? resolve(dirname(input.cli.path),readlinkSync(input.cli.path)) === launchCli
      : input.cli.path === expectedCli && cli.isFile() && cli.nlink === 1 && !(cli.mode & 0o022));
  };
  assert(cliMatches());
  const [marker,commit,...extra] = input.build.split("\n"), parsed = parseBuildId(marker);
  assert(!extra.length && parsed && !parsed.dirty && parsed.sha !== "unknown" && /^SPIDER_BUILD_COMMIT=[a-f0-9]{40}$/.test(commit) && commit.slice(20).startsWith(parsed.sha));
  const extension = safeRead(join(input.installedRoot,"dist/extension.js"),256*1024*1024).subarray(0,16384).toString("utf8");
  const markers = [...extension.matchAll(/^\/\/ (SPIDER_BUILD_ID=[^\r\n]+)$/gm)], commits = [...extension.matchAll(/^\/\/ (SPIDER_BUILD_COMMIT=[^\r\n]+)$/gm)];
  assert(markers.length === 1 && markers[0][1] === marker && commits.length === 1 && commits[0][1] === commit &&
    safeRead(join(input.installedRoot,"dist/extension.js.ready"),4096).toString("utf8").trim() === marker &&
    readEmbeddedBoxPiPin(safeRead(join(input.installedRoot,"dist/roam/cli-main.mjs"),256*1024*1024).toString("utf8")) === input.piVersion &&
    releaseDigest(input.installedRoot) === input.releaseSha256);
  const launchSha256 = sha(canonicalJson({launcher:sha(launcher),service:sha(service),node:input.node.sha256,cli:join(input.installedRoot,"dist/roam/cli.mjs")}));
  assert(await ports.native(site,input.installedRoot,input));
  const offline = await ports.offline(site,q,input);
  const now = Date.now();
  assert(uint(offline.censusAt) && offline.censusAt >= began && offline.censusAt <= now && now-offline.censusAt <= 120000 &&
    sameHomes(offline.homes,input.homes,site) && await ports.fence(site,q,input.generation));
  assert((await ports.verifyReleaseTree(site,stage,input.installedRoot)).ok && referencedBytes(site,q,input.releaseManifest).equals(manifestBytes) &&
    await ports.verifyPublication(site,input) && await ports.verifyLaunchBinding(site,input) && (site.role === "box" || await ports.verifyHubBinding(site,input,pointer)));
  assert(pinnedFile(input.pointer).equals(pointer) && pinnedFile(input.shim).equals(shim) && pinnedFile(input.launcher).equals(launcher) &&
    pinnedFile(input.service).equals(service) && pinnedFile(input.settings).equals(settings) &&
    cliMatches());
  return {run:q.run,step:q.step,revision:q.revision,specSha256:q.specSha256,generation:input.generation,settingsSha256:sha(settings),
    filesSha256:input.workerSha256,pointerSha256:sha(pointer),shimSha256:sha(shim),launchSha256,releaseSha256:input.releaseSha256,
    native:{ok:true,launchSha256},homes:offline.homes,censusAt:offline.censusAt};
}
export async function verifyMacPublication(site:Site,input:InstalledInputs,marker:Buffer,expected?:ShimExpectation):Promise<boolean> {
  try {
    if (site.role !== "hub" || input.pointer.path !== publishedMarkerPath(site) || !privateBytes(input.pointer.path,16384).equals(marker) || sha(marker) !== input.pointer.sha256) return false;
    return await verifyPublication(site,input,expected);
  } catch { return false; }
}
export async function verifyPublication(site:Site,input:InstalledInputs,expected?:ShimExpectation):Promise<boolean> {
  try {
    const record = await readPublishedRecord(site,expected), root = dirname(dirname(record.path));
    const pkg = site.role === "hub" ? root : join(root,"node_modules/@guru-irl/spider");
    return record.sha === input.archiveSha256 && record.manifestSha256 === input.releaseManifest.artifact.sha256 && pkg === input.installedRoot;
  } catch { return false; }
}
export async function verifyPublishedTree(site:Site,stage:Stage,pkg:string,expected?:ShimExpectation):Promise<Check> {
  try {
    const record = await readPublishedRecord(site,expected);
    if (record.sha !== stage.archiveSha256) return {ok:false,reason:"stage-unverified"};
    return site.role === "hub" ? verifyLocalPublishedStage(site,stage,pkg,sha(record.bytes)) : verifyLocalApprovedCopy(site,stage,pkg,record.bytes);
  } catch { return {ok:false,reason:"stage-unverified"}; }
}
export function createInstalledVerifier(ports:InstalledPorts):{observeInstalled(site:Site,q:Request,nonce:string):Promise<Observation>;verifyProvider:Provider} {
  async function observeInstalled(site:Site,q:Request,nonce:string):Promise<Observation> {
    assert(q.role === "observe" && nonce === q.nonce);
    const facts = await sample(site,q,ports);
    return {action:q.action,target:q.target,at:Date.now(),job:nonce,facts,digest:sha(canonicalJson(facts)+"\n")};
  }
  const verifyProvider:Provider = {
    async act(site,q) {
      assert(q.role === "act");
      const {censusAt:_,...facts} = await sample(site,q,ports), bytes = Buffer.from(canonicalJson(facts)+"\n");
      const file = artifactPath(site,q.run,q.action,"act","claim.json");
      publishEvidence(file,bytes);
      return {name:"claim.json",bytes:bytes.length,sha256:sha(bytes)};
    },
    observe:observeInstalled,
  };
  return {observeInstalled,verifyProvider};
}

export type InstalledDependencies = Pick<InstalledPorts,"verifyLaunchBinding"|"offline"|"native">;
export function publicationChecks(run?:string):Pick<InstalledPorts,'verifyReleaseTree'|'verifyHubBinding'|'verifyPublication'> {
  if(!run)return {verifyReleaseTree:verifyPublishedTree,verifyHubBinding:verifyMacPublication,verifyPublication};
  const expected:ShimExpectation={mode:'inert',run};
  return {verifyReleaseTree:(site,stage,pkg)=>verifyPublishedTree(site,stage,pkg,expected),
    verifyHubBinding:(site,input,marker)=>verifyMacPublication(site,input,marker,expected),
    verifyPublication:(site,input)=>verifyPublication(site,input,expected)};
}
export function createProductionInstalledVerifier(deps:InstalledDependencies,run?:string):ReturnType<typeof createInstalledVerifier> {
  return createInstalledVerifier({...deps,readInputs,fence:phaseFence,parseManifest:parseReleaseManifest,...publicationChecks(run)});
}

const unavailable:InstalledPorts = {
  readInputs,
  parseManifest:parseReleaseManifest,
  verifyReleaseTree:verifyPublishedTree,
  verifyHubBinding:verifyMacPublication,verifyPublication,
  async verifyLaunchBinding() {return false;},
  async offline() {throw Error("inputs-unavailable");},
  async native() {return false;},
  fence:phaseFence,
};
const unbound = createInstalledVerifier(unavailable);
export const observeInstalled:(site:Site,q:Request,nonce:string)=>Promise<Observation> = unbound.observeInstalled;
export const verifyProvider:Provider = unbound.verifyProvider;
