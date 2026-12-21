import {verifyLegacyBroker,type BrokerProof} from './deploy-legacy-broker';
import {brokerHold} from './deploy-wire';
import {validReplay,verifySpentReceipt,type SpentReceipt} from './deploy-terminal-record';
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { readPeer } from "./config";
import { realpathSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { readSessionHeader } from "@spider/herdr/sessions/launcher";
import { artifactPath, canonicalJson, parseSession, strictFleetJson, type Artifact, type Check, type Provider, type Request, type Session, type Site } from "./deploy-wire";
import { privateBytes, publishEvidence, validJob, type Observation } from "./fleet-observe";
import type { Job } from "./maintenance-jobs";
import { observeProcesses } from "./deploy-processes";
import { readSelection } from "./deploy-roster";
import { readBoundLaunch, readCompletedLaunch } from "./deploy-admission";
import { verifyRestartArgv } from "./deploy-supervisor";
import { journalStep, readInputs } from "./deploy-action";
import { phaseFence } from "./deploy-phase-fence";

export type PeerBindings = {peers:readonly import("./contracts").Peer[];routes:readonly import("./contracts").Peer[];policySha256:string|null};
export function checkPeerBindings(expected:PeerBindings,actual:PeerBindings):boolean {
  try {
    function normalized(state:PeerBindings) {
      healthAssert(record(state) && fields(state,"peers routes policySha256") && Array.isArray(state.peers) && Array.isArray(state.routes) &&
        state.peers.length <= 256 && state.routes.length <= 256 && (state.policySha256 === null || typeof state.policySha256 === "string" && /^[a-f0-9]{64}$/.test(state.policySha256)));
      function peers(rows:readonly unknown[]) {
        const parsed = rows.map(readPeer).sort((a,b) => a.machineId < b.machineId ? -1 : a.machineId > b.machineId ? 1 : 0);
        healthAssert(new Set(parsed.map(row => row.machineId)).size === parsed.length && new Set(parsed.map(row => row.alias.toLowerCase())).size === parsed.length);
        return parsed;
      }
      const entries = peers(state.peers), routes = peers(state.routes);
      healthAssert(routes.every(route => entries.some(peer => isDeepStrictEqual(peer,route))));
      return {peers:entries,routes,policySha256:state.policySha256};
    }
    return isDeepStrictEqual(normalized(expected),normalized(actual));
  } catch { return false; }
}
// jobs is the prior inventory after applying A15's verified definition replacements;
// it retains each prior pid/birth so restarted active services must have new births.
export type HealthInputs = {version:1;generation:number;settings:{path:string;sha256:string};jobs:readonly Job[];eligiblePeers:readonly string[]};
export type HealthPorts = {
  readInputs<T>(site:Site,q:Request,parse:(value:unknown)=>T):T;
  inspect(site:Site,q:Request,input:HealthInputs):Promise<unknown>;
  sync(site:Site,q:Request,input:HealthInputs):Promise<void>;
  fence(site:Site,q:Request,generation:number):Promise<boolean>;
  journal<T>(site:Site,q:Request,ordinal:number,digest:string,work:()=>Promise<T>):Promise<T>;
};
const hash = (bytes:string|Buffer) => createHash("sha256").update(bytes).digest("hex");
const record = (value:unknown):value is Record<string,unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const fields = (value:Record<string,unknown>,names:string) => Object.keys(value).sort().join(",") === names.split(" ").sort().join(",");
const uuid = (value:unknown):value is string => typeof value === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
function healthAssert(value:unknown):asserts value { if (!value) throw Error("health-failed"); }
export function parseHealthInputs(value:unknown):HealthInputs {
  healthAssert(record(value) && fields(value,"version generation settings jobs eligiblePeers") && value.version === 1 && Number.isSafeInteger(value.generation) && (value.generation as number) >= 0 &&
    record(value.settings) && fields(value.settings,"path sha256") && typeof value.settings.path === "string" && isAbsolute(value.settings.path) && resolve(value.settings.path) === value.settings.path &&
    typeof value.settings.sha256 === "string" && /^[a-f0-9]{64}$/.test(value.settings.sha256) && Array.isArray(value.jobs) && value.jobs.length <= 256 && value.jobs.every(validJob) &&
    new Set(value.jobs.map(job => job.label)).size === value.jobs.length && Array.isArray(value.eligiblePeers) && value.eligiblePeers.length <= 256 && value.eligiblePeers.every(uuid) && new Set(value.eligiblePeers).size === value.eligiblePeers.length);
  return value as HealthInputs;
}
function healthyJobs(actual:readonly Job[],before:readonly Job[]):boolean {
  if (actual.length !== before.length || new Set(actual.map(job => job.label)).size !== actual.length) return false;
  return before.every(saved => {
    const current = actual.find(job => job.label === saved.label);
    return !!current && current.mode === saved.mode && current.definitionSha256 === saved.definitionSha256 && current.node === saved.node &&
      current.path === saved.path && current.active === saved.active && (!current.active || !saved.active || current.birth !== saved.birth);
  });
}
export function createHealthProvider(ports:HealthPorts):Provider {
  async function sample(site:Site,q:Request,input:HealthInputs) {
    healthAssert(q.step === "health" && q.verb === "health" && q.target === site.machine && input.settings.path === join(site.agentDir,"settings.json") && await ports.fence(site,q,input.generation));
    const settings = privateBytes(input.settings.path,1024*1024);
    healthAssert(hash(settings) === input.settings.sha256);
    const result = await ports.inspect(site,q,input);
    healthAssert(record(result) && fields(result,"doctor status sync jobs peers") && result.doctor === "ok" && result.status === "ok" && result.sync === "ok" &&
      Array.isArray(result.jobs) && result.jobs.every(validJob) && healthyJobs(result.jobs,input.jobs) && Array.isArray(result.peers));
    const peers = result.peers;
    healthAssert(peers.length === input.eligiblePeers.length && peers.every(peer => record(peer) && fields(peer,"machine doctor status sync") && uuid(peer.machine) && input.eligiblePeers.includes(peer.machine)) && new Set(peers.map(peer => peer.machine)).size === peers.length);
    for (const id of input.eligiblePeers) {
      const peer = peers.find(item => item.machine === id);
      healthAssert(peer && peer.doctor === "ok" && peer.status === "ok" && peer.sync === "ok");
    }
    healthAssert(await ports.fence(site,q,input.generation) && privateBytes(input.settings.path,1024*1024).equals(settings));
    return {run:q.run,step:q.step,revision:q.revision,specSha256:q.specSha256,generation:input.generation,settingsSha256:hash(settings),health:{doctor:"ok",status:"ok",sync:"ok"}};
  }
  return {
    async act(site,q) {
      healthAssert(q.role === "act");
      const input = ports.readInputs(site,q,parseHealthInputs);
      healthAssert(await ports.fence(site,q,input.generation));
      if (site.role === "hub") {
        const digest = hash(canonicalJson({run:q.run,action:q.action,peers:input.eligiblePeers,generation:input.generation}));
        await ports.journal(site,q,0,digest,async () => {healthAssert(await ports.fence(site,q,input.generation)); await ports.sync(site,q,input);});
      }
      const facts = await sample(site,q,input), bytes = Buffer.from(canonicalJson(facts)+"\n");
      publishEvidence(artifactPath(site,q.run,q.action,"act","claim.json"),bytes);
      return {name:"claim.json",bytes:bytes.length,sha256:hash(bytes)};
    },
    async observe(site,q,nonce) {
      healthAssert(q.role === "observe" && q.nonce === nonce);
      const input = ports.readInputs(site,q,parseHealthInputs), facts = await sample(site,q,input);
      return {action:q.action,target:q.target,at:Date.now(),job:nonce,facts,digest:hash(canonicalJson(facts)+"\n")};
    },
  };
}
export type AdoptionInputs = {version:1;generation:number;build:string;pi:string;roster:LaunchReference;writers:LaunchReference;launch:LaunchReference|null;
  mode:"session"|"final";strictness:"compatible"|"migration";
  settings:{path:string;sha256:string};brokerSha256:string;
  adopted:readonly {session:string;pid:number;birth:string;launch:LaunchReference}[]};
export type AdoptionPorts = {
  readInputs<T>(site:Site,q:Request,parse:(value:unknown)=>T):T;
  // A09c's census compares live owners to the old roster. Until it accepts successor
  // identities, use its raw compatible observations and perform that match here.
  census(site:Site,sessions:readonly Session[],strictness:"compatible"):Promise<import("./deploy-processes").ProcessSnapshot>;
  fence(site:Site,q:Request,generation:number):Promise<boolean>;
};
function evidenceRef(value:unknown):value is LaunchReference {
  if (!record(value) || !fields(value,"artifact from") || !record(value.artifact) || !fields(value.artifact,"name sha256 bytes") ||
      typeof value.artifact.name !== "string" || !/^[a-z0-9-]{1,32}(\.[a-z0-9]{1,8})?$/.test(value.artifact.name) ||
      typeof value.artifact.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(value.artifact.sha256) ||
      !Number.isSafeInteger(value.artifact.bytes) || (value.artifact.bytes as number) < 0 || (value.artifact.bytes as number) > 1048576 ||
      !record(value.from) || !fields(value.from,"run action slot")) return false;
  return uuid(value.from.run) && typeof value.from.action === "string" && /^[a-f0-9]{64}$/.test(value.from.action) &&
    typeof value.from.slot === "string" && /^(?:in|inputs|act|observe-[a-f0-9]{32})$/.test(value.from.slot);
}
export function parseAdoptionInputs(value:unknown):AdoptionInputs {
  healthAssert(record(value) && fields(value,"version generation build pi roster writers launch mode strictness settings brokerSha256 adopted") && value.version === 1 &&
    (value.mode === "session" || value.mode === "final") && (value.strictness === "compatible" || value.strictness === "migration") &&
    Number.isSafeInteger(value.generation) && (value.generation as number) >= 0 && typeof value.build === "string" && buildPattern.test(value.build) &&
    typeof value.pi === "string" && isAbsolute(value.pi) && resolve(value.pi) === value.pi && evidenceRef(value.roster) && evidenceRef(value.writers) && (value.launch === null || evidenceRef(value.launch)) &&
    record(value.settings) && fields(value.settings,"path sha256") && typeof value.settings.path === "string" && isAbsolute(value.settings.path) && resolve(value.settings.path) === value.settings.path &&
    typeof value.settings.sha256 === "string" && /^[a-f0-9]{64}$/.test(value.settings.sha256) && typeof value.brokerSha256 === "string" && /^[a-f0-9]{64}$/.test(value.brokerSha256) &&
    Array.isArray(value.adopted) && value.adopted.length <= 4096 && value.adopted.every(item => record(item) && fields(item,"session pid birth launch") && uuid(item.session) && Number.isSafeInteger(item.pid) && (item.pid as number) > 0 && typeof item.birth === "string" && !!item.birth && evidenceRef(item.launch)) &&
    new Set(value.adopted.map(item => item.session)).size === value.adopted.length);
  return value as AdoptionInputs;
}
function readReference(site:Site,q:Request,ref:LaunchReference):unknown {
  healthAssert(ref.from.run === q.run);
  const bytes = privateBytes(artifactPath(site,ref.from.run,ref.from.action,ref.from.slot,ref.artifact.name),1048576);
  healthAssert(bytes.length === ref.artifact.bytes && hash(bytes) === ref.artifact.sha256);
  const value = strictFleetJson(bytes), canonical = Buffer.from(canonicalJson(value));
  healthAssert(bytes.equals(canonical) || bytes.equals(Buffer.concat([canonical,Buffer.from("\n")])));
  return value;
}
function rosterSessions(value:unknown,site:Site):Session[] {
  healthAssert(record(value) && (fields(value,"sessions jobs external writers busy") || fields(value,"sessions jobs external writers busy turns strictness")) &&
    Array.isArray(value.sessions) && value.sessions.length <= 4096 && Array.isArray(value.jobs) && value.jobs.every(validJob) && Array.isArray(value.busy));
  const sessions = value.sessions.map(parseSession);
  healthAssert(sessions.every(session => session.home.machine === site.machine) && new Set(sessions.map(session => session.home.sessionId)).size === sessions.length &&
    (site.role === "hub" ? sessions.filter(session => session.home.role === "controller").length === 1 : sessions.every(session => session.home.role !== "controller")));
  return sessions;
}
export function adoptionSelectionDigest(sessions:readonly Session[],sessionId?:string):string {
  const selection = sessions.map(session => ({session:session.home.sessionId,provider:session.provider,model:session.model,thinking:session.thinking})).sort((a,b) => a.session < b.session ? -1 : a.session > b.session ? 1 : 0);
  if (sessionId !== undefined) {
    const selected = selection.filter(item => item.session === sessionId);
    healthAssert(selected.length === 1);
    return hash(canonicalJson(selected[0]));
  }
  return hash(canonicalJson(selection));
}
export type AdoptionProvider = {
  act(site:Site,q:Request):Promise<Artifact & {artifacts:readonly Artifact[]}>;
  observe(site:Site,q:Request,nonce:string):Promise<Observation & {artifacts:readonly Artifact[]}>;
};
export function createAdoptionProvider(ports:AdoptionPorts):AdoptionProvider {
  async function sample(site:Site,q:Request,input:AdoptionInputs) {
    healthAssert((q.step === "adoption" && q.verb === "adoption" || q.step === "restart" && q.verb === "restart" && q.session === undefined && input.mode === "final") &&
      q.target === site.machine && input.settings.path === join(site.agentDir,"settings.json") && await ports.fence(site,q,input.generation));
    const settings = privateBytes(input.settings.path,1048576);
    healthAssert(hash(settings) === input.settings.sha256);
    const roster = readReference(site,q,input.roster), sessions = rosterSessions(roster,site), wanted = new Map(sessions.map(session => [session.home.sessionId,session]));
    healthAssert((q.step !== "restart" || sessions.length === 0) && record(roster) && isDeepStrictEqual(roster.writers,input.writers.artifact));
    const prior = readReference(site,q,input.writers);
    healthAssert(record(prior) && prior.version === 1 && Array.isArray(prior.auxiliaries) && prior.auxiliaries.length <= 1024);
    const previousBrokers = prior.auxiliaries.filter(item => record(item) && item.kind === "broker").map(item => {
      healthAssert(record(item) && Number.isSafeInteger(item.pid) && (item.pid as number) > 0 && typeof item.birth === "string" && !!item.birth);
      return {pid:item.pid as number,birth:item.birth};
    });
    healthAssert(new Set(previousBrokers.map(item => `${item.pid}:${item.birth}`)).size === previousBrokers.length);
    healthAssert(input.adopted.every(item => wanted.has(item.session) && item.session !== q.session) &&
      (input.mode === "session" ? !!q.session && wanted.has(q.session) && input.launch !== null : !q.session && input.launch === null && input.adopted.length === sessions.length));
    const current = q.session ? wanted.get(q.session)! : null;
    if (current?.home.role === "controller") healthAssert(input.adopted.length === sessions.length-1);
    if (current && current.home.role !== "controller") healthAssert(input.adopted.every(item => wanted.get(item.session)!.home.role !== "controller"));
    const at = Date.now(), snapshot = structuredClone(await ports.census(site,sessions,"compatible"));
    healthAssert(Number.isSafeInteger(snapshot.unknown) && snapshot.unknown >= 0 && Array.isArray(snapshot.rows) && Array.isArray(snapshot.absent) && Array.isArray(snapshot.auxiliaries) &&
      !snapshot.rosterProblems?.some(problem => !!problem.session && wanted.has(problem.session)) &&
      !snapshot.unknownWriters?.some(writer => !!writer.session && wanted.has(writer.session) && ["pi","presence","lock","pending"].includes(writer.kind)) &&
      !previousBrokers.some(old => snapshot.auxiliaries.some(item => item.kind === "broker" && item.pid === old.pid && item.birth === old.birth)) &&
      sessions.every(session => session.boot === snapshot.boot && session.uid === snapshot.uid && session.home.owner && snapshot.absent.some(old => old.pid === session.home.owner!.pid && old.birth === session.home.owner!.birth)));
    const ids = new Set([...input.adopted.map(item => item.session),...(q.session ? [q.session] : [])]);
    const knownRows = snapshot.rows.filter(item => !!item.presence.sessionId && wanted.has(item.presence.sessionId));
    healthAssert(knownRows.length === ids.size && new Set(knownRows.map(item => item.presence.sessionId)).size === ids.size && knownRows.every(item => !!item.presence.sessionId && ids.has(item.presence.sessionId)));
    const extras = snapshot.rows.filter(item => !item.presence.sessionId || !wanted.has(item.presence.sessionId)).map(item => ({session:item.presence.sessionId,pid:item.presence.pid,birth:item.presence.startIdentity}));
    healthAssert(input.strictness !== "migration" || snapshot.unknown === 0 && extras.length === 0 && !(snapshot.unknownWriters?.length));
    const launches = new Map<string,LaunchEvidence>();
    for (const session of sessions.filter(row => ids.has(row.home.sessionId))) {
      const reference = session.home.sessionId === q.session ? input.launch : input.adopted.find(item => item.session === session.home.sessionId)?.launch;
      healthAssert(reference);
      const proof = {pi:input.pi,launch:reference,run:q.run,generation:input.generation,previousBrokers,brokerSha256:input.brokerSha256};
      const launch = readLaunch(site,proof);
      healthAssert(launch.session === session.home.sessionId);
      const checked = await checkAdoption(site,session,input.build,proof);
      if (!checked.ok && (checked.reason === 'placement-mismatch' || checked.reason === 'placement-unverified')) throw Error(checked.reason);
      healthAssert(checked.ok);
      launches.set(session.home.sessionId,launch);
    }
    const homes = sessions.map(session => {
      if (!ids.has(session.home.sessionId)) return {...session.home,owner:null};
      const row = snapshot.rows.find(item => item.presence.sessionId === session.home.sessionId)!;
      const expected = input.adopted.find(item => item.session === session.home.sessionId);
      const owner = row.process, launch = launches.get(session.home.sessionId);
      if (session.placement && !isDeepStrictEqual(row.terminal?.placement,session.placement)) throw Error('placement-mismatch');
      healthAssert(launch && owner.kind === "live" && owner.pi && owner.uid === session.uid && owner.birth !== session.home.owner?.birth &&
        launch.bound.pid === owner.pid && launch.bound.birth === owner.birth && launch.bound.boot === snapshot.boot && row.terminal?.id === launch.terminal.new &&
        (!expected || expected.pid === owner.pid && expected.birth === owner.birth) && row.presence.pid === owner.pid && row.presence.startIdentity === owner.birth &&
        row.presence.kind === "top-level" && row.presence.mode === "tui" && row.presence.sessionFile === session.file &&
        row.presence.selection?.provider === session.provider && row.presence.selection.model === session.model && row.presence.selection.thinking === session.thinking &&
        row.presence.build && !row.presence.build.dirty && `${row.presence.build.sha}@${row.presence.build.builtAt} v${row.presence.build.version}` === input.build &&
        row.lock && row.lock.bootId === session.boot && row.lock.pendingOperationId === null && row.lock.identity.pid === owner.pid && row.lock.identity.startIdentity === owner.birth &&
        row.terminal && row.terminal.cwd === session.cwd && row.terminal.core === session.core && row.home && row.home.sessionId === session.home.sessionId &&
        row.home.machine === session.home.machine && row.home.epoch === session.home.epoch && row.home.owner?.pid === owner.pid && row.home.owner.birth === owner.birth);
      return {...session.home,owner:{pid:owner.pid,birth:owner.birth},build:input.build};
    });
    const closing = await ports.census(site,sessions,"compatible");
    healthAssert(closing.boot === snapshot.boot && closing.uid === snapshot.uid && Number.isSafeInteger(closing.unknown) && closing.unknown >= 0 &&
      Array.isArray(closing.rows) && Array.isArray(closing.absent) && Array.isArray(closing.auxiliaries) &&
      !closing.rosterProblems?.some(problem => !!problem.session && wanted.has(problem.session)) &&
      !closing.unknownWriters?.some(writer => !!writer.session && wanted.has(writer.session) && ["pi","presence","lock","pending"].includes(writer.kind)) &&
      !previousBrokers.some(old => closing.auxiliaries.some(item => item.kind === "broker" && item.pid === old.pid && item.birth === old.birth)) &&
      sessions.every(session => session.home.owner && closing.absent.some(old => old.pid === session.home.owner!.pid && old.birth === session.home.owner!.birth)));
    for (const session of sessions.filter(row => ids.has(row.home.sessionId) && row.placement)) {
      const row = closing.rows.find(item => item.presence.sessionId === session.home.sessionId);
      if (!isDeepStrictEqual(row?.terminal?.placement,session.placement)) throw Error('placement-mismatch');
    }
    function rosterView(rows:typeof snapshot.rows) {
      return rows.filter(item => !!item.presence.sessionId && wanted.has(item.presence.sessionId)).map(row => {
        const {presence,process,lock,terminal,home} = row;
        return {id:presence.sessionId,process,lock,home,presence:{pid:presence.pid,birth:presence.startIdentity,file:presence.sessionFile,kind:presence.kind,mode:presence.mode,
          address:presence.hcAddress,build:presence.build,selection:presence.selection,extensionArguments:presence.extensionArguments},
          terminal:terminal && {id:terminal.id,address:terminal.address,core:terminal.core,cwd:terminal.cwd,pid:terminal.pid,birth:terminal.birth,
            placement:terminal.placement,owns:process.kind === "live" && (terminal.pid === process.pid && terminal.birth === process.birth || terminal.members.some(member => member.pid === process.pid && member.birth === process.birth))}};
      }).sort((a,b) => (a.id ?? "") < (b.id ?? "") ? -1 : (a.id ?? "") > (b.id ?? "") ? 1 : 0);
    }
    healthAssert(isDeepStrictEqual(rosterView(snapshot.rows),rosterView(closing.rows)));
    const closingExtras = closing.rows.filter(item => !item.presence.sessionId || !wanted.has(item.presence.sessionId)).map(item => ({session:item.presence.sessionId,pid:item.presence.pid,birth:item.presence.startIdentity}));
    healthAssert(input.strictness !== "migration" || closing.unknown === 0 && closingExtras.length === 0 && !(closing.unknownWriters?.length));
    const selectionSha256 = adoptionSelectionDigest(sessions,q.session);
    const now = Date.now();
    healthAssert(now >= at && now-at <= 120000 && await ports.fence(site,q,input.generation) && privateBytes(input.settings.path,1048576).equals(settings));
    const slot = q.role === "act" ? "act" : `observe-${q.nonce.replaceAll("-","")}`;
    const samples = [{unknown:snapshot.unknown,unknownWriters:snapshot.unknownWriters ?? [],extraOwners:extras},{unknown:closing.unknown,unknownWriters:closing.unknownWriters ?? [],extraOwners:closingExtras}];
    const evidence = {version:1,strictness:input.strictness,census:"compatible",unknown:Math.max(snapshot.unknown+extras.length,closing.unknown+closingExtras.length),
      unknownWriters:[...samples[0].unknownWriters,...samples[1].unknownWriters],extraOwners:[...extras,...closingExtras],samples};
    const bytes = Buffer.from(canonicalJson(evidence)+"\n"), name = "adoption-census.json";
    healthAssert(bytes.length <= 65536);
    publishEvidence(artifactPath(site,q.run,q.action,slot,name),bytes);
    const artifacts:Artifact[] = [{name,sha256:hash(bytes),bytes:bytes.length}];
    return {facts:{run:q.run,step:q.step,revision:q.revision,specSha256:q.specSha256,generation:input.generation,settingsSha256:hash(settings),selectionSha256,homes,censusAt:at},artifacts};
  }
  return {
    async act(site,q) {
      healthAssert(q.role === "act");
      const input = ports.readInputs(site,q,parseAdoptionInputs), sampled = await sample(site,q,input), {censusAt:_,...facts} = sampled.facts, bytes = Buffer.from(canonicalJson(facts)+"\n");
      publishEvidence(artifactPath(site,q.run,q.action,"act","claim.json"),bytes);
      return {name:"claim.json",bytes:bytes.length,sha256:hash(bytes),artifacts:sampled.artifacts};
    },
    async observe(site,q,nonce) {
      healthAssert(q.role === "observe" && nonce === q.nonce);
      const input = ports.readInputs(site,q,parseAdoptionInputs), {facts,artifacts} = await sample(site,q,input);
      return {action:q.action,target:q.target,at:Date.now(),job:nonce,facts,digest:hash(canonicalJson(facts)+"\n"),artifacts};
    },
  };
}
export async function checkFinalAdoption(site:Site,q:Request,nonce:string,ports:AdoptionPorts):Promise<Observation & {artifacts:readonly Artifact[]}> {
  const input = ports.readInputs(site,q,parseAdoptionInputs);
  healthAssert(input.mode === "final" && !q.session);
  return createAdoptionProvider(ports).observe(site,q,nonce);
}
export const adoptionProvider:AdoptionProvider = createAdoptionProvider({readInputs,census:observeProcesses,fence:phaseFence});

export type HealthDependencies = Pick<HealthPorts,"inspect"|"sync">;
export function createProductionHealthProvider(deps:HealthDependencies):Provider {
  return createHealthProvider({...deps,readInputs,fence:phaseFence,journal:journalStep});
}
const unboundHealth:HealthPorts = {
  readInputs,async inspect(){throw Error("health-unavailable");},async sync(){throw Error("health-unavailable");},
  fence:phaseFence,journal:journalStep,
};
export const healthProvider:Provider = createHealthProvider(unboundHealth);

const fail = (reason: string): Check => ({ ok: false, reason });
const buildPattern = /^[a-f0-9]{7,40}@\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

export type LaunchReference = {artifact:Artifact;from:{run:string;action:string;slot:string}};
export type RestartEvidence = { pi: string; launch: LaunchReference; run: string; generation: number; previousBrokers: readonly {pid: number; birth: string}[] } & BrokerProof;
export type LaunchEvidence = {run:string;action:string;session:string;cwd:string;
  selection:{provider:string;model:string;thinking:string};terminal:{prior:string;new:string};bound:{pid:number;birth:string;boot:string}} & ({argv:readonly string[];replay?:never}|{replay:SpentReceipt;argv?:never});

export function parseLaunchEvidence(value:unknown):LaunchEvidence {
  const object = (v:unknown):v is Record<string,unknown> => !!v && typeof v === "object" && !Array.isArray(v);
  const keys = (v:Record<string,unknown>,fields:string) => Object.keys(v).sort().join(",") === fields.split(" ").sort().join(",");
  const text = (v:unknown,max=256):v is string => typeof v === "string" && v.length > 0 && v.length <= max && !/[\u0000-\u001f\u007f-\u009f]/.test(v);
  if (!object(value) || !(keys(value,"run action session argv cwd selection terminal bound") && Array.isArray(value.argv) && value.argv.length>=9 &&
      value.argv.length<=128 && value.argv.every(arg=>text(arg,8192) && !arg.includes("SPIDER_DEPLOY_LAUNCH")) ||
      keys(value,"run action session replay cwd selection terminal bound") && validReplay(value.replay)) ||
      !text(value.run,36) || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value.run) ||
      !text(value.session,36) || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value.session) ||
      !text(value.action,64) || !/^[a-f0-9]{64}$/.test(value.action) ||
      !text(value.cwd,4096) || !isAbsolute(value.cwd) || resolve(value.cwd) !== value.cwd ||
      !object(value.terminal) || !keys(value.terminal,"prior new") || !text(value.terminal.prior,64) || !text(value.terminal.new,64) ||
      !/^[A-Za-z0-9_-]+$/.test(value.terminal.prior) || !/^[A-Za-z0-9_-]+$/.test(value.terminal.new) ||
      !object(value.selection) || !keys(value.selection,"provider model thinking") || !text(value.selection.provider,128) || !text(value.selection.model,128) || !text(value.selection.thinking,16) ||
      !object(value.bound) || !keys(value.bound,"pid birth boot") || !Number.isSafeInteger(value.bound.pid) || (value.bound.pid as number) <= 0 || !text(value.bound.birth) || !text(value.bound.boot)) throw Error("launch-invalid");
  return value as LaunchEvidence;
}
function readLaunch(site:Site,proof:RestartEvidence):LaunchEvidence {
  const ref = proof.launch;
  if (!ref || !ref.from || ref.from.run !== proof.run || ref.from.slot !== "act" || !ref.artifact || !Number.isSafeInteger(ref.artifact.bytes) || ref.artifact.bytes < 1 || ref.artifact.bytes > 65536 || !/^[a-f0-9]{64}$/.test(ref.artifact.sha256)) throw Error("launch-invalid");
  const bytes = privateBytes(artifactPath(site,ref.from.run,ref.from.action,ref.from.slot,ref.artifact.name),65536);
  if (bytes.length !== ref.artifact.bytes || createHash("sha256").update(bytes).digest("hex") !== ref.artifact.sha256) throw Error("launch-invalid");
  const value = parseLaunchEvidence(strictFleetJson(bytes)), canonical = Buffer.from(canonicalJson(value));
  if (!(bytes.equals(canonical) || bytes.equals(Buffer.concat([canonical,Buffer.from("\n")]))) || value.run !== ref.from.run || value.action !== ref.from.action) throw Error("launch-invalid");
  return value;
}

