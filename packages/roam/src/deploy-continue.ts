import { createHash } from 'node:crypto';
import { isDeepStrictEqual as same } from 'node:util';
import { readAdmission } from './deploy-admission';
import type { InhibitionJournal } from './deploy-inhibit';
import type { PauseObservation } from './deploy-pause-types';
import type { RestartInputs } from './deploy-restart-types';
import { artifactPath, canonicalJson, encodeRequest, isArtifact, parseRequest, strictFleetJson,
  type Check, type Job, type Request, type Session, type Site } from './deploy-wire';
import { privateBytes, publishEvidence, validJob } from './fleet-observe';
import { presenceBuild, type FleetSpec, type Home } from './fleet-record';
import { readPause } from './maintenance';

export type Ref = InhibitionJournal;
type Prior = {journal:Ref; observation:Ref};
export type ContinuationVerdict = Readonly<{
  run:string; site:Site['machine']; generation:number; inputsSha256:string; mode:'services'|'normal'; check:Check;
}>;
export type ContinuationVerifier = (site:Site,q:Request,prior:Prior)=>Promise<ContinuationVerdict>;
/** From the authenticated run, never from the new request's input document.
 * All times use the run clock, never a remote timestamp or file mtime. */
export type ContinuationProof = {
  request:Request; prior:Prior; closed:Ref; generation:number; boot:string; nonce:string;
  writer:'settled'|'running'|'unknown'; outcome:'partial'|'complete'|'failed'|'unknown'; jobs:readonly Job[];
  settledAt:number; requestedAt:number; receivedAt:number; checkedAt:number;
};
export type ContinuationPorts = {
  recoverOutcome(site:Site,q:Request,prior:Prior):Promise<ContinuationProof|null>;
};
const maxAge = 120000;
const hash = (data:string|Buffer)=>createHash('sha256').update(data).digest('hex');
const denied = ():Check=>({ok:false,reason:'not-authorized'});
function requireProof(condition:unknown):asserts condition {
  if (!condition) throw Error('not-authorized');
}
function document(bytes:Buffer) {
  const value = strictFleetJson(bytes);
  requireProof(bytes.equals(Buffer.from(canonicalJson(value))) && value && typeof value==='object' && !Array.isArray(value));
  return value as Record<string,unknown>;
}
function read(site:Site,run:string,ref:Ref) {
  const {artifact,from} = ref;
  requireProof(isArtifact(artifact) && from.run===run);
  const bytes = privateBytes(artifactPath(site,run,from.action,from.slot,artifact.name),1048576);
  requireProof(bytes.length===artifact.bytes && hash(bytes)===artifact.sha256);
  return document(bytes);
}
function publish(site:Site,q:Request,name:string,value:unknown):Ref {
  const bytes = Buffer.from(canonicalJson(value));
  requireProof(bytes.length<=1048576);
  publishEvidence(artifactPath(site,q.run,q.action,'act',name),bytes);
  return {artifact:{name,bytes:bytes.length,sha256:hash(bytes)},from:{run:q.run,action:q.action,slot:'act'}};
}
function instruction(site:Site,q:Request) {
  parseRequest(encodeRequest(q));
  requireProof(q.target===site.machine && q.parent===q.run && q.role==='act' && !q.session &&
    (q.step==='resume' || q.step==='finish') && q.inputsSha256 && q.input.name==='spec.json' && q.input.sha256===q.specSha256);
  requireProof(privateBytes(artifactPath(site,q.run,q.action,'act','request.json'),65536).equals(encodeRequest(q)));
  const bytes = privateBytes(artifactPath(site,q.run,q.action,'inputs','inputs.json'),1048576);
  requireProof(hash(bytes)===q.inputsSha256);
  const value=document(bytes), finish=value.finish;
  if (q.step==='finish' && finish && typeof finish==='object' && !Array.isArray(finish) && Object.hasOwn(finish,'prior')) {
    const {prior,...payload}=finish as Record<string,unknown>;
    requireProof(!Object.hasOwn(value,'prior'));
    return {...value,finish:payload,prior};
  }
  return value;
}
async function closedFence(site:Site,run:string) {
  const state = await readAdmission(site.root), marker = readPause(site.root);
  requireProof(state.state==='valid' && state.run===run && state.mode==='closed' && marker && 'run' in marker && marker.run===run);
  return state.generation;
}
/** Called inside the release step, while the original pause can still be observed. */
export async function pinClosedPause(site:Site,q:Request,pause:Request,
  observePause:(site:Site,pause:Request)=>Promise<PauseObservation>):Promise<Ref> {
  const inputs = instruction(site,q);
  parseRequest(encodeRequest(pause));
  requireProof(q.step==='resume' && !Object.hasOwn(inputs,'prior') && pause.step==='pause' && pause.run===q.run &&
    pause.target===site.machine && pause.specSha256===q.specSha256 && pause.workerSha256===q.workerSha256);
  const generation = await closedFence(site,q.run);
  const observation = await observePause(site,pause);
  requireProof((observation.state==='closed' || observation.state==='drained') && observation.run===q.run &&
    observation.generation===generation && observation.journal && observation.journal.from.run===q.run &&
    observation.journal.from.action===pause.action && observation.journal.from.slot==='act' &&
    /^[a-f0-9]{64}$/.test(observation.binding) && await closedFence(site,q.run)===generation);
  const journal = read(site,q.run,observation.journal);
  requireProof(observation.journal.artifact.name==='journal.json' && journal.version===1 &&
    same(journal.source,observation.journal.from) && journal.generation===generation);
  return publish(site,q,'closed-pause.json',{version:1,request:q,pause,observation});
}
function pinnedGeneration(site:Site,q:Request,closed:Ref) {
  requireProof(closed.artifact.name==='closed-pause.json' && closed.from.slot==='act');
  const pin = read(site,q.run,closed), resume = parseRequest(Buffer.from(canonicalJson(pin.request)));
  const observation = pin.observation as PauseObservation;
  requireProof(pin.version===1 && resume.action===closed.from.action && resume.step==='resume' && resume.role==='act' &&
    resume.target===q.target && resume.run===q.run && resume.specSha256===q.specSha256 && resume.workerSha256===q.workerSha256 &&
    (observation.state==='closed' || observation.state==='drained') && observation.run===q.run && observation.journal &&
    Number.isSafeInteger(observation.generation) && observation.generation>=2);
  const journal = read(site,q.run,observation.journal);
  requireProof(journal.generation===observation.generation);
  return observation.generation;
}
/** The first resume pins this before releasing the marker. Later actions carry
 * the very same closed pin, never a reconstruction from an open site. */
