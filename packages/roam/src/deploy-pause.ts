import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { withProcessLock } from "@spider/herdr/sessions/registry";
import { inspectIdLock } from "@spider/herdr/sessions/id-lock";
import { artifactPath, canonicalJson, parseRequest, parseSession, strictFleetJson, type Artifact, type Check, type Provider, type Request, type Roster, type Site } from "./deploy-wire";
import { effectDigest } from "./fleet-evidence";
import { privateBytes, publishEvidence, validJob } from "./fleet-observe";
import { journalStep } from "./deploy-action";
import { readAdmission, revokePermits, setAdmission, withDeployAdmission } from "./deploy-admission";
import { inhibit, inhibited, type InhibitionJournal, type PinnedCoreRoute } from "./deploy-inhibit";
import { assertQuiet, census, type CensusResult, type TurnObservation } from "./deploy-roster";
import { readPreflight, type PreflightProof } from "./preflight";
import { beginPause, endPause, readPause, readPauseGeneration } from "./maintenance";
import { createDeployManagerPorts, createManagerJobs, type Job } from "./maintenance-jobs";
import { readSavedPause, savePause, runMaintenanceWithPorts, type MaintenancePorts, type MaintenanceRecord } from "./maintenance-cli";
import { drainRoster, withDrainPorts, type DrainPorts } from "./deploy-drain";
import { probeLocalProcess } from "./relocate/local";
import { localProcessTree } from "./relocate/local-process";

type Ref = InhibitionJournal;
type Location = Ref["from"];
export type PauseInputs = {roster:Ref; external:Ref; writers:Ref; proof:Ref; stage:Ref; pauseAction:string};
type StagePort = (site:Site,q:Request)=>Promise<Artifact>;
type InputsPort = <T>(site:Site,q:Request,parse:(v:unknown)=>T)=>T;
type OwnerIO = Pick<DrainPorts,"probe"|"signal"> & {tree:typeof localProcessTree;inspect:typeof inspectIdLock};
const localOwner:OwnerIO={probe:probeLocalProcess,tree:localProcessTree,inspect:inspectIdLock,
  async signal(pid,signal) { process.kill(pid,signal); }};
