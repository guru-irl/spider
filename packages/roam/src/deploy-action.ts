import { verifyRetirementEvidence, verifyRetirementInputs, type RetirementAuthority } from "./deploy-retirement";
import {parseActionSpec,pendingChild,requireChildIntent} from "./deploy-ledger-grant";
import {createHash,randomUUID} from "node:crypto";
import {spawn} from "node:child_process";
import {open} from "node:fs/promises";
import {constants,readdirSync,lstatSync,realpathSync} from "node:fs";
import {dirname,join} from "node:path";
import {localBootId} from "@spider/herdr/sessions/id-lock";
import {processStartIdentity} from "@spider/herdr/jobs/handoff";
import {deployEnv} from "./deploy-owner";
import {permitsContinuation,type ContinuationVerdict,type ContinuationVerifier} from "./deploy-continue";
import {readAdmission} from "./deploy-admission";
import {isArtifact,jobArgv,type Check,artifactPath,canonicalJson,encodeRequest,parseRequest,encodeReceipt,parseReceipt,strictFleetJson,jobExit,type WireReceipt,type JobState} from "./deploy-wire";
import {privateBytes,privateDirectory,publishEvidence,pinReadback,pendingReadback,captureReadback} from "./fleet-observe";
import {verifyReceipt,effectDigest,expectedEffect,type Receipt} from "./fleet-evidence";
import type {DeployRoute} from "./deploy-route";
import type {Site,Stage,VerifyStage,Request,Artifact,Provider} from "./deploy-wire";
import {workerFor,type FleetRun,type FleetEvent} from "./fleet-record";
export type LocalJobs = Pick<DeployRoute,"startJob"|"readReceipt">;
export type SettleContext = {site:Site; stage:Stage; verify:VerifyStage; local:LocalJobs|null};
export type Executed = Artifact & {artifacts:readonly Artifact[]};

type ChildResult = Extract<import('./fleet-migration').MigrationEvent,{kind:'result'}>;
type ChildSuccess = Extract<ChildResult,{outcome:'success'}>;
type ChildFailure = Extract<ChildResult,{outcome:'failed'|'unknown'|'unpublished'}> & {outcome:'failed'};
type ChildPhase = 'act'|'observe';
type ChildOwner = {pid:number;birth:string};
/** Only done and an explicit failure carry a journal result. All other states hold the intent open. */
export type ChildState =
  | {kind:'done';result:ChildSuccess}
  | {kind:'failed';reason:string;result:ChildFailure|null}
  | {kind:'inflight';phase:ChildPhase;started:ChildOwner}
  | {kind:'pending';phase:ChildPhase;reason:string}
  | {kind:'absent';phase:ChildPhase}
  | {kind:'unpublished';phase:ChildPhase;launch:'dispatching'|'never-started'|'possible'}
  | {kind:'orphan';phase:ChildPhase;started:ChildOwner};
/** Private slot bytes and independent process, boot and launcher observations for this exact job.
 * `never-started` requires durable proof that no launch has occurred or can still occur.
 * An exit must be bound to the started identity and the exact receipt bytes. */
export type ChildProbeSnapshot = {request:Buffer|null;started:Buffer|null;receipt:Buffer|null;
  process:'live'|'dead'|'unknown'|null;exit:number|null;boot:string|null;
  launch:'dispatching'|'never-started'|'possible'};
export type ChildProbe = {read(site:Site,q:Request):Promise<ChildProbeSnapshot>};
export type ChildRecovery = {route:DeployRoute|null;probe:ChildProbe;retirement?:RetirementAuthority};
export type ChildLauncher = (site:Site,q:Request)=>Promise<ChildProbeSnapshot['launch']>;
/** The launcher must prove that a never-started job cannot start later. */
export function localChildProbe(launcher:ChildLauncher):ChildProbe {
  return {async read(site,q) {
    site={...site};q=hubRequest(site,q);
    const read=(name:string,max:number)=>{
      const file=path(site,q,name);
      return lstatSync(file,{throwIfNoEntry:false}) ? privateBytes(file,max) : null;
    };
    const request=read('request.json',65536), started=read('started.json',4096), receipt=read('receipt.json',65536);
    const savedExit=read('exit.json',1024), boot=await localBootId();
    let process:'live'|'dead'|'unknown'|null=null, exit:number|null=null;
    if (started) {
      const owner=probeOwner(started), birth=processStartIdentity(owner.pid);
      process=birth===owner.birth?'live':'dead';
      if (savedExit) {
        const value=strictFleetJson(savedExit) as {pid:unknown;exit:unknown;digest:unknown};
        if (!value || Object.keys(value).sort().join()!=='digest,exit,pid' || value.pid!==owner.pid ||
            !Number.isSafeInteger(value.exit) || !receipt || value.digest!==hash(receipt)) throw Error('receipt-invalid');
        exit=value.exit as number;
      }
    } else if (savedExit) throw Error('receipt-invalid');
    const launch=await launcher(site,q);
    if (!['dispatching','never-started','possible'].includes(launch)) throw Error('evidence-conflict');
    return {request,started,receipt,process,exit,boot,launch};
  }};
}

