import type { ComposedSite } from "./deploy-composed-site";
export type { ComposedSite } from "./deploy-composed-site";
import { isDeepStrictEqual } from "node:util";
import { lstatSync } from "node:fs";
import { dirname } from "node:path";
import { artifactPath, encodeRequest, isArtifact, parseRequest, type Request } from "./deploy-wire";
import { privateDirectory, publishEvidence } from "./fleet-observe";
import { migrationJournal, validMigrationSpec, type MigrationJournal, type MigrationPorts, type MigrationSpec, type Pin } from "./fleet-migration";
import { driverJournal, type DriverJournal, type DriverEffects } from "./fleet-driver-journal";
import { createReadStream } from "node:fs";
import type { RetainedCut } from "./deploy-cut-approval";
import type { Release } from "./deploy-release";
import type { PlatformIndex } from "./deploy-stage";
import type { DriverPorts, SitePipeline } from "./deploy-driver";
import { workerFor, type FleetRun } from "./fleet-record";
import { selectedSocket } from "@spider/herdr/client/parse";
import { localMachineLabel } from "../../herdr/src/machine-label";
import { loadHerdrConfig } from "./host-config";
import { readLocalRoamIdentity } from "./local-identity";
import { deployEnv, readRoute, readOwnerInput } from "./deploy-owner";
import { dispatchOptions, dispatchPeers, matchesDispatchCore } from "./peer-policy";
import { readPeerRevocation } from "./revocation";
import { observeProvisionRoute } from "./transport";
import { openStagingRoute } from "./deploy-route";
import { privateBytes } from "./fleet-observe";
import { readApproval, readRelease } from "./deploy-release";
import { approvedWorkers } from "./deploy-preflight";
import { readPlatforms, stageInput } from "./deploy-stage";
import { applyTrial, retainedRunCut } from "./deploy-approve";
import { strictFleetJson } from "./deploy-wire";
import { createHash } from "node:crypto";
import { isAbsolute, join, resolve } from "node:path";
import type { MachineId } from "@spider/db-core/roam/types";
import type { Peer } from "./contracts";
import { localJobs, type SettleContext } from "./deploy-action";
import type { Approval } from "./deploy-release";
import type { DeployRoute } from "./deploy-route";
import { verifyLocalStage, verifyStage } from "./deploy-stage";
import { canonicalJson, type Site, type Stage } from "./deploy-wire";
import { workerPins } from "./fleet-record";
import { isMachineId } from "./machine-id";

export type EnrolledMachine = {id:MachineId; alias:string; root:string; agentDir:string; core:string};
export type SiteMaterial = {
  approval:Approval;
  hub:Pick<EnrolledMachine,"root"|"agentDir"|"core">;
  peers:readonly Peer[];
  enrollment:readonly EnrolledMachine[];
  workers:ReadonlyMap<MachineId,Stage>;
  pins:ReturnType<typeof workerPins>;
};
const same = (a:unknown,b:unknown) => canonicalJson(a) === canonicalJson(b);
const hash = (bytes:Buffer|string) => createHash("sha256").update(bytes).digest("hex");
const absolute = (path:string|undefined):path is string => !!path && path !== "/" && isAbsolute(path) && resolve(path) === path && !/[\x00-\x1f\x7f]/.test(path);
const coreId = (id:string) => typeof id === "string" && /^[a-z0-9][a-z0-9_.:-]{0,255}$/i.test(id);
export class SiteHold extends Error {
  constructor(readonly machine:MachineId) { super(`HOLD ${isMachineId(machine) ? machine : "unknown"}`); }
}
function requireSite(machine:MachineId,ok:unknown):asserts ok { if (!ok) throw new SiteHold(machine); }

/** Peer.core names an executable. Only an exact inventory lookup supplies a core identity. */
export async function observeEnrollment(peers:readonly Peer[],observe:(alias:string)=>Promise<{local:string;remote:string}>):Promise<(EnrolledMachine & {local:string})[]> {
  const rows = await Promise.all(peers.map(async peer=>{
    const {machineId:id,globalRoot:root,agentDir,alias} = peer;
    requireSite(id,isMachineId(id) && absolute(root) && absolute(agentDir) && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(alias));
    try {
      const {local,remote:core} = await observe(alias);
      requireSite(id,coreId(local) && coreId(core) && local !== core);
      return {id,root,agentDir,alias,core,local};
    } catch {throw new SiteHold(id);}
  }));
  const cores = new Set<string>();
  for (const row of rows) {
    requireSite(row.id,row.local === rows[0].local && !cores.has(row.core));
    cores.add(row.core);
  }
  return rows;
}

