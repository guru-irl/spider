import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fsyncSync, linkSync, openSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { localBootId } from "@spider/herdr/sessions/id-lock";
import { processStartIdentity } from "@spider/herdr/jobs/handoff";
import { execute, readInputs } from "./deploy-action";
import { preflightProvider } from "./deploy-preflight";
import { deployEnv } from "./deploy-owner";
import { readLocalRoamIdentity } from "./local-identity";
import { loadHerdrConfig } from "./host-config";
import { isMachineId } from "./machine-id";
import { privateBytes, publishEvidence } from "./fleet-observe";
import { workerFor, type FleetSpec } from "./fleet-record";
import { artifactPath, canonicalJson, encodeReceipt, encodeRequest, isArtifact, jobArgv, jobExit, parseReceipt, parseRequest, strictFleetJson,
  type Artifact, type IO, type Provider, type Request, type Site, type Verb, type WireReceipt } from "./deploy-wire";

const hash = (bytes:Buffer) => createHash("sha256").update(bytes).digest("hex");
export type ExecutedResult = Artifact & {artifacts:readonly Artifact[]};
export type ReceiptWriter = {
  success(site:Site,request:Request,result:ExecutedResult,boot:string):WireReceipt;
  failure(site:Site,request:Request,boot:string):WireReceipt;
  hold(site:Site,request:Request,boot:string):WireReceipt;
};

export async function runDeployJobEntry(args:readonly string[],io:IO,stdin:Buffer = Buffer.alloc(0),writer?:ReceiptWriter):Promise<number> {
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
    return await runDeployJob(site,args,stdin,io,undefined,writer);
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
  readInputs(site,q,()=>undefined);
  return {q,slot};
}

function results(site:Site,q:Request,slot:string,primary:Artifact,extras:readonly Artifact[]):ExecutedResult {
  const first = {name:primary.name,bytes:primary.bytes,sha256:primary.sha256}, artifacts = [first,...extras];
  if (artifacts.length > 512 || !artifacts.every(isArtifact) || new Set(artifacts.map(ref=>ref.name)).size !== artifacts.length ||
      artifacts.reduce((n,ref)=>n+ref.bytes,0) > 64*1048576) throw Error("evidence-conflict");
  for (const ref of artifacts) {
    if (ref.bytes > 1048576) throw Error("evidence-conflict");
    const bytes = privateBytes(artifactPath(site,q.run,q.action,slot,ref.name),1048576);
    if (bytes.length !== ref.bytes || hash(bytes) !== ref.sha256) throw Error("evidence-conflict");
  }
  const joined = (primary as Artifact & {artifacts?:readonly Artifact[]}).artifacts;
  if (joined && canonicalJson(joined) !== canonicalJson(extras) && canonicalJson(joined) !== canonicalJson(artifacts)) throw Error("evidence-conflict");
  return {...first,artifacts};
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
  writer?:ReceiptWriter):Promise<number> {
  if (!writer) return jobExit.invalid;
  let q:Request, slot:string, provider:Provider, boot:string;
  try {
    ({q,slot} = verify(site,args,stdin));
    const p = providers.get(q.verb); if (!p) throw Error("invalid-input"); provider = p;
    boot = await localBootId(); if (!boot) throw Error("invalid-input");
  } catch { return jobExit.invalid; }
  const birth = processStartIdentity(process.pid);
  if (!birth) return jobExit.unknown;
  const started = artifactPath(site,q.run,q.action,slot,"started.json");
  try { publishEvidence(started,Buffer.from(canonicalJson({pid:process.pid,birth}))); }
  catch { return jobExit.unknown; }
  let receipt:WireReceipt, listed:readonly Artifact[] = [];
  const capture = (value:unknown):void => {
    const extra = (value as {artifacts?:unknown})?.artifacts;
    if (extra !== undefined && !Array.isArray(extra)) throw Error("evidence-conflict");
    listed = structuredClone(extra ?? []) as Artifact[];
  };
  const wrapped:Provider = {
    async act(s,request) {const result = await provider.act(s,request);capture(result);return result;},
    async observe(s,request,nonce) {const result = await provider.observe(s,request,nonce);capture(result);return result;},
  };
  try {
    const primary = await execute(site,q,wrapped), result = results(site,q,slot,primary,listed);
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