const limit = 1048576;
const hash = (bytes:Buffer) => createHash("sha256").update(bytes).digest("hex");
const json = (value:unknown) => Buffer.from(canonicalJson(value));
const slot = (q:Request) => q.role === "act" ? "act" : `observe-${q.nonce.replaceAll("-","")}`;
function path(site:Site,q:Request,name:string) { return artifactPath(site,q.run,q.action,slot(q),name); }
function checked(file:string,ref:Artifact) {
  const bytes = privateBytes(file,limit);
  if (bytes.length !== ref.bytes || hash(bytes) !== ref.sha256) throw Error("evidence-conflict");
  return bytes;
}
function resultArtifacts(site:Site,q:Request,primary:Artifact,extras:readonly Artifact[] = []):Executed {
  const artifacts = [primary,...extras];
  if (artifacts.length > 512 || !artifacts.every(isArtifact) || new Set(artifacts.map(a=>a.name)).size !== artifacts.length ||
      artifacts.reduce((n,a)=>n+a.bytes,0) > 64*limit) throw Error("evidence-conflict");
  for (const ref of artifacts) checked(path(site,q,ref.name),ref);
  return {...primary,artifacts};
}
function requiredArtifacts(q:Request,refs:readonly Artifact[]) {
  const names = refs.map(ref=>ref.name);
  if (!names.includes(q.role === "act" ? "claim.json" : "observation.json") ||
      q.role === "act" && q.step === "stage" && !names.includes("prior-tree.json") ||
      q.role === "act" && q.step === "install" && ["publication.json","replacement.json","replacements.json"].some(name=>!names.includes(name)) ||
      q.step === "restart" && q.role === "act" && q.session !== undefined && (!names.includes("terminals.json") || names.filter(name=>/^launch-[0-9]+\.json$/.test(name)).length !== 1) ||
      q.step === "adoption" && !names.includes("adoption-census.json")) throw Error("receipt-invalid");
}
function save(file:string,value:unknown) {
  const bytes = json(value);
  if (bytes.length > limit) throw Error("invalid-input");
  publishEvidence(file,bytes);
}
function started(site:Site,q:Request) {
  const owner = strictFleetJson(privateBytes(path(site,q,"started.json"),4096)) as {pid:number;birth:string};
  if (!owner || Object.keys(owner).sort().join() !== "birth,pid" || !Number.isSafeInteger(owner.pid) || owner.pid <= 0 ||
      typeof owner.birth !== "string" || !owner.birth) throw Error("owner-drift");
  return owner;
}
/** Verify the entire document before giving any part to the provider. */
export function readInputs<T>(site:Site,q:Request,parse:(v:unknown)=>T):T {
  if (q.target !== site.machine) throw Error("invalid-input");
  const file = artifactPath(site,q.run,q.action,"inputs","inputs.json");
  if (q.inputsSha256 === null) {
    if (lstatSync(file,{throwIfNoEntry:false})) throw Error("evidence-conflict");
    return parse(null);
  }
  const bytes = privateBytes(file,limit);
  if (hash(bytes) !== q.inputsSha256) throw Error("evidence-conflict");
  const value = strictFleetJson(bytes);
  if (!bytes.equals(json(value))) throw Error("invalid-input");
  let remaining = 64 * limit;
  function verify(row:unknown):void {
    if (!row || typeof row !== "object") return;
    if (!Object.hasOwn(row,"artifact")) {
      for (const child of Object.values(row)) verify(child);
      return;
    }
    const {artifact,from} = row as {artifact:unknown;from:Stage["manifest"]["from"]};
    if (Object.keys(row).length !== 2 || !isArtifact(artifact) || !from || Object.keys(from).sort().join() !== "action,run,slot" ||
        from.run !== q.run || artifact.bytes > remaining) throw Error("invalid-input");
    remaining -= artifact.bytes;
    const data = privateBytes(artifactPath(site,from.run,from.action,from.slot,artifact.name),artifact.bytes);
    if (data.length !== artifact.bytes || hash(data) !== artifact.sha256) throw Error("evidence-conflict");
  }
  verify(value);
  return parse(value);
}
function continuationPrior(q:Request,value:unknown):Parameters<ContinuationVerifier>[2]|undefined {
  if (!value || typeof value!=="object" || Array.isArray(value)) return undefined;
  const body = q.step==="finish" && Object.hasOwn(value,"finish") ? (value as {finish:unknown}).finish : value;
  if (!body || typeof body!=="object" || Array.isArray(body) || !Object.hasOwn(body,"prior")) return undefined;
  return (body as {prior:Parameters<ContinuationVerifier>[2]}).prior;
}
/** Resolve a continuation only from the authenticated input and original-run evidence. */
export async function resolveContinuation(site:Site,q:Request,verify?:ContinuationVerifier):Promise<ContinuationVerdict|undefined> {
  if (q.role!=="act" || (q.step!=="resume" && q.step!=="finish")) return undefined;
  const prior = readInputs(site,q,value=>continuationPrior(q,value));
  if (prior===undefined) return undefined;
  if (!verify) throw Error("not-authorized");
  const verdict=await verify(site,q,prior);
  if (!verdict.check.ok) throw Error("not-authorized");
  return verdict;
}
function instruction(site:Site,q:Request) {
  if (site.machine !== q.target || q.input.name !== "spec.json" || q.specSha256 !== q.input.sha256 ||
      !privateBytes(path(site,q,"request.json"),65536).equals(encodeRequest(q))) throw Error("invalid-input");
  const spec = parseActionSpec(checked(artifactPath(site,q.run,q.action,"in",q.input.name),q.input),q);
  if (q.parent!==q.run) requireChildIntent(q);
  if (spec.run !== q.run || !spec.machines.includes(q.target) || workerFor({spec},q.target) !== q.workerSha256 ||
      (spec.hub === q.target) !== (site.role === "hub")) throw Error("invalid-input");
}
async function fence(site:Site,q:Request,verdict?:ContinuationVerdict,provider?:Provider) {
  const state = await readAdmission(site.root);
  if (state.state !== "valid") throw Error("not-authorized");
  const modes:Record<Request["step"],readonly string[]> = {
    preflight:["normal"],stage:["normal"],pause:["normal"],stop:["closed"],install:["closed"],verify:["closed"],
    resume:["closed"],health:["services"],restart:["services","roster"],adoption:["roster"],finish:["services","roster"],
    prepare:["closed"],convert:["closed"],
  };
  if(provider && q.step==='resume' && state.mode==='services' && !verdict){
    const {isRestrictedResume}=await import('./deploy-restricted-service');
    if(!isRestrictedResume(provider) || state.run!==q.run)throw Error('not-authorized');
    return state;
  }
  if (verdict || !modes[q.step].includes(state.mode)) {
    if (!permitsContinuation(site,q,state,verdict)) throw Error("not-authorized");
  } else if (state.mode !== "normal" && state.run !== q.run) throw Error("not-authorized");
  return state;
}
/** The worker authenticates the grant and exclusively creates started.json first. */
export async function execute(site:Site,q:Request,p:Provider,verdict?:ContinuationVerdict):Promise<Executed> {
  q = parseRequest(encodeRequest(q)); site = {...site};
  const owner = started(site,q), boot = await localBootId();
  if (!boot || owner.pid !== process.pid || owner.birth !== processStartIdentity(process.pid)) throw Error("owner-drift");
  instruction(site,q);
  readInputs(site,q,value=>{
    if (q.role === "act" && (q.step === "resume" || q.step === "finish") && continuationPrior(q,value)!==undefined && !verdict) throw Error("not-authorized");
  });
  if (q.role === "observe") {
    const act = parseRequest(privateBytes(artifactPath(site,q.run,q.action,"act","request.json"),65536));
    if (act.role !== "act" || act.nonce === q.nonce || !encodeRequest({...act,role:"observe",nonce:q.nonce}).equals(encodeRequest(q))) throw Error("invalid-input");
    const writer = started(site,act);
    if (writer.pid === owner.pid && writer.birth === owner.birth) throw Error("owner-drift");
    const began = Date.now();
    const result = await p.observe({...site},structuredClone(q),q.nonce);
    if (result.job !== q.nonce || result.target !== q.target || result.action !== q.action) throw Error("evidence-conflict");
    const {specSha256,censusAt,...sample} = result.facts;
    const facts:Record<string,unknown> = {...sample};
    if (specSha256 !== undefined && specSha256 !== q.specSha256 || Object.hasOwn(facts,"censusAgeMs")) throw Error("evidence-conflict");
    if (censusAt !== undefined) {
      const now = Date.now();
      if (typeof censusAt !== "number" || !Number.isSafeInteger(censusAt) || censusAt < began || censusAt > now || now-censusAt > 120000) throw Error("stale");
      facts.censusAgeMs = now-censusAt;
    }
    const bytes = json({request:q,boot,facts}), name = "observation.json";
    if (bytes.length > limit) throw Error("evidence-conflict");
    publishEvidence(path(site,q,name),bytes);
    const captured = resultArtifacts(site,q,{name,bytes:bytes.length,sha256:hash(bytes)},result.artifacts);
    requiredArtifacts(q,captured.artifacts);
    save(path(site,q,"result.json"),{primary:{name,bytes:bytes.length,sha256:hash(bytes)},artifacts:captured.artifacts,owner,boot});
    return captured;
  }
  if (lstatSync(join(site.runDir,q.run,`${q.action}.revoked`),{throwIfNoEntry:false})) throw Error("not-authorized");
  const admission = await fence(site,q,verdict,p);
  save(path(site,q,"prepared.json"),{request:q,owner,boot,admission});
  if (canonicalJson(await fence(site,q,verdict,p)) !== canonicalJson(admission)) throw Error("not-authorized");
  instruction(site,q);
  readInputs(site,q,()=>undefined);
  const claim = await p.act({...site},structuredClone(q));
  for (const name of readdirSync(dirname(path(site,q,"prepared.json")))) {
    if (/^step-[0-9]+\.json$/.test(name)) {
      const step = privateBytes(path(site,q,name),4096);
      if (!privateBytes(path(site,q,name.replace("step-","done-")),1024).equals(json({step:hash(step)}))) throw Error("unknown-effect");
    }
  }
  if (claim.name !== "claim.json") throw Error("evidence-conflict");
  const bytes = checked(path(site,q,claim.name),claim);
  const facts = strictFleetJson(bytes) as Record<string,unknown>;
  if (facts.run !== q.run || facts.step !== q.step || facts.revision !== q.revision || facts.specSha256 !== q.specSha256 ||
      effectDigest(facts) !== claim.sha256) throw Error("evidence-conflict");
  const primary = {name:claim.name,bytes:claim.bytes,sha256:claim.sha256};
  const result = resultArtifacts(site,q,primary,claim.artifacts);
  requiredArtifacts(q,result.artifacts);
  save(path(site,q,"result.json"),{primary,artifacts:result.artifacts,owner,boot});
  return result;
}
function bound(q:Request,value:WireReceipt) {
  const r = parseReceipt(encodeReceipt(value));
  if (r.run !== q.run || r.action !== q.action || r.role !== q.role || r.machine !== q.target || r.nonce !== q.nonce ||
      r.workerSha256 !== q.workerSha256) throw Error("receipt-invalid");
  return r;
}
async function captureArtifacts(dir:string,route:DeployRoute|null,site:Site,q:Request,r:WireReceipt):Promise<Map<string,Buffer>> {
  requiredArtifacts(q,r.artifacts);
  if (r.artifacts.some(a=>a.bytes > limit) || r.artifacts.reduce((n,a)=>n+a.bytes,0) > 64*limit) throw Error("receipt-invalid");
  const root = join(dir,"evidence"), action = join(root,q.action), target = join(action,slot(q));
  privateDirectory(root); privateDirectory(action); privateDirectory(target);
  const captured = new Map<string,Buffer>();
  for (const ref of r.artifacts) {
    let bytes:Buffer;
    if (route) {
      const file = join(target,`${randomUUID()}.download`);
      await route.transfer("get",q.run,q.action,slot(q),ref,file,limit);
      bytes = checked(file,ref);
    } else bytes = checked(path(site,q,ref.name),ref);
    const file = join(target,ref.name);
    if (!lstatSync(file,{throwIfNoEntry:false})) publishEvidence(file,bytes);
    if (!checked(file,ref).equals(bytes)) throw Error("evidence-conflict");
    captured.set(ref.name,bytes);
  }
  const envelope = encodeReceipt(r), receiptFile = join(target,"_receipt");
  if (!lstatSync(receiptFile,{throwIfNoEntry:false})) publishEvidence(receiptFile,envelope);
  if (!privateBytes(receiptFile,65536).equals(envelope)) throw Error("evidence-conflict");
  return captured;
}
function checkGrant(run:FleetRun,q:Request,ctx:SettleContext,child:true):ReturnType<typeof pendingChild>;
function checkGrant(run:FleetRun,q:Request,ctx:SettleContext,child?:false):import('./fleet-record').Entry;
function checkGrant(run:FleetRun,q:Request,ctx:SettleContext,child=false) {
  if (q.role !== "act" || q.run !== run.spec.run || q.specSha256 !== run.specSha256 ||
      q.workerSha256 !== workerFor(run,q.target) || q.input.name !== "spec.json" || q.input.sha256 !== run.specSha256 || q.input.bytes !== json(run.spec).length ||
      ctx.site.machine !== q.target || (ctx.site.role === "hub") !== (q.target === run.spec.hub) || ctx.stage.workerSha256 !== q.workerSha256 ||
      ctx.stage.archiveSha256 !== run.spec.archiveSha256 || ctx.stage.manifest.artifact.sha256 !== q.workerSha256 || ctx.stage.manifest.artifact.name !== "tree.json" ||
      canonicalJson(ctx.stage.manifest.from) !== canonicalJson(run.spec.bootstrap[q.target]) || !checked(join(run.directory,"spec.json"),q.input).equals(json(run.spec))) throw Error("invalid-input");
  if (child) return pendingChild(run,q);
  if (q.parent !== run.spec.run) throw Error('invalid-input');
  const entry = run.targets.find(t=>t.target === q.target)?.history.at(-1);
  if (!entry || entry.result && entry.result.kind !== "observe" || entry.intent.action !== q.action || entry.intent.step !== q.step ||
      entry.intent.session !== q.session || entry.revision !== q.revision || entry.ordinal !== q.ordinal || entry.intentAt !== q.intentAt ||
      (entry.inputsSha256 ?? null) !== q.inputsSha256 || entry.nonce !== q.nonce) throw Error('invalid-input');
  return entry;
}

