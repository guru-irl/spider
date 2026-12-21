import {checkPublicationFacts,type PublicationFacts} from './deploy-publication-pins';
import {legacyMacRoot} from './deploy-mac-pointer';
import type {RestarterPolicy} from './deploy-ledger-policy';
import {checkWriterSnapshot,type WriterSnapshot} from './deploy-writer-enrollment';
import { inertNotice } from "./deploy-legacy-shim";
import { readPublishedRecord } from "./deploy-publication-record";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { deployEnv } from "./deploy-owner";
import { deployEnrolled, readAdmission } from "./deploy-admission";
import { statfsSync, closeSync, constants, fstatSync, lstatSync, openSync, readSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, isAbsolute, relative, sep } from "node:path";
import { userInfo } from "node:os";
import type { MachineId } from "@spider/db-core/roam/types";
import { createProcessPresence } from "@spider/herdr/sessions/presence";
import { inspectIdLock, listIdLockOwners } from "@spider/herdr/sessions/id-lock";
import { createTerminalRegistry } from "@spider/herdr/sessions/registry";
import { readSessionHeader } from "@spider/herdr/sessions/launcher";
import { invokeCli, observeCoreIdentity } from "@spider/herdr/client/hc";
import { loadHerdrConfig } from "./host-config";
import { readSelection } from "./deploy-roster";
import { sessionDigest } from "./deploy-session-digest";
import { isReleaseBuild } from "./fleet-record";
import type { MigrationSpec } from "./fleet-migration";
import { parseSession, type Session } from "./deploy-wire";
import { readMovePolicy } from "./relocate/move-policy";
import { supervisorServiceDefinition } from "./relocate/service-install";
import { hubServiceDefinition, hubServiceLabel, legacyHubServiceDefinition } from "./launchd";
import { createDeployManagerPorts, observeJobs } from "./maintenance-jobs";
import { readObservedHome, terminalPlacement } from "./deploy-processes";
import { readLocalRoamIdentity } from "./local-identity";
import { privateBytes } from "./fleet-observe";
import { isMachineId } from "./machine-id";
import { isSessionId } from "./session-id";
import type { Home } from "./fleet-record";
import { artifactPath, snapshotAction, parseSnapshot, parseReceipt, type WireReceipt, canonicalJson, strictFleetJson, type Site, type SnapshotRequest, type Job } from "./deploy-wire";

import { snapshotLimit, validSnapshots, type SnapshotMap, type SnapshotRef } from "./deploy-snapshot-map";
import {trialSuccessors,type TrialSuccessor} from './deploy-ledger-trial';
import {successorRestarters} from './deploy-restarter-policy';
import { checkEnrollmentFacts, type EnrollmentFacts } from "./deploy-snapshot-facts";
import { drainBudget, stopReservation, parseDeployPolicy, type DeployMachinePolicy } from "./deploy-ledger-policy";
import { matchManagerInventory, legacyIdentity, priorPackage } from "./deploy-site-producers";
export { snapshotLimit, validSnapshots, type SnapshotMap, type SnapshotRef } from "./deploy-snapshot-map";
const hash=(bytes:Buffer|string)=>createHash("sha256").update(bytes).digest("hex");
const keys=(v:unknown,names:string):v is Record<string,unknown>=>!!v && typeof v==="object" && !Array.isArray(v) && Object.keys(v).sort().join()===names;
export function encodeSnapshots(value:unknown,run:string,machines:readonly MachineId[]):Buffer {
  if (!validSnapshots(value,run,machines)) throw Error("snapshot-invalid");
  return Buffer.from(canonicalJson(value));
}
export function parseSnapshots(bytes:Buffer,run:string,machines:readonly MachineId[]):SnapshotMap {
  if (bytes.length>snapshotLimit) throw Error("snapshot-invalid");
  const value=strictFleetJson(bytes);
  if (!validSnapshots(value,run,machines) || !bytes.equals(encodeSnapshots(value,run,machines))) throw Error("snapshot-invalid");
  return value;
}

