import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { createHash } from "node:crypto";
import { parseBuildId } from "../../../scripts/build-id.mjs";
import { isReleaseBuild } from "./fleet-record";
import { captureLegacyShim } from "./deploy-legacy-shim";
import type { DiscoveryScope } from "./deploy-ledger-sources";
import type { LedgerObservation } from "./deploy-ledger-managers";
import type { PinnedCoreRoute } from "./deploy-inhibit";
import type { Site } from "./deploy-wire";
import type { DeployMachinePolicy } from "./deploy-ledger-policy";
import { matchApprovedRoots, observeApprovedRoots, type ManagerInventoryObservation, type RootObservation, type StaticInspection } from "./deploy-site-producers";

// These shapes are consumed by the site enrollment reader. A partial observation
// is not enrollment evidence and must never be treated as a completed snapshot.
export type ManagerEnrollment = Pick<LedgerObservation,"expected"|"owner"> & {route:PinnedCoreRoute};
export type InstalledPin = {packageDir:string;treeSha256:string;archiveSha256:string;bundleSha256:string;publishedSha256?:string;
  handler:{node:string;entry:string;nodeSha256:string;entrySha256:string}};
export type InspectionPin = {fixture:string;sha256:string;inspection:string;candidate:string;newShim:string;newShimSha256:string};
export type ShimEvidence = {mode:"active"|"inert";path:string;dev:string;ino:string;fileMode:number;sha256:string;tree?:string};
export type EnrollmentFacts = {managers:ManagerEnrollment;managerInventory:ManagerInventoryObservation;roots:DiscoveryScope;rootIdentities:RootObservation[];installed:InstalledPin;staticInspection:StaticInspection;readiness:InspectionPin;shim:ShimEvidence};
export type PartialEnrollmentFacts = Partial<Omit<EnrollmentFacts,"shim">> & {shim?:Partial<ShimEvidence>};

// Identity has an existing producer. It does not establish whether the shim is
// active or inert, so deliberately leave that required property unavailable.
export function collectSnapshotFacts(site:Site,base:{loader:string;loaderSha256:string},policy?:DeployMachinePolicy):PartialEnrollmentFacts {
  if (base.loader!==join(site.agentDir,"extensions/spider.ts")) throw Error("snapshot-shim");
  const {path,dev,ino,mode,sha256}=captureLegacyShim(base.loader);
  if (sha256!==base.loaderSha256) throw Error("snapshot-shim");
  const shim={path,dev,ino,fileMode:mode,sha256};
  if (!policy) return {shim};
  const roots={roots:policy.roots.approved,transcriptRoots:policy.roots.transcripts,
    formerWriters:policy.roots.formerWriters,state:policy.roots.state};
  return {shim,roots,rootIdentities:observeApprovedRoots(policy.roots.approved)};
}

const object=(v:unknown):v is Record<string,unknown>=>!!v && typeof v==="object" && !Array.isArray(v);
const shape=(v:unknown,keys:string):v is Record<string,unknown>=>object(v) && Object.keys(v).sort().join()===keys;
const digest=(v:unknown):v is string=>typeof v==="string" && /^[a-f0-9]{64}$/.test(v);
const path=(v:unknown):v is string=>typeof v==="string" && v.length>1 && v.length<=4096 && isAbsolute(v) && resolve(v)===v && !/[\x00-\x1f\x7f]/.test(v);
const text=(v:unknown,max:number):v is string=>typeof v==="string" && v.length>0 && v.length<=max && !/[\x00-\x1f\x7f]/.test(v);
const label=(v:unknown):v is string=>typeof v==="string" && /^[A-Za-z0-9][A-Za-z0-9_.@:-]{0,254}$/.test(v);
const positive=(v:unknown):v is number=>Number.isSafeInteger(v) && Number(v)>0;
const inside=(root:string,file:string)=>{const r=relative(root,file);return r==="" || !isAbsolute(r) && r!==".." && !r.startsWith(`..${sep}`);};
const paths=(v:unknown):v is string[]=>Array.isArray(v) && v.length<=4096 && v.every(path) && new Set(v).size===v.length;
const channels=new Set(["login","retry","timer","target","router","watchdog","shell","recovery","resume","cron","side","keep"]);
function requireField(value:unknown,name:string):asserts value {if (!value) throw Error(`snapshot-${name}`);}