export async function pinContinuation(site:Site,q:Request,closed:Ref,verdict?:ContinuationVerdict):Promise<Ref> {
  const {prior,...payload} = instruction(site,q), generation = pinnedGeneration(site,q,closed);
  const state = await readAdmission(site.root);
  requireProof(state.state==='valid' && state.run===q.run && state.generation===generation);
  if (prior!==undefined) {
    requireProof(permitsContinuation(site,q,state,verdict) && same(verified.get(verdict!)?.closed,closed));
  } else if (q.step==='resume') {
    requireProof(closed.from.action===q.action && await closedFence(site,q.run)===generation);
  } else requireProof(state.mode==='services' || state.mode==='roster');
  return publish(site,q,'continuation.json',{version:1,request:q,generation,closed,payloadSha256:hash(canonicalJson(payload))});
}
function owner(site:Site,ref:Ref) {
  const {run,action,slot} = ref.from;
  const row = document(privateBytes(artifactPath(site,run,action,slot,'started.json'),4096));
  requireProof(Number.isSafeInteger(row.pid) && Number(row.pid)>0 && typeof row.birth==='string' && row.birth.length>0);
  return {pid:row.pid,birth:row.birth};
}
function checkHistory(site:Site,q:Request,prior:Prior,proof:ContinuationProof) {
  const {journal,observation} = prior, {closed,generation,nonce} = proof;
  const {prior:bound,...payload} = instruction(site,q);
  requireProof(same(bound,prior) && journal.artifact.name==='continuation.json' && journal.from.slot==='act' &&
    observation.artifact.name==='observation.json' && observation.from.action===journal.from.action &&
    observation.from.slot===`observe-${nonce.replaceAll('-','')}` && pinnedGeneration(site,q,closed)===generation);
  const saved = read(site,q.run,journal), old = parseRequest(Buffer.from(canonicalJson(saved.request)));
  const {prior:previous,...original} = instruction(site,old);
  requireProof(saved.version===1 && same(saved.closed,closed) && saved.generation===generation && old.run===q.run &&
    old.action===journal.from.action && old.action!==q.action && old.ordinal<q.ordinal && old.revision<q.revision &&
    old.nonce!==q.nonce && old.step===q.step && old.specSha256===q.specSha256 && old.workerSha256===q.workerSha256 &&
    (old.step!=='resume' || previous!==undefined || closed.from.action===old.action) &&
    saved.payloadSha256===hash(canonicalJson(original)) && same(original,payload));
  const {settledAt,requestedAt,receivedAt,checkedAt} = proof;
  requireProof([settledAt,requestedAt,receivedAt,checkedAt].every(Number.isSafeInteger) && old.intentAt<=settledAt &&
    settledAt<=requestedAt && requestedAt<=receivedAt && receivedAt<=q.intentAt && q.intentAt<=checkedAt && checkedAt-requestedAt<=maxAge);
  const sample = read(site,q.run,observation), facts = sample.facts as Record<string,unknown>;
  const observed = parseRequest(Buffer.from(canonicalJson(sample.request)));
  requireProof(same(observed,{...old,role:'observe',nonce}) && nonce!==old.nonce && nonce!==q.nonce &&
    !same(owner(site,journal),owner(site,observation)) && proof.boot && sample.boot===proof.boot &&
    facts.run===q.run && facts.step===q.step && facts.revision===old.revision && facts.generation===generation &&
    Number.isSafeInteger(facts.censusAgeMs) && Number(facts.censusAgeMs)>=0 && Number(facts.censusAgeMs)<=maxAge &&
    Array.isArray(facts.jobs) && facts.jobs.every(validJob) && new Set(facts.jobs.map(j=>j.label)).size===facts.jobs.length &&
    same(facts.jobs,proof.jobs));
}