export type SnapshotSpec = MigrationSpec & {snapshots?:SnapshotMap};
export function withSnapshots(spec:MigrationSpec,refs:unknown):MigrationSpec & {snapshots:SnapshotMap} {
  if (spec.version!==3 || spec.run!==spec.cut.attempt || spec.run!==spec.cutPin.attempt ||
      !validSnapshots(refs,spec.run,spec.machines) || !validSnapshots(refs,spec.run,Object.keys(spec.cut.old))) throw Error("snapshot-invalid");
  return {...spec,snapshots:structuredClone(refs)};
}

export type SiteMeasures = {freeBytes:number;safetyBytes:number;priorGeneration:number;detachedPath:string};
export function reservePolicy(bytes:Buffer,expected:string,machines:readonly MachineId[]):Record<MachineId,number> {
  if (hash(bytes)!==expected || bytes.length>snapshotLimit) throw Error('reserve-digest');
  const policy=parseDeployPolicy(bytes);
  if (!keys(policy.machines,[...machines].sort().join()) || !machines.every(isMachineId)) throw Error('reserve-invalid');
  return Object.fromEntries(machines.map(m=>[m,policy.machines[m].reserveBytes]));
}
export function checkSnapshotFields(f:Partial<SiteMeasures>,reserve:number,node:string,bound:{run:string;core:string}):asserts f is SiteMeasures & EnrollmentFacts & {jobs:readonly Job[]};
export function checkSnapshotFields(f:Partial<SiteMeasures>,reserve:number,node:string,bound?:{run:string;core:string}):asserts f is SiteMeasures;
export function checkSnapshotFields(f:Partial<SiteMeasures>,reserve:number,node:string,bound?:{run:string;core:string}):asserts f is SiteMeasures {
  if (!Number.isSafeInteger(f.freeBytes) || f.freeBytes!<0) throw Error('snapshot-freeBytes');
  if (!Number.isSafeInteger(reserve) || reserve<=0 || f.safetyBytes!==reserve) throw Error('snapshot-safetyBytes');
  if (f.freeBytes!<reserve) throw Error('space-unavailable');
  if (typeof f.detachedPath!=='string' || f.detachedPath.split(':')[0]!==dirname(node) ||
      !f.detachedPath.split(':').every(isAbsolute)) throw Error('snapshot-detachedPath');
  if (!Number.isSafeInteger(f.priorGeneration) || f.priorGeneration!<0 || !Number.isSafeInteger(f.priorGeneration!+2)) throw Error('snapshot-priorGeneration');
  if (bound) checkEnrollmentFacts(f,bound);
}
export async function measureSite(site:Site,node:string,safetyBytes:number):Promise<SiteMeasures> {
  let freeBytes:number,detachedPath:string;
  try {
    const fs=statfsSync(site.root,{bigint:true});
    freeBytes=Number(fs.bavail*fs.bsize);
  } catch {throw Error('snapshot-freeBytes');}
  try {
    const dir=dirname(node),st=lstatSync(dir),env=deployEnv(site);
    if (process.execPath!==node || realpathSync(dir)!==dir || !st.isDirectory() || st.uid!==userInfo().uid ||
        (st.mode&0o022)!==0 || !env.PATH) throw Error();
    detachedPath=env.PATH;
  } catch {throw Error('snapshot-detachedPath');}
  const admission=await readAdmission(site.root);
  if (!deployEnrolled(site.root) || admission.state!=='valid' || admission.mode!=='normal') throw Error('snapshot-priorGeneration');
  const fields={freeBytes,detachedPath,safetyBytes,priorGeneration:admission.generation};
  checkSnapshotFields(fields,safetyBytes,node);
  return fields;
}
export type SnapshotFacts = Partial<SiteMeasures> & EnrollmentFacts & {publication?:PublicationFacts;restarters:RestarterPolicy;writers:WriterSnapshot;sessions?:readonly Session[];homes:readonly Home[];rosterSha256:string;settingsSha256:string;policySha256:string;deployPolicySha256:string;configSha256:string;
  loader:string;loaderSha256:string;activeBuild:string;activeCli:string;activeSha256:string;jobs:readonly Job[]};