type Adapters = {
  process:OwnerIO; endPause:typeof endPause; now():number; wait(ms:number):Promise<void>;
  readPreflight:typeof readPreflight; census:typeof census; inhibit:typeof inhibit; inhibited:typeof inhibited;
  step:typeof journalStep; assertQuiet:typeof assertQuiet;
};
const local:Adapters = {process:localOwner,endPause,now:Date.now,wait:ms=>delay(ms),readPreflight,census,inhibit,inhibited,step:journalStep,assertQuiet};
export type PauseBindings = {
  readInputs:InputsPort; verifyStage:StagePort; verifyProbe:NonNullable<Parameters<typeof readPreflight>[2]>;
  authorize(site:Site,q:Request,inputs:PauseInputs):Promise<Check>;
  workerSha256:string; settingsSha256:string; authoritySha256:string; releaseSha256:string; route:PinnedCoreRoute;
  adapters?:Partial<Adapters & Pick<MaintenancePorts,"observeJobs"|"verifyDrained">>;
};
const bindings = new AsyncLocalStorage<PauseBindings>();
export function withPauseInputs<T>(ports:PauseBindings, work:()=>Promise<T>):Promise<T> {
  return bindings.run(ports,work);
}
const hash = (b:Buffer|string)=>createHash("sha256").update(b).digest("hex");
const same = (a:unknown,b:unknown)=>canonicalJson(a)===canonicalJson(b);
const digest = (x:unknown)=>typeof x==="string" && /^[a-f0-9]{64}$/.test(x);
function check(ok:unknown, reason="evidence-conflict"):asserts ok { if (!ok) throw Error(reason); }
function keys(v:unknown,names:string) {
  check(v && typeof v==="object" && !Array.isArray(v) && Object.keys(v).sort().join(" ")===names,"invalid-input");
}
export function parsePauseInputs(value:unknown):PauseInputs {
  keys(value,"external pauseAction proof roster stage writers");
  const input=value as PauseInputs;
  check(digest(input.pauseAction));
  for (const ref of [input.roster,input.external,input.writers,input.proof,input.stage]) {
    keys(ref,"artifact from"); keys(ref.artifact,"bytes name sha256"); keys(ref.from,"action run slot");
    const {artifact:a,from}=ref;
    check(digest(a.sha256) && Number.isSafeInteger(a.bytes) && a.bytes>0 && a.bytes<=1048576 &&
      typeof a.name==="string" && /^[a-z0-9-]{1,32}(\.[a-z0-9]{1,8})?$/.test(a.name) && digest(from.action) &&
      typeof from.run==="string" && /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(from.run) &&
      typeof from.slot==="string" && /^(act|in|observe-[a-f0-9]{32})$/.test(from.slot));
  }
  return input;
}
function context(site:Site,q:Request) {
  const b=bindings.getStore();
  check(b && site.machine===q.target && q.step===q.verb && (q.step==="pause" || q.step==="stop") &&
    q.workerSha256===b.workerSha256 && [b.workerSha256,b.releaseSha256,b.settingsSha256,b.authoritySha256].every(digest),"not-authorized");
  const input=b.readInputs(site,q,parsePauseInputs);
  check(q.step!=="pause" || input.pauseAction===q.action);
  const at={run:q.run,action:q.action,slot:q.role==="act"?"act":`observe-${q.nonce.replaceAll("-","")}`};
  const pause={run:q.run,action:input.pauseAction,slot:"act"};
  const path=(origin:Location,name:string)=>artifactPath(site,q.run,origin.action,origin.slot,name);
  const file=(name:string)=>path(pause,name);
  function bytes(ref:Ref) {
    check(ref.from.run===q.run);
    const data=privateBytes(path(ref.from,ref.artifact.name),1048576);
    check(ref.artifact.bytes===data.length && ref.artifact.sha256===hash(data));
    return data;
  }
  const roster=strictFleetJson(bytes(input.roster)) as Roster;
  check(Array.isArray(roster.sessions) && Array.isArray(roster.jobs) && roster.jobs.every(validJob) &&
    same(roster.external,input.external.artifact) && same(roster.writers,input.writers.artifact));
  const ids=new Set<string>(),pids=new Set<number>();
  for (const saved of roster.sessions) {
    const {home}=parseSession(saved);
    check(home.machine===site.machine && !ids.has(home.sessionId) && !pids.has(home.owner!.pid));
    ids.add(home.sessionId); pids.add(home.owner!.pid);
  }
  bytes(input.external); bytes(input.stage);
  const writers=strictFleetJson(bytes(input.writers)) as {sessions:{session:string;terminalPid:number;terminalBirth:string}[]};
  check(same(input.stage,input.proof) && input.proof.from.slot==="act" && input.proof.artifact.name==="proof.json");
  const wrapped=strictFleetJson(bytes(input.proof)) as {run:string;action:string;workerSha256:string;proof:PreflightProof};
  keys(wrapped,"action proof run workerSha256");
  const stageRequest=parseRequest(privateBytes(path(input.proof.from,"request.json"),65536));
  const proof=wrapped.proof;
  check(stageRequest.role==="act" && stageRequest.step==="stage" && stageRequest.run===q.run && stageRequest.target===site.machine &&
    stageRequest.action===input.proof.from.action && stageRequest.specSha256===q.specSha256 && stageRequest.workerSha256===q.workerSha256 &&
    wrapped.run===q.run && wrapped.action===stageRequest.action && wrapped.workerSha256===q.workerSha256 &&
    proof.version===1 && proof.machine===site.machine && proof.run===stageRequest.nonce && proof.releaseSha256===b.releaseSha256 &&
    proof.mode==="compatible" && proof.result==="pass" && same(proof.jobs,roster.jobs));
  const io={...local,...b.adapters};
  const jobs=()=>createManagerJobs(createDeployManagerPorts(site));
  const observeJobs:MaintenancePorts["observeJobs"]=io.observeJobs ?? (root=>jobs().observeJobs(root));
  const verifyDrained:MaintenancePorts["verifyDrained"]=io.verifyDrained ?? ((root,saved)=>jobs().verifyDrained(root,saved));
  const from={external:input.external.from,writers:input.writers.from};
  const binding=hash(canonicalJson({input,spec:q.specSha256,worker:q.workerSha256,machine:q.target,authority:b.authoritySha256}));
  return {site,q,b,input,roster,writers,proof,io,observeJobs,verifyDrained,at,from,pause,path,file,binding};
}
type Context=ReturnType<typeof context>;
type Fence={binding:string;run:string;generation:number;startedAt:number;expiresAt:number};
type Permit={fence:Fence; first:readonly TurnObservation[]; second:readonly TurnObservation[]; journal:Ref};
export type PauseObservation = {state:"not-started"}|({state:"closed";journal:Ref|null}|{state:"drained";journal:Ref;permit:Permit}|{state:"cancelled";reason:"busy"}) & Fence;
const exists=(path:string)=>!!lstatSync(path,{throwIfNoEntry:false});
function load<T>(file:string):T { return strictFleetJson(privateBytes(file,1048576)) as T; }
function publish(file:string,value:unknown) {
  const data=Buffer.from(canonicalJson(value));
  check(data.length<=1048576);
  if (exists(file)) check(privateBytes(file,1048576).equals(data));
  else publishEvidence(file,data);
}
function fenceRecord(c:Context):Fence {
  const f=load<Fence>(c.file("fence.json"));
  check(f.binding===c.binding && f.run===c.q.run && Number.isSafeInteger(f.startedAt) && f.startedAt>=0 &&
    Number.isSafeInteger(f.generation) && f.generation>=2 && f.expiresAt===f.startedAt+120000);
  return f;
}
async function fenced(c:Context,f:Fence) {
  const state=await readAdmission(c.site.root), marker=readPause(c.site.root);
  check(state.state==="valid" && state.mode==="closed" && state.run===f.run && state.generation===f.generation &&
    marker && "run" in marker && marker.run===f.run,"pause-owner");
}
function journal(c:Context,f:Fence):Ref|null {
  const name="journal.json", file=c.file(name);
  if (!exists(file)) return null;
  const data=privateBytes(file,1048576);
  check(data.equals(Buffer.from(canonicalJson({version:1,source:c.pause,prior:c.input.external,generation:f.generation}))));
  return {from:c.pause,artifact:{name,bytes:data.length,sha256:hash(data)}};
}
// agent_settled is the only idle transition. Require a new heartbeat, not two copies of a stale idle record.
const heartbeatMs=2000;
function idle(a:TurnObservation,b:TurnObservation,f:Fence) {
  return a.state==="idle" && b.state==="idle" && a.seq!==null && a.seq===b.seq &&
    a.renewedAt!==null && b.renewedAt!==null && a.renewedAt>f.startedAt && b.renewedAt>a.renewedAt &&
    a.renewedAt<=a.observedAt && b.renewedAt<=b.observedAt && b.observedAt-a.observedAt>=heartbeatMs && b.observedAt<=f.expiresAt;
}
function checkTurns(c:Context,turns:readonly TurnObservation[]) {
  check(turns.length===c.roster.sessions.length);
  c.roster.sessions.forEach((s,i)=>{
    const t=turns[i];
    check(t.session===s.home.sessionId && t.boot===s.boot && same(t.owner,s.home.owner),"owner-drift");
  });
}
/** No job launch, fence change, census publication or manager mutation. */
export async function observePause(site:Site,q:Request):Promise<PauseObservation> {
  const c=context(site,q), state=await readAdmission(site.root);
  if (!exists(c.file("fence.json"))) {
    check(state.state==="valid" && state.mode==="normal" && !readPause(site.root));
    return {state:"not-started"};
  }
  const f=fenceRecord(c), j=journal(c,f), marker=readPause(site.root);
  if (!marker && !j && state.state==="valid") {
    if (state.mode==="normal" && state.generation===f.generation-2) return {state:"not-started"};
    check(state.run===q.run && state.generation===f.generation && cancelling(c,f));
    if (state.mode==="closed") return {...f,state:"closed",journal:null};
    check(state.mode==="normal");
    const saved=await readSavedPause(site.root,q.run);
    check(saved.phase==="restored" || saved.phase==="fenced" && same(sorted(await c.observeJobs(site.root)),sorted(saved.jobs)),"job-drift");
    return {...f,state:"cancelled",reason:"busy"};
  }
  // beginPause and setAdmission each advance the generation once. A marker alone still excludes work.
  if (marker && "run" in marker && marker.run===q.run && !j && readPauseGeneration(site.root)===f.generation-1)
    return {...f,state:"closed",generation:f.generation-1,journal:null};
  await fenced(c,f);
  const saved=await readSavedPause(site.root,q.run);
  const {record,path}=maintenanceRecord(c,saved.record.action);
  check(same(record,saved.record) && same(record,load(path)) && same(sorted(saved.jobs),sorted(c.roster.jobs)));
  if (!j || saved.phase!=="drained" || !exists(c.file("permit.json"))) return {...f,state:"closed",journal:j};
  const permit=load<Permit>(c.file("permit.json"));
  check(same(permit.fence,f) && same(permit.journal,j));
  checkTurns(c,permit.first); checkTurns(c,permit.second);
  check(permit.second.every((t,i)=>idle(permit.first[i],t,f)));
  const drained=await c.verifyDrained(site.root,saved.jobs);
  await fenced(c,f);
  return drained.ok ? {...f,state:"drained",permit,journal:j} : {...f,state:"closed",journal:j};
}
function sorted(jobs:readonly Job[]) { return [...jobs].sort((a,b)=>a.label.localeCompare(b.label)); }
async function sample(c:Context,f:Fence):Promise<CensusResult> {
  await fenced(c,f);
  const result=await c.io.census(c.site,c.roster,c.from,c.at,"compatible");
  await fenced(c,f);
  check(result.strictness==="compatible" && result.valid,"owner-drift");
  checkTurns(c,result.turns);
  return result;
}
function cancelling(c:Context,f:Fence):boolean {
  const path=c.file("busy.json");
  if (!exists(path)) return false;
  const busy=load<{reason:string;fence:Fence}>(path);
  check(busy.reason==="busy" && same(busy.fence,f) && !journal(c,f));
  return true;
}
async function cancel(c:Context,f:Fence,current?:CensusResult):Promise<Check> {
  const root=c.site.root;
  check(!journal(c,f) && same(sorted(await c.observeJobs(root)),sorted(c.roster.jobs)),"job-drift");
  if (!cancelling(c,f)) {
    check(current && c.io.now()>=f.expiresAt);
    await fenced(c,f);
    publish(c.file("busy.json"),{fence:f,reason:"busy",busy:current.busy,turns:current.turns,writers:current.writers,expiresAt:f.expiresAt});
  }
  if (readPause(root)) {
    await fenced(c,f);
    await revokePermits(root,f.run);
    await fenced(c,f);
    check(await c.io.endPause(root,f.run)==="released");
  }
  const before=await readAdmission(root);
  check(before.state==="valid" && before.mode==="closed" && before.generation===f.generation && before.run===f.run);
  await setAdmission(root,f.run,"normal");
  const state=await readAdmission(root);
  check(state.state==="valid" && state.mode==="normal" && state.generation===f.generation && state.run===f.run);
  return {ok:false,reason:"busy"};
}
async function drain(c:Context):Promise<Check> {
  const f=fenceRecord(c), {io,site,roster,from,at,b}=c;
  if (journal(c,f)) return {ok:true}; // Read back the old intent below. Never repeat inhibit.
  let first:readonly TurnObservation[]|undefined;
  for (;;) {
    const current=await sample(c,f), now=io.now();
    check(now>=f.startedAt && current.turns.every(t=>t.state!=="stopped" && t.observedAt<=now));
    if (now<=f.expiresAt && (!current.turns.length || first && current.turns.every((t,i)=>idle(first![i],t,f)))) {
      const proof={fence:f,first:first??[],second:current.turns};
      publish(c.file("settled.json"),proof);
      await fenced(c,f);
      if (io.now()>f.expiresAt) return cancel(c,f,current);
      // A10 also stops the manager. Do not inhibit it until work has drained.
      const result=await io.inhibit(site,roster.external,from.external,b.route,at,"compatible");
      check(result.strictness==="compatible" && result.journal && same(journal(c,f),{artifact:result.journal,from:at}));
      return {ok:true}; // A reply is not proof of the manager transition.
    }
    if (now>=f.expiresAt) return cancel(c,f,current);
    first=current.turns;
    await io.wait(Math.min(heartbeatMs,f.expiresAt-now));
  }
}