/** Only the original act can be queried here. Never send it, even on timeout. */
export async function settle(run:FleetRun,q:Request,route:DeployRoute|null,ctx:SettleContext):Promise<FleetEvent> {
  q = parseRequest(encodeRequest(q));
  const entry = checkGrant(run,q,ctx), site = {...ctx.site}, jobs = route ?? ctx.local;
  const pending: FleetEvent = {...entry.intent,kind:"observe",reason:"unknown-effect"};
  if (!jobs || (route === null) !== (site.role === "hub")) return {...entry.intent,kind:"hold",reason:"unavailable"};
  try {
    const revoked = join(run.directory,`${q.action}.revoked`);
    const act = await jobs.readReceipt(site,q,"act");
    if (act.state !== "absent" && lstatSync(revoked,{throwIfNoEntry:false})) return {...entry.intent,kind:"hold",reason:"evidence-conflict"};
    if (act.state === "absent" && !entry.result) {
      // Only the single run owner may retire an unpublished instruction.
      if (!lstatSync(revoked,{throwIfNoEntry:false})) publishEvidence(revoked,encodeRequest(q));
      if (privateBytes(revoked,65536).equals(encodeRequest(q)) && (await jobs.readReceipt(site,q,"act")).state === "absent")
        return {...entry.intent,kind:"unpublished"};
      return pending;
    }
    if (act.state !== "receipt" || !privateBytes(join(run.directory,"outbox",`${q.action}.json`),65536).equals(encodeRequest(q))) return pending;
    const claim = bound(q,act.receipt);
    if (claim.outcome === "unknown") return pending;
    const inbox = join(run.directory,"inbox"); privateDirectory(inbox);
    const outcome = join(inbox,`${q.action}.outcome`), digest = hash(encodeReceipt(claim));
    if (!lstatSync(outcome,{throwIfNoEntry:false})) save(outcome,{at:Date.now(),digest});
    const saved = strictFleetJson(privateBytes(outcome,1024)) as {at:number;digest:string};
    if (saved.digest !== digest || !Number.isSafeInteger(saved.at) || saved.at < entry.intentAt || saved.at > Date.now()) throw Error("evidence-conflict");
    if (claim.outcome === "failed") return {...entry.intent,kind:"failed",reason:"explicit-failure"};
    if (!claim.effectSha256) return pending;
    const prior = pendingReadback(run.directory,q);
    const nonce = prior ?? await pinReadback(run.directory,q);
    const read:Request = {...q,role:"observe",nonce};
    if (!prior) await jobs.startJob(site,read,ctx.stage,ctx.verify);
    const state = await jobs.readReceipt(site,read,slot(read));
    if (state.state === "absent") save(join(run.directory,"observations",q.action,`${nonce}.absent`),{nonce});
    if (state.state !== "receipt") return pending;
    const reply = bound(read,state.receipt);
    if (reply.outcome !== "success" || reply.boot !== claim.boot || reply.effectSha256 !== claim.effectSha256) throw Error("evidence-conflict");
    const claimArtifacts = await captureArtifacts(run.directory,route,site,q,claim);
    const claimBytes = claimArtifacts.get("claim.json")!;
    if (hash(claimBytes) !== claim.effectSha256) throw Error("evidence-conflict");
    const stable = strictFleetJson(claimBytes) as {homes?:FleetRun["spec"]["homes"]};
    const readArtifacts = await captureArtifacts(run.directory,route,site,read,reply);
    const bytes = readArtifacts.get("observation.json")!;
    const observation = await captureReadback(run.directory,q,nonce,bytes);
    const reference = `${q.target}.${q.action}.json`, file = join(inbox,reference);
    const owner = q.session ? stable.homes?.find(h=>h.sessionId === q.session)?.owner ?? null : null;
    const receipt:Receipt = {version:1,...entry.intent,run:q.run,revision:q.revision,at:saved.at,owner,reference,exit:jobExit.success,
      digest:claim.effectSha256,nonce:q.nonce,workerSha256:q.workerSha256,boot:claim.boot};
    if (!lstatSync(file,{throwIfNoEntry:false})) save(file,receipt);
    if (!privateBytes(file,65536).equals(json(receipt))) throw Error("receipt-invalid");
    save(join(inbox,`${nonce}.proof`),{claim:digest,read:hash(encodeReceipt(reply)),capture:hash(bytes),effect:claim.effectSha256,observation:observation.digest});
    const jobsBefore=run.spec.version===3 && q.step==='pause'?expectedEffect(run.directory,q).jobs:undefined;
    const event = verifyReceipt(run,{target:q.target,action:q.action,reference},observation,jobsBefore);
    return entry.restoreOf && event.kind === "success" ? {...event,receiptSha256:digest} : event;
  } catch (e) {
    if (e instanceof Error && ["receipt-invalid","evidence-conflict"].includes(e.message)) return {...entry.intent,kind:"hold",reason:"evidence-conflict"};
    return pending;
  }
}

