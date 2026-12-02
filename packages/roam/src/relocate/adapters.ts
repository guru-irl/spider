import { randomUUID } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { spawnBrokerIfNeeded } from "@spider/intercom/broker/spawn";
import { brokerStartupCause } from "../cause-codes";
import { requestLinkBroker } from "@spider/intercom/broker/roam-link-client";
import { isLinkIdentifier } from "@spider/intercom/broker/protocol";
import { withProcessLock } from "@spider/herdr/sessions/registry";
import { isMachineId } from "../machine-id";
import { loadHerdrConfig } from "../host-config";
import { sameIntercomRoute } from "./intercom-routes";
import { writeLocal } from "@spider/db-core/roam/local-state";
import type { MachineId } from "@spider/db-core/roam/types";
import { resolveParticipantPi } from "../launcher";
import { pullArtifact, stageArtifact, transferArtifact } from "../artifacts";
import { storedManifestLimits } from "../artifact-layout";
import type { Peer } from "../contracts";
import { resolveControlMachine } from "../commands";
import { createRelocateJournal, parseCaptured, parseHome, parsePlacement, parsePlan, text, object } from "./journal";
import { callV0, createV0ArtifactTransport, decodeStopObservation, handleRelocateAgent, refusal, reviewLocalCheckout } from "./remote";
import { createLocalRuntime, exactHome, inspectLocalSource, inspectLocalDestination, seedLocalPlacement, captureOrdinarySource, requestLocalStop, SessionSeedBusy, seedBusyRefusal, type LocalSource } from "./local";
import { captureLocalSession, installLocalSession, stagingRoot } from "./transfer";
import { parseWorkspaceConfigChanges, type ConfigCheckedInstall } from "./project-config";
import { legacyRecordedHomeRefusal, readExactHome, sameManagedHome } from "./home";
import type { StartMachinePorts } from "./session-start";
import type { StopMode, StopObservation } from "./session-stop-types";
import type { StopSupervisorPorts } from "./supervisor";
import type { RelocateAdapterOptions, RelocateAdapters, RelocateId, RelocatePorts, SessionId, SessionPlacement, SettledHome, V0Result, RelocatePlan, CapturedSession, RunningHome, StoppedHome, InstalledSession } from "./types";

type ResidentFenceRequest = {
  kind: "fenceResident" | "unfenceResident";
  sourceMachineId: MachineId;
  hubMachineId: MachineId;
  sessionId: SessionId;
  fenceId: string;
};
export const RESIDENT_FENCE_BYTES = 4096;

export function parseResidentFenceRequest(input: unknown): ResidentFenceRequest | null {
  const row = object(input);
  if (Object.keys(row).length !== 5 || (row.kind !== "fenceResident" && row.kind !== "unfenceResident") ||
      !isMachineId(row.sourceMachineId) || !isMachineId(row.hubMachineId) ||
      !isLinkIdentifier(row.sessionId) || !isLinkIdentifier(row.fenceId)) return null;
  return { kind: row.kind, sourceMachineId: row.sourceMachineId, hubMachineId: row.hubMachineId,
    sessionId: row.sessionId as SessionId, fenceId: row.fenceId };
}

export function assertBrokerStartDirectory(agentDir: string): void {
  if (!isAbsolute(agentDir) || resolve(agentDir) !== agentDir || realpathSync(agentDir) !== agentDir)
    throw new Error("unsafe-broker-start");
  const info = lstatSync(agentDir);
  if (!info.isDirectory() || info.isSymbolicLink() || (info.mode & 0o022) !== 0 ||
      typeof process.getuid === "function" && info.uid !== process.getuid()) throw new Error("unsafe-broker-start");
}

export async function startGuardedIntercomBroker(root: string, agentDir: string, signal?: AbortSignal): Promise<void> {
  assertBrokerStartDirectory(agentDir);
  await spawnBrokerIfNeeded("npx", ["--no-install", "tsx"], { agentDir, signal, env: { ...process.env, SPIDER_GLOBAL_ROOT: root } });
}

type ResidentFenceResult = "acknowledged" | "broker-start-failed" | "unsupported" | "unavailable";