// Read the kernel's birth record directly; even a signal-zero probe is unnecessary.
export function snapshotBirth(pid:number):string {
  if (!Number.isSafeInteger(pid) || pid<1) throw Error("owner-unavailable");
  if (process.platform==="linux") {
    const stat=readFileSync(`/proc/${pid}/stat`,"utf8"),fields=stat.slice(stat.lastIndexOf(")")+2).split(" ");
    if (fields[0]!=="Z" && /^[0-9]+$/.test(fields[19])) return `linux:${fields[19]}`;
  } else if (process.platform==="darwin") {
    try {
      const start=execFileSync("/bin/ps",["-p",String(pid),"-o","lstart="],{encoding:"utf8",env:{LC_ALL:"C",TZ:"UTC"},maxBuffer:4096,timeout:15_000,killSignal:"SIGKILL"}).trim();
      if (start) return `posix:${start}`;
    } catch {const error=new Error("owner-unavailable");error.name="SnapshotBirthError";throw error;}
  }
  throw Error("owner-unavailable");
}

// Installed launchers can be executable or world-readable, unlike private job records.
function installed(file:string,limit:number):Buffer {
  if (!isAbsolute(file) || realpathSync(file)!==file) throw Error("snapshot-file");
  const fd=openSync(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try {
    const before=fstatSync(fd,{bigint:true});
    if (!before.isFile() || before.nlink!==1n || (before.mode&0o022n)!==0n || before.size>BigInt(limit) ||
        (before.uid!==0n && Number(before.uid)!==process.getuid?.())) throw Error("snapshot-file");
    const bytes=Buffer.alloc(Number(before.size));
    let used=0;
    while (used<bytes.length) {
      const n=readSync(fd,bytes,used,bytes.length-used,used);
      if (!n) throw Error("snapshot-file");
      used+=n;
    }
    const after=lstatSync(file,{bigint:true});
    if (before.dev!==after.dev || before.ino!==after.ino || before.ctimeNs!==after.ctimeNs || before.mtimeNs!==after.mtimeNs ||
        realpathSync(file)!==file) throw Error("snapshot-file");
    return bytes;
  } finally { closeSync(fd); }
}

// Inactive services have no live environment. Only their verified definition can supply PATH.
async function servicePaths(site:Site):Promise<Job[]> {
  const jobs=await observeJobs(site.root);
  if (!jobs.length) throw Error("snapshot-service");
  return jobs.map(job=>{
    if (job.active) return job;
    const v0=job.mode.endsWith("-v0"), directory=createDeployManagerPorts(site).directory;
    const definition=site.role==="box" ? supervisorServiceDefinition(directory,site.root,v0) :
      job.label===hubServiceLabel(site.root,v0 ? "v0" : undefined) ? hubServiceDefinition(site.root,directory,v0 ? "v0" : undefined) :
      legacyHubServiceDefinition(site.root,directory);
    if (!definition || hash(definition.text)!==job.definitionSha256) throw Error("snapshot-service");
    const pattern=site.role==="box" ? /^Environment="PATH=([^"\\]+)"$/gm : /<key>PATH<\/key>\s*<string>([^<]+)<\/string>/g;
    const matches=[...definition.text.matchAll(pattern)];
    if (matches.length!==1) throw Error("snapshot-service");
    const path=site.role==="box" ? matches[0][1].replaceAll("%%","%") :
      matches[0][1].replaceAll("&lt;","<").replaceAll("&gt;",">").replaceAll("&quot;",'"').replaceAll("&apos;","'").replaceAll("&amp;","&");
    return {...job,path};
  });
}