type OpenRoute = (peer:Peer,core:{local:string;remote:string})=>Promise<DeployRoute>;
/** Validate the complete set before allowing any route to open. */
export async function composeSites(material:SiteMaterial,open:OpenRoute):Promise<ReadonlyMap<MachineId,ComposedSite>> {
  const {approval:a,hub,peers,enrollment,workers,pins} = structuredClone(material);
  const ids = [a.hub,...a.peers.map(p=>p.uuid)];
  requireSite(a.hub,isMachineId(a.attempt) && new Set(ids).size===8 && ids.length===8 && coreId(hub.core));
  const origins = workerPins(a.attempt,pins.workers).bootstrap;
  const seen = new Set<string>();
  const plans = ids.map(machine=>{
    const local = machine===a.hub, row = enrollment.find(m=>m.id===machine);
    const peer = local ? null : peers.find(p=>p.machineId===machine);
    const core = local ? hub.core : a.peers.find(p=>p.uuid===machine)?.core;
    requireSite(machine,isMachineId(machine) && row && (local || peer) && core && coreId(core) && core===row.core && !seen.has(core));
    seen.add(core);
    const root = peer ? peer.globalRoot : hub.root, agentDir = peer ? peer.agentDir : hub.agentDir;
    requireSite(machine,absolute(root) && absolute(agentDir) && row.root===root && row.agentDir===agentDir && (!peer || peer.alias===row.alias));
    const site:Site = {machine,role:local?"hub":"box",root,agentDir,runDir:join(root,"roam/deploy/runs")};
    const stage=workers.get(machine), digest=pins.workers[machine];
    requireSite(machine,stage && /^[a-f0-9]{64}$/.test(digest) && stage.workerSha256===digest && stage.archiveSha256===a.archiveSha256 &&
      stage.node?.path===(peer?.node ?? process.execPath) && absolute(stage.node.path) && /^[a-f0-9]{64}$/.test(stage.node.sha256) &&
      stage.manifest?.artifact?.name==="tree.json" && stage.manifest.artifact.sha256===digest && Number.isSafeInteger(stage.manifest.artifact.bytes) &&
      stage.manifest.artifact.bytes>0 && stage.manifest.artifact.bytes<=4194304 && pins.bootstrap[machine] &&
      same(stage.manifest.from,origins[machine]) && same(pins.bootstrap[machine],origins[machine]));
    return {machine,site,peer:peer ?? null,core,stage};
  });
  requireSite(a.hub,peers.length===7 && enrollment.length===8 && workers.size===8 && Object.keys(pins.workers).length===8 && Object.keys(pins.bootstrap).length===8);
  const sites = new Map<MachineId,ComposedSite>();
  for (const {machine,site,peer,core,stage} of plans) {
    try {
      const route=peer ? await open({...peer},{local:hub.core,remote:core}) : null;
      requireSite(machine,!!route===!!peer);
      const ctx:SettleContext={site,stage,verify:verifyStage,local:peer ? null : localJobs(verifyLocalStage)};
      sites.set(machine,{ctx,route,core,peer});
    } catch {throw new SiteHold(machine);}
  }
  return sites;
}

export async function observedScope(root:string,socket:string=selectedSocket(process.env)):Promise<Required<import("./deploy-cli").EnrolledScope>> {
  const config=readLocalRoamIdentity(root), herdr=loadHerdrConfig(root), hub=config.machineId;
  requireSite(hub,config.enabled && config.role==="hub" && config.hubMachineId===hub && config.peers.length===7);
  const local=herdr.machines.filter(m=>m.globalRoot===root);
  const alias=config.intercom.machineAlias ?? (local.length===1 ? String(local[0].name) : localMachineLabel().replace(/[\p{C}\u2028\u2029]/gu,"?").slice(0,128));
  requireSite(hub,alias && absolute(herdr.agentDirectory));
  if (config.peers.some(peer=>peer.alias.toLowerCase()===alias.toLowerCase())) {
    const hold=new SiteHold(hub);
    hold.message+=` duplicate alias ${JSON.stringify(alias.replace(/[\p{C}\u2028\u2029]/gu,"?").slice(0,128))}`;
    throw hold;
  }
  const eligible=dispatchPeers(config);
  for (const peer of config.peers) requireSite(peer.machineId,eligible.includes(peer) && !readPeerRevocation(root,peer.machineId));
  const options={binary:herdr.core.binary,env:{...process.env,HC_SOCKET:socket}};
  const rows=await observeEnrollment(config.peers,async alias=>{
    const route=await observeProvisionRoute(options,alias);
    if (config.peerPolicySha256!==undefined && !matchesDispatchCore(config,alias,route.remote)) throw Error("core-changed");
    return route;
  });
  const enrollment:EnrolledMachine[]=[{id:hub,alias,core:rows[0].local,root,agentDir:herdr.agentDirectory},...rows.map(({local:_,...row})=>row)];
  const cohort=enrollment.map(m=>m.alias).sort();
  requireSite(hub,new Set(cohort.map(name=>name.toLowerCase())).size===8 && new Set(enrollment.map(m=>m.id)).size===8);
  return {hub,cohort,peers:rows.map(({id:uuid,core})=>({uuid,core})),enrollment};
}