/** Use only the broker configured for this root, never a path from the request. */
export async function callLocalResidentFence(root: string, { kind, sessionId, fenceId }: ResidentFenceRequest): Promise<ResidentFenceResult> {
  const { agentDirectory } = loadHerdrConfig(root);
  const pinnedAgentDir = process.env.PI_CODING_AGENT_DIR;
  if (pinnedAgentDir !== undefined && pinnedAgentDir !== agentDirectory) return "unavailable";
  const signal = AbortSignal.timeout(4_000);
  try { await startGuardedIntercomBroker(root, agentDirectory, signal); }
  catch (error) { return brokerStartupCause(error) === "unsupported-broker" ? "unsupported" : "broker-start-failed"; }
  const ready = await requestLinkBroker(agentDirectory, { kind: "ready" }, signal);
  if (ready.kind !== "ready") return ready.kind === "refused" && ready.code === "unsupported" ? "unsupported" : "unavailable";
  const reply = await requestLinkBroker(agentDirectory, { kind, sessionId, fenceId, expectedBrokerInstanceId: ready.brokerInstanceId }, signal);
  if (signal.aborted) return "unavailable";
  if (reply.kind === "refused" && reply.code === "unsupported") return "unsupported";
  return reply.kind === "residentFence" && reply.sessionId === sessionId && reply.fenceId === fenceId && reply.ok
    ? "acknowledged" : "unavailable";
}

export interface ExactRelocatePorts extends RelocatePorts {
  confirm(home: RunningHome, placement: SessionPlacement, exact?: true, admitted?: true): Promise<V0Result<{terminal:string}>>;
  confirmPending: RelocatePorts["confirm"];
  installDestination(plan: RelocatePlan, captured: CapturedSession, home: SettledHome): Promise<V0Result<ConfigCheckedInstall>>;
  requireWorkspaceConfigCheck: true;
}

/** Isolated row-transfer seam. It does not participate in RelocatePorts or an RPC. */
export interface ScopedRelocatePorts {
  hubMachine: MachineId;
  now(): number;
  inspect(request: import("./scoped-transfer").ScopedTransferRequest, intent: import("@spider/db-core/roam/scoped-types").ScopedIntent):
    Promise<import("./scoped-transfer").ScopedStoreAccess>;
  assertMemoryStores(request: import("./scoped-transfer").ScopedTransferRequest): void;
  saved(operationId: string): Promise<import("@spider/db-core/roam/scoped-types").ScopedFrame | null>;
  /** Persist immutable bytes for the operation or refuse a conflict. */
  save(operationId: string, frame: import("@spider/db-core/roam/scoped-types").ScopedFrame): Promise<void>;
}

export interface StopMachinePorts {
  stopCapability(machineId: MachineId): Promise<V0Result<"supported" | "old-agent">>;
  ensureStopped(home: StoppedHome, mode: StopMode): Promise<V0Result<void>>;
  observe(machineId: MachineId, home: StoppedHome): Promise<V0Result<StopObservation>>;
  publishStopped(home: StoppedHome, observer: MachineId): Promise<V0Result<void>>;
  enforceLocal(home: StoppedHome): Promise<StopObservation>;
}
export type StopRelocateAdapters = RelocateAdapters & {
  ports: ExactRelocatePorts; supervisor: StopSupervisorPorts; stop: StopMachinePorts; start: StartMachinePorts;
};