export async function captureSnapshot(site:Site,q:Pick<SnapshotRequest,"core"|"controller"|"run">,boot:string):Promise<Omit<SnapshotFacts,keyof EnrollmentFacts|"deployPolicySha256"|"writers"|"restarters">> {
  const root=join(site.root,"herdr"), config=readLocalRoamIdentity(site.root);
  if (config.machineId!==site.machine || config.role!==site.role || !config.enabled) throw Error("snapshot-identity");
  const locks=await listIdLockOwners(root), records=await createProcessPresence(root).list();
  const mappings=await createTerminalRegistry(root).list((_file,error)=>{throw error;});
  const sessions:Session[]=[], binary=loadHerdrConfig(site.root).core.binary;
  for (const record of records) {
    if (record.kind!=="top-level") continue;
    const id=record.sessionId, file=record.sessionFile;
    if (!isSessionId(id) || !record.build || record.build.dirty || !file || record.mode!=="tui" || record.extensionArguments.length ||
        sessions.some(s=>s.home.sessionId===id) || snapshotBirth(record.pid)!==record.startIdentity ||
        locks.filter(l=>l.sessionId===id && l.bootId===boot && l.identity.pid===record.pid && l.identity.startIdentity===record.startIdentity).length!==1) throw Error("snapshot-owner");
    const matches=mappings.filter(m=>m.owner.sessionId===id && m.owner.terminal.address===record.hcAddress);
    if (matches.length!==1 || matches[0].environment.agentDirectory!==site.agentDir) throw Error("snapshot-terminal");
    const {terminal,cwd,sessionFile}=matches[0].owner;
    if (terminal.coreId!==q.core || file!==sessionFile || realpathSync(cwd)!==cwd || realpathSync(file)!==file) throw Error("snapshot-terminal");
    const env={...process.env,HC_SOCKET:terminal.socket,HC_SESSION:terminal.sessionNamespace,PI_CODING_AGENT_DIR:site.agentDir};
    const core=await observeCoreIdentity(binary,env,{timeoutMs:5000});
    if (core.coreId!==q.core || core.socket!==terminal.socket || core.sessionNamespace!==terminal.sessionNamespace) throw Error("snapshot-terminal");
    const pane=await invokeCli(binary,["get",terminal.address,"--json"],env,snapshotLimit,undefined,{timeoutMs:5000}) as Record<string,unknown>;
    if (pane.state!=="live" || pane.address!==terminal.address || !Number.isSafeInteger(pane.pid) || Number(pane.pid)<1 || !pane.identity) throw Error("snapshot-terminal");
    const header=await readSessionHeader(file), home=await readObservedHome(site,record), lock=await inspectIdLock(root,id);
    if (header.id!==id || header.cwd!==cwd || !home || !lock || lock.pendingOperationId!==null || lock.bootId!==boot ||
        lock.identity.pid!==record.pid || lock.identity.startIdentity!==record.startIdentity || snapshotBirth(record.pid)!==record.startIdentity) throw Error("snapshot-owner");
    const placement=terminalPlacement(pane.labels);
    if(!placement)throw Error('snapshot-terminal');
    const selection=readSelection(file,record.selection as Parameters<typeof readSelection>[1]);
    sessions.push(parseSession({home:{...home,role:id===q.controller ? "controller" : home.role},kind:home.epoch===null ? "resident" : "managed",
      launcher:pane.pid===record.pid ? "herdr-pane" : "herdr-shell-child",uid:process.getuid?.(),createdAt:pane.created_ms,boot,
      core:q.core,terminal:terminal.terminalId,placement,cwd,file,...selection}));
  }
  const homes=sessions.map(s=>s.home).sort((a,b)=>a.sessionId.localeCompare(b.sessionId));
  if (locks.length!==homes.length || homes.some(h=>h.role==="controller")!==(site.role==="hub")) throw Error("snapshot-owner");
  const loader=join(site.agentDir,"extensions/spider.ts"), shim=installed(loader,snapshotLimit);
  let bundle:unknown;
  if (shim.equals(inertNotice(q.run))) {
    const prior=priorPackage(site);
    if(prior)bundle=join(prior,"dist/extension.js");
    else {
      const record=await readPublishedRecord(site,{mode:"inert",run:q.run});
      const root=dirname(dirname(record.path));
      bundle=join(root,site.role==="hub"?"":"node_modules/@guru-irl/spider","dist/extension.js");
    }
  } else {
    const lines=new TextDecoder("utf-8",{fatal:true}).decode(shim).split("\n");
    if (lines[0]!=="// spider STABLE shim, generated from scripts/extension-shim.mjs.") throw Error("snapshot-loader");
    const rows=lines.filter(line=>line.startsWith("  const bundle = "));
    if (rows.length!==1 || !rows[0].endsWith(";")) throw Error("snapshot-loader");
    bundle=strictFleetJson(Buffer.from(rows[0].slice("  const bundle = ".length,-1)));
  }
  if(site.role==='hub' && bundle===join(legacyMacRoot(),'dist/extension.js') && lstatSync(legacyMacRoot()).isSymbolicLink()){
    const active=await readPublishedRecord(site);
    bundle=join(dirname(dirname(active.path)),'dist/extension.js');
  }
  if (typeof bundle!=="string" || !isAbsolute(bundle) || !bundle.endsWith("/dist/extension.js") || realpathSync(bundle)!==bundle) throw Error("snapshot-loader");
  if (site.role==="box" && strictFleetJson(privateBytes(join(site.root,"roam/active-release.json"),4096))!==dirname(dirname(bundle))) throw Error("snapshot-loader");
  const activeCli=join(dirname(bundle),"roam/cli.mjs"), header=installed(bundle,256*snapshotLimit).subarray(0,16384).toString();
  const ids=[...header.matchAll(/^\/\/ (SPIDER_BUILD_ID=[^\r\n]+)$/gm)],commits=[...header.matchAll(/^\/\/ (SPIDER_BUILD_COMMIT=[^\r\n]+)$/gm)];
  if (ids.length!==1 || commits.length!==1 || installed(`${bundle}.ready`,4096).toString().trim()!==ids[0][1]) throw Error("snapshot-build");
  const activeBuild=`${ids[0][1]}\n${commits[0][1]}`;
  if (!isReleaseBuild(activeBuild)) throw Error("snapshot-build");
  return {homes,sessions:sessions.sort((a,b)=>a.home.sessionId.localeCompare(b.home.sessionId)),rosterSha256:sessionDigest(sessions),settingsSha256:hash(privateBytes(join(site.agentDir,"settings.json"),4*snapshotLimit)),
    policySha256:readMovePolicy(site.root,userInfo().homedir).sha256,configSha256:hash(canonicalJson(config)),loader,loaderSha256:hash(shim),
    activeBuild,activeCli,activeSha256:hash(installed(activeCli,128*snapshotLimit)),jobs:await servicePaths(site)};
}

