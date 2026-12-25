import type { JsonObject, MachineId, StoreKey } from "@spider/db-core/roam/types";
import { validUnicode } from "@spider/db-core/roam/hlc";
import { storeScope } from "@spider/db-core/roam/codec";
import { readStoreLink, verifyStoreLink } from "@spider/db-core/roam/store-links";
import { createAgentPorts, handleAgentOperation, handleAgentArtifactRequest, UNSCOPED_BOX_ARTIFACT_REFUSAL } from "../agent";
import { createStorePort } from "../stores";
import { ARTIFACT_PEER_SLOT_BUSY } from "../artifacts";
import { acceptsConversationArtifact, boxConversationPaused, receiveConversationFeed } from "../conversation-feed-receive";
import { conversationArtifactJournal, isConversationArtifact, parseConversationFeedRequest, type ConversationFeedRequest } from "../conversation-feed-protocol";
import { resolveParticipantPi } from "../launcher";
import { handleReadOnlyAgent, type ReadOnlyAgentRequest } from "./check-local";
import { createLocalRuntime, relocationStopTimeout, requestLocalStop } from "./local";
import { readinessDeadline } from "./local-stop";
import { decodeManagedHome, sameManagedHome } from "./home";
import { decodeStopBlocker, type StopMode, type StopObservation } from "./session-stop-types";
import { captureContextSession, installContextArrival, readPreparedCapture, stageContextArrival, stagingRoot, stopContextSource } from "./transfer";
import { fields, parseContextCapture, parseContextPlan, parseHome, parseMoveHome, parseMoveId, parseMoveTarget, parsePlacement, parseStartupRowsProof, parseStoreCuts, isStartupDigest, sessionArtifactForMove } from "./journal";
import type { Operation, Outcome, Peer, RoamConfig, Transport } from "../contracts";
import { artifactId, conversationStagingRoot, kindLimit } from "../staging";
import { bulkExportSpace, bulkOffer, bulkStagingCap, isStoreArtifactKind, parseBulkEncoding } from "../bulk-format";
import { errorDiagnostic, object, text } from "./journal";
import { MovePeerRefusal } from "../peer-errors";
import { isMachineId } from "../machine-id";
import { withV0HomeLifecycle } from "./home-lifecycle";
import { clearCheckoutConfigReview, isConfigReviewGeneration } from "./project-config";
import type { MoveTransportScope, StoreCut } from "../move-store-cuts";
import { MoveRefusal, parseLogicalPath, type LogicalPath } from "./logical-path";
import { admittedBoxPlan, assertBoxHub, authorizeContextDestination, checkMoveSpace, selectBoxDestination, selectBoxSource, withLocalMovePlacement } from "./context-placement";
import { inspectBoxOrigin } from "./box-origin";
import { observePreparedSource } from "./prepared-transcript";
import type { MoveTargetRequest } from "./folder-registry";
import { noteBoxDeparture } from "./box-departure";
import { finishStartupPages, readStartupPins, receiveStartupOffer, receiveStartupPage, receiveStartupRows } from "./startup-rows";
import { SCOPED_PAGE_BYTES } from "@spider/db-core/roam/scoped-codec";
import type { DeparturePriorityIssue } from "./box-departure-priority";
import type { ContextCapturedSession, ContextRelocatePlan, RelocateId, V0RefusalCode, V0Result, RelocateAdapterOptions, SessionId, SessionPlacement, RunningHome, SettledHome, StoppedHome, StartupRowsProof } from "./types";

import { arrivalState, v0RefusalCodes } from "./types";