type DriverServices = Pick<DriverPorts,"providers"|"settlePause"|"checkIn"|"report"|"preconditions"|"phases">;
type SiteOperations = Omit<SitePipeline,"ctx"|"route"|"cut">;
export function composeDriver(run:FleetRun,members:ReadonlyMap<MachineId,ComposedSite>,services:DriverServices,
  operations:(member:ComposedSite)=>SiteOperations,migration?:Pick<Extract<DriverPorts,{cut:unknown}>,"cut"|"journal"|"migration">):DriverPorts {
  const {spec}=run;
  requireSite(spec.hub,members.size===8 && spec.machines.length===8 && (spec.version===3)===!!migration);
  const sites=new Map<MachineId,SitePipeline>();
  for (const id of spec.machines) {
    const member=members.get(id), local=id===spec.hub;
    requireSite(id,member && member.ctx.site.machine===id && (member.ctx.site.role==="hub")===local && (member.route===null)===local &&
      !!member.ctx.local===local && member.ctx.stage.workerSha256===workerFor(run,id) && member.ctx.stage.archiveSha256===spec.archiveSha256 &&
      same(member.ctx.stage.manifest.from,spec.bootstrap[id]));
    sites.set(id,{...operations(member),ctx:member.ctx,route:member.route,cut:migration?.cut});
  }
  return migration ? {...migration,...services,sites} : {...services,sites};
}

export type ApplyAuthority={trial:Awaited<ReturnType<typeof applyTrial>>;operation:'migration';migration:import('./deploy-approve').MigrationApproval;marker:unknown};
export type OwnerDeployment = {
  apply?:ApplyAuthority;
  approval:Approval; release:Release; archive:string; index:PlatformIndex; retained:RetainedCut|null;
  platforms:ReadonlyMap<MachineId,string>; sites:ReadonlyMap<MachineId,ComposedSite>; pins:SiteMaterial["pins"];
};

async function nodeDigest(peer:Peer|null,route:DeployRoute|null):Promise<string> {
  if (peer && route) {
    const result=await route.runShort(peer,["/usr/bin/sha256sum","-z","--",peer.node]);
    const value=result.stdout.subarray(0,64).toString();
    requireSite(peer.machineId,!result.hcError && result.exit===0 && result.signal===null && /^[0-9a-f]{64}$/.test(value) &&
      result.stdout.equals(Buffer.from(`${value}  ${peer.node}\0`)));
    return value;
  }
  const sha=createHash("sha256");
  for await (const part of createReadStream(process.execPath)) sha.update(part);
  return sha.digest("hex");
}