export function readSiteSnapshot(site:Site,ref:SnapshotRef,cutSha256:string,workerSha256:string,stageReceiptSha256?:string):SnapshotFacts & Pick<DeployMachinePolicy,'native'|'launches'|'macSwitch'|'quiesce'> {
  const {run,slot}=ref.from;
  if (!validSnapshots({[site.machine]:ref},run,[site.machine])) throw Error("snapshot-invalid");
  const action=snapshotAction(run,site.machine);
  const file=(name:string)=>artifactPath(site,run,action,slot,name);
  const q=parseSnapshot(privateBytes(file("request.json"),65536));
  const receipt=parseReceipt(privateBytes(file("receipt.json"),65536));
  if (stageReceiptSha256!==undefined && q.stageReceiptSha256!==stageReceiptSha256) throw Error("snapshot-readiness");
  if (q.action!==action || q.run!==run || q.target!==site.machine || q.cutSha256!==cutSha256 || q.workerSha256!==workerSha256 ||
      slot!==`observe-${q.nonce.replaceAll("-","")}` || canonicalJson(receipt.artifacts)!==canonicalJson([ref.artifact])) throw Error("snapshot-invalid");
  const facts=verifySnapshotBytes(q,receipt,privateBytes(file(ref.artifact.name),snapshotLimit),site.root);
  // Derive from the authenticated request rather than duplicating the policy in snapshot.json.
  const {native,launches,macSwitch,quiesce}=parseDeployPolicy(Buffer.from(q.policy)).machines[site.machine];
  return {...facts,native,...(quiesce?{quiesce}:{}),...(launches?{launches}:{}),...(macSwitch?{macSwitch}:{})};
}