/** Validate every enrollment value at the serialized snapshot boundary. */
export function checkEnrollmentFacts(f:unknown,bound:{run:string;core:string}):asserts f is EnrollmentFacts {
  requireField(object(f),"enrollment");
  const managers=f.managers;
  requireField(shape(managers,"expected,owner,route") && shape(managers.route,"coreId,socket") &&
    managers.route.coreId===bound.core && path(managers.route.socket) && Array.isArray(managers.expected) && managers.expected.length<=4096 &&
    (managers.owner===null || shape(managers.owner,"birth,label,pid") && managers.owner.label===`com.spider.deploy.${bound.run}` &&
      positive(managers.owner.pid) && text(managers.owner.birth,256)),"managers");
  requireField(object(f.managerInventory) && Array.isArray(f.managerInventory.units) && Array.isArray(f.managerInventory.listed),"managers");
  requireField(Array.isArray(f.jobs) && f.jobs.length>0 && f.jobs.length<=32,"managers");
  const jobLabels=new Set<string>();
  for (const job of f.jobs) {
    requireField(shape(job,"active,birth,definitionSha256,label,mode,node,path,pid") && digest(job.definitionSha256) &&
      path(job.node) && text(job.path,8192) && job.path.split(":").every(path) &&
      (job.active===true && positive(job.pid) && text(job.birth,256) || job.active===false && job.pid===null && job.birth===null),"managers");
    const hub=job.mode==="hub" && typeof job.label==="string" && /^com\.spider\.roam\.hub(?:\.[0-9a-f]{16})?$/.test(job.label) ||
      job.mode==="hub-v0" && typeof job.label==="string" && /^com\.spider\.roam\.hub-v0(?:\.[0-9a-f]{16})?$/.test(job.label);
    const box=job.mode==="supervisor" && job.label==="spider-roam-supervisor.service" ||
      job.mode==="supervisor-v0" && job.label==="spider-roam-supervisor-v0.service";
    requireField((managers.owner===null ? box : hub) && typeof job.label==="string" && !jobLabels.has(job.label),"managers");
    jobLabels.add(job.label);
  }
  const seen=new Set<string>();
  for (const row of managers.expected) {
    requireField(object(row) && (shape(row,"channel,definition,label,owned") && row.owned===true ||
      shape(row,"channel,definition,label,unrelated") && digest(row.unrelated)) &&
      typeof row.channel==="string" && channels.has(row.channel) && label(row.label) && digest(row.definition),"managers");
    const key=`${row.channel}:${row.label}`;
    requireField(!seen.has(key),"managers");seen.add(key);
  }
  const roots=f.roots;
  requireField(shape(roots,"formerWriters,roots,state,transcriptRoots") && paths(roots.roots) && roots.roots.length>0 &&
    paths(roots.transcriptRoots) && paths(roots.state) && Array.isArray(roots.formerWriters) && roots.formerWriters.length<=4096,"roots");
  requireField(matchApprovedRoots(roots.roots,f.rootIdentities),"roots");
  const approvedRoots=roots.roots;
  const covered=(p:string)=>approvedRoots.some(root=>inside(root,p));
  requireField(roots.transcriptRoots.every(covered) && roots.state.every(covered),"roots");
  const writers=new Set<string>();
  for (const row of roots.formerWriters) {
    requireField(object(row) && (shape(row,"path,scope") || shape(row,"path,project,scope")) && path(row.path) && covered(row.path) &&
      (row.scope==="worktree" || row.scope==="repo") && (!Object.hasOwn(row,"project") || path(row.project) && covered(row.project)),"roots");
    const key=JSON.stringify([row.scope,row.path,row.project ?? null]);
    requireField(!writers.has(key),"roots");writers.add(key);
  }
  const installed=f.installed;
  requireField(object(installed),"installed");
  const installedKeys=Object.keys(installed).sort().join();
  requireField((installedKeys==="archiveSha256,bundleSha256,handler,packageDir,treeSha256" ||
      installedKeys==="archiveSha256,bundleSha256,handler,packageDir,publishedSha256,treeSha256" && digest(installed.publishedSha256)) &&
    path(installed.packageDir) && digest(installed.treeSha256) && digest(installed.archiveSha256) && digest(installed.bundleSha256) &&
    (managers.owner===null || digest(installed.publishedSha256)) &&
    shape(installed.handler,"entry,entrySha256,node,nodeSha256") && path(installed.handler.entry) && path(installed.handler.node) &&
    digest(installed.handler.entrySha256) && digest(installed.handler.nodeSha256) && f.activeCli===join(installed.packageDir,"dist/roam/cli.mjs"),"installed");
  const inspection=f.staticInspection;
  requireField(shape(inspection,"entry,entrySha256,exit,node,nodeSha256,nodeVersion,stdoutSha256,version") &&
    typeof inspection.version==="string" && /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(inspection.version) &&
    isReleaseBuild(f.activeBuild) && parseBuildId(f.activeBuild.split("\n")[0])?.version===inspection.version &&
    inspection.entry===installed.handler.entry && inspection.entry===f.activeCli && inspection.entrySha256===installed.handler.entrySha256 &&
    inspection.entrySha256===f.activeSha256 && inspection.node===installed.handler.node && inspection.nodeSha256===installed.handler.nodeSha256 &&
    typeof inspection.nodeVersion==="string" && /^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(inspection.nodeVersion) && inspection.exit===0 &&
    inspection.stdoutSha256===createHash("sha256").update(`${inspection.nodeVersion}\n`).digest("hex"),"inspection");
  const readiness=f.readiness;
  requireField(shape(readiness,"candidate,fixture,inspection,newShim,newShimSha256,sha256") && path(readiness.fixture) &&
    path(readiness.candidate) && path(readiness.newShim) && digest(readiness.sha256) && digest(readiness.inspection) && digest(readiness.newShimSha256),"readiness");
  const shim=f.shim;
  requireField((shape(shim,"dev,fileMode,ino,mode,path,sha256") || shape(shim,"dev,fileMode,ino,mode,path,sha256,tree") &&
      typeof shim.tree==="string" && Buffer.byteLength(shim.tree)<=1048576) && (shim.mode==="active" || shim.mode==="inert") &&
    path(shim.path) && shim.path===f.loader && digest(shim.sha256) && shim.sha256===f.loaderSha256 &&
    typeof shim.dev==="string" && /^(0|[1-9][0-9]*)$/.test(shim.dev) && shim.dev.length<=32 &&
    typeof shim.ino==="string" && /^[1-9][0-9]*$/.test(shim.ino) && shim.ino.length<=32 &&
    Number.isInteger(shim.fileMode) && Number(shim.fileMode)>=0 && Number(shim.fileMode)<=0o777 && !(Number(shim.fileMode)&0o022),"shim");
}