/** The owner has no replacement inputs. Re-read the approved bytes and live enrollment on every invocation. */
export async function openDeployment(root:string,run:string):Promise<OwnerDeployment> {
  const active=await readOwnerInput(root,run), {hub,archiveSha256}=active.approval;
  const base=join(root,"roam/deploy"), archive=join(base,"releases",archiveSha256,"package.tgz");
  const approval=await readApproval(root,archiveSha256), release=await readRelease(archive,root);
  requireSite(hub,same(active,{approval,release}) && approval.attempt===run && approval.peers.length===7);
  const marker=privateBytes(join(base,"approval-attempts",`${run}.json`),4096);
  requireSite(hub,marker.equals(Buffer.from(canonicalJson({version:1,attempt:run,archiveSha256}))));
  const binding=strictFleetJson(privateBytes(join(base,"approval-bindings",`${run}.json`),1048576)) as {
    version:number;approval:Approval;releaseSha256:string;operation:string;cohort:string[];migration:import("./deploy-approve").MigrationApproval|null};
  requireSite(hub,binding.version===1 && same(binding.approval,approval) && binding.releaseSha256===release.releaseSha256 &&
    (binding.operation==="compatible" && binding.migration===null || binding.operation==="trial" && binding.migration?.mode==="trial" ||
      binding.operation==="migration" && binding.migration?.mode==="apply"));
  const retained=binding.migration ? retainedRunCut(root,approval) : null;
  let apply:ApplyAuthority|undefined;
  if (retained && binding.migration) {
    const {cut,context}=retained, m=binding.migration;
    if (cut.mode==="apply") apply={trial:await applyTrial(root,approval),operation:'migration',migration:m,marker:strictFleetJson(marker)};
    requireSite(hub,cut.attempt===run && cut.release===release.releaseSha256 && cut.mode===m.mode && cut.scope===m.scopeSha256 &&
      same(cut.window,m.window) && cut.environment===m.environment && hash(canonicalJson(context))===m.contextSha256 && context.successor===null);
  }
  const route=await readRoute(root,run), current=await observedScope(root,route.socket);
  const snapshot=strictFleetJson(privateBytes(join(base,"approval-bindings",`${run}.enrollment.json`),1048576)) as {approval:Approval;enrollment:EnrolledMachine[]};
  requireSite(hub,same(snapshot.approval,approval) && snapshot.enrollment.length===8 && current.hub===hub && current.enrollment[0].core===route.coreId &&
    same(current.cohort,binding.cohort));
  for (const row of snapshot.enrollment) {
    requireSite(row.id,current.enrollment.some(m=>same(m,row)) && (row.id===hub || approval.peers.some(p=>p.uuid===row.id && p.core===row.core)) &&
      (!retained || retained.scope.cohort.some(m=>m.id===row.id && m.core===row.core)));
  }
  const config=readLocalRoamIdentity(root), herdr=loadHerdrConfig(root);
  const local:Site={machine:hub,root,role:"hub",agentDir:herdr.agentDirectory,runDir:join(base,"runs")};
  const options=dispatchOptions(config,herdr.core.binary,{...deployEnv(local),HC_SOCKET:route.socket});
  const index=await readPlatforms(archive), platforms=new Map<MachineId,string>(), routes=new Map<MachineId,DeployRoute>();
  const workers=new Map<MachineId,Stage>();
  const nodes=new Map<MachineId,Stage["node"]>();
  await Promise.all(snapshot.enrollment.map(async row=>{
    const id=row.id, peer=config.peers.find(p=>p.machineId===id) ?? null;
    requireSite(id,id===hub ? !peer && row.root===root && row.agentDir===local.agentDir : peer && peer.alias===row.alias &&
      peer.globalRoot===row.root && peer.agentDir===row.agentDir && !readPeerRevocation(root,id));
    try {
      const remote=peer ? await openStagingRoute(options,peer,{local:route.coreId,remote:row.core},{root,run}) : null;
      if (remote) routes.set(id,remote);
      const sha256=await nodeDigest(peer,remote);
      const matches=index.platforms.filter(p=>p.os===(peer ? "linux" : "darwin") && p.nodeSha256===sha256);
      requireSite(id,matches.length===1);
      const [platform]=matches;
      nodes.set(id,{path:peer?.node ?? process.execPath,sha256});
      platforms.set(id,`${platform.os}-${platform.arch}-${platform.abi}`);
    } catch {throw new SiteHold(id);}
  }));
  const pins=await approvedWorkers(run,release,approval,archive,platforms);
  const manifests=new Map<string,Stage["manifest"]["artifact"]>();
  for (const [id,platform] of platforms) {
    const artifact=manifests.get(platform) ?? stageInput(release,index,archive,platform,approval.platformsSha256);
    manifests.set(platform,artifact);
    workers.set(id,{archiveSha256,workerSha256:pins.workers[id],node:nodes.get(id)!,manifest:{from:pins.bootstrap[id],artifact}});
  }
  const sites=await composeSites({approval,hub:{root,agentDir:local.agentDir,core:route.coreId},peers:config.peers,
    enrollment:snapshot.enrollment,pins,workers},async peer=>routes.get(peer.machineId)!);
  requireSite(hub,same(await readRoute(root,run),route) && same(await readOwnerInput(root,run),active));
  return {approval,release,archive,index,retained,platforms,sites,pins,apply};
}