// Only a bounded fact name crosses the site boundary, never probe output or paths.
export const snapshotReasons:ReadonlySet<string>=new Set(['snapshot-publication','snapshot-mac-switch','snapshot-managers','snapshot-roots','snapshot-installed','snapshot-inspection',
  'snapshot-shim','snapshot-native','snapshot-policy','snapshot-node','snapshot-owner','snapshot-loader','snapshot-build','snapshot-identity',
  'snapshot-service','snapshot-sessions','snapshot-terminal','snapshot-freeBytes','snapshot-safetyBytes','snapshot-detachedPath',
  'snapshot-priorGeneration','snapshot-enrollment','space-unavailable','snapshot-limit','snapshot-capture','snapshot-writer','writer-capture-unstable','argv-ambiguous','snapshot-restarters']);
export function verifySnapshotHold(q:SnapshotRequest,receipt:WireReceipt,bytes:Buffer):never {
  const [artifact]=receipt.artifacts;
  if (receipt.run!==q.run || receipt.machine!==q.target || receipt.nonce!==q.nonce || receipt.action!==q.action || receipt.role!=="observe" ||
      receipt.workerSha256!==q.workerSha256 || receipt.outcome!=="failed" || receipt.artifacts.length!==1 || artifact.name!=="snapshot-hold.json" ||
      bytes.length>4096 || bytes.length!==artifact.bytes || hash(bytes)!==artifact.sha256) throw Error("snapshot-conflict");
  const reason=bytes.toString('utf8');
  if(!snapshotReasons.has(reason))throw Error('snapshot-conflict');
  throw Error(reason);
}

export function verifySnapshotBytes(q:SnapshotRequest,receipt:WireReceipt,bytes:Buffer,root?:string):SnapshotFacts {
  const [artifact]=receipt.artifacts;
  if (receipt.run!==q.run || receipt.machine!==q.target || receipt.nonce!==q.nonce || receipt.action!==q.action || receipt.role!=="observe" ||
      receipt.workerSha256!==q.workerSha256 || receipt.outcome!=="success" || receipt.artifacts.length!==1 || artifact.name!=="snapshot.json" ||
      bytes.length>snapshotLimit || bytes.length!==artifact.bytes || hash(bytes)!==artifact.sha256 || receipt.effectSha256!==artifact.sha256) throw Error("snapshot-conflict");
  const doc=strictFleetJson(bytes);
  if (!keys(doc,"boot,facts,request") || doc.boot!==receipt.boot || canonicalJson(doc.request)!==canonicalJson(q) ||
      !bytes.equals(Buffer.from(canonicalJson(doc)))) throw Error("snapshot-conflict");
  const required={managerInventory:'managers',jobs:'managers',roots:'roots',rootIdentities:'roots',installed:'installed',staticInspection:'inspection',shim:'shim',writers:'writer',restarters:'restarters'};
  for(const [key,reason] of Object.entries(required)) {
    if(!doc.facts || typeof doc.facts!=='object' || !Object.hasOwn(doc.facts,key))throw Error(`snapshot-${reason}`);
  }
  const fields="activeBuild,activeCli,activeSha256,configSha256,deployPolicySha256,detachedPath,freeBytes,homes,installed,jobs,loader,loaderSha256,managerInventory,policySha256,priorGeneration,"+
    (q.trial?"publication,":"")+"restarters,rootIdentities,roots,rosterSha256,safetyBytes,sessions,settingsSha256,shim,staticInspection,writers";
  if (!keys(doc.facts,fields)) throw Error("snapshot-conflict");
  if(q.trial)checkPublicationFacts(doc.facts.publication);
  if (!Array.isArray(doc.facts.sessions)) throw Error('snapshot-sessions');
  const sessions=doc.facts.sessions.map(parseSession);
  if (sessions.some(s=>s.home.machine!==q.target || s.core!==q.core) || sessionDigest(sessions)!==doc.facts.rosterSha256 ||
      canonicalJson(sessions.map(s=>s.home))!==canonicalJson(doc.facts.homes)) throw Error('snapshot-sessions');
  const policyBytes=Buffer.from(q.policy,'utf8'),policy=parseDeployPolicy(policyBytes),section=policy.machines[q.target];
  if (!section || hash(policyBytes)!==q.policySha256 || doc.facts.deployPolicySha256!==q.policySha256) throw Error('snapshot-policy');
  if(q.trial && !root)throw Error('snapshot-restarters');
  checkObservedPolicy(doc.facts,section,q.stage.node,{run:q.run,core:q.core},
    q.trial && trialSuccessors(root!,q.trial,q.target,q.policySha256));
  const facts=doc.facts as SnapshotFacts;
  checkWriterSnapshot(facts.writers,facts,receipt.boot,facts.managerInventory.uid);
  return facts;
}