const unknown = ():JobState => ({state:"unknown",reason:"pending"});
const publishing = new Set<string>();
function hubRequest(site:Site,q:Request) {
  const request = parseRequest(encodeRequest(q));
  if (site.role !== "hub" || site.machine !== request.target || site.runDir !== join(site.root,"roam/deploy/runs")) throw Error("invalid-input");
  return request;
}
async function checkNode(node:Stage["node"]) {
  const before = lstatSync(node.path);
  if (!before.isFile() || realpathSync(node.path) !== node.path || (before.mode & 0o022) || !(before.mode & 0o111) ||
      before.uid !== 0 && before.uid !== process.getuid?.()) throw Error("stage-unverified");
  const h = createHash("sha256");
  const handle = await open(node.path,constants.O_RDONLY|constants.O_NOFOLLOW);
  try {
    const opened = await handle.stat();
    if (opened.dev !== before.dev || opened.ino !== before.ino) throw Error("stage-unverified");
    for await (const chunk of handle.createReadStream({autoClose:false})) h.update(chunk);
  } finally { await handle.close(); }
  const after = lstatSync(node.path);
  if (before.dev !== after.dev || before.ino !== after.ino || before.ctimeMs !== after.ctimeMs ||
      realpathSync(node.path) !== node.path || h.digest("hex") !== node.sha256) throw Error("stage-unverified");
}
function launch(site:Site,q:Request,stage:Stage) {
  const env = Object.entries(deployEnv(site)).map(([key,value])=>`${key}=${value}`);
  const entry = join(site.root,"roam/deploy/staged",stage.archiveSha256,"package/dist/roam/cli.mjs");
  const args = jobArgv(stage.node.path,entry,q,site.root,slot(q));
  const child = spawn("/usr/bin/env",["-i",...env,...args],{cwd:dirname(path(site,q,"request.json")),env:{},detached:true,stdio:["ignore","pipe","pipe"]});
  const stdout = createHash("sha256");
  let size = 0, error = false;
  child.stdout.on("data",(bytes:Buffer)=>{
    size += bytes.length;
    if (size <= 65536) stdout.update(bytes);
  });
  child.stderr.resume();
  const failed = () => { error = true; };
  child.on("error",failed); child.stdout.on("error",failed); child.stderr.on("error",failed);
  child.once("close",(exit,signal)=>{
    try {
      const digest = !error && !signal && size <= 65536 ? stdout.digest("hex") : null;
      save(path(site,q,"exit.json"),{pid:child.pid ?? null,exit,digest});
    } catch { /* Missing exit evidence stays unknown. */ }
  });
  child.unref();
}

