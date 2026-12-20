import { withTrialWorker, type TrialGrant } from "./deploy-trial-worker";
import { spawn } from "node:child_process";
import { lstatSync } from "node:fs";
import { verifyLocalStage } from "./deploy-stage";
import { captureSnapshot, snapshotBirth, snapshotLimit, validSnapshots, readSiteSnapshot } from "./deploy-snapshot";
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

export async function runDeployJobEntry(args:readonly string[],io:IO,stdin:Buffer = Buffer.alloc(0),writer:ReceiptWriter = receiptWriter,bindings?:ProductionJobBindings | {trial(site:Site,run:string):Promise<TrialGrant>}):Promise<number> {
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
    if (args[5]===snapshotAction(args[3],site.machine)) {
      const q=parseSnapshot(privateBytes(artifactPath(site,args[3],args[5],args[11],"request.json"),65536));
      const [node,entry]=snapshotArgv(root,q);
      if (node!==process.execPath || entry!==process.argv[1]) return jobExit.invalid;
      return await runSnapshotJob(site,args,stdin,io);
    }
    if (bindings && "trial" in bindings) {
      const grant=await bindings.trial(site,args[3]);
      if (grant.approved.run!==args[3]) return jobExit.invalid;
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
    const work=()=>execute(site,q,selected,verdict);
    const result = restore ? await withRestoreInputs({...restore,verdict},work) : await work();
    receipt = receiptBound(site,q,boot,writer.success(site,q,result,boot),"success");
    if (canonicalJson(receipt.artifacts) !== canonicalJson(result.artifacts)) throw Error("receipt-conflict");
  } catch {
    try {receipt = receiptBound(site,q,boot,writer.hold(site,q,boot),"unknown");}
    catch {return jobExit.unknown;}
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
  let receipt:WireReceipt;
  try {
    const facts=await captureSnapshot(site,q,boot);
    const bytes=Buffer.from(canonicalJson({request:q,boot,facts}));
    if (bytes.length>snapshotLimit) throw Error("snapshot-limit");
    const artifact={name:"snapshot.json",bytes:bytes.length,sha256:hash(bytes)};
    const file=artifactPath(site,q.run,q.action,slot,artifact.name);
    publishEvidence(file,bytes);
    if (!privateBytes(file,snapshotLimit).equals(bytes)) throw Error("snapshot-conflict");
    receipt={...base,outcome:"success",effectSha256:artifact.sha256,artifacts:[artifact]};
  } catch {receipt={...base,outcome:"unknown",artifacts:[]};}
  try {
    const bytes=encodeReceipt(receipt);
    publishReceipt(artifactPath(site,q.run,q.action,slot,"receipt.json"),bytes);
    io.out(bytes.toString("utf8"));
    return jobExit[receipt.outcome];
  } catch {return jobExit.unknown;}
}