export const dataKinds: ReadonlySet<string> = new Set(["ledger-proof", "join-unplanned", "stores", "inventory", "enable-capture", "export", "release-export", "split", "assemble", "cursor", "receipt", "import", "recheck-store"]);
export function refusal<T = never>(code: V0RefusalCode, message: string, nextStep = "Retry spider roam relocate with the same session and target."): Extract<V0Result<T>, { ok: false }> {
  return {ok:false,refusal:{code,message,nextStep}};
}
export function parseDataOperation(value: unknown): Operation {
  const op = object(value); text(op.id);
  if (!isMachineId(op.machineId) || op.expectedEpoch !== null || !dataKinds.has(op.kind as string)) throw new Error("Invalid v0 data operation");
  object(op.args);
  return value as Operation;
}
export async function callV0(transport: Transport, peer: Peer, input: unknown, limits: {controlMs:number;replyBytes:number}): Promise<V0Result<Record<string,unknown>>> {
  const bytes = await transport.exec(peer,["roam","agent","--v0"],{stdin:Buffer.from(JSON.stringify(input)),timeoutMs:limits.controlMs,maxBytes:limits.replyBytes});
  if (!Buffer.isBuffer(bytes) || bytes.length > limits.replyBytes) throw new Error("Invalid v0 reply size");
  const reply = object(JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(bytes)));
  if (reply.ok === false) {
    const r = object(reply.refusal); text(r.code); text(r.message); text(r.nextStep);
    return {ok:false,refusal:r as unknown as {code:V0RefusalCode;message:string;nextStep:string}};
  }
  if (reply.ok !== true) throw new Error("Invalid v0 reply");
  const value = object(reply.value);
  if (value.version !== 1) throw new Error("Peer does not support v0 version 1");
  return {ok:true,value};
}
function exactFields(value: unknown, ...keys: string[]): Record<string, unknown> {
  const row = object(value);
  if (Object.keys(row).length !== keys.length || keys.some(key => !Object.hasOwn(row, key))) throw new Error("Invalid v0 Stop fields");
  return row;
}
function stopText(value: unknown): string {
  text(value);
  if (!value.trim() || !validUnicode(value)) throw new Error("Invalid v0 Stop text");
  return value;
}
function stopWireHome(value: unknown) {
  const home = exactFields(value, "sessionId", "machineId", "epoch", "state", "destination", "moveId", "updatedAt");
  stopText(home.sessionId);
  return decodeManagedHome(home);
}
export function decodeStopObservation(value: unknown, machineId: MachineId, expected: StoppedHome): StopObservation {
  const o = exactFields(value, "sessionId", "machineId", "home", "bootId", "observedAt", "evidence");
  const home = o.home === null ? null : stopWireHome(o.home);
  if (o.machineId !== machineId || o.sessionId !== expected.sessionId || home && home.sessionId !== expected.sessionId)
    throw new Error("Mismatched v0 Stop observation identity");
  const bootId = o.bootId === null ? null : stopText(o.bootId), observedAt = o.observedAt;
  if (observedAt !== null && (typeof observedAt !== "number" || !Number.isSafeInteger(observedAt) || observedAt < 0))
    throw new Error("Invalid v0 Stop observation time");
  const fields = { sessionId: expected.sessionId, machineId, home, bootId, observedAt };
  const e = object(o.evidence);
  if (e.kind === "pending") {
    exactFields(e, "kind", "reason", "blockers");
    if (!Array.isArray(e.blockers)) throw new Error("Invalid v0 Stop blockers");
    const blockers = e.blockers.map(decodeStopBlocker);
    return { ...fields, evidence: { kind: "pending", reason: stopText(e.reason), blockers } };
  }
  if (!sameManagedHome(home, expected) || bootId === null || observedAt === null) throw new Error("Unbound v0 Stop evidence");
  if (e.kind === "checking") {
    exactFields(e, "kind");
    return { ...fields, evidence: { kind: "checking" } };
  }
  if (e.kind === "confirmed") {
    exactFields(e, "kind", "owner");
    const p = e.owner === null ? null : exactFields(e.owner, "pid", "startIdentity", "bootId");
    if (p === null) return { ...fields, evidence: { kind: "confirmed", owner: null } };
    if (typeof p.pid !== "number" || !Number.isSafeInteger(p.pid) || p.pid <= 1 || p.pid > 0x7fff_ffff || p.bootId !== bootId)
      throw new Error("Invalid v0 Stop owner generation");
    return { ...fields, evidence: { kind: "confirmed", owner: { pid: p.pid, startIdentity: stopText(p.startIdentity), bootId } } };
  }
  throw new Error("Invalid v0 Stop evidence");
}
type ContextPlanRequest = { version: 1; hubMachineId: MachineId; plan: ContextRelocatePlan };
export type RelocateAgentRequest =
  | {version:1;kind:"data";operation:Operation;move?:MoveTransportScope}
  | {version:1;kind:"hello"|"check-hello"}
  | ReadOnlyAgentRequest
  | ConversationFeedRequest
  | {version:1;kind:"locate"|"home"|"owner";sessionId:SessionId}
  | {version:1;kind:"origin-find";hubMachineId:MachineId;sessionId:SessionId}
  | {version:1;kind:"source";hubMachineId:MachineId;moveId:RelocateId;source:SettledHome;logicalPath?:LogicalPath;preparedTail?:1}
  | {version:1;kind:"destination";hubMachineId:MachineId;target:MoveTargetRequest}
  | (ContextPlanRequest & {kind:"stop"|"capture"})
  | (ContextPlanRequest & {kind:"authorize";cuts?:readonly StoreCut[]})
  | (ContextPlanRequest & {kind:"stage-transcript";captured:ContextCapturedSession})
  | (ContextPlanRequest & {kind:"startup-rows";cuts:readonly StoreCut[];capture:string;frames:unknown})
  | (ContextPlanRequest & {kind:"startup-rows-begin";cuts:readonly StoreCut[];capture:string;manifest:unknown})
  | (ContextPlanRequest & {kind:"startup-rows-page";offer:string;index:number;bytes:string})
  | (ContextPlanRequest & {kind:"startup-rows-finish";offer:string})
  | (ContextPlanRequest & {kind:"install";captured:ContextCapturedSession;cuts:readonly StoreCut[];home:SettledHome;startupRows?:StartupRowsProof})
  | {version:1;kind:"review-config";sourceMachine:MachineId;home:StoppedHome;generation:string}
  | {version:1;kind:"finalize-arrival";hubMachineId:MachineId;home:SettledHome;placement:SessionPlacement}
  | {version:1;kind:"activate"|"start";home:RunningHome;placement:SessionPlacement}
  | {version:1;kind:"confirm";home:RunningHome;placement:SessionPlacement;exact?:true;admitted?:true}
  | {version:1;kind:"ensure-stopped";sourceMachine:MachineId;home:StoppedHome;mode:StopMode}
  | {version:1;kind:"session-observation";sourceMachine:MachineId;sessionId:SessionId;home:StoppedHome}
  | {version:1;kind:"artifact";sourceMachine:string;input:unknown;bytes:string|null;move?:MoveTransportScope};
