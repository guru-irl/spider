import {confirmedOwnerHold} from './deploy-owner-quiesce';
import {capturePublication} from './deploy-publication-pins';
import {namedRestarterHold} from './deploy-restarter-check';
import {confirmedPauseHold} from './deploy-pause-hold';
import {checkNativePolicy} from './deploy-native-policy';
import {observeRestarterPolicy} from './deploy-policy-observe';
import {checkMacSwitch} from './deploy-mac-switch';
import {trialSuccessors} from './deploy-ledger-trial';
import {checkRestarters,successorRestarters} from './deploy-restarter-policy';
import {captureWriters} from './deploy-writer-enrollment';
import {withStartedWorker} from './deploy-started-worker';
import { inertNotice } from "./deploy-legacy-shim";
import { withProcessLock, writePrivateJson } from '@spider/herdr/sessions/registry';
import { privateDirectory } from './fleet-observe';
import { validMigrationSpec, type MigrationLog, type MigrationSpec } from './fleet-migration';
import { deliveryLimit, trialLimit, trialNonce, trialAction, trialArgv, parseTrialInput, parseTrialResponse, serviceHold, brokerHold, parseTrialRequest, isTrialHead,
  type TrialHead, type TrialInputs, type TrialOutputs, type TrialHandlers, type TrialVerb, type TrialRequest, type Stage } from './deploy-wire';
import { withApplyStopWorker, withTrialWorker, type ApplyStopWorker, type TrialGrant } from "./deploy-trial-worker";
import { spawn } from "node:child_process";
import { lstatSync } from "node:fs";
import { verifyLocalStage } from "./deploy-stage";
import { snapshotReasons, measureSite, captureSnapshot, checkSnapshotFields, snapshotBirth, snapshotLimit, validSnapshots, readSiteSnapshot, type SnapshotFacts, type SnapshotRef } from "./deploy-snapshot";
import { collectSnapshotFacts } from "./deploy-snapshot-facts";
import { parseDeployPolicy } from "./deploy-ledger-policy";
import { matchManagerInventory, observeInstalled, observeManagerInventory, observeShimMode, pinnedNodeVersionRunner } from "./deploy-site-producers";
import { createDeployManagerPorts } from "./maintenance-jobs";
import { createCoreProbe, proveCoreDirectory } from "./deploy-inhibit";
import { parseSnapshot, snapshotAction, snapshotArgv, type SnapshotRequest } from "./deploy-wire";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fsyncSync, linkSync, openSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { localBootId } from "@spider/herdr/sessions/id-lock";
import { processStartIdentity } from "@spider/herdr/jobs/handoff";
import { execute, readInputs, resolveContinuation, successReceipt, failureReceipt, holdReceipt } from "./deploy-action";
import { productionProviders, type ProductionProviderDependencies } from "./deploy-site";
import { restoreBeforePublication, restoreRestartProvider, withRestoreInputs, type RestoreBindings } from "./deploy-restore";
import type { ContinuationVerdict, ContinuationVerifier } from "./deploy-continue";
import { preflightProvider } from "./deploy-preflight";
import { deployEnv } from "./deploy-owner";
import { readLocalRoamIdentity } from "./local-identity";
import { loadHerdrConfig } from "./host-config";
import { isMachineId } from "./machine-id";
import { privateBytes, publishEvidence } from "./fleet-observe";
import { workerFor, type FleetSpec } from "./fleet-record";
import { artifactPath, canonicalJson, encodeReceipt, jobArgv, jobExit, parseReceipt, parseRequest, strictFleetJson,
  type Artifact, type IO, type Provider, type Request, type Site, type Verb, type WireReceipt } from "./deploy-wire";

const hash = (bytes:Buffer) => createHash("sha256").update(bytes).digest("hex");
export type ExecutedResult = Artifact & {artifacts:readonly Artifact[]};
export type ReceiptWriter = {
  success(site:Site,request:Request,result:ExecutedResult,boot:string):WireReceipt;
  failure(site:Site,request:Request,boot:string):WireReceipt;
  hold(site:Site,request:Request,boot:string):WireReceipt;
};