/** Local verification uses local files, not a fabricated remote peer. */
export function localJobs(verifyLocal:(site:Site,stage:Stage)=>Promise<Check>):LocalJobs {
  return {
    async startJob(site,q,stage) {
      let held:string|undefined;
      try {
        site = {...site}; q = hubRequest(site,q); stage = structuredClone(stage);
        const file = path(site,q,"request.json"), dir = dirname(file);
        if (publishing.has(file) || !/^[0-9a-f]{64}$/.test(stage.archiveSha256) || stage.workerSha256 !== q.workerSha256) return unknown();
        publishing.add(file); held = file;
        const revoked = join(site.runDir,q.run,`${q.action}.revoked`);
        if (lstatSync(revoked,{throwIfNoEntry:false})) return unknown();
        readInputs(site,q,()=>undefined);
        privateDirectory(dirname(dir)); privateDirectory(dir,true);
        const bytes = encodeRequest(q);
        publishEvidence(file,bytes);
        if (!(await verifyLocal({...site},structuredClone(stage))).ok) return unknown();
        await checkNode(stage.node);
        if (!privateBytes(path(site,q,"request.json"),65536).equals(bytes) ||
            lstatSync(revoked,{throwIfNoEntry:false})) return unknown();
        launch(site,q,stage);
      } catch { return unknown(); }
      finally { if (held) publishing.delete(held); }
      return unknown();
    },
    async readReceipt(site,q,expectedSlot) {
      try {
        site = {...site}; q = hubRequest(site,q);
        const file = path(site,q,"request.json");
        if (expectedSlot !== slot(q) || publishing.has(file)) return unknown();
        if (!lstatSync(file,{throwIfNoEntry:false})) return {state:"absent"};
        const bytes = privateBytes(file,65536);
        try { parseRequest(bytes); } catch { return {state:"absent"}; }
        if (!bytes.equals(encodeRequest(q))) return unknown();
        const owner = started(site,q);
        if (!lstatSync(path(site,q,"exit.json"),{throwIfNoEntry:false})) {
          return processStartIdentity(owner.pid) === owner.birth ? {state:"in-flight",started:owner} : unknown();
        }
        const exit = strictFleetJson(privateBytes(path(site,q,"exit.json"),1024)) as {pid:number;exit:number;digest:string};
        const raw = privateBytes(path(site,q,"receipt.json"),65536), receipt = bound(q,parseReceipt(raw));
        if (exit.pid !== owner.pid || exit.exit !== jobExit[receipt.outcome] || exit.digest !== hash(raw) || receipt.outcome === "unknown" ||
            receipt.boot !== await localBootId()) return unknown();
        return {state:"receipt",receipt};
      } catch { return unknown(); }
    },
  };
}

/** WireReceipt.effectSha256 covers the stable facts, not capture metadata. */
export function jobEffect(site:Site,q:Request,ref:Artifact):string {
  if (ref.name !== (q.role === "act" ? "claim.json" : "observation.json")) throw Error("invalid-input");
  const bytes = checked(path(site,q,ref.name),ref);
  if (q.role === "act") return ref.sha256;
  const capture = strictFleetJson(bytes) as {request:Request;facts:Record<string,unknown>};
  if (!encodeRequest(capture.request).equals(encodeRequest(q))) throw Error("evidence-conflict");
  const {censusAgeMs,...facts} = capture.facts;
  return effectDigest({...facts,specSha256:q.specSha256});
}