export function createRelocateAdapters(options: RelocateAdapterOptions): StopRelocateAdapters {
  const local=createLocalRuntime(options),journal=createRelocateJournal(options.journal,options.config.hubMachineId);
  const artifactTransport=createV0ArtifactTransport(options.transport,options.config.machineId);
  const hub=options.config.machineId===options.config.hubMachineId && options.config.role==="hub";
  async function peer(machineId:string):Promise<Peer> {
    const configured=options.config.peers.find(p=>p.machineId===machineId);if(!configured)throw new Error("Peer not configured");
    const resolved=await options.transport.resolve(configured,{timeoutMs:options.limits.controlMs});if(resolved.machineId!==machineId)throw new Error("Peer identity changed");return resolved;
  }
  async function residentFence(kind: ResidentFenceRequest["kind"], source: MachineId, id: SessionId, fenceId: string): Promise<V0Result<void>> {
    if (!hub || !options.config.enabled) return refusal("mac-required", "Only the enabled hub can fence resident delivery.");
    const request: ResidentFenceRequest = { kind, sourceMachineId: source, hubMachineId: options.config.hubMachineId, sessionId: id, fenceId };
    let result: ResidentFenceResult = "unavailable";
    try {
      if (source === options.config.machineId) {
        result = await callLocalResidentFence(options.root, request);
      } else {
        // resolve/exec verify enrollment and bracket the helper call on the same core pin.
        const handle = await peer(source);
        const bytes = await options.transport.exec(handle, ["roam", "agent", "--v0", "resident-fence"], {
          stdin: Buffer.from(JSON.stringify(request)), timeoutMs: 10_000, remoteTimeoutMs: 5_000,
          postReserveMs: 2_000, maxBytes: RESIDENT_FENCE_BYTES,
        });
        if (bytes.length > RESIDENT_FENCE_BYTES) throw new Error("Oversized resident fence reply");
        const reply = object(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
        if (Object.entries(request).every(([key, value]) => reply[key] === value) &&
            options.config.peers.some(current => sameIntercomRoute(current, handle))) {
          const count = Object.keys(reply).length;
          if (reply.ok === true && count === 6) result = "acknowledged";
          if (reply.ok === false && count === 7 && (reply.reason === "broker-start-failed" || reply.reason === "unsupported")) result = reply.reason;
        }
      }
    } catch (error) {
      // A generic exit, pin failure or timeout does not prove a version mismatch.
      if (error instanceof Error && (error.message === "unsupported private command" ||
          "code" in error && (error.code === "unknown-command" || error.code === "unsupported-version"))) result = "unsupported";
    }
    if (result === "acknowledged" && options.config.enabled) return { ok: true, value: undefined };
    if (result === "broker-start-failed") return refusal("source-unreachable", "The source intercom broker could not start.",
      "Run spider roam doctor on the source machine, resolve the broker startup problem, then retry relocation.");
    if (result === "unsupported") return refusal("source-unreachable", "The source does not support resident fencing.",
      "Update the source machine to the current roaming release, then retry relocation.");
    return refusal("source-unreachable", "The source broker did not acknowledge the resident fence.",
      "Check the source machine and its broker, then retry relocation.");
  }
  async function rpc(machineId:string,input:unknown):Promise<V0Result<Record<string,unknown>>> {
    if(machineId===options.config.machineId) {
      const result=await handleRelocateAgent(input,options);return result as V0Result<Record<string,unknown>>;
    }
    return callV0(options.transport,await peer(machineId),input,options.limits);
  }
  async function sourceInfo(machineId:string,id:SessionId,allowStopped=false):Promise<V0Result<LocalSource>> {
    if(machineId===options.config.machineId)return inspectLocalSource(id,options,allowStopped);
    try {
      const result=await rpc(machineId,{version:1,kind:"source",sessionId:id,allowStopped});if(!result.ok)return result;
      const value=result.value,placement=parsePlacement(value.placement);text(value.root);text(value.head);
      if(placement.machineId!==machineId || placement.sessionId!==id || !Number.isSafeInteger(value.epoch) || (value.epoch as number)<1 || !["active","frozen"].includes(value.state as string) || typeof value.relativeCwd!=="string")throw new Error("Invalid source reply");
      return {ok:true,value:{placement,epoch:value.epoch as number,state:value.state as "active"|"frozen",root:value.root,relativeCwd:value.relativeCwd,head:value.head}};
    }catch{return refusal("source-unreachable","The source v0 agent is unreachable.");}
  }
  async function initialSource(id:SessionId):Promise<V0Result<string>> {
    if(!hub)return refusal("mac-required","Only the hub can select the initial home.","Run spider roam relocate on the Mac.");
    try {
      const legacy=options.globalDb.prepare("SELECT machine_id,epoch,move_id FROM session_homes WHERE session_id=?").get(id) as {machine_id:string;epoch:number;move_id:string|null}|undefined;
      const location=options.globalDb.prepare("SELECT home_json FROM roam_locations WHERE session_id=?").get(id) as {home_json:string|null}|undefined;
      const catalog=location?.home_json?object(JSON.parse(location.home_json)):null;
      const known=legacy?.machine_id??catalog?.machineId;
      if(legacy && !isMachineId(legacy.machine_id))return refusal("home-conflict","The legacy home has no verified owner.","Keep the existing home and run spider roam doctor on the Mac.");
      if(legacy && legacy.move_id!==null)return {ok:false,refusal:legacyRecordedHomeRefusal};
      if(known!==undefined) {
        if(!isMachineId(known))return refusal("home-conflict","The source has no ordinary home owner.");
        const ready=await sourceInfo(known,id);if(!ready.ok)return ready;
        if(ready.value.state!=="active" || legacy && legacy.epoch!==ready.value.epoch)return refusal("home-conflict","The source membership is not active at its home epoch.");
        return {ok:true,value:known};
      }
      const candidates:string[]=[];
      for(const machine of [options.config.machineId,...options.config.peers.map(p=>p.machineId)]) {
        const ready=await sourceInfo(machine,id);
        if(ready.ok)candidates.push(machine);
        else if(ready.refusal.code==="source-unreachable")return ready;
      }
      return candidates.length===1?{ok:true,value:candidates[0]}:candidates.length?refusal("ambiguous-session",`The session is active on multiple machines: ${candidates.join(", ")}.`):refusal("session-not-found","No ordinary active source was found.");
    }catch{return refusal("home-unavailable","The source catalog could not be read safely.");}
  }
  async function available(machineId:string,source:boolean,requireStopControl = false):Promise<V0Result<void>> {
    if(machineId===options.config.machineId)return resolveParticipantPi()?{ok:true,value:undefined}:refusal("destination-not-provisioned","The local pi executable is unavailable.","Install pi and spider before retrying.");
    try {
      const reply=await rpc(machineId,{version:1,kind:"hello"});if(!reply.ok)return reply;
      if(reply.value.machineId!==machineId || reply.value.pi!==true || reply.value.spider!==true)return refusal("destination-not-provisioned",`The ${source?"source":"destination"} needs executable pi and spider with v0 support.`,"Install pi and spider on that machine before retrying.");
      if (!source && reply.value.projectConfigCheck !== 2)
        return refusal("destination-not-provisioned", "The destination cannot keep a project config hold.", "Update roaming on the destination, then retry relocation.");
      if (requireStopControl && reply.value.sessionStopVersion !== 1)
        return refusal("destination-not-provisioned", "The box does not support Start and Stop controls.", "Update roaming on the box, then retry Start.");
      return {ok:true,value:undefined};
    }catch{return refusal(source?"source-unreachable":"destination-unreachable",`The ${source?"source":"destination"} v0 agent is unreachable.`);}
  }
  async function check(request:Parameters<RelocatePorts["check"]>[0],source:SettledHome,moveId:RelocateId):Promise<V0Result<RelocatePlan>> {
    if(!hub)return refusal("mac-required","Relocation must run on the hub.","Run spider roam relocate on the Mac.");
    if(!options.config.enabled)return refusal("replication-disabled","Replication is disabled.","Enable roaming replication, then retry relocate.");
    const destinationAvailable=await available(request.destinationMachine,false);if(!destinationAvailable.ok)return destinationAvailable;
    const sourceAvailable=await available(source.machineId,true);if(!sourceAvailable.ok)return sourceAvailable;
    const ready=await sourceInfo(source.machineId,request.sessionId,source.state==="stopped");if(!ready.ok)return ready;
    if(ready.value.epoch!==source.epoch || ready.value.placement.sessionId!==source.sessionId)return refusal("home-conflict","The source membership epoch changed before check.");
    if(source.state==="stopped" && ready.value.state!=="frozen")return refusal("home-conflict","The stopped source membership is not frozen.");
    let destination:SessionPlacement,head:string;
    try {
      if(request.destinationMachine===options.config.machineId) {
        const result=await inspectLocalDestination(ready.value.placement,ready.value.relativeCwd,options);if(!result.ok)return result;destination=result.value.placement;head=result.value.head;
      } else {
        const result=await rpc(request.destinationMachine,{version:1,kind:"destination",source:ready.value.placement,relativeCwd:ready.value.relativeCwd});if(!result.ok)return result;
        destination=parsePlacement(result.value.placement);text(result.value.head);head=result.value.head;
        if(destination.machineId!==request.destinationMachine || destination.sessionId!==request.sessionId)throw new Error("Destination placement mismatch");
      }
      let prerequisite=false;
      if(source.machineId===options.config.machineId) {
        try {await options.git.run(ready.value.root,["git","cat-file","-e",`${head}^{commit}`]);await options.git.run(ready.value.root,["git","merge-base","--is-ancestor",head,ready.value.head]);prerequisite=true;}catch{/* full bundle */}
      }else{
        const reply=await rpc(source.machineId,{version:1,kind:"prerequisite",sessionId:request.sessionId,candidate:head,allowStopped:source.state==="stopped"});if(!reply.ok)return reply;prerequisite=reply.value.available===true;
      }
      if(source.state==="running") {
        if(source.machineId===options.config.machineId)await seedLocalPlacement(ready.value.placement,source.epoch,options);
        else{const reply=await rpc(source.machineId,{version:1,kind:"seed",placement:ready.value.placement,epoch:source.epoch,allowStopped:false});if(!reply.ok)return reply;}
      }
      const plan=parsePlan({moveId,source,sourcePlacement:ready.value.placement,destinationPlacement:destination,destinationPrerequisites:prerequisite?[head]:[],startedAt:options.clock.now()});
      return {ok:true,value:plan};
    }catch(error){return error instanceof SessionSeedBusy ? seedBusyRefusal(error) : refusal("unsupported-workspace","The source or destination checkout could not pass v0 check.");}
  }
  async function sync(machineId:string):Promise<V0Result<void>> {
    if(machineId===options.config.machineId)return {ok:true,value:undefined};
    try {const results=await options.sync.sync(machineId);return results.every(result=>result.code===0)?{ok:true,value:undefined}:refusal("sync-failed","The final row synchronization did not complete.");}
    catch{return refusal("sync-failed","The peer row synchronization could not complete.");}
  }
  const stopUnreachable = () => refusal("source-unreachable", "The box v0 agent is unreachable.", "Restore contact with the box, then retry Stop.");
  const invalidStopReply = () => refusal("home-unavailable", "The v0 Stop reply could not be verified.", "Check roaming on the box, then retry Stop.");
  const sourceMachine = options.config.machineId;
  const stop: StopMachinePorts = {
    async stopCapability(machineId) {
      if (machineId === sourceMachine) return { ok: true, value: "supported" };
      try {
        const reply = await rpc(machineId, { version: 1, kind: "hello" });
        if (!reply.ok) return reply;
        if (reply.value.machineId !== machineId || reply.value.spider !== true || typeof reply.value.pi !== "boolean") return invalidStopReply();
        if (reply.value.sessionStopVersion === undefined) return { ok: true, value: "old-agent" };
        return reply.value.sessionStopVersion === 1 ? { ok: true, value: "supported" } : invalidStopReply();
      } catch { return stopUnreachable(); }
    },
    async ensureStopped(home, mode) {
      if (home.machineId === sourceMachine) return requestLocalStop(home, mode, options);
      try {
        const reply = await rpc(home.machineId, { version: 1, kind: "ensure-stopped", sourceMachine, home, mode });
        if (!reply.ok) return reply;
        return reply.value.pending === true ? { ok: true, value: undefined } : invalidStopReply();
      } catch { return stopUnreachable(); }
    },
    async observe(machineId, home) {
      try {
        if (machineId === sourceMachine) return { ok: true, value: await local.observeStopped(home) };
        const reply = await rpc(machineId, { version: 1, kind: "session-observation", sourceMachine, sessionId: home.sessionId, home });
        if (!reply.ok) return reply;
        try { return { ok: true, value: decodeStopObservation(reply.value.observation, machineId, home) }; }
        catch { return invalidStopReply(); }
      } catch { return stopUnreachable(); }
    },
    async publishStopped(home, observer) {
      let disabled = false;
      if (observer !== sourceMachine) {
        // A separate store can fail after global has already applied the row.
        try { disabled = (await options.sync.sync(observer)).some(result => result.code === 1 && result.reason === "roaming-disabled"); }
        catch { /* Read back the home anyway. */ }
      }
      try {
        // Use the existing read so publication also works on older v0 agents.
        const reply = await rpc(observer, { version: 1, kind: "home", sessionId: home.sessionId });
        if (!reply.ok) return reply;
        const observed = reply.value.home === null ? null : parseHome(reply.value.home);
        if (sameManagedHome(observed, home)) return { ok: true, value: undefined };
      } catch { /* A missing read-back cannot prove publication. */ }
      if (disabled) return refusal("replication-disabled", "The box has disabled roaming replication.", "Run spider roam enable on the box, then retry Stop.");
      return refusal("sync-failed", "The observer has not reported the exact stopped home.", "Restore replication and retry Stop.");
    },
    enforceLocal: local.enforceStopped,
  };
  const machines={
    async locate(machineId:string,id:SessionId):Promise<V0Result<SessionPlacement>> {
      if(machineId===options.config.machineId)return local.locate(machineId,id);
      try{const result=await rpc(machineId,{version:1,kind:"locate",sessionId:id});if(!result.ok)return result;const placement=parsePlacement(result.value.placement);return placement.machineId===machineId && placement.sessionId===id?{ok:true,value:placement}:refusal("destination-copy-missing","The remote copy has a different identity.");}catch{return refusal("destination-copy-missing","No verified destination copy is available.");}
    },
    async publishHome(home:Parameters<RelocatePorts["publishHome"]>[0],machineId:string,strict = false):Promise<V0Result<void>> {
      if (machineId === sourceMachine) {
        if (!strict) return local.publishHome(home, machineId);
        return sameManagedHome(await options.homes.read(home.sessionId), home)
          ? { ok: true, value: undefined } : refusal("sync-failed", "The exact running home is not present locally.");
      }
      const synchronized=await sync(machineId);if(!synchronized.ok)return synchronized;
      try{const reply=await rpc(machineId,{version:1,kind:"home",sessionId:home.sessionId});if(!reply.ok)return reply;const observed=reply.value.home===null?null:parseHome(reply.value.home);return (strict ? sameManagedHome(observed,home) : exactHome(observed,home))?{ok:true,value:undefined}:refusal("sync-failed","The peer has not replicated the exact requested home.");}catch{return refusal("sync-failed","The peer home could not be read back.");}
    },
    async activate(home:RunningHome,placement:SessionPlacement):Promise<V0Result<void>> {
      if(home.machineId===options.config.machineId)return local.activate(home,placement);
      const synchronized=await sync(home.machineId);if(!synchronized.ok)return synchronized;
      try{const reply=await rpc(home.machineId,{version:1,kind:"activate",home,placement});return reply.ok?{ok:true,value:undefined}:reply;}catch{return refusal("install-failed","The destination membership could not be activated.");}
    },
    async start(home:RunningHome,placement:SessionPlacement):Promise<V0Result<{terminal:string}>> {
      if(home.machineId===options.config.machineId)return local.start(home,placement);
      try{const reply=await rpc(home.machineId,{version:1,kind:"start",home,placement});if(!reply.ok)return reply;text(reply.value.terminal);return {ok:true,value:{terminal:reply.value.terminal}};}catch{return refusal("start-pending","The destination launch reply is pending.");}
    },
    async confirm(home:RunningHome,placement:SessionPlacement,exact?:true,admitted?:true):Promise<V0Result<{terminal:string}>> {
      if(home.machineId===options.config.machineId)return local.confirm(home,placement,exact,admitted);
      try {
        const reply=await rpc(home.machineId,{version:1,kind:"confirm",home,placement,...(exact ? {exact:true} : {}),...(admitted ? {admitted:true} : {})});
        if(!reply.ok) return exact && reply.refusal.code==="invalid-arguments" ? refusal("start-pending","The destination cannot confirm the exact launch.") : reply;
        if(exact && reply.value.exact!==true || admitted && reply.value.admitted!==true)return refusal("start-pending","The destination cannot confirm the exact launch and admission requested.");
        text(reply.value.terminal);return {ok:true,value:{terminal:reply.value.terminal}};
      } catch {return refusal("start-pending","The destination ID-lock owner is not confirmed.");}
    },
  };
  async function ownerAt(machineId:string,id:SessionId):Promise<boolean> {
    if(machineId===options.config.machineId)return (await local.owner(id)).kind==="free";
    const result=await rpc(machineId,{version:1,kind:"owner",sessionId:id});return result.ok && object(result.value.owner).kind==="free";
  }
  const start: StartMachinePorts = {
    locate: machines.locate,
    async checkStart(home) {
      const ready = await available(home.machineId, true, true);
      return ready.ok ? machines.locate(home.machineId, home.sessionId) : ready;
    },
    observe: stop.observe,
    async reviewConfig(home, generation) {
      if (home.machineId === sourceMachine) return reviewLocalCheckout(options, home, generation);
      try {
        const reply = await rpc(home.machineId, { version: 1, kind: "review-config", sourceMachine, home, generation });
        return reply.ok ? { ok: true, value: undefined } : reply;
      } catch {
        return refusal("source-unreachable", "The box did not acknowledge the config review.", "Check spider roam status before retrying Start.");
      }
    },
    publishHome: (home, machine) => machines.publishHome(home, machine, true),
    activate: machines.activate,
    start: machines.start,
    confirm: (home, placement, exact) => machines.confirm(home, placement, exact, true),
    async ownerFree(home, placement) {
      try {
        if (home.machineId === sourceMachine) return (await local.owner(home.sessionId, placement)).kind === "free";
        return await ownerAt(home.machineId, home.sessionId);
      } catch { return false; }
    },
  };
  const shared={homes:options.homes,newMoveId:()=>`v0-${randomUUID()}` as RelocateId,withSession:async<T>(id:SessionId,run:()=>Promise<T>):Promise<T>=>{
    if(!hub)throw new Error("Only the hub may mutate a v0 home");return withProcessLock(join(options.root,"roam","v0-locks"),id,run,{timeoutMs:options.limits.controlMs});
  },...machines};
  const ports:ExactRelocatePorts={...shared,journal,initialSource,check,requireWorkspaceConfigCheck:true,
    async readExactHome(id) { return readExactHome(options.globalDb, id); },
    fenceResident: (machine, id, token) => residentFence("fenceResident", machine, id, token),
    unfenceResident: (machine, id, token) => residentFence("unfenceResident", machine, id, token),
    relocateMachineTarget(machineId) {
      if (machineId === options.config.hubMachineId) return "mac";
      const alias = options.config.peers.find(peer => peer.machineId === machineId)?.alias;
      return alias && /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/.test(alias) && resolveControlMachine(alias, options.config) === machineId
        ? alias : machineId;
    },
    confirmPending:(home,placement)=>machines.confirm(home,placement,true),
    async stopSource(plan,moving){
      if(plan.source.machineId===options.config.machineId){
        const stopped=await local.stop(plan.source.sessionId,moving,plan.source.state==="running");
        if(!stopped.ok || plan.source.state==="stopped")return stopped;
        try {await captureOrdinarySource(plan,options);}
        catch (error) {return error instanceof SessionSeedBusy ? seedBusyRefusal(error) : refusal("stop-check-failed","The stopped ordinary source could not be captured.");}
        // Freeze any membership created after the first, confirmed stop.
        return local.stop(plan.source.sessionId,moving);
      }
      try{const reply=await rpc(plan.source.machineId,{version:1,kind:"stop",sessionId:plan.source.sessionId,moving});return reply.ok?{ok:true,value:undefined}:reply;}catch{return refusal("source-unreachable","The source stop acknowledgement is unavailable.");}
    },
    async pullSource(plan) {
      try {
        if(!await ownerAt(plan.source.machineId,plan.source.sessionId))return refusal("session-busy","The source ID lock is not free for final row sync.");
        const rows=await sync(plan.source.machineId);if(!rows.ok)return rows;
        let captured:CapturedSession;
        if(plan.source.machineId===options.config.machineId){const result=await captureLocalSession(plan,options,()=>local.owner(plan.source.sessionId));if(!result.ok)return result;captured=result.value;}
        else{
          const reply=await rpc(plan.source.machineId,{version:1,kind:"capture",plan});if(!reply.ok)return reply;captured=parseCaptured(reply.value.captured);
          const p=await peer(plan.source.machineId);
          for(const [kind,manifest] of [["session",captured.transcriptArtifact],["workspace",captured.bundleArtifact]] as const){
            const pulled=await pullArtifact(p,manifest,{transport:artifactTransport,journal:options.journal,root:stagingRoot(options),limits:options.limits,operationId:`${plan.moveId}-pull-${kind}`});if(pulled.code!==0 || !pulled.value)return refusal("transfer-failed","A final source artifact could not be pulled.");
            await stageArtifact(pulled.value.file,manifest.kind,storedManifestLimits(manifest,options.limits),{root:stagingRoot(options),artifactId:manifest.id});
          }
        }
        return {ok:true,value:captured};
      }catch{return refusal("transfer-failed","The stopped source could not be pulled safely.");}
    },
    async pushDestination(plan,captured){
      try {
        const authorized=await rpc(plan.destinationPlacement.machineId,{version:1,kind:"authorize",plan});if(!authorized.ok)return authorized;
        const rows=await sync(plan.destinationPlacement.machineId);if(!rows.ok)return rows;
        if(plan.destinationPlacement.machineId!==options.config.machineId){const p=await peer(plan.destinationPlacement.machineId);for(const [kind,manifest]of[["session",captured.transcriptArtifact],["workspace",captured.bundleArtifact]]as const){const pushed=await transferArtifact(p,manifest,{transport:artifactTransport,journal:options.journal,root:stagingRoot(options),limits:options.limits,operationId:`${plan.moveId}-push-${kind}`});if(pushed.code!==0)return refusal("transfer-failed","A destination artifact transfer did not complete.");}}
        return {ok:true,value:undefined};
      }catch{return refusal("transfer-failed","The destination rows and artifacts could not be pushed.");}
    },
    async installDestination(plan,captured,home):Promise<V0Result<ConfigCheckedInstall>>{
      if(home.machineId===options.config.machineId)return installLocalSession(plan,captured,home,options);
      try {
        const result = await rpc(home.machineId, { version:1, kind:"install", plan, captured, home, projectConfigCheck:2 });
        if (!result.ok) return result;
        const installed = object(result.value.installed);
        const placement = parsePlacement(installed.placement), expected = plan.destinationPlacement;
        if (placement.machineId !== expected.machineId || placement.sessionId !== expected.sessionId || placement.repoKey !== expected.repoKey ||
            placement.workspaceId !== expected.workspaceId || placement.cwd !== expected.cwd || placement.file !== expected.file)
          throw new Error("Install receipt checkout mismatch");
        object(installed.session);
        const workspaceConfigChanges = parseWorkspaceConfigChanges(installed.workspaceConfigChanges);
        return { ok:true, value:{ ...installed as unknown as InstalledSession, workspaceConfigChanges } };
      } catch { return refusal("install-failed","The destination install acknowledgement or project config check is unavailable."); }
    },
  };
  const supervisor: StopSupervisorPorts = {
    machineId:sourceMachine,clock:options.clock,entries:local.entries,owner:local.owner,
    stop:id=>local.stop(id),stopStopped:local.enforceStopped,activate:local.activate,start:local.start,
    report(sessionId,refusal){writeLocal(options.globalDb,"relocate-supervisor-refusal",sessionId??"service",refusal);},
    clearRefusal(sessionId){writeLocal(options.globalDb,"relocate-supervisor-refusal",sessionId,undefined);},
  };
  return {ports,setHome:shared,stop,start,supervisor,
    async dispose(){/* Per-call local stores and staging handles are already closed. */}};
}