// A serialized verdict is evidence, not authority. Bind the original object to
// the full new instruction, including its action and nonce, until it expires.
const verified = new WeakMap<ContinuationVerdict,{site:Site;request:Request;closed:Ref;until:number}>();
export function permitsContinuation(site:Site,q:Request,state:{mode:string;run:string|null;generation:number},v?:ContinuationVerdict):boolean {
  if (!v || !v.check.ok) return false;
  const binding = verified.get(v);
  return !!binding && performance.now()<=binding.until && same(binding.site,site) && same(binding.request,q) &&
    state.run===q.run && v.run===q.run && v.site===site.machine && v.inputsSha256===q.inputsSha256 &&
    v.generation===state.generation && v.mode===state.mode && (q.step==='resume' && v.mode==='services' || q.step==='finish' && v.mode==='normal');
}
export function createContinuationVerifier(ports:ContinuationPorts):ContinuationVerifier {
  return async function verifyContinuation(site,q,prior) {
    const mode = q.step==='resume'?'services':'normal';
    const fields = {run:q.run,site:site.machine,mode,inputsSha256:q.inputsSha256 ?? ''} as const;
    const start = performance.now();
    try {
      const proof = await ports.recoverOutcome(site,q,prior);
      requireProof(proof && proof.writer==='settled' && proof.outcome==='partial' && same(proof.request,q) &&
        same(proof.prior,prior));
      checkHistory(site,q,prior,proof);
      const state = await readAdmission(site.root), until = start+maxAge-(proof.checkedAt-proof.requestedAt);
      requireProof(state.state==='valid' && state.run===q.run && state.mode===mode && state.generation===proof.generation && performance.now()<=until);
      const verdict = Object.freeze({...fields,generation:proof.generation,check:Object.freeze({ok:true as const})});
      verified.set(verdict,{...structuredClone({site,request:q,closed:proof.closed}),until});
      return verdict;
    } catch { return {...fields,generation:-1,check:denied()}; }
  };
}