type Child = Parameters<DriverEffects["dispatch"]>[0];
export type SettleChild = (spec:MigrationSpec,child:Child,request:Request,route:DeployRoute|null,ctx:SettleContext)=>ReturnType<DriverEffects["settle"]>;
type TransportEffects = Pick<DriverEffects,"read"|"inputs"|"copy"|"dispatch"|"settle">;
const inputLimit=1048576, artifactLimit=64*inputLimit;
function immutable(path:string,bytes:Buffer) {
  privateDirectory(dirname(dirname(path)));
  privateDirectory(dirname(path));
  if (!lstatSync(path,{throwIfNoEntry:false})) publishEvidence(path,bytes);
  if (!privateBytes(path,bytes.length).equals(bytes)) throw Error("evidence-conflict");
}

/** Only the journal can grant dispatch. Settlement reconstructs the identical request without acquiring that right. */
export function migrationTransport(approved:MigrationSpec,members:ReadonlyMap<MachineId,ComposedSite>,settleChild:SettleChild):TransportEffects {
  const spec=structuredClone(approved), {hub,run}=spec;
  requireSite(hub,validMigrationSpec(spec) && run===spec.cut.attempt && members.size===8);
  function site(id:MachineId) {
    const member=members.get(id);
    requireSite(id,member && member.ctx.site.machine===id && (member.route===null)===(hub===id) &&
      member.ctx.stage.workerSha256===spec.workers[id] && same(member.ctx.stage.manifest.from,spec.bootstrap[id]));
    return member;
  }
  for (const id of spec.machines) site(id);
  const local=site(hub).ctx.site, specBytes=Buffer.from(canonicalJson(spec)), specSha256=hash(specBytes);
  const input={name:"spec.json",bytes:specBytes.length,sha256:specSha256};
  function request(child:Child):Request {
    const {target,action,parent,ordinal,revision,intentAt,step,verb,nonce,inputsSha256,worker:workerSha256}=child;
    requireSite(target,!child.result && workerSha256===spec.workers[target] && child.generation===spec.generations[target] &&
      child.input.machine===target && child.input.ref.from.run===run && (!child.document || child.document.machine===target && child.document.ref.from.run===run));
    return parseRequest(encodeRequest({version:1,run,target,action,parent,ordinal,revision,intentAt,step,verb,nonce,role:"act",specSha256,workerSha256,inputsSha256,input}));
  }
  function file(pin:Pin) {
    const {machine,ref:{artifact,from}}=pin;
    requireSite(machine,from.run===run && isArtifact(artifact) && artifact.bytes<=artifactLimit);
    // Remote artifacts are addressed by their full producer, never by content alone.
    const base=machine===hub ? local : {...local,runDir:join(local.runDir,run,"replicas",machine)};
    return artifactPath(base,run,from.action,from.slot,artifact.name);
  }
  function parents(path:string) {
    const parts=dirname(path).slice(local.runDir.length+1).split("/");
    let dir=local.runDir;
    for (const part of parts) {dir=join(dir,part);privateDirectory(dir);}
  }
  async function read(pin:Pin) {
    const member=site(pin.machine), path=file(pin), {artifact,from}=pin.ref;
    if (member.route && !lstatSync(path,{throwIfNoEntry:false})) {
      parents(path);
      await member.route.transfer("get",run,from.action,from.slot,artifact,path,artifactLimit);
    }
    const data=privateBytes(path,artifact.bytes);
    requireSite(pin.machine,data.length===artifact.bytes && hash(data)===artifact.sha256);
    return data;
  }
  async function publish(pin:Pin,bytes:Buffer,send:boolean) {
    const member=site(pin.machine), path=file(pin), {artifact,from}=pin.ref;
    parents(path);immutable(path,bytes);
    if (send && member.route) await member.route.transfer("put",run,from.action,from.slot,artifact,path,artifactLimit);
    return pin;
  }
  return {
    read,
    async inputs(parent,target,verb,bytes) {
      requireSite(target,bytes.length<=inputLimit && bytes.equals(Buffer.from(canonicalJson(strictFleetJson(bytes)))));
      const artifact={name:"inputs.json",bytes:bytes.length,sha256:hash(bytes)};
      const action=hash(canonicalJson({run,parent,target,verb,artifact}));
      return publish({machine:target,ref:{artifact,from:{run,action,slot:"inputs"}}},bytes,true);
    },
    async copy(source,to,parent) {
      requireSite(to,source.machine!==to);
      const action=hash(canonicalJson({run,parent,source,to}));
      return publish({machine:to,ref:{artifact:source.ref.artifact,from:{run,action,slot:"in"}}},await read(source),true);
    },
    async dispatch(child,channel) {
      const q=request(child), {ctx,route}=site(q.target);
      requireSite(q.target,channel.ctx===ctx && channel.route===route);
      const jobs=route ?? ctx.local;
      requireSite(q.target,jobs && !lstatSync(join(local.runDir,run,`${q.action}.revoked`),{throwIfNoEntry:false}));
      const doc=child.document ?? child.input;
      if (q.inputsSha256!==null) {
        const data=await read(doc);
        requireSite(q.target,hash(data)===q.inputsSha256 && data.length<=inputLimit);
        const artifact={name:"inputs.json",bytes:data.length,sha256:q.inputsSha256};
        await publish({machine:q.target,ref:{artifact,from:{run,action:q.action,slot:"inputs"}}},data,true);
      }
      await publish({machine:q.target,ref:{artifact:input,from:{run,action:q.action,slot:"in"}}},specBytes,true);
      requireSite(q.target,!lstatSync(join(local.runDir,run,`${q.action}.revoked`),{throwIfNoEntry:false}));
      const outbox=join(local.runDir,run,"outbox");
      privateDirectory(outbox);
      publishEvidence(join(outbox,`${q.action}.json`),encodeRequest(q));
      await jobs.startJob(ctx.site,q,ctx.stage,ctx.verify);
    },
    async settle(child,route,ctx) {
      const q=request(child), member=site(q.target);
      requireSite(q.target,member.ctx===ctx && member.route===route);
      const result=await settleChild(structuredClone(spec),child,q,route,ctx);
      requireSite(q.target,result.kind==="result" && result.action===child.action);
      if (result.outcome==="success") {
        requireSite(q.target,result.pin.machine===q.target && result.pin.ref.from.action===child.action && result.pin.ref.from.slot==="act" &&
          result.observation.from.action===child.action && /^observe-[a-f0-9]{32}$/.test(result.observation.from.slot));
        const output=await read(result.pin);await read({machine:q.target,ref:result.observation});
        if (spec.cut.mode==='apply' && child.verb==='db:plan') {
          const summary=strictFleetJson(output) as import('./deploy-ledger-plan').LedgerPlan;
          requireSite(q.target,q.target===hub && output.equals(Buffer.from(canonicalJson(summary))));
          for (const artifact of [summary.plan,summary.manifest]) await read({machine:hub,ref:{from:result.pin.ref.from,artifact}});
          return {...result,summary};
        }
      }
      return result;
    },
  };
}