/** Construct the success envelope from the verified result, never a partial list. */
export function successReceipt(site:Site,q:Request,result:Executed,boot:string):WireReceipt {
  q = parseRequest(encodeRequest(q));
  if (site.machine !== q.target) throw Error("receipt-invalid");
  const primary = {name:result.name,bytes:result.bytes,sha256:result.sha256};
  const saved = strictFleetJson(privateBytes(path(site,q,"result.json"),limit)) as {primary:Artifact;artifacts:Artifact[];owner:{pid:number;birth:string};boot:string};
  if (!saved || saved.boot !== boot || canonicalJson(saved.primary) !== canonicalJson(primary) ||
      canonicalJson(saved.artifacts) !== canonicalJson(result.artifacts)) throw Error("receipt-invalid");
  const verified = resultArtifacts(site,q,primary,result.artifacts.slice(1));
  if (canonicalJson(verified.artifacts) !== canonicalJson(result.artifacts)) throw Error("receipt-invalid");
  requiredArtifacts(q,verified.artifacts);
  return parseReceipt(encodeReceipt({version:1,run:q.run,action:q.action,role:q.role,nonce:q.nonce,machine:site.machine,boot,
    workerSha256:q.workerSha256,outcome:"success",effectSha256:jobEffect(site,q,primary),artifacts:verified.artifacts}));
}

function nonSuccessReceipt(site:Site,q:Request,boot:string,outcome:"failed"|"unknown"):WireReceipt {
  q = parseRequest(encodeRequest(q));
  if (site.machine !== q.target) throw Error("receipt-invalid");
  return parseReceipt(encodeReceipt({version:1,run:q.run,action:q.action,role:q.role,nonce:q.nonce,machine:site.machine,boot,
    workerSha256:q.workerSha256,outcome,artifacts:[]}));
}
/** Use failed only for independently established failure, never for a thrown exception. */
export function failureReceipt(site:Site,q:Request,boot:string):WireReceipt { return nonSuccessReceipt(site,q,boot,"failed"); }
export function holdReceipt(site:Site,q:Request,boot:string):WireReceipt { return nonSuccessReceipt(site,q,boot,"unknown"); }

/** Providers call this before each file, permit or manager change. An
 * interrupted step has no completion record and cannot be replayed. */
export async function journalStep<T>(site:Site,q:Request,ordinal:number,expectedSha256:string,work:()=>Promise<T>,
  verdict?:ContinuationVerdict,beforePublish?:()=>void):Promise<T> {
  q = parseRequest(encodeRequest(q)); site = {...site};
  if (q.role !== "act" || !Number.isSafeInteger(ordinal) || ordinal < 0 || !/^[0-9a-f]{64}$/.test(expectedSha256)) throw Error("invalid-input");
  const owner = started(site,q), boot = await localBootId(), admission = await fence(site,q,verdict);
  const prepared = privateBytes(path(site,q,"prepared.json"),131072);
  if (!boot || owner.pid !== process.pid || owner.birth !== processStartIdentity(process.pid) ||
      !prepared.equals(json({request:q,owner,boot,admission})) || lstatSync(path(site,q,"result.json"),{throwIfNoEntry:false})) throw Error("not-authorized");
  if (ordinal > 0) {
    const prior = privateBytes(path(site,q,`step-${ordinal-1}.json`),4096);
    if (!privateBytes(path(site,q,`done-${ordinal-1}.json`),1024).equals(json({step:hash(prior)}))) throw Error("unknown-effect");
  }
  const intent = json({prepared:hash(prepared),ordinal,expectedSha256});
  beforePublish?.();
  publishEvidence(path(site,q,`step-${ordinal}.json`),intent);
  if (canonicalJson(await fence(site,q,verdict)) !== canonicalJson(admission)) throw Error("not-authorized");
  instruction(site,q);
  readInputs(site,q,()=>undefined);
  const result = await work();
  save(path(site,q,`done-${ordinal}.json`),{step:hash(intent)});
  return result;
}

export function recoverOutcome(run:FleetRun,q:Request,ctx:SettleContext):Promise<FleetEvent>;
export function recoverOutcome(run:FleetRun,q:Request,ctx:SettleContext,child:ChildRecovery):Promise<ChildState>;
export async function recoverOutcome(run:FleetRun,q:Request,ctx:SettleContext,child?:ChildRecovery):Promise<FleetEvent|ChildState> {
  if (child) return recoverChildOutcome(run,q,ctx,child);
  q = parseRequest(encodeRequest(q));
  const {intent} = checkGrant(run,q,ctx), {site,local} = ctx;
  const invalid = {...intent,kind:"hold",reason:"receipt-invalid"} as const;
  if (!local || site.role !== "hub") return invalid;
  let waiting = false, launched = false;
  // A missing exit can be replaced by independent evidence, never a conflicting exit.
  async function orphan(request:Request):Promise<JobState> {
    const owner = started(site,request);
    if (processStartIdentity(owner.pid) === owner.birth) return {state:"in-flight",started:owner};
    instruction(site,request);
    if (lstatSync(path(site,request,"exit.json"),{throwIfNoEntry:false})) throw Error("receipt-invalid");
    const receipt = bound(request,parseReceipt(privateBytes(path(site,request,"receipt.json"),65536)));
    if (receipt.boot !== await localBootId()) throw Error("receipt-invalid");
    return {state:"receipt",receipt};
  }
  try {
    const owner = started(site,q);
    if (processStartIdentity(owner.pid) === owner.birth) return {...intent,kind:"observe",reason:"unknown-effect"};
    let act = await local.readReceipt(site,q,"act");
    if (act.state === "unknown") act = await orphan(q);
    if (act.state === "in-flight") return {...intent,kind:"observe",reason:"unknown-effect"};
    if (act.state !== "receipt" || !privateBytes(join(run.directory,"outbox",`${q.action}.json`),65536).equals(encodeRequest(q))) return invalid;
    if (act.receipt.outcome === "unknown") return {...intent,kind:"hold",reason:"unknown-effect"};
    const event = await settle(run,q,null,{...ctx,local:{
      startJob(s,r,stage,verify) {
        if (r.role !== "observe") throw Error("invalid-input");
        launched = true;
        return local.startJob(s,r,stage,verify);
      },
      async readReceipt(s,r,key) {
        if (r.role === "act") return act;
        let read = await local.readReceipt(s,r,key);
        if (read.state === "unknown" && lstatSync(path(s,r,"started.json"),{throwIfNoEntry:false})) read = await orphan(r);
        waiting = read.state === "in-flight" || read.state === "unknown" && read.reason === "pending" ||
          launched && (read.state === "absent" || read.state === "unknown");
        return read;
      },
    }});
    return event.kind === "observe" && !waiting ? {...intent,kind:"hold",reason:"observation-missing"} : event;
  } catch { return invalid; }
}