function parseMoveScope(value: unknown): MoveTransportScope {
  const scope = object(value);
  fields(scope, "hubMachineId", "moveId", "movingEpoch", ...(Object.hasOwn(scope, "storeKey") ? ["storeKey"] : []));
  if (!isMachineId(scope.hubMachineId) || !Number.isSafeInteger(scope.movingEpoch) || (scope.movingEpoch as number) < 2)
    throw new Error("Invalid move batch authority");
  parseMoveId(scope.moveId);
  if (Object.hasOwn(scope, "storeKey") && storeScope(scope.storeKey) === "global") throw new Error("Global replication is not a keyed move");
  return value as MoveTransportScope;
}
export function parseAgentRequest(input: unknown): RelocateAgentRequest {
  const r=object(input);if(r.version!==1)throw new Error("Unsupported private protocol");
  switch(r.kind) {
    case "data":parseDataOperation(r.operation);if(r.move!==undefined)parseMoveScope(r.move);break;
    case "hello":break;
    case "check-hello":fields(r, "version", "kind");break;
    case "check-source":
      fields(r, "version", "kind", "hubMachineId", "sessionId", "home");
      if (!isMachineId(r.hubMachineId)) throw new Error("Invalid check hub");
      text(r.sessionId);
      if (r.home !== null) {
        const home = parseMoveHome(r.home);
        if (home.state === "moving" || home.sessionId !== r.sessionId) throw new Error("Invalid check home");
      }
      break;
    case "check-origin":
      fields(r, "version", "kind", "hubMachineId", "sessionId");
      if (!isMachineId(r.hubMachineId)) throw new Error("Invalid check hub");
      text(r.sessionId); break;
    case "check-policy":
      fields(r, "version", "kind", "hubMachineId", "sessionId", "logicalPath");
      if (!isMachineId(r.hubMachineId)) throw new Error("Invalid check hub");
      text(r.sessionId); parseLogicalPath(r.logicalPath); break;
    case "check-destination": {
      fields(r, "version", "kind", "hubMachineId", "target", "pins", "unjoined");
      if (!isMachineId(r.hubMachineId)) throw new Error("Invalid check hub");
      const target = parseMoveTarget(r.target);
      if (!Array.isArray(r.pins) || r.pins.length > 2 || !Array.isArray(r.unjoined) || r.unjoined.length > 2 ||
          r.unjoined.some(key => typeof key !== "string" || !target.stores.includes(key as never)) ||
          new Set(r.unjoined).size !== r.unjoined.length) throw new Error("Invalid check pins");
      const seen = new Set<string>();
      for (const value of r.pins) {
        const pin = object(value); fields(pin, "key", "instance", "stream");
        if (typeof pin.key !== "string" || !target.stores.includes(pin.key as never) || seen.has(pin.key) ||
            typeof pin.instance !== "string" || !/^[a-f0-9]{64}$/.test(pin.instance) ||
            typeof pin.stream !== "string" || pin.stream.length > 255 || !pin.stream) throw new Error("Invalid check pin");
        seen.add(pin.key);
      }
      break;
    }
    case "conversation-feed":return parseConversationFeedRequest(input);
    case "locate":case "home":case "owner":text(r.sessionId);break;
    case "origin-find":
      fields(r, "version", "kind", "hubMachineId", "sessionId");
      if (!isMachineId(r.hubMachineId)) throw new Error("Invalid move hub");
      text(r.sessionId); break;
    case "source":
      fields(r, "version", "kind", "hubMachineId", "moveId", "source", ...(Object.hasOwn(r, "logicalPath") ? ["logicalPath"] : []), ...(Object.hasOwn(r, "preparedTail") ? ["preparedTail"] : []));
      if (!isMachineId(r.hubMachineId) || parseMoveHome(r.source).state === "moving") throw new Error("Invalid source request");
      if (Object.hasOwn(r, "logicalPath")) parseLogicalPath(r.logicalPath);
      if (Object.hasOwn(r, "preparedTail") && r.preparedTail !== 1) throw new Error("Invalid prepared tail capability");
      parseMoveId(r.moveId);break;
    case "destination":
      fields(r, "version", "kind", "hubMachineId", "target");
      if (!isMachineId(r.hubMachineId)) throw new Error("Invalid move hub");
      parseMoveTarget(r.target);break;
    case "authorize":case "stop":case "capture":case "stage-transcript":case "startup-rows":case "install":
    case "startup-rows-begin":case "startup-rows-page":case "startup-rows-finish": {
      if (!isMachineId(r.hubMachineId)) throw new Error("Invalid move hub");
      const plan = parseContextPlan(r.plan);
      if (plan.relay && plan.relay.via !== r.hubMachineId) throw new Error("Invalid relay hub");
      if (plan.preparedBase && (plan.destinationPlacement.machineId !== r.hubMachineId ||
          r.kind !== "stop" && r.kind !== "capture")) throw new Error("Prepared tails are for hub returns only");
      const startupProof = r.kind === "install" && Object.hasOwn(r, "startupRows");
      const begin = r.kind === "startup-rows-begin", page = r.kind === "startup-rows-page", finish = r.kind === "startup-rows-finish";
      const cuts = r.kind === "install" || r.kind === "startup-rows" || begin || r.kind === "authorize" && plan.startupRows;
      fields(r, "version", "kind", "hubMachineId", "plan", ...(cuts ? ["cuts"] : []),
        ...(r.kind === "stage-transcript" || r.kind === "install" ? ["captured"] : []), ...(r.kind === "install" ? ["home"] : []),
        ...(startupProof ? ["startupRows"] : []), ...(r.kind === "startup-rows" ? ["capture", "frames"] : []),
        ...(begin ? ["capture", "manifest"] : []), ...(page || finish ? ["offer"] : []), ...(page ? ["index", "bytes"] : []));
      if (r.kind === "stage-transcript" || r.kind === "install") parseContextCapture(r.captured, plan);
      if (cuts) parseStoreCuts(r.cuts, plan.destinationPlacement, plan.source.machineId);
      if (r.kind === "install" && parseMoveHome(r.home).state !== arrivalState(plan)) throw new Error("Invalid install home");
      if (startupProof) {
        if (!plan.startupRows) throw new Error("Startup proof without negotiation");
        parseStartupRowsProof(r.startupRows);
      }
      if (r.kind === "startup-rows" && (plan.startupRows !== 1 || !isStartupDigest(r.capture) || !Array.isArray(r.frames) || r.frames.length !== 2))
        throw new Error("Invalid startup delivery");
      if ((begin || page || finish) && plan.startupRows !== 2 || begin && !isStartupDigest(r.capture) ||
          (page || finish) && !isStartupDigest(r.offer) || page &&
          (typeof r.index !== "number" || !Number.isSafeInteger(r.index) || r.index < 0 ||
            typeof r.bytes !== "string" || r.bytes.length > 4 * Math.ceil(SCOPED_PAGE_BYTES / 3)))
        throw new Error("Invalid startup page request");
      break;
    }
    case "finalize-arrival":
      fields(r, "version", "kind", "hubMachineId", "home", "placement");
      if (!isMachineId(r.hubMachineId) || parseMoveHome(r.home).state === "moving" || parsePlacement(r.placement).version !== 1)
        throw new Error("Invalid committed arrival request");
      break;
    case "activate":case "start":case "confirm":
      if (parseHome(r.home).state !== "running") throw new Error("Invalid launch home");
      parsePlacement(r.placement);
      if (r.kind === "confirm" && (r.exact !== undefined && r.exact !== true ||
          r.admitted !== undefined && (r.admitted !== true || r.exact !== true))) throw new Error("Invalid confirmation flags");
      break;
    case "review-config":
      exactFields(r, "version", "kind", "sourceMachine", "home", "generation");
      if (!isMachineId(r.sourceMachine) || stopWireHome(r.home).state !== "stopped" || !isConfigReviewGeneration(r.generation))
        throw new Error("Invalid v0 config review request");
      break;
    case "ensure-stopped":
    case "session-observation": {
      exactFields(r, "version", "kind", "sourceMachine", "home", r.kind === "ensure-stopped" ? "mode" : "sessionId");
      const home = stopWireHome(r.home);
      if (!isMachineId(r.sourceMachine) || home.state !== "stopped" ||
          (r.kind === "ensure-stopped" ? r.mode !== "graceful" && r.mode !== "hard" : r.sessionId !== home.sessionId))
        throw new Error("Invalid v0 Stop request");
      break;
    }
    case "artifact":if(!isMachineId(r.sourceMachine))throw new Error("Invalid artifact sender");object(r.input);if(!(r.bytes===null || typeof r.bytes==="string"))throw new Error("Invalid artifact bytes");if(r.move!==undefined)parseMoveScope(r.move);break;
    default:throw new Error("Unsupported v0 operation");
  }
  return input as RelocateAgentRequest;
}
function mappedKey(key: StoreKey,options:RelocateAdapterOptions): boolean {
  if(key==="global" || readStoreLink(options.globalDb, key))return true;
  if(key.startsWith("repo:"))return !!options.globalDb.prepare("SELECT 1 FROM roam_repo_maps WHERE repo_key=?").get(key.slice(5));
  const at=key.lastIndexOf(":");return !!options.globalDb.prepare("SELECT 1 FROM roam_workspace_maps WHERE repo_key=? AND workspace_id=?").get(key.slice(9,at),key.slice(at+1));
}
export async function reviewLocalCheckout(options: RelocateAdapterOptions, home: StoppedHome, generation: string): Promise<V0Result<void>> {
  if (home.machineId !== options.config.machineId || !sameManagedHome(await options.homes.read(home.sessionId), home))
    return refusal("home-conflict", "The reviewed checkout no longer has the exact stopped home.", "Check spider roam status before retrying Start.");
  const located = await createLocalRuntime(options).locate(home.machineId, home.sessionId);
  if (!located.ok) return located;
  if (!sameManagedHome(await options.homes.read(home.sessionId), home) ||
      !clearCheckoutConfigReview(options.globalDb, located.value, generation))
    return refusal("home-conflict", "The stopped checkout or its config review has changed.", "Check spider roam status before retrying Start.");
  return { ok: true, value: undefined };
}