export type JournalBindings = Omit<DriverEffects,keyof TransportEffects> & Pick<MigrationPorts,"verify"|"beforeIntent"|"retirement"|"confirmedRevocations"> & {settleChild:SettleChild};
export function composeJournal(spec:MigrationSpec,members:ReadonlyMap<MachineId,ComposedSite>,bindings:JournalBindings,
  bind?:(record:MigrationJournal,ports:MigrationPorts,transport:TransportEffects)=>void):DriverJournal {
  const transport=migrationTransport(spec,members,bindings.settleChild);
  const directory=join(members.get(spec.hub)!.ctx.site.runDir,spec.run);
  const ports:MigrationPorts={
    retirement:bindings.retirement,confirmedRevocations:bindings.confirmedRevocations,
    actionId(parent,machine,verb,inputSha256,ordinal){return hash(canonicalJson({parent,machine,verb,inputSha256,ordinal}));},
    verify(saved,row,source,boundary,history){
      if (!isDeepStrictEqual(saved,spec)) return false;
      const event=row.event;
      if (event.kind==="proof" && (event.expiresAt<row.at || event.expiresAt>row.at+120000)) return false;
      return bindings.verify(saved,row,source,boundary,history)===true;
    },
    async beforeIntent(state,event,at) {
      return same(state.spec,spec) && at>=spec.cut.window.start && at<spec.cut.window.end && await bindings.beforeIntent(state,event,at)===true;
    },
  };
  const record=migrationJournal(directory,spec,ports);
  bind?.(record,ports,transport);
  return driverJournal(record,{...bindings,...transport});
}