async function externalCheck(c:Context,j:Ref):Promise<Check> {
  const result=await c.io.inhibited(c.site,c.roster.external,c.from.external,j,c.b.route,c.at,"compatible");
  check(result.strictness==="compatible");
  return result;
}
async function close(c:Context) {
  const {site,q,file,io}=c, root=site.root;
  const state=await readAdmission(root);
  if (!exists(file("fence.json"))) {
    check(state.state==="valid" && state.mode==="normal" && !readPause(root));
    const startedAt=io.now();
    publish(file("fence.json"),{run:q.run,binding:c.binding,generation:state.generation+2,startedAt,expiresAt:startedAt+120000});
  }
  const f=fenceRecord(c), marker=readPause(root);
  if (!marker) {
    check(state.state==="valid" && state.mode==="normal" && state.generation===f.generation-2);
    check((await beginPause(root,q.run)).status==="paused");
  } else check("run" in marker && marker.run===q.run);
  if (readPauseGeneration(root)===f.generation-1) await setAdmission(root,q.run,"closed");
  await fenced(c,f);
  return {version:1 as const,run:q.run,status:"paused" as const};
}
function maintenance(c:Context):MaintenancePorts {
  const {site,q,proof,io,b}=c;
  const {version,machine,releaseSha256,rosterSha256,observedAt,expiresAt}=proof, run=q.run;
  let closed=false;
  return {
    authority:()=>b.authorize(site,q,c.input),
    async loaderCapability(jobs) {
      check(same(sorted(jobs),sorted(proof.jobs)));
      if (!closed && !exists(c.file("fence.json"))) {
        const verified=await b.verifyStage(site,q);
        check(verified.sha256===c.input.stage.artifact.sha256 && verified.bytes===c.input.stage.artifact.bytes);
      }
      return {ok:true};
    },
    async externalInhibition() {
      if (!closed) return {ok:true}; // Before closure only the authenticated prior snapshot is required.
      const f=fenceRecord(c), j=journal(c,f);
      check(j);
      // A10 publishes this file exclusively. A crash after its sync must not repeat that publication.
      const path=c.file("inhibited.json");
      let result:Check;
      if (exists(path)) {
        check(same(load(path),{version:1,strictness:"compatible",run,generation:f.generation,prior:c.roster.external.sha256,warnings:[]}));
        result={ok:true};
      } else result=await externalCheck(c,j);
      if (result.ok) {
        const settled=load<Omit<Permit,"journal">>(c.file("settled.json"));
        check(same(settled.fence,f));
        await fenced(c,f);
        publish(c.file("permit.json"),{...settled,journal:j});
      }
      return result;
    },
    async readPreflight(file) {
      check(file===join(site.root,"roam","preflight",run,machine,"proof.json"));
      const actual=join(site.root,"roam","preflight",proof.run,machine,"proof.json");
      const value=await io.readPreflight(actual,{version,run:proof.run,machine,releaseSha256,rosterSha256,observedAt,expiresAt},b.verifyProbe);
      check(same(value,proof));
      return value;
    },
    observeJobs:c.observeJobs,verifyDrained:c.verifyDrained,drainJobs:()=>drain(c),
    deployment:{async close() { const result=await close(c); closed=true; return result; },reconcile:()=>drain(c)},
  };
}
export function pausePorts(site:Site,q:Request):MaintenancePorts {
  check(q.step==="pause" && q.role==="act");
  return maintenance(context(site,q));
}
function common(c:Context,generation:number) {
  const {run,step,revision,specSha256}=c.q;
  return {run,step,revision,specSha256,settingsSha256:c.b.settingsSha256,generation};
}
function claim(c:Context,facts:Record<string,unknown>):Artifact {
  const {censusAt,...stable}=facts;
  const name="claim.json", data=Buffer.from(canonicalJson(stable)+"\n"), file=c.path(c.at,name);
  if (exists(file)) check(privateBytes(file,1048576).equals(data));
  else publishEvidence(file,data);
  return {name,sha256:hash(data),bytes:data.length};
}
function observation(c:Context,nonce:string,facts:Record<string,unknown>) {
  check(c.q.role==="observe" && nonce===c.q.nonce);
  return {action:c.q.action,target:c.site.machine,at:c.io.now(),job:nonce,digest:effectDigest(facts),facts};
}
async function permitted(c:Context) {
  const status=await observePause(c.site,c.q);
  check(status.state==="drained","not-drained");
  return status;
}
async function unchanged(c:Context,permit:Permit,stopped:ReadonlySet<string>) {
  const current=await sample(c,permit.fence);
  for (const [i,t] of current.turns.entries()) {
    if (stopped.has(t.session)) check(t.state==="stopped","owner-drift");
    else check(t.state==="idle" && t.seq===permit.second[i].seq && t.renewedAt!==null &&
      t.renewedAt>=permit.second[i].renewedAt! && t.observedAt>=permit.second[i].observedAt &&
      t.observedAt-t.renewedAt<=2*heartbeatMs,"busy");
  }
}
async function pauseFacts(c:Context) {
  const status=await permitted(c);
  if (c.q.role==="observe") check((await externalCheck(c,status.journal)).ok);
  const jobs=await c.observeJobs(c.site.root);
  check(jobs.every(j=>validJob(j) && !j.active));
  await unchanged(c,status.permit,new Set());
  return {...common(c,status.generation),jobs};
}
function maintenanceRecord(c:Context,action:string) {
  const {site,proof,b}=c, {version,machine,releaseSha256,rosterSha256,observedAt,expiresAt}=proof, run=c.q.run;
  const record:MaintenanceRecord={version,run,machine,releaseSha256,rosterSha256,observedAt,expiresAt,action,
    preflight:join(site.root,"roam","preflight",run,machine,"proof.json"),authoritySha256:b.authoritySha256,
    loadersSha256:proof.launchSha256,inhibitionSha256:c.roster.external.sha256};
  const path=join(site.root,"roam",`deploy-pause-${run}.json`);
  return {record,path};
}
async function runPause(c:Context) {
  const {site,q}=c, run=q.run, {record,path}=maintenanceRecord(c,q.nonce);
  publish(path,record);
  let reason="unavailable";
  const code=await runMaintenanceWithPorts(site.root,["pause","--run",run,"--record",path],{
    out(line) { reason=JSON.parse(line).reason; },err() {},
  },maintenance(c));
  if (code!==0) throw Error(reason==="busy"?"busy":"not-drained");
  return claim(c,await pauseFacts(c));
}
/** Continue only a saved local drain. The dispatcher never republishes the act. */
export async function resumePause(site:Site,q:Request):Promise<Artifact> {
  check(q.step==="pause" && q.role==="act");
  const c=context(site,q), prior=await observePause(site,q);
  check(prior.state!=="not-started","not-authorized");
  check(prior.state!=="cancelled","busy");
  check((await c.b.authorize(site,q,c.input)).ok,"not-authorized");
  if (prior.state==="drained") return claim(c,await pauseFacts(c));
  const f=fenceRecord(c);
  if (!prior.journal && prior.generation===f.generation && (cancelling(c,f) || c.io.now()>=f.expiresAt)) {
    // Cancellation needs the saved jobs and generation, never a fresh preflight expiry.
    await withProcessLock(join(site.root,"roam"),"maintenance-operation",async()=>{
      const saved=await readSavedPause(site.root,q.run);
      check(saved.phase==="fenced" && same(sorted(saved.jobs),sorted(c.roster.jobs)));
      await cancel(c,f,cancelling(c,f)?undefined:await sample(c,f));
      check(same(sorted(saved.jobs),sorted(await c.observeJobs(site.root))),"job-drift");
      await savePause(site.root,{...saved,phase:"restored"},"fenced");
    });
    throw Error("busy");
  }
  return runPause(c);
}
export const pauseProvider:Provider={
  async act(site,q) {
    check(q.step==="pause" && q.role==="act");
    const c=context(site,q);
    return c.io.step(site,q,0,c.binding,()=>runPause(c));
  },
  async observe(site,q,nonce) {
    check(q.step==="pause" && q.role==="observe" && q.nonce===nonce);
    const c=context(site,q);
    return observation(c,nonce,await pauseFacts(c));
  },
};