const receiptWriter:ReceiptWriter = {success:successReceipt,failure:failureReceipt,hold:holdReceipt};
export type JobBindings = {
  continuation?:ContinuationVerifier;
  restore?(site:Site,q:Request,verdict?:ContinuationVerdict):Promise<RestoreBindings | null>;
};
export type ProductionJobBindings = JobBindings & {providers:ProductionProviderDependencies; migration?:ReadonlyMap<Verb,Provider>};

export function withMigrationStopWorker<T>(site:Site,grant:TrialGrant,work:(worker:ApplyStopWorker)=>Promise<T>):Promise<T> {
  return grant.approved.cut.mode==='apply' ? withApplyStopWorker(site,grant,work) : withTrialWorker(site,grant,work);
}

export async function runDeployJobEntry(args:readonly string[],io:IO,stdin:Buffer = Buffer.alloc(0),writer:ReceiptWriter = receiptWriter,bindings?:ProductionJobBindings | TrialJobSource):Promise<number> {
  if (args.length !== 12 || args[0] !== "--role" || !["act","observe"].includes(args[1]) || args[2] !== "--run" ||
      !isMachineId(args[3]) || args[4] !== "--action" || !/^[0-9a-f]{64}$/.test(args[5]) || args[6] !== "--root" ||
      !isAbsolute(args[7]) || resolve(args[7]) !== args[7] || args[8] !== "--request" || !/^[0-9a-f]{64}$/.test(args[9]) ||
      args[10] !== "--slot" || !(args[11] === "act" || /^observe-[0-9a-f]{32}$/.test(args[11]))) return jobExit.invalid;
  try {
    const root = args[7], local = readLocalRoamIdentity(root), herdr = loadHerdrConfig(root);
    const site:Site = {root,agentDir:herdr.agentDirectory,machine:local.machineId,role:local.role,runDir:join(root,"roam","deploy","runs")};
    const env = deployEnv(site);
    for (const key of Object.keys(process.env)) if (!Object.hasOwn(env,key)) delete process.env[key];
    for (const [key,value] of Object.entries(env)) if (value !== undefined) process.env[key] = value;
    if (args[1]==='act' && args[11]==='act') {
      const value=strictFleetJson(privateBytes(artifactPath(site,args[3],args[5],args[11],'request.json'),65536));
      if (value && typeof value==='object' && Object.hasOwn(value,'slot'))
        return await runControlJob(site,args,stdin,io,bindings && 'trial' in bindings?bindings:undefined);
    }
    if (args[5]===snapshotAction(args[3],site.machine)) {
      const q=parseSnapshot(privateBytes(artifactPath(site,args[3],args[5],args[11],"request.json"),65536));
      const [node,entry]=snapshotArgv(root,q);
      if (node!==process.execPath || entry!==process.argv[1]) return jobExit.invalid;
      return await runSnapshotJob(site,args,stdin,io);
    }
    if (!bindings && lstatSync(join(site.runDir,args[3],'site','log.json'),{throwIfNoEntry:false})) {
      const {installedJobSource}=await import('./deploy-hub-install');
      bindings=installedJobSource(site,args[3]);
      if (!bindings) return jobExit.invalid;
    }
    if (bindings && "trial" in bindings) {
      const grant=await bindings.trial(site,args[3]);
      if (grant.approved.run!==args[3]) return jobExit.invalid;
      if (grant.approved.cut.mode==='apply') {
        const prior=priorSnapshot(site,args[3]);
        const {stage}=prior.snapshot;
        const [node,entry]=snapshotArgv(root,prior.snapshot);
        const spec=grant.approved;
        const check=async()=>{
          if (node!==process.execPath || entry!==process.argv[1] || stage.workerSha256!==spec.workers[site.machine] ||
              stage.archiveSha256!==spec.archiveSha256 || spec.cutPin.sha256!==prior.snapshot.cutSha256 ||
              canonicalJson(spec.snapshots?.[site.machine])!==canonicalJson(prior.ref) || !(await verifyLocalStage(site,stage)).ok)
            throw Error('apply-stage-unverified');
        };
        await check();
        // This process is the pinned staged CLI. Re-enter only its read/plan commands.
        grant.io.preparation.planIO={...grant.io.preparation.planIO,async staged(argv){
          if (!['collect','inspect','plan'].includes(argv[0])) throw Error('apply-command-invalid');
          await check();
          const {runMigrationCommand}=await import('./ledger-migrate-command');
          let output='';
          const code=runMigrationCommand(argv,{out(text){output+=text;},err(){}});
          if (code!==0) throw Error(`ledger-${argv[0]}-failed`);
          await check();
          return output;
        }};
      }
      const operation=parseRequest(privateBytes(artifactPath(site,args[3],args[5],args[11],'request.json'),65536));
      if (['preflight','stage','pause','stop'].includes(operation.step))
        return await withMigrationStopWorker(site,grant,worker=>runDeployJob(site,args,stdin,io,worker.providers(),writer));
      return await withTrialWorker(site,grant,worker=>runDeployJob(site,args,stdin,io,worker.providers(),writer));
    }
    const registry = bindings ? new Map<Verb,Provider>(productionProviders(bindings.providers)) : undefined;
    if (registry && bindings?.migration) for (const [verb,provider] of bindings.migration) {
      if (registry.has(verb)) throw Error("duplicate-provider");
      registry.set(verb,provider);
    }
    return await runDeployJob(site,args,stdin,io,registry,writer,bindings);
  } catch { return jobExit.invalid; }
}