function scopedDataSide(kind: string): "source" | "destination" | undefined {
  if (["inventory", "export", "split", "release-export"].includes(kind)) return "source";
  if (["cursor", "receipt", "import"].includes(kind)) return "destination";
}

export function isBoxDeparture(request: RelocateAgentRequest): boolean {
  return request.kind === "source" || request.kind === "stop" || request.kind === "capture" ||
    request.kind === "data" && request.move !== undefined && scopedDataSide(request.operation.kind) === "source";
}

export async function handleRelocateAgent(input:unknown,options:RelocateAdapterOptions):Promise<V0Result<unknown>> {
  let request: RelocateAgentRequest;
  try { request = parseAgentRequest(input); }
  catch { return refusal("invalid-arguments", "The private v0 request is invalid."); }
  return dispatchRelocateAgent(request, options);
}

export async function dispatchRelocateAgent(r: RelocateAgentRequest, options: RelocateAdapterOptions,
  priorityIssue?: DeparturePriorityIssue): Promise<V0Result<unknown>> {
  const id = "sessionId" in r ? r.sessionId : "plan" in r ? r.plan.source.sessionId
    : "source" in r ? r.source.sessionId : "home" in r ? r.home.sessionId : "target" in r ? r.target.sessionId : undefined;
  const moveTraffic = "plan" in r || r.kind === "origin-find" || r.kind === "source" || r.kind === "destination" ||
    (r.kind === "data" || r.kind === "artifact") && r.move !== undefined;
  if (id && options.cutover?.sessionBlockers[id] || moveTraffic && options.cutover?.globalBlockers.length)
    return refusal("legacy-record-unconverted", "The saved roaming records must be settled or converted first.");
  const stopTime = r.kind === "stop" ? readinessDeadline(options.clock, options.limits.readyMs) : undefined;
  const wrap=<T>(result:V0Result<T>,key?:string):V0Result<unknown>=>result.ok?{ok:true,value:key?{version:1,[key]:result.value}:{version:1,...(result.value && typeof result.value==="object"?result.value:{})}}:result;
  const enrolledSender = (source: unknown) => isMachineId(source) && source !== options.config.machineId &&
    (options.config.role === "box" ? source === options.config.hubMachineId : options.config.peers.some(peer => peer.machineId === source));
  const boxReplicationDisabled = () => options.config.role === "box" && !options.config.enabled;
  const receive = (work: () => Promise<V0Result<unknown>>) => options.config.role !== "box" ? work()
    : withV0HomeLifecycle(options.root, stopTime?.remaining() ?? options.limits.controlMs, async () => options.config.enabled ? work()
      : refusal("replication-disabled", "The destination box has disabled roaming.", "Run spider roam enable on the destination box, then retry relocate from the Mac."), stopTime?.signal);
  try {
    switch(r.kind) {
      // The hello bulk cap is diagnostic. Sync negotiates from the store inventory and cursor.
      case "check-hello":return checkHello(options.config);
      case "check-source":case "check-origin":case "check-policy":case "check-destination":return await handleReadOnlyAgent(r, options);
      case "hello":return {ok:true,value:{version:1,machineId:options.config.machineId,pi:!!resolveParticipantPi(),spider:true,sessionStopVersion:1,contextOnlyMove:1,relayMove:1,projectConfigCheck:2,startupRows:1,startupRowPages:1,bulkStoreV1:options.limits.bulkMaxBytes,preparedTail:1,sessionFilterV1:1,boxOrigin:1,
        ...(options.config.role === "box" && options.config.enabled && { conversationFeedV1: 1 })}};
      case "conversation-feed":
        if (options.config.role !== "box" || !enrolledSender(r.sourceMachine) || boxReplicationDisabled())
          return refusal("invalid-arguments", "Only an enabled box can receive conversation feed pages from its enrolled hub.");
        return { ok: true, value: { version: 1, ...receiveConversationFeed(r, options) } };
      case "review-config": {
        if (options.config.role !== "box" || !enrolledSender(r.sourceMachine))
          return refusal("invalid-arguments", "Only the enrolled hub can send config review requests to this box.", "Run spider roam start on the Mac.");
        return await receive(async () => wrap(await reviewLocalCheckout(options, r.home, r.generation)));
      }
      case "ensure-stopped":
      case "session-observation": {
        if (options.config.role !== "box" || !enrolledSender(r.sourceMachine))
          return refusal("invalid-arguments", "Only the enrolled hub can send Stop requests to this box.", "Run spider roam session stop on the Mac.");
        if (boxReplicationDisabled())
          return refusal("replication-disabled", "The box has disabled roaming replication.", "Run spider roam enable on the box, then retry Stop.");
        if (r.kind === "session-observation") {
          return { ok: true, value: { version: 1, observation: await createLocalRuntime(options).observeStopped(r.home) } };
        }
        const queued = requestLocalStop(r.home, r.mode, options);
        return queued.ok ? { ok: true, value: { version: 1, pending: true } } : queued;
      }
      case "origin-find":
        if (options.config.role === "box" && r.hubMachineId === options.config.hubMachineId && boxReplicationDisabled())
          return refusal("replication-disabled", "Roaming is disabled on this box.");
        assertBoxHub(r.hubMachineId, options);
        return { ok: true, value: { version: 1, candidate: await inspectBoxOrigin(r.sessionId, options) } };
      case "home":return {ok:true,value:{version:1,home:await options.homes.read(r.sessionId)}};
      case "source":return await receive(async () => {
        assertBoxHub(r.hubMachineId, options);
        noteBoxDeparture(options.root, r.source.sessionId, r.moveId, priorityIssue);
        const placement = await selectBoxSource(r.hubMachineId,r.moveId,r.source,options,r.logicalPath);
        return wrap({ ok: true, value: { placement,
          ...(r.preparedTail === 1 && { preparedSource: observePreparedSource(placement.file, options.limits) }) } });
      });
      case "destination":return await receive(async () => wrap({ ok: true, value: await selectBoxDestination(r.hubMachineId,r.target,options) }, "placement"));
      case "finalize-arrival":return await receive(async () => {
        assertBoxHub(r.hubMachineId, options);
        return wrap(await createLocalRuntime(options).finalizeArrival(r.home, r.placement));
      });
      case "authorize":case "stop":case "capture":case "stage-transcript":case "startup-rows":case "install":
      case "startup-rows-begin":case "startup-rows-page":case "startup-rows-finish":return await receive(async () => {
        assertBoxHub(r.hubMachineId, options);
        if ((r.kind === "stop" || r.kind === "capture") && r.plan.source.machineId === options.config.machineId)
          noteBoxDeparture(options.root, r.plan.source.sessionId, r.plan.moveId, priorityIssue);
        switch (r.kind) {
          case "authorize": {
            const links = await authorizeContextDestination(r.plan, options);
            return wrap({ ok: true, value: { links, ...(r.cuts && { startupPins: readStartupPins(r.plan, r.cuts, options), memoryReplayV1: true }) } });
          }
          case "stop":return wrap(await stopContextSource(r.plan, options, undefined, stopTime));
          case "capture": {
            const captured = await captureContextSession(r.plan,options);
            if (!captured.ok) return captured;
            return wrap({ ok: true, value: { captured: captured.value,
              ...(r.plan.preparedBase && { prepared: readPreparedCapture(r.plan, captured.value, options) }) } });
          }
          case "stage-transcript":return wrap(await stageContextArrival(r.plan,r.captured,options));
          case "startup-rows":return wrap({ ok: true, value: await receiveStartupRows(r.plan, r.cuts, r.capture, r.frames, options) }, "startupRows");
          case "startup-rows-begin":return wrap({ ok: true, value: await receiveStartupOffer(r.plan, r.cuts, r.capture, r.manifest, options) });
          case "startup-rows-page":return wrap({ ok: true, value: await receiveStartupPage(r.plan, r.offer, r.index, r.bytes, options) });
          case "startup-rows-finish":return wrap({ ok: true, value: await finishStartupPages(r.plan, r.offer, options) }, "startupRows");
          case "install":
            try { return wrap(await installContextArrival(r.plan,r.captured,r.cuts,r.home,options,r.startupRows),"installed"); }
            catch (error) {
              if (error instanceof MoveRefusal) throw error;
              return refusal("install-failed", "The staged transcript, receiving store pair or session row did not pass read-back.");
            }
        }
      });
      case "data":{
        const op = r.operation, operationId = artifactId(op.id);
        const dataRefusal = (code: 1 | 2, reason: string): V0Result<unknown> => ({ ok: true, value: { version: 1,
          outcome: { code, reason, operationId, home: null, epoch: null, repairCommand: null, value: null } satisfies Outcome<JsonObject>,
        } });
        if (op.machineId !== options.config.machineId ||
            ["assemble", "cursor", "receipt", "import", "join-unplanned"].includes(op.kind) && !enrolledSender(op.args.sourceMachine) ||
            op.kind === "join-unplanned" && options.config.role !== "box")
          return dataRefusal(2, "Invalid agent operation");
        const key = op.args.storeKey as StoreKey | undefined;
        if (key !== undefined) storeScope(key);
        if (boxReplicationDisabled()) return dataRefusal(1, "roaming-disabled");
        const scoped = r.move;
        let plan: ContextRelocatePlan | undefined, side: "source" | "destination" | undefined;
        if (scoped) {
          side = scopedDataSide(op.kind);
          if (!side || !scoped.storeKey || key !== undefined && key !== scoped.storeKey ||
              side === "destination" && op.args.sourceMachine !== scoped.hubMachineId)
            return refusal("home-conflict", "The batch operation does not match the authorized move store.");
          plan = admittedBoxPlan(scoped, side, scoped.storeKey, options);
          if (side === "source") noteBoxDeparture(options.root, plan.source.sessionId, plan.moveId, priorityIssue);
          if (op.kind === "split" || op.kind === "release-export") {
            const id = artifactId(op.args[op.kind === "split" ? "artifactId" : "exportId"] as string);
            const saved = options.journal.read(id).find(row => row.action === "done");
            if (!saved || object(object(saved.result.value).header).storeKey !== scoped.storeKey)
              return refusal("home-conflict", "The export artifact does not belong to this move store.");
          }
        } else if (key !== undefined && op.kind !== "join-unplanned" && !mappedKey(key, options)) {
          return refusal("repo-unmapped", "The requested store has no verified local link or legacy map.");
        }
        const rawBytes = scoped && op.kind === "import" && "bulk" in op.args
          ? parseBulkEncoding(op.args.bulk, Number.MAX_SAFE_INTEGER).rawBytes : undefined;
        const importBytes = rawBytes !== undefined && rawBytes <= options.limits.bulkMaxBytes ? rawBytes : options.limits.hardBatchBytes;
        const dispatch = async () => {
          const stores = createStorePort(options.config, options.globalDb, { blockedStores: options.cutover?.blockedStores });
          try {
            const agent = createAgentPorts({ config: options.config, journal: options.journal, root: stagingRoot(options),
              openStore(requested) {
                // A scoped import reads global only to authorize Ledger row owners.
                if (scoped && op.kind === "import" && requested === "global") return stores.openStore(requested);
                if (scoped ? requested !== scoped.storeKey : !mappedKey(requested, options)) throw new Error("Unproved v0 store refused");
                return stores.openStore(requested);
              },
              ...(plan && scoped && { async beforeApply() {
                await checkMoveSpace(plan, options, 2n * BigInt(importBytes));
                admittedBoxPlan(scoped, "destination", scoped.storeKey, options);
                verifyStoreLink(options.globalDb, scoped.storeKey!);
              } }),
            });
            const outcome = await handleAgentOperation(op,agent);
            if (op.kind === "stores" && outcome.code === 0 && outcome.value && Array.isArray(outcome.value.stores)) {
              outcome.value.stores = outcome.value.stores.filter(raw => mappedKey(raw as StoreKey, options));
            }
            return { ok: true, value: { version: 1, outcome } } as const;
          } finally { stores.close(); }
        };
        const exportCap = op.kind === "export" ? Math.min(bulkOffer(op.args.bulkStoreV1) ?? 0, bulkStagingCap(options.limits)) : 0;
        const bytes = side === "source"
          ? (exportCap > options.limits.bulkCutoffBytes ? bulkExportSpace(exportCap) : 0n)
          : 3n * BigInt(importBytes);
        return plan && side ? await withLocalMovePlacement(plan, side, options, bytes, dispatch) : await dispatch();
      }
      case "artifact":{
        if (!enrolledSender(r.sourceMachine)) return refusal("invalid-arguments", "The artifact sender is not an enrolled v0 peer.");
        const operation = object(object(r.input).operation);
        if (operation.machineId !== options.config.machineId || operation.expectedEpoch !== null || operation.kind !== "artifact-transfer")
          return { ok: true, value: { version: 1, wire: { code: 2, reason: "Invalid artifact operation" } } };
        artifactId(operation.id);
        if (boxReplicationDisabled()) return { ok: true, value: { version: 1, wire: { code: 1, reason: "roaming-disabled" } } };
        const args = object(operation.args), conversation = args.kind === "conversation-feed";
        if ((conversation && (options.config.role !== "box" || r.move)) || (!conversation && isConversationArtifact(args.artifactId)))
          return refusal("invalid-arguments", "The conversation artifact does not have an authorized receiving box.");
        if (conversation && boxConversationPaused(options))
          return { ok: true, value: { version: 1, wire: { code: 3, reason: ARTIFACT_PEER_SLOT_BUSY } } };
        const bytes = r.bytes === null ? undefined : Buffer.from(r.bytes, "base64");
        if (bytes && (bytes.length > options.limits.chunkBytes || bytes.toString("base64") !== r.bytes))
          return refusal("invalid-arguments", "The artifact bytes exceed the private chunk boundary.");
        const dispatch = async () => {
          const stores = createStorePort(options.config, options.globalDb, { blockedStores: options.cutover?.blockedStores });
          try {
            const root = stagingRoot(options);
            const agent = createAgentPorts({ config: options.config, journal: conversation ? conversationArtifactJournal : options.journal,
              root: conversation ? conversationStagingRoot(root) : root, openStore: stores.openStore });
            const wire = await handleAgentArtifactRequest(r.input,bytes,r.sourceMachine,agent,
              conversation ? id => acceptsConversationArtifact(id, operation.id as string, options) : undefined);
            return { ok: true, value: { version: 1, wire: JSON.parse(wire.toString("utf8")) } } as const;
          } finally { stores.close(); }
        };
        const storeKind = isStoreArtifactKind(args.kind) ? args.kind : undefined;
        if (!r.move) {
          if (options.config.role === "box" && !storeKind && !conversation)
            return refusal("invalid-arguments", UNSCOPED_BOX_ARTIFACT_REFUSAL);
          return await dispatch();
        }
        if (r.sourceMachine !== r.move.hubMachineId || !Number.isSafeInteger(args.byteLength) || (args.byteLength as number) < 0 ||
            (r.move.storeKey ? !storeKind : args.kind !== "session" || args.artifactId !== sessionArtifactForMove(r.move.moveId)))
          return refusal("home-conflict", "The artifact does not match an authorized context move.");
        const plan = admittedBoxPlan(r.move, "destination", r.move.storeKey, options);
        const limit = kindLimit(storeKind ?? "session", options.limits);
        if ((args.byteLength as number) > limit) return refusal("invalid-arguments", "The move artifact exceeds its size limit.");
        return await withLocalMovePlacement(plan, "destination", options, 2n * BigInt(args.byteLength as number), dispatch);
      }
      default:{
        const local=createLocalRuntime(options);
        switch(r.kind){
          case "locate":return wrap(await local.locate(options.config.machineId,r.sessionId),"placement");
          case "owner":return {ok:true,value:{version:1,owner:await local.owner(r.sessionId,undefined,"start")}};
          case "activate":return wrap(await local.activate(r.home, r.placement, { afterAuthoritativeSync: true }));
          case "start":return wrap(await local.start(r.home, r.placement, { waitForSessionRow: true }));
          case "confirm":{
            const result = await local.confirm(r.home, r.placement, r.exact, r.admitted);
            return result.ok && r.exact ? wrap({ ok: true, value: { ...result.value, exact: true, ...(r.admitted && { admitted: true }) } }) : wrap(result);
          }
        }
      }
    }
    return refusal("invalid-arguments", "The private v0 operation is unsupported.");
  } catch (error) {
    if (stopTime && (stopTime.signal.aborted || !stopTime.remaining() || (error as { code?: string } | null)?.code === "lock-occupied"))
      return relocationStopTimeout();
    return error instanceof MoveRefusal ? refusal(error.code as V0RefusalCode,error.message) : refusal("invalid-arguments","The private v0 operation could not be completed safely.");
  } finally { stopTime?.close(); }
}
export function checkHello(config: RoamConfig): V0Result<{ version: 1; machineId: MachineId; enabled: boolean; pi: boolean;
  spider: true; checkReadOnly: 1; checkDetails: 3; contextOnlyMove: 1; relayMove: 1; sessionFilterV1: 1; boxOrigin: 1 }> {
  return { ok: true as const, value: { version: 1, machineId: config.machineId, enabled: config.enabled,
    pi: !!resolveParticipantPi(), spider: true, checkReadOnly: 1, checkDetails: 3, contextOnlyMove: 1, relayMove: 1,
    sessionFilterV1: 1, boxOrigin: 1 } };
}
export function guardV0PeerTransport(create: () => Transport, authorize: (peer: Peer) => void): Transport {
  let transport: Transport | undefined;
  function checked(peer: Peer): Transport {
    authorize(peer);
    return transport ??= create();
  }
  return {
    async bootstrapProbe() { throw new Error("V0 requires an enrolled peer"); },
    async resolve(peer, options) { return checked(peer).resolve(peer, options); },
    async exec(peer, argv, options) { return checked(peer).exec(peer, argv, options); },
    async request(peer, argv, options) {
      const port = checked(peer);
      const beforeSend = () => { checked(peer); options.beforeSend?.(); };
      if (port.request) return port.request(peer, argv, { ...options, beforeSend });
      const resolved = await port.resolve(peer, { timeoutMs: options.timeoutMs, signal: options.signal });
      beforeSend();
      return port.exec(resolved, argv, options);
    },
    async run(peer, argv, operationId) { return checked(peer).run(peer, argv, operationId); },
    async read(peer, path, options) { return checked(peer).read(peer, path, options); },
    async write(peer, path, bytes, timeoutMs) { return checked(peer).write(peer, path, bytes, timeoutMs); },
  };
}

