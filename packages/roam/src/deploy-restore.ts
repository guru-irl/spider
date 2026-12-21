import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import { journalStep, readInputs } from './deploy-action';
import { grantService, readAdmission, readServicePermit, revokePermits, setAdmission } from './deploy-admission';
import { createAbortAuthorizer, pinClosedPause, pinContinuation, type AbortProof, type ContinuationVerdict, type Ref } from './deploy-continue';
import { adoptionSelectionDigest, checkAdoption, parseLaunchEvidence, type RestartEvidence } from './deploy-health';
import { namedRestarterHold, restoreExternal, type PinnedCoreRoute, type RestarterStrictness } from './deploy-inhibit';
import { parseRestartInputs, restartProvider, type RestartPorts } from './deploy-supervisor';
import { observePause, withPauseInputs, type PauseBindings } from './deploy-pause';
import { parseReplacements } from './deploy-replacements';
import { artifactPath, canonicalJson, isArtifact, parseSession, strictFleetJson, type Artifact, type Check, type Job,
  type Provider, type ProviderArtifact, type Request, type Session, type Site } from './deploy-wire';
import { privateBytes, publishEvidence, validJob } from './fleet-observe';
import { presenceBuild, type FleetSpec, type Home } from './fleet-record';
import { endPause, readPause } from './maintenance';
import { readSavedPause, savePause } from './maintenance-cli';
import { createDeployManagerPorts, createManagerJobs } from './maintenance-jobs';
import { sameJobs } from './maintenance-resume';

/** Resolved by the driver from the authenticated run, never cast from inputs.json.
 * The published jobs are expectedJobs computed before publication, not a sample
 * learned from the machine being restored. */