function publishReceipt(file:string,bytes:Buffer):void {
  const dir = dirname(file), temporary = join(dir,`receipt-${randomUUID()}.new`);
  const fd = openSync(temporary,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
  try { writeFileSync(fd,bytes); fsyncSync(fd); } finally { closeSync(fd); }
  try { linkSync(temporary,file); } finally { unlinkSync(temporary); }
  const parent = openSync(dir,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
  try { fsyncSync(parent); } finally { closeSync(parent); }
  if (!privateBytes(file,65536).equals(bytes)) throw Error("receipt-conflict");
}

function verify(site:Site,args:readonly string[],stdin:Buffer):{q:Request;slot:string} {
  if (stdin.length || site.runDir !== join(site.root,"roam","deploy","runs") || args.length !== 12 ||
      args[0] !== "--role" || args[2] !== "--run" || args[4] !== "--action" || args[6] !== "--root" ||
      args[8] !== "--request" || args[10] !== "--slot" || args[7] !== site.root || !/^[0-9a-f]{64}$/.test(args[9])) throw Error("invalid-input");
  const slot = args[11], file = artifactPath(site,args[3],args[5],slot,"request.json");
  const bytes = privateBytes(file,65536), q = parseRequest(bytes);
  if (hash(bytes) !== args[9] || q.target !== site.machine ||
      canonicalJson(args) !== canonicalJson(jobArgv("/node","/entry",q,site.root,slot).slice(4))) throw Error("invalid-input");
  const specBytes = privateBytes(artifactPath(site,q.run,q.action,"in",q.input.name),1048576);
  if (q.input.name !== "spec.json" || specBytes.length !== q.input.bytes || hash(specBytes) !== q.specSha256 || q.input.sha256 !== q.specSha256) throw Error("invalid-input");
  const spec = strictFleetJson(specBytes) as FleetSpec;
  if (!spec || spec.run !== q.run || (spec.hub === site.machine) !== (site.role === "hub") || workerFor({spec},site.machine) !== q.workerSha256 ||
      !specBytes.equals(Buffer.from(canonicalJson(spec)))) throw Error("invalid-input");
  if (Object.hasOwn(spec,"snapshots")) {
    const refs=(spec as FleetSpec & {snapshots:unknown}).snapshots;
    if (spec.version!==3 || !validSnapshots(refs,spec.run,spec.machines)) throw Error("snapshot-invalid");
    readSiteSnapshot(site,refs[site.machine],spec.cutPin.sha256,q.workerSha256);
  }
  readInputs(site,q,()=>undefined);
  return {q,slot};
}

function receiptBound(site:Site,q:Request,boot:string,receipt:WireReceipt,outcome:WireReceipt["outcome"]):WireReceipt {
  const value = parseReceipt(encodeReceipt(receipt));
  if (value.run !== q.run || value.action !== q.action || value.role !== q.role || value.nonce !== q.nonce ||
      value.machine !== site.machine || value.workerSha256 !== q.workerSha256 || value.boot !== boot || value.outcome !== outcome) throw Error("receipt-conflict");
  return value;
}

/** Internal only: request bytes come from the already published slot, never stdin. */
export async function runDeployJob(site:Site,args:readonly string[],stdin:Buffer,io:IO,
  providers:ReadonlyMap<Verb,Provider> = new Map([["preflight",preflightProvider],["stage",preflightProvider]]),
  writer:ReceiptWriter = receiptWriter,bindings?:JobBindings):Promise<number> {
  let q:Request, slot:string, provider:Provider, boot:string;
  try {
    if (args[1]==="observe" && args[5]===snapshotAction(args[3],site.machine)) return await runSnapshotJob(site,args,stdin,io);
    ({q,slot} = verify(site,args,stdin));
    const p = providers.get(q.verb); if (!p) throw Error("invalid-input"); provider = p;
    boot = await localBootId(); if (!boot) throw Error("invalid-input");
  } catch { return jobExit.invalid; }
  const birth = processStartIdentity(process.pid);
  if (!birth) return jobExit.unknown;
  const started = artifactPath(site,q.run,q.action,slot,"started.json");
  try { publishEvidence(started,Buffer.from(canonicalJson({pid:process.pid,birth}))); }
  catch { return jobExit.unknown; }
  let receipt:WireReceipt;
  try {
    const verdict=await resolveContinuation(site,q,bindings?.continuation);
    const restore=await bindings?.restore?.(site,q,verdict);
    let selected=provider;
    if (restore && ["resume","restart","finish"].includes(q.step)) {
      const plan=await restore.authorize(site,q);
      if (!plan || canonicalJson(plan.request)!==canonicalJson(q)) throw Error("not-authorized");
      if (plan.release.kind!=="published") selected=restoreBeforePublication;
      else if (q.step==="restart") selected=restoreRestartProvider;
    }
    const work=()=>withStartedWorker(q,slot,()=>execute(site,q,selected,verdict));
    const result = restore ? await withRestoreInputs({...restore,verdict},work) : await work();
    receipt = receiptBound(site,q,boot,writer.success(site,q,result,boot),"success");
    if (canonicalJson(receipt.artifacts) !== canonicalJson(result.artifacts)) throw Error("receipt-conflict");
  } catch (error) {
    try {
      receipt=await confirmedPauseHold(site,q,boot,error) || await confirmedOwnerHold(site,q,boot,error)
        ? receiptBound(site,q,boot,writer.failure(site,q,boot),"failed")
        : receiptBound(site,q,boot,writer.hold(site,q,boot),"unknown");
    } catch {return jobExit.unknown;}
  }
  try {
    const bytes = encodeReceipt(receipt);
    publishReceipt(artifactPath(site,q.run,q.action,slot,"receipt.json"),bytes);
    io.out(bytes.toString("utf8"));
    return jobExit[receipt.outcome];
  } catch { return jobExit.unknown; }
}

export async function launchLocalSnapshot(site:Site,q:SnapshotRequest):Promise<void> {
  const argv=snapshotArgv(site.root,q), slot=`observe-${q.nonce.replaceAll("-","")}`;
  const dir=dirname(artifactPath(site,q.run,q.action,slot,"request.json")), bytes=Buffer.from(canonicalJson(q));
  if (site.role!=="hub" || site.machine!==q.target || !(await verifyLocalStage(site,q.stage)).ok ||
      !privateBytes(join(dir,"request.json"),65536).equals(bytes) ||
      !privateBytes(join(site.runDir,q.run,`snapshot-${q.target}.json`),65536).equals(bytes) ||
      lstatSync(join(site.runDir,q.run,"spec.json"),{throwIfNoEntry:false})) throw Error("snapshot-invalid");
  spawnStaged(dir,argv,bytes);
}
function spawnStaged(dir:string,argv:readonly string[],bytes:Buffer) {
  publishEvidence(join(dir,"launch.json"),bytes);
  const child=spawn("/usr/bin/env",["-i",...argv],{cwd:dir,env:{},stdio:["ignore","pipe","pipe"],detached:true});
  const stdout=createHash("sha256");
  let size=0,failed=false;
  const fail=()=>{failed=true;};
  child.on("error",fail);child.stdout.on("error",fail);child.stderr.on("error",fail);
  child.stderr.resume();
  child.stdout.on("data",(part:Buffer)=>{size+=part.length;if (size<=65536) stdout.update(part);});
  child.once("close",(exit,signal)=>{
    try {
      const digest=!failed && !signal && size<=65536 ? stdout.digest("hex") : null;
      publishEvidence(join(dir,"exit.json"),Buffer.from(canonicalJson({pid:child.pid ?? null,exit,digest})));
    } catch { /* No exit proof: settlement holds. */ }
  });
  child.unref();
}

async function runSnapshotJob(site:Site,args:readonly string[],stdin:Buffer,io:IO):Promise<number> {
  let q:SnapshotRequest,boot:string;
  const slot=args[11];
  try {
    if (stdin.length || site.runDir!==join(site.root,"roam/deploy/runs")) return jobExit.invalid;
    q=parseSnapshot(privateBytes(artifactPath(site,args[3],args[5],slot,"request.json"),65536));
    if (q.target!==site.machine || canonicalJson(args)!==canonicalJson(snapshotArgv(site.root,q).slice(4)) ||
        !(await verifyLocalStage(site,q.stage)).ok) return jobExit.invalid;
    boot=await localBootId();
    if (!boot || lstatSync(join(site.runDir,q.run,"spec.json"),{throwIfNoEntry:false})) return jobExit.invalid;
    const started=artifactPath(site,q.run,q.action,slot,"started.json");
    publishEvidence(join(dirname(dirname(started)),"snapshot-started.json"),Buffer.from(canonicalJson({slot})));
    publishEvidence(started,Buffer.from(canonicalJson({pid:process.pid,birth:snapshotBirth(process.pid)})));
  } catch {return jobExit.invalid;}
  const base={version:1 as const,run:q.run,action:q.action,nonce:q.nonce,machine:q.target,role:q.role,workerSha256:q.workerSha256,boot};
  let receipt:WireReceipt,collecting='';
  try {
    const policyBytes=Buffer.from(q.policy,'utf8'),policy=parseDeployPolicy(policyBytes),section=policy.machines[q.target];
    if (!section || section.nodePath!==q.stage.node.path) throw Error('snapshot-policy');
    if(site.role==='hub' && section.legacy){collecting='snapshot-mac-switch';checkMacSwitch(site,section.macSwitch);}
    collecting='snapshot-capture';
    const captured=await captureSnapshot(site,q,boot);
    collecting='snapshot-roots';
    const partial=collectSnapshotFacts(site,captured,section);
    collecting='snapshot-managers';
    const manager=createDeployManagerPorts(site),route=section.managers[0].route;
    if (route.coreId!==q.core) throw Error('snapshot-managers');
    const core=createCoreProbe(route,manager),directory=await proveCoreDirectory(route,core);
    const managerInventory=await observeManagerInventory(manager.platform,manager.uid,section.managers,route,
      (argv,timeout)=>manager.run(argv,undefined,timeout),manager.directory,q.run);
    if (!matchManagerInventory(section.managers,managerInventory) || await proveCoreDirectory(route,core)!==directory) throw Error('snapshot-managers');
    collecting='snapshot-restarters';
    const restarters=q.trial?successorRestarters(section.restarters,
      trialSuccessors(site.root,q.trial,site.machine,q.policySha256)):section.restarters;
    checkRestarters(restarters,await observeRestarterPolicy(site,manager,managerInventory));
    collecting='snapshot-installed';
    const observed=await observeInstalled(site,{node:q.stage.node.path,nodeSha256:q.stage.node.sha256,activeCli:captured.activeCli,activeSha256:captured.activeSha256},
      pinnedNodeVersionRunner(q.stage.node.sha256),captured.loaderSha256===hash(inertNotice(q.run))?{mode:"inert",run:q.run}:{mode:"active"});
    collecting='snapshot-native';
    checkNativePolicy(section.native,observed.pin.legacy?.nativeRoot??observed.pin.packageDir,section.platform,section.arch,site.machine);
    collecting='snapshot-shim';
    const shim=await observeShimMode(site,observed.pin,captured.loader,section.shim,q.run);
    collecting='snapshot-writer';
    const writers=await captureWriters(site,{...captured,packageDir:observed.pin.packageDir,
      herdr:{binary:loadHerdrConfig(site.root).core.binary,node:q.stage.node}},section.roots.approved,boot);
    collecting='snapshot-publication';
    const publication=q.trial?await capturePublication(site,q.stage,observed.pin.packageDir,captured.jobs,manager.directory):null;
    collecting='snapshot-enrollment';
    const facts={...captured,...(publication?{publication}:{}),writers,restarters,...await measureSite(site,q.stage.node.path,section.reserveBytes),...partial,shim,managerInventory,
      installed:observed.pin,staticInspection:observed.inspection,deployPolicySha256:hash(policyBytes)};
    checkSnapshotFields(facts,section.reserveBytes,q.stage.node.path,{run:q.run,core:q.core});
    const bytes=Buffer.from(canonicalJson({request:q,boot,facts}));
    if (bytes.length>snapshotLimit) throw Error("snapshot-limit");
    const artifact={name:"snapshot.json",bytes:bytes.length,sha256:hash(bytes)};
    const file=artifactPath(site,q.run,q.action,slot,artifact.name);
    collecting='';
    publishEvidence(file,bytes);
    if (!privateBytes(file,snapshotLimit).equals(bytes)) throw Error("snapshot-conflict");
    receipt={...base,outcome:"success",effectSha256:artifact.sha256,artifacts:[artifact]};
  } catch(error) {
    receipt={...base,outcome:"unknown",artifacts:[]};
    if(collecting) {
      const bytes=Buffer.from(error instanceof Error && snapshotReasons.has(error.message)?error.message:collecting);
      const artifact={name:'snapshot-hold.json',bytes:bytes.length,sha256:hash(bytes)};
      try {
        publishEvidence(artifactPath(site,q.run,q.action,slot,artifact.name),bytes);
        receipt={...base,outcome:'failed',artifacts:[artifact]};
      } catch { /* Without a durable reason the result remains unknown. */ }
    }
  }
  try {
    const bytes=encodeReceipt(receipt);
    publishReceipt(artifactPath(site,q.run,q.action,slot,"receipt.json"),bytes);
    io.out(bytes.toString("utf8"));
    return jobExit[receipt.outcome];
  } catch {return jobExit.unknown;}
}

type Delivery=TrialInputs['deliver'];
function requireControl(value:unknown,reason='trial-control-invalid'):asserts value {if (!value) throw Error(reason);}
function document(bytes:Buffer,fields:string) {
  const value=strictFleetJson(bytes);
  requireControl(value && typeof value==='object' && !Array.isArray(value) && Object.keys(value).sort().join()===fields && bytes.equals(Buffer.from(canonicalJson(value))));
  return value;
}
function logBody(data:Buffer,approval:Buffer) {
  const raw=document(data,'approvedSha256,digest,documents,log,prev,seq') as TrialHead & {approvedSha256:string;log:MigrationLog;documents:Record<string,unknown>};
  const {digest,...body}=raw;
  requireControl(isTrialHead({seq:raw.seq,prev:raw.prev,digest}) && hash(Buffer.from(canonicalJson(body)))===digest &&
    raw.approvedSha256===hash(approval) && raw.documents && typeof raw.documents==='object' && !Array.isArray(raw.documents),'trial-head-invalid');
  return raw;
}
export function requireTrialHead(dir:string,expected:string):TrialHead {
  const approval=privateBytes(join(dir,'approved.json'),trialLimit);
  const current=logBody(privateBytes(join(dir,'log.json'),8*trialLimit),approval);
  requireControl(current.digest===expected,'trial-head-stale');
  return current;
}
async function retainLocked(dir:string,input:Delivery,checkpoint?:(step:'approval'|'log')=>void) {
  const approved=Buffer.from(input.approved),log=Buffer.from(input.log),file=join(dir,'approved.json'),active=join(dir,'log.json');
  requireControl(approved.length<=trialLimit && log.length<=8*trialLimit);
  document(approved,'documents,spec');
  const next=logBody(log,approved),{seq,prev,digest}=input.head;
  requireControl(next.seq===seq && next.prev===prev && next.digest===digest,'trial-head-invalid');
  const prior=lstatSync(active,{throwIfNoEntry:false});
  if (!lstatSync(file,{throwIfNoEntry:false})) {
    requireControl(!prior && seq===0 && prev===null,'trial-head-missing');
    publishEvidence(file,approved);
  }
  requireControl(privateBytes(file,trialLimit).equals(approved),'trial-approval-mismatch');
  checkpoint?.('approval');
  if (prior) {
    const before=privateBytes(active,8*trialLimit),current=logBody(before,approved);
    if (before.equals(log)) return {head:digest};
    requireControl(seq===current.seq+1 && prev===current.digest,'trial-head-fork');
    if (Array.isArray(current.log.journal)) requireControl(Array.isArray(next.log.journal) && next.log.revision>current.log.revision &&
      canonicalJson(current.log.journal)===canonicalJson(next.log.journal.slice(0,current.log.journal.length)) &&
      canonicalJson(current.log.start)===canonicalJson(next.log.start),'trial-log-fork');
  } else requireControl(seq===0 && prev===null,'trial-head-missing');
  await writePrivateJson(active,next,undefined,8*trialLimit);
  checkpoint?.('log');
  requireTrialHead(dir,digest);
  return {head:digest};
}
export function retainTrialDelivery(dir:string,input:Delivery,checkpoint?:(step:'approval'|'log')=>void):Promise<{head:string}> {
  return withProcessLock(dir,'trial-delivery',()=>retainLocked(dir,input,checkpoint));
}
export type TrialJobSource={trial(site:Site,run:string):Promise<TrialGrant>;handlers?:Omit<TrialHandlers,'deliver'> & {confirmNoChange?(site:Site,run:string,pause:{head:string;action:string}):Promise<import('./fleet-migration').Pin>}};

type DeliveryPrior={snapshot:SnapshotRequest;ref:SnapshotRef;facts:SnapshotFacts};
function priorSnapshot(site:Site,run:string):DeliveryPrior {
  const action=snapshotAction(run,site.machine);
  const {slot}=strictFleetJson(privateBytes(join(site.runDir,run,action,'snapshot-started.json'),4096)) as {slot:string};
  const file=(name:string)=>artifactPath(site,run,action,slot,name);
  const snapshot=parseSnapshot(privateBytes(file('request.json'),65536));
  const receipt=parseReceipt(privateBytes(file('receipt.json'),65536));
  const ref={artifact:receipt.artifacts[0],from:{run,action:'snapshot' as const,slot}};
  const facts=readSiteSnapshot(site,ref,snapshot.cutSha256,snapshot.workerSha256);
  return {snapshot,ref,facts};
}
export function approvedDelivery(site:Site,run:string,input:Delivery,prior:DeliveryPrior):void {
  const bytes=Buffer.from(input.approved);
  const {spec}=document(bytes,'documents,spec') as {spec:MigrationSpec};
  const {snapshot,ref,facts}=prior,m=site.machine;
  requireControl(validMigrationSpec(spec) && spec.run===run && spec.cut.attempt===run && (spec.cut.mode==='trial' || spec.cut.mode==='apply') && spec.retirement===1 &&
    spec.snapshots && spec.stages && canonicalJson(spec.snapshots[m])===canonicalJson(ref) && spec.stages[m].receipt.sha256===snapshot.stageReceiptSha256 &&
    spec.cut.approval===snapshot.approvalSha256 && spec.cut.policy===snapshot.policySha256 && spec.cutPin.sha256===snapshot.cutSha256 &&
    spec.archiveSha256===snapshot.stage.archiveSha256 && spec.workers[m]===snapshot.workerSha256 && spec.settings[m]===facts.settingsSha256 &&
    facts.priorGeneration!==undefined && spec.generations[m]===facts.priorGeneration+2,'trial-approval-mismatch');
  const {log}=logBody(Buffer.from(input.log),bytes);
  requireControl(canonicalJson(log.spec)===canonicalJson(spec) && log.specSha256===hash(Buffer.from(canonicalJson(spec))) &&
    Array.isArray(log.journal) && log.revision===log.journal.length,'trial-log-mismatch');
}
async function runControlJob(site:Site,args:readonly string[],stdin:Buffer,io:IO,source?:TrialJobSource):Promise<number> {
  const run=args[3],action=args[5],file=(name:string)=>artifactPath(site,run,action,'act',name);
  const bytes=privateBytes(file('request.json'),4096),q=parseTrialRequest(bytes),prior=priorSnapshot(site,run),stage=prior.snapshot.stage;
  const argv=trialArgv(site.root,q,stage);
  requireControl(!stdin.length && q.run===run && q.action===action && argv[0]===process.execPath && argv[1]===process.argv[1] &&
    canonicalJson(args)===canonicalJson(argv.slice(4)) && (await verifyLocalStage(site,stage)).ok);
  const inputs=privateBytes(artifactPath(site,run,action,'inputs','inputs.json'),q.verb==='deliver'?deliveryLimit:trialLimit);
  requireControl(hash(inputs)===q.inputsSha256 && trialAction(run,site.machine,q.verb,q.inputsSha256)===q.action);
  const input=parseTrialInput(q.verb,inputs),dir=join(site.runDir,run,'site');
  if (q.verb==='deliver') privateDirectory(dir);
  const boot=await localBootId();requireControl(boot);
  const base={version:1 as const,run,action,role:'act' as const,nonce:trialNonce(q),machine:site.machine,workerSha256:stage.workerSha256,boot};
  publishEvidence(file('started.json'),Buffer.from(canonicalJson({pid:process.pid,birth:snapshotBirth(process.pid)})));
  let receipt:WireReceipt;
  try {
    const output=await withProcessLock(dir,'trial-delivery',async()=>{
      if (q.verb==='deliver') {
        const delivery=input as Delivery;
        approvedDelivery(site,run,delivery,prior);
        return retainLocked(dir,delivery);
      }
      source??=(await import('./deploy-hub-install')).installedJobSource(site,run);
      requireControl(typeof input.head==='string' && source?.handlers,'trial-handler-missing');
      requireTrialHead(dir,input.head);
      if (q.verb==='revoke' && 'unchanged' in input && input.unchanged) {
        requireControl(source.handlers.confirmNoChange,'trial-no-change-unavailable');
        const pin=await source.handlers.confirmNoChange(site,run,{head:input.head,action:input.unchanged});
        requireControl(pin.machine===site.machine && pin.ref.from.action===input.unchanged && pin.ref.artifact.name==='no-change.json');
        requireTrialHead(dir,input.head);
        return {revoked:true};
      }
      const handler=source.handlers[q.verb] as (site:Site,q:TrialRequest,input:TrialInputs[TrialVerb])=>Promise<TrialOutputs[TrialVerb]>;
      const result=await withStartedWorker(q,q.slot,()=>handler(site,q,input)).catch(error=>{
        if(q.verb==='services' && error instanceof Error && serviceHold(error.message))return {kind:'service-hold',reason:error.message};
        if((q.verb==='dispatch' || q.verb==='attest') && error instanceof Error && brokerHold(error.message))return {kind:'broker-hold',reason:error.message};
        if(q.verb==='refresh' && 'kind' in input && input.kind==='cold' && error instanceof Error &&
          namedRestarterHold(error.message))return {kind:'cold-hold',reason:error.message};
        throw error;
      });
      requireTrialHead(dir,input.head);
      return result;
    });
    const data=Buffer.from(canonicalJson(output));parseTrialResponse(q.verb,data);
    const artifact={name:'trial-result.json',sha256:hash(data),bytes:data.length};
    publishEvidence(file(artifact.name),data);
    receipt={...base,outcome:'success',effectSha256:artifact.sha256,artifacts:[artifact]};
  } catch {receipt={...base,outcome:'unknown',artifacts:[]};}
  const encoded=encodeReceipt(receipt);
  publishReceipt(file('receipt.json'),encoded);io.out(encoded.toString());
  return jobExit[receipt.outcome];
}
export function launchLocalTrial(site:Site,q:TrialRequest,stage:Stage):void {
  const dir=dirname(artifactPath(site,q.run,q.action,q.slot,'request.json'));
  const bytes=Buffer.from(canonicalJson(q));
  requireControl(site.role==='hub' && privateBytes(join(dir,'request.json'),4096).equals(bytes));
  spawnStaged(dir,trialArgv(site.root,q,stage),bytes);
}