async function stopFacts(c:Context) {
  const status=await permitted(c);
  const quiet=await c.io.assertQuiet(c.site,c.roster,c.from,c.at,"compatible");
  check(quiet.strictness==="compatible");
  if (c.q.role==="observe") check((await externalCheck(c,status.journal)).ok);
  const censusAt=c.io.now(), current=await sample(c,status);
  check(current.homes.length===c.roster.sessions.length && current.homes.every(h=>h.owner===null) &&
    current.turns.every(t=>t.state==="stopped"),"owner-survived");
  for (const row of c.roster.sessions) {
    check(await c.io.process.inspect(join(c.site.root,"herdr"),row.home.sessionId)===null,"owner-survived");
  }
  await fenced(c,status);
  return {...common(c,status.generation),quiet:true,homes:current.homes,censusAt};
}
export const stopProvider:Provider={
  async act(site,q) {
    check(q.step==="stop" && q.role==="act");
    const c=context(site,q), status=await permitted(c);
    check((await c.b.authorize(site,q,c.input)).ok,"not-authorized");
    // A10 writes once per slot: the act checks before signalling, the independent observer checks after exit.
    check((await externalCheck(c,status.journal)).ok,"external-unfenced");
    const ownerIO=c.io.process;
    let ordinal=0;
    await withDrainPorts({
      now:c.io.now,wait:c.io.wait,probe:ownerIO.probe,signal:ownerIO.signal,
      tree:pid=>ownerIO.tree(pid,{verifyAncestry:true}),
      async released(row) { return await ownerIO.inspect(join(site.root,"herdr"),row.home.sessionId)===null; },
      async intent(row,work) {
        const expected=hash(canonicalJson({binding:c.binding,generation:status.generation,row}));
        await c.io.step(site,q,ordinal++,expected,()=>withDeployAdmission(site.root,work));
      },
      async permit(row,stopped) {
        const latest=await permitted(c);
        check(same(latest.permit,status.permit));
        await unchanged(c,status.permit,stopped);
        const owner=row.home.owner!, pin=c.writers.sessions.find(s=>s.session===row.home.sessionId);
        check(pin,"owner-drift");
        if (row.launcher==="herdr-shell-child") {
          const shell=await ownerIO.probe(pin.terminalPid);
          check(shell.kind==="live" && shell.startIdentity===pin.terminalBirth && pin.terminalPid!==owner.pid,"owner-drift");
          const tree=await ownerIO.tree(pin.terminalPid,{verifyAncestry:true,targetPid:owner.pid});
          check(tree.descendants.some(d=>d.pid===owner.pid && d.startIdentity===owner.birth && d.ancestryVerified!==false),"owner-drift");
        }
        const lock=await ownerIO.inspect(join(site.root,"herdr"),row.home.sessionId);
        check(lock && lock.identity.pid===owner.pid && lock.identity.startIdentity===owner.birth &&
          lock.bootId===row.boot && lock.pendingOperationId===null,"owner-drift");
        await fenced(c,status);
      },
    },()=>drainRoster(site,c.roster));
    return claim(c,await stopFacts(c));
  },
  async observe(site,q,nonce) {
    check(q.step==="stop" && q.role==="observe" && q.nonce===nonce);
    const c=context(site,q);
    return observation(c,nonce,await stopFacts(c));
  },
};