type OldPin = {build:FleetSpec['build'];treeSha256:string};
/** The pin and affected IDs come from the authenticated abort or trial arm.
 * observed and unaffected must be sampled again for every authorization. */
export type AbortProof = {
  request:Request; kind:'abort'|'trial'|'apply-restore'; generation:number; boot:string;
  publication:'not-started'|'failed'|'unknown'|'published';
  pin:OldPin; observed:OldPin; affected:readonly string[]; unaffected:readonly Home[];
};
export type AbortAuthorizer = (site:Site,q:Request,session:Session,inputs:RestartInputs)=>Promise<Check>;
export function createAbortAuthorizer(restore:(site:Site,q:Request)=>Promise<AbortProof|null>):AbortAuthorizer {
  return async function authorizeAbort(site,q,session,inputs) {
    try {
      parseRequest(encodeRequest(q));
      requireProof(q.step==='restart' && q.target===site.machine && q.parent===q.run && q.session===session.home.sessionId &&
        q.input.name==='spec.json' && q.input.sha256===q.specSha256 && hash(canonicalJson(inputs))===q.inputsSha256);
      const proof = await restore(site,q);
      requireProof(proof && same(proof.request,q) && proof.generation===inputs.generation && proof.boot===session.boot && proof.publication==='not-started' &&
        (inputs.strict==='migration' ? proof.kind==='trial' || proof.kind==='apply-restore' : proof.kind==='abort') && same(proof.pin,proof.observed) &&
        typeof proof.pin.treeSha256==='string' && /^[a-f0-9]{64}$/.test(proof.pin.treeSha256) && presenceBuild(proof.pin.build)===inputs.expectedBuild);
      const spec = read(site,q.run,{from:{run:q.run,action:q.action,slot:'in'},artifact:q.input});
      const affected = new Set(proof.affected);
      requireProof(spec.run===q.run && Array.isArray(spec.homes) && affected.has(q.session) && affected.size===proof.affected.length &&
        affected.size===inputs.sessions.length && same(inputs.sessions.find(s=>s.home.sessionId===q.session),session));
      const saved:Home[] = spec.homes.filter(h=>h.machine===site.machine);
      requireProof(new Set(saved.map(h=>h.sessionId)).size===saved.length && saved.length===affected.size+proof.unaffected.length);
      for (const home of saved) {
        if (affected.has(home.sessionId)) {
          requireProof(home.build===inputs.expectedBuild && same(inputs.sessions.find(s=>s.home.sessionId===home.sessionId)?.home,home));
        } else requireProof(home.owner && same(proof.unaffected.find(h=>h.sessionId===home.sessionId),home));
      }
      const state = await readAdmission(site.root);
      requireProof(state.state==='valid' && state.mode==='roster' && state.run===q.run && state.generation===proof.generation);
      return {ok:true};
    } catch { return denied(); }
  };
}

/** A partial stop has an absent-owner census only for the affected rows.
 * Include the rest in the result only after proving their identities live. */
export function restartScope(site:Site,q:Request,inputs:RestartInputs,target:Session,homes:Home[],build:string,
  authorize?:AbortAuthorizer):{unchanged:Home[];recovery:boolean;check():Promise<void>} {
  const old = inputs.expectedBuild!==build || target.home.build===inputs.expectedBuild;
  const affected = new Set(inputs.sessions.map(row=>row.home.sessionId));
  const unchanged = homes.filter(home=>!affected.has(home.sessionId));
  if (old ? inputs.sessions.some(row=>row.home.build!==inputs.expectedBuild) : homes.length!==inputs.sessions.length) throw Error('restart-input-invalid');
  return {unchanged,recovery:old && inputs.strict==='migration',async check() {
    if (old) requireProof((await authorize?.(site,q,target,inputs))?.ok===true);
  }};
}