export async function checkAdoption(site: Site, saved: Session, build: string, restart?: RestartEvidence, purpose:"launch"|"final"="launch"): Promise<Check> {
  try {
    const row = parseSession(saved), original = row.home.owner;
    if (!row.placement) return fail('placement-unverified');
    if (!original || row.home.machine !== site.machine || !buildPattern.test(build) || !restart || !restart.launch ||
        typeof restart.pi !== "string" || !isAbsolute(restart.pi) || resolve(restart.pi) !== restart.pi || (restart.legacyBroker?purpose!=="final":!/^[a-f0-9]{64}$/.test(restart.brokerSha256)) || !Array.isArray(restart.previousBrokers) ||
        restart.previousBrokers.some(broker => !broker || !Number.isSafeInteger(broker.pid) || broker.pid <= 0 || typeof broker.birth !== "string" || !broker.birth)) return fail("owner-drift");
    const launch = readLaunch(site,restart);
    if (launch.session !== row.home.sessionId || launch.cwd !== row.cwd || launch.terminal.prior !== row.terminal ||
        !isDeepStrictEqual(launch.selection,{provider:row.provider,model:row.model,thinking:row.thinking})) return fail("owner-drift");
    try {
      if(launch.replay)verifySpentReceipt(site,launch.run,launch.action,launch.session,row.terminal,launch.terminal.new,launch.replay,restart.pi);
      else verifyRestartArgv(site,row,{action:launch.action},launch.argv,restart.pi);
    }
    catch { return fail("owner-drift"); }
    const snapshot = await observeProcesses(site, [row]);
    if (snapshot.boot !== row.boot || snapshot.uid !== row.uid || !snapshot.absent.some(owner => owner.pid === original.pid && owner.birth === original.birth) ||
        snapshot.rosterProblems?.some(problem => problem.session === row.home.sessionId) || restart.previousBrokers.some(broker =>
          snapshot.auxiliaries.some(current => current.kind === "broker" && current.pid === broker.pid && current.birth === broker.birth))) return fail("owner-drift");
    const matches = snapshot.rows.filter(current => current.presence.sessionId === row.home.sessionId);
    if (matches.length !== 1) return fail("owner-drift");
    const { presence, lock, process, terminal, home } = matches[0];
    if (process.kind !== "live" || !process.pi || process.uid !== row.uid || process.pid !== presence.pid || process.birth !== presence.startIdentity ||
        process.birth === original.birth || !lock || lock.bootId !== row.boot || lock.pendingOperationId !== null || lock.identity.pid !== process.pid ||
        lock.identity.startIdentity !== process.birth || presence.kind !== "top-level" || presence.mode !== "tui" || presence.extensionArguments.length !== 0 ||
        presence.sessionFile !== row.file || !terminal || terminal.core !== row.core || terminal.cwd !== row.cwd || terminal.address !== presence.hcAddress ||
        !(terminal.pid === process.pid && terminal.birth === process.birth || terminal.members.some(member => member.pid === process.pid && member.birth === process.birth)) ||
        !home || home.sessionId !== row.home.sessionId || home.machine !== row.home.machine || home.epoch !== row.home.epoch ||
        home.owner?.pid !== process.pid || home.owner.birth !== process.birth || launch.terminal.new !== terminal.id ||
        launch.bound.pid !== process.pid || launch.bound.birth !== process.birth || launch.bound.boot !== snapshot.boot) return fail("owner-drift");
    if (row.placement && !isDeepStrictEqual(terminal.placement,row.placement)) return fail('placement-mismatch');
    const bound = readBoundLaunch(site.root, launch.action) ?? (purpose==='final' ?
      readCompletedLaunch(site.root,restart.run,restart.generation,row.home.sessionId,launch.action) : null);
    if (!bound || bound.pid !== process.pid || bound.birth !== process.birth || bound.session !== row.home.sessionId ||
        bound.permit.session !== row.home.sessionId || bound.permit.run !== restart.run || bound.permit.action !== launch.action ||
        bound.permit.generation !== restart.generation) return fail("owner-drift");
    const marker = presence.build;
    if (!marker || marker.dirty || `${marker.sha}@${marker.builtAt} v${marker.version}` !== build || home.build !== build) return fail("build-mismatch");
    const brokers = snapshot.auxiliaries.filter(candidate => candidate.kind === "broker");
    if (restart.legacyBroker) {
      if (brokers.length!==1) return fail(brokers.length?'v14-broker-duplicate':'v14-broker-socket');
      const [{pid,birth,uid}]=brokers;
      if (!birth || uid!==row.uid) return fail('v14-broker-owner');
      try { await verifyLegacyBroker(site,restart.legacyBroker,{pid,birth,uid,boot:row.boot}); }
      catch (error) { return fail(error instanceof Error && brokerHold(error.message)?error.message:'v14-broker-unverified'); }
    } else {
      const broker = strictFleetJson(privateBytes(join(site.agentDir, "intercom", "broker-build.json"), 4096));
      if (!broker || typeof broker !== "object" || Array.isArray(broker) || Object.keys(broker).sort().join(",") !== "birth,boot,pid,sha256,version") return fail("owner-drift");
      const identity = broker as {version:unknown;pid:unknown;birth:unknown;boot:unknown;sha256:unknown};
      if (identity.version !== 1 || !Number.isSafeInteger(identity.pid) || (identity.pid as number) <= 0 || typeof identity.birth !== "string" || !identity.birth || identity.boot !== row.boot) return fail("owner-drift");
      if (brokers.length !== 1 || brokers[0].pid !== identity.pid || brokers[0].birth !== identity.birth || brokers[0].uid !== row.uid) return fail("owner-drift");
      if (identity.sha256 !== restart.brokerSha256) return fail("build-mismatch");
    }
    if (realpathSync(row.cwd) !== row.cwd || realpathSync(row.file) !== row.file) return fail("owner-drift");
    const header = await readSessionHeader(row.file), selection = readSelection(row.file,{provider:row.provider,model:row.model,thinking:row.thinking});
    if (header.id !== row.home.sessionId || header.cwd !== row.cwd || !presence.selection ||
        selection.provider !== row.provider || selection.model !== row.model || selection.thinking !== row.thinking ||
        presence.selection.provider !== row.provider || presence.selection.model !== row.model || presence.selection.thinking !== row.thinking) return fail("owner-drift");
    return { ok: true };
  } catch { return fail("unavailable"); }
}