type ChildJob = ChildState | {kind:'receipt';receipt:WireReceipt};
const childHold = (reason:string):ChildState => ({kind:'failed',reason,result:null});
function probeOwner(raw:Buffer):ChildOwner {
  const owner=strictFleetJson(raw) as ChildOwner;
  if (!owner || Object.keys(owner).sort().join()!=='birth,pid' || !Number.isSafeInteger(owner.pid) || owner.pid<=0 ||
      typeof owner.birth!=='string' || !owner.birth) throw Error('receipt-invalid');
  return owner;
}
async function childJob(jobs:LocalJobs,site:Site,q:Request,probe?:ChildProbe):Promise<ChildJob> {
  const phase:ChildPhase=q.role, observed=await jobs.readReceipt(site,q,slot(q));
  if (observed.state==='receipt') return {kind:'receipt',receipt:bound(q,observed.receipt)};
  if (observed.state==='in-flight') return {kind:'inflight',phase,started:observed.started};
  if (!probe) return {kind:'pending',phase,reason:'evidence-unavailable'};
  const s=await probe.read(site,q);
  if (!s.request) {
    if (s.started || s.receipt || s.process!==null || s.exit!==null) return childHold('evidence-conflict');
    return {kind:'unpublished',phase,launch:s.launch};
  }
  if (!s.request.equals(encodeRequest(q))) return childHold('evidence-conflict');
  if (!s.started) {
    if (s.receipt || s.process!==null || s.exit!==null) return childHold('evidence-conflict');
    return s.launch==='never-started' ? {kind:'absent',phase} : {kind:'pending',phase,reason:'dispatch-pending'};
  }
  const owner=probeOwner(s.started);
  if (s.exit!==null) {
    if (!s.receipt || !s.boot) return childHold('receipt-invalid');
    const receipt=bound(q,parseReceipt(s.receipt));
    if (receipt.boot!==s.boot || s.exit!==jobExit[receipt.outcome]) return childHold('receipt-invalid');
    return {kind:'receipt',receipt};
  }
  if (s.process==='live') return {kind:'inflight',phase,started:owner};
  if (s.process==='dead') return {kind:'orphan',phase,started:owner};
  return {kind:'pending',phase,reason:'owner-unavailable'};
}
async function orphanReceipt(site:Site,q:Request,probe:ChildProbe,expected:ChildOwner):Promise<WireReceipt> {
  const s=await probe.read(site,q);
  if (!s.request?.equals(encodeRequest(q)) || !s.started || s.process!=='dead' || s.exit!==null || !s.receipt || !s.boot)
    throw Error('receipt-invalid');
  const owner=probeOwner(s.started);
  if (owner.pid!==expected.pid || owner.birth!==expected.birth) throw Error('receipt-invalid');
  const receipt=bound(q,parseReceipt(s.receipt));
  if (receipt.boot!==s.boot) throw Error('receipt-invalid');
  return receipt;
}

/** A pinned readback is never dispatched a second time, including after restart. */
async function childReadback(dir:string,q:Request,orphan?:WireReceipt):Promise<{nonce:string;fresh:boolean}|null> {
  const root=join(dir,'observations',q.action), marker=join(root,'child-recovery.json');
  const pins=lstatSync(root,{throwIfNoEntry:false}) ? readdirSync(root).filter(name=>/^\d+\.pin$/.test(name)) : [];
  if (orphan) {
    const receipt=hash(encodeReceipt(orphan));
    if (lstatSync(marker,{throwIfNoEntry:false})) {
      const saved=strictFleetJson(privateBytes(marker,131072)) as {q:Request;receipt:string;nonce:string};
      if (!saved || Object.keys(saved).sort().join()!=='nonce,q,receipt' || saved.receipt!==receipt ||
          !encodeRequest(saved.q).equals(encodeRequest(q)) || pendingReadback(dir,q)!==saved.nonce) throw Error('evidence-conflict');
      return {nonce:saved.nonce,fresh:false};
    }
    if (pins.length) throw Error('readback-not-fresh');
    const nonce=await pinReadback(dir,q);
    save(marker,{q,receipt,nonce});
    return {nonce,fresh:true};
  }
  if (pins.length) {
    const nonce=pendingReadback(dir,q);
    return nonce ? {nonce,fresh:false} : null;
  }
  return {nonce:await pinReadback(dir,q),fresh:true};
}