export type RestorePlan = {
  pause:Request; generation:number; external:Ref; journal:Ref; closed?:Ref;
  route:PinnedCoreRoute; strict:RestarterStrictness; sessions:readonly Session[]; successors:readonly RestartEvidence[];
  release:{kind:'published'; publication:'success'; install:string; replacements:Ref; jobs:readonly Job[]} |
    {kind:'abort'|'trial'|'apply-restore'; publicationIntent:false};
};
type Adapters = Pick<ReturnType<typeof createManagerJobs>,'observeJobs'|'restoreJobs'> & {
  observePause:typeof observePause; restoreExternal:typeof restoreExternal; checkAdoption:typeof checkAdoption;
};
export type RestoreBindings = {
  /** Check the exact grant, stage, publication claim and independent installed readback, or the exclusive old-pin arm. */
  authorize(site:Site,q:Request):Promise<(RestorePlan & {request:Request})|null>;
  /** Prove no outstanding writer, start or launch. An unknown outcome is not settled. */
  settle(site:Site,q:Request):Promise<Check>;
  health(site:Site,q:Request):Promise<Check>;
  restart?:Omit<RestartPorts,'authorizeAbort'|'readInputs'>;
  abortProof(site:Site,q:Request):Promise<AbortProof|null>;
  inspectExternal(site:Site,q:Request,plan:RestorePlan,terminals:Record<string,string>):Promise<'before'|'after'|'unknown'>;
  pause?:PauseBindings;
  verdict?:ContinuationVerdict;
  adapters?:Partial<Adapters>;
};
const bindings=new AsyncLocalStorage<RestoreBindings>();
export function withRestoreInputs<T>(ports:RestoreBindings,work:()=>Promise<T>):Promise<T> {
  return bindings.run(ports,work);
}
const hash=(data:Buffer|string)=>createHash('sha256').update(data).digest('hex');
function requireState(ok:unknown,reason='not-authorized'):asserts ok { if (!ok) throw Error(reason); }
function bytes(site:Site,q:Request,ref:Ref) {
  const {artifact,from}=ref;
  requireState(isArtifact(artifact) && from.run===q.run && from.slot==='act');
  const data=privateBytes(artifactPath(site,q.run,from.action,from.slot,artifact.name),1048576);
  requireState(data.length===artifact.bytes && hash(data)===artifact.sha256);
  return data;
}
function claim(site:Site,q:Request,facts:Record<string,unknown>,artifacts:Artifact[]):ProviderArtifact {
  const {censusAt,...stable}=facts, data=Buffer.from(canonicalJson(stable)+'\n');
  publishEvidence(artifactPath(site,q.run,q.action,'act','claim.json'),data);
  return {name:'claim.json',sha256:hash(data),bytes:data.length,artifacts};
}
function expected(site:Site,q:Request,release:RestorePlan['release'],prior:readonly Job[]) {
  requireState(prior.every(validJob) && new Set(prior.map(j=>j.label)).size===prior.length);
  if (release.kind!=='published') return prior;
  const {jobs,replacements,install}=release;
  requireState(release.publication==='success' && replacements.artifact.name==='replacements.json' && replacements.from.action===install);
  const changes=parseReplacements(bytes(site,q,replacements),q.run,install).replacements;
  requireState(jobs.length===prior.length && jobs.every(validJob));
  let changed=0;
  for (const old of prior) {
    const job=jobs.find(j=>j.label===old.label);
    requireState(job && same({...job,definitionSha256:old.definitionSha256,node:old.node},old));
    if (job.definitionSha256===old.definitionSha256) { requireState(job.node===old.node); continue; }
    changed++;
    requireState(changes.some(row=>row.kind===(site.role==='box'?'systemd-service':'launchd') && row.id===old.label &&
      row.priorSha256===old.definitionSha256 && row.newSha256===job.definitionSha256));
  }
  // External restarters validate their own replacement rows during restoration.
  requireState(changed===changes.filter(row=>prior.some(job=>job.label===row.id)).length);
  return jobs;
}
async function authority(site:Site,q:Request,abort:boolean) {
  const ports=bindings.getStore();
  requireState(ports && q.target===site.machine && q.parent===q.run && q.verb===q.step && q.input.name==='spec.json' && q.input.sha256===q.specSha256);
  const plan=await ports.authorize(site,q);
  requireState(plan && same(plan.request,q) && (plan.release.kind!=='published')===abort && (await ports.settle(site,q)).ok);
  const raw=privateBytes(artifactPath(site,q.run,q.action,'in',q.input.name),1048576);
  requireState(hash(raw)===q.specSha256 && raw.length===q.input.bytes);
  const spec=strictFleetJson(raw) as FleetSpec;
  const settingsSha256=hash(privateBytes(join(site.agentDir,'settings.json'),1048576));
  requireState(spec.run===q.run && spec.workers[q.target]===q.workerSha256 && spec.settings[q.target]===settingsSha256);
  const sessions=plan.sessions.map(parseSession), homes=spec.homes.filter(h=>h.machine===site.machine);
  requireState(homes.length===sessions.length && new Set(sessions.map(s=>s.home.sessionId)).size===sessions.length &&
    sessions.every(s=>same(s.home,homes.find(h=>h.sessionId===s.home.sessionId))));
  let build=presenceBuild(spec.build),affected=sessions;
  let oldPin:AbortProof['pin']|undefined;
  if (plan.release.kind!=='published') {
    const proof=await ports.abortProof(site,q);
    requireState(plan.release.publicationIntent===false && proof && same(proof.request,q) && proof.publication==='not-started' &&
      proof.generation===plan.generation && proof.kind===plan.release.kind &&
      (plan.strict==='migration' ? proof.kind==='trial' || proof.kind==='apply-restore' : proof.kind==='abort') &&
      same(proof.pin,proof.observed) && /^[a-f0-9]{64}$/.test(proof.pin.treeSha256) && proof.boot);
    oldPin=structuredClone(proof.pin);
    build=presenceBuild(proof.pin.build);
    affected=sessions.filter(s=>proof.affected.includes(s.home.sessionId));
    requireState(affected.length===proof.affected.length && new Set(proof.affected).size===affected.length &&
      affected.length+proof.unaffected.length===sessions.length && sessions.every(s=>s.boot===proof.boot &&
        (affected.includes(s)?s.home.build===build:!!s.home.owner && proof.unaffected.some(h=>same(h,s.home)))));
  } else requireState(plan.strict==='compatible' && plan.release.publication==='success');
  const generation=plan.generation;
  const fence=async(...modes:string[])=>{
    const state=await readAdmission(site.root);
    requireState(state.state==='valid' && state.run===q.run && state.generation===generation && modes.includes(state.mode));
    return state.mode;
  };
  const base={run:q.run,step:q.step,revision:q.revision,specSha256:q.specSha256,settingsSha256,generation};
  return {site,q,ports,plan,affected,build,homes,fence,base,oldPin};
}
async function context(site:Site,q:Request,abort:boolean) {
  const c=await authority(site,q,abort), {ports,plan}=c;
  const {pause,journal,external,generation}=plan;
  requireState(pause.run===q.run && pause.target===q.target && pause.step==='pause' && pause.role==='act' &&
    pause.specSha256===q.specSha256 && pause.workerSha256===q.workerSha256 && journal.from.action===pause.action &&
    journal.artifact.name==='journal.json' && external.artifact.name==='external.json' && external.from.run===q.run &&
    bytes(site,q,journal).equals(Buffer.from(canonicalJson({version:1,source:journal.from,prior:external,generation}))));
  const saved=await readSavedPause(site.root,q.run);
  requireState(saved.record.machine===site.machine && saved.record.action===pause.nonce && saved.record.inhibitionSha256===external.artifact.sha256);
  if (q.step!=='resume') requireState((await ports.health(site,q)).ok,'health-failed');
  const jobs=expected(site,q,plan.release,saved.jobs);
  const managers=()=>createManagerJobs(createDeployManagerPorts(site));
  const io:Adapters={
    observePause:(s,p)=>ports.pause?withPauseInputs(ports.pause,()=>observePause(s,p)):observePause(s,p),
    restoreExternal,checkAdoption,observeJobs:root=>managers().observeJobs(root),
    restoreJobs:(root,rows)=>managers().restoreJobs(root,rows),...ports.adapters};
  const sample=async()=>{
    const actual=await io.observeJobs(site.root);
    const view=sameJobs(jobs,actual);
    requireState(actual.every(validJob) && !view.drift,'job-drift');
    return {jobs:actual,pending:view.pending.length};
  };
  const prior=readInputs(site,q,value=>{
    requireState(value && typeof value==='object' && !Array.isArray(value));
    const body=q.step==='finish' && Object.hasOwn(value,'finish') ? (value as {finish:unknown}).finish : value;
    requireState(body && typeof body==='object' && !Array.isArray(body));
    if (!Object.hasOwn(body,'prior')) return null;
    const {observation}=(body as {prior:{observation:Ref}}).prior;
    const {artifact,from}=observation;
    requireState(from.run===q.run && artifact.name==='observation.json');
    const data=privateBytes(artifactPath(site,q.run,from.action,from.slot,artifact.name),1048576);
    requireState(data.length===artifact.bytes && hash(data)===artifact.sha256);
    return (strictFleetJson(data) as {facts:{jobs:Job[]}}).facts;
  });
  const before=async()=>{
    const current=await sample();
    // A settled observation authorizes only the state it actually saw. A
    // disappeared successor is not another opportunity to start the service.
    requireState(!prior || same(prior.jobs,current.jobs),'job-drift');
    return current;
  };
  return {...c,saved,jobs,io,sample,before,continuing:prior!==null};
}
type Context=Awaited<ReturnType<typeof context>>;
async function successors(c:Context) {
  const {site,q,plan,affected,homes,build,io}=c;
  requireState(plan.successors.length===affected.length,'owner-drift');
  const result:Home[]=[...homes], terminals:Record<string,string>=Object.create(null);
  const seen=new Set<string>();
  for (const evidence of plan.successors) {
    const launch=parseLaunchEvidence(strictFleetJson(bytes(site,q,evidence.launch)));
    const session=affected.find(s=>s.home.sessionId===launch.session);
    requireState(session && !seen.has(launch.session) && evidence.run===q.run && evidence.generation===plan.generation &&
      launch.run===q.run && launch.action===evidence.launch.from.action && launch.terminal.prior===session.terminal &&
      !Object.hasOwn(terminals,session.terminal),'owner-drift');
    const adopted=await io.checkAdoption(site,session,build,evidence,"final");
    requireState(adopted.ok,adopted.ok ? 'owner-drift' : adopted.reason);
    seen.add(launch.session);
    terminals[session.terminal]=launch.terminal.new;
    const {pid,birth}=launch.bound;
    result[result.findIndex(h=>h.sessionId===launch.session)]={...session.home,build,owner:{pid,birth}};
  }
  requireState(new Set(Object.values(terminals)).size===seen.size,'owner-drift');
  return {homes:result,terminals};
}
async function external(c:Context,terminals:Record<string,string>,artifacts:Artifact[]) {
  const {site,q,plan,io,ports}=c,verified=q.step==='finish';
  const inspect=()=>ports.inspectExternal(site,q,plan,terminals);
  const status=await inspect();
  if (status==='after') return;
  requireState(status==='before','unknown-effect');
  const at={run:q.run,action:q.action,slot:'act'};
  await c.fence(verified?'normal':'services');
  const result=await io.restoreExternal(site,plan.external.artifact,plan.external.from,plan.journal,verified,plan.route,at,plan.strict,
    terminals,plan.release.kind==='published'?plan.release.replacements:null,verified?'deferred':'services');
  if(!result.ok && namedRestarterHold(result.reason))throw Error(result.reason);
  requireState(result.ok && result.strictness===plan.strict && !result.warnings?.length && await inspect()==='after','unknown-effect');
  const data=privateBytes(artifactPath(site,q.run,q.action,'act','restore.json'),1048576);
  const row=strictFleetJson(data) as Record<string,unknown>;
  requireState(row.version===1 && row.run===q.run && row.generation===plan.generation && row.prior===plan.external.artifact.sha256);
  artifacts.push({name:'restore.json',bytes:data.length,sha256:hash(data)});
}
async function pin(c:Context,artifacts:Artifact[]) {
  const {site,q,plan,ports,io,continuing}=c;
  let closed=plan.closed;
  if (q.step==='resume' && !continuing) {
    closed=await pinClosedPause(site,q,plan.pause,async(s,p)=>{
      const observation=await io.observePause(s,p);
      requireState((observation.state==='closed' || observation.state==='drained') && same(observation.journal,plan.journal));
      return observation;
    });
    artifacts.push(closed.artifact);
  }
  requireState(closed);
  const pin=strictFleetJson(bytes(site,q,closed)) as {pause:Request;observation:{journal:Ref}};
  requireState(same(pin.pause,plan.pause) && same(pin.observation.journal,plan.journal));
  artifacts.push((await pinContinuation(site,q,closed,ports.verdict)).artifact);
}
function servicePermits(c:Context) {
  return c.jobs.filter(job=>job.active).map(({label,mode,definitionSha256})=>({
    run:c.q.run,generation:c.plan.generation,label,mode,definitionSha256,
  }));
}
function verifyPermits(c:Context) {
  for (const permit of servicePermits(c)) requireState(same(readServicePermit(c.site.root,permit.label),permit));
}
async function release(c:Context,artifacts:Artifact[]) {
  const {site,q,plan,saved,jobs,io,continuing}=c;
  await c.fence(continuing?'services':'closed');
  requireState(continuing?saved.phase==='resuming':saved.phase==='drained' || plan.release.kind!=='published' && saved.phase==='fenced');
  const before=await c.before();
  requireState(continuing || !before.jobs.some(j=>j.active),'job-drift');
  await pin(c,artifacts);
  if (!continuing) {
    await revokePermits(site.root,q.run);
    await savePause(site.root,{...saved,phase:'resuming'},saved.phase);
    await c.fence('closed');
    await setAdmission(site.root,q.run,'services');
    requireState(await endPause(site.root,q.run)==='released','release-unconfirmed');
  }
  await c.fence('services');
  requireState(!readPause(site.root));
  for (const permit of servicePermits(c)) {
    const prior=readServicePermit(site.root,permit.label);
    if (prior) requireState(same(prior,permit));
    else await grantService(site.root,permit);
  }
  await external(c,{},artifacts);
  await c.fence('services');
  requireState((await c.ports.settle(site,q)).ok,'unknown-effect');
  const after=await c.sample();
  requireState(before.jobs.every(row=>!row.active || after.jobs.some(current=>same(row,current))),'job-drift');
  if (after.pending) {
    await c.fence('services');
    requireState((await io.restoreJobs(site.root,jobs)).ok,'unknown-effect');
  }
}
async function finish(c:Context,artifacts:Artifact[]) {
  const {site,q,saved,continuing}=c;
  const restricted=c.affected.length?['roster']:['services','roster'];
  await c.fence(...(continuing?['normal']:restricted));
  requireState(saved.phase==='resuming');
  await pin(c,artifacts);
  requireState(!(await c.before()).pending,'job-drift');
  const {terminals}=await successors(c);
  if (!continuing) {
    // Normal admission requires an empty permit directory. Check the exact
    // generation and definitions before retiring the permits.
    verifyPermits(c);
    await revokePermits(site.root,q.run);
    await c.fence(...restricted);
    await setAdmission(site.root,q.run,'normal');
  }
  await c.fence('normal');
  if(c.plan.strict==='migration' && c.plan.release.kind!=='published'){
    const closed=c.plan.closed;
    requireState(closed && !readPause(site.root),'admission-recovery-unproven');
    const name='admission-restored.json',file=artifactPath(site,q.run,q.action,'act',name);
    const data=Buffer.from(canonicalJson({version:1,run:q.run,machine:site.machine,generation:c.plan.generation,mode:'normal',
      previous:closed.artifact.sha256,journal:c.plan.journal.artifact.sha256}));
    if(!lstatSync(file,{throwIfNoEntry:false}))publishEvidence(file,data);
    requireState(privateBytes(file,4096).equals(data),'admission-recovery-unproven');
    artifacts.push({name,bytes:data.length,sha256:hash(data)});
  }
  try { await external(c,terminals,artifacts); }
  catch (error) {
    if (error instanceof Error && namedRestarterHold(error.message)) throw error;
    throw Error('keep not restored');
  }
}
async function facts(c:Context,acting:boolean) {
  const {q,site,plan,base}=c,done=q.step==='finish',mode=done?'normal':'services';
  await c.fence(mode);
  const censusAt=Date.now(),{jobs,pending}=await c.sample();
  const owners=done?await successors(c):null;
  const state=await c.ports.inspectExternal(site,q,plan,owners?.terminals ?? {});
  requireState(state!=='unknown','unknown-effect');
  const restored=state==='after' && pending===0 && (!done || acting || c.saved.phase==='restored');
  requireState(!acting || restored,done && state!=='after'?'keep not restored':'unknown-effect');
  await c.fence(mode);
  return {...base,jobs,censusAt,...(owners?{homes:owners.homes,restored}:restored?{}:{restored:false})};
}
function provider(step:'resume'|'finish'|'abort'):Provider {
  function accepts(q:Request) {
    requireState(!q.session && (step==='abort'?q.step==='resume' || q.step==='finish':q.step===step));
  }
  return {
    async act(site,q) {
      accepts(q); requireState(q.role==='act' && q.inputsSha256);
      const c=await context(site,q,step==='abort');
      // A single prepared step spans the mode change. Each later effect checks
      // the new fence; a second step cannot reuse the old prepared admission.
      return journalStep(site,q,0,q.inputsSha256,async()=>{
        const artifacts:Artifact[]=[];
        if (q.step==='resume') await release(c,artifacts); else await finish(c,artifacts);
        const result=await facts(c,true);
        if (q.step==='finish') await savePause(site.root,{...c.saved,phase:'restored'},'resuming');
        return claim(site,q,result,artifacts);
      },c.ports.verdict);
    },
    async observe(site,q,nonce) {
      accepts(q); requireState(q.role==='observe' && nonce===q.nonce);
      const result=await facts(await context(site,q,step==='abort'),false);
      return {action:q.action,target:q.target,job:nonce,at:Date.now(),facts:result,digest:hash(canonicalJson(result)+'\n')};
    },
  };
}
export const resumeProvider:Provider=provider('resume');
export const finishProvider:Provider=provider('finish');
// The fleet itinerary already owns one restart and adoption action per session.
// Only the first restart opens roster admission. Finish never grants a launch.
async function restartContext(site:Site,q:Request,abort:boolean) {
  requireState(q.step==='restart');
  const c=await context(site,q,abort);
  requireState(c.saved.phase==='resuming' && !(await c.sample()).pending,'job-drift');
  verifyPermits(c);
  if (!q.session) {
    requireState(!abort && c.homes.length===0);
    return {c,delegate:null};
  }
  const input=readInputs(site,q,parseRestartInputs);
  requireState(c.ports.restart && input.generation===c.plan.generation && input.strict===c.plan.strict &&
    input.expectedBuild===c.build && same(input.sessions,c.affected) && input.sessions.some(s=>s.home.sessionId===q.session));
  const authorizeAbort=abort?createAbortAuthorizer(async(s,r)=>{
    const proof=await c.ports.abortProof(s,r);
    return proof && same(proof.pin,c.oldPin)?proof:null;
  }):undefined;
  return {c,delegate:restartProvider({...c.ports.restart,readInputs,authorizeAbort})};
}
function restart(abort:boolean):Provider {
  return {
    async act(site,q) {
      requireState(q.role==='act' && q.inputsSha256);
      const {c,delegate}=await restartContext(site,q,abort);
      return journalStep(site,q,0,q.inputsSha256,async()=>{
        if (await c.fence('services','roster')==='services') await setAdmission(site.root,q.run,'roster');
        await c.fence('roster');
        if (delegate) return delegate.act(site,q);
        return claim(site,q,{...c.base,homes:[],selectionSha256:adoptionSelectionDigest([])},[]);
      });
    },
    async observe(site,q,nonce) {
      requireState(q.role==='observe' && nonce===q.nonce);
      const {c,delegate}=await restartContext(site,q,abort);
      await c.fence('roster');
      if (delegate) return delegate.observe(site,q,nonce);
      const facts={...c.base,homes:[],selectionSha256:adoptionSelectionDigest([]),censusAt:Date.now()};
      return {action:q.action,target:q.target,job:nonce,at:Date.now(),facts,digest:hash(canonicalJson(facts)+'\n')};
    },
  };
}
export const restoreRestartProvider:Provider=restart(false);
const abortServices=provider('abort'),abortRestart=restart(true);
export const restoreBeforePublication:Provider={
  act:(site,q)=>(q.step==='restart'?abortRestart:abortServices).act(site,q),
  observe:(site,q,nonce)=>(q.step==='restart'?abortRestart:abortServices).observe(site,q,nonce),
};