/** Both the wire reader and the hub validate against their own policy copy. */
export function checkObservedPolicy(f:Partial<SiteMeasures>,section:DeployMachinePolicy,node:SnapshotRequest['stage']['node'],
  bound:{run:string;core:string},successors?:readonly TrialSuccessor[]):asserts f is SiteMeasures & EnrollmentFacts & {jobs:readonly Job[]} {
  if(section.nodePath!==node.path)throw Error('snapshot-node');
  checkSnapshotFields(f,section.reserveBytes,node.path,bound);
  const roots={roots:section.roots.approved,transcriptRoots:section.roots.transcripts,formerWriters:section.roots.formerWriters,state:section.roots.state};
  if (canonicalJson(f.roots)!==canonicalJson(roots)) throw Error('snapshot-roots');
  const {sessions,restarters}=f as SnapshotFacts;
  if(stopReservation(section.quiesce)>drainBudget)throw Error('snapshot-quiesce-budget');
  if(section.quiesce?.some(probe=>!sessions?.some(row=>row.home.sessionId===probe.session)))throw Error('snapshot-policy');
  if(successors){
    const expected=successors.map(row=>row.owner).sort((a,b)=>a.home.sessionId.localeCompare(b.home.sessionId));
    if(!sessions || canonicalJson(expected)!==canonicalJson(sessions))throw Error('snapshot-restarters');
  }
  const authorized=successors?successorRestarters(section.restarters,successors):section.restarters;
  if (canonicalJson(authorized)!==canonicalJson(restarters)) throw Error('snapshot-restarters');
  const legacy=f.installed.legacy;
  if(section.native.tree!==(legacy?.nativeRoot??f.installed.packageDir) ||
      legacy && hash(canonicalJson(section.native))!==legacy.nativeSha256)throw Error('snapshot-native');
  if(legacy ? !section.legacy || canonicalJson(legacyIdentity(f.installed,f.staticInspection))!==canonicalJson(section.legacy) : section.legacy)
    throw Error('snapshot-installed');
  const {managerInventory}=f;
  if (!matchManagerInventory(section.managers,managerInventory) || f.jobs.some(job=>{
    const unit=managerInventory.units.find(row=>row.id===job.label);
    return !unit || unit.active!==job.active || unit.pid!==job.pid;
  })) throw Error('snapshot-managers');
  if (f.staticInspection.node!==node.path || f.staticInspection.nodeSha256!==node.sha256) throw Error('snapshot-inspection');
  const shim=f.shim,name=relative(f.installed.packageDir,shim.path);
  const inside=!!name && !isAbsolute(name) && name!=='..' && !name.startsWith(`..${sep}`);
  if (inside) {
    if (typeof shim.tree!=='string' || hash(shim.tree)!==f.installed.treeSha256) throw Error('snapshot-shim');
    const tree=strictFleetJson(Buffer.from(shim.tree));
    if (!keys(tree,'entries,version') || tree.version!==1 || !Array.isArray(tree.entries) ||
        canonicalJson(tree)!==shim.tree) throw Error('snapshot-shim');
    const entries=tree.entries.filter(row=>keys(row,'exec,kind,mode,path,sha256') && row.path===name.split(sep).join('/'));
    if (entries.length!==1 || entries[0].kind!=='file' || entries[0].sha256!==shim.sha256) throw Error('snapshot-shim');
  } else if (shim.tree!==undefined || !section.shim || section.shim.path!==shim.path || section.shim.sha256!==shim.sha256) throw Error('snapshot-shim');
  if (section.shim && (section.shim.path!==shim.path || section.shim.sha256!==shim.sha256)) throw Error('snapshot-shim');
}