async function settleChild(run:FleetRun,q:Request,route:DeployRoute|null,ctx:SettleContext,retirement:RetirementAuthority|undefined,
  probe:ChildProbe|undefined,recover:boolean):Promise<ChildState> {
  q=parseRequest(encodeRequest(q));
  checkGrant(run,q,ctx,true);
  const {site}=ctx, jobs=route??ctx.local;
  if (!jobs || (route===null)!==(site.role==='hub')) return childHold('unavailable');
  let phase:ChildPhase='act';
  try {
    let act=await childJob(jobs,site,q,probe), orphaned=false;
    if (recover && act.kind==='orphan') {
      if (!probe) return childHold('receipt-invalid');
      act={kind:'receipt',receipt:await orphanReceipt(site,q,probe,act.started)};
      orphaned=true;
    }
    if (act.kind!=='receipt') return act;
    if (lstatSync(join(run.directory,`${q.action}.revoked`),{throwIfNoEntry:false}) ||
        !privateBytes(join(run.directory,'outbox',`${q.action}.json`),65536).equals(encodeRequest(q))) return childHold('evidence-conflict');
    const claim=bound(q,act.receipt);
    if (claim.outcome==='failed') return {kind:'failed',reason:'explicit-failure',result:{kind:'result',action:q.action,outcome:'failed',pin:null,observation:null}};
    if (claim.outcome!=='success' || !claim.effectSha256) return childHold('unknown-effect');
    const artifacts=await captureArtifacts(run.directory,route,site,q,claim);
    const bytes=artifacts.get('claim.json')!;
    if (hash(bytes)!==claim.effectSha256) return childHold('evidence-conflict');
    phase='observe';
    const pinned=await childReadback(run.directory,q,orphaned?claim:undefined);
    if (!pinned) return childHold('observation-stale');
    const {nonce}=pinned, read:Request={...q,role:'observe',nonce};
    if (pinned.fresh) {
      try { await jobs.startJob(site,read,ctx.stage,ctx.verify); }
      catch { return {kind:'pending',phase:'observe',reason:'dispatch-pending'}; }
    }
    let response=await childJob(jobs,site,read,probe);
    if (recover && response.kind==='orphan') {
      if (!probe) return childHold('observation-missing');
      response={kind:'receipt',receipt:await orphanReceipt(site,read,probe,response.started)};
    }
    if (response.kind!=='receipt') return response;
    const reply=bound(read,response.receipt);
    if (reply.outcome!=='success' || reply.boot!==claim.boot || reply.effectSha256!==claim.effectSha256) return childHold('evidence-conflict');
    const observed=await captureArtifacts(run.directory,route,site,read,reply);
    const capture=strictFleetJson(observed.get('observation.json')!) as {request:Request;boot:string;facts:Record<string,unknown>};
    const facts=capture.facts;
    if (pendingReadback(run.directory,q)!==nonce || !encodeRequest(capture.request).equals(encodeRequest(read)) || capture.boot!==claim.boot || facts.run!==q.run ||
        facts.step!==q.step || facts.revision!==q.revision || effectDigest({...facts,specSha256:q.specSha256})!==claim.effectSha256)
      return childHold('evidence-conflict');
    const from={run:q.run,action:q.action};
    const outputs=claim.artifacts.filter(a=>q.verb==='catalog:retire'?a.name==='retirement.json':a.name!=='claim.json');
    if (q.verb==='catalog:retire') {
      const child=pendingChild(run,q);
      if (!retirement || run.spec.version!==3 || run.spec.retirement!==1 || outputs.length!==1) return childHold('retirement-unverified');
      const input=verifyRetirementInputs(run.spec,q.target,(child.document??child.input).ref,retirement);
      const expected=input.mode==='retire'?retirement.read(run.spec,q.target,input.expect):null;
      const parts=claim.artifacts.filter(a=>a.name!=='claim.json' && a.name!=='retirement.json')
        .map(artifact=>({artifact,bytes:artifacts.get(artifact.name)!}));
      verifyRetirementEvidence(q,input,expected,bytes,artifacts.get('retirement.json')!,parts,{...facts,specSha256:q.specSha256});
    }
    if (outputs.length!==1 || outputs[0].sha256!==facts.outputSha256 || facts.verb!==q.verb || facts.parent!==q.parent ||
        facts.inputsSha256!==q.inputsSha256 || facts.ordinal!==q.ordinal) return childHold('evidence-conflict');
    const ref={from:{...from,slot:'act'},artifact:outputs[0]};
    const observation={from:{...from,slot:slot(read)},artifact:reply.artifacts.find(a=>a.name==='observation.json')!};
    return {kind:'done',result:{kind:'result',action:q.action,outcome:'success',pin:{machine:q.target,ref},observation}};
  } catch (error) {
    if (error instanceof Error && error.message==='invalid-input') return childHold('receipt-invalid');
    if (error instanceof Error && ['receipt-invalid','evidence-conflict','retirement-unverified','readback-not-fresh'].includes(error.message)) return childHold(error.message);
    if (recover) return childHold('receipt-invalid');
    return {kind:'pending',phase,reason:'evidence-unavailable'};
  }
}

/** The six-argument form exposes nonterminal states to the journal owner.
 * The five-argument form never returns a terminal unknown: it throws while unresolved. */
export function settleMigrationChild(run:FleetRun,q:Request,route:DeployRoute|null,ctx:SettleContext,retirement?:RetirementAuthority):Promise<ChildResult>;
export function settleMigrationChild(run:FleetRun,q:Request,route:DeployRoute|null,ctx:SettleContext,retirement:RetirementAuthority|undefined,probe:ChildProbe):Promise<ChildState>;
export async function settleMigrationChild(run:FleetRun,q:Request,route:DeployRoute|null,ctx:SettleContext,retirement?:RetirementAuthority,probe?:ChildProbe):Promise<ChildResult|ChildState> {
  const state=await settleChild(run,q,route,ctx,retirement,probe,false);
  if (probe) return state;
  if (state.kind==='done') return state.result;
  if (state.kind==='failed' && state.result) return state.result;
  throw Error(state.kind==='failed' ? state.reason : 'child-pending');
}
async function recoverChildOutcome(run:FleetRun,q:Request,ctx:SettleContext,child:ChildRecovery):Promise<ChildState> {
  return settleChild(run,q,child.route,ctx,child.retirement,child.probe,true);
}

/** The journal references the domain output. A08 also requires a stable claim about that output. */
export function childProvider(p:Provider):Provider {
  function facts(q:Request,outputSha256:string) {
    if (q.parent===q.run || (q.step!=='prepare' && q.step!=='convert') || !/^[0-9a-f]{64}$/.test(outputSha256))
      throw Error('invalid-input');
    return {run:q.run,parent:q.parent,step:q.step,verb:q.verb,revision:q.revision,ordinal:q.ordinal,inputsSha256:q.inputsSha256,outputSha256};
  }
  return {
    async act(site,q){
      if (q.role!=='act' || q.parent===q.run || (q.step!=='prepare' && q.step!=='convert')) throw Error('invalid-input');
      const output=await p.act(site,q);
      if (!isArtifact(output) || output.name==='claim.json') throw Error('evidence-conflict');
      checked(path(site,q,output.name),output);
      const data=Buffer.from(canonicalJson({...facts(q,output.sha256),specSha256:q.specSha256})+'\n');
      publishEvidence(path(site,q,'claim.json'),data);
      return {name:'claim.json',bytes:data.length,sha256:hash(data),artifacts:[output]};
    },
    async observe(site,q,nonce){
      const sample=await p.observe(site,q,nonce);
      const actual=sample.facts.outputSha256;
      if (typeof actual!=='string') throw Error('child-readback-missing');
      const body=facts(q,actual);
      return {...sample,facts:body,digest:effectDigest({...body,specSha256:q.specSha256})};
    },
  };
}