function rejectMoveReply(value: unknown): never {
  const row = object(value);
  const code = v0RefusalCodes.find(code => code === row.code);
  if (!code) throw new Error("Invalid move refusal code");
  text(row.message);
  const { message } = errorDiagnostic(new Error(row.message));
  throw new MovePeerRefusal(code, message);
}

export function createV0ArtifactTransport(transport:Transport,sourceMachine:string):Transport {
  return {...transport,async exec(peer,argv,options){
    if(argv.length!==4 || argv[0]!=="roam" || argv[1]!=="artifact" || argv[2]!=="receive")return transport.exec(peer,argv,options);
    const bytes=await transport.exec(peer,["roam","agent","--v0"],{...options,stdin:Buffer.from(JSON.stringify({version:1,kind:"artifact",sourceMachine,...(options.move && {move:options.move}),input:JSON.parse(argv[3]),bytes:options.stdin?.toString("base64")??null}))});
    const reply=object(JSON.parse(new TextDecoder("utf8",{fatal:true}).decode(bytes)));
    if (reply.ok === false && options.move) rejectMoveReply(reply.refusal);
    if(reply.ok!==true)throw new Error("Private artifact operation refused");const value=object(reply.value);
    if(value.version!==1)throw new Error("Unsupported private artifact reply");return Buffer.from(JSON.stringify(value.wire));
  }};
}
export function createV0SyncTransport(transport: Transport): Transport {
  async function send(call: Transport["exec"], peer: Peer, argv: readonly string[], options: import("../contracts").CallOptions): Promise<Buffer> {
    if (argv.length !== 3 || argv[0] !== "roam" || argv[1] !== "agent" || argv[2] === "--v0") return call(peer,argv,options);
    const operation = parseDataOperation(JSON.parse(argv[2]));
    if (options.move && operation.kind === "ledger-proof") throw new Error("Ledger proof is not move scoped");
    const bytes = await call(peer,["roam","agent","--v0"],{...options,stdin:Buffer.from(JSON.stringify({version:1,kind:"data",operation,...(options.move && {move:options.move})}))});
    if (!Buffer.isBuffer(bytes) || bytes.length > options.maxBytes) throw new Error("Invalid v0 data reply size");
    const reply = object(JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(bytes)));
    if (reply.ok === false && options.move) rejectMoveReply(reply.refusal);
    if (reply.ok !== true) throw new Error("V0 data operation refused");
    const value = object(reply.value);
    if (value.version !== 1) throw new Error("Unsupported v0 data reply");
    const outcome = object(value.outcome);
    if (![0,1,2,3].includes(outcome.code as number) || outcome.operationId !== operation.id) throw new Error("Mismatched v0 data reply");
    return Buffer.from(JSON.stringify(outcome as JsonObject));
  }
  return { ...transport,
    exec: (peer, argv, options) => send(transport.exec.bind(transport), peer, argv, options),
    ...(transport.request && { request: (peer: Peer, argv: readonly string[], options: import("../contracts").CallOptions) =>
      send(transport.request!.bind(transport), peer, argv, options) }),
  };
}
